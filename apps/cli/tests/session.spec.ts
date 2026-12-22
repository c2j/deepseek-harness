/**
 * `dsh session` command behavior: export packaging and secrets exclusion,
 * import validation/placement/migration/rebind/rollback, transfer ssh
 * orchestration with durable fencing, and CLI report/error output.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { execa } from 'execa'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyOwnedError,
  SessionOwnershipLostError,
  type SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import {
  encodeSegment,
  fencePath,
  logPath,
  readSessionFence,
  sessionDir,
  writeSessionFence,
} from '@deepseek-ai/dsh-session-persistence-jsonl'
import {
  CONFIG_ENTRY,
  GIT_BUNDLE_ENTRY,
  LOG_ENTRY,
  MANIFEST_ENTRY,
  PACKAGE_FORMAT,
  PACKAGE_VERSION,
  WORKSPACE_ENTRY,
  createSessionPackage,
  parseSessionPackage,
  serializeCurrentLog,
  workspaceStoragePath,
  type ConfigPackageData,
  type WorkspacePackageData,
} from '../src/session-package.ts'
import {
  buildRemoteCommand,
  detectSessionsCompression,
  exportSession,
  importSession,
  runSession,
  shellQuote,
  transferSession,
  type SshInvocation,
  type SshResult,
} from '../src/session.ts'

const NOW = new Date('2026-12-22T01:02:03.000Z')
const NOW_ISO = NOW.toISOString()
const HOSTNAME = 'test-host'

const roots: string[] = []

afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function freshDir(prefix = 'dsh-session-cmd-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return realpath(dir)
}

async function freshHome(): Promise<string> {
  return freshDir('dsh-session-home-')
}

function balancedEvents(marker: string, extraText = ''): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: SessionSeq(1),
      time: 2,
      data: {
        id: 'user-1',
        role: 'user',
        content: [{ type: 'text', text: extraText.length > 0 ? `${marker} ${extraText}` : marker }],
        source: { kind: 'user' },
      },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ] as SessionEvent[]
}

function followupEvents(startSeq: number, marker: string): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(startSeq), time: 10, data: { turn: 2 } },
    {
      type: 'user/message',
      seq: SessionSeq(startSeq + 1),
      time: 11,
      data: {
        id: 'user-2',
        role: 'user',
        content: [{ type: 'text', text: marker }],
        source: { kind: 'user' },
      },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: SessionSeq(startSeq + 2), time: 12, data: { turn: 2, reason: { kind: 'completed' } } },
  ] as SessionEvent[]
}

interface StoredSessionOptions {
  readonly home: string
  readonly id: string
  readonly cwd?: string
  readonly events: readonly SessionEvent[]
  readonly compression?: 'zstd' | 'none'
  readonly isSeeded?: boolean
  readonly parentSession?: string
  readonly inheritedEventCount?: number
  readonly headerCwd?: string | null
}

async function createStoredSession(options: StoredSessionOptions): Promise<SessionHeader> {
  const root = join(options.home, 'sessions')
  await mkdir(root, { recursive: true })
  const ctx = new Context()
  await ctx.plugin(JsonlSessionPersistence, { root, compression: options.compression ?? 'none' })
  try {
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: SessionId(options.id),
      createdAt: 1_000,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      isSeeded: options.isSeeded ?? false,
      delegationDepth: 0,
      ...(options.parentSession === undefined ? {} : { parentSession: SessionId(options.parentSession) }),
    }
    const handle = await ctx.sessionPersistence.create(header, {
      inheritedEventCount: SessionLogOffset(options.inheritedEventCount ?? 0),
    })
    if (options.events.length > 0) await handle.append(options.events)
    await handle.flush()
    await handle.close()
    return header
  } finally {
    await ctx.fiber.dispose()
  }
}

async function withStore<T>(
  home: string,
  fn: (persistence: SessionPersistence) => Promise<T>,
): Promise<T> {
  const root = join(home, 'sessions')
  const compression = await detectSessionsCompression(root)
  const ctx = new Context()
  await ctx.plugin(JsonlSessionPersistence, { root, compression })
  try {
    return await fn(ctx.sessionPersistence)
  } finally {
    await ctx.fiber.dispose()
  }
}

async function writeProfile(home: string, name: string, manifest: Record<string, unknown>): Promise<string> {
  const dir = join(home, 'profiles', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return dir
}

interface WorkspaceTestDocument {
  readonly initialized?: boolean
  readonly defaultWorkspaceId?: string
  readonly workspaceIds: readonly string[]
  readonly archivedSessionIds?: readonly string[]
  readonly pinnedSessionIds?: readonly string[]
  readonly workspaces: Readonly<Record<string, {
    readonly path: string
    readonly title: string
    readonly sessionIds: readonly string[]
    readonly createdAt?: string
    readonly updatedAt?: string
  }>>
}

function workspaceDocument(input: WorkspaceTestDocument): Record<string, unknown> {
  const workspaces: Record<string, unknown> = {}
  for (const [id, record] of Object.entries(input.workspaces)) {
    workspaces[id] = {
      path: record.path,
      title: record.title,
      sessionIds: [...record.sessionIds],
      createdAt: record.createdAt ?? '2026-01-01T00:00:00.000Z',
      updatedAt: record.updatedAt ?? '2026-01-02T00:00:00.000Z',
    }
  }
  return {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: input.initialized ?? true,
      ...(input.defaultWorkspaceId === undefined ? {} : { defaultWorkspaceId: input.defaultWorkspaceId }),
      workspaceIds: [...input.workspaceIds],
      archivedSessionIds: [...(input.archivedSessionIds ?? [])],
      pinnedSessionIds: [...(input.pinnedSessionIds ?? [])],
    },
    tables: { workspaces },
  }
}

async function writeWorkspaceFile(home: string, document: Record<string, unknown>): Promise<void> {
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(workspaceStoragePath(home), `${JSON.stringify(document, null, 2)}\n`)
}

interface TestWorkspaceDocument {
  unit: { name: string; version: number }
  global: {
    initialized: boolean
    defaultWorkspaceId?: string
    workspaceIds: string[]
    archivedSessionIds: string[]
    pinnedSessionIds: string[]
  }
  tables: {
    workspaces: Record<string, {
      path: string
      title: string
      sessionIds: string[]
      createdAt: string
      updatedAt: string
    }>
  }
}

async function readWorkspaceFile(home: string): Promise<TestWorkspaceDocument> {
  return JSON.parse(await readFile(workspaceStoragePath(home), 'utf8')) as TestWorkspaceDocument
}

async function initGitRepo(dir: string, options: { commit?: boolean } = {}): Promise<string | undefined> {
  await execa('git', ['init', '-q'], { cwd: dir })
  if (options.commit === false) return undefined
  await writeFile(join(dir, 'tracked.txt'), 'tracked\n')
  await execa('git', ['add', 'tracked.txt'], { cwd: dir })
  await execa('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'], { cwd: dir })
  return (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
}

function packageText(bytes: Uint8Array): string {
  return Object.values(unzipSync(bytes)).map(entry => Buffer.from(entry).toString('utf8')).join('\n')
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

interface DirectPackageOptions {
  readonly id: string
  readonly cwd: string | null
  readonly events?: readonly SessionEvent[]
  readonly logText?: string
  readonly inheritedEventCount?: number
  readonly headerOverrides?: Partial<SessionHeader>
  readonly compression?: 'zstd' | 'none'
  readonly workspace?: WorkspacePackageData
  readonly config?: ConfigPackageData
  readonly fence?: { readonly required: boolean; readonly epoch: number }
  readonly gitBundle?: { readonly bytes: Uint8Array; readonly repositoryRoot: string; readonly dirty: boolean }
}

function makePackage(options: DirectPackageOptions): Uint8Array {
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(options.id),
    createdAt: 1_000,
    ...(options.cwd === null ? {} : { cwd: options.cwd }),
    isSeeded: false,
    delegationDepth: 0,
    ...options.headerOverrides,
  }
  const logText = options.logText ?? serializeCurrentLog(header, options.events ?? balancedEvents('payload'), options.inheritedEventCount ?? 0)
  return createSessionPackage({
    sessionId: options.id,
    sourceCwd: options.cwd,
    compression: options.compression ?? 'none',
    harnessVersion: '0.0.0-test',
    createdAt: NOW_ISO,
    logText,
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    config: options.config ?? { version: 1, profiles: {} },
    git: options.gitBundle === undefined ? { kind: 'none', reason: 'fixture' } : { kind: 'bundle' },
    ...(options.gitBundle === undefined ? {} : { gitBundle: options.gitBundle }),
    fence: options.fence ?? { required: false, epoch: 0 },
  }).bytes
}

function v0Package(id: string, cwd: string): Uint8Array {
  const logText = [
    JSON.stringify({ type: 'session', version: 0, id, createdAt: 1, cwd, delegationDepth: 0 }),
    JSON.stringify({ type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } }),
    JSON.stringify({ type: 'step/start', seq: 1, time: 3, data: { turn: 1, step: 1 } }),
    JSON.stringify({ type: 'step/end', seq: 2, time: 4, data: { turn: 1, step: 1 } }),
    JSON.stringify({ type: 'turn/end', seq: 3, time: 5, data: { turn: 1, reason: { kind: 'completed' } } }),
    '',
  ].join('\n')
  const logBytes = strToU8(logText)
  const configBytes = strToU8(`${JSON.stringify({ version: 1, profiles: {} }, null, 2)}\n`)
  const manifest = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    createdAt: NOW_ISO,
    harnessVersion: '0.0.0-test',
    sessionId: id,
    sessionFormatVersion: 0,
    sourceCwd: cwd,
    compression: 'none',
    entries: {
      log: { path: LOG_ENTRY, sha256: sha256(logBytes), bytes: logBytes.length },
      config: { path: CONFIG_ENTRY, sha256: sha256(configBytes) },
    },
    git: { kind: 'none', reason: 'fixture' },
    fence: { required: false, epoch: 0 },
  }
  return zipSync({
    [MANIFEST_ENTRY]: strToU8(`${JSON.stringify(manifest, null, 2)}\n`),
    [LOG_ENTRY]: logBytes,
    [CONFIG_ENTRY]: configBytes,
  })
}

async function readLogEvents(home: string, id: string): Promise<readonly SessionEvent[]> {
  return withStore(home, async (persistence) => {
    const handle = await persistence.open(SessionId(id), 'read')
    try {
      return (await handle.read(0)).events
    } finally {
      await handle.close()
    }
  })
}

describe('session command helpers', () => {
  it('detects log compression and rejects mixed encodings', async () => {
    const home = await freshHome()
    const sessions = join(home, 'sessions')
    await expect(detectSessionsCompression(sessions)).resolves.toBe('zstd')
    await mkdir(join(sessions, 'project'), { recursive: true })
    await writeFile(join(sessions, 'project', 'notes.txt'), 'ignored\n')
    await expect(detectSessionsCompression(sessions)).resolves.toBe('zstd')
    await writeFile(join(sessions, 'project', 'session.jsonl'), '{}\n')
    await expect(detectSessionsCompression(sessions)).resolves.toBe('none')
    await writeFile(join(sessions, 'project', 'session.v2.jsonl.zstd'), 'x')
    await expect(detectSessionsCompression(sessions)).rejects.toThrow('mixed JSONL compression encodings')
  })

  it('quotes shell words and builds the remote import command', () => {
    expect(shellQuote("a'b")).toBe("'a'\\''b'")
    expect(shellQuote('/tmp/plain')).toBe("'/tmp/plain'")
    expect(buildRemoteCommand('dsh')).toBe("'dsh' 'session' 'import' '-'")
    expect(buildRemoteCommand('/opt/dsh', '/work dir')).toBe("'/opt/dsh' 'session' 'import' '-' '--cwd' '/work dir'")
  })
})

describe('dsh session export', () => {
  it('exports a complete idle package while excluding credentials, env, and secret files', async () => {
    const home = await freshHome()
    const sourceDir = await freshDir('dsh-session-repo-')
    const outDir = await freshDir('dsh-session-out-')
    await initGitRepo(sourceDir)
    const sessionId = 'export-full'
    await createStoredSession({ home, id: sessionId, cwd: sourceDir, events: balancedEvents('EXPORT-MARKER') })
    await writeWorkspaceFile(home, workspaceDocument({
      defaultWorkspaceId: 'ws-1',
      workspaceIds: ['ws-1', 'ws-unrelated'],
      archivedSessionIds: ['other-session'],
      pinnedSessionIds: [sessionId, 'other-session'],
      workspaces: {
        'ws-1': { path: sourceDir, title: 'Repo Work', sessionIds: [sessionId, 'other-session'] },
        'ws-unrelated': { path: '/unrelated', title: 'Unrelated', sessionIds: ['other-session'] },
      },
    }))
    await writeProfile(home, 'dev', {
      name: 'dsh-profile-dev',
      private: true,
      dependencies: { secretPkg: 'CREDENTIAL_SENTINEL' },
      dsh: {
        profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] },
        notes: 'CONFIG_SENTINEL',
      },
    })
    await writeFile(join(home, 'profiles', 'dev', 'cordis.patch.yml'), '# PATCH_SENTINEL\n')
    await writeProfile(home, 'no-profile-dsh', { name: 'plain', private: true })
    await writeFile(join(home, '.credentials.yaml'), 'token: CREDENTIAL_SENTINEL\n')
    await writeFile(join(home, '.env'), 'DEEPSEEK_API_KEY=ENV_SENTINEL\n')
    for (const [name, sentinel] of [
      ['.env', 'ENV_SENTINEL'],
      ['.credentials.yaml', 'CREDENTIAL_SENTINEL'],
      ['secret-token.txt', 'TOKEN_SENTINEL'],
    ] as const) {
      await writeFile(join(sourceDir, name), `${sentinel}\n`)
    }

    const output = await exportSession({
      dshHome: home,
      id: sessionId,
      invocationCwd: outDir,
      version: '1.2.3',
      now: () => NOW,
    })
    const outputPath = join(outDir, `${sessionId}.dsh-session.zip`)
    expect(output.notices).toEqual([])
    expect(output.report).toMatchObject({
      command: 'session export',
      sessionId,
      output: outputPath,
      sessionFormatVersion: SESSION_FORMAT_VERSION,
      sourceCwd: sourceDir,
      compression: 'none',
      eventCount: 3,
      inheritedEventCount: 0,
      workspace: { included: true, records: 1, archived: false, pinned: true },
      config: { included: true, profiles: ['dev'] },
      git: { kind: 'bundle', repositoryRoot: sourceDir, dirty: true },
      fence: { required: false, epoch: 0 },
      warnings: ['working tree has uncommitted changes; repo.bundle contains committed history only'],
    })
    const bytes = new Uint8Array(await readFile(outputPath))
    const parsed = parseSessionPackage(bytes)
    expect(parsed.manifest).toMatchObject({
      format: PACKAGE_FORMAT,
      version: PACKAGE_VERSION,
      createdAt: NOW_ISO,
      harnessVersion: '1.2.3',
      sessionId,
      sessionFormatVersion: SESSION_FORMAT_VERSION,
      sourceCwd: sourceDir,
      compression: 'none',
      git: { kind: 'bundle' },
      fence: { required: false, epoch: 0 },
    })
    expect(parsed.manifest.entries.gitBundle).toMatchObject({ repositoryRoot: sourceDir, dirty: true })
    expect(parsed.workspace).toEqual({
      version: 1,
      sessionId,
      workspaces: [{
        id: 'ws-1',
        path: sourceDir,
        title: 'Repo Work',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      }],
      archived: false,
      pinned: true,
    })
    expect(parsed.config).toEqual({
      version: 1,
      profiles: { dev: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
    })
    expect(parsed.log.events[1]).toMatchObject({
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'EXPORT-MARKER' }] },
    })
    expect(parsed.gitBundle).toBeDefined()
    const text = packageText(bytes)
    for (const sentinel of ['CREDENTIAL_SENTINEL', 'ENV_SENTINEL', 'TOKEN_SENTINEL', 'PATCH_SENTINEL', 'CONFIG_SENTINEL']) {
      expect(text).not.toContain(sentinel)
    }
    expect(Object.keys(unzipSync(bytes)).sort()).toEqual([
      CONFIG_ENTRY,
      MANIFEST_ENTRY,
      GIT_BUNDLE_ENTRY,
      LOG_ENTRY,
      WORKSPACE_ENTRY,
    ])

    await writeFile(outputPath, 'EXISTING')
    await expect(exportSession({
      dshHome: home,
      id: sessionId,
      invocationCwd: outDir,
      version: '1.2.3',
      now: () => NOW,
    })).rejects.toThrow('already exists; refusing to overwrite')
    await expect(readFile(outputPath, 'utf8')).resolves.toBe('EXISTING')
  })

  it('resolves a relative --output against the invocation cwd', async () => {
    const home = await freshHome()
    const workDir = await freshDir('dsh-session-work-')
    await createStoredSession({ home, id: 'relative-out', cwd: workDir, events: balancedEvents('relative') })
    const result = await exportSession({
      dshHome: home,
      id: 'relative-out',
      output: 'packages/out.zip',
      invocationCwd: workDir,
      version: '1.2.3',
    })
    expect(result.report['output']).toBe(join(workDir, 'packages', 'out.zip'))
    await expect(stat(join(workDir, 'packages', 'out.zip'))).resolves.toBeDefined()
  })

  it('records non-git, no-commit, and no-cwd git reasons', async () => {
    const plainHome = await freshHome()
    const plainDir = await freshDir('dsh-session-plain-')
    await createStoredSession({ home: plainHome, id: 'plain', cwd: plainDir, events: balancedEvents('plain') })
    const plain = await exportSession({ dshHome: plainHome, id: 'plain', invocationCwd: plainDir, version: '1' })
    expect(plain.report['git']).toEqual({ kind: 'none', reason: 'working directory is not a git work tree' })

    const noCommitHome = await freshHome()
    const noCommitDir = await freshDir('dsh-session-nocommit-')
    await initGitRepo(noCommitDir, { commit: false })
    await createStoredSession({ home: noCommitHome, id: 'no-commit', cwd: noCommitDir, events: balancedEvents('nocommit') })
    const noCommit = await exportSession({ dshHome: noCommitHome, id: 'no-commit', invocationCwd: noCommitDir, version: '1' })
    expect(noCommit.report['git']).toEqual({ kind: 'none', reason: 'git repository has no commits' })

    const noCwdHome = await freshHome()
    await createStoredSession({ home: noCwdHome, id: 'no-cwd', events: balancedEvents('nocwd') })
    const outDir = await freshDir('dsh-session-nocwd-out-')
    const noCwd = await exportSession({ dshHome: noCwdHome, id: 'no-cwd', invocationCwd: outDir, version: '1' })
    expect(noCwd.report).toMatchObject({
      sourceCwd: null,
      workspace: { included: false },
      git: { kind: 'none', reason: 'session has no working directory' },
    })
  })

  it('keeps the detected zstd compression and extracts a clean git bundle without warnings', async () => {
    const home = await freshHome()
    const sourceDir = await freshDir('dsh-session-zstd-')
    const outDir = await freshDir('dsh-session-zstd-out-')
    const head = await initGitRepo(sourceDir)
    await createStoredSession({
      home, id: 'zstd', cwd: sourceDir, events: balancedEvents('zstd'), compression: 'zstd',
    })
    const result = await exportSession({ dshHome: home, id: 'zstd', invocationCwd: outDir, version: '1' })
    expect(result.report).toMatchObject({
      compression: 'zstd',
      git: { kind: 'bundle', repositoryRoot: sourceDir, dirty: false },
      warnings: [],
    })
    const parsed = parseSessionPackage(new Uint8Array(await readFile(join(outDir, 'zstd.dsh-session.zip'))))
    expect(parsed.manifest.compression).toBe('zstd')
    expect(parsed.gitBundle).toBeDefined()
    const cloneDir = await freshDir('dsh-session-clone-')
    const bundlePath = join(outDir, 'repo.bundle')
    await writeFile(bundlePath, parsed.gitBundle as Uint8Array)
    await execa('git', ['clone', '-q', bundlePath, cloneDir])
    expect((await execa('git', ['rev-parse', 'HEAD'], { cwd: cloneDir })).stdout.trim()).toBe(head)
  })

  it('rejects a session with an active writer, an open turn, or no persisted session', async () => {
    const home = await freshHome()
    const sourceDir = await freshDir('dsh-session-busy-')
    await createStoredSession({ home, id: 'active', cwd: sourceDir, events: balancedEvents('active') })
    const ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root: join(home, 'sessions'), compression: 'none' })
    try {
      const writer = await ctx.sessionPersistence.open(SessionId('active'), 'write')
      await expect(exportSession({
        dshHome: home, id: 'active', invocationCwd: sourceDir, version: '1',
      })).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
      await writer.close()
    } finally {
      await ctx.fiber.dispose()
    }

    await createStoredSession({
      home,
      id: 'open-turn',
      cwd: sourceDir,
      events: [
        { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      ] as SessionEvent[],
    })
    const idleOut = await freshDir('dsh-session-idle-out-')
    await expect(exportSession({
      dshHome: home, id: 'open-turn', invocationCwd: idleOut, version: '1',
    })).rejects.toThrow('is not idle')
    await expect(stat(join(idleOut, 'open-turn.dsh-session.zip'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(exportSession({
      dshHome: home, id: 'missing', invocationCwd: idleOut, version: '1',
    })).rejects.toThrow(/not found/i)
  })
})

describe('dsh session import', () => {
  it('imports a package with workspace, config, git bundle, fence, and writable continuation', async () => {
    const sourceHome = await freshHome()
    const sourceDir = await freshDir('dsh-session-import-src-')
    const outDir = await freshDir('dsh-session-import-out-')
    const targetHome = await freshHome()
    const head = await initGitRepo(sourceDir)
    const sessionId = 'import-basic'
    await createStoredSession({
      home: sourceHome, id: sessionId, cwd: sourceDir, events: balancedEvents('BASIC-IMPORT'),
    })
    await writeWorkspaceFile(sourceHome, workspaceDocument({
      workspaceIds: ['ws-src'],
      archivedSessionIds: [sessionId],
      workspaces: {
        'ws-src': {
          path: sourceDir,
          title: 'Imported Workspace',
          sessionIds: [sessionId, 'other-session'],
        },
      },
    }))
    await writeProfile(sourceHome, 'dev', {
      name: 'dev',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    await writeProfile(sourceHome, 'created', {
      name: 'created',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-headless'] } },
    })
    const devDir = await writeProfile(targetHome, 'dev', {
      name: 'existing-dev',
      dsh: { profile: { bundles: ['custom-bundle'] } },
    })
    await writeFile(join(devDir, 'keep.txt'), 'KEEP\n')

    const exported = await exportSession({
      dshHome: sourceHome,
      id: sessionId,
      invocationCwd: outDir,
      version: '1.2.3',
      now: () => NOW,
    })
    const bytes = new Uint8Array(await readFile(exported.report['output'] as string))
    const result = await importSession({
      dshHome: targetHome,
      bytes,
      version: '2.0.0',
      hostname: HOSTNAME,
      now: () => NOW,
    })
    const sessionsRoot = join(targetHome, 'sessions')
    const expectedDir = sessionDir(sessionsRoot, sourceDir, SessionId(sessionId))
    expect(result.notices).toEqual([])
    expect(result.report).toMatchObject({
      command: 'session import',
      sessionId,
      path: logPath(sessionsRoot, sourceDir, SessionId(sessionId), 'zstd'),
      sessionDir: expectedDir,
      cwd: sourceDir,
      fromVersion: SESSION_FORMAT_VERSION,
      toVersion: SESSION_FORMAT_VERSION,
      migrated: false,
      eventCount: 3,
      inheritedEventCount: 0,
      compression: 'zstd',
      rebind: { applied: false },
      workspace: {
        status: 'updated',
        path: sourceDir,
        archived: true,
        pinned: false,
      },
      config: { created: ['created'], skipped: ['dev'] },
      git: { kind: 'bundle', repositoryRoot: sourceDir, dirty: false },
      fence: {
        state: 'accepted',
        epoch: 1,
        owner: `import:${HOSTNAME}`,
        path: fencePath(expectedDir),
      },
      warnings: [],
    })
    const workspace = result.report['workspace'] as Record<string, unknown>
    expect(typeof workspace['workspaceId']).toBe('string')
    const targetWorkspace = await readWorkspaceFile(targetHome)
    const workspaceId = workspace['workspaceId'] as string
    expect(targetWorkspace.global.workspaceIds).toEqual([workspaceId])
    expect(targetWorkspace.global.archivedSessionIds).toEqual([sessionId])
    expect(targetWorkspace.global.pinnedSessionIds).toEqual([])
    expect(targetWorkspace.tables.workspaces[workspaceId]).toMatchObject({
      path: sourceDir,
      title: 'Imported Workspace',
      sessionIds: [sessionId],
      updatedAt: NOW_ISO,
    })
    expect(await readSessionFence(expectedDir, SessionId(sessionId))).toEqual({
      version: 1,
      state: 'accepted',
      epoch: 1,
      owner: `import:${HOSTNAME}`,
      updatedAt: NOW_ISO,
    })

    const createdManifest = JSON.parse(await readFile(join(targetHome, 'profiles', 'created', 'package.json'), 'utf8')) as Record<string, unknown>
    expect(createdManifest).toEqual({
      name: 'dsh-profile-created',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-headless'] } },
    })
    expect(JSON.parse(await readFile(join(devDir, 'package.json'), 'utf8'))).toEqual({
      name: 'existing-dev',
      dsh: { profile: { bundles: ['custom-bundle'] } },
    })
    expect(await readFile(join(devDir, 'keep.txt'), 'utf8')).toBe('KEEP\n')

    const gitReport = result.report['git'] as Record<string, unknown>
    const bundlePath = join(targetHome, 'transfers', 'imported', encodeSegment(SessionId(sessionId)), 'repo.bundle')
    expect(gitReport['path']).toBe(bundlePath)
    expect(gitReport['hint']).toBe(`git clone ${JSON.stringify(bundlePath)} <target>`)
    const cloneDir = await freshDir('dsh-session-import-clone-')
    await execa('git', ['clone', '-q', bundlePath, cloneDir])
    expect((await execa('git', ['rev-parse', 'HEAD'], { cwd: cloneDir })).stdout.trim()).toBe(head)

    const stored = await withStore(targetHome, async (persistence) => {
      const read = await persistence.open(SessionId(sessionId), 'read')
      const events = (await read.read(0)).events
      const header = read.header
      await read.close()
      return { events, header }
    })
    expect(stored.header.cwd).toBe(sourceDir)
    expect(stored.events[1]).toMatchObject({
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'BASIC-IMPORT' }] },
    })
    expect(await readFile(join(expectedDir, 'session.rebind.json')).catch(() => undefined)).toBeUndefined()

    await withStore(targetHome, async (persistence) => {
      const writer = await persistence.open(SessionId(sessionId), 'write')
      await writer.append(followupEvents(3, 'AFTER-IMPORT'))
      await writer.flush()
      await writer.close()
    })
    const after = await readLogEvents(targetHome, sessionId)
    expect(after).toHaveLength(6)
    expect(after[4]).toMatchObject({
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'AFTER-IMPORT' }] },
    })
    expect(await readSessionFence(expectedDir, SessionId(sessionId))).toMatchObject({
      state: 'accepted',
      epoch: 1,
    })

    const beforeCollision = await readFile(logPath(sessionsRoot, sourceDir, SessionId(sessionId), 'zstd'))
    await expect(importSession({
      dshHome: targetHome,
      bytes,
      version: '2.0.0',
      hostname: HOSTNAME,
      now: () => NOW,
    })).rejects.toThrow(`session "${sessionId}" already exists`)
    await expect(readFile(logPath(sessionsRoot, sourceDir, SessionId(sessionId), 'zstd'))).resolves.toEqual(beforeCollision)
  })

  it('rejects a pre-existing target session directory and an existing id under another cwd', async () => {
    const dir = await freshDir('dsh-session-collide-')
    const home = await freshHome()
    const packageBytes = makePackage({ id: 'dir-collision', cwd: dir })
    const targetDir = sessionDir(join(home, 'sessions'), dir, SessionId('dir-collision'))
    await mkdir(targetDir, { recursive: true })
    await expect(importSession({
      dshHome: home, bytes: packageBytes, version: '1', hostname: HOSTNAME, now: () => NOW,
    })).rejects.toThrow(`target session directory ${JSON.stringify(targetDir)} already exists`)
    expect(await readdir(targetDir)).toEqual([])

    const otherDir = await freshDir('dsh-session-collide-other-')
    const otherHome = await freshHome()
    await createStoredSession({ home: otherHome, id: 'same-id', cwd: otherDir, events: balancedEvents('existing') })
    const otherPackage = makePackage({ id: 'same-id', cwd: dir })
    const otherLog = logPath(join(otherHome, 'sessions'), otherDir, SessionId('same-id'), 'none')
    const before = await readFile(otherLog)
    await expect(importSession({
      dshHome: otherHome, bytes: otherPackage, version: '1', hostname: HOSTNAME, now: () => NOW,
    })).rejects.toThrow('already exists')
    await expect(readFile(otherLog)).resolves.toEqual(before)
    await expect(stat(sessionDir(join(otherHome, 'sessions'), dir, SessionId('same-id')))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rolls back session dir, workspace, and created profiles while preserving a colliding git bundle', async () => {
    const dir = await freshDir('dsh-session-rollback-')
    const otherDir = await freshDir('dsh-session-rollback-other-')
    const home = await freshHome()
    const sessionId = 'rollback-case'
    const priorWorkspace = workspaceDocument({
      defaultWorkspaceId: 'ws-other',
      workspaceIds: ['ws-other'],
      archivedSessionIds: ['keep-archive'],
      pinnedSessionIds: ['keep-pin'],
      workspaces: {
        'ws-other': { path: otherDir, title: 'Other', sessionIds: ['keep-session'] },
      },
    })
    await writeWorkspaceFile(home, priorWorkspace)
    const priorText = await readFile(workspaceStoragePath(home), 'utf8')
    const bundleDir = join(home, 'transfers', 'imported', encodeSegment(SessionId(sessionId)))
    await mkdir(bundleDir, { recursive: true })
    await writeFile(join(bundleDir, 'repo.bundle'), 'KEEP-BUNDLE')
    const bytes = makePackage({
      id: sessionId,
      cwd: dir,
      workspace: {
        version: 1,
        sessionId,
        workspaces: [{
          id: 'ws-src',
          path: dir,
          title: 'Rollback WS',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        }],
        archived: false,
        pinned: false,
      },
      config: { version: 1, profiles: { 'rb-prof': { bundles: ['rollback-bundle'] } } },
      gitBundle: { bytes: strToU8('bundle'), repositoryRoot: dir, dirty: false },
    })
    await expect(importSession({
      dshHome: home, bytes, version: '1', hostname: HOSTNAME, now: () => NOW,
    })).rejects.toThrow('already exists; refusing to overwrite')
    expect(await readFile(join(bundleDir, 'repo.bundle'), 'utf8')).toBe('KEEP-BUNDLE')
    expect(await readFile(workspaceStoragePath(home), 'utf8')).toBe(priorText)
    await expect(stat(join(home, 'profiles', 'rb-prof'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(sessionDir(join(home, 'sessions'), dir, SessionId(sessionId)))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rolls back the session directory when workspace storage is corrupt', async () => {
    const dir = await freshDir('dsh-session-corrupt-ws-')
    const home = await freshHome()
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(workspaceStoragePath(home), '{not-json\n')
    const bytes = makePackage({
      id: 'corrupt-ws',
      cwd: dir,
      workspace: {
        version: 1,
        sessionId: 'corrupt-ws',
        workspaces: [{
          id: 'ws-a',
          path: dir,
          title: 'A',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        }],
        archived: false,
        pinned: false,
      },
    })
    await expect(importSession({
      dshHome: home, bytes, version: '1', hostname: HOSTNAME, now: () => NOW,
    })).rejects.toThrow('workspace storage is not valid JSON')
    await expect(readFile(workspaceStoragePath(home), 'utf8')).resolves.toBe('{not-json\n')
    await expect(stat(sessionDir(join(home, 'sessions'), dir, SessionId('corrupt-ws')))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a missing source cwd without --cwd and invalid --cwd inputs (form A)', async () => {
    const home = await freshHome()
    const missingSource = join(await freshDir('dsh-session-missing-parent-'), 'gone')
    const bytes = makePackage({ id: 'form-a', cwd: missingSource })
    await expect(importSession({
      dshHome: home, bytes, version: '1', hostname: HOSTNAME, now: () => NOW,
    })).rejects.toThrow(`source working directory ${JSON.stringify(missingSource)} does not exist`)
    await expect(stat(join(home, 'sessions', '_no-cwd'))).rejects.toMatchObject({ code: 'ENOENT' })

    const existing = await freshDir('dsh-session-cwd-valid-')
    const validBytes = makePackage({ id: 'invalid-cwd', cwd: missingSource })
    await expect(importSession({
      dshHome: home, bytes: validBytes, cwd: 'relative/dir', version: '1', hostname: HOSTNAME, now: () => NOW,
    })).rejects.toThrow('--cwd must be an absolute path')
    await expect(importSession({
      dshHome: home, bytes: validBytes, cwd: '', version: '1', hostname: HOSTNAME, now: () => NOW,
    })).rejects.toThrow('--cwd needs an existing absolute directory')
    await expect(importSession({
      dshHome: home, bytes: validBytes, cwd: join(existing, 'absent'), version: '1', hostname: HOSTNAME, now: () => NOW,
    })).rejects.toThrow('must be an existing directory')
    const filePath = join(existing, 'plain-file')
    await writeFile(filePath, 'x')
    await expect(importSession({
      dshHome: home, bytes: validBytes, cwd: filePath, version: '1', hostname: HOSTNAME, now: () => NOW,
    })).rejects.toThrow('must be an existing directory')
    await expect(stat(sessionDir(join(home, 'sessions'), missingSource, SessionId('invalid-cwd')))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a session directory moved without rewriting its header (form B)', async () => {
    const home = await freshHome()
    const fromDir = await freshDir('dsh-session-move-from-')
    const toDir = await freshDir('dsh-session-move-to-')
    const sessionId = 'moved-session'
    await createStoredSession({ home, id: sessionId, cwd: fromDir, events: balancedEvents('MOVE-MARK') })
    const sessionsRoot = join(home, 'sessions')
    const fromSessionDir = sessionDir(sessionsRoot, fromDir, SessionId(sessionId))
    const toSessionDir = sessionDir(sessionsRoot, toDir, SessionId(sessionId))
    await mkdir(dirname(toSessionDir), { recursive: true })
    await rename(fromSessionDir, toSessionDir)
    const before = await readFile(logPath(sessionsRoot, toDir, SessionId(sessionId), 'none'))
    await expect(withStore(home, persistence =>
      persistence.open(SessionId(sessionId), 'read'),
    )).rejects.toThrow(`header id "${sessionId}" and cwd identify`)
    await expect(withStore(home, persistence =>
      persistence.open(SessionId(sessionId), 'write'),
    )).rejects.toThrow(`header id "${sessionId}" and cwd identify`)
    await expect(readFile(logPath(sessionsRoot, toDir, SessionId(sessionId), 'none'))).resolves.toEqual(before)
    await expect(stat(fromSessionDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rebinds with --cwd, notifies, preserves event paths, reconciles workspace, and continues writing (form C)', async () => {
    const sourceHome = await freshHome()
    const outDir = await freshDir('dsh-session-rebind-out-')
    const sourceDir = await freshDir('dsh-session-rebind-old-')
    const targetDir = await freshDir('dsh-session-rebind-new-')
    const targetHome = await freshHome()
    const sessionId = 'rebind-form-c'
    const historicalPath = join(sourceDir, 'historical-file.txt')
    await createStoredSession({
      home: sourceHome,
      id: sessionId,
      cwd: sourceDir,
      events: balancedEvents('REBIND-MARK', `path=${historicalPath}`),
    })
    await writeWorkspaceFile(sourceHome, workspaceDocument({
      workspaceIds: ['ws-old', 'ws-unrelated'],
      pinnedSessionIds: [sessionId],
      workspaces: {
        'ws-old': {
          path: sourceDir,
          title: 'Old Title',
          sessionIds: [sessionId, 'other-session'],
        },
        'ws-unrelated': {
          path: '/unrelated',
          title: 'Unrelated',
          sessionIds: ['other-session'],
        },
      },
    }))
    await writeProfile(sourceHome, 'rebind-prof', {
      name: 'rebind-prof',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const exported = await exportSession({
      dshHome: sourceHome, id: sessionId, invocationCwd: outDir, version: '1.0.0', now: () => NOW,
    })
    const bytes = new Uint8Array(await readFile(exported.report['output'] as string))

    await writeWorkspaceFile(targetHome, workspaceDocument({
      defaultWorkspaceId: 'ws-target',
      workspaceIds: ['ws-target', 'ws-extra'],
      archivedSessionIds: ['old-archive'],
      pinnedSessionIds: ['kept-pin'],
      workspaces: {
        'ws-target': {
          path: targetDir,
          title: 'Existing Target',
          sessionIds: ['kept-session'],
        },
        'ws-extra': {
          path: '/somewhere-else',
          title: 'Extra',
          sessionIds: [],
        },
      },
    }))

    const result = await importSession({
      dshHome: targetHome,
      bytes,
      cwd: targetDir,
      version: '2.0.0',
      hostname: HOSTNAME,
      now: () => NOW,
    })
    const sessionsRoot = join(targetHome, 'sessions')
    const expectedDir = sessionDir(sessionsRoot, targetDir, SessionId(sessionId))
    const noticePath = join(expectedDir, 'session.rebind.json')
    expect(result.notices).toEqual([
      `Rebound session "${sessionId}": ${sourceDir} -> ${targetDir}. Historical event paths were not rewritten and may still reference the old location; workspace binding reconciled.`,
    ])
    expect(result.report).toMatchObject({
      path: logPath(sessionsRoot, targetDir, SessionId(sessionId), 'zstd'),
      sessionDir: expectedDir,
      cwd: targetDir,
      rebind: {
        applied: true,
        fromCwd: sourceDir,
        toCwd: targetDir,
        headerRewritten: true,
        originalPathsRetained: true,
        workspaceReconciled: true,
        noticePath,
      },
      workspace: {
        status: 'updated',
        path: targetDir,
        workspaceId: 'ws-target',
        archived: false,
        pinned: true,
      },
      config: { created: ['rebind-prof'], skipped: [] },
      fence: { state: 'accepted', epoch: 1, owner: `import:${HOSTNAME}` },
    })
    expect(JSON.parse(await readFile(noticePath, 'utf8'))).toEqual({
      version: 1,
      sessionId,
      fromCwd: sourceDir,
      toCwd: targetDir,
      reboundAt: NOW_ISO,
      originalPathsRetained: true,
      workspaceReconciled: true,
    })
    const workspace = await readWorkspaceFile(targetHome)
    expect(workspace.global).toEqual({
      initialized: true,
      defaultWorkspaceId: 'ws-target',
      workspaceIds: ['ws-target', 'ws-extra'],
      archivedSessionIds: ['old-archive'],
      pinnedSessionIds: [sessionId, 'kept-pin'],
    })
    expect(workspace.tables.workspaces['ws-target']).toMatchObject({
      path: targetDir,
      title: 'Existing Target',
      sessionIds: ['kept-session', sessionId],
      updatedAt: NOW_ISO,
    })
    expect(workspace.tables.workspaces['ws-extra']).toMatchObject({ sessionIds: [] })

    const stored = await withStore(targetHome, async (persistence) => {
      const read = await persistence.open(SessionId(sessionId), 'read')
      const events = (await read.read(0)).events
      const header = read.header
      await read.close()
      return { events, header }
    })
    expect(stored.header.cwd).toBe(targetDir)
    expect(stored.header.id).toBe(sessionId)
    expect(JSON.stringify(stored.events)).toContain(historicalPath)
    expect(JSON.stringify(stored.events)).not.toContain(targetDir)
    await withStore(targetHome, async (persistence) => {
      const writer = await persistence.open(SessionId(sessionId), 'write')
      await writer.append(followupEvents(3, 'REBOUND-CONTINUES'))
      await writer.flush()
      await writer.close()
    })
    const after = await readLogEvents(targetHome, sessionId)
    expect(after).toHaveLength(6)
    expect(JSON.stringify(after)).toContain('REBOUND-CONTINUES')
    expect(JSON.stringify(after[1])).toContain(historicalPath)
  })

  it('skips rebind when --cwd canonicalizes to the source cwd', async () => {
    const dir = await freshDir('dsh-session-same-cwd-')
    const home = await freshHome()
    const sessionId = 'same-cwd'
    const bytes = makePackage({ id: sessionId, cwd: dir })
    const result = await importSession({
      dshHome: home,
      bytes,
      cwd: `${dir}/`,
      version: '1',
      hostname: HOSTNAME,
      now: () => NOW,
    })
    expect(result.notices).toEqual([])
    expect(result.report).toMatchObject({
      cwd: dir,
      rebind: { applied: false },
      workspace: { status: 'absent' },
    })
    const targetDir = sessionDir(join(home, 'sessions'), dir, SessionId(sessionId))
    await expect(stat(join(targetDir, 'session.rebind.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    const read = await withStore(home, async (persistence) => {
      const handle = await persistence.open(SessionId(sessionId), 'read')
      try {
        return handle.header
      } finally {
        await handle.close()
      }
    })
    expect(read.cwd).toBe(dir)
  })

  it('imports no-cwd sessions into _no-cwd or rebinds them to an explicit --cwd', async () => {
    const sessionId = 'no-cwd-import'
    const bytes = makePackage({ id: sessionId, cwd: null })

    const noCwdHome = await freshHome()
    const placed = await importSession({
      dshHome: noCwdHome, bytes, version: '1', hostname: HOSTNAME, now: () => NOW,
    })
    expect(placed.notices).toEqual([])
    expect(placed.report).toMatchObject({
      cwd: null,
      path: logPath(join(noCwdHome, 'sessions'), undefined, SessionId(sessionId), 'zstd'),
      rebind: { applied: false },
      workspace: { status: 'absent' },
    })

    const rebindHome = await freshHome()
    const targetDir = await freshDir('dsh-session-no-cwd-target-')
    const rebound = await importSession({
      dshHome: rebindHome,
      bytes,
      cwd: targetDir,
      version: '1',
      hostname: HOSTNAME,
      now: () => NOW,
    })
    expect(rebound.notices).toEqual([
      `Rebound session "${sessionId}": (no cwd) -> ${targetDir}. Historical event paths were not rewritten and may still reference the old location; workspace binding reconciled.`,
    ])
    expect(rebound.report).toMatchObject({
      cwd: targetDir,
      rebind: {
        applied: true,
        fromCwd: null,
        toCwd: targetDir,
        headerRewritten: true,
        workspaceReconciled: true,
      },
      workspace: {
        status: 'updated',
        path: targetDir,
        archived: false,
        pinned: false,
      },
    })
    const workspaceReport = rebound.report['workspace'] as Record<string, unknown>
    const workspaceId = workspaceReport['workspaceId'] as string
    const workspace = await readWorkspaceFile(rebindHome)
    expect(workspace.global).toEqual({
      initialized: true,
      workspaceIds: [workspaceId],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    })
    expect(workspace.tables.workspaces[workspaceId]).toMatchObject({
      path: targetDir,
      title: targetDir.split('/').at(-1),
      sessionIds: [sessionId],
    })
    const rebindPath = join(sessionDir(join(rebindHome, 'sessions'), targetDir, SessionId(sessionId)), 'session.rebind.json')
    expect(JSON.parse(await readFile(rebindPath, 'utf8'))).toMatchObject({
      fromCwd: null,
      toCwd: targetDir,
      workspaceReconciled: true,
    })
  })

  it('migrates a v0 package through the official catalog and stays writable', async () => {
    const home = await freshHome()
    const dir = await freshDir('dsh-session-v0-')
    const sessionId = 'v0-import'
    const result = await importSession({
      dshHome: home,
      bytes: v0Package(sessionId, dir),
      version: '1',
      hostname: HOSTNAME,
      now: () => NOW,
    })
    expect(result.notices).toEqual([])
    expect(result.report).toMatchObject({
      sessionId,
      cwd: dir,
      fromVersion: 0,
      toVersion: SESSION_FORMAT_VERSION,
      migrated: true,
      eventCount: 5,
      inheritedEventCount: 0,
      compression: 'zstd',
      rebind: { applied: false },
      fence: { state: 'accepted', epoch: 1, owner: `import:${HOSTNAME}` },
    })
    const events = await readLogEvents(home, sessionId)
    expect(events).toHaveLength(5)
    expect(events.filter(event => event.type === 'system/message')).toHaveLength(1)
    expect(events.map(event => event.seq)).toEqual([0, 1, 2, 3, 4])
    await withStore(home, async (persistence) => {
      const writer = await persistence.open(SessionId(sessionId), 'write')
      await writer.append(followupEvents(5, 'AFTER-V0'))
      await writer.flush()
      await writer.close()
    })
    expect(await readLogEvents(home, sessionId)).toHaveLength(8)
    const noticePath = join(sessionDir(join(home, 'sessions'), dir, SessionId(sessionId)), 'session.rebind.json')
    await expect(stat(noticePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves a seeded inherited prefix on import', async () => {
    const home = await freshHome()
    const dir = await freshDir('dsh-session-seed-')
    const sessionId = 'seed-import'
    const events = [
      { type: 'feedback/record', seq: SessionSeq(0), time: 1, data: { text: 'inherited' } },
      { type: 'session/end-seed', seq: SessionSeq(1), time: 2, data: { inherited: true } },
    ] as SessionEvent[]
    const bytes = makePackage({
      id: sessionId,
      cwd: dir,
      events,
      inheritedEventCount: 1,
      headerOverrides: { isSeeded: true, parentSession: SessionId('parent-session') },
    })
    const result = await importSession({
      dshHome: home, bytes, version: '1', hostname: HOSTNAME, now: () => NOW,
    })
    expect(result.report).toMatchObject({
      inheritedEventCount: 1,
      eventCount: 2,
      migrated: false,
    })
    const handleInfo = await withStore(home, async (persistence) => {
      const handle = await persistence.open(SessionId(sessionId), 'read')
      try {
        return {
          inheritedEventCount: handle.inheritedEventCount,
          header: handle.header,
          events: (await handle.read(0)).events,
        }
      } finally {
        await handle.close()
      }
    })
    expect(handleInfo.inheritedEventCount).toBe(1)
    expect(handleInfo.header.isSeeded).toBe(true)
    expect(handleInfo.header.parentSession).toBe('parent-session')
    expect(handleInfo.events.map(event => event.type)).toEqual(['feedback/record', 'session/end-seed'])
  })
})

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn ssh ${code}`), { code })
}

describe('dsh session transfer', () => {
  it('streams a fenced package over ssh, hands off the source, and rejects revived writes', async () => {
    const home = await freshHome()
    const sourceDir = await freshDir('dsh-session-transfer-src-')
    const sessionId = 'transfer-ok'
    await createStoredSession({
      home, id: sessionId, cwd: sourceDir, events: balancedEvents('TRANSFER-MARK'),
    })
    await writeWorkspaceFile(home, workspaceDocument({
      workspaceIds: ['ws-transfer'],
      workspaces: {
        'ws-transfer': {
          path: sourceDir,
          title: 'Transfer WS',
          sessionIds: [sessionId],
        },
      },
    }))
    await writeProfile(home, 'dev', {
      name: 'dev',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const sourceDirPath = sessionDir(join(home, 'sessions'), sourceDir, SessionId(sessionId))
    const sourceLogPath = logPath(join(home, 'sessions'), sourceDir, SessionId(sessionId), 'none')
    const beforeLog = await readFile(sourceLogPath)
    const remoteReport = {
      command: 'session import',
      sessionId,
      cwd: '/work dir',
      fence: { state: 'accepted', epoch: 1 },
    }
    let invocation: SshInvocation | undefined
    let runnerCalls = 0
    const stderrChunks: string[] = []
    const remoteCommand = buildRemoteCommand('/opt/dsh', '/work dir')
    const result = await transferSession({
      dshHome: home,
      id: sessionId,
      to: 'user@host',
      remoteDsh: '/opt/dsh',
      remoteCwd: '/work dir',
      version: '1.2.3',
      hostname: HOSTNAME,
      now: () => NOW,
      onStderr: (chunk) => { stderrChunks.push(chunk) },
      ssh: async (call) => {
        runnerCalls += 1
        invocation = call
        call.onStderr('remote stderr line\n')
        return {
          code: 0,
          stdout: `remote notice\n${JSON.stringify(remoteReport)}\n`,
          stderr: 'remote stderr line\n',
        }
      },
    })
    expect(runnerCalls).toBe(1)
    expect(stderrChunks).toEqual(['remote stderr line\n'])
    expect(invocation).toBeDefined()
    expect(invocation?.command).toBe('ssh')
    expect(invocation?.args).toEqual([
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=15',
      '--', 'user@host',
      remoteCommand,
    ])
    expect(invocation?.args.join(' ')).not.toContain('StrictHostKeyChecking=no')
    expect(remoteCommand).toBe("'/opt/dsh' 'session' 'import' '-' '--cwd' '/work dir'")
    const sent = parseSessionPackage(invocation?.input as Uint8Array)
    expect(sent.manifest).toMatchObject({
      sessionId,
      sourceCwd: sourceDir,
      compression: 'none',
      sessionFormatVersion: SESSION_FORMAT_VERSION,
      createdAt: NOW_ISO,
      harnessVersion: '1.2.3',
      fence: { required: true, epoch: 1 },
      git: { kind: 'none' },
    })
    expect(sent.workspace).toMatchObject({
      sessionId,
      workspaces: [{ id: 'ws-transfer', path: sourceDir, title: 'Transfer WS' }],
    })
    expect(sent.config).toEqual({
      version: 1,
      profiles: { dev: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    expect(sent.log.events[1]).toMatchObject({
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'TRANSFER-MARK' }] },
    })

    expect(result.notices).toEqual([
      `Source session "${sessionId}" is now handed-off and read-only at epoch 1; source data remains at ${sourceDirPath}.`,
    ])
    expect(result.report).toMatchObject({
      command: 'session transfer',
      sessionId,
      destination: 'user@host',
      source: {
        path: sourceDirPath,
        state: 'handed-off',
        epoch: 1,
        owner: 'transfer:user@host',
        fence: fencePath(sourceDirPath),
      },
      package: {
        bytes: (invocation?.input as Uint8Array).length,
        compression: 'none',
        sessionFormatVersion: SESSION_FORMAT_VERSION,
        eventCount: 3,
        inheritedEventCount: 0,
        fence: { required: true, epoch: 1 },
        workspaceIncluded: true,
        configProfiles: ['dev'],
        git: { kind: 'none', reason: 'working directory is not a git work tree' },
      },
      remote: {
        command: remoteCommand,
        exitCode: 0,
        report: remoteReport,
        stdout: undefined,
      },
      warnings: [],
    })
    expect(await readSessionFence(sourceDirPath, SessionId(sessionId))).toEqual({
      version: 1,
      state: 'handed-off',
      epoch: 1,
      owner: 'transfer:user@host',
      updatedAt: NOW_ISO,
    })
    await expect(readFile(sourceLogPath)).resolves.toEqual(beforeLog)

    await expect(withStore(home, persistence =>
      persistence.open(SessionId(sessionId), 'write'),
    )).rejects.toBeInstanceOf(SessionOwnershipLostError)
    const sourceEvents = await readLogEvents(home, sessionId)
    expect(sourceEvents).toHaveLength(3)
    const exportDir = await freshDir('dsh-session-transfer-export-')
    const exported = await exportSession({
      dshHome: home,
      id: sessionId,
      output: 'handed-off.zip',
      invocationCwd: exportDir,
      version: '1.2.3',
      now: () => NOW,
    })
    expect(exported.report).toMatchObject({
      command: 'session export',
      sessionId,
      sourceCwd: sourceDir,
      eventCount: 3,
    })
    const exportedPackage = parseSessionPackage(await readFile(join(exportDir, 'handed-off.zip')))
    expect(exportedPackage.log.events).toHaveLength(3)
    await expect(readFile(sourceLogPath)).resolves.toEqual(beforeLog)
    await expect(transferSession({
      dshHome: home,
      id: sessionId,
      to: 'user@host',
      version: '1.2.3',
      hostname: HOSTNAME,
      now: () => NOW,
      ssh: async () => {
        runnerCalls += 1
        return { code: 0, stdout: '', stderr: '' }
      },
    })).rejects.toThrow('is already handed-off at epoch 1')
    expect(runnerCalls).toBe(1)
    await expect(readSessionFence(sourceDirPath, SessionId(sessionId))).resolves.toMatchObject({
      state: 'handed-off',
      epoch: 1,
    })
  })

  it('rolls back the handoff marker on definite ssh failure or spawn errors', async () => {
    const home = await freshHome()
    const dir = await freshDir('dsh-session-transfer-fail-')
    const sessionId = 'transfer-fail'
    await createStoredSession({ home, id: sessionId, cwd: dir, events: balancedEvents('FAIL-MARK') })
    const sessionsRoot = join(home, 'sessions')
    const sourceDirPath = sessionDir(sessionsRoot, dir, SessionId(sessionId))
    const sourceLogPath = logPath(sessionsRoot, dir, SessionId(sessionId), 'none')
    const before = await readFile(sourceLogPath)
    const stderrChunks: string[] = []
    await expect(transferSession({
      dshHome: home,
      id: sessionId,
      to: 'user@host',
      version: '1',
      hostname: HOSTNAME,
      now: () => NOW,
      onStderr: (chunk) => { stderrChunks.push(chunk) },
      ssh: async (call) => {
        call.onStderr('remote import failed: collision\n')
        return { code: 1, stdout: '', stderr: 'remote import failed: collision\n' }
      },
    })).rejects.toThrow(new RegExp(
      'failed \\(exit code 1\\): remote import failed: collision.*'
      + 'Source handoff marker was rolled back; session "transfer-fail" remains writable',
      'u',
    ))
    expect(stderrChunks).toEqual(['remote import failed: collision\n'])
    expect(await readSessionFence(sourceDirPath, SessionId(sessionId))).toBeUndefined()
    await expect(readFile(sourceLogPath)).resolves.toEqual(before)
    await withStore(home, async (persistence) => {
      const writer = await persistence.open(SessionId(sessionId), 'write')
      await writer.append(followupEvents(3, 'STILL-WRITABLE'))
      await writer.flush()
      await writer.close()
    })
    expect(await readLogEvents(home, sessionId)).toHaveLength(6)

    for (const code of ['ENOENT', 'EACCES']) {
      const errnoHome = await freshHome()
      const errnoDir = await freshDir(`dsh-session-transfer-${code}-`)
      const errnoId = `spawn-${code}`
      await createStoredSession({ home: errnoHome, id: errnoId, cwd: errnoDir, events: balancedEvents(code) })
      const errnoSourceDir = sessionDir(join(errnoHome, 'sessions'), errnoDir, SessionId(errnoId))
      await expect(transferSession({
        dshHome: errnoHome,
        id: errnoId,
        to: 'user@host',
        version: '1',
        hostname: HOSTNAME,
        now: () => NOW,
        ssh: async () => ({ code: null, stdout: '', stderr: '', error: errnoError(code) }),
      })).rejects.toThrow(new RegExp(`spawn error ${code}.*rolled back.*remains writable`, 'u'))
      expect(await readSessionFence(errnoSourceDir, SessionId(errnoId))).toBeUndefined()
      await expect(withStore(errnoHome, persistence =>
        persistence.open(SessionId(errnoId), 'write').then(handle => handle.close()),
      )).resolves.toBeUndefined()
    }
  })

  it('restores a prior accepted fence exactly after a definite failure', async () => {
    const home = await freshHome()
    const dir = await freshDir('dsh-session-transfer-prior-')
    const sessionId = 'transfer-prior'
    await createStoredSession({ home, id: sessionId, cwd: dir, events: balancedEvents('PRIOR') })
    const sessionsRoot = join(home, 'sessions')
    const sourceDirPath = sessionDir(sessionsRoot, dir, SessionId(sessionId))
    const priorFence = {
      version: 1 as const,
      state: 'accepted' as const,
      epoch: 1,
      owner: 'import:old-host',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    await writeSessionFence(sourceDirPath, priorFence)
    await expect(transferSession({
      dshHome: home,
      id: sessionId,
      to: 'user@host',
      version: '1',
      hostname: HOSTNAME,
      now: () => NOW,
      ssh: async () => ({ code: 2, stdout: '', stderr: 'denied\n' }),
    })).rejects.toThrow('exit code 2')
    expect(await readSessionFence(sourceDirPath, SessionId(sessionId))).toEqual(priorFence)
    await withStore(home, async (persistence) => {
      const writer = await persistence.open(SessionId(sessionId), 'write')
      await writer.append(followupEvents(3, 'AFTER-ROLLBACK'))
      await writer.flush()
      await writer.close()
    })
    expect(await readLogEvents(home, sessionId)).toHaveLength(6)
  })

  it.each([
    ['ssh 255', { code: 255, stdout: '', stderr: 'Connection closed' }, 'exit code 255'],
    ['signal', { code: null, stdout: '', stderr: '', signal: 'SIGTERM' as const }, 'terminated by signal SIGTERM'],
    ['null exit', { code: null, stdout: '', stderr: '' }, 'no exit code'],
    ['timeout', { code: null, stdout: '', stderr: '', timedOut: true }, 'timeout'],
    ['spawn EIO', { code: null, stdout: '', stderr: '', error: errnoError('EIO') }, 'spawn error EIO'],
  ] as const)('keeps the source handed-off when the remote outcome is unknown (%s)', async (_label, sshResult, diagnostic) => {
    const home = await freshHome()
    const dir = await freshDir('dsh-session-transfer-unknown-')
    const sessionId = 'transfer-unknown'
    await createStoredSession({ home, id: sessionId, cwd: dir, events: balancedEvents('UNKNOWN') })
    const sessionsRoot = join(home, 'sessions')
    const sourceDirPath = sessionDir(sessionsRoot, dir, SessionId(sessionId))
    const sourceLogPath = logPath(sessionsRoot, dir, SessionId(sessionId), 'none')
    const before = await readFile(sourceLogPath)
    await expect(transferSession({
      dshHome: home,
      id: sessionId,
      to: 'user@host',
      version: '1',
      hostname: HOSTNAME,
      now: () => NOW,
      ssh: async () => sshResult,
    })).rejects.toThrow(`ended with an unknown result (${diagnostic}); source session "${sessionId}" remains handed-off and read-only at epoch 1`)
    expect(await readSessionFence(sourceDirPath, SessionId(sessionId))).toMatchObject({
      state: 'handed-off',
      epoch: 1,
      owner: 'transfer:user@host',
    })
    await expect(readFile(sourceLogPath)).resolves.toEqual(before)
    await expect(withStore(home, persistence =>
      persistence.open(SessionId(sessionId), 'write'),
    )).rejects.toBeInstanceOf(SessionOwnershipLostError)
    expect(await readLogEvents(home, sessionId)).toHaveLength(3)
  })

  it('keeps the source handed-off when the ssh runner throws', async () => {
    const home = await freshHome()
    const dir = await freshDir('dsh-session-transfer-throw-')
    const sessionId = 'transfer-throw'
    await createStoredSession({ home, id: sessionId, cwd: dir, events: balancedEvents('THROW') })
    const sessionsRoot = join(home, 'sessions')
    const sourceDirPath = sessionDir(sessionsRoot, dir, SessionId(sessionId))
    await expect(transferSession({
      dshHome: home,
      id: sessionId,
      to: 'user@host',
      version: '1',
      hostname: HOSTNAME,
      now: () => NOW,
      ssh: async () => { throw new Error('socket hang up') },
    })).rejects.toThrow(new RegExp(
      'ended with an unknown result \\(socket hang up\\); '
      + 'source session "transfer-throw" remains handed-off and read-only at epoch 1',
      'u',
    ))
    expect(await readSessionFence(sourceDirPath, SessionId(sessionId))).toMatchObject({
      state: 'handed-off',
      epoch: 1,
    })
    await expect(withStore(home, persistence =>
      persistence.open(SessionId(sessionId), 'write'),
    )).rejects.toBeInstanceOf(SessionOwnershipLostError)
  })

  it('rejects malformed destinations and remote options before touching the source', async () => {
    const home = await freshHome()
    const dir = await freshDir('dsh-session-transfer-validate-')
    const sessionId = 'transfer-validate'
    await createStoredSession({ home, id: sessionId, cwd: dir, events: balancedEvents('VALIDATE') })
    const sourceDirPath = sessionDir(join(home, 'sessions'), dir, SessionId(sessionId))
    let calls = 0
    const ssh = async (): Promise<SshResult> => {
      calls += 1
      return { code: 0, stdout: '', stderr: '' }
    }
    for (const to of ['', '-', '-host', 'user@-host', 'user@host extra', 'a@@b', '@host', 'user@', 'a@b@c', 'user@host;rm']) {
      await expect(transferSession({
        dshHome: home, id: sessionId, to, version: '1', hostname: HOSTNAME, now: () => NOW, ssh,
      })).rejects.toThrow(/--to/u)
    }
    for (const remoteDsh of ['', '-x', 'dsh session', 'dsh;rm', '/opt/dsh --flag', '$HOME/dsh']) {
      await expect(transferSession({
        dshHome: home, id: sessionId, to: 'user@host', remoteDsh, version: '1', hostname: HOSTNAME, now: () => NOW, ssh,
      })).rejects.toThrow(/--remote-dsh/u)
    }
    for (const remoteCwd of ['', 'relative', './path']) {
      await expect(transferSession({
        dshHome: home, id: sessionId, to: 'user@host', remoteCwd, version: '1', hostname: HOSTNAME, now: () => NOW, ssh,
      })).rejects.toThrow('--remote-cwd must be an absolute path')
    }
    expect(calls).toBe(0)
    expect(await readSessionFence(sourceDirPath, SessionId(sessionId))).toBeUndefined()
  })

  it('rejects active writers, open turns, missing sessions, and refused handoff without a marker', async () => {
    const home = await freshHome()
    const dir = await freshDir('dsh-session-transfer-idle-')
    const sessionId = 'transfer-idle'
    await createStoredSession({ home, id: sessionId, cwd: dir, events: balancedEvents('IDLE') })
    const sourceDirPath = sessionDir(join(home, 'sessions'), dir, SessionId(sessionId))
    const sourceLogPath = logPath(join(home, 'sessions'), dir, SessionId(sessionId), 'none')
    const before = await readFile(sourceLogPath)
    let calls = 0
    const ssh = async (): Promise<SshResult> => {
      calls += 1
      return { code: 0, stdout: '', stderr: '' }
    }
    const ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root: join(home, 'sessions'), compression: 'none' })
    try {
      const writer = await ctx.sessionPersistence.open(SessionId(sessionId), 'write')
      await expect(transferSession({
        dshHome: home, id: sessionId, to: 'user@host', version: '1', hostname: HOSTNAME, now: () => NOW, ssh,
      })).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
      await writer.close()
    } finally {
      await ctx.fiber.dispose()
    }
    expect(await readSessionFence(sourceDirPath, SessionId(sessionId))).toBeUndefined()
    expect(calls).toBe(0)

    const openTurnHome = await freshHome()
    const openTurnDir = await freshDir('dsh-session-transfer-openturn-')
    await createStoredSession({
      home: openTurnHome,
      id: 'open-turn-transfer',
      cwd: openTurnDir,
      events: [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }] as SessionEvent[],
    })
    const openTurnDirPath = sessionDir(join(openTurnHome, 'sessions'), openTurnDir, SessionId('open-turn-transfer'))
    await expect(transferSession({
      dshHome: openTurnHome,
      id: 'open-turn-transfer',
      to: 'user@host',
      version: '1',
      hostname: HOSTNAME,
      now: () => NOW,
      ssh,
    })).rejects.toThrow('is not idle')
    expect(await readSessionFence(openTurnDirPath, SessionId('open-turn-transfer'))).toBeUndefined()
    expect(calls).toBe(0)

    await expect(transferSession({
      dshHome: home, id: 'does-not-exist', to: 'user@host', version: '1', hostname: HOSTNAME, now: () => NOW, ssh,
    })).rejects.toThrow(/not found/i)
    expect(calls).toBe(0)
    await expect(readFile(sourceLogPath)).resolves.toEqual(before)

    await writeSessionFence(sourceDirPath, {
      version: 1,
      state: 'handed-off',
      epoch: 3,
      owner: 'transfer:earlier@host',
      updatedAt: NOW_ISO,
    })
    await expect(transferSession({
      dshHome: home, id: sessionId, to: 'user@host', version: '1', hostname: HOSTNAME, now: () => NOW, ssh,
    })).rejects.toThrow('is already handed-off at epoch 3')
    expect(calls).toBe(0)
  })
})

describe('dsh session runSession', () => {
  it('writes export reports to stdout and errors to stderr', async () => {
    const home = await freshHome()
    const dir = await freshDir('dsh-session-run-export-')
    await createStoredSession({ home, id: 'run-export', cwd: dir, events: balancedEvents('RUN-EXPORT') })
    const out: string[] = []
    const err: string[] = []
    const code = await runSession(
      { mode: 'session', command: 'export', id: 'run-export', output: 'pkg.zip' },
      { dshHome: home, invocationCwd: dir, version: '1', stdout: text => out.push(text), stderr: text => err.push(text) },
    )
    expect(code).toBe(0)
    expect(err).toEqual([])
    expect(out).toHaveLength(1)
    const report = JSON.parse(out[0] as string) as Record<string, unknown>
    expect(report).toMatchObject({
      command: 'session export',
      sessionId: 'run-export',
      output: join(dir, 'pkg.zip'),
    })
    await expect(stat(join(dir, 'pkg.zip'))).resolves.toBeDefined()

    const errorOut: string[] = []
    const errorErr: string[] = []
    const failed = await runSession(
      { mode: 'session', command: 'export', id: 'missing-run', output: undefined },
      { dshHome: home, invocationCwd: dir, version: '1', stdout: text => errorOut.push(text), stderr: text => errorErr.push(text) },
    )
    expect(failed).toBe(1)
    expect(errorOut).toEqual([])
    expect(errorErr).toHaveLength(1)
    expect(errorErr[0]).toMatch(/^dsh session: .*not found/is)
  })

  it('imports from a relative file and from stdin with notices before the JSON report', async () => {
    const sourceDir = await freshDir('dsh-session-run-src-')
    const targetDir = await freshDir('dsh-session-run-target-')
    const fileDir = await freshDir('dsh-session-run-files-')
    const fileHome = await freshHome()
    const packageBytes = makePackage({ id: 'run-import-file', cwd: sourceDir })
    await writeFile(join(fileDir, 'pkg.zip'), packageBytes)
    const out: string[] = []
    const err: string[] = []
    const code = await runSession(
      { mode: 'session', command: 'import', file: 'pkg.zip', cwd: targetDir },
      { dshHome: fileHome, invocationCwd: fileDir, version: '1', stdout: text => out.push(text), stderr: text => err.push(text) },
    )
    expect(code).toBe(0)
    expect(err).toEqual([])
    expect(out[0]).toContain('Rebound session "run-import-file"')
    expect(out).toHaveLength(2)
    const fileReport = JSON.parse(out[1] as string) as Record<string, unknown>
    expect(fileReport).toMatchObject({
      command: 'session import',
      sessionId: 'run-import-file',
      cwd: targetDir,
      rebind: { applied: true, fromCwd: sourceDir, toCwd: targetDir },
    })

    const stdinHome = await freshHome()
    const stdinOut: string[] = []
    const stdinErr: string[] = []
    const stdinBytes = makePackage({ id: 'run-import-stdin', cwd: sourceDir })
    const stdinCode = await runSession(
      { mode: 'session', command: 'import', file: '-' },
      {
        dshHome: stdinHome,
        invocationCwd: fileDir,
        version: '1',
        stdin: Readable.from([Buffer.from(stdinBytes)]),
        stdout: text => stdinOut.push(text),
        stderr: text => stdinErr.push(text),
      },
    )
    expect(stdinCode).toBe(0)
    expect(stdinErr).toEqual([])
    expect(stdinOut).toHaveLength(1)
    expect(JSON.parse(stdinOut[0] as string)).toMatchObject({
      command: 'session import',
      sessionId: 'run-import-stdin',
      cwd: sourceDir,
    })

    const badOut: string[] = []
    const badErr: string[] = []
    const badCode = await runSession(
      { mode: 'session', command: 'import', file: '-' },
      {
        dshHome: await freshHome(),
        invocationCwd: fileDir,
        version: '1',
        stdin: Readable.from([Buffer.from('not a zip')]),
        stdout: text => badOut.push(text),
        stderr: text => badErr.push(text),
      },
    )
    expect(badCode).toBe(1)
    expect(badOut).toEqual([])
    expect(badErr.join('')).toMatch(/^dsh session: /u)
  })

  it('returns exit code 1 for transfer validation failures', async () => {
    const home = await freshHome()
    const out: string[] = []
    const err: string[] = []
    const code = await runSession(
      { mode: 'session', command: 'transfer', id: 'any', to: '-evil', remoteDsh: undefined, remoteCwd: undefined },
      { dshHome: home, invocationCwd: home, version: '1', stdout: text => out.push(text), stderr: text => err.push(text) },
    )
    expect(code).toBe(1)
    expect(out).toEqual([])
    expect(err.join('')).toContain('--to')
  })
})
