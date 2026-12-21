/**
 * `dsh session` commands: export a persisted session into a self-contained
 * transfer package, import/migrate/rebind a package into the local JSONL store,
 * and transfer a package over ssh with a durable source handoff fence.
 * @module @deepseek-ai/dsh/session
 */

import { spawn } from 'node:child_process'
import { access, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { hostname as osHostname } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  SessionId,
  SESSION_FORMAT_VERSION,
  SessionLogOffset,
  interruptedTurnClosers,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import {
  clearSessionFence,
  encodeSegment,
  fencePath,
  logPath,
  readSessionFence,
  sessionDir,
  writeSessionFence,
  type JsonlCompression,
  type SessionFence,
} from '@deepseek-ai/dsh-session-persistence-jsonl'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { SessionInvocation } from './args.ts'
import {
  PACKAGE_SUFFIX,
  SessionTransferError,
  canonicalSourceCwd,
  collectConfigPackage,
  collectWorkspacePackage,
  createGitBundle,
  createSessionPackage,
  isExistingDirectory,
  parseSessionPackage,
  reconcileWorkspace,
  resolveRebindCwd,
  restoreConfigPackage,
  rollbackWorkspace,
  serializeCurrentLog,
  toSessionFormatHeader,
  toSessionHeader,
  type WorkspaceReconcileResult,
} from './session-package.ts'

/** Result of one session command: user-visible notices plus the JSON summary. */
export interface SessionCommandOutput {
  readonly report: Record<string, unknown>
  readonly notices: string[]
}

/** Options for `dsh session export`. */
export interface ExportSessionOptions {
  readonly dshHome: string
  readonly id: string
  readonly output?: string | undefined
  readonly invocationCwd: string
  readonly version: string
  readonly now?: () => Date
}

/** Options for `dsh session import`. */
export interface ImportSessionOptions {
  readonly dshHome: string
  readonly bytes: Uint8Array
  readonly cwd?: string | undefined
  readonly version: string
  readonly hostname?: string
  readonly now?: () => Date
}

/** Result reported by an injected or default ssh process runner. */
export interface SshResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
  readonly signal?: NodeJS.Signals | null
  readonly timedOut?: boolean
  readonly error?: NodeJS.ErrnoException | undefined
}

/** One ssh invocation carrying the package bytes on stdin. */
export interface SshInvocation {
  readonly command: string
  readonly args: readonly string[]
  readonly input: Uint8Array
  readonly onStderr: (chunk: string) => void
}

/** Executes one ssh invocation; injectable for tests. */
export type SshRunner = (invocation: SshInvocation) => Promise<SshResult>

/** Options for `dsh session transfer`. */
export interface TransferSessionOptions {
  readonly dshHome: string
  readonly id: string
  readonly to: string
  readonly remoteDsh?: string | undefined
  readonly remoteCwd?: string | undefined
  readonly version: string
  readonly hostname?: string
  readonly now?: () => Date
  readonly ssh?: SshRunner
  readonly onStderr?: (chunk: string) => void
}

interface MountedPersistence {
  readonly ctx: Context
  readonly persistence: SessionPersistence
}

interface SourceSnapshot extends MountedPersistence {
  readonly sessionsRoot: string
  readonly compression: JsonlCompression
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  readonly events: SessionEvent[]
  readonly logText: string
  readonly handle: SessionHandle
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isoNow(now: (() => Date) | undefined): string {
  return (now ?? (() => new Date()))().toISOString()
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false
    throw error
  }
}

async function mountPersistence(sessionsRoot: string, compression: JsonlCompression): Promise<MountedPersistence> {
  const ctx = new Context()
  try {
    await ctx.plugin(JsonlSessionPersistence, { root: sessionsRoot, compression })
    return { ctx, persistence: ctx.sessionPersistence }
  } catch (error: unknown) {
    await ctx.fiber.dispose().catch((disposeError: unknown) => { void disposeError })
    throw error
  }
}

/**
 * Detect the JSONL compression encoding used by existing session logs under a root.
 * An absent or empty root defaults to `zstd`; mixed encodings fail loud.
 * @param root - sessions root directory.
 * @returns the detected encoding.
 */
export async function detectSessionsCompression(root: string): Promise<JsonlCompression> {
  let found: JsonlCompression | undefined
  const scan = async (dir: string, depth: number): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (depth < 3) await scan(join(dir, entry.name), depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      const match = /^session(?:\.v\d+)?\.jsonl(\.zstd)?$/u.exec(entry.name)
      if (match === null) continue
      const compression: JsonlCompression = match[1] === '.zstd' ? 'zstd' : 'none'
      if (found !== undefined && found !== compression) {
        throw new SessionTransferError(
          `sessions root ${JSON.stringify(root)} contains mixed JSONL compression encodings (${found} and ${compression}); refusing to guess`,
        )
      }
      found = compression
    }
  }
  await scan(root, 0)
  return found ?? 'zstd'
}

async function openSourceSnapshot(
  dshHome: string,
  id: string,
  options: { readonly rejectHandedOff?: boolean; readonly allowHandedOffRead?: boolean } = {},
): Promise<SourceSnapshot> {
  if (id.length === 0) throw new SessionTransferError('session id must be a non-empty string')
  const sessionsRoot = join(dshHome, 'sessions')
  const compression = await detectSessionsCompression(sessionsRoot)
  const mounted = await mountPersistence(sessionsRoot, compression)
  let handle: SessionHandle | undefined
  try {
    if (options.rejectHandedOff === true || options.allowHandedOffRead === true) {
      const reader = await mounted.persistence.open(SessionId(id), 'read')
      let handedOff: SessionFence | undefined
      try {
        handedOff = await readSessionFence(
          sessionDir(sessionsRoot, reader.header.cwd, SessionId(id)),
          SessionId(id),
        )
      } catch (error: unknown) {
        await reader.close().catch((closeError: unknown) => { void closeError })
        throw error
      }
      if (handedOff?.state === 'handed-off') {
        if (options.rejectHandedOff === true) {
          await reader.close().catch((closeError: unknown) => { void closeError })
          throw new SessionTransferError(
            `session "${id}" is already handed-off at epoch ${String(handedOff.epoch)}; refusing to transfer it again`,
          )
        }
        handle = reader
      } else {
        await reader.close()
      }
    }
    if (handle === undefined) {
      handle = await mounted.persistence.open(SessionId(id), 'write')
      await handle.flush()
    }
    const read = await handle.read(0)
    const events = [...read.events]
    if (interruptedTurnClosers(events).length > 0) {
      throw new SessionTransferError(
        `session "${id}" is not idle: its tail turn is open or interrupted; complete or recover it before exporting or transferring`,
      )
    }
    const logText = serializeCurrentLog(handle.header, events, handle.inheritedEventCount)
    return {
      ...mounted,
      sessionsRoot,
      compression,
      header: handle.header,
      inheritedEventCount: handle.inheritedEventCount,
      events,
      logText,
      handle,
    }
  } catch (error: unknown) {
    if (handle !== undefined) {
      await handle.close().catch((closeError: unknown) => { void closeError })
    }
    await mounted.ctx.fiber.dispose().catch((disposeError: unknown) => { void disposeError })
    throw error
  }
}

async function closeSnapshot(source: SourceSnapshot): Promise<void> {
  try {
    await source.handle.close()
  } finally {
    await source.ctx.fiber.dispose()
  }
}

/**
 * Export an idle persisted session into a ZIP package containing the canonical
 * current log, manifest, related workspace subset, profile config subset, and
 * an optional git bundle.
 * @param options - harness home, session id, output path, invocation cwd, and runtime version.
 * @returns the export summary report.
 */
export async function exportSession(options: ExportSessionOptions): Promise<SessionCommandOutput> {
  const outputPath = resolve(options.invocationCwd, options.output ?? `${options.id}${PACKAGE_SUFFIX}`)
  if (await pathExists(outputPath)) {
    throw new SessionTransferError(`output ${JSON.stringify(outputPath)} already exists; refusing to overwrite`)
  }
  const source = await openSourceSnapshot(options.dshHome, options.id, { allowHandedOffRead: true })
  try {
    await closeSnapshot(source)
  } catch (error: unknown) {
    throw new SessionTransferError(`failed to close source session "${options.id}" after export read: ${errorMessage(error)}`, { cause: error })
  }
  const workspace = await collectWorkspacePackage(options.dshHome, options.id)
  const config = await collectConfigPackage(options.dshHome)
  const gitResult = await createGitBundle(source.header.cwd)
  const createdAt = isoNow(options.now)
  const { bytes, manifest } = createSessionPackage({
    sessionId: options.id,
    sourceCwd: source.header.cwd ?? null,
    compression: source.compression,
    harnessVersion: options.version,
    createdAt,
    logText: source.logText,
    ...(workspace === undefined ? {} : { workspace }),
    config,
    git: gitResult.git,
    ...(gitResult.gitBundle === undefined ? {} : { gitBundle: gitResult.gitBundle }),
    fence: { required: false, epoch: 0 },
  })
  await writeFileAtomic(outputPath, bytes, { mode: 0o600, dirMode: 0o700 })
  const warnings: string[] = []
  if (gitResult.warning !== undefined) warnings.push(gitResult.warning)
  return {
    notices: [],
    report: {
      command: 'session export',
      sessionId: options.id,
      output: outputPath,
      sessionFormatVersion: SESSION_FORMAT_VERSION,
      sourceCwd: source.header.cwd ?? null,
      compression: source.compression,
      eventCount: source.events.length,
      inheritedEventCount: source.inheritedEventCount,
      workspace: workspace === undefined
        ? { included: false }
        : {
          included: true,
          records: workspace.workspaces.length,
          archived: workspace.archived,
          pinned: workspace.pinned,
        },
      config: { included: true, profiles: Object.keys(config.profiles) },
      git: manifest.git.kind === 'bundle'
        ? {
          kind: 'bundle',
          repositoryRoot: gitResult.gitBundle?.repositoryRoot ?? null,
          dirty: gitResult.gitBundle?.dirty ?? false,
        }
        : manifest.git,
      fence: manifest.fence,
      warnings,
    },
  }
}

/**
 * Import and validate a session transfer package into the local JSONL store,
 * migrating historical formats through the official catalog and applying Q3
 * rebind, workspace, config, and git-bundle rules.
 * @param options - harness home, package bytes, optional explicit cwd, runtime version, hostname, and clock.
 * @returns the import JSON summary and any rebind notice.
 */
export async function importSession(options: ImportSessionOptions): Promise<SessionCommandOutput> {
  const parsed = parseSessionPackage(options.bytes)
  const { manifest, log, workspace, config } = parsed
  const sessionId = SessionId(manifest.sessionId)
  const timestamp = isoNow(options.now)
  const hostname = options.hostname ?? osHostname()
  let placementCwd: string | undefined
  let reboundFrom: string | undefined
  let rebind = false
  if (options.cwd !== undefined) {
    const target = await resolveRebindCwd(options.cwd)
    if (log.sourceCwd !== undefined) {
      const canonicalSource = await canonicalSourceCwd(log.sourceCwd)
      if (target === canonicalSource) {
        placementCwd = log.sourceCwd
      } else {
        placementCwd = target
        reboundFrom = log.sourceCwd
        rebind = true
      }
    } else {
      placementCwd = target
      rebind = true
    }
  } else if (log.sourceCwd !== undefined) {
    if (!(await isExistingDirectory(log.sourceCwd))) {
      throw new SessionTransferError(
        `source working directory ${JSON.stringify(log.sourceCwd)} does not exist on this machine; rerun with --cwd <absolute existing directory> to rebind explicitly`,
      )
    }
    placementCwd = log.sourceCwd
  }

  const sessionsRoot = join(options.dshHome, 'sessions')
  const compression = await detectSessionsCompression(sessionsRoot)
  const mounted = await mountPersistence(sessionsRoot, compression)
  let handle: SessionHandle | undefined
  let createdDir: string | undefined
  let workspaceResult: WorkspaceReconcileResult | undefined
  let configCreatedDirs: string[] | undefined
  let bundlePath: string | undefined
  let bundleDir: string | undefined
  let bundleDirExisted = false
  let bundleWritten = false
  const notices: string[] = []
  const warnings: string[] = []

  try {
    const existing = await mounted.persistence.stat(sessionId)
    if (existing !== undefined) {
      throw new SessionTransferError(`session "${manifest.sessionId}" already exists in ${JSON.stringify(sessionsRoot)}; refusing to overwrite`)
    }
    const targetHeader = toSessionHeader(
      toSessionFormatHeader(log.header),
      placementCwd === undefined ? null : placementCwd,
    )
    const targetDir = sessionDir(sessionsRoot, targetHeader.cwd, sessionId)
    await mkdir(dirname(targetDir), { recursive: true, mode: 0o700 })
    try {
      await mkdir(targetDir, { mode: 0o700 })
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') {
        throw new SessionTransferError(`target session directory ${JSON.stringify(targetDir)} already exists; refusing to overwrite`)
      }
      throw error
    }
    createdDir = targetDir
    const acceptedEpoch = manifest.fence.required ? manifest.fence.epoch : 1
    const owner = `import:${hostname}`
    await writeSessionFence(targetDir, {
      version: 1,
      state: 'accepted',
      epoch: acceptedEpoch,
      owner,
      updatedAt: timestamp,
    })
    handle = await mounted.persistence.create(targetHeader, {
      inheritedEventCount: SessionLogOffset(log.inheritedEventCount),
    })
    if (log.events.length > 0) await handle.append(log.events)
    await handle.flush()
    await handle.close()
    handle = undefined

    workspaceResult = await reconcileWorkspace({
      dshHome: options.dshHome,
      sessionId: manifest.sessionId,
      targetPath: placementCwd,
      workspacePackage: workspace,
      rebind,
      now: timestamp,
    })

    if (rebind && placementCwd !== undefined) {
      const rebindPath = join(targetDir, 'session.rebind.json')
      const record = {
        version: 1,
        sessionId: manifest.sessionId,
        fromCwd: reboundFrom ?? null,
        toCwd: placementCwd,
        reboundAt: timestamp,
        originalPathsRetained: true,
        workspaceReconciled: workspaceResult.status !== 'absent',
      }
      await writeFileAtomic(rebindPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
      notices.push(
        `Rebound session "${manifest.sessionId}": ${reboundFrom ?? '(no cwd)'} -> ${placementCwd}. Historical event paths were not rewritten and may still reference the old location; workspace binding reconciled.`,
      )
    }

    const configResult = await restoreConfigPackage(options.dshHome, config)
    configCreatedDirs = configResult.createdDirs

    let gitReport: Record<string, unknown>
    if (manifest.entries.gitBundle !== undefined && parsed.gitBundle !== undefined) {
      bundleDir = join(options.dshHome, 'transfers', 'imported', encodeSegment(sessionId))
      bundlePath = join(bundleDir, 'repo.bundle')
      bundleDirExisted = await pathExists(bundleDir)
      if (await pathExists(bundlePath)) {
        throw new SessionTransferError(`imported git bundle ${JSON.stringify(bundlePath)} already exists; refusing to overwrite`)
      }
      await writeFileAtomic(bundlePath, parsed.gitBundle, { mode: 0o600, dirMode: 0o700 })
      bundleWritten = true
      gitReport = {
        kind: 'bundle',
        path: bundlePath,
        repositoryRoot: manifest.entries.gitBundle.repositoryRoot,
        dirty: manifest.entries.gitBundle.dirty,
        hint: `git clone ${JSON.stringify(bundlePath)} <target>`,
      }
      if (manifest.entries.gitBundle.dirty) {
        warnings.push('source working tree had uncommitted changes; repo.bundle contains committed history only')
      }
    } else {
      gitReport = manifest.git.kind === 'none'
        ? { kind: 'none', reason: manifest.git.reason }
        : { kind: 'none', reason: 'package has no git bundle' }
    }

    const rebindReport = rebind && placementCwd !== undefined
      ? {
        applied: true,
        fromCwd: reboundFrom ?? null,
        toCwd: placementCwd,
        headerRewritten: true,
        originalPathsRetained: true,
        workspaceReconciled: workspaceResult.status !== 'absent',
        noticePath: join(targetDir, 'session.rebind.json'),
      }
      : { applied: false }

    return {
      notices,
      report: {
        command: 'session import',
        sessionId: manifest.sessionId,
        path: logPath(sessionsRoot, targetHeader.cwd, sessionId, compression),
        sessionDir: targetDir,
        cwd: targetHeader.cwd ?? null,
        fromVersion: manifest.sessionFormatVersion,
        toVersion: SESSION_FORMAT_VERSION,
        migrated: manifest.sessionFormatVersion !== SESSION_FORMAT_VERSION,
        eventCount: log.events.length,
        inheritedEventCount: log.inheritedEventCount,
        compression,
        rebind: rebindReport,
        workspace: workspaceResult.status === 'absent'
          ? { status: 'absent' }
          : {
            status: workspaceResult.status,
            path: workspaceResult.path ?? null,
            workspaceId: workspaceResult.workspaceId ?? null,
            archived: workspaceResult.archived ?? false,
            pinned: workspaceResult.pinned ?? false,
          },
        config: { created: configResult.created, skipped: configResult.skipped },
        git: gitReport,
        fence: {
          state: 'accepted',
          epoch: acceptedEpoch,
          owner,
          path: fencePath(targetDir),
        },
        warnings,
      },
    }
  } catch (error: unknown) {
    if (handle !== undefined) {
      await handle.close().catch((closeError: unknown) => { void closeError })
      handle = undefined
    }
    const rollbackErrors: string[] = []
    if (bundleWritten && bundlePath !== undefined) {
      try {
        await rm(bundlePath, { force: true })
        if (bundleDir !== undefined && !bundleDirExisted) await rm(bundleDir, { recursive: true, force: true })
      } catch (rollbackError: unknown) {
        rollbackErrors.push(`git bundle: ${errorMessage(rollbackError)}`)
      }
    }
    if (configCreatedDirs !== undefined) {
      for (const dir of [...configCreatedDirs].reverse()) {
        try {
          await rm(dir, { recursive: true, force: true })
        } catch (rollbackError: unknown) {
          rollbackErrors.push(`profile ${JSON.stringify(dir)}: ${errorMessage(rollbackError)}`)
        }
      }
    }
    if (workspaceResult !== undefined) {
      try {
        await rollbackWorkspace(options.dshHome, workspaceResult)
      } catch (rollbackError: unknown) {
        rollbackErrors.push(`workspace: ${errorMessage(rollbackError)}`)
      }
    }
    if (createdDir !== undefined) {
      try {
        await rm(createdDir, { recursive: true, force: true })
      } catch (rollbackError: unknown) {
        rollbackErrors.push(`session directory ${JSON.stringify(createdDir)}: ${errorMessage(rollbackError)}`)
      }
    }
    if (rollbackErrors.length > 0) {
      throw new SessionTransferError(
        `session import failed: ${errorMessage(error)}; rollback also failed: ${rollbackErrors.join('; ')}`,
        { cause: error },
      )
    }
    throw error instanceof SessionTransferError
      ? error
      : new SessionTransferError(`session import failed: ${errorMessage(error)}`, { cause: error })
  } finally {
    if (handle !== undefined) await handle.close().catch((closeError: unknown) => { void closeError })
    await mounted.ctx.fiber.dispose()
  }
}

function validateDestination(to: string): void {
  if (to.length === 0 || to.startsWith('-')) {
    throw new SessionTransferError('--to must be a non-empty user@host destination that does not start with "-"')
  }
  if (!/^[A-Za-z0-9._@:%+[\]-]+$/u.test(to)) {
    throw new SessionTransferError(`--to destination ${JSON.stringify(to)} contains unsupported characters`)
  }
  const parts = to.split('@')
  if (parts.length > 2 || parts.some(part => part.length === 0)) {
    throw new SessionTransferError(`--to destination ${JSON.stringify(to)} must have the form user@host or host`)
  }
  const host = parts.at(-1) as string
  if (host.startsWith('-')) {
    throw new SessionTransferError(`--to destination ${JSON.stringify(to)} has a host starting with "-"`)
  }
}

function validateRemoteDsh(remoteDsh: string): void {
  if (remoteDsh.length === 0 || remoteDsh.startsWith('-') || !/^[A-Za-z0-9_./~+-]+$/u.test(remoteDsh)) {
    throw new SessionTransferError(
      `--remote-dsh must be a single safe executable path or command name, got ${JSON.stringify(remoteDsh)}`,
    )
  }
}

function validateRemoteCwd(remoteCwd: string): void {
  if (remoteCwd.length === 0 || !isAbsolute(remoteCwd)) {
    throw new SessionTransferError(`--remote-cwd must be an absolute path, got ${JSON.stringify(remoteCwd)}`)
  }
}

/**
 * Quote one value as a single POSIX shell word.
 * @param value - raw argument value.
 * @returns safely single-quoted shell word.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Build the remote shell command that runs the import command over ssh stdio.
 * @param remoteDsh - remote dsh executable path or command name.
 * @param remoteCwd - optional absolute remote target directory passed as --cwd.
 * @returns shell-quoted remote command string.
 */
export function buildRemoteCommand(remoteDsh: string, remoteCwd?: string): string {
  const parts = [
    shellQuote(remoteDsh),
    shellQuote('session'),
    shellQuote('import'),
    shellQuote('-'),
  ]
  if (remoteCwd !== undefined) {
    parts.push(shellQuote('--cwd'), shellQuote(remoteCwd))
  }
  return parts.join(' ')
}

function defaultSshRunner(invocation: SshInvocation): Promise<SshResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(invocation.command, invocation.args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false
    const finish = (result: SshResult): void => {
      if (settled) return
      settled = true
      resolvePromise(result)
    }
    child.stdout.on('data', (chunk: Buffer) => { stdout.push(chunk) })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.push(chunk)
      invocation.onStderr(chunk.toString('utf8'))
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        code: null,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        error,
      })
    })
    child.on('close', (code, signal) => {
      finish({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        signal,
      })
    })
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') child.kill()
    })
    child.stdin.end(Buffer.from(invocation.input))
  })
}

function parseRemoteReport(stdout: string): Record<string, unknown> | undefined {
  const lines = stdout.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  const last = lines.at(-1)
  if (last === undefined) return undefined
  try {
    const value: unknown = JSON.parse(last)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined
  } catch (error: unknown) {
    void error
    return undefined
  }
}

function describeSshResult(result: SshResult): string {
  if (result.timedOut === true) return 'timeout'
  if (result.error !== undefined) return `spawn error ${result.error.code ?? result.error.message}`
  if (result.signal !== undefined && result.signal !== null) return `terminated by signal ${result.signal}`
  if (result.code === null) return 'no exit code'
  return `exit code ${String(result.code)}`
}

function sshFailureIsUnknown(result: SshResult): boolean {
  if (result.timedOut === true) return true
  if (result.error !== undefined) return result.error.code !== 'ENOENT' && result.error.code !== 'EACCES'
  if (result.signal !== undefined && result.signal !== null) return true
  if (result.code === null) return true
  return result.code === 255
}

/**
 * Transfer one idle session to a remote installation over ssh with a durable
 * source handoff fence, keeping the source handed-off on success or unknown
 * remote outcomes and rolling the marker back only on definite failure.
 * @param options - harness home, session id, destination, remote command options, version, and injectable ssh runner.
 * @returns the transfer summary report and source handoff notice.
 */
export async function transferSession(options: TransferSessionOptions): Promise<SessionCommandOutput> {
  validateDestination(options.to)
  const remoteDsh = options.remoteDsh ?? 'dsh'
  validateRemoteDsh(remoteDsh)
  if (options.remoteCwd !== undefined) validateRemoteCwd(options.remoteCwd)
  const source = await openSourceSnapshot(options.dshHome, options.id, { rejectHandedOff: true })
  const sourceId = SessionId(options.id)
  const sourceDir = sessionDir(source.sessionsRoot, source.header.cwd, sourceId)
  const timestamp = isoNow(options.now)
  const handoffOwner = `transfer:${options.to}`
  try {
    const priorFence: SessionFence | undefined = await readSessionFence(sourceDir, sourceId)
    if (priorFence?.state === 'handed-off') {
      throw new SessionTransferError(
        `session "${options.id}" is already handed-off at epoch ${String(priorFence.epoch)}; refusing to transfer it again`,
      )
    }
    const nextEpoch = (priorFence?.epoch ?? 0) + 1
    const workspace = await collectWorkspacePackage(options.dshHome, options.id)
    const config = await collectConfigPackage(options.dshHome)
    const gitResult = await createGitBundle(source.header.cwd)
    const { bytes, manifest } = createSessionPackage({
      sessionId: options.id,
      sourceCwd: source.header.cwd ?? null,
      compression: source.compression,
      harnessVersion: options.version,
      createdAt: timestamp,
      logText: source.logText,
      ...(workspace === undefined ? {} : { workspace }),
      config,
      git: gitResult.git,
      ...(gitResult.gitBundle === undefined ? {} : { gitBundle: gitResult.gitBundle }),
      fence: { required: true, epoch: nextEpoch },
    })
    await writeSessionFence(sourceDir, {
      version: 1,
      state: 'handed-off',
      epoch: nextEpoch,
      owner: handoffOwner,
      updatedAt: timestamp,
    })
    const remoteCommand = buildRemoteCommand(remoteDsh, options.remoteCwd)
    const runner = options.ssh ?? defaultSshRunner
    let sshResult: SshResult
    try {
      sshResult = await runner({
        command: 'ssh',
        args: ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '--', options.to, remoteCommand],
        input: bytes,
        onStderr: options.onStderr ?? (() => {}),
      })
    } catch (error: unknown) {
      throw new SessionTransferError(
        `remote transfer to "${options.to}" ended with an unknown result (${errorMessage(error)}); source session "${options.id}" remains handed-off and read-only at epoch ${String(nextEpoch)}. Verify the target installation manually before any manual unlock; no automatic unlock is provided.`,
        { cause: error },
      )
    }
    if (sshResult.code === 0) {
      const warnings: string[] = []
      if (gitResult.warning !== undefined) warnings.push(gitResult.warning)
      const remoteReport = parseRemoteReport(sshResult.stdout)
      return {
        notices: [
          `Source session "${options.id}" is now handed-off and read-only at epoch ${String(nextEpoch)}; source data remains at ${sourceDir}.`,
        ],
        report: {
          command: 'session transfer',
          sessionId: options.id,
          destination: options.to,
          source: {
            path: sourceDir,
            state: 'handed-off',
            epoch: nextEpoch,
            owner: handoffOwner,
            fence: fencePath(sourceDir),
          },
          package: {
            bytes: bytes.length,
            compression: source.compression,
            sessionFormatVersion: manifest.sessionFormatVersion,
            eventCount: source.events.length,
            inheritedEventCount: source.inheritedEventCount,
            fence: manifest.fence,
            workspaceIncluded: workspace !== undefined,
            configProfiles: Object.keys(config.profiles),
            git: manifest.git.kind === 'bundle'
              ? {
                kind: 'bundle',
                repositoryRoot: gitResult.gitBundle?.repositoryRoot ?? null,
                dirty: gitResult.gitBundle?.dirty ?? false,
              }
              : manifest.git,
          },
          remote: {
            command: remoteCommand,
            exitCode: 0,
            report: remoteReport ?? null,
            stdout: remoteReport === undefined ? sshResult.stdout : undefined,
          },
          warnings,
        },
      }
    }
    if (sshFailureIsUnknown(sshResult)) {
      throw new SessionTransferError(
        `remote transfer to "${options.to}" ended with an unknown result (${describeSshResult(sshResult)}); source session "${options.id}" remains handed-off and read-only at epoch ${String(nextEpoch)}. The remote target may have imported the session; verify it manually before any manual unlock; no automatic unlock is provided.`,
      )
    }
    try {
      if (priorFence === undefined) await clearSessionFence(sourceDir)
      else await writeSessionFence(sourceDir, priorFence)
    } catch (rollbackError: unknown) {
      throw new SessionTransferError(
        `remote transfer to "${options.to}" failed (${describeSshResult(sshResult)}), and rolling back the source handoff marker also failed: ${errorMessage(rollbackError)}. Source session "${options.id}" remains handed-off and read-only at epoch ${String(nextEpoch)}.`,
        { cause: rollbackError },
      )
    }
    const stderrText = sshResult.stderr.trim()
    throw new SessionTransferError(
      `remote transfer to "${options.to}" failed (${describeSshResult(sshResult)})${stderrText.length > 0 ? `: ${stderrText}` : ''}. Source handoff marker was rolled back; session "${options.id}" remains writable.`,
    )
  } catch (error: unknown) {
    throw error instanceof SessionTransferError
      ? error
      : new SessionTransferError(`session transfer failed: ${errorMessage(error)}`, { cause: error })
  } finally {
    await closeSnapshot(source)
  }
}

/**
 * Read all bytes from a readable stream (used for `import -`).
 * @param stream - stream supplying package bytes.
 * @returns complete package bytes.
 */
export function readStreamBytes(stream: NodeJS.ReadableStream): Promise<Uint8Array> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = []
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    stream.on('end', () => { resolvePromise(new Uint8Array(Buffer.concat(chunks))) })
    stream.on('error', reject)
  })
}

/** Options for {@link runSession}. */
export interface RunSessionOptions {
  readonly dshHome?: string
  readonly invocationCwd?: string
  readonly version?: string
  readonly stdin?: NodeJS.ReadableStream
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
}

/**
 * Execute one parsed `dsh session` invocation and return the process exit code.
 * @param invocation - parsed session subcommand invocation.
 * @param options - optional harness home, cwd, version, stdio, and stream overrides.
 * @returns 0 on success, 1 on failure after writing diagnostics to stderr.
 */
export async function runSession(invocation: SessionInvocation, options: RunSessionOptions = {}): Promise<number> {
  const writeOut = options.stdout ?? ((text: string) => { process.stdout.write(text) })
  const writeErr = options.stderr ?? ((text: string) => { process.stderr.write(text) })
  try {
    const dshHome = options.dshHome ?? resolveDshHome()
    const version = options.version ?? getDshRuntimeVersion()
    const invocationCwd = options.invocationCwd ?? process.cwd()
    let output: SessionCommandOutput
    if (invocation.command === 'export') {
      output = await exportSession({
        dshHome,
        id: invocation.id,
        output: invocation.output,
        invocationCwd,
        version,
      })
    } else if (invocation.command === 'import') {
      const bytes = invocation.file === '-'
        ? await readStreamBytes(options.stdin ?? process.stdin)
        : new Uint8Array(await readFile(resolve(invocationCwd, invocation.file)))
      output = await importSession({
        dshHome,
        bytes,
        cwd: invocation.cwd,
        version,
      })
    } else {
      output = await transferSession({
        dshHome,
        id: invocation.id,
        to: invocation.to,
        remoteDsh: invocation.remoteDsh,
        remoteCwd: invocation.remoteCwd,
        version,
        onStderr: writeErr,
      })
    }
    for (const notice of output.notices) writeOut(`${notice}\n`)
    writeOut(`${JSON.stringify(output.report)}\n`)
    return 0
  } catch (error: unknown) {
    writeErr(`dsh session: ${errorMessage(error)}\n`)
    return 1
  }
}
