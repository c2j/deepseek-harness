/**
 * Durable session write-fence sidecar. A fence lives beside a session's
 * immutable log inside its session directory and records whether write
 * ownership was handed to another installation (`handed-off`) or accepted
 * there (`accepted`), together with a monotonic epoch. Write handles bind to
 * the epoch they opened under and re-read the fence before every durable
 * write, so a handed-off or restarted source instance fails with
 * `SessionOwnershipLostError` instead of appending to a moved session.
 *
 * The sidecar is intentionally outside the session log format: the log,
 * physical framing, and `SESSION_FORMAT_VERSION` are unchanged.
 * @module @deepseek-ai/dsh-session-persistence-jsonl/fence
 */

import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SessionOwnershipLostError, SessionPersistenceCorruptionError } from '@deepseek-ai/dsh-session-persistence'

/** File name of the durable fence sidecar inside a session directory. */
export const SESSION_FENCE_FILENAME = 'session.fence.json'

/** Durable write-fence state: handed-off sources are sealed; accepted targets may write. */
export type SessionFenceState = 'handed-off' | 'accepted'

/** Parsed fence record stored at {@link SESSION_FENCE_FILENAME}. */
export interface SessionFence {
  /** Sidecar schema version; currently `1`. */
  readonly version: 1
  /** Whether the session was handed off from its source or accepted by its target. */
  readonly state: SessionFenceState
  /** Monotonic write epoch; positive safe integer. */
  readonly epoch: number
  /** Non-empty label of the operation or installation that wrote this fence. */
  readonly owner: string
  /** ISO-8601 UTC timestamp of the last fence write. */
  readonly updatedAt: string
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

/**
 * Resolve the fence sidecar path for one session directory.
 * @param dir - the session's artifact directory.
 * @returns the absolute sidecar path.
 */
export function fencePath(dir: string): string {
  return join(dir, SESSION_FENCE_FILENAME)
}

function corruption(id: SessionId, path: string, reason: string, cause?: unknown): SessionPersistenceCorruptionError {
  return new SessionPersistenceCorruptionError(
    `session "${id}" fence at "${path}" is corrupt: ${reason}`,
    cause === undefined ? {} : { cause },
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parse one persisted fence document, refusing malformed JSON or fields.
 * @param text - raw sidecar bytes decoded as UTF-8.
 * @param id - session identity used in diagnostics.
 * @param path - sidecar path used in diagnostics.
 * @returns the validated fence record.
 * @throws {SessionPersistenceCorruptionError} when the document or any field is invalid.
 */
function parseSessionFence(text: string, id: SessionId, path: string): SessionFence {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error: unknown) {
    throw corruption(id, path, 'invalid JSON', error)
  }
  if (!isRecord(value)) throw corruption(id, path, 'expected a JSON object')
  if (value['version'] !== 1) throw corruption(id, path, 'unsupported fence version')
  const state = value['state']
  if (state !== 'handed-off' && state !== 'accepted') throw corruption(id, path, 'invalid state')
  const epoch = value['epoch']
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch <= 0) {
    throw corruption(id, path, 'epoch must be a positive safe integer')
  }
  const owner = value['owner']
  if (typeof owner !== 'string' || owner.length === 0) throw corruption(id, path, 'owner must be a non-empty string')
  const updatedAt = value['updatedAt']
  if (typeof updatedAt !== 'string' || !ISO_UTC.test(updatedAt) || Number.isNaN(Date.parse(updatedAt))) {
    throw corruption(id, path, 'updatedAt must be an ISO-8601 UTC timestamp')
  }
  return { version: 1, state, epoch, owner, updatedAt }
}

/**
 * Read a session's durable fence sidecar. A missing file means no fence
 * (`undefined`); malformed content or a read failure other than absence fails loud.
 * @param dir - the session's artifact directory.
 * @param id - session identity used in corruption diagnostics.
 * @returns the validated fence, or `undefined` when absent.
 * @throws {SessionPersistenceCorruptionError} when the sidecar exists but is invalid.
 */
export async function readSessionFence(dir: string, id: SessionId): Promise<SessionFence | undefined> {
  const path = fencePath(dir)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined
    throw error
  }
  return parseSessionFence(text, id, path)
}

/**
 * Atomically publish one fence sidecar: write and fsync an exclusive temporary
 * sibling, then rename it over the target. The directory is created owner-only.
 * @param dir - the session's artifact directory.
 * @param fence - validated fence record to persist.
 * @returns settlement after the target path names the durable record.
 */
export async function writeSessionFence(dir: string, fence: SessionFence): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const target = fencePath(dir)
  const temp = join(dir, `.${SESSION_FENCE_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  let handle: FileHandle | undefined
  try {
    handle = await open(temp, 'wx', 0o600)
    await handle.writeFile(`${JSON.stringify(fence)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temp, target)
  } catch (error: unknown) {
    /* v8 ignore start -- cleanup failures must not mask the original publish failure */
    if (handle !== undefined) {
      await handle.close().catch((closeError: unknown) => { void closeError })
    }
    await unlink(temp).catch((unlinkError: unknown) => { void unlinkError })
    /* v8 ignore stop */
    throw error
  }
}

/**
 * Remove a session's fence sidecar during an explicit rollback. Absence is
 * not an error; callers must hold the source write lease before clearing.
 * @param dir - the session's artifact directory.
 * @returns settlement after the sidecar is absent.
 */
export async function clearSessionFence(dir: string): Promise<void> {
  await rm(fencePath(dir), { force: true })
}

/**
 * Resolve the epoch a new write handle must hold when opening or creating a
 * session. A handed-off fence refuses the open; an accepted fence supplies its
 * epoch; absence means epoch zero.
 * @param dir - the session's artifact directory.
 * @param id - the session being opened for write.
 * @returns the expected epoch for subsequent writes.
 * @throws {SessionOwnershipLostError} when the session was handed off.
 * @throws {SessionPersistenceCorruptionError} when the fence is malformed.
 */
export async function openSessionWriteFence(dir: string, id: SessionId): Promise<number> {
  const fence = await readSessionFence(dir, id)
  if (fence === undefined) return 0
  if (fence.state === 'handed-off') throw new SessionOwnershipLostError(id)
  return fence.epoch
}

/**
 * Freshness check performed immediately before a durable write. The current
 * sidecar must still be accepted at the handle's expected epoch; a handed-off
 * state, a different epoch, or a vanished marker on an accepted handle means
 * write ownership is gone.
 * @param dir - the session's artifact directory.
 * @param id - the session being written.
 * @param expectedEpoch - epoch captured when the handle acquired ownership.
 * @returns settlement when writing is still owned under `expectedEpoch`.
 * @throws {SessionOwnershipLostError} when ownership was handed off or changed.
 */
export async function assertSessionWriteOwnership(
  dir: string,
  id: SessionId,
  expectedEpoch: number,
): Promise<void> {
  const fence = await readSessionFence(dir, id)
  if (fence === undefined) {
    if (expectedEpoch !== 0) throw new SessionOwnershipLostError(id)
    return
  }
  if (fence.state === 'handed-off' || fence.epoch !== expectedEpoch) {
    throw new SessionOwnershipLostError(id)
  }
}
