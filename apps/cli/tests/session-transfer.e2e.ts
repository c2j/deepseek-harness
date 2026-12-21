/**
 * Dual-install session transfer end-to-end: two isolated packed installations
 * with their own homes prove export -> import -> resume continuity through a
 * mock provider memory marker, then ssh transfer orchestration and source
 * revival write rejection.
 */

import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { hostname as osHostname } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionId } from '@deepseek-ai/dsh-session'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { encodeSegment, fencePath, readSessionFence, sessionDir } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { execa } from 'execa'
import { unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { workspaceStoragePath } from '../src/session-package.ts'
import { buildRemoteCommand } from '../src/session.ts'
import { assertInstalledTree, createPackedInstallation } from './profiles/packed-installation.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const built = existsSync(join(root, 'apps/cli/lib/bin.js'))
  && existsSync(join(root, 'native/system/packages/entry/lib/index.js'))
  && existsSync(join(root, 'native/system/packages', `${process.platform}-${process.arch}`, 'package.json'))

const SPAWN_TIMEOUT_MS = 120_000
const API_KEY = 'phase1-session-transfer-key'
const FIRST_TASK = 'Remember this codeword: ZEBRA-7419. Reply with exactly STORED.'
const SECOND_TASK = 'Recall the codeword I gave you earlier. Reply with just that codeword.'
const SENTINELS = [
  'HOME-CREDENTIALS-SENTINEL-7419',
  'HOME-ENV-SENTINEL-7419',
  'LOCAL-ENV-SENTINEL-7419',
  'LOCAL-CREDENTIALS-SENTINEL-7419',
  'LOCAL-SECRET-SENTINEL-7419',
  'LOCAL-TOKEN-SENTINEL-7419',
  'PROFILE-PATCH-SENTINEL-7419',
]

interface CliResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

interface PackedPaths {
  readonly installation: string
  readonly environment: NodeJS.ProcessEnv
}

function binPath(installation: string): string {
  return join(installation, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
}

async function runPackedCli(
  packed: PackedPaths,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<CliResult> {
  const result = await execa(process.execPath, [binPath(packed.installation), ...args], {
    cwd,
    input: '',
    timeout: SPAWN_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    reject: false,
    env,
    extendEnv: false,
  })
  if (result.timedOut) {
    throw new Error(`packed dsh did not exit within ${SPAWN_TIMEOUT_MS / 1_000}s. stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  }
  return { code: result.exitCode ?? -1, stdout: result.stdout, stderr: result.stderr }
}

function parseJsonLines(stdout: string): Record<string, unknown>[] {
  return stdout.trim().split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

function parseLastJson(stdout: string): Record<string, unknown> {
  const lines = stdout.trim().split('\n').filter(line => line.trim().length > 0)
  const last = lines.at(-1)
  if (last === undefined) throw new Error('expected a JSON report, got empty stdout')
  return JSON.parse(last) as Record<string, unknown>
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

describe('dual-install session transfer e2e', () => {
  it.skipIf(!built || process.platform === 'win32')('exports, imports and resumes across installations, transfers over ssh, and rejects revived source writes', {
    timeout: 900_000,
    retry: 0,
  }, async () => {
    const fixture = await createPackedInstallation('dsh-session-transfer-e2e-', [], {
      includeHostPlatformPackage: true,
    })
    const { temporary, installation, home: homeA, environment: baseEnvironment } = fixture
    const installationB = join(temporary, 'installation-b')
    await cp(installation, installationB, { recursive: true, verbatimSymlinks: true })
    await assertInstalledTree(installationB)

    const packedA: PackedPaths = { installation, environment: baseEnvironment }
    const packedB: PackedPaths = { installation: installationB, environment: baseEnvironment }
    const homeB = join(temporary, 'home-b')
    const homeT = join(temporary, 'home-t')
    const cwdA = join(temporary, 'project-a')
    const cwdB = join(temporary, 'project-b')
    const cwdT = join(temporary, 'project-t')
    for (const dir of [homeB, homeT, cwdA, cwdB, cwdT]) await mkdir(dir, { recursive: true, mode: 0o700 })
    const projectA = await realpath(cwdA)
    const projectB = await realpath(cwdB)
    const projectT = await realpath(cwdT)

    const envFor = (home: string, agentLabel: string, extra: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv => (
      Object.fromEntries(Object.entries({
        ...baseEnvironment,
        DSH_HOME: home,
        DSH_AGENTS_HOME: join(temporary, `agents-${agentLabel}`),
        DSH_TELEMETRY_DISABLED: '1',
        ...extra,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined))
    )

    // Source working directory is a git repository with its own initial commit.
    await writeFile(join(projectA, 'README.md'), '# phase1 source project\n')
    await execa('git', ['init', '-q'], { cwd: projectA })
    await execa('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', 'README.md'], { cwd: projectA })
    await execa('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'], { cwd: projectA })

    let sessionId = ''
    await (async () => {
      const server = await startMockLlmServer({
        sequence: ['success'],
        apiKey: API_KEY,
        successText: 'STORED',
      })
      try {
        const first = await runPackedCli(
          packedA,
          ['--profile', 'headless', '--json', FIRST_TASK],
          envFor(homeA, 'a', {
            DEEPSEEK_API_KEY: API_KEY,
            DEEPSEEK_BASE_URL: server.baseURL,
          }),
          projectA,
        )
        expect(first.code, `${first.stdout}\n${first.stderr}`).toBe(0)
        expect(first.stderr).toBe('')
        const events = parseJsonLines(first.stdout)
        expect(events[0]).toMatchObject({ type: 'session', cwd: projectA })
        sessionId = String(events[0]?.sessionId)
        expect(sessionId).toMatch(/^session-/u)
        expect(events.at(-1)).toMatchObject({ type: 'final', text: 'STORED' })
        expect(server.requests.length).toBeGreaterThan(0)
        expect(JSON.stringify(server.requests.map(request => request.body))).toContain(FIRST_TASK)
      } finally {
        await server.close()
      }
    })()

    const sourceSessionDir = sessionDir(join(homeA, 'sessions'), projectA, SessionId(sessionId))
    const sourceLogPath = join(sourceSessionDir, 'session.v4.jsonl.zstd')
    const sourceLogBefore = await readFile(sourceLogPath)

    // Sensitive source files and a profile patch sentinel must never enter the package.
    await writeFile(join(homeA, '.credentials.yaml'), 'token: HOME-CREDENTIALS-SENTINEL-7419\n')
    await writeFile(join(homeA, '.env'), 'API_KEY=HOME-ENV-SENTINEL-7419\n')
    await writeFile(join(projectA, '.env'), 'LOCAL_KEY=LOCAL-ENV-SENTINEL-7419\n')
    await writeFile(join(projectA, 'credentials.json'), '{"secret":"LOCAL-CREDENTIALS-SENTINEL-7419"}\n')
    await writeFile(join(projectA, 'secret.txt'), 'LOCAL-SECRET-SENTINEL-7419\n')
    await writeFile(join(projectA, 'token.txt'), 'LOCAL-TOKEN-SENTINEL-7419\n')
    const profileDev = join(homeA, 'profiles', 'dev')
    await mkdir(profileDev, { recursive: true })
    await writeFile(join(profileDev, 'package.json'), `${JSON.stringify({
      name: 'dsh-profile-dev',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    }, null, 2)}\n`)
    await writeFile(join(profileDev, 'cordis.patch.yml'), '# PROFILE-PATCH-SENTINEL-7419\n[]\n')
    await mkdir(join(homeA, 'storages'), { recursive: true })
    await writeFile(workspaceStoragePath(homeA), `${JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: {
        initialized: true,
        workspaceIds: ['ws-phase1'],
        archivedSessionIds: [],
        pinnedSessionIds: [sessionId],
      },
      tables: {
        workspaces: {
          'ws-phase1': {
            path: projectA,
            title: 'Phase1 Source Workspace',
            sessionIds: [sessionId],
            createdAt: '2026-12-22T00:00:00.000Z',
            updatedAt: '2026-12-22T00:00:00.000Z',
          },
        },
      },
    }, null, 2)}\n`)

    // Export from installation A.
    const packagePath = join(temporary, 'session-package.zip')
    const exported = await runPackedCli(
      packedA,
      ['session', 'export', sessionId, '--output', packagePath],
      envFor(homeA, 'a'),
      projectA,
    )
    expect(exported.code, `${exported.stdout}\n${exported.stderr}`).toBe(0)
    expect(exported.stderr).toBe('')
    const exportReport = parseLastJson(exported.stdout)
    expect(exportReport).toMatchObject({
      command: 'session export',
      sessionId,
      output: packagePath,
      sessionFormatVersion: 4,
      sourceCwd: projectA,
      compression: 'zstd',
      workspace: { included: true, records: 1, archived: false, pinned: true },
      config: { included: true, profiles: ['dev', 'headless'] },
      git: { kind: 'bundle', dirty: true },
      fence: { required: false, epoch: 0 },
      warnings: [expect.stringContaining('uncommitted changes')],
    })
    const packageBytes = await readFile(packagePath)
    const archive = unzipSync(packageBytes)
    expect(Object.keys(archive).sort()).toEqual([
      'config.json',
      'manifest.json',
      'repo.bundle',
      'session.jsonl',
      'workspace.json',
    ])
    const manifest = JSON.parse(Buffer.from(archive['manifest.json'] as Uint8Array).toString('utf8')) as Record<string, unknown>
    expect(manifest).toMatchObject({
      sessionId,
      sessionFormatVersion: 4,
      sourceCwd: projectA,
      compression: 'zstd',
      fence: { required: false, epoch: 0 },
      git: { kind: 'bundle' },
    })
    const packageText = Object.values(archive).map(bytes => Buffer.from(bytes).toString('utf8')).join('\n')
    for (const sentinel of SENTINELS) expect(packageText, sentinel).not.toContain(sentinel)
    expect(packageText).toContain('@deepseek-ai/dsh-base')
    expect(packageText).toContain('Phase1 Source Workspace')
    await expect(readFile(sourceLogPath)).resolves.toEqual(sourceLogBefore)

    // Import into installation B with explicit rebind to a different working directory.
    const imported = await runPackedCli(
      packedB,
      ['session', 'import', packagePath, '--cwd', projectB],
      envFor(homeB, 'b'),
      projectB,
    )
    expect(imported.code, `${imported.stdout}\n${imported.stderr}`).toBe(0)
    expect(imported.stderr).toBe('')
    expect(imported.stdout).toContain(`Rebound session "${sessionId}"`)
    const importReport = parseLastJson(imported.stdout)
    expect(importReport).toMatchObject({
      command: 'session import',
      sessionId,
      cwd: projectB,
      fromVersion: 4,
      toVersion: 4,
      migrated: false,
      rebind: {
        applied: true,
        fromCwd: projectA,
        toCwd: projectB,
        headerRewritten: true,
        originalPathsRetained: true,
        workspaceReconciled: true,
      },
      workspace: { status: 'updated', path: projectB, archived: false, pinned: true },
      config: { created: ['dev', 'headless'] },
      git: { kind: 'bundle', dirty: true },
      fence: { state: 'accepted', epoch: 1 },
    })
    const targetBSessionDir = sessionDir(join(homeB, 'sessions'), projectB, SessionId(sessionId))
    expect(await readSessionFence(targetBSessionDir, SessionId(sessionId))).toMatchObject({
      version: 1,
      state: 'accepted',
      epoch: 1,
      owner: `import:${osHostname()}`,
    })
    expect(existsSync(join(targetBSessionDir, 'session.rebind.json'))).toBe(true)
    expect(JSON.parse(await readFile(join(targetBSessionDir, 'session.rebind.json'), 'utf8'))).toMatchObject({
      sessionId,
      fromCwd: projectA,
      toCwd: projectB,
      originalPathsRetained: true,
      workspaceReconciled: true,
    })
    expect(JSON.parse(await readFile(join(homeB, 'profiles', 'dev', 'package.json'), 'utf8'))).toMatchObject({
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const workspaceB = JSON.parse(await readFile(workspaceStoragePath(homeB), 'utf8')) as {
      global: { workspaceIds: string[]; pinnedSessionIds: string[] }
      tables: { workspaces: Record<string, { path: string; sessionIds: string[] }> }
    }
    expect(workspaceB.global.pinnedSessionIds).toEqual([sessionId])
    expect(Object.values(workspaceB.tables.workspaces)).toContainEqual(expect.objectContaining({
      path: projectB,
      sessionIds: [sessionId],
    }))
    expect(existsSync(join(homeB, 'transfers', 'imported', encodeSegment(sessionId), 'repo.bundle'))).toBe(true)
    expect(importReport.git).toMatchObject({
      path: join(homeB, 'transfers', 'imported', encodeSegment(sessionId), 'repo.bundle'),
      dirty: true,
    })

    // Resume the imported session on installation B; the mock request must contain prior history.
    await (async () => {
      const server = await startMockLlmServer({
        sequence: ['success'],
        apiKey: API_KEY,
        successText: 'ZEBRA-7419',
      })
      try {
        const resumed = await runPackedCli(
          packedB,
          ['--profile', 'headless', '--json', '--session-id', sessionId, SECOND_TASK],
          envFor(homeB, 'b', {
            DEEPSEEK_API_KEY: API_KEY,
            DEEPSEEK_BASE_URL: server.baseURL,
          }),
          projectB,
        )
        expect(resumed.code, `${resumed.stdout}\n${resumed.stderr}`).toBe(0)
        expect(resumed.stderr).toBe('')
        const events = parseJsonLines(resumed.stdout)
        expect(events[0]).toMatchObject({ type: 'session', sessionId, cwd: projectB })
        expect(events.at(-1)).toMatchObject({ type: 'final', text: 'ZEBRA-7419' })
        expect(events.some(event => event.type === 'error')).toBe(false)
        expect(server.requests.length).toBeGreaterThan(0)
        const transcript = JSON.stringify(server.requests.map(request => request.body))
        expect(transcript).toContain(FIRST_TASK)
        expect(transcript).toContain('STORED')
        expect(transcript).toContain(SECOND_TASK)
      } finally {
        await server.close()
      }
    })()

    // Transfer the still-single-turn source session over ssh to the second installation.
    const remoteDsh = join(temporary, 'remote-dsh')
    const fakeSsh = join(temporary, 'fake-bin', 'ssh')
    const sshArgsLog = join(temporary, 'ssh-args.log')
    await mkdir(join(temporary, 'fake-bin'), { recursive: true })
    await writeFile(remoteDsh, [
      '#!/bin/sh',
      `export DSH_HOME=${shellQuote(homeT)}`,
      `export DSH_AGENTS_HOME=${shellQuote(join(temporary, 'agents-t'))}`,
      'export DSH_TELEMETRY_DISABLED=1',
      `exec ${shellQuote(process.execPath)} ${shellQuote(binPath(installationB))} "$@"`,
      '',
    ].join('\n'))
    await chmod(remoteDsh, 0o755)
    await writeFile(fakeSsh, [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > ${shellQuote(sshArgsLog)}`,
      'found=0',
      'while [ "$#" -gt 0 ]; do',
      '  arg="$1"',
      '  shift',
      '  if [ "$arg" = "--" ]; then found=1; break; fi',
      'done',
      'if [ "$found" -ne 1 ] || [ "$#" -lt 2 ]; then',
      '  echo "fake ssh: malformed invocation" >&2',
      '  exit 64',
      'fi',
      'dest="$1"',
      'shift',
      'if [ "$#" -ne 1 ]; then',
      '  echo "fake ssh: expected one remote command, got $#" >&2',
      '  exit 64',
      'fi',
      'exec /bin/sh -c "$1"',
      '',
    ].join('\n'))
    await chmod(fakeSsh, 0o755)
    const transferEnv = envFor(homeA, 'a', {
      PATH: `${join(temporary, 'fake-bin')}:${baseEnvironment.PATH ?? ''}`,
    })
    const transfer = await runPackedCli(
      packedA,
      ['session', 'transfer', sessionId, '--to', 'user@host', '--remote-dsh', remoteDsh, '--remote-cwd', projectT],
      transferEnv,
      projectA,
    )
    expect(transfer.code, `${transfer.stdout}\n${transfer.stderr}`).toBe(0)
    expect(transfer.stderr).toBe('')
    expect(transfer.stdout).toContain(`Source session "${sessionId}" is now handed-off and read-only at epoch 1`)
    const transferReport = parseLastJson(transfer.stdout)
    const remoteCommand = buildRemoteCommand(remoteDsh, projectT)
    expect(transferReport).toMatchObject({
      command: 'session transfer',
      sessionId,
      destination: 'user@host',
      source: {
        path: sourceSessionDir,
        state: 'handed-off',
        epoch: 1,
        owner: 'transfer:user@host',
        fence: fencePath(sourceSessionDir),
      },
      package: {
        fence: { required: true, epoch: 1 },
        workspaceIncluded: true,
        configProfiles: ['dev', 'headless'],
        git: { kind: 'bundle', dirty: true },
      },
      remote: {
        command: remoteCommand,
        exitCode: 0,
        report: {
          command: 'session import',
          sessionId,
          cwd: projectT,
          rebind: {
            applied: true,
            fromCwd: projectA,
            toCwd: projectT,
          },
          fence: { state: 'accepted', epoch: 1 },
        },
      },
      warnings: [expect.stringContaining('uncommitted changes')],
    })
    const sshArgs = (await readFile(sshArgsLog, 'utf8')).trimEnd().split('\n')
    expect(sshArgs).toEqual([
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=15',
      '--', 'user@host',
      remoteCommand,
    ])
    expect(sshArgs.join(' ')).not.toContain('StrictHostKeyChecking=no')

    const sourceFence = await readSessionFence(sourceSessionDir, SessionId(sessionId))
    expect(sourceFence).toMatchObject({
      version: 1,
      state: 'handed-off',
      epoch: 1,
      owner: 'transfer:user@host',
    })
    await expect(readFile(sourceLogPath)).resolves.toEqual(sourceLogBefore)

    const targetSessionDir = sessionDir(join(homeT, 'sessions'), projectT, SessionId(sessionId))
    expect(await readSessionFence(targetSessionDir, SessionId(sessionId))).toMatchObject({
      version: 1,
      state: 'accepted',
      epoch: 1,
      owner: `import:${osHostname()}`,
    })
    expect(JSON.parse(await readFile(join(targetSessionDir, 'session.rebind.json'), 'utf8'))).toMatchObject({
      sessionId,
      fromCwd: projectA,
      toCwd: projectT,
    })
    expect(existsSync(join(homeT, 'transfers', 'imported', encodeSegment(sessionId), 'repo.bundle'))).toBe(true)

    // The transferred target remains writable, proving the accepted fence permits remote continuation.
    await (async () => {
      const server = await startMockLlmServer({
        sequence: ['success'],
        apiKey: API_KEY,
        successText: 'ZEBRA-7419',
      })
      try {
        const resumed = await runPackedCli(
          packedB,
          ['--profile', 'headless', '--json', '--session-id', sessionId, SECOND_TASK],
          envFor(homeT, 't', {
            DEEPSEEK_API_KEY: API_KEY,
            DEEPSEEK_BASE_URL: server.baseURL,
          }),
          projectT,
        )
        expect(resumed.code, `${resumed.stdout}\n${resumed.stderr}`).toBe(0)
        expect(resumed.stderr).toBe('')
        const events = parseJsonLines(resumed.stdout)
        expect(events[0]).toMatchObject({ type: 'session', sessionId, cwd: projectT })
        expect(events.at(-1)).toMatchObject({ type: 'final', text: 'ZEBRA-7419' })
        const transcript = JSON.stringify(server.requests.map(request => request.body))
        expect(transcript).toContain(FIRST_TASK)
        expect(transcript).toContain('STORED')
      } finally {
        await server.close()
      }
    })()

    // The handed-off source remains readable for export/audit.
    const handedOffExport = await runPackedCli(
      packedA,
      ['session', 'export', sessionId, '--output', join(temporary, 'handed-off-export.zip')],
      envFor(homeA, 'a'),
      projectA,
    )
    expect(handedOffExport.code, `${handedOffExport.stdout}\n${handedOffExport.stderr}`).toBe(0)
    expect(parseLastJson(handedOffExport.stdout)).toMatchObject({
      command: 'session export',
      sessionId,
      sourceCwd: projectA,
      fence: { required: false, epoch: 0 },
    })
    await expect(readFile(sourceLogPath)).resolves.toEqual(sourceLogBefore)

    // A revived source process attempts a resume/write and must be rejected before any model request.
    await (async () => {
      const server = await startMockLlmServer({
        sequence: ['success'],
        apiKey: API_KEY,
        successText: 'SHOULD-NOT-RUN',
      })
      try {
        const revived = await runPackedCli(
          packedA,
          ['--profile', 'headless', '--json', '--session-id', sessionId, 'Attempt to append after source handoff.'],
          envFor(homeA, 'a', {
            DEEPSEEK_API_KEY: API_KEY,
            DEEPSEEK_BASE_URL: server.baseURL,
          }),
          projectA,
        )
        expect(revived.code).toBe(1)
        const events = parseJsonLines(revived.stdout)
        const errorEvent = events.find(event => event['type'] === 'error')
        expect(String(errorEvent?.['message'])).toContain('write ownership was lost')
        expect(revived.stderr).toContain('write ownership was lost')
        expect(server.requests).toHaveLength(0)
      } finally {
        await server.close()
      }
    })()
    await expect(readFile(sourceLogPath)).resolves.toEqual(sourceLogBefore)
    expect(await readSessionFence(sourceSessionDir, SessionId(sessionId))).toMatchObject({
      state: 'handed-off',
      epoch: 1,
    })
  })
})
