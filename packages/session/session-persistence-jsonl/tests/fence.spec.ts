/**
 * Durable fence sidecar and JSONL write-path freshness enforcement:
 * malformed/missing fences, accepted epoch binding, handed-off refusals on
 * write open, create, append, flush, torn-tail repair, and restart (new
 * persistence instance) shapes.
 */

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionOwnershipLostError,
  SessionPersistenceCorruptionError,
  type SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '../src/index.ts'
import {
  SESSION_FENCE_FILENAME,
  assertSessionWriteOwnership,
  clearSessionFence,
  fencePath,
  openSessionWriteFence,
  readSessionFence,
  writeSessionFence,
} from '../src/fence.ts'
import { sessionDir } from '../src/format.ts'
import { logPath } from '../src/format.ts'

const dirs: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function meta(id: string, cwd = '/work'): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: SessionId(id), createdAt: 1_000, cwd, isSeeded: false }
}

const accepted = (epoch: number, owner = 'import:host') => ({
  version: 1 as const,
  state: 'accepted' as const,
  epoch,
  owner,
  updatedAt: '2026-12-22T00:00:00.000Z',
})

const handedOff = (epoch: number, owner = 'transfer:user@host') => ({
  version: 1 as const,
  state: 'handed-off' as const,
  epoch,
  owner,
  updatedAt: '2026-12-22T00:00:00.000Z',
})

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-fence-'))
  dirs.push(root)
  return root
}

async function mount(root: string): Promise<{ ctx: Context; persistence: SessionPersistence }> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  return { ctx, persistence: ctx.sessionPersistence }
}

function turnEvents(start: number): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(start), time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: SessionSeq(start + 1), time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

describe('session fence sidecar', () => {
  it('reads an absent fence as undefined and round-trips both states', async () => {
    const dir = await freshRoot()
    await expect(readSessionFence(dir, SessionId('absent'))).resolves.toBeUndefined()

    await writeSessionFence(dir, accepted(1))
    await expect(readSessionFence(dir, SessionId('roundtrip'))).resolves.toEqual(accepted(1))
    await writeSessionFence(dir, handedOff(2))
    await expect(readSessionFence(dir, SessionId('roundtrip'))).resolves.toEqual(handedOff(2))
    expect(await readdir(dir)).toEqual([SESSION_FENCE_FILENAME])

    await clearSessionFence(dir)
    await expect(readSessionFence(dir, SessionId('roundtrip'))).resolves.toBeUndefined()
    await expect(clearSessionFence(dir)).resolves.toBeUndefined()
  })

  it.each([
    ['not json', 'invalid JSON', 'garbage'],
    ['array', 'expected a JSON object', '[]'],
    ['version', 'unsupported fence version', JSON.stringify({ ...accepted(1), version: 2 })],
    ['state', 'invalid state', JSON.stringify({ ...accepted(1), state: 'sealed' })],
    ['epoch type', 'epoch must be a positive safe integer', JSON.stringify({ ...accepted(1), epoch: '1' })],
    ['epoch zero', 'epoch must be a positive safe integer', JSON.stringify({ ...accepted(1), epoch: 0 })],
    ['epoch fraction', 'epoch must be a positive safe integer', JSON.stringify({ ...accepted(1), epoch: 1.5 })],
    ['owner', 'owner must be a non-empty string', JSON.stringify({ ...accepted(1), owner: '' })],
    ['updatedAt type', 'updatedAt must be an ISO-8601 UTC timestamp', JSON.stringify({ ...accepted(1), updatedAt: 1 })],
    ['updatedAt format', 'updatedAt must be an ISO-8601 UTC timestamp', JSON.stringify({ ...accepted(1), updatedAt: '2026-12-22' })],
    ['updatedAt value', 'updatedAt must be an ISO-8601 UTC timestamp', JSON.stringify({ ...accepted(1), updatedAt: '2026-99-99T00:00:00.000Z' })],
  ])('rejects corrupt fence (%s)', async (_name, reason, text) => {
    const dir = await freshRoot()
    await writeFile(fencePath(dir), text)
    await expect(readSessionFence(dir, SessionId('corrupt'))).rejects.toThrow(reason)
    await expect(readSessionFence(dir, SessionId('corrupt'))).rejects.toBeInstanceOf(SessionPersistenceCorruptionError)
  })

  it('propagates non-ENOENT read failures for the sidecar path', async () => {
    const dir = await freshRoot()
    await mkdir(fencePath(dir))
    await expect(readSessionFence(dir, SessionId('unreadable'))).rejects.toMatchObject({ code: 'EISDIR' })
  })

  it('cleans its temporary sibling when atomic publication fails', async () => {
    const dir = await freshRoot()
    await mkdir(fencePath(dir))
    await expect(writeSessionFence(dir, accepted(1))).rejects.toThrow()
    const entries = await readdir(dir)
    expect(entries).toEqual([SESSION_FENCE_FILENAME])
  })

  it('resolves write-open epochs and refuses handed-off sources', async () => {
    const dir = await freshRoot()
    const id = SessionId('open-fence')
    await expect(openSessionWriteFence(dir, id)).resolves.toBe(0)
    await writeSessionFence(dir, accepted(3))
    await expect(openSessionWriteFence(dir, id)).resolves.toBe(3)
    await writeSessionFence(dir, handedOff(4))
    await expect(openSessionWriteFence(dir, id)).rejects.toBeInstanceOf(SessionOwnershipLostError)
  })

  it('enforces freshness for absent, accepted, mismatched, and handed-off fences', async () => {
    const dir = await freshRoot()
    const id = SessionId('freshness')
    await expect(assertSessionWriteOwnership(dir, id, 0)).resolves.toBeUndefined()
    await expect(assertSessionWriteOwnership(dir, id, 1)).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await writeSessionFence(dir, accepted(2))
    await expect(assertSessionWriteOwnership(dir, id, 2)).resolves.toBeUndefined()
    await expect(assertSessionWriteOwnership(dir, id, 0)).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await writeSessionFence(dir, handedOff(3))
    await expect(assertSessionWriteOwnership(dir, id, 3)).rejects.toBeInstanceOf(SessionOwnershipLostError)
  })
})

describe('JSONL fence enforcement', () => {
  it('rejects a revived open handle on append and on the materialized flush path, leaving the log untouched', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    const header = meta('revived-handle')
    const handle = await persistence.create(header)
    await handle.append(turnEvents(0))
    const path = logPath(root, header.cwd, header.id, 'none')
    const before = await readFile(path)

    await writeSessionFence(sessionDir(root, header.cwd, header.id), handedOff(1))
    await expect(handle.append(turnEvents(2))).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await expect(handle.flush()).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await expect(readFile(path)).resolves.toEqual(before)
    await handle.close()
  })

  it('rejects write open after handoff, survives restart, and still allows read open', async () => {
    const root = await freshRoot()
    const first = await mount(root)
    const header = meta('handed-off-open')
    const handle = await first.persistence.create(header)
    await handle.append(turnEvents(0))
    await handle.close()
    const dir = sessionDir(root, header.cwd, header.id)
    await writeSessionFence(dir, handedOff(1))

    await expect(first.persistence.open(header.id, 'write')).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await first.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(first.ctx), 1)

    const second = await mount(root)
    await expect(second.persistence.open(header.id, 'write')).rejects.toBeInstanceOf(SessionOwnershipLostError)
    const reader = await second.persistence.open(header.id, 'read')
    try {
      expect((await reader.read()).events.map(event => event.type)).toEqual(['turn/start', 'turn/end'])
    } finally {
      await reader.close()
    }
  })

  it('binds accepted epochs for create and open, rejecting mismatched epochs or a vanished marker', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    const header = meta('accepted-epoch')
    const dir = sessionDir(root, header.cwd, header.id)
    await writeSessionFence(dir, accepted(2))

    const handle = await persistence.create(header)
    await handle.append(turnEvents(0))
    await writeSessionFence(dir, accepted(3))
    await expect(handle.append(turnEvents(2))).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await expect(handle.flush()).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await handle.close()

    const reopened = await persistence.open(header.id, 'write')
    await reopened.append(turnEvents(2))
    expect((await readSessionFence(dir, header.id))?.epoch).toBe(3)
    await clearSessionFence(dir)
    await expect(reopened.append(turnEvents(4))).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await expect(reopened.flush()).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await reopened.close()
  })

  it('refuses create against a pre-existing handed-off fence and checks freshness before materialization', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    const blocked = meta('create-handed-off')
    await writeSessionFence(sessionDir(root, blocked.cwd, blocked.id), handedOff(1))
    await expect(persistence.create(blocked)).rejects.toBeInstanceOf(SessionOwnershipLostError)

    const late = meta('create-late-marker')
    const handle = await persistence.create(late)
    await writeSessionFence(sessionDir(root, late.cwd, late.id), handedOff(1))
    await expect(handle.append(turnEvents(0))).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await expect(handle.flush()).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await expect(readFile(logPath(root, late.cwd, late.id, 'none'))).rejects.toMatchObject({ code: 'ENOENT' })
    await handle.close()
  })

  it('checks freshness before torn-tail repair writes', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    const header = meta('torn-repair')
    const initial = await persistence.create(header)
    await initial.append(turnEvents(0))
    await initial.close()
    const path = logPath(root, header.cwd, header.id, 'none')
    const torn = '{"type":"assistant/chunk","seq":2'
    await writeFile(path, torn, { flag: 'a' })
    const before = await readFile(path)
    const dir = sessionDir(root, header.cwd, header.id)

    const writer = await persistence.open(header.id, 'write')
    await writeSessionFence(dir, handedOff(1))
    await expect(writer.append(turnEvents(2))).rejects.toBeInstanceOf(SessionOwnershipLostError)
    await expect(readFile(path)).resolves.toEqual(before)
    await writer.close()
  })

  it('fails loud on a corrupt fence during create, open, and freshness checks', async () => {
    const root = await freshRoot()
    const { persistence } = await mount(root)
    const header = meta('corrupt-fence')
    const dir = sessionDir(root, header.cwd, header.id)
    await mkdir(dir, { recursive: true })
    await writeFile(fencePath(dir), '{')

    await expect(persistence.create(header)).rejects.toBeInstanceOf(SessionPersistenceCorruptionError)

    const valid = meta('corrupt-fence-open')
    const handle = await persistence.create(valid)
    await handle.append(turnEvents(0))
    const validDir = sessionDir(root, valid.cwd, valid.id)
    await handle.close()
    await writeFile(fencePath(validDir), 'not json')
    await expect(persistence.open(valid.id, 'write')).rejects.toBeInstanceOf(SessionPersistenceCorruptionError)
  })
})
