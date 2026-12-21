/**
 * Transfer package format, validation, official format restore/encode, and
 * workspace/config/git side-data helpers for the `dsh session` commands.
 * @module @deepseek-ai/dsh/session-package
 */

import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import type { Dirent } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { initProfile } from '@deepseek-ai/dsh-app-boot'
import { SESSION_FORMAT_VERSION, SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { createSessionFormatCatalogWithChildren, sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import type { SessionFormatArtifact, SessionFormatEvent, SessionFormatHeader } from '@deepseek-ai/dsh-session-format'
import { writeFileAtomic, withFileLock } from '@deepseek-ai/dsh-atomic-write'

/** Expected package archive format identifier. */
export const PACKAGE_FORMAT = 'dsh.session-transfer'
/** Supported package manifest schema version. */
export const PACKAGE_VERSION = 1
/** Conventional package filename suffix. */
export const PACKAGE_SUFFIX = '.dsh-session.zip'

/** Fixed archive entry names accepted by the package reader. */
export const MANIFEST_ENTRY = 'manifest.json'
export const LOG_ENTRY = 'session.jsonl'
export const WORKSPACE_ENTRY = 'workspace.json'
export const CONFIG_ENTRY = 'config.json'
export const GIT_BUNDLE_ENTRY = 'repo.bundle'

/** User-facing command failure with an actionable message. */
export class SessionTransferError extends Error {
  /**
   * @param message - actionable failure text.
   * @param options - optional underlying cause.
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SessionTransferError'
  }
}

/** One hashed archive entry. */
export interface ManifestFileEntry {
  readonly path: string
  readonly sha256: string
  readonly bytes?: number
}

/** Optional repository bundle manifest entry. */
export interface ManifestGitBundleEntry extends ManifestFileEntry {
  readonly path: typeof GIT_BUNDLE_ENTRY
  readonly repositoryRoot: string
  readonly dirty: boolean
}

/** Git availability recorded by the exporter. */
export type ManifestGit =
  | { readonly kind: 'bundle' }
  | { readonly kind: 'none'; readonly reason: string }

/** Transfer fence requirement carried by the package. */
export interface ManifestFence {
  readonly required: boolean
  readonly epoch: number
}

/** Strictly validated package manifest. */
export interface TransferManifest {
  readonly format: typeof PACKAGE_FORMAT
  readonly version: typeof PACKAGE_VERSION
  readonly createdAt: string
  readonly harnessVersion: string
  readonly sessionId: string
  readonly sessionFormatVersion: number
  readonly sourceCwd: string | null
  readonly compression: 'zstd' | 'none'
  readonly entries: {
    readonly log: ManifestFileEntry & { readonly path: typeof LOG_ENTRY; readonly bytes: number }
    readonly workspace?: ManifestFileEntry & { readonly path: typeof WORKSPACE_ENTRY }
    readonly config: ManifestFileEntry & { readonly path: typeof CONFIG_ENTRY }
    readonly gitBundle?: ManifestGitBundleEntry
  }
  readonly git: ManifestGit
  readonly fence: ManifestFence
}

/** One workspace binding exported for a session. */
export interface WorkspacePackageRecord {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** Workspace subset packaged with a session. */
export interface WorkspacePackageData {
  readonly version: 1
  readonly sessionId: string
  readonly workspaces: readonly WorkspacePackageRecord[]
  readonly archived: boolean
  readonly pinned: boolean
}

/** Whitelisted profile bundle configuration packaged with a session. */
export interface ConfigPackageData {
  readonly version: 1
  readonly profiles: Readonly<Record<string, { readonly bundles: readonly string[] }>>
}

/** Git bundle payload and metadata. */
export interface GitBundleData {
  readonly bytes: Uint8Array
  readonly repositoryRoot: string
  readonly dirty: boolean
}

/** Data needed to assemble one transfer package. */
export interface PackageBuildInput {
  readonly sessionId: string
  readonly sourceCwd: string | null
  readonly compression: 'zstd' | 'none'
  readonly harnessVersion: string
  readonly createdAt: string
  readonly logText: string
  readonly workspace?: WorkspacePackageData
  readonly config: ConfigPackageData
  readonly git: ManifestGit
  readonly gitBundle?: GitBundleData
  readonly fence: ManifestFence
}

/** Validated package contents with parsed side data. */
export interface ParsedPackage {
  readonly manifest: TransferManifest
  readonly log: RestoredSessionLog
  readonly workspace?: WorkspacePackageData
  readonly config: ConfigPackageData
  readonly gitBundle?: Uint8Array
}

/** Restored current-format session log plus its source metadata. */
export interface RestoredSessionLog {
  readonly storedVersion: number
  readonly currentVersion: number
  readonly sourceCwd: string | undefined
  readonly header: SessionHeader
  readonly inheritedEventCount: number
  readonly events: SessionEvent[]
}

/** Result of reconciling the workspace registry for one imported session. */
export interface WorkspaceReconcileResult {
  readonly status: 'updated' | 'unchanged' | 'absent'
  readonly path?: string
  readonly workspaceId?: string
  readonly archived?: boolean
  readonly pinned?: boolean
  readonly priorText?: string
  readonly writtenText?: string
}

/** Result of restoring the whitelisted profile configuration subset. */
export interface ConfigRestoreResult {
  readonly created: string[]
  readonly skipped: string[]
  readonly createdDirs: string[]
}

/** Result of creating one git bundle for an exported session. */
export interface GitBundleResult {
  readonly git: ManifestGit
  readonly gitBundle?: GitBundleData
  readonly warning?: string
}

/**
 * Test whether a value is a non-null, non-array object.
 * @param value - candidate value.
 * @returns whether the value is a record.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new SessionTransferError(`${label} field "${key}" must be a non-empty string`)
  }
  return value
}

function stringArray(value: unknown, message: string): string[] {
  if (!Array.isArray(value)) throw new SessionTransferError(message)
  const strings: string[] = []
  for (const item of value as readonly unknown[]) {
    if (typeof item !== 'string') throw new SessionTransferError(message)
    strings.push(item)
  }
  return strings
}

function requireStringArray(record: Record<string, unknown>, key: string, label: string): string[] {
  return stringArray(record[key], `${label} field "${key}" must be an array of strings`)
}

function requireRecord(record: Record<string, unknown>, key: string, label: string): Record<string, unknown> {
  const value = record[key]
  if (!isRecord(value)) throw new SessionTransferError(`${label} field "${key}" must be an object`)
  return value
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const known = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!known.has(key)) throw new SessionTransferError(`${label} has unexpected field "${key}"`)
  }
}

function assertRequiredKeys(record: Record<string, unknown>, required: readonly string[], label: string): void {
  for (const key of required) {
    if (!Object.hasOwn(record, key)) throw new SessionTransferError(`${label} lacks required field "${key}"`)
  }
}

function parseJsonText(text: string, label: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error: unknown) {
    throw new SessionTransferError(`${label} is not valid JSON`, { cause: error })
  }
}

function parseJsonRecord(text: string, label: string): Record<string, unknown> {
  const value = parseJsonText(text, label)
  if (!isRecord(value)) throw new SessionTransferError(`${label} must be a JSON object`)
  return value
}

function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error: unknown) {
    throw new SessionTransferError(`${label} is not valid UTF-8`, { cause: error })
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

const SHA256_TEXT = /^[0-9a-f]{64}$/u

function requireFileEntry(
  value: unknown,
  expectedPath: string,
  label: string,
  extraAllowedKeys: readonly string[] = [],
): ManifestFileEntry {
  if (!isRecord(value)) throw new SessionTransferError(`${label} must be an object`)
  assertAllowedKeys(value, ['path', 'sha256', 'bytes', ...extraAllowedKeys], label)
  assertRequiredKeys(value, ['path', 'sha256'], label)
  if (value['path'] !== expectedPath) {
    throw new SessionTransferError(`${label} path must be "${expectedPath}"`)
  }
  const sha256 = requireString(value, 'sha256', label)
  if (!SHA256_TEXT.test(sha256)) throw new SessionTransferError(`${label} sha256 must be 64 lowercase hex characters`)
  const entry: ManifestFileEntry = { path: expectedPath, sha256 }
  if (value['bytes'] !== undefined) {
    const bytes = value['bytes']
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw new SessionTransferError(`${label} bytes must be a non-negative safe integer`)
    }
    return { ...entry, bytes }
  }
  return entry
}

function validateManifest(value: unknown): TransferManifest {
  if (!isRecord(value)) throw new SessionTransferError('package manifest must be a JSON object')
  const label = 'package manifest'
  assertAllowedKeys(value, [
    'format', 'version', 'createdAt', 'harnessVersion', 'sessionId', 'sessionFormatVersion',
    'sourceCwd', 'compression', 'entries', 'git', 'fence',
  ], label)
  assertRequiredKeys(value, [
    'format', 'version', 'createdAt', 'harnessVersion', 'sessionId', 'sessionFormatVersion',
    'sourceCwd', 'compression', 'entries', 'git', 'fence',
  ], label)
  if (value['format'] !== PACKAGE_FORMAT) {
    throw new SessionTransferError(`unsupported package format ${JSON.stringify(value['format'])}`)
  }
  if (value['version'] !== PACKAGE_VERSION) {
    throw new SessionTransferError(`unsupported package version ${JSON.stringify(value['version'])}; this build reads version ${PACKAGE_VERSION}`)
  }
  const createdAt = requireString(value, 'createdAt', label)
  const harnessVersion = requireString(value, 'harnessVersion', label)
  const sessionId = requireString(value, 'sessionId', label)
  const formatVersion = value['sessionFormatVersion']
  if (typeof formatVersion !== 'number' || !Number.isSafeInteger(formatVersion) || formatVersion < 0) {
    throw new SessionTransferError('package manifest field "sessionFormatVersion" must be a non-negative safe integer')
  }
  const sourceCwdValue = value['sourceCwd']
  if (sourceCwdValue !== null && typeof sourceCwdValue !== 'string') {
    throw new SessionTransferError('package manifest field "sourceCwd" must be an absolute path string or null')
  }
  if (typeof sourceCwdValue === 'string' && (sourceCwdValue.length === 0 || !isAbsolute(sourceCwdValue))) {
    throw new SessionTransferError('package manifest field "sourceCwd" must be an absolute path string or null')
  }
  const compression = value['compression']
  if (compression !== 'zstd' && compression !== 'none') {
    throw new SessionTransferError('package manifest field "compression" must be "zstd" or "none"')
  }
  const entriesRecord = requireRecord(value, 'entries', label)
  assertAllowedKeys(entriesRecord, ['log', 'workspace', 'config', 'gitBundle'], `${label} entries`)
  assertRequiredKeys(entriesRecord, ['log', 'config'], `${label} entries`)
  const logEntryBase = requireFileEntry(entriesRecord['log'], LOG_ENTRY, `${label} entries.log`)
  if (logEntryBase.bytes === undefined) {
    throw new SessionTransferError(`${label} entries.log bytes must be a non-negative safe integer`)
  }
  const logEntry = logEntryBase as ManifestFileEntry & { readonly path: typeof LOG_ENTRY; readonly bytes: number }
  const configEntry = requireFileEntry(entriesRecord['config'], CONFIG_ENTRY, `${label} entries.config`) as
    ManifestFileEntry & { readonly path: typeof CONFIG_ENTRY }
  const workspaceEntry = entriesRecord['workspace'] === undefined
    ? undefined
    : requireFileEntry(entriesRecord['workspace'], WORKSPACE_ENTRY, `${label} entries.workspace`) as
      ManifestFileEntry & { readonly path: typeof WORKSPACE_ENTRY }
  let gitBundleEntry: ManifestGitBundleEntry | undefined
  if (entriesRecord['gitBundle'] !== undefined) {
    const rawBundle = entriesRecord['gitBundle']
    const base = requireFileEntry(rawBundle, GIT_BUNDLE_ENTRY, `${label} entries.gitBundle`, ['repositoryRoot', 'dirty'])
    const bundleRecord = rawBundle as Record<string, unknown>
    const repositoryRoot = requireString(bundleRecord, 'repositoryRoot', `${label} entries.gitBundle`)
    if (!isAbsolute(repositoryRoot)) {
      throw new SessionTransferError(`${label} entries.gitBundle repositoryRoot must be absolute`)
    }
    if (typeof bundleRecord['dirty'] !== 'boolean') {
      throw new SessionTransferError(`${label} entries.gitBundle dirty must be boolean`)
    }
    gitBundleEntry = { ...base, path: GIT_BUNDLE_ENTRY, repositoryRoot, dirty: bundleRecord['dirty'] }
  }
  const gitRecord = requireRecord(value, 'git', label)
  if (gitRecord['kind'] === 'bundle') {
    assertAllowedKeys(gitRecord, ['kind'], `${label} git`)
    if (gitBundleEntry === undefined) {
      throw new SessionTransferError(`${label} git.kind is "bundle" but entries.gitBundle is absent`)
    }
  } else if (gitRecord['kind'] === 'none') {
    assertAllowedKeys(gitRecord, ['kind', 'reason'], `${label} git`)
    requireString(gitRecord, 'reason', `${label} git`)
    if (gitBundleEntry !== undefined) {
      throw new SessionTransferError(`${label} git.kind is "none" but entries.gitBundle is present`)
    }
  } else {
    throw new SessionTransferError(`${label} git.kind must be "bundle" or "none"`)
  }
  const fenceRecord = requireRecord(value, 'fence', label)
  assertAllowedKeys(fenceRecord, ['required', 'epoch'], `${label} fence`)
  assertRequiredKeys(fenceRecord, ['required', 'epoch'], `${label} fence`)
  if (typeof fenceRecord['required'] !== 'boolean') {
    throw new SessionTransferError(`${label} fence.required must be boolean`)
  }
  const epoch = fenceRecord['epoch']
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) {
    throw new SessionTransferError(`${label} fence.epoch must be a non-negative safe integer`)
  }
  if (fenceRecord['required'] && epoch === 0) {
    throw new SessionTransferError(`${label} fence.epoch must be positive when fence.required is true`)
  }
  const git: ManifestGit = gitRecord['kind'] === 'bundle'
    ? { kind: 'bundle' }
    : { kind: 'none', reason: requireString(gitRecord, 'reason', `${label} git`) }
  return {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    createdAt,
    harnessVersion,
    sessionId,
    sessionFormatVersion: formatVersion,
    sourceCwd: sourceCwdValue,
    compression,
    entries: {
      log: logEntry,
      ...(workspaceEntry === undefined ? {} : { workspace: workspaceEntry }),
      config: configEntry,
      ...(gitBundleEntry === undefined ? {} : { gitBundle: gitBundleEntry }),
    },
    git,
    fence: { required: fenceRecord['required'], epoch },
  }
}

/**
 * Validate one workspace package section.
 * @param value - parsed JSON value.
 * @param sessionId - manifest session id the workspace section must name.
 * @returns validated workspace package data.
 */
export function validateWorkspacePackage(value: unknown, sessionId: string): WorkspacePackageData {
  if (!isRecord(value)) throw new SessionTransferError('package workspace.json must be a JSON object')
  assertAllowedKeys(value, ['version', 'sessionId', 'workspaces', 'archived', 'pinned'], 'package workspace.json')
  assertRequiredKeys(value, ['version', 'sessionId', 'workspaces', 'archived', 'pinned'], 'package workspace.json')
  if (value['version'] !== 1) throw new SessionTransferError('package workspace.json version must be 1')
  const declaredId = requireString(value, 'sessionId', 'package workspace.json')
  if (declaredId !== sessionId) {
    throw new SessionTransferError(`package workspace.json sessionId "${declaredId}" does not match manifest "${sessionId}"`)
  }
  const rawWorkspaces = value['workspaces']
  if (!Array.isArray(rawWorkspaces)) throw new SessionTransferError('package workspace.json workspaces must be an array')
  const workspaces: WorkspacePackageRecord[] = rawWorkspaces.map((entry, index) => {
    const label = `package workspace.json workspaces[${String(index)}]`
    if (!isRecord(entry)) throw new SessionTransferError(`${label} must be an object`)
    assertAllowedKeys(entry, ['id', 'path', 'title', 'createdAt', 'updatedAt'], label)
    assertRequiredKeys(entry, ['id', 'path', 'title', 'createdAt', 'updatedAt'], label)
    const path = requireString(entry, 'path', label)
    if (!isAbsolute(path)) throw new SessionTransferError(`${label} path must be absolute`)
    return {
      id: requireString(entry, 'id', label),
      path,
      title: requireString(entry, 'title', label),
      createdAt: requireString(entry, 'createdAt', label),
      updatedAt: requireString(entry, 'updatedAt', label),
    }
  })
  if (typeof value['archived'] !== 'boolean' || typeof value['pinned'] !== 'boolean') {
    throw new SessionTransferError('package workspace.json archived and pinned must be boolean')
  }
  if (value['archived'] && value['pinned']) {
    throw new SessionTransferError('package workspace.json cannot mark the session both archived and pinned')
  }
  return { version: 1, sessionId, workspaces, archived: value['archived'], pinned: value['pinned'] }
}

/**
 * Validate one config package section.
 * @param value - parsed JSON value.
 * @returns validated config package data.
 */
export function validateConfigPackage(value: unknown): ConfigPackageData {
  if (!isRecord(value)) throw new SessionTransferError('package config.json must be a JSON object')
  assertAllowedKeys(value, ['version', 'profiles'], 'package config.json')
  assertRequiredKeys(value, ['version', 'profiles'], 'package config.json')
  if (value['version'] !== 1) throw new SessionTransferError('package config.json version must be 1')
  const rawProfiles = requireRecord(value, 'profiles', 'package config.json')
  const profiles: Record<string, { readonly bundles: readonly string[] }> = {}
  for (const [name, entry] of Object.entries(rawProfiles)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name)) {
      throw new SessionTransferError(`package config.json has invalid profile name ${JSON.stringify(name)}`)
    }
    if (!isRecord(entry)) throw new SessionTransferError(`package config.json profile "${name}" must be an object`)
    assertAllowedKeys(entry, ['bundles'], `package config.json profile "${name}"`)
    profiles[name] = { bundles: requireStringArray(entry, 'bundles', `package config.json profile "${name}"`) }
  }
  return { version: 1, profiles }
}

/**
 * Convert a validated current logical header to the persistence header.
 * @param header - restored current format header.
 * @param cwdOverride - optional explicit cwd; undefined keeps the header cwd, null omits cwd.
 * @returns persistence header.
 */
export function toSessionHeader(header: SessionFormatHeader, cwdOverride?: string | null): SessionHeader {
  const cwd = cwdOverride === undefined ? header.cwd : cwdOverride === null ? undefined : cwdOverride
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(header.id),
    createdAt: header.createdAt,
    ...(cwd === undefined ? {} : { cwd }),
    ...(header.parentSession === undefined ? {} : { parentSession: SessionId(header.parentSession) }),
    isSeeded: header.isSeeded,
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    delegationDepth: header.delegationDepth,
    ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
  }
}

/**
 * Convert a persistence header to the current logical format header.
 * @param header - current persistence header.
 * @returns current format header.
 */
export function toSessionFormatHeader(header: SessionHeader): SessionFormatHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: header.id,
    createdAt: header.createdAt,
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
    ...(header.parentSession === undefined ? {} : { parentSession: header.parentSession }),
    isSeeded: header.isSeeded,
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    delegationDepth: header.delegationDepth ?? 0,
    ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
  }
}

/**
 * Serialize a current session log as canonical physical v4 JSONL.
 * @param header - current persistence header.
 * @param events - validated current events in sequence order.
 * @param inheritedEventCount - exact inherited prefix length.
 * @returns JSONL text with a trailing newline.
 */
export function serializeCurrentLog(
  header: SessionHeader,
  events: readonly SessionEvent[],
  inheritedEventCount: number,
): string {
  const encodedHeader = sessionFormatCatalog.encodeCurrentHeader(toSessionFormatHeader(header), inheritedEventCount)
  const lines = [JSON.stringify(encodedHeader)]
  for (const event of events) {
    lines.push(JSON.stringify(sessionFormatCatalog.encodeCurrentEvent(event as SessionFormatEvent)))
  }
  return `${lines.join('\n')}\n`
}

/**
 * Restore and validate one package log through the official format catalog.
 * @param bytes - package log entry bytes.
 * @param sessionId - manifest session id the header must match.
 * @param manifestFormatVersion - manifest-recorded physical format version.
 * @returns restored current session log.
 */
export function restorePackageLog(
  bytes: Uint8Array,
  sessionId: string,
  manifestFormatVersion: number,
): RestoredSessionLog {
  const text = decodeUtf8(bytes, 'package session.jsonl')
  if (!text.endsWith('\n')) throw new SessionTransferError('package session.jsonl must end with a newline')
  const body = text.slice(0, -1)
  if (body.length === 0) throw new SessionTransferError('package session.jsonl is empty')
  const lines = body.split('\n')
  for (const [index, line] of lines.entries()) {
    if (line.length === 0 || line !== line.trim()) {
      throw new SessionTransferError(`package session.jsonl line ${String(index + 1)} must be compact non-empty JSON`)
    }
  }
  const headerValue: unknown = parseJsonText(lines[0] as string, 'package session.jsonl header')
  if (!isRecord(headerValue)) throw new SessionTransferError('package session.jsonl header must be a JSON object')
  const rawHeaderId = headerValue['id']
  if (typeof rawHeaderId !== 'string' || rawHeaderId !== sessionId) {
    throw new SessionTransferError(
      `package session.jsonl header id ${JSON.stringify(rawHeaderId)} does not match manifest sessionId "${sessionId}"`,
    )
  }
  const classified = sessionFormatCatalog.readHeader(headerValue)
  if (classified.status === 'malformed' || classified.status === 'unsupported') {
    throw new SessionTransferError(`package session log refused: ${classified.reason}`)
  }
  if (classified.storedVersion !== manifestFormatVersion) {
    throw new SessionTransferError(
      `package manifest sessionFormatVersion ${String(manifestFormatVersion)} does not match session log v${String(classified.storedVersion)}`,
    )
  }
  let artifact: SessionFormatArtifact
  try {
    const restore = createSessionFormatCatalogWithChildren([]).createRestore(headerValue, {
      recovery: 'strict',
      validation: 'current',
    })
    for (const row of lines.slice(1)) {
      restore.decodeRow(parseJsonText(row, 'package session.jsonl event'))
    }
    artifact = restore.finish()
  } catch (error: unknown) {
    throw new SessionTransferError(`package session log failed validation: ${errorMessage(error)}`, { cause: error })
  }
  if (artifact.header.id !== sessionId) {
    throw new SessionTransferError(`restored session header id "${artifact.header.id}" does not match manifest "${sessionId}"`)
  }
  return {
    storedVersion: classified.storedVersion,
    currentVersion: SESSION_FORMAT_VERSION,
    sourceCwd: artifact.header.cwd,
    header: toSessionHeader(artifact.header),
    inheritedEventCount: artifact.inheritedEventCount,
    events: artifact.events as SessionEvent[],
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build one ZIP package and its manifest.
 * @param input - validated session content and side data.
 * @returns archive bytes and manifest.
 */
export function createSessionPackage(input: PackageBuildInput): { bytes: Uint8Array; manifest: TransferManifest } {
  const logBytes = strToU8(input.logText)
  const workspaceBytes = input.workspace === undefined
    ? undefined
    : strToU8(`${JSON.stringify(input.workspace, null, 2)}\n`)
  const configBytes = strToU8(`${JSON.stringify(input.config, null, 2)}\n`)
  const logEntry = {
    path: LOG_ENTRY as typeof LOG_ENTRY,
    sha256: sha256Hex(logBytes),
    bytes: logBytes.length,
  }
  const configEntry = { path: CONFIG_ENTRY as typeof CONFIG_ENTRY, sha256: sha256Hex(configBytes) }
  const workspaceEntry = workspaceBytes === undefined
    ? undefined
    : { path: WORKSPACE_ENTRY as typeof WORKSPACE_ENTRY, sha256: sha256Hex(workspaceBytes) }
  const gitBundleEntry: ManifestGitBundleEntry | undefined = input.gitBundle === undefined
    ? undefined
    : {
      path: GIT_BUNDLE_ENTRY,
      sha256: sha256Hex(input.gitBundle.bytes),
      repositoryRoot: input.gitBundle.repositoryRoot,
      dirty: input.gitBundle.dirty,
    }
  const manifest: TransferManifest = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    createdAt: input.createdAt,
    harnessVersion: input.harnessVersion,
    sessionId: input.sessionId,
    sessionFormatVersion: SESSION_FORMAT_VERSION,
    sourceCwd: input.sourceCwd,
    compression: input.compression,
    entries: {
      log: logEntry,
      ...(workspaceEntry === undefined ? {} : { workspace: workspaceEntry }),
      config: configEntry,
      ...(gitBundleEntry === undefined ? {} : { gitBundle: gitBundleEntry }),
    },
    git: input.git,
    fence: input.fence,
  }
  const manifestBytes = strToU8(`${JSON.stringify(manifest, null, 2)}\n`)
  const zipEntries: Record<string, Uint8Array> = {
    [MANIFEST_ENTRY]: manifestBytes,
    [LOG_ENTRY]: logBytes,
    [CONFIG_ENTRY]: configBytes,
  }
  if (workspaceBytes !== undefined) zipEntries[WORKSPACE_ENTRY] = workspaceBytes
  if (input.gitBundle !== undefined) zipEntries[GIT_BUNDLE_ENTRY] = input.gitBundle.bytes
  try {
    return { bytes: zipSync(zipEntries, { level: 6 }), manifest }
  } catch (error: unknown) {
    throw new SessionTransferError(`failed to create package archive: ${errorMessage(error)}`, { cause: error })
  }
}

/**
 * Parse and strictly validate one ZIP package.
 * @param bytes - archive bytes.
 * @returns validated manifest, restored log, and side data.
 */
export function parseSessionPackage(bytes: Uint8Array): ParsedPackage {
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(bytes)
  } catch (error: unknown) {
    throw new SessionTransferError(`invalid package archive: ${errorMessage(error)}`, { cause: error })
  }
  const names = Object.keys(entries)
  const allowedNames = new Set([MANIFEST_ENTRY, LOG_ENTRY, WORKSPACE_ENTRY, CONFIG_ENTRY, GIT_BUNDLE_ENTRY])
  for (const name of names) {
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      throw new SessionTransferError(`package archive has unsafe entry path "${name}"`)
    }
    if (!allowedNames.has(name)) {
      throw new SessionTransferError(`package archive has unexpected entry "${name}"`)
    }
  }
  const manifestBytes = entries[MANIFEST_ENTRY]
  if (manifestBytes === undefined) throw new SessionTransferError(`package archive lacks ${MANIFEST_ENTRY}`)
  const manifest = validateManifest(parseJsonText(decodeUtf8(manifestBytes, MANIFEST_ENTRY), MANIFEST_ENTRY))
  const expectedNames = new Set([MANIFEST_ENTRY, manifest.entries.log.path, manifest.entries.config.path])
  if (manifest.entries.workspace !== undefined) expectedNames.add(manifest.entries.workspace.path)
  if (manifest.entries.gitBundle !== undefined) expectedNames.add(manifest.entries.gitBundle.path)
  if (names.length !== expectedNames.size) {
    const unexpected = names.find(name => !expectedNames.has(name))
    const missing = [...expectedNames].find(name => entries[name] === undefined)
    throw new SessionTransferError(
      unexpected !== undefined
        ? `package archive contains entry "${unexpected}" not declared by its manifest`
        : `package archive lacks declared entry "${missing ?? 'unknown'}"`,
    )
  }
  const logBytes = entries[LOG_ENTRY] as Uint8Array
  verifyEntry(logBytes, manifest.entries.log, 'entries.log')
  if (logBytes.length !== manifest.entries.log.bytes) {
    throw new SessionTransferError(
      `package entry entries.log byte count mismatch: manifest ${String(manifest.entries.log.bytes)}, archive ${String(logBytes.length)}`,
    )
  }
  const configBytes = entries[CONFIG_ENTRY] as Uint8Array
  verifyEntry(configBytes, manifest.entries.config, 'entries.config')
  const config = validateConfigPackage(parseJsonText(decodeUtf8(configBytes, CONFIG_ENTRY), CONFIG_ENTRY))
  let workspace: WorkspacePackageData | undefined
  if (manifest.entries.workspace !== undefined) {
    const workspaceBytes = entries[WORKSPACE_ENTRY] as Uint8Array
    verifyEntry(workspaceBytes, manifest.entries.workspace, 'entries.workspace')
    workspace = validateWorkspacePackage(
      parseJsonText(decodeUtf8(workspaceBytes, WORKSPACE_ENTRY), WORKSPACE_ENTRY),
      manifest.sessionId,
    )
  }
  let gitBundle: Uint8Array | undefined
  if (manifest.entries.gitBundle !== undefined) {
    const bundleBytes = entries[GIT_BUNDLE_ENTRY] as Uint8Array
    verifyEntry(bundleBytes, manifest.entries.gitBundle, 'entries.gitBundle')
    gitBundle = bundleBytes
  }
  const log = restorePackageLog(logBytes, manifest.sessionId, manifest.sessionFormatVersion)
  if (manifest.sourceCwd !== (log.sourceCwd ?? null)) {
    throw new SessionTransferError(
      `package manifest sourceCwd ${JSON.stringify(manifest.sourceCwd)} does not match session header cwd ${JSON.stringify(log.sourceCwd ?? null)}`,
    )
  }
  return { manifest, log, ...(workspace === undefined ? {} : { workspace }), config, ...(gitBundle === undefined ? {} : { gitBundle }) }
}

function verifyEntry(bytes: Uint8Array, entry: ManifestFileEntry, label: string): void {
  const digest = sha256Hex(bytes)
  if (digest !== entry.sha256) {
    throw new SessionTransferError(`package entry ${label} sha256 mismatch: manifest ${entry.sha256}, archive ${digest}`)
  }
}

const WORKSPACE_UNIT_VERSION = 2

interface StoredWorkspaceRecord {
  path: string
  title: string
  sessionIds: string[]
  createdAt: string
  updatedAt: string
}

interface StoredWorkspaceDocument {
  unit: { name: 'workspace'; version: typeof WORKSPACE_UNIT_VERSION }
  global: {
    initialized: boolean
    defaultWorkspaceId?: string
    workspaceIds: string[]
    archivedSessionIds: string[]
    pinnedSessionIds: string[]
  }
  tables: { workspaces: Record<string, StoredWorkspaceRecord> }
}

function parseStoredWorkspaceDocument(text: string): StoredWorkspaceDocument {
  const document = parseJsonRecord(text, 'workspace storage')
  assertAllowedKeys(document, ['unit', 'global', 'tables'], 'workspace storage')
  const unit = requireRecord(document, 'unit', 'workspace storage')
  assertAllowedKeys(unit, ['name', 'version'], 'workspace storage unit')
  if (unit['name'] !== 'workspace' || unit['version'] !== WORKSPACE_UNIT_VERSION) {
    throw new SessionTransferError('workspace storage has an unsupported unit header')
  }
  const globalRecord = requireRecord(document, 'global', 'workspace storage')
  assertAllowedKeys(globalRecord, [
    'initialized', 'defaultWorkspaceId', 'workspaceIds', 'archivedSessionIds', 'pinnedSessionIds', 'pendingMutation',
  ], 'workspace storage global')
  if (globalRecord['pendingMutation'] !== undefined) {
    throw new SessionTransferError('workspace storage has a pending mutation; open the harness to recover before importing')
  }
  if (typeof globalRecord['initialized'] !== 'boolean') {
    throw new SessionTransferError('workspace storage global.initialized must be boolean')
  }
  const defaultId = globalRecord['defaultWorkspaceId']
  if (defaultId !== undefined && typeof defaultId !== 'string') {
    throw new SessionTransferError('workspace storage global.defaultWorkspaceId must be a string')
  }
  const workspaceIds = requireStringArray(globalRecord, 'workspaceIds', 'workspace storage global')
  const archived = globalRecord['archivedSessionIds'] === undefined
    ? []
    : requireStringArray(globalRecord, 'archivedSessionIds', 'workspace storage global')
  const pinned = globalRecord['pinnedSessionIds'] === undefined
    ? []
    : requireStringArray(globalRecord, 'pinnedSessionIds', 'workspace storage global')
  const tables = requireRecord(document, 'tables', 'workspace storage')
  assertAllowedKeys(tables, ['workspaces'], 'workspace storage tables')
  const rawWorkspaces = tables['workspaces']
  if (rawWorkspaces !== undefined && !isRecord(rawWorkspaces)) {
    throw new SessionTransferError('workspace storage tables.workspaces must be an object')
  }
  const workspaces: Record<string, StoredWorkspaceRecord> = {}
  for (const [id, rawRecord] of Object.entries(rawWorkspaces ?? {})) {
    const label = `workspace storage record "${id}"`
    if (!isRecord(rawRecord)) throw new SessionTransferError(`${label} must be an object`)
    assertAllowedKeys(rawRecord, ['path', 'title', 'sessionIds', 'createdAt', 'updatedAt'], label)
    assertRequiredKeys(rawRecord, ['path', 'title', 'sessionIds', 'createdAt', 'updatedAt'], label)
    const path = requireString(rawRecord, 'path', label)
    if (!isAbsolute(path)) throw new SessionTransferError(`${label} path must be absolute`)
    workspaces[id] = {
      path,
      title: requireString(rawRecord, 'title', label),
      sessionIds: requireStringArray(rawRecord, 'sessionIds', label),
      createdAt: requireString(rawRecord, 'createdAt', label),
      updatedAt: requireString(rawRecord, 'updatedAt', label),
    }
  }
  return {
    unit: { name: 'workspace', version: WORKSPACE_UNIT_VERSION },
    global: {
      initialized: globalRecord['initialized'],
      ...(defaultId === undefined ? {} : { defaultWorkspaceId: defaultId }),
      workspaceIds,
      archivedSessionIds: archived,
      pinnedSessionIds: pinned,
    },
    tables: { workspaces },
  }
}

function serializeStoredWorkspaceDocument(document: StoredWorkspaceDocument): string {
  const global: Record<string, unknown> = {
    initialized: document.global.initialized,
    ...(document.global.defaultWorkspaceId === undefined ? {} : { defaultWorkspaceId: document.global.defaultWorkspaceId }),
    workspaceIds: document.global.workspaceIds,
    archivedSessionIds: document.global.archivedSessionIds,
    pinnedSessionIds: document.global.pinnedSessionIds,
  }
  const tables: Record<string, unknown> = { workspaces: document.tables.workspaces }
  return `${JSON.stringify({
    unit: document.unit,
    global,
    tables,
  }, null, 2)}\n`
}

function emptyWorkspaceDocument(): StoredWorkspaceDocument {
  return {
    unit: { name: 'workspace', version: WORKSPACE_UNIT_VERSION },
    global: {
      initialized: false,
      workspaceIds: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: { workspaces: {} },
  }
}

/**
 * Resolve the durable workspace JSON path under a harness home.
 * @param dshHome - resolved harness home.
 * @returns workspace storage file path.
 */
export function workspaceStoragePath(dshHome: string): string {
  return join(dshHome, 'storages', 'workspace.json')
}

/**
 * Collect the workspace subset associated with one session.
 * @param dshHome - resolved harness home.
 * @param sessionId - exported session id.
 * @returns workspace package data, or undefined when the session has no workspace record.
 */
export async function collectWorkspacePackage(
  dshHome: string,
  sessionId: string,
): Promise<WorkspacePackageData | undefined> {
  const path = workspaceStoragePath(dshHome)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined
    throw error
  }
  const document = parseStoredWorkspaceDocument(text)
  const workspaces: WorkspacePackageRecord[] = []
  for (const [id, record] of Object.entries(document.tables.workspaces)) {
    if (record.sessionIds.includes(sessionId)) {
      workspaces.push({ id, path: record.path, title: record.title, createdAt: record.createdAt, updatedAt: record.updatedAt })
    }
  }
  if (workspaces.length === 0) return undefined
  return {
    version: 1,
    sessionId,
    workspaces,
    archived: document.global.archivedSessionIds.includes(sessionId),
    pinned: document.global.pinnedSessionIds.includes(sessionId),
  }
}

/**
 * Reconcile the target workspace registry for one imported session.
 * @param options - harness home, session id, placement cwd, optional package subset, and rebind state.
 * @returns reconciliation result and rollback information.
 */
export async function reconcileWorkspace(options: {
  readonly dshHome: string
  readonly sessionId: string
  readonly targetPath: string | undefined
  readonly workspacePackage: WorkspacePackageData | undefined
  readonly rebind: boolean
  readonly now: string
}): Promise<WorkspaceReconcileResult> {
  const { dshHome, sessionId, targetPath, workspacePackage, rebind, now } = options
  if (targetPath === undefined) return { status: 'absent' }
  if (workspacePackage === undefined && !rebind) return { status: 'absent' }
  const storagePath = workspaceStoragePath(dshHome)
  await mkdir(dirname(storagePath), { recursive: true, mode: 0o700 })
  return withFileLock(storagePath, async () => {
    let priorText: string | undefined
    let document: StoredWorkspaceDocument
    try {
      priorText = await readFile(storagePath, 'utf8')
      document = parseStoredWorkspaceDocument(priorText)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        document = emptyWorkspaceDocument()
      } else {
        throw error
      }
    }
    const records = document.tables.workspaces
    const holderIds = Object.entries(records)
      .filter(([, record]) => record.sessionIds.includes(sessionId))
      .map(([id]) => id)
    const packageRecords = workspacePackage?.workspaces ?? []
    const existingTarget = Object.entries(records).find(([, record]) => record.path === targetPath)
    const shouldCreateTarget = packageRecords.length > 0 || holderIds.length > 0 || existingTarget !== undefined || rebind
    if (!shouldCreateTarget && workspacePackage === undefined) {
      return { status: 'absent' }
    }
    let changed = false
    for (const record of Object.values(records)) {
      if (record.path !== targetPath && record.sessionIds.includes(sessionId)) {
        record.sessionIds = record.sessionIds.filter(member => member !== sessionId)
        record.updatedAt = now
        changed = true
      }
    }
    let targetId = existingTarget?.[0]
    let targetRecord = existingTarget?.[1]
    if (targetRecord === undefined && (packageRecords.length > 0 || holderIds.length > 0 || rebind)) {
      const inherited = workspacePackage?.workspaces[0]
      const oldRecord = holderIds
        .map(id => records[id])
        .find((record): record is StoredWorkspaceRecord => record !== undefined)
      targetId = randomUUID()
      targetRecord = {
        path: targetPath,
        title: inherited?.title ?? oldRecord?.title ?? basename(targetPath),
        sessionIds: [],
        createdAt: now,
        updatedAt: now,
      }
      records[targetId] = targetRecord
      document.global.workspaceIds = [targetId, ...document.global.workspaceIds.filter(id => id !== targetId)]
      changed = true
    }
    if (targetRecord !== undefined) {
      if (!targetRecord.sessionIds.includes(sessionId)) {
        targetRecord.sessionIds = [...targetRecord.sessionIds, sessionId]
        targetRecord.updatedAt = now
        changed = true
      }
      if (targetId !== undefined && !document.global.workspaceIds.includes(targetId)) {
        document.global.workspaceIds = [targetId, ...document.global.workspaceIds]
        changed = true
      }
    }
    if (workspacePackage !== undefined) {
      const nextArchived = document.global.archivedSessionIds.filter(id => id !== sessionId)
      const nextPinned = document.global.pinnedSessionIds.filter(id => id !== sessionId)
      if (workspacePackage.archived) nextArchived.push(sessionId)
      if (workspacePackage.pinned) nextPinned.unshift(sessionId)
      if (!sameStringList(nextArchived, document.global.archivedSessionIds)) {
        document.global.archivedSessionIds = nextArchived
        changed = true
      }
      if (!sameStringList(nextPinned, document.global.pinnedSessionIds)) {
        document.global.pinnedSessionIds = nextPinned
        changed = true
      }
      if (!document.global.initialized) {
        document.global.initialized = true
        changed = true
      }
    }
    if (changed || priorText === undefined) {
      if (targetRecord !== undefined && !document.global.initialized) {
        document.global.initialized = true
      }
      const writtenText = serializeStoredWorkspaceDocument(document)
      if (writtenText !== priorText) {
        await writeFileAtomic(storagePath, writtenText, { mode: 0o600, dirMode: 0o700 })
        return {
          status: 'updated',
          path: targetPath,
          ...(targetId === undefined ? {} : { workspaceId: targetId }),
          archived: workspacePackage?.archived ?? document.global.archivedSessionIds.includes(sessionId),
          pinned: workspacePackage?.pinned ?? document.global.pinnedSessionIds.includes(sessionId),
          ...(priorText === undefined ? {} : { priorText }),
          writtenText,
        }
      }
    }
    return {
      status: 'unchanged',
      path: targetPath,
      ...(targetId === undefined ? {} : { workspaceId: targetId }),
      archived: workspacePackage?.archived ?? document.global.archivedSessionIds.includes(sessionId),
      pinned: workspacePackage?.pinned ?? document.global.pinnedSessionIds.includes(sessionId),
      priorText,
    }
  })
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * Restore the workspace file to its pre-import bytes after an import failure.
 * @param dshHome - resolved harness home.
 * @param result - reconciliation result from the failed import.
 * @returns settlement after the prior state is restored.
 */
export async function rollbackWorkspace(dshHome: string, result: WorkspaceReconcileResult): Promise<void> {
  if (result.status !== 'updated') return
  const storagePath = workspaceStoragePath(dshHome)
  await withFileLock(storagePath, async () => {
    const current = await readFile(storagePath, 'utf8')
    if (result.writtenText !== undefined && current !== result.writtenText) {
      throw new SessionTransferError('workspace storage changed during import rollback; refusing to overwrite newer writes')
    }
    if (result.priorText === undefined) {
      await rm(storagePath, { force: true })
    } else {
      await writeFileAtomic(storagePath, result.priorText, { mode: 0o600, dirMode: 0o700 })
    }
  })
}

/**
 * Collect the whitelisted profile bundle configuration subset.
 * @param dshHome - resolved harness home.
 * @returns config package data; never reads credentials or patch files.
 */
export async function collectConfigPackage(dshHome: string): Promise<ConfigPackageData> {
  const profilesDir = join(dshHome, 'profiles')
  let entries: Dirent[]
  try {
    entries = await readdir(profilesDir, { withFileTypes: true })
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { version: 1, profiles: {} }
    throw error
  }
  const profiles: Record<string, { readonly bundles: readonly string[] }> = {}
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory()) continue
    const manifestPath = join(profilesDir, entry.name, 'package.json')
    let text: string
    try {
      text = await readFile(manifestPath, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') continue
      throw error
    }
    let manifest: Record<string, unknown>
    try {
      manifest = parseJsonRecord(text, `profile "${entry.name}" package.json`)
    } catch (error: unknown) {
      throw new SessionTransferError(`profile "${entry.name}" package.json is malformed: ${errorMessage(error)}`, { cause: error })
    }
    const dsh = manifest['dsh']
    if (!isRecord(dsh)) continue
    const profile = dsh['profile']
    if (!isRecord(profile)) continue
    const bundlesValue = profile['bundles']
    if (bundlesValue === undefined) continue
    profiles[entry.name] = {
      bundles: stringArray(bundlesValue, `profile "${entry.name}" dsh.profile.bundles must be an array of strings`),
    }
  }
  return { version: 1, profiles }
}

/**
 * Restore missing profiles from the whitelisted config subset.
 * @param dshHome - resolved harness home.
 * @param config - validated config package data.
 * @returns created and skipped profile names.
 */
export async function restoreConfigPackage(dshHome: string, config: ConfigPackageData): Promise<ConfigRestoreResult> {
  const created: string[] = []
  const skipped: string[] = []
  const createdDirs: string[] = []
  try {
    for (const name of Object.keys(config.profiles).sort((left, right) => left.localeCompare(right))) {
      const dir = join(dshHome, 'profiles', name)
      const manifestPath = join(dir, 'package.json')
      let manifestExists = true
      try {
        await access(manifestPath)
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') manifestExists = false
        else throw error
      }
      if (manifestExists) {
        skipped.push(name)
        continue
      }
      let dirExists = true
      try {
        await access(dir)
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') dirExists = false
        else throw error
      }
      if (!dirExists) createdDirs.push(dir)
      initProfile(dir, config.profiles[name]?.bundles ?? [])
      created.push(name)
    }
  } catch (error: unknown) {
    for (const dir of createdDirs.reverse()) {
      await rm(dir, { recursive: true, force: true }).catch((cleanupError: unknown) => { void cleanupError })
    }
    throw error
  }
  return { created, skipped, createdDirs }
}

/**
 * Determine whether a path exists and is a directory.
 * @param path - candidate path.
 * @returns whether the path names an existing directory.
 */
export async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false
    throw error
  }
}

/**
 * Resolve an explicit rebind cwd according to the design rules.
 * @param input - user-supplied cwd.
 * @returns canonical absolute existing directory.
 */
export async function resolveRebindCwd(input: string): Promise<string> {
  if (input.length === 0) throw new SessionTransferError('--cwd needs an existing absolute directory')
  if (!isAbsolute(input)) {
    throw new SessionTransferError(`--cwd must be an absolute path of an existing directory, got ${JSON.stringify(input)}`)
  }
  if (!(await isExistingDirectory(input))) {
    throw new SessionTransferError(`--cwd ${JSON.stringify(input)} must be an existing directory`)
  }
  try {
    return await realpath(input)
  } catch (error: unknown) {
    throw new SessionTransferError(`--cwd ${JSON.stringify(input)} could not be resolved: ${errorMessage(error)}`, { cause: error })
  }
}

/**
 * Resolve the canonical form of an existing source cwd when possible.
 * @param cwd - stored header cwd.
 * @returns canonical path when it exists, otherwise the stored path.
 */
export async function canonicalSourceCwd(cwd: string): Promise<string> {
  try {
    return await realpath(cwd)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return cwd
    throw error
  }
}

async function runProcess(
  command: string,
  args: readonly string[],
): Promise<{ code: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.on('error', (error: NodeJS.ErrnoException) => {
      resolve({ code: null, stdout: '', stderr: '', error })
    })
    child.on('close', (code) => {
      resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') })
    })
  })
}

/**
 * Create an optional git bundle for the session's working directory.
 * @param cwd - session header cwd.
 * @returns bundle data and metadata; non-git directories record a reason instead.
 */
export async function createGitBundle(cwd: string | undefined): Promise<GitBundleResult> {
  if (cwd === undefined) return { git: { kind: 'none', reason: 'session has no working directory' } }
  if (!(await isExistingDirectory(cwd))) {
    return { git: { kind: 'none', reason: `working directory does not exist: ${cwd}` } }
  }
  const inside = await runProcess('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'])
  if (inside.error !== undefined) {
    if (inside.error.code === 'ENOENT') return { git: { kind: 'none', reason: 'git executable not found' } }
    throw new SessionTransferError(`git check failed: ${inside.error.message}`, { cause: inside.error })
  }
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    return { git: { kind: 'none', reason: 'working directory is not a git work tree' } }
  }
  const head = await runProcess('git', ['-C', cwd, 'rev-parse', '--verify', 'HEAD'])
  if (head.code !== 0) {
    return { git: { kind: 'none', reason: 'git repository has no commits' } }
  }
  const rootResult = await runProcess('git', ['-C', cwd, 'rev-parse', '--show-toplevel'])
  if (rootResult.code !== 0) {
    throw new SessionTransferError(`git repository root lookup failed: ${rootResult.stderr.trim()}`)
  }
  const repositoryRoot = rootResult.stdout.trim()
  if (repositoryRoot.length === 0 || !isAbsolute(repositoryRoot)) {
    throw new SessionTransferError('git repository root lookup returned no absolute path')
  }
  const statusResult = await runProcess('git', ['-C', cwd, 'status', '--porcelain', '--untracked-files=normal'])
  if (statusResult.code !== 0) {
    throw new SessionTransferError(`git status failed: ${statusResult.stderr.trim()}`)
  }
  const dirty = statusResult.stdout.trim().length > 0
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-session-bundle-'))
  try {
    const bundlePath = join(tempDir, 'repo.bundle')
    const bundleResult = await runProcess('git', ['-C', cwd, 'bundle', 'create', bundlePath, '--all'])
    if (bundleResult.code !== 0) {
      throw new SessionTransferError(`git bundle creation failed: ${bundleResult.stderr.trim()}`)
    }
    const bytes = await readFile(bundlePath)
    return {
      git: { kind: 'bundle' },
      gitBundle: { bytes: new Uint8Array(bytes), repositoryRoot, dirty },
      ...(dirty ? { warning: 'working tree has uncommitted changes; repo.bundle contains committed history only' } : {}),
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

/**
 * Decode a package file read from disk or stdin.
 * @param bytes - raw archive bytes.
 * @returns validated package content.
 */
export function decodePackageBytes(bytes: Uint8Array): ParsedPackage {
  return parseSessionPackage(bytes)
}

/**
 * Encode raw JSON for deterministic package side files.
 * @param value - JSON value.
 * @returns pretty JSON with trailing newline.
 */
export function encodeSideJson(value: unknown): Uint8Array {
  return strToU8(`${JSON.stringify(value, null, 2)}\n`)
}

/** Re-exported fflate decoder for tests and callers inspecting entries. */
export { strFromU8, strToU8 }
