/**
 * Container restart-shape probe for the session write fence. Runs inside the
 * Linux probe container with the repository mounted read-only and a named
 * volume at /probe/volume. Uses the built JSONL persistence package so the
 * evidence covers the shipped fence/storage path, Linux flock, ext4 volume
 * persistence, and container process restart/recreation boundaries.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { hostname, release } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Context } from '../../vendor/cordis/lib/index.js'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '../../packages/core/session/lib/index.js'
import {
  SessionAlreadyOwnedError,
  SessionOwnershipLostError,
  SessionPersistenceCorruptionError,
} from '../../packages/session/session-persistence/lib/index.js'
import * as JsonlSessionPersistence from '../../packages/session/session-persistence-jsonl/lib/index.js'

const execFileAsync = promisify(execFile)
const volume = process.env.DSH_PROBE_VOLUME ?? '/probe/volume'
const home = join(volume, 'home')
const sessionsRoot = join(home, 'sessions')
const cwd = join(volume, 'work', 'project')
const expectedPath = join(volume, 'restart-expected.json')
const restartId = 'container-restart'
const restartSession = SessionId(restartId)
const oldHandleId = 'old-handle-live'
const oldHandleSession = SessionId(oldHandleId)
const scriptPath = fileURLToPath(import.meta.url)
const handedOffFence = {
  version: 1,
  state: 'handed-off',
  epoch: 1,
  owner: 'transfer:container-probe',
  updatedAt: '2026-12-22T00:00:00.000Z',
}
const acceptedFence = {
  version: 1,
  state: 'accepted',
  epoch: 1,
  owner: 'import:container-probe',
  updatedAt: '2026-12-22T00:00:00.000Z',
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function procStart() {
  const text = await readFile('/proc/self/stat', 'utf8')
  const match = /^\d+ \(.*\) (.*)$/u.exec(text.trim())
  return match?.[1]?.split(' ')[19] ?? null
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function turnEvents(seq) {
  return [
    { type: 'turn/start', seq: SessionSeq(seq), time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: SessionSeq(seq + 1), time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

async function mount() {
  const ctx = new Context()
  await ctx.plugin(JsonlSessionPersistence, { root: sessionsRoot, compression: 'none' })
  return { ctx, persistence: ctx.sessionPersistence }
}

async function dispose(ctx) {
  await ctx.fiber.dispose()
}

function sessionPaths(id) {
  const dir = JsonlSessionPersistence.sessionDir(sessionsRoot, cwd, id)
  const log = JsonlSessionPersistence.logPath(sessionsRoot, cwd, id, 'none')
  return { dir, log }
}

async function expectedRestart() {
  return JSON.parse(await readFile(expectedPath, 'utf8'))
}

async function verifyHandedOff(id, phase) {
  const mounted = await mount()
  const paths = sessionPaths(id)
  try {
    const fence = await JsonlSessionPersistence.readSessionFence(paths.dir, id)
    let writeError = null
    try {
      const handle = await mounted.persistence.open(id, 'write')
      await handle.close()
    } catch (error) {
      writeError = error
    }
    const reader = await mounted.persistence.open(id, 'read')
    let events
    try {
      events = (await reader.read(0)).events.map((event) => event.type)
    } finally {
      await reader.close()
    }
    const bytes = await readFile(paths.log)
    const expected = phase === 'restart' ? await expectedRestart() : null
    const dirMode = (await stat(paths.dir)).mode & 0o777
    const logMode = (await stat(paths.log)).mode & 0o777
    const fenceMode = (await stat(JsonlSessionPersistence.fencePath(paths.dir))).mode & 0o777
    emit({
      phase,
      pid: process.pid,
      procStart: await procStart(),
      hostname: hostname(),
      sessionId: id,
      fence,
      writeRejected: writeError?.name === 'SessionOwnershipLostError',
      writeErrorName: writeError?.name ?? null,
      writeErrorIsOwnershipLost: writeError instanceof SessionOwnershipLostError,
      readAllowed: events.length > 0,
      eventTypes: events,
      logSha256: sha256(bytes),
      logSize: bytes.length,
      logUnchanged: expected === null ? null : expected.logSha256 === sha256(bytes) && expected.logSize === bytes.length,
      modes: { dir: dirMode.toString(8), log: logMode.toString(8), fence: fenceMode.toString(8) },
      mounts: await readMounts(),
      kernel: process.platform,
      release: release(),
      node: process.version,
    })
  } finally {
    await dispose(mounted.ctx)
  }
}

async function readMounts() {
  const text = await readFile('/proc/mounts', 'utf8')
  const line = text.split('\n').find((entry) => entry.split(' ')[1] === volume)
  if (line === undefined) return null
  const fields = line.split(' ')
  return { target: fields[1], fsType: fields[2], source: fields[0] }
}

async function setup() {
  await mkdir(cwd, { recursive: true, mode: 0o700 })
  await mkdir(sessionsRoot, { recursive: true, mode: 0o700 })
  const mounted = await mount()
  try {
    const handle = await mounted.persistence.create({
      version: SESSION_FORMAT_VERSION,
      id: restartSession,
      createdAt: 1_000,
      cwd,
      isSeeded: false,
    })
    await handle.append(turnEvents(0))
    await handle.flush()
    await handle.close()
    const paths = sessionPaths(restartSession)
    const bytes = await readFile(paths.log)
    emit({
      phase: 'setup',
      pid: process.pid,
      procStart: await procStart(),
      hostname: hostname(),
      sessionId: restartId,
      dir: paths.dir,
      log: paths.log,
      logSha256: sha256(bytes),
      logSize: bytes.length,
      dirMode: ((await stat(paths.dir)).mode & 0o777).toString(8),
      logMode: ((await stat(paths.log)).mode & 0o777).toString(8),
      cwd,
    })
  } finally {
    await dispose(mounted.ctx)
  }
}

async function primitives() {
  const root = join(volume, 'primitives')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const temp = join(root, '.fence.tmp')
  const target = join(root, 'fence.json')
  const first = await open(temp, 'wx', 0o600)
  let exclusiveError = null
  try {
    await open(temp, 'wx', 0o600)
  } catch (error) {
    exclusiveError = error.code
  }
  await first.writeFile('{"probe":1}\n', 'utf8')
  await first.sync()
  await first.close()
  const tempModeValue = ((await stat(temp)).mode & 0o777).toString(8)
  await rename(temp, target)
  const atomic = await readFile(target, 'utf8')
  const targetMode = (await stat(target)).mode & 0o777
  const entriesAfterRename = await readdir(root)

  const notDir = join(root, 'not-a-dir')
  await writeFile(notDir, 'x')
  let enotdirCode = null
  try {
    await JsonlSessionPersistence.readSessionFence(notDir, SessionId('probe'))
  } catch (error) {
    enotdirCode = error.code
  }

  const fenceDir = join(root, 'fence-case')
  await JsonlSessionPersistence.writeSessionFence(fenceDir, acceptedFence)
  const roundTrip = await JsonlSessionPersistence.readSessionFence(fenceDir, SessionId('probe'))
  const fenceMode = (await stat(JsonlSessionPersistence.fencePath(fenceDir))).mode & 0o777
  const corruptDir = join(root, 'corrupt-case')
  await mkdir(corruptDir, { recursive: true, mode: 0o700 })
  await writeFile(JsonlSessionPersistence.fencePath(corruptDir), 'not-json')
  let corruptName = null
  try {
    await JsonlSessionPersistence.readSessionFence(corruptDir, SessionId('probe'))
  } catch (error) {
    corruptName = error instanceof SessionPersistenceCorruptionError ? error.name : String(error)
  }

  emit({
    phase: 'primitives',
    pid: process.pid,
    procStart: await procStart(),
    hostname: hostname(),
    node: process.version,
    release: release(),
    libc: process.report?.getReport().header.glibcVersionRuntime ?? null,
    mounts: await readMounts(),
    exclusiveCreate: { error: exclusiveError, tempMode: tempModeValue },
    atomicRename: { content: atomic.trim(), targetMode: targetMode.toString(8), entries: entriesAfterRename.sort() },
    enotdir: enotdirCode,
    fenceRoundTrip: roundTrip,
    fenceMode: fenceMode.toString(8),
    corruptFence: corruptName,
  })
}


async function oldHandle() {
  const mounted = await mount()
  try {
    const handle = await mounted.persistence.create({
      version: SESSION_FORMAT_VERSION,
      id: oldHandleSession,
      createdAt: 1_000,
      cwd,
      isSeeded: false,
    })
    await handle.append(turnEvents(0))
    await handle.flush()
    const paths = sessionPaths(oldHandleSession)
    const before = await readFile(paths.log)
    const child = await execFileAsync(process.execPath, [scriptPath, 'write-handoff', oldHandleId], {
      env: { ...process.env },
    })
    const childResult = JSON.parse(child.stdout.trim().split('\n').at(-1))
    let appendError = null
    try {
      await handle.append(turnEvents(2))
    } catch (error) {
      appendError = error
    }
    let flushError = null
    try {
      await handle.flush()
    } catch (error) {
      flushError = error
    }
    const after = await readFile(paths.log)
    await handle.close()
    const fence = await JsonlSessionPersistence.readSessionFence(paths.dir, oldHandleSession)
    emit({
      phase: 'old-handle',
      pid: process.pid,
      procStart: await procStart(),
      hostname: hostname(),
      sessionId: oldHandleId,
      childResult,
      fence,
      appendRejected: appendError instanceof SessionOwnershipLostError,
      appendErrorName: appendError?.name ?? null,
      flushRejected: flushError instanceof SessionOwnershipLostError,
      flushErrorName: flushError?.name ?? null,
      logShaBefore: sha256(before),
      logShaAfter: sha256(after),
      logUnchanged: before.equals(after),
      eventTypes: (await (async () => {
        const reader = await mounted.persistence.open(oldHandleSession, 'read')
        try {
          return (await reader.read(0)).events.map((event) => event.type)
        } finally {
          await reader.close()
        }
      })()),
    })
  } finally {
    await dispose(mounted.ctx)
  }
}

async function writeHandoff(idText) {
  const id = SessionId(idText)
  const paths = sessionPaths(id)
  const fenceBefore = await JsonlSessionPersistence.readSessionFence(paths.dir, id)
  await JsonlSessionPersistence.writeSessionFence(paths.dir, handedOffFence)
  const fenceAfter = await JsonlSessionPersistence.readSessionFence(paths.dir, id)
  emit({
    phase: 'write-handoff',
    pid: process.pid,
    procStart: await procStart(),
    hostname: hostname(),
    sessionId: id,
    fenceBefore: fenceBefore ?? null,
    fenceAfter,
    fenceMode: ((await stat(JsonlSessionPersistence.fencePath(paths.dir))).mode & 0o777).toString(8),
    logSha256: sha256(await readFile(paths.log)),
  })
}

async function restartHolder() {
  const id = restartSession
  const paths = sessionPaths(id)
  const fence = await JsonlSessionPersistence.readSessionFence(paths.dir, id)
  if (fence?.state === 'handed-off') {
    await verifyHandedOff(id, 'restart')
    return
  }
  const mounted = await mount()
  const handle = await mounted.persistence.open(id, 'write')
  await handle.flush()
  const bytes = await readFile(paths.log)
  await writeFile(expectedPath, `${JSON.stringify({
    sessionId: restartId,
    logSha256: sha256(bytes),
    logSize: bytes.length,
  }, null, 2)}\n`)
  emit({
    phase: 'holder-ready',
    pid: process.pid,
    procStart: await procStart(),
    hostname: hostname(),
    sessionId: restartId,
    logSha256: sha256(bytes),
    logSize: bytes.length,
  })
  await new Promise(() => {
    setInterval(() => {}, 1 << 30)
  })
}

async function handoff() {
  const id = restartSession
  const paths = sessionPaths(id)
  const expected = await expectedRestart()
  const mounted = await mount()
  let secondWriterError = null
  try {
    try {
      const handle = await mounted.persistence.open(id, 'write')
      await handle.close()
    } catch (error) {
      secondWriterError = error
    }
    const fenceBefore = await JsonlSessionPersistence.readSessionFence(paths.dir, id)
    const bytesBefore = await readFile(paths.log)
    await JsonlSessionPersistence.writeSessionFence(paths.dir, handedOffFence)
    const fenceAfter = await JsonlSessionPersistence.readSessionFence(paths.dir, id)
    const bytesAfter = await readFile(paths.log)
    emit({
      phase: 'handoff',
      pid: process.pid,
      procStart: await procStart(),
      hostname: hostname(),
      sessionId: restartId,
      secondWriterRejected: secondWriterError instanceof SessionAlreadyOwnedError,
      secondWriterErrorName: secondWriterError?.name ?? null,
      fenceBefore: fenceBefore ?? null,
      fenceAfter,
      fenceMode: ((await stat(JsonlSessionPersistence.fencePath(paths.dir))).mode & 0o777).toString(8),
      logSha256: sha256(bytesAfter),
      expectedLogSha256: expected.logSha256,
      logUnchanged: bytesBefore.equals(bytesAfter) && sha256(bytesAfter) === expected.logSha256,
    })
  } finally {
    await dispose(mounted.ctx)
  }
}

async function verify() {
  const mounted = await mount()
  try {
    const paths = sessionPaths(restartSession)
    const fence = await JsonlSessionPersistence.readSessionFence(paths.dir, restartSession)
    let writeError = null
    try {
      const handle = await mounted.persistence.open(restartSession, 'write')
      await handle.close()
    } catch (error) {
      writeError = error
    }
    const reader = await mounted.persistence.open(restartSession, 'read')
    let events
    try {
      events = (await reader.read(0)).events.map((event) => event.type)
    } finally {
      await reader.close()
    }
    const bytes = await readFile(paths.log)
    const expected = await expectedRestart()
    emit({
      phase: 'recreate-verify',
      pid: process.pid,
      procStart: await procStart(),
      hostname: hostname(),
      sessionId: restartId,
      fence,
      writeRejected: writeError instanceof SessionOwnershipLostError,
      writeErrorName: writeError?.name ?? null,
      readAllowed: events.length > 0,
      eventTypes: events,
      logSha256: sha256(bytes),
      logUnchanged: sha256(bytes) === expected.logSha256 && bytes.length === expected.logSize,
      modes: {
        dir: ((await stat(paths.dir)).mode & 0o777).toString(8),
        log: ((await stat(paths.log)).mode & 0o777).toString(8),
        fence: ((await stat(JsonlSessionPersistence.fencePath(paths.dir))).mode & 0o777).toString(8),
      },
      mounts: await readMounts(),
    })
  } finally {
    await dispose(mounted.ctx)
  }
}

const mode = process.argv[2]
switch (mode) {
  case 'setup':
    await setup()
    break
  case 'primitives':
    await primitives()
    break
  case 'old-handle':
    await oldHandle()
    break
  case 'restart-holder':
    await restartHolder()
    break
  case 'handoff':
    await handoff()
    break
  case 'write-handoff':
    await writeHandoff(process.argv[3])
    break
  case 'verify':
    await verify()
    break
  default:
    throw new Error(`unknown probe mode: ${String(mode)}`)
}
