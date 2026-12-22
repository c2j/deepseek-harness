/**
 * Session transfer package codec: manifest/archive validation, official format
 * restore and migration, and side-section schemas.
 */

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { SessionId, SESSION_FORMAT_VERSION, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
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
  restorePackageLog,
  serializeCurrentLog,
  toSessionFormatHeader,
  toSessionHeader,
  validateConfigPackage,
  validateWorkspacePackage,
  type ConfigPackageData,
  type WorkspacePackageData,
} from '../src/session-package.ts'

const WORKSPACE: WorkspacePackageData = {
  version: 1,
  sessionId: 'pkg-session',
  workspaces: [{
    id: 'ws-1',
    path: '/work',
    title: 'Work',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }],
  archived: false,
  pinned: true,
}

const CONFIG: ConfigPackageData = {
  version: 1,
  profiles: { dev: { bundles: ['@deepseek-ai/dsh-base'] } },
}

function header(id = 'pkg-session', cwd: string | null = '/work'): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 1_000,
    ...(cwd === null ? {} : { cwd }),
    isSeeded: false,
    delegationDepth: 0,
  }
}

function events(marker = 'hello'): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: SessionSeq(1),
      time: 2,
      data: { id: 'user-1', role: 'user', content: [{ type: 'text', text: marker }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ] as SessionEvent[]
}

function baseInput(overrides: Partial<Parameters<typeof createSessionPackage>[0]> = {}) {
  const id = overrides.sessionId ?? 'pkg-session'
  const cwd = overrides.sourceCwd === undefined ? '/work' : overrides.sourceCwd
  const logText = overrides.logText ?? serializeCurrentLog(header(id, cwd), events(), 0)
  return {
    sessionId: id,
    sourceCwd: cwd,
    compression: 'none' as const,
    harnessVersion: '0.0.0-test',
    createdAt: '2026-12-22T00:00:00.000Z',
    logText,
    workspace: overrides.workspace ?? WORKSPACE,
    config: overrides.config ?? CONFIG,
    git: overrides.git ?? { kind: 'none' as const, reason: 'not a git work tree' },
    fence: overrides.fence ?? { required: false, epoch: 0 },
    ...overrides,
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function rawPackage(manifestValue: unknown, entriesOverride?: Record<string, Uint8Array>): Uint8Array {
  const built = createSessionPackage(baseInput())
  const entries = unzipSync(built.bytes)
  entries[MANIFEST_ENTRY] = strToU8(typeof manifestValue === 'string' ? manifestValue : JSON.stringify(manifestValue))
  return zipSync({ ...entries, ...entriesOverride })
}

type PackageEntries = ReturnType<typeof unzipSync>

function packageWith(
  mutate: (entries: PackageEntries, manifest: Record<string, unknown>) => PackageEntries | undefined,
): Uint8Array {
  const built = createSessionPackage(baseInput())
  let entries = unzipSync(built.bytes)
  const manifest = JSON.parse(strFromU8(entries[MANIFEST_ENTRY] as Uint8Array)) as Record<string, unknown>
  entries = mutate(entries, manifest) ?? entries
  entries[MANIFEST_ENTRY] = strToU8(`${JSON.stringify(manifest, null, 2)}\n`)
  return zipSync(entries)
}

function packageEntries(manifest: Record<string, unknown>): Record<string, unknown> {
  return manifest['entries'] as Record<string, unknown>
}

function historyPackage(options: {
  id: string
  cwd: string
  version: number
  lines: readonly string[]
}): Uint8Array {
  const logText = `${options.lines.join('\n')}\n`
  const logBytes = strToU8(logText)
  const configBytes = strToU8(`${JSON.stringify(CONFIG, null, 2)}\n`)
  const manifest = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    createdAt: '2026-12-22T00:00:00.000Z',
    harnessVersion: '0.0.0-test',
    sessionId: options.id,
    sessionFormatVersion: options.version,
    sourceCwd: options.cwd,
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

function v0FixtureLog(id: string, cwd: string): { version: number; lines: string[] } {
  return {
    version: 0,
    lines: [
      JSON.stringify({ type: 'session', version: 0, id, createdAt: 1, cwd, delegationDepth: 0 }),
      JSON.stringify({ type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } }),
      JSON.stringify({ type: 'step/start', seq: 1, time: 3, data: { turn: 1, step: 1 } }),
      JSON.stringify({ type: 'step/end', seq: 2, time: 4, data: { turn: 1, step: 1 } }),
      JSON.stringify({ type: 'turn/end', seq: 3, time: 5, data: { turn: 1, reason: { kind: 'completed' } } }),
    ],
  }
}

describe('session package round-trip', () => {
  it('builds and parses a complete package with hashes and restored log', () => {
    const input = baseInput({
      git: { kind: 'bundle' },
      gitBundle: {
        bytes: strToU8('bundle-bytes'),
        repositoryRoot: '/work',
        dirty: true,
      },
    })
    const { bytes, manifest } = createSessionPackage(input)
    const parsed = parseSessionPackage(bytes)
    expect(parsed.manifest).toEqual(manifest)
    expect(parsed.manifest.format).toBe(PACKAGE_FORMAT)
    expect(parsed.manifest.version).toBe(PACKAGE_VERSION)
    expect(parsed.log.header.id).toBe('pkg-session')
    expect(parsed.log.header.cwd).toBe('/work')
    expect(parsed.log.events.map(event => event.type)).toEqual(['turn/start', 'user/message', 'turn/end'])
    expect(parsed.workspace).toEqual(WORKSPACE)
    expect(parsed.config).toEqual(CONFIG)
    expect(strFromU8(parsed.gitBundle as Uint8Array)).toBe('bundle-bytes')
    expect(Object.keys(unzipSync(bytes)).sort()).toEqual([
      CONFIG_ENTRY,
      MANIFEST_ENTRY,
      GIT_BUNDLE_ENTRY,
      LOG_ENTRY,
      WORKSPACE_ENTRY,
    ])
  })

  it('restores a package without a workspace or cwd and preserves inherited counts', () => {
    const noCwd = header('no-cwd', null)
    const logText = serializeCurrentLog(noCwd, events('no-cwd'), 0)
    const { workspace: _workspace, ...input } = baseInput({ sessionId: 'no-cwd', sourceCwd: null, logText })
    const parsed = parseSessionPackage(createSessionPackage(input).bytes)
    expect(parsed.log.header.cwd).toBeUndefined()
    expect(parsed.workspace).toBeUndefined()
    expect(parsed.manifest.sourceCwd).toBeNull()

    const seededHeader: SessionHeader = { ...header('seeded'), isSeeded: true, parentSession: SessionId('parent') }
    const seededEvents = [
      { type: 'feedback/record', seq: SessionSeq(0), time: 1, data: { text: 'inherited' } },
      { type: 'session/end-seed', seq: SessionSeq(1), time: 2, data: { inherited: true } },
    ] as SessionEvent[]
    const seededLog = serializeCurrentLog(seededHeader, seededEvents, 1)
    const seeded = parseSessionPackage(createSessionPackage(baseInput({
      sessionId: 'seeded',
      logText: seededLog,
      workspace: { ...WORKSPACE, sessionId: 'seeded' },
    })).bytes)
    expect(seeded.log.inheritedEventCount).toBe(1)
    expect(seeded.log.header.isSeeded).toBe(true)
    expect(seeded.log.header.parentSession).toBe('parent')
  })

  it('converts headers between persistence and physical format without losing optional fields', () => {
    const source: SessionHeader = {
      ...header('convert', '/work'),
      parentSession: SessionId('parent'),
      origin: 'subagent',
      agentPreset: 'research',
    }
    const format = toSessionFormatHeader(source)
    expect(format).toMatchObject({
      id: 'convert', cwd: '/work', parentSession: 'parent', origin: 'subagent', agentPreset: 'research', delegationDepth: 0,
    })
    expect(toSessionHeader(format, '/moved')).toMatchObject({ id: 'convert', cwd: '/moved', parentSession: 'parent' })
    expect(toSessionHeader(format, null).cwd).toBeUndefined()
  })
})

describe('session package validation', () => {
  it('rejects corrupt ZIP bytes and unexpected or undeclared entries', () => {
    expect(() => parseSessionPackage(strToU8('not a zip'))).toThrow('invalid package archive')
    expect(() => parseSessionPackage(packageWith((entries) => {
      entries['extra.txt'] = strToU8('extra')
    }))).toThrow('unexpected entry "extra.txt"')
    expect(() => parseSessionPackage(zipSync({
      [MANIFEST_ENTRY]: strToU8('{}'),
      '../escape': strToU8('x'),
    }))).toThrow('unsafe entry path')
    expect(() => parseSessionPackage(packageWith(entries =>
      Object.fromEntries(Object.entries(entries).filter(([key]) => key !== LOG_ENTRY)),
    ))).toThrow('lacks declared entry "session.jsonl"')
  })

  it('rejects malformed manifest JSON and non-object manifests', () => {
    expect(() => parseSessionPackage(rawPackage('{'))).toThrow('manifest.json is not valid JSON')
    expect(() => parseSessionPackage(rawPackage('[]'))).toThrow('package manifest must be a JSON object')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      manifest['extra'] = true
    }))).toThrow('has unexpected field "extra"')
  })

  it('rejects wrong format, version, required fields, and field types', () => {
    const cases: Array<[string, (manifest: Record<string, unknown>) => void, string]> = [
      ['format', (m) => { m['format'] = 'other' }, 'unsupported package format'],
      ['version', (m) => { m['version'] = 2 }, 'unsupported package version'],
      ['missing createdAt', (m) => { delete m['createdAt'] }, 'lacks required field "createdAt"'],
      ['missing createdAt value', (m) => { m['createdAt'] = '' }, 'field "createdAt" must be a non-empty string'],
      ['format version', (m) => { m['sessionFormatVersion'] = -1 }, 'sessionFormatVersion'],
      ['sourceCwd relative', (m) => { m['sourceCwd'] = 'relative' }, 'sourceCwd'],
      ['sourceCwd empty', (m) => { m['sourceCwd'] = '' }, 'sourceCwd'],
      ['compression', (m) => { m['compression'] = 'gzip' }, 'compression'],
    ]
    for (const [_name, mutate, reason] of cases) {
      expect(() => parseSessionPackage(packageWith((_entries, manifest) => { mutate(manifest) }))).toThrow(reason)
    }
  })

  it('validates manifest entries hashes, byte sizes, paths, and git consistency', () => {
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      (packageEntries(manifest)['log'] as Record<string, unknown>)['sha256'] = '0'.repeat(64)
    }))).toThrow('entries.log sha256 mismatch')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      const log = packageEntries(manifest)['log'] as Record<string, unknown>
      log['bytes'] = (log['bytes'] as number) + 1
    }))).toThrow('byte count mismatch')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      delete packageEntries(manifest)['log']
    }))).toThrow('lacks required field "log"')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      (packageEntries(manifest)['log'] as Record<string, unknown>)['path'] = 'wrong.jsonl'
    }))).toThrow('path must be "session.jsonl"')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      (packageEntries(manifest)['log'] as Record<string, unknown>)['sha256'] = 'ZZ'
    }))).toThrow('64 lowercase hex')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      (packageEntries(manifest)['log'] as Record<string, unknown>)['bytes'] = -1
    }))).toThrow('bytes must be a non-negative safe integer')
    expect(() => parseSessionPackage(packageWith(entries =>
      Object.fromEntries(Object.entries(entries).filter(([key]) => key !== CONFIG_ENTRY)),
    ))).toThrow('lacks declared entry "config.json"')
    expect(() => parseSessionPackage(packageWith((entries) => {
      entries['extra.json'] = strToU8('{}')
    }))).toThrow('unexpected entry')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      manifest['git'] = { kind: 'bundle' }
    }))).toThrow('entries.gitBundle is absent')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      manifest['git'] = { kind: 'other' }
    }))).toThrow('git.kind')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      manifest['git'] = { kind: 'none', reason: 'x' }
      packageEntries(manifest)['gitBundle'] = {
        path: GIT_BUNDLE_ENTRY, sha256: 'a'.repeat(64), repositoryRoot: '/work', dirty: false,
      }
    }))).toThrow('git.kind is "none" but entries.gitBundle is present')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      manifest['git'] = { kind: 'bundle' }
      packageEntries(manifest)['gitBundle'] = {
        path: GIT_BUNDLE_ENTRY, sha256: 'a'.repeat(64), bytes: 1, repositoryRoot: 'rel', dirty: false,
      }
    }))).toThrow('repositoryRoot must be absolute')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      manifest['git'] = { kind: 'bundle' }
      packageEntries(manifest)['gitBundle'] = {
        path: GIT_BUNDLE_ENTRY, sha256: 'a'.repeat(64), bytes: 1, repositoryRoot: '/work', dirty: 'no',
      }
    }))).toThrow('dirty must be boolean')
  })

  it('rejects invalid fence declarations', () => {
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      manifest['fence'] = { required: true, epoch: 0 }
    }))).toThrow('fence.epoch must be positive')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      manifest['fence'] = { required: false, epoch: -1 }
    }))).toThrow('fence.epoch must be a non-negative safe integer')
    expect(() => parseSessionPackage(packageWith((_entries, manifest) => {
      manifest['fence'] = { required: 'yes', epoch: 0 }
    }))).toThrow('fence.required must be boolean')
  })
})

describe('session package side data validation', () => {
  it('validates workspace packages strictly', () => {
    expect(validateWorkspacePackage(WORKSPACE, 'pkg-session')).toEqual(WORKSPACE)
    const bad: Array<[unknown, string]> = [
      [null, 'must be a JSON object'],
      [{ ...WORKSPACE, version: 2 }, 'version must be 1'],
      [{ ...WORKSPACE, sessionId: 'other' }, 'does not match manifest'],
      [{ ...WORKSPACE, workspaces: {} }, 'workspaces must be an array'],
      [{ ...WORKSPACE, workspaces: [null] }, 'workspaces[0] must be an object'],
      [{ ...WORKSPACE, workspaces: [{ ...WORKSPACE.workspaces[0], path: 'rel' }] }, 'path must be absolute'],
      [{ ...WORKSPACE, workspaces: [{ ...WORKSPACE.workspaces[0], extra: 1 }] }, 'has unexpected field "extra"'],
      [{ ...WORKSPACE, archived: 'no' }, 'archived and pinned must be boolean'],
      [{ ...WORKSPACE, archived: true }, 'both archived and pinned'],
    ]
    for (const [value, reason] of bad) {
      expect(() => validateWorkspacePackage(value, 'pkg-session')).toThrow(reason)
    }
  })

  it('validates config packages strictly', () => {
    expect(validateConfigPackage(CONFIG)).toEqual(CONFIG)
    const bad: Array<[unknown, string]> = [
      [null, 'must be a JSON object'],
      [{ ...CONFIG, version: 0 }, 'version must be 1'],
      [{ ...CONFIG, profiles: [] }, 'field "profiles" must be an object'],
      [{ ...CONFIG, profiles: { '../bad': { bundles: [] } } }, 'invalid profile name'],
      [{ ...CONFIG, profiles: { dev: null } }, 'must be an object'],
      [{ ...CONFIG, profiles: { dev: { bundles: 'x' } } }, 'field "bundles" must be an array of strings'],
      [{ ...CONFIG, profiles: { dev: { bundles: [1] } } }, 'field "bundles" must be an array of strings'],
      [{ ...CONFIG, profiles: { dev: { bundles: [], extra: true } } }, 'has unexpected field "extra"'],
    ]
    for (const [value, reason] of bad) {
      expect(() => validateConfigPackage(value)).toThrow(reason)
    }
  })
})

describe('session log restore and migration', () => {
  it('fails loud on malformed package JSONL framing and identity', () => {
    const bytes = (text: string) => strToU8(text)
    expect(() => restorePackageLog(bytes(''), 'a', SESSION_FORMAT_VERSION)).toThrow('must end with a newline')
    expect(() => restorePackageLog(bytes('\n'), 'a', SESSION_FORMAT_VERSION)).toThrow('is empty')
    expect(() => restorePackageLog(bytes('{}\n\n'), 'a', SESSION_FORMAT_VERSION)).toThrow('compact non-empty JSON')
    expect(() => restorePackageLog(bytes(' {"id":"a"}\n'), 'a', SESSION_FORMAT_VERSION)).toThrow('compact non-empty JSON')
    expect(() => restorePackageLog(bytes('{bad}\n'), 'a', SESSION_FORMAT_VERSION)).toThrow('not valid JSON')
    const good = serializeCurrentLog(header('a'), events(), 0)
    expect(() => restorePackageLog(bytes(good), 'b', SESSION_FORMAT_VERSION)).toThrow('header id')
    expect(() => restorePackageLog(bytes(good), 'a', 3)).toThrow('does not match session log v4')
    expect(() => restorePackageLog(strToU8(good.replace('"id":"a"', '"id":"c"')), 'a', SESSION_FORMAT_VERSION)).toThrow('header id')
  })

  it('rejects unsupported future and malformed header versions', () => {
    const make = (version: number, extra: Record<string, unknown> = {}) => strToU8(`${JSON.stringify({
      type: 'session', version, id: 'future', createdAt: 1, isSeeded: false, delegationDepth: 0, ...extra,
    })}\n`)
    expect(() => restorePackageLog(make(999), 'future', 999)).toThrow('refused')
    expect(() => restorePackageLog(strToU8('{"type":"not-session","version":4,"id":"future"}\n'), 'future', 4)).toThrow('refused')
  })

  it('rejects unknown required event types in current logs', () => {
    const headerLine = JSON.stringify({
      type: 'session', version: SESSION_FORMAT_VERSION, id: 'unknown-event', createdAt: 1,
      isSeeded: false, delegationDepth: 0,
    })
    const unknown = JSON.stringify({ type: 'future/required', seq: 0, time: 1, data: {} })
    expect(() => restorePackageLog(strToU8(`${headerLine}\n${unknown}\n`), 'unknown-event', SESSION_FORMAT_VERSION))
      .toThrow('failed validation')
  })

  it('preserves ignorable event rows when current validation accepts them', () => {
    const headerLine = JSON.stringify({
      type: 'session', version: SESSION_FORMAT_VERSION, id: 'ignorable', createdAt: 1,
      isSeeded: false, delegationDepth: 0,
    })
    const ignorable = JSON.stringify({ type: 'future/optional', seq: 0, time: 1, data: {}, ignorable: true })
    const restored = restorePackageLog(strToU8(`${headerLine}\n${ignorable}\n`), 'ignorable', SESSION_FORMAT_VERSION)
    expect(restored.events).toEqual([{ type: 'future/optional', seq: 0, time: 1, data: {}, ignorable: true }])
  })

  it('migrates a v0 fixture package through the official catalog chain', () => {
    const fixture = v0FixtureLog('v0-migrated', '/work')
    const bytes = historyPackage({ id: 'v0-migrated', cwd: '/work', version: fixture.version, lines: fixture.lines })
    const parsed = parseSessionPackage(bytes)
    expect(parsed.manifest.sessionFormatVersion).toBe(0)
    expect(parsed.log.storedVersion).toBe(0)
    expect(parsed.log.currentVersion).toBe(SESSION_FORMAT_VERSION)
    expect(parsed.log.header.id).toBe('v0-migrated')
    expect(parsed.log.header.cwd).toBe('/work')
    expect(parsed.log.events.length).toBe(fixture.lines.length)
    expect(parsed.log.events.filter(event => event.type === 'system/message')).toHaveLength(1)
  })

  it('rejects package manifest sourceCwd that differs from the log header', () => {
    const fixture = v0FixtureLog('v0-mismatch', '/work')
    const bytes = historyPackage({
      id: 'v0-mismatch', cwd: '/other', version: 0, lines: fixture.lines,
    })
    expect(() => parseSessionPackage(bytes)).toThrow('manifest sourceCwd')
  })
})
