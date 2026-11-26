/**
 * Compact, crash-safe, multi-host-safe file-backed prompt history store for
 * `@kabxx/dsh-input-history`.
 *
 * Stored under `ctx.dshHomePath('plugins', '@kabxx', 'dsh-input-history', 'v<version>', 'history.json')`.
 *
 * Design guarantees:
 * - Prompt-level deduplication (re-submitting a
 *   prompt moves it to the top and increments useCount).
 * - Per-session and per-workspace recency timestamps so switching between
 *   global / workspace / session scopes never leaks cross-project ordering.
 * - Cross-process file lock + disk-authoritative read-merge-write + monotonic
 *   `clearEpoch`, so multiple local Host processes on the same machine sharing
 *   the same DSH_HOME never clobber each other's writes or resurrect cleared
 *   history. (Note: cross-host shared network filesystems remain subject to
 *   POSIX lease/rename fencing limits if a remote writer pauses past the lock
 *   stale timeout immediately before `rename()`.)
 * - Transactional copy-on-write: in-memory entries and dual-capture dedupe
 *   state are updated ONLY after the atomic temp-file + rename write succeeds.
 *   A failed write leaves memory and dedupe state completely unchanged.
 * - Retains strictly up to `maxEntries` (default 100).
 * - Seamless migration from older versioned `history.json` files; `clearAll()`
 *   wipes sibling `v<ver>/history.json` files and orphan `history.json.tmp.*`
 *   files so no cleared plaintext remains on disk.
 * - One-time cold-start backfill from recent non-subagent sessions via
 *   `ctx.sessionPersistence`, persisting `pendingBackfillSessions` so sessions
 *   that hit transient read errors are automatically retried on next restart.
 */
import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants, readFileSync, realpathSync, statSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_SCOPE,
  HISTORY_SCHEMA_VERSION,
  MAX_BACKFILL_SESSIONS,
  RAPID_DEDUPE_WINDOW_MS,
  normalizeMaxEntries,
  normalizePrompt,
  normalizeScope,
  normalizeWorkspacePath,
} from '../shared/constants.js'

const VERSION_DIR_PATTERN = /^v\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/iu
const EARLY_EXIT_SKEW_MS = 60_000
const LOCK_RETRY_BASE_MS = 10
const LOCK_RETRY_JITTER_MS = 20
const LOCK_TIMEOUT_MS = 5_000
const LOCK_STALE_MS = 15_000
const LOCK_HEARTBEAT_MS = 2_000
const TMP_STALE_MS = 60_000
const MAX_BACKFILL_RETRIES = 5
const MAX_SEEN_MESSAGE_HASHES = 512
const MAX_PENDING_QUEUED_HASHES = 512
const MAX_CLEARED_MESSAGE_HASHES = 512
const MAX_LIVE_EVENT_KEYS = 512
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

const PROCESS_HOSTNAME = hostname()
const PROCESS_INSTANCE_ID = randomBytes(8).toString('hex')
/** Lock tokens currently held by active `HistoryStore` instances in this process. */
const activeLocalLockTokens = new Set()

function readLinuxBootIdSync() {
  if (process.platform !== 'linux') return null
  try {
    const raw = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    return raw || null
  } catch {
    return null
  }
}

/**
 * Read a Linux process's immutable kernel start time (field 22 of `/proc/<pid>/stat`),
 * allowing us to distinguish a paused original lock owner from an unrelated process
 * that later recycled the same PID after a crash.
 */
function readLinuxPidStartTimeSync(pid) {
  if (process.platform !== 'linux') return null
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const closeParen = raw.lastIndexOf(')')
    if (closeParen === -1) return null
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/)
    const starttime = fields[19]
    return typeof starttime === 'string' && /^\d+$/.test(starttime) ? starttime : null
  } catch {
    return null
  }
}

const PROCESS_BOOT_ID = readLinuxBootIdSync()
const PROCESS_PID_START_TIME = readLinuxPidStartTimeSync(process.pid)

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function hashPrompt(prompt) {
  return createHash('sha256').update(prompt).digest('hex')
}

/**
 * Compute an opaque, zero-plaintext SHA-256 digest identifying one durable DSH
 * message `(sessionId, messageId, prompt)` for cross-restart & cross-Host dedupe.
 */
function hashSeenMessage(sessionId, messageId, prompt) {
  return createHash('sha256')
    .update(`${sessionId.length}:${sessionId}:${messageId.length}:${messageId}:${prompt}`)
    .digest('hex')
}

function rememberBoundedSet(set, key, maxSize) {
  set.delete(key)
  set.add(key)
  if (set.size > maxSize) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

function sanitizeHashSet(raw, maxSize = MAX_SEEN_MESSAGE_HASHES) {
  /** @type {Set<string>} */
  const out = new Set()
  const items = raw instanceof Set ? raw : (Array.isArray(raw) ? raw : null)
  if (!items) return out
  for (const item of items) {
    if (typeof item !== 'string') continue
    const clean = item.trim().toLowerCase()
    if (!SHA256_HEX_PATTERN.test(clean)) continue
    rememberBoundedSet(out, clean, maxSize)
  }
  return out
}

function mergeHashSets(left, right, maxSize = MAX_SEEN_MESSAGE_HASHES) {
  const out = sanitizeHashSet(left, maxSize)
  if (right) {
    for (const item of right) {
      if (typeof item !== 'string') continue
      const clean = item.trim().toLowerCase()
      if (!SHA256_HEX_PATTERN.test(clean)) continue
      rememberBoundedSet(out, clean, maxSize)
    }
  }
  return out
}

function isProcessAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

function formatStatStamp(st) {
  if (!st) return null
  if (typeof st.mtimeNs === 'bigint') {
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
  }
  return `${st.dev ?? 0}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs ?? 0}`
}

function isNativeAbsolutePath(raw) {
  if (process.platform === 'win32') {
    return /^(?:\\\\\?\\(?:UNC[\\/]|[A-Za-z]:)|[A-Za-z]:[\\/]|\\\\)/.test(raw)
  }
  return raw.startsWith('/')
}

/**
 * Resolve symlinks (including via existing ancestors when a leaf directory no
 * longer exists) and normalize path spellings into one canonical workspace key.
 * @param {unknown} raw
 * @param {Map<string, string>} [cache]
 * @returns {Promise<string>}
 */
export async function canonicalizeCwd(raw, cache) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  if (cache && cache.has(trimmed)) return cache.get(trimmed)

  let result = normalizeWorkspacePath(trimmed)
  if (isNativeAbsolutePath(trimmed)) {
    try {
      const resolved = await realpath(trimmed)
      result = normalizeWorkspacePath(resolved)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const tail = []
        let cur = trimmed
        while (true) {
          const parent = dirname(cur)
          if (parent === cur) break
          tail.push(basename(cur))
          cur = parent
          try {
            const resolvedAncestor = await realpath(cur)
            result = normalizeWorkspacePath(join(resolvedAncestor, ...tail.reverse()))
            break
          } catch (ancestorError) {
            if (ancestorError?.code !== 'ENOENT') break
          }
        }
      }
    }
  }

  if (cache) cache.set(trimmed, result)
  return result
}

/**
 * Synchronous counterpart to `canonicalizeCwd` for synchronous `list()` lookups
 * and disk-state parsing.
 * @param {unknown} raw
 * @param {Map<string, string>} [cache]
 * @returns {string}
 */
export function canonicalizeCwdSync(raw, cache) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  if (cache && cache.has(trimmed)) return cache.get(trimmed)

  let result = normalizeWorkspacePath(trimmed)
  if (isNativeAbsolutePath(trimmed)) {
    try {
      const resolved = realpathSync(trimmed)
      result = normalizeWorkspacePath(resolved)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const tail = []
        let cur = trimmed
        while (true) {
          const parent = dirname(cur)
          if (parent === cur) break
          tail.push(basename(cur))
          cur = parent
          try {
            const resolvedAncestor = realpathSync(cur)
            result = normalizeWorkspacePath(join(resolvedAncestor, ...tail.reverse()))
            break
          } catch (ancestorError) {
            if (ancestorError?.code !== 'ENOENT') break
          }
        }
      }
    }
  }

  if (cache) cache.set(trimmed, result)
  return result
}

/**
 * Extract the canonical millisecond timestamp from a DSH `SessionEvent`.
 * DSH session events store timestamps on `event.time`; fall back to
 * `event.timestamp` for compatibility, then the supplied fallback.
 * @param {any} event
 * @param {number} [fallback]
 * @returns {number}
 */
export function extractEventTime(event, fallback = Date.now()) {
  if (typeof event?.time === 'number' && Number.isFinite(event.time) && event.time >= 0) {
    return Math.trunc(event.time)
  }
  if (typeof event?.timestamp === 'number' && Number.isFinite(event.timestamp) && event.timestamp >= 0) {
    return Math.trunc(event.timestamp)
  }
  return typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 0
    ? Math.trunc(fallback)
    : Date.now()
}

/**
 * Extract plain human-authored prompt text from a DSH `UserMessage` payload.
 * Filters strictly by `role === 'user'` and `source.kind === 'user'` (DSH
 * injected reminders carry their own `source.kind` such as `runtime-context`,
 * `agent-instructions`, or `skill-catalog`), so user prompts legitimately
 * starting with `<system-reminder>` are preserved verbatim.
 * @param {any} message
 * @returns {string | null}
 */
export function extractPromptFromUserMessage(message) {
  if (!message || message.role !== 'user') return null
  if (message.source?.kind !== 'user') return null
  if (!Array.isArray(message.content)) return null

  const parts = []
  for (const block of message.content) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
    parts.push(block.text)
  }
  if (parts.length === 0) return null
  return normalizePrompt(parts.join('\n'))
}

/**
 * Extract plain human-authored prompt text from a DSH `user/message` session event.
 * Returns null for non-user events, injected reminders, or attachment-only messages.
 * @param {any} event
 * @returns {string | null}
 */
export function extractPromptFromSessionEvent(event) {
  if (!event || event.type !== 'user/message') return null
  return extractPromptFromUserMessage(event.data)
}

/**
 * Extract human-authored prompt items inserted into an agent inbox via DSH's
 * durable `agent/inbox/spliced` session event (fires immediately on send/queue
 * with the same `message.id` that later appears on `user/message`).
 * @param {any} event
 * @returns {Array<{ prompt: string, messageId: string }>}
 */
export function extractQueuedUserMessagesFromSessionEvent(event) {
  if (!event || event.type !== 'agent/inbox/spliced') return []
  const inserted = event.data?.inserted
  if (!Array.isArray(inserted) || inserted.length === 0) return []
  const out = []
  for (const message of inserted) {
    const prompt = extractPromptFromUserMessage(message)
    if (prompt === null) continue
    const messageId = typeof message.id === 'string' ? message.id.trim() : ''
    out.push({ prompt, messageId })
  }
  return out
}

/**
 * Compare two `[timestamp, seq]` recency tuples newest-first.
 * @param {[number, number]} a
 * @param {[number, number]} b
 * @returns {number}
 */
function compareRecency(a, b) {
  if (b[0] !== a[0]) return b[0] - a[0]
  return b[1] - a[1]
}

function cloneNullProtoRecord(raw) {
  const out = Object.create(null)
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      out[k] = v
    }
  }
  return out
}

/**
 * Insert or advance a `[timestamp, seq]` recency entry without evicting older
 * session/workspace attributions (a retained prompt remains discoverable in
 * every session and workspace where it was sent).
 * Uses a null-prototype object so arbitrary keys (including `__proto__`) are
 * stored as regular own data properties without mutating prototypes.
 * @param {Record<string, [number, number]> | undefined} map
 * @param {string} key
 * @param {number} ts
 * @param {number} seq
 * @returns {Record<string, [number, number]>}
 */
function upsertRecencyMap(map, key, ts, seq) {
  const out = cloneNullProtoRecord(map)
  if (key) {
    const prev = Object.hasOwn(out, key) ? out[key] : undefined
    if (!prev || ts > prev[0] || (ts === prev[0] && seq > prev[1])) {
      out[key] = [ts, seq]
    }
  }
  return out
}

/**
 * Merge two `[timestamp, seq]` recency maps, keeping the newest recency per key.
 */
function mergeRecencyMaps(left, right) {
  let out = upsertRecencyMap(left, '', 0, 0)
  for (const [key, rec] of Object.entries(right)) {
    out = upsertRecencyMap(out, key, rec[0], rec[1])
  }
  return out
}

function sanitizePositiveInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.trunc(value)
    : fallback
}

function sanitizeNonNegInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallback
}

function sanitizePendingBackfill(raw) {
  /** @type {Record<string, number>} */
  const out = Object.create(null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  let count = 0
  for (const [key, val] of Object.entries(raw)) {
    const sid = typeof key === 'string' ? key.trim() : ''
    if (!sid) continue
    const attempts = sanitizePositiveInt(val, 1)
    if (attempts >= MAX_BACKFILL_RETRIES) continue
    out[sid] = attempts
    count += 1
    if (count >= MAX_BACKFILL_SESSIONS) break
  }
  return out
}

/**
 * Sanitize a persisted recency map while transparently upgrading earlier
 * flat string arrays (`sessions` / `cwds`) when present on disk.
 * Optional `normalizeKey` canonicalizes keys (e.g. workspace paths) and merges
 * duplicate spellings under the newest recency tuple.
 */
function sanitizeRecencyMap(rawMap, fallbackList, primaryKey, primaryTs, primarySeq, fallbackTs, normalizeKey) {
  const norm = typeof normalizeKey === 'function' ? normalizeKey : (k => (typeof k === 'string' ? k.trim() : ''))
  let out = Object.create(null)
  if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
    for (const [rawKey, rawVal] of Object.entries(rawMap)) {
      const key = norm(rawKey)
      if (!key || !Array.isArray(rawVal) || rawVal.length < 2) continue
      const ts = sanitizeNonNegInt(rawVal[0], -1)
      if (ts < 0) continue
      const seq = sanitizeNonNegInt(rawVal[1], 0)
      out = upsertRecencyMap(out, key, ts, seq)
    }
  }
  if (Array.isArray(fallbackList)) {
    for (let idx = 0; idx < fallbackList.length; idx += 1) {
      const item = fallbackList[idx]
      if (typeof item !== 'string') continue
      const key = norm(item)
      if (!key || Object.hasOwn(out, key)) continue
      if (key === primaryKey) {
        out = upsertRecencyMap(out, key, primaryTs, primarySeq)
      } else {
        out = upsertRecencyMap(out, key, fallbackTs, idx)
      }
    }
  }
  if (primaryKey && !Object.hasOwn(out, primaryKey)) {
    out = upsertRecencyMap(out, primaryKey, primaryTs, primarySeq)
  }
  return out
}

/**
 * Normalize one persisted raw entry object; returns null if malformed.
 */
function sanitizeEntry(raw, fallbackSeq, cwdCache) {
  if (!raw || typeof raw !== 'object') return null
  const prompt = normalizePrompt(raw.prompt)
  if (prompt === null) return null
  const now = Date.now()
  const updatedAt = sanitizeNonNegInt(raw.updatedAt, now)
  const createdAt = Math.min(sanitizeNonNegInt(raw.createdAt, updatedAt), updatedAt)
  const seq = sanitizeNonNegInt(raw.seq, fallbackSeq)
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
  const normCwd = value => canonicalizeCwdSync(value, cwdCache)
  const cwd = normCwd(raw.cwd)
  const sessionRecency = sanitizeRecencyMap(
    raw.sessionRecency,
    raw.sessions,
    sessionId,
    updatedAt,
    seq,
    createdAt,
  )
  const cwdRecency = sanitizeRecencyMap(
    raw.cwdRecency,
    raw.cwds,
    cwd,
    updatedAt,
    seq,
    createdAt,
    normCwd,
  )
  return {
    prompt,
    createdAt,
    updatedAt,
    seq,
    sessionId,
    cwd,
    useCount: sanitizePositiveInt(raw.useCount, 1),
    sessionRecency,
    cwdRecency,
  }
}

/**
 * Merge two sanitized entries that share the same normalized prompt.
 */
function mergeEntries(existing, incoming) {
  const incomingIsNewer = incoming.updatedAt > existing.updatedAt
    || (incoming.updatedAt === existing.updatedAt && incoming.seq > existing.seq)
  return {
    prompt: existing.prompt,
    createdAt: Math.min(existing.createdAt, incoming.createdAt),
    updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
    seq: Math.max(existing.seq, incoming.seq),
    sessionId: incomingIsNewer ? (incoming.sessionId || existing.sessionId) : (existing.sessionId || incoming.sessionId),
    cwd: incomingIsNewer ? (incoming.cwd || existing.cwd) : (existing.cwd || incoming.cwd),
    useCount: existing.useCount + incoming.useCount,
    sessionRecency: mergeRecencyMaps(existing.sessionRecency, incoming.sessionRecency),
    cwdRecency: mergeRecencyMaps(existing.cwdRecency, incoming.cwdRecency),
  }
}

/**
 * Sort comparator: newest updatedAt first, then highest monotonic seq first.
 */
function compareNewestFirst(a, b) {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
  return b.seq - a.seq
}

function createEmptyState(overrides = {}) {
  return {
    seeded: Boolean(overrides.seeded),
    clearEpoch: sanitizeNonNegInt(overrides.clearEpoch, 0),
    nextSeq: sanitizePositiveInt(overrides.nextSeq, 1),
    pendingBackfillSessions: sanitizePendingBackfill(overrides.pendingBackfillSessions),
    seenMessageHashes: sanitizeHashSet(overrides.seenMessageHashes, MAX_SEEN_MESSAGE_HASHES),
    pendingQueuedHashes: sanitizeHashSet(overrides.pendingQueuedHashes, MAX_PENDING_QUEUED_HASHES),
    clearedMessageHashes: sanitizeHashSet(overrides.clearedMessageHashes, MAX_CLEARED_MESSAGE_HASHES),
    entries: new Map(),
  }
}

function cloneState(state) {
  return {
    seeded: state.seeded,
    clearEpoch: state.clearEpoch,
    nextSeq: state.nextSeq,
    pendingBackfillSessions: cloneNullProtoRecord(state.pendingBackfillSessions),
    seenMessageHashes: new Set(state.seenMessageHashes),
    pendingQueuedHashes: new Set(state.pendingQueuedHashes),
    clearedMessageHashes: new Set(state.clearedMessageHashes),
    entries: new Map(state.entries),
  }
}

function parsePersistedState(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) return null
  const state = createEmptyState({
    seeded: raw.seeded,
    clearEpoch: raw.clearEpoch,
    nextSeq: raw.nextSeq,
    pendingBackfillSessions: raw.pendingBackfillSessions,
    seenMessageHashes: raw.seenMessageHashes,
    pendingQueuedHashes: raw.pendingQueuedHashes,
    clearedMessageHashes: raw.clearedMessageHashes,
  })
  const cwdCache = new Map()
  let maxSeq = state.nextSeq - 1
  let idx = 1
  for (const item of raw.entries) {
    const entry = sanitizeEntry(item, idx++, cwdCache)
    if (!entry) continue
    if (entry.seq > maxSeq) maxSeq = entry.seq
    const existing = state.entries.get(entry.prompt)
    state.entries.set(entry.prompt, existing ? mergeEntries(existing, entry) : entry)
  }
  if (maxSeq + 1 > state.nextSeq) {
    state.nextSeq = maxSeq + 1
  }
  return state
}

function trimStateEntries(state, cap) {
  if (state.entries.size <= cap) return false
  const sorted = Array.from(state.entries.values()).sort(compareNewestFirst)
  state.entries.clear()
  for (const entry of sorted.slice(0, cap)) {
    state.entries.set(entry.prompt, entry)
  }
  return true
}

function serializeStatePayload(state) {
  const sortedEntries = Array.from(state.entries.values()).sort(compareNewestFirst)
  /** @type {Record<string, any>} */
  const payload = {
    schemaVersion: HISTORY_SCHEMA_VERSION,
    seeded: state.seeded,
    clearEpoch: state.clearEpoch,
    nextSeq: state.nextSeq,
    entries: sortedEntries,
  }
  if (Object.keys(state.pendingBackfillSessions).length > 0) {
    payload.pendingBackfillSessions = state.pendingBackfillSessions
  }
  if (state.seenMessageHashes && state.seenMessageHashes.size > 0) {
    payload.seenMessageHashes = Array.from(state.seenMessageHashes)
  }
  if (state.pendingQueuedHashes && state.pendingQueuedHashes.size > 0) {
    payload.pendingQueuedHashes = Array.from(state.pendingQueuedHashes)
  }
  if (state.clearedMessageHashes && state.clearedMessageHashes.size > 0) {
    payload.clearedMessageHashes = Array.from(state.clearedMessageHashes)
  }
  return `${JSON.stringify(payload)}\n`
}

function applyEntryUpsert(state, { prompt, sessionId, cwd, ts, isBackfill }) {
  const existing = state.entries.get(prompt)
  const seq = state.nextSeq++
  const nextEntry = existing === undefined
    ? {
        prompt,
        createdAt: ts,
        updatedAt: ts,
        seq,
        sessionId,
        cwd,
        useCount: 1,
        sessionRecency: upsertRecencyMap({}, sessionId, ts, seq),
        cwdRecency: upsertRecencyMap({}, cwd, ts, seq),
      }
    : {
        prompt,
        createdAt: Math.min(existing.createdAt, ts),
        updatedAt: Math.max(existing.updatedAt, ts),
        seq: isBackfill && existing.updatedAt > ts ? existing.seq : seq,
        sessionId: (!isBackfill || ts >= existing.updatedAt) && sessionId ? sessionId : existing.sessionId,
        cwd: (!isBackfill || ts >= existing.updatedAt) && cwd ? cwd : existing.cwd,
        useCount: existing.useCount + 1,
        sessionRecency: upsertRecencyMap(existing.sessionRecency, sessionId, ts, seq),
        cwdRecency: upsertRecencyMap(existing.cwdRecency, cwd, ts, seq),
      }
  state.entries.set(prompt, nextEntry)
  return { seq, entry: nextEntry }
}

/**
 * Compute the highest `updatedAt` timestamp currently present in `state.entries`.
 * Used to keep live submissions monotonically ordered even when the OS wall
 * clock steps backward (e.g. NTP adjustment or WSL clock rollback).
 */
function maxStateUpdatedAt(state) {
  let maxTs = 0
  for (const entry of state.entries.values()) {
    if (entry.updatedAt > maxTs) maxTs = entry.updatedAt
  }
  return maxTs
}

/**
 * Read lock metadata and inode/mtime from ONE open file descriptor (`fh`).
 */
async function readLockFile(lockPath) {
  let fh
  try {
    fh = await open(lockPath, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, ino: null, mtimeMs: 0, meta: null }
    throw error
  }
  let st = null
  let rawText = ''
  try {
    st = await fh.stat({ bigint: true })
    rawText = await fh.readFile('utf8')
  } finally {
    await fh.close().catch(() => {})
  }
  let meta = null
  try {
    const parsed = JSON.parse(rawText)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      meta = parsed
    }
  } catch {
    meta = null
  }
  return {
    exists: true,
    ino: st?.ino ?? null,
    mtimeMs: st ? Number(st.mtimeMs) : 0,
    meta,
  }
}

/**
 * Verify that `lockPath` still points to the exact lock inode and token we created.
 */
async function isLockOwnedBy(lockPath, token, expectedIno) {
  try {
    const info = await readLockFile(lockPath)
    if (!info.exists) return false
    if (expectedIno !== null && info.ino !== null && info.ino !== expectedIno) return false
    return info.meta?.token === token
  } catch {
    return false
  }
}

/**
 * Decide whether an existing lock file can be safely broken as stale/dead.
 *
 * CRITICAL: Never steal a lock proven to belong to a LIVE original writer on
 * the same host merely because `mtime` is older than `LOCK_STALE_MS` (e.g. a
 * paused writer that will later resume). Dead PIDs, rebooted `bootId`s, and
 * recycled PIDs whose Linux `/proc/<pid>/stat` start time mismatches the lock's
 * recorded `pidStartTime` are broken immediately; legacy/remote/corrupt locks
 * fall back to `LOCK_STALE_MS` (kept fresh by active heartbeats).
 */
function shouldStealLock(lockInfo) {
  if (!lockInfo || !lockInfo.exists) return false
  const ageMs = Date.now() - lockInfo.mtimeMs
  const meta = lockInfo.meta
  if (meta && typeof meta.pid === 'number' && Number.isInteger(meta.pid) && meta.pid > 0) {
    const sameHost = !meta.host || meta.host === PROCESS_HOSTNAME
    if (sameHost) {
      if (meta.pid === process.pid) {
        if (typeof meta.token === 'string' && activeLocalLockTokens.has(meta.token)) {
          return false
        }
        if (typeof meta.instanceId === 'string' && meta.instanceId !== PROCESS_INSTANCE_ID) {
          return true
        }
        return !meta.token && ageMs >= LOCK_STALE_MS
      }
      // 1. Dead PID -> break immediately.
      if (!isProcessAlive(meta.pid)) return true
      // 2. Host rebooted since lock was created -> PID cannot be original writer.
      if (typeof meta.bootId === 'string' && meta.bootId && PROCESS_BOOT_ID && meta.bootId !== PROCESS_BOOT_ID) {
        return true
      }
      // 3. Linux kernel starttime check distinguishes paused writer from recycled PID.
      if (typeof meta.pidStartTime === 'string' && meta.pidStartTime && PROCESS_PID_START_TIME) {
        const liveStartTime = readLinuxPidStartTimeSync(meta.pid)
        if (liveStartTime !== null && liveStartTime !== meta.pidStartTime) {
          return true
        }
        // Matching bootId + pidStartTime proves this is the exact live writer process -> NEVER steal.
        return false
      }
      // 4. On Linux where active writers always write `pidStartTime`, a stale lock
      //    missing `pidStartTime` cannot be a live writer from this store -> break once stale.
      if (PROCESS_PID_START_TIME) {
        return ageMs >= LOCK_STALE_MS
      }
      // Non-Linux fallback without kernel start-time inspection: stay conservative while alive.
      return false
    }
    // Remote host lock: cannot check PID locally; rely on heartbeat-refreshed mtime.
    return ageMs >= LOCK_STALE_MS
  }
  // Empty / truncated / corrupt lock (e.g. crash mid-lock-create): break once stale.
  return ageMs >= LOCK_STALE_MS
}

/**
 * Read a JSON file and its stat stamp from ONE open file descriptor (`fh`),
 * eliminating the TOCTOU race where a concurrent atomic `rename()` between
 * `readFile(path)` and `stat(path)` could pair stale body text with the newer
 * file's stat stamp.
 */
async function readDiskState(filePath) {
  let fh
  try {
    fh = await open(filePath, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, corrupt: false, state: null, stamp: null }
    }
    throw error
  }

  let st = null
  let rawText
  try {
    st = await fh.stat({ bigint: true })
    rawText = await fh.readFile('utf8')
  } finally {
    await fh.close().catch(() => {})
  }

  const stamp = formatStatStamp(st)

  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { exists: true, corrupt: true, state: null, stamp }
  }

  const state = parsePersistedState(parsed)
  if (!state) {
    return { exists: true, corrupt: true, state: null, stamp }
  }
  return { exists: true, corrupt: false, state, stamp }
}

async function readJsonFileBestEffort(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/**
 * Find all prior version `v<ver>/history.json` candidate files under
 * `packageDir`, ordered newest-`mtimeMs`-first so migration can cleanly fall
 * back to an earlier valid copy if the newest prior file is corrupt.
 */
async function findPriorVersionFiles(packageDir, currentVersionDirName) {
  if (!packageDir) return []
  let dirents
  try {
    dirents = await readdir(packageDir, { withFileTypes: true })
  } catch {
    return []
  }
  const candidates = []
  for (const entry of dirents) {
    if (!entry.isDirectory()) continue
    if (entry.name === currentVersionDirName) continue
    if (!VERSION_DIR_PATTERN.test(entry.name)) continue
    const candidatePath = join(packageDir, entry.name, 'history.json')
    try {
      const st = await stat(candidatePath)
      if (st.isFile()) {
        candidates.push({ path: candidatePath, mtimeMs: st.mtimeMs })
      }
    } catch {
      // Ignore version directories without a history.json file.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return candidates.map(c => c.path)
}

/**
 * Safely overwrite a regular file without ever following symlinks.
 * Rejects symlinks and non-regular files both via `lstat` and kernel `O_NOFOLLOW`.
 */
async function overwriteRegularFileNoFollow(targetPath, content) {
  const lst = await lstat(targetPath)
  if (!lst.isFile() || lst.isSymbolicLink()) {
    const err = new Error(`Refusing to overwrite non-regular file or symlink: ${targetPath}`)
    err.code = 'ELOOP'
    throw err
  }
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const flags = fsConstants.O_WRONLY | fsConstants.O_TRUNC | noFollow
  const fh = await open(targetPath, flags, 0o600)
  try {
    await fh.writeFile(content, 'utf8')
  } finally {
    await fh.close().catch(() => {})
  }
}

/**
 * Remove orphan `history.json.tmp.*` files in `dirPath`.
 * When `strict` is true (during `clearAll()`), attempts to scrub plaintext if
 * `unlink` fails (strictly without following symlinks) and returns all
 * non-ENOENT failures so callers never falsely report a clean wipe while
 * plaintext or undeletable temp files remain.
 * @returns {Promise<Error[]>}
 */
async function removeTempFilesInDir(dirPath, fileBaseName, options = {}) {
  const { onlyOlderThanMs = 0, strict = false } = options
  /** @type {Error[]} */
  const errors = []
  let dirents
  try {
    dirents = await readdir(dirPath, { withFileTypes: true })
  } catch (error) {
    if (strict && error?.code !== 'ENOENT') {
      errors.push(error instanceof Error ? error : new Error(String(error)))
    }
    return errors
  }
  const prefix = `${fileBaseName}.tmp.`
  const now = Date.now()
  for (const entry of dirents) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue
    const candidate = join(dirPath, entry.name)
    if (onlyOlderThanMs > 0) {
      try {
        const st = await stat(candidate)
        if (now - st.mtimeMs < onlyOlderThanMs) continue
      } catch {
        continue
      }
    }
    try {
      await unlink(candidate)
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      if (strict) {
        // Best-effort scrub plaintext on regular files ONLY (never follow symlinks).
        await overwriteRegularFileNoFollow(candidate, '').catch(() => {})
        errors.push(error instanceof Error ? error : new Error(String(error)))
      }
    }
  }
  return errors
}

export class HistoryStore {
  /** @type {string} */
  #filePath
  /** @type {string} */
  #packageDir = ''
  /** @type {number} */
  #lockTimeoutMs = LOCK_TIMEOUT_MS
  /** @type {Map<string, any>} */
  #entries = new Map()
  /**
   * Latest committed non-backfill capture per session, used strictly to pair
   * complementary `client` <-> `session-event` dual capture of a single
   * submission without suppressing fast re-submissions.
   * @type {Map<string, { prompt: string, source: string, ts: number, wallTs: number, seq: number, cwd: string, paired: boolean }>}
   */
  #lastCaptureBySession = new Map()
  /**
   * Opaque SHA-256 digests (`hashSeenMessage(sessionId, messageId, prompt)`)
   * for recently recorded durable DSH messages. Persisted with ZERO plaintext
   * for cross-restart & backfill dedupe.
   * @type {Set<string>}
   */
  #seenMessageHashes = new Set()
  /**
   * Opaque SHA-256 digests of queued messages (`agent/inbox/spliced` or
   * stage-unspecified records) not yet observed as delivered `user/message`.
   * Kept separate from `#seenMessageHashes` so completed messages do not evict
   * an in-flight queued message's dedupe guard.
   * @type {Set<string>}
   */
  #pendingQueuedHashes = new Set()
  /**
   * Dedicated persistent clear tombstones (opaque SHA-256 digests, zero plaintext)
   * populated ONLY on `clearAll()` and `staleAfterClear` drops. Post-clear live
   * traffic never inserts here, so pre-clear queued messages stay blocked even
   * after thousands of post-clear messages.
   * @type {Set<string>}
   */
  #clearedMessageHashes = new Set()
  /**
   * In-memory set of message digests already observed as delivered `user/message`
   * in this process; pruned from `pendingQueuedHashes` on the next write/clear
   * without incurring an extra disk write on every normal delivery.
   * @type {Set<string>}
   */
  #deliveredMessageHashes = new Set()
  /**
   * Bounded set of `${sessionId}\0${promptHash}\0${rawTs}` for live captures
   * committed in this process, preventing concurrent cold-start backfill from
   * double-counting an event that arrived live even when `message.id` is absent.
   * @type {Set<string>}
   */
  #liveEventKeys = new Set()
  /** @type {boolean} */
  #seeded = false
  /** @type {number} */
  #clearEpoch = 0
  /**
   * Monotonic counter incremented synchronously when `clearAll()` commits on
   * this `HistoryStore` instance. Every `record()` captures this counter
   * synchronously at enqueue time, ensuring events received while a clear is
   * waiting for the file lock are deterministically dropped after clear commits.
   * @type {number}
   */
  #clearCommitSeq = 0
  /** @type {number} */
  #nextSeq = 1
  /** @type {Record<string, number>} */
  #pendingBackfillSessions = Object.create(null)
  /** @type {string | null} Last observed on-disk `dev:ino:size:mtimeNs:ctimeNs` stamp */
  #diskStamp = null
  /** @type {number} */
  #version = 1
  /** @type {Promise<void>} */
  #writeChain = Promise.resolve()

  /**
   * @param {string} filePath Absolute path to `history.json`
   * @param {{ packageDir?: string, lockTimeoutMs?: number }} [options]
   */
  constructor(filePath, options = {}) {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      throw new Error('HistoryStore requires a non-empty filePath.')
    }
    this.#filePath = filePath
    if (typeof options.packageDir === 'string' && options.packageDir.trim().length > 0) {
      this.#packageDir = options.packageDir.trim()
    } else {
      const parentDir = dirname(filePath)
      if (VERSION_DIR_PATTERN.test(basename(parentDir))) {
        this.#packageDir = dirname(parentDir)
      }
    }
    if (typeof options.lockTimeoutMs === 'number' && Number.isFinite(options.lockTimeoutMs) && options.lockTimeoutMs > 0) {
      this.#lockTimeoutMs = Math.trunc(options.lockTimeoutMs)
    }
  }

  /**
   * Open and load a HistoryStore from disk, migrating automatically from a
   * previous version directory if needed.
   *
   * @param {{
   *   filePath: string,
   *   packageDir?: string,
   *   lockTimeoutMs?: number,
   *   maxEntries?: number,
   * }} options
   * @returns {Promise<HistoryStore>}
   */
  static async open(options) {
    const store = new HistoryStore(options.filePath, {
      packageDir: options.packageDir,
      lockTimeoutMs: options.lockTimeoutMs,
    })
    await store.load(options)
    return store
  }

  get filePath() {
    return this.#filePath
  }

  get version() {
    return this.#version
  }

  get size() {
    return this.#entries.size
  }

  get clearEpoch() {
    return this.#clearEpoch
  }

  get clearCommitSeq() {
    return this.#clearCommitSeq
  }

  isSeeded() {
    return this.#seeded
  }

  getPendingBackfillCount() {
    return Object.keys(this.#pendingBackfillSessions).length
  }

  /**
   * Wait for all previously enqueued mutating operations to finish committing.
   * @returns {Promise<void>}
   */
  flush() {
    return this.#writeChain
  }

  /**
   * Serialize mutating operations within this process.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  #enqueue(fn) {
    const next = this.#writeChain.then(fn, fn)
    this.#writeChain = next.then(() => {}, () => {})
    return next
  }

  #snapshotMemoryState() {
    return {
      seeded: this.#seeded,
      clearEpoch: this.#clearEpoch,
      nextSeq: this.#nextSeq,
      pendingBackfillSessions: cloneNullProtoRecord(this.#pendingBackfillSessions),
      seenMessageHashes: new Set(this.#seenMessageHashes),
      pendingQueuedHashes: new Set(this.#pendingQueuedHashes),
      clearedMessageHashes: new Set(this.#clearedMessageHashes),
      entries: new Map(this.#entries),
    }
  }

  #applyCommittedState(state, stamp) {
    const clearedExternally = state.clearEpoch > this.#clearEpoch
    this.#seeded = state.seeded
    this.#clearEpoch = state.clearEpoch
    this.#nextSeq = state.nextSeq
    this.#pendingBackfillSessions = cloneNullProtoRecord(state.pendingBackfillSessions)
    this.#seenMessageHashes = sanitizeHashSet(state.seenMessageHashes, MAX_SEEN_MESSAGE_HASHES)
    this.#pendingQueuedHashes = sanitizeHashSet(state.pendingQueuedHashes, MAX_PENDING_QUEUED_HASHES)
    this.#clearedMessageHashes = mergeHashSets(
      this.#clearedMessageHashes,
      state.clearedMessageHashes,
      MAX_CLEARED_MESSAGE_HASHES,
    )
    this.#entries = new Map(state.entries)
    if (stamp !== undefined) {
      this.#diskStamp = stamp
    }
    if (clearedExternally) {
      this.#lastCaptureBySession.clear()
      this.#deliveredMessageHashes.clear()
    }
  }

  /**
   * Acquire an advisory cross-process exclusive file lock (`${filePath}.lock`)
   * using atomic `O_CREAT | O_EXCL` (`wx`), with:
   * - Same-host live-PID protection (never breaks a lock held by a live paused
   *   process; breaks dead-PID locks immediately).
   * - Periodic mtime heartbeat while held for long/remote operations.
   * - Unbypassable deadline enforcement even when an expired lock cannot be
   *   unlinked (`EPERM`/`EACCES`/`EBUSY`).
   * - Ownership-verified fencing & unlock so a process never commits after
   *   losing its lock and never unlinks another owner's lock.
   */
  async #withFileLock(fn, signal) {
    if (signal?.aborted) {
      const err = new Error('History operation aborted.')
      err.name = 'AbortError'
      throw err
    }
    const dir = dirname(this.#filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const lockPath = `${this.#filePath}.lock`
    const deadline = Date.now() + this.#lockTimeoutMs
    const lockToken = `${process.pid}-${randomBytes(8).toString('hex')}`
    let acquired = false
    let lockIno = null
    let attempts = 0
    /** @type {any} */
    let lastLockError = null

    while (!acquired) {
      if (signal?.aborted) {
        const err = new Error('History operation aborted.')
        err.name = 'AbortError'
        throw err
      }
      if (attempts > 0 && Date.now() >= deadline) {
        const detail = lastLockError ? ` (${lastLockError.code || lastLockError.message})` : ''
        const err = new Error(`Timed out waiting for history lock: ${lockPath}${detail}`)
        if (lastLockError) err.cause = lastLockError
        throw err
      }
      attempts += 1

      try {
        const fh = await open(lockPath, 'wx', 0o600)
        try {
          const payload = JSON.stringify({
            pid: process.pid,
            host: PROCESS_HOSTNAME,
            ...(PROCESS_BOOT_ID ? { bootId: PROCESS_BOOT_ID } : {}),
            ...(PROCESS_PID_START_TIME ? { pidStartTime: PROCESS_PID_START_TIME } : {}),
            instanceId: PROCESS_INSTANCE_ID,
            token: lockToken,
            time: Date.now(),
          })
          await fh.writeFile(`${payload}\n`, 'utf8')
          const st = await fh.stat({ bigint: true })
          lockIno = st?.ino ?? null
        } catch (writeErr) {
          await fh.close().catch(() => {})
          await unlink(lockPath).catch(() => {})
          throw writeErr
        }
        await fh.close().catch(() => {})
        acquired = true
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          throw error
        }

        // Inspect the existing lock and break it ONLY if its owner is dead (same host)
        // or the lock is corrupt/remote-stale. Never bypass the timeout deadline.
        let unlinkedStale = false
        try {
          const info = await readLockFile(lockPath)
          if (!info.exists) {
            unlinkedStale = true
          } else if (shouldStealLock(info)) {
            try {
              await unlink(lockPath)
              unlinkedStale = true
            } catch (unlinkErr) {
              if (unlinkErr?.code === 'ENOENT') {
                unlinkedStale = true
              } else {
                lastLockError = unlinkErr
              }
            }
          }
        } catch (inspectErr) {
          if (inspectErr?.code === 'ENOENT') {
            unlinkedStale = true
          } else {
            lastLockError = inspectErr
          }
        }

        if (Date.now() >= deadline) {
          const detail = lastLockError ? ` (${lastLockError.code || lastLockError.message})` : ''
          const err = new Error(`Timed out waiting for history lock: ${lockPath}${detail}`)
          if (lastLockError) err.cause = lastLockError
          throw err
        }

        if (unlinkedStale) {
          continue
        }

        const remaining = deadline - Date.now()
        const delay = Math.min(
          Math.max(1, remaining),
          LOCK_RETRY_BASE_MS + Math.floor(Math.random() * LOCK_RETRY_JITTER_MS),
        )
        await sleep(delay)
      }
    }

    activeLocalLockTokens.add(lockToken)
    let heartbeatStopped = false
    const heartbeatTimer = setInterval(() => {
      if (heartbeatStopped) return
      void isLockOwnedBy(lockPath, lockToken, lockIno).then((owned) => {
        if (!owned || heartbeatStopped) return
        const now = new Date()
        return utimes(lockPath, now, now).catch(() => {})
      }).catch(() => {})
    }, LOCK_HEARTBEAT_MS)
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref()
    }

    const lockContext = { lockPath, token: lockToken, ino: lockIno }
    try {
      if (signal?.aborted) {
        const err = new Error('History operation aborted.')
        err.name = 'AbortError'
        throw err
      }
      return await fn(lockContext)
    } finally {
      heartbeatStopped = true
      clearInterval(heartbeatTimer)
      activeLocalLockTokens.delete(lockToken)
      if (await isLockOwnedBy(lockPath, lockToken, lockIno)) {
        await unlink(lockPath).catch(() => {})
      }
    }
  }

  /**
   * Atomically write `state` to `this.#filePath` via temp-file + rename and
   * return the new on-disk `dev:ino:size:mtimeNs:ctimeNs` stamp.
   *
   * Before `rename()`, verifies both that `lockContext` is still owned by this
   * call and (when `expectedBaseStamp !== undefined`) that `this.#filePath` has
   * not been replaced or removed since the authoritative baseline read.
   * Never mutates in-memory state.
   */
  async #writeStateAtomically(state, lockContext, expectedBaseStamp) {
    const dir = dirname(this.#filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.#filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    try {
      await writeFile(tmpPath, serializeStatePayload(state), { encoding: 'utf8', mode: 0o600 })

      if (lockContext) {
        const stillOwned = await isLockOwnedBy(lockContext.lockPath, lockContext.token, lockContext.ino)
        if (!stillOwned) {
          throw new Error('History lock ownership lost before commit.')
        }
      }

      if (expectedBaseStamp !== undefined) {
        let currentStamp = null
        try {
          const curStat = await stat(this.#filePath, { bigint: true })
          currentStamp = formatStatStamp(curStat)
        } catch (stErr) {
          if (stErr?.code !== 'ENOENT') throw stErr
          currentStamp = null
        }
        if (currentStamp !== expectedBaseStamp) {
          throw new Error('History file changed concurrently before commit.')
        }
      }

      await rename(tmpPath, this.#filePath)
    } catch (error) {
      await unlink(tmpPath).catch(() => {})
      throw error
    }
    try {
      const st = await stat(this.#filePath, { bigint: true })
      return formatStatStamp(st)
    } catch {
      return null
    }
  }

  /**
   * Read the authoritative baseline state from disk while holding the file lock.
   *
   * - If the file exists and is valid, returns disk state directly (picking up
   *   all commits and clears from sibling Host processes).
   * - If the file is absent (`ENOENT`) AFTER we previously observed it on disk
   *   (`this.#diskStamp !== null`), another process or version deleted it (e.g.
   *   cross-version `clearAll()`): start from a fresh empty state rather than
   *   resurrecting stale in-memory prompts.
   * - Otherwise (brand-new store before its first save), clones current memory.
   */
  async #readAuthoritativeBaseLocked() {
    const disk = await readDiskState(this.#filePath)
    if (disk.exists && !disk.corrupt && disk.state) {
      return {
        state: disk.state,
        stamp: disk.stamp,
        resetCaptures: disk.state.clearEpoch > this.#clearEpoch,
      }
    }
    if (!disk.exists && this.#diskStamp !== null) {
      const promotedCleared = mergeHashSets(
        this.#clearedMessageHashes,
        this.#pendingQueuedHashes,
        MAX_CLEARED_MESSAGE_HASHES,
      )
      return {
        state: createEmptyState({
          seeded: true,
          clearEpoch: this.#clearEpoch + 1,
          nextSeq: this.#nextSeq,
          clearedMessageHashes: promotedCleared,
        }),
        stamp: null,
        resetCaptures: true,
      }
    }
    return {
      state: this.#snapshotMemoryState(),
      stamp: disk.stamp,
      resetCaptures: false,
    }
  }

  /**
   * Wipe sibling version `history.json` files, direct `<packageDir>/history.json`,
   * and orphan `history.json.tmp.*` files across current and sibling version dirs.
   * Collects every non-ENOENT failure so `clearAll()` never reports success when
   * any residual temp or sibling file could not be safely removed or wiped.
   * @returns {Promise<Error[]>}
   */
  async #wipeResidualFilesLocked(emptyState) {
    /** @type {Error[]} */
    const errors = []
    const currentDir = dirname(this.#filePath)
    const fileName = basename(this.#filePath)
    errors.push(...await removeTempFilesInDir(currentDir, fileName, { onlyOlderThanMs: 0, strict: true }))

    if (!this.#packageDir) return errors

    // Clean any unversioned `<packageDir>/history.json` + temp files if present.
    const unversionedFile = join(this.#packageDir, fileName)
    if (unversionedFile !== this.#filePath) {
      try {
        await this.#unlinkOrBlankFile(unversionedFile, emptyState)
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)))
      }
    }
    errors.push(...await removeTempFilesInDir(this.#packageDir, fileName, { onlyOlderThanMs: 0, strict: true }))

    const currentVersionDir = basename(currentDir)
    let dirents
    try {
      dirents = await readdir(this.#packageDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        errors.push(error instanceof Error ? error : new Error(String(error)))
      }
      return errors
    }
    for (const entry of dirents) {
      if (!entry.isDirectory()) continue
      if (entry.name === currentVersionDir) continue
      if (!VERSION_DIR_PATTERN.test(entry.name)) continue
      const siblingDir = join(this.#packageDir, entry.name)
      errors.push(...await removeTempFilesInDir(siblingDir, fileName, { onlyOlderThanMs: 0, strict: true }))
      const siblingFile = join(siblingDir, fileName)
      try {
        await this.#unlinkOrBlankFile(siblingFile, emptyState)
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)))
      }
    }
    return errors
  }

  async #unlinkOrBlankFile(targetPath, emptyState) {
    try {
      await unlink(targetPath)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      // Never follow symlinks when falling back to overwrite plaintext: if
      // `targetPath` is a symlink (or any non-regular file), preserve the
      // original unlink failure without touching the link target.
      let lst
      try {
        lst = await lstat(targetPath)
      } catch (lstatError) {
        if (lstatError?.code === 'ENOENT') return
        throw error
      }
      if (!lst.isFile() || lst.isSymbolicLink()) {
        throw error
      }
      // Fallback for locked regular files on host FS: overwrite plaintext without following symlinks.
      await overwriteRegularFileNoFollow(targetPath, serializeStatePayload(emptyState))
    }
  }

  /**
   * Refresh in-memory state from disk if another Host process modified or
   * removed `history.json`. Uses a single bigint `stat()` check on the fast path,
   * and a single-FD `open + fh.stat + fh.readFile` on reload to avoid TOCTOU races.
   * @returns {Promise<boolean>} true if memory was updated from disk
   */
  async syncFromDiskIfChanged() {
    let st
    try {
      st = await stat(this.#filePath, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (this.#diskStamp === null) return false
        return this.#enqueue(async () => {
          const check = await readDiskState(this.#filePath)
          if (!check.exists && this.#diskStamp !== null) {
            const promotedWithSeen = mergeHashSets(
              this.#clearedMessageHashes,
              this.#seenMessageHashes,
              MAX_CLEARED_MESSAGE_HASHES,
            )
            const promotedCleared = mergeHashSets(
              promotedWithSeen,
              this.#pendingQueuedHashes,
              MAX_CLEARED_MESSAGE_HASHES,
            )
            this.#applyCommittedState(createEmptyState({
              seeded: true,
              clearEpoch: this.#clearEpoch + 1,
              nextSeq: this.#nextSeq,
              clearedMessageHashes: promotedCleared,
            }), null)
            this.#lastCaptureBySession.clear()
            this.#version += 1
            return true
          }
          return false
        })
      }
      return false
    }

    const stamp = formatStatStamp(st)
    if (stamp === this.#diskStamp) return false

    return this.#enqueue(async () => {
      const disk = await readDiskState(this.#filePath).catch(() => null)
      if (!disk) return false
      if (!disk.exists) {
        if (this.#diskStamp !== null) {
          const promotedWithSeen = mergeHashSets(
            this.#clearedMessageHashes,
            this.#seenMessageHashes,
            MAX_CLEARED_MESSAGE_HASHES,
          )
          const promotedCleared = mergeHashSets(
            promotedWithSeen,
            this.#pendingQueuedHashes,
            MAX_CLEARED_MESSAGE_HASHES,
          )
          this.#applyCommittedState(createEmptyState({
            seeded: true,
            clearEpoch: this.#clearEpoch + 1,
            nextSeq: this.#nextSeq,
            clearedMessageHashes: promotedCleared,
          }), null)
          this.#lastCaptureBySession.clear()
          this.#version += 1
          return true
        }
        return false
      }
      if (disk.corrupt || !disk.state) return false
      if (disk.stamp === this.#diskStamp) return false
      this.#applyCommittedState(disk.state, disk.stamp)
      this.#version += 1
      return true
    })
  }

  /**
   * Load existing `history.json` or carry forward from the newest valid prior
   * version directory under `packageDir` (skipping corrupt newer copies).
   * Respects `signal` so plugin teardown never trims or mutates disk after close.
   *
   * @param {{
   *   packageDir?: string,
   *   maxEntries?: number,
   *   getMaxEntries?: () => number,
   *   signal?: AbortSignal,
   * }} [options]
   */
  load(options = {}) {
    return this.#enqueue(async () => {
      const { signal } = options
      if (signal?.aborted) return { source: 'aborted', count: 0 }

      if (typeof options.packageDir === 'string' && options.packageDir.trim().length > 0) {
        this.#packageDir = options.packageDir.trim()
      }
      const resolveCap = () => normalizeMaxEntries(
        typeof options.getMaxEntries === 'function' ? options.getMaxEntries() : options.maxEntries,
        DEFAULT_MAX_ENTRIES,
      )

      // 1. Direct load of current version's history.json.
      const current = await readDiskState(this.#filePath).catch((error) => {
        if (error?.code === 'ENOENT') return { exists: false, corrupt: false, state: null, stamp: null }
        throw error
      })
      if (signal?.aborted) return { source: 'aborted', count: 0 }

      if (current.exists && !current.corrupt && current.state) {
        const nextState = cloneState(current.state)
        let stamp = current.stamp
        const capNow = resolveCap()
        if (trimStateEntries(nextState, capNow)) {
          try {
            stamp = await this.#withFileLock(async (lockContext) => {
              if (signal?.aborted) return null
              const fresh = await readDiskState(this.#filePath)
              if (signal?.aborted) return null
              const lockedState = (fresh.exists && !fresh.corrupt && fresh.state) ? fresh.state : nextState
              const lockedCap = resolveCap()
              if (trimStateEntries(lockedState, lockedCap)) {
                if (signal?.aborted) return null
                const nextStamp = await this.#writeStateAtomically(lockedState, lockContext, fresh.stamp)
                this.#applyCommittedState(lockedState, nextStamp)
                return nextStamp
              }
              this.#applyCommittedState(lockedState, fresh.stamp)
              return fresh.stamp
            }, signal)
          } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError') {
              return { source: 'aborted', count: 0 }
            }
            throw error
          }
          if (signal?.aborted) return { source: 'aborted', count: 0 }
        } else {
          this.#applyCommittedState(nextState, stamp)
        }
        this.#lastCaptureBySession.clear()
        if (!signal?.aborted) {
          await removeTempFilesInDir(dirname(this.#filePath), basename(this.#filePath), {
            onlyOlderThanMs: TMP_STALE_MS,
            strict: false,
          })
        }
        return { source: 'current', count: this.#entries.size }
      }

      // 2. Carry forward from the newest VALID prior version directory (`v<ver>/history.json`),
      //    falling back to earlier valid versions if the newest copy is corrupt.
      const currentVersionDir = basename(dirname(this.#filePath))
      const priorPaths = await findPriorVersionFiles(this.#packageDir, currentVersionDir)
      if (signal?.aborted) return { source: 'aborted', count: 0 }

      if (priorPaths.length > 0) {
        try {
          return await this.#withFileLock(async (lockContext) => {
            if (signal?.aborted) return { source: 'aborted', count: 0 }
            // Re-check whether a sibling Host created the current file while we waited.
            const recheck = await readDiskState(this.#filePath)
            if (signal?.aborted) return { source: 'aborted', count: 0 }
            if (recheck.exists && !recheck.corrupt && recheck.state) {
              this.#applyCommittedState(recheck.state, recheck.stamp)
              this.#lastCaptureBySession.clear()
              return { source: 'current', count: this.#entries.size }
            }
            let priorState = null
            for (const candidatePath of priorPaths) {
              if (signal?.aborted) return { source: 'aborted', count: 0 }
              const priorRaw = await readJsonFileBestEffort(candidatePath)
              const parsed = parsePersistedState(priorRaw)
              if (parsed) {
                priorState = parsed
                break
              }
            }
            if (signal?.aborted) return { source: 'aborted', count: 0 }
            if (!priorState) {
              this.#applyCommittedState(createEmptyState(), null)
              this.#lastCaptureBySession.clear()
              return { source: 'empty', count: 0 }
            }
            trimStateEntries(priorState, resolveCap())
            const stamp = await this.#writeStateAtomically(priorState, lockContext, recheck.stamp)
            this.#applyCommittedState(priorState, stamp)
            this.#lastCaptureBySession.clear()
            return { source: 'prior-version', count: this.#entries.size }
          }, signal)
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') {
            return { source: 'aborted', count: 0 }
          }
          throw error
        }
      }

      // 3. Fresh empty store (cold-start backfill will run next).
      this.#applyCommittedState(createEmptyState(), null)
      this.#lastCaptureBySession.clear()
      return { source: 'empty', count: 0 }
    })
  }

  /**
   * Synchronously observe the latest committed `clearEpoch` on disk at the
   * moment a `record()` call is enqueued.
   *
   * Fast path (no external writes since last sync): one `statSync` confirms
   * the disk stamp matches `#diskStamp` and returns `#clearEpoch` without
   * reading the file. If another Host already committed a newer file (e.g.
   * `clearAll()`), reads its `clearEpoch` so post-clear submissions observe
   * the new epoch and succeed while pre-clear / mid-clear submissions observe
   * the older epoch and are dropped once the concurrent clear commits.
   */
  #peekDiskClearEpochSync() {
    let st
    try {
      st = statSync(this.#filePath, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT' && this.#diskStamp !== null) {
        // File was already externally deleted (e.g. sibling-version clearAll)
        // BEFORE this record() arrived -> matches `#readAuthoritativeBaseLocked`'s
        // synthesized epoch bump so genuinely post-clear writes still succeed.
        return this.#clearEpoch + 1
      }
      return this.#clearEpoch
    }
    const stamp = formatStatStamp(st)
    if (stamp !== null && stamp === this.#diskStamp) {
      return this.#clearEpoch
    }
    try {
      const parsed = JSON.parse(readFileSync(this.#filePath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const diskEpoch = sanitizeNonNegInt(parsed.clearEpoch, 0)
        return Math.max(this.#clearEpoch, diskEpoch)
      }
    } catch {
      // Fall back cleanly on transient read/parse failures.
    }
    return this.#clearEpoch
  }

  /**
   * Record one submitted prompt transactionally and safely across Host instances.
   *
   * @param {{
   *   prompt: string,
   *   sessionId?: string,
   *   cwd?: string,
   *   timestamp?: number,
   *   maxEntries?: number,
   *   source?: 'client' | 'session-event' | 'unknown',
   *   messageId?: string,
   *   messageStage?: 'queued' | 'delivered' | 'unknown',
   *   expectedClearEpoch?: number,
   *   expectedLocalClearSeq?: number,
   * }} input
   * @returns {Promise<{ recorded: boolean, deduplicated?: boolean, staleAfterClear?: boolean, cwd?: string }>}
   */
  record(input) {
    const expectedLocalClearSeq =
      typeof input?.expectedLocalClearSeq === 'number' && Number.isFinite(input.expectedLocalClearSeq)
        ? Math.trunc(input.expectedLocalClearSeq)
        : this.#clearCommitSeq
    const expectedClearEpoch =
      typeof input?.expectedClearEpoch === 'number' && Number.isFinite(input.expectedClearEpoch)
        ? Math.trunc(input.expectedClearEpoch)
        : this.#peekDiskClearEpochSync()
    return this.#enqueue(() => this.#recordLocked({ ...input, expectedClearEpoch, expectedLocalClearSeq }))
  }

  async #recordLocked({
    prompt: rawPrompt,
    sessionId = '',
    cwd = '',
    timestamp,
    maxEntries = DEFAULT_MAX_ENTRIES,
    source = 'unknown',
    messageId = '',
    messageStage = 'unknown',
    expectedClearEpoch,
    expectedLocalClearSeq,
  }) {
    const prompt = normalizePrompt(rawPrompt)
    if (prompt === null) return { recorded: false }

    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
    const cleanMessageId = typeof messageId === 'string' ? messageId.trim() : ''
    const stage = messageStage === 'queued' || messageStage === 'delivered' ? messageStage : 'unknown'
    const cleanCwd = await canonicalizeCwd(cwd)
    const ts = typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp >= 0
      ? Math.trunc(timestamp)
      : Date.now()
    const cap = normalizeMaxEntries(maxEntries, DEFAULT_MAX_ENTRIES)
    const promptHash = hashPrompt(prompt)
    const msgDigest = cleanSessionId !== '' && cleanMessageId !== ''
      ? hashSeenMessage(cleanSessionId, cleanMessageId, prompt)
      : ''

    // Fast path: a clearAll() committed in this store AFTER this record was
    // enqueued (e.g. event arrived while clearAll() waited on the file lock).
    // If there is no messageId to guard against a later `user/message`, drop
    // immediately without taking the file lock.
    const staleLocalEarly = typeof expectedLocalClearSeq === 'number'
      && Number.isFinite(expectedLocalClearSeq)
      && this.#clearCommitSeq > expectedLocalClearSeq
    if (staleLocalEarly && msgDigest === '') {
      return { recorded: false, staleAfterClear: true, cwd: cleanCwd }
    }

    return this.#withFileLock(async (lockContext) => {
      const { state: baseState, stamp: baseStamp, resetCaptures } = await this.#readAuthoritativeBaseLocked()

      const staleByLocalClear = typeof expectedLocalClearSeq === 'number'
        && Number.isFinite(expectedLocalClearSeq)
        && this.#clearCommitSeq > expectedLocalClearSeq
      const staleByEpoch = typeof expectedClearEpoch === 'number'
        && Number.isFinite(expectedClearEpoch)
        && baseState.clearEpoch > expectedClearEpoch

      // Drop late submissions whose request/event arrived before a clear completed.
      if (staleByLocalClear || staleByEpoch) {
        if (msgDigest !== '') {
          // Persist the opaque SHA-256 digest in the dedicated clear-tombstone
          // set (zero plaintext, isolated from post-clear traffic) so a delayed
          // `user/message` never resurrects the cleared prompt even after 512+
          // subsequent post-clear messages or a plugin restart.
          rememberBoundedSet(this.#clearedMessageHashes, msgDigest, MAX_CLEARED_MESSAGE_HASHES)
          baseState.pendingQueuedHashes.delete(msgDigest)
          if (!baseState.clearedMessageHashes.has(msgDigest)) {
            rememberBoundedSet(baseState.clearedMessageHashes, msgDigest, MAX_CLEARED_MESSAGE_HASHES)
            try {
              const nextStamp = await this.#writeStateAtomically(baseState, lockContext, baseStamp)
              this.#applyCommittedState(baseState, nextStamp)
              return { recorded: false, staleAfterClear: true, cwd: cleanCwd }
            } catch {
              // Best-effort digest persistence; never resurrect cleared entries.
            }
          }
        }
        this.#applyCommittedState(baseState, baseStamp)
        return { recorded: false, staleAfterClear: true, cwd: cleanCwd }
      }

      // Reject delayed delivery of a message tombstoned by an earlier clear.
      // Because `clearedMessageHashes` is isolated from post-clear traffic,
      // arbitrary numbers of post-clear messages cannot evict this guard.
      if (msgDigest !== '' && (baseState.clearedMessageHashes.has(msgDigest) || this.#clearedMessageHashes.has(msgDigest))) {
        this.#applyCommittedState(baseState, baseStamp)
        return { recorded: false, deduplicated: true, staleAfterClear: true, cwd: cleanCwd }
      }

      // Suppress duplicate capture of the exact same durable DSH message ID
      // (e.g. recorded immediately on `agent/inbox/spliced` and later emitted
      // as `user/message` after sitting in the queue > 5s, across restarts, or
      // across sibling Host processes).
      if (
        msgDigest !== ''
        && (
          baseState.pendingQueuedHashes.has(msgDigest)
          || this.#pendingQueuedHashes.has(msgDigest)
          || baseState.seenMessageHashes.has(msgDigest)
          || this.#seenMessageHashes.has(msgDigest)
        )
      ) {
        if (stage === 'delivered') {
          rememberBoundedSet(this.#deliveredMessageHashes, msgDigest, MAX_PENDING_QUEUED_HASHES)
          baseState.pendingQueuedHashes.delete(msgDigest)
        }
        this.#applyCommittedState(baseState, baseStamp)
        return { recorded: false, deduplicated: true, cwd: cleanCwd }
      }

      const existing = baseState.entries.get(prompt)

      // Suppress rapid double-capture ONLY when the complementary live path
      // (`client` <-> `session-event`) reports the exact same message that is
      // still the latest committed capture for this session, has not yet been
      // paired, and occurred after any external clear.
      if (!resetCaptures && existing !== undefined && cleanSessionId !== '') {
        const lastCapture = this.#lastCaptureBySession.get(cleanSessionId)
        const complementarySource =
          (source === 'client' && lastCapture?.source === 'session-event')
          || (source === 'session-event' && lastCapture?.source === 'client')
        if (
          lastCapture !== undefined
          && !lastCapture.paired
          && complementarySource
          && lastCapture.prompt === prompt
          && Math.abs(ts - lastCapture.wallTs) <= RAPID_DEDUPE_WINDOW_MS
        ) {
          const needsCwdUpdate = !lastCapture.cwd && Boolean(cleanCwd)
          const needsDigestPersist = msgDigest !== '' && !baseState.seenMessageHashes.has(msgDigest)
          if (needsCwdUpdate) {
            baseState.entries.set(prompt, {
              ...existing,
              cwd: existing.cwd || cleanCwd,
              cwdRecency: upsertRecencyMap(
                existing.cwdRecency,
                cleanCwd,
                lastCapture.ts,
                lastCapture.seq,
              ),
            })
          }
          if (needsDigestPersist) {
            rememberBoundedSet(baseState.seenMessageHashes, msgDigest, MAX_SEEN_MESSAGE_HASHES)
            if (stage !== 'delivered') {
              rememberBoundedSet(baseState.pendingQueuedHashes, msgDigest, MAX_PENDING_QUEUED_HASHES)
            } else {
              baseState.pendingQueuedHashes.delete(msgDigest)
              rememberBoundedSet(this.#deliveredMessageHashes, msgDigest, MAX_PENDING_QUEUED_HASHES)
            }
          }
          if (needsCwdUpdate || needsDigestPersist) {
            const nextStamp = await this.#writeStateAtomically(baseState, lockContext, baseStamp)
            this.#applyCommittedState(baseState, nextStamp)
            lastCapture.paired = true
            if (needsCwdUpdate) {
              lastCapture.cwd = cleanCwd
              this.#version += 1
            }
          } else {
            this.#applyCommittedState(baseState, baseStamp)
            lastCapture.paired = true
          }
          return { recorded: false, deduplicated: true, cwd: cleanCwd }
        }
      }

      // Monotonic live ordering: even if the OS wall clock steps backward, a
      // newly submitted live prompt must stay at the top and never be silently
      // evicted by `trimStateEntries`.
      const orderTs = Math.max(ts, maxStateUpdatedAt(baseState))

      // Prune previously delivered queued hashes before persisting.
      for (const delivered of this.#deliveredMessageHashes) {
        baseState.pendingQueuedHashes.delete(delivered)
      }

      // Compute next state purely on `baseState`; memory is NOT touched until disk write succeeds.
      const { seq } = applyEntryUpsert(baseState, {
        prompt,
        sessionId: cleanSessionId,
        cwd: cleanCwd,
        ts: orderTs,
        isBackfill: false,
      })
      if (msgDigest !== '') {
        rememberBoundedSet(baseState.seenMessageHashes, msgDigest, MAX_SEEN_MESSAGE_HASHES)
        if (stage === 'delivered') {
          baseState.pendingQueuedHashes.delete(msgDigest)
          rememberBoundedSet(this.#deliveredMessageHashes, msgDigest, MAX_PENDING_QUEUED_HASHES)
        } else {
          rememberBoundedSet(baseState.pendingQueuedHashes, msgDigest, MAX_PENDING_QUEUED_HASHES)
          this.#deliveredMessageHashes.delete(msgDigest)
        }
      }
      trimStateEntries(baseState, cap)
      const kept = baseState.entries.has(prompt)

      const nextStamp = await this.#writeStateAtomically(baseState, lockContext, baseStamp)

      // Disk write succeeded: commit state and dedupe tracking into memory.
      this.#applyCommittedState(baseState, nextStamp)
      if (resetCaptures) {
        this.#lastCaptureBySession.clear()
      }
      if (cleanSessionId !== '') {
        rememberBoundedSet(this.#liveEventKeys, `${cleanSessionId}\0${promptHash}\0${ts}`, MAX_LIVE_EVENT_KEYS)
        this.#lastCaptureBySession.delete(cleanSessionId)
        this.#lastCaptureBySession.set(cleanSessionId, {
          prompt,
          source,
          ts: orderTs,
          wallTs: ts,
          seq,
          cwd: cleanCwd,
          paired: false,
        })
        if (this.#lastCaptureBySession.size > 256) {
          const oldestKey = this.#lastCaptureBySession.keys().next().value
          if (oldestKey !== undefined) this.#lastCaptureBySession.delete(oldestKey)
        }
      }
      this.#version += 1
      return { recorded: kept, cwd: cleanCwd }
    })
  }

  /**
   * Trim stored entries strictly to `maxEntries` and persist if anything changed.
   * @param {number} maxEntries
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ trimmed: number }>}
   */
  trim(maxEntries, signal) {
    return this.#enqueue(() => this.#withFileLock(async (lockContext) => {
      if (signal?.aborted) return { trimmed: 0 }
      const cap = normalizeMaxEntries(maxEntries, DEFAULT_MAX_ENTRIES)
      const { state: baseState, stamp: baseStamp } = await this.#readAuthoritativeBaseLocked()
      if (signal?.aborted) return { trimmed: 0 }
      const before = baseState.entries.size
      if (!trimStateEntries(baseState, cap)) {
        this.#applyCommittedState(baseState, baseStamp)
        return { trimmed: 0 }
      }
      const nextStamp = await this.#writeStateAtomically(baseState, lockContext, baseStamp)
      this.#applyCommittedState(baseState, nextStamp)
      this.#version += 1
      return { trimmed: before - this.#entries.size }
    }, signal)).catch((error) => {
      if (signal?.aborted || error?.name === 'AbortError') return { trimmed: 0 }
      throw error
    })
  }

  /**
   * Synchronously read filtered, newest-first prompts from authoritative memory,
   * ordered by recency within the requested scope so activity in another
   * workspace or session never perturbs local ordering.
   *
   * @param {{ scope?: string, sessionId?: string, cwd?: string, limit?: number }} [query]
   * @returns {{ prompts: string[], total: number, totalStored: number }}
   */
  list(query = {}) {
    const scope = normalizeScope(query.scope, DEFAULT_SCOPE)
    const sessionId = typeof query.sessionId === 'string' ? query.sessionId.trim() : ''
    const cwd = canonicalizeCwdSync(query.cwd)
    const limit = normalizeMaxEntries(query.limit, DEFAULT_MAX_ENTRIES)

    /** @type {Array<{ entry: any, rank: [number, number] }>} */
    const matched = []
    for (const entry of this.#entries.values()) {
      if (scope === 'global') {
        matched.push({ entry, rank: [entry.updatedAt, entry.seq] })
      } else if (scope === 'workspace') {
        if (cwd) {
          if (Object.hasOwn(entry.cwdRecency, cwd)) {
            matched.push({ entry, rank: entry.cwdRecency[cwd] })
          }
        } else if (sessionId && Object.hasOwn(entry.sessionRecency, sessionId)) {
          matched.push({ entry, rank: entry.sessionRecency[sessionId] })
        }
      } else if (scope === 'session') {
        if (sessionId && Object.hasOwn(entry.sessionRecency, sessionId)) {
          matched.push({ entry, rank: entry.sessionRecency[sessionId] })
        }
      }
    }

    matched.sort((a, b) => compareRecency(a.rank, b.rank))
    return {
      prompts: matched.slice(0, limit).map(item => item.entry.prompt),
      total: matched.length,
      totalStored: this.#entries.size,
    }
  }

  /**
   * Clear all stored history entries, advance `clearEpoch` so concurrent Host
   * instances and in-flight backfills never resurrect old prompts, clear any
   * pending backfill retries, and wipe sibling version files & orphan temps.
   * Rejects if any residual temp or sibling file could not be removed/wiped.
   * @returns {Promise<{ cleared: number }>}
   */
  clearAll() {
    return this.#enqueue(() => this.#withFileLock(async (lockContext) => {
      let diskCleared = 0
      let maxClearEpoch = this.#clearEpoch
      let maxNextSeq = this.#nextSeq
      /** @type {Set<string> | undefined} */
      let diskSeenHashes = undefined
      /** @type {Set<string> | undefined} */
      let diskPendingHashes = undefined
      /** @type {Set<string> | undefined} */
      let diskClearedHashes = undefined
      /** @type {string | null | undefined} */
      let expectedStamp = undefined
      try {
        const disk = await readDiskState(this.#filePath)
        expectedStamp = disk.stamp
        if (disk.exists && !disk.corrupt && disk.state) {
          diskCleared = disk.state.entries.size
          maxClearEpoch = Math.max(maxClearEpoch, disk.state.clearEpoch)
          maxNextSeq = Math.max(maxNextSeq, disk.state.nextSeq)
          diskSeenHashes = disk.state.seenMessageHashes
          diskPendingHashes = disk.state.pendingQueuedHashes
          diskClearedHashes = disk.state.clearedMessageHashes
        }
      } catch {
        // Proceed with local counters if existing file was unreadable.
      }

      const cleared = Math.max(this.#entries.size, diskCleared)
      // Promote pre-clear seen (delivered) digests AND undelivered queued digests
      // (with undelivered queued digests merged last for highest retention priority)
      // into the dedicated `clearedMessageHashes` set (opaque SHA-256, zero plaintext).
      // Because post-clear live traffic never writes into `clearedMessageHashes`,
      // neither delayed queued deliveries nor cross-instance duplicate delivered
      // events can resurrect cleared prompts.
      const seenBeforeClear = mergeHashSets(
        this.#seenMessageHashes,
        diskSeenHashes,
        MAX_SEEN_MESSAGE_HASHES,
      )
      const activePending = mergeHashSets(
        this.#pendingQueuedHashes,
        diskPendingHashes,
        MAX_PENDING_QUEUED_HASHES,
      )
      for (const delivered of this.#deliveredMessageHashes) {
        activePending.delete(delivered)
      }
      const existingTombstones = mergeHashSets(
        this.#clearedMessageHashes,
        diskClearedHashes,
        MAX_CLEARED_MESSAGE_HASHES,
      )
      const withSeenTombstones = mergeHashSets(
        existingTombstones,
        seenBeforeClear,
        MAX_CLEARED_MESSAGE_HASHES,
      )
      const retainedClearedHashes = mergeHashSets(
        withSeenTombstones,
        activePending,
        MAX_CLEARED_MESSAGE_HASHES,
      )
      const emptyState = createEmptyState({
        seeded: true,
        clearEpoch: maxClearEpoch + 1,
        nextSeq: maxNextSeq,
        pendingBackfillSessions: {},
        clearedMessageHashes: retainedClearedHashes,
      })
      const blankSiblingState = createEmptyState({
        seeded: true,
        clearEpoch: emptyState.clearEpoch,
        nextSeq: emptyState.nextSeq,
        pendingBackfillSessions: {},
      })

      const nextStamp = await this.#writeStateAtomically(emptyState, lockContext, expectedStamp)
      const cleanupErrors = await this.#wipeResidualFilesLocked(blankSiblingState)

      // Current file IS cleared on disk; commit memory and advance
      // `#clearCommitSeq` synchronously before `#writeChain` moves on so any
      // `record()` enqueued while `clearAll()` waited on the lock is dropped.
      this.#applyCommittedState(emptyState, nextStamp)
      this.#clearCommitSeq += 1
      this.#lastCaptureBySession.clear()
      this.#liveEventKeys.clear()
      this.#deliveredMessageHashes.clear()
      this.#version += 1

      if (cleanupErrors.length > 0) {
        const first = cleanupErrors[0]
        const err = new Error(`Failed to remove residual history file(s): ${first.message}`)
        err.cause = first
        throw err
      }

      return { cleared }
    }))
  }

  /**
   * Perform one-time cold-start backfill from recent non-subagent sessions, or
   * targeted retries for sessions that previously hit transient read errors.
   *
   * Session I/O runs outside the cross-process file lock so live prompt writes
   * from other Host processes are never stalled; merging and committing then
   * acquire the lock briefly, re-read the live `maxEntries` cap, and abort
   * cleanly if `clearAll()` occurred or the plugin was disposed in the meantime.
   *
   * @param {any} sessionPersistence
   * @param {{
   *   maxSessions?: number,
   *   signal?: AbortSignal,
   *   maxEntries?: number,
   *   getMaxEntries?: () => number,
   * }} [options]
   * @returns {Promise<{ imported: number, skipped: boolean, pendingRetries?: number }>}
   */
  async backfillFromSessions(sessionPersistence, options = {}) {
    await this.flush()
    await this.syncFromDiskIfChanged()

    const { maxSessions = MAX_BACKFILL_SESSIONS, signal } = options
    if (signal?.aborted) {
      return { imported: 0, skipped: true, pendingRetries: Object.keys(this.#pendingBackfillSessions).length }
    }

    const pendingKeys = Object.keys(this.#pendingBackfillSessions)
    const retryOnly = this.#seeded && pendingKeys.length > 0
    if (this.#seeded && !retryOnly) {
      return { imported: 0, skipped: true, pendingRetries: 0 }
    }

    const startClearEpoch = this.#clearEpoch
    const resolveCap = () => normalizeMaxEntries(
      typeof options.getMaxEntries === 'function' ? options.getMaxEntries() : options.maxEntries,
      DEFAULT_MAX_ENTRIES,
    )

    if (!sessionPersistence || typeof sessionPersistence.list !== 'function') {
      if (retryOnly) {
        return { imported: 0, skipped: true, pendingRetries: pendingKeys.length }
      }
      return this.#enqueue(() => this.#withFileLock(async (lockContext) => {
        if (signal?.aborted) {
          return { imported: 0, skipped: true, pendingRetries: pendingKeys.length }
        }
        const { state: baseState, stamp: baseStamp } = await this.#readAuthoritativeBaseLocked()
        if (baseState.clearEpoch > startClearEpoch || baseState.seeded) {
          this.#applyCommittedState(baseState, baseStamp)
          return { imported: 0, skipped: true, pendingRetries: Object.keys(baseState.pendingBackfillSessions).length }
        }
        baseState.seeded = true
        trimStateEntries(baseState, resolveCap())
        const nextStamp = await this.#writeStateAtomically(baseState, lockContext, baseStamp)
        this.#applyCommittedState(baseState, nextStamp)
        return { imported: 0, skipped: false, pendingRetries: 0 }
      }, signal)).catch((error) => {
        if (signal?.aborted || error?.name === 'AbortError') {
          return { imported: 0, skipped: true, pendingRetries: pendingKeys.length }
        }
        throw error
      })
    }

    let snapshots
    try {
      snapshots = await sessionPersistence.list({ signal })
    } catch {
      return { imported: 0, skipped: true, pendingRetries: pendingKeys.length }
    }

    if (signal?.aborted) {
      return { imported: 0, skipped: true, pendingRetries: pendingKeys.length }
    }

    const nonSubagent = (Array.isArray(snapshots) ? snapshots : [])
      .filter(snap => snap?.header?.id && snap.header.origin !== 'subagent')

    /** @type {Map<string, any>} */
    const snapshotById = new Map()
    for (const snap of nonSubagent) {
      snapshotById.set(snap.header.id, snap)
    }

    /** @type {Array<{ snap: any, activityTime: number }>} */
    let candidates = []
    /** @type {Set<string>} */
    const resolvedIds = new Set()

    if (retryOnly) {
      for (const sid of pendingKeys) {
        const snap = snapshotById.get(sid)
        if (!snap) {
          // Session was deleted or no longer exists; stop retrying it.
          resolvedIds.add(sid)
          continue
        }
        candidates.push({
          snap,
          activityTime: Number(snap.header?.updatedAt ?? snap.header?.createdAt ?? 0),
        })
      }
    } else {
      const ranked = await Promise.all(nonSubagent.map(async (snap) => {
        let activityTime = Number(snap.header?.updatedAt ?? snap.header?.createdAt ?? 0)
        const locPath = typeof snap.location?.path === 'string'
          ? snap.location.path
          : (typeof snap.location === 'string' ? snap.location : '')
        if (locPath) {
          try {
            const st = await stat(locPath)
            if (Number.isFinite(st.mtimeMs) && st.mtimeMs > activityTime) {
              activityTime = st.mtimeMs
            }
          } catch {
            // Fall back to header timestamp cleanly.
          }
        }
        return { snap, activityTime }
      }))

      if (signal?.aborted) {
        return { imported: 0, skipped: true, pendingRetries: pendingKeys.length }
      }

      candidates = ranked
        .sort((a, b) => b.activityTime - a.activityTime)
        .slice(0, maxSessions)
    }

    /** @type {Array<{ prompt: string, sessionId: string, cwd: string, timestamp: number, messageId: string, order: number }>} */
    const collected = []
    /** @type {Map<string, number>} Latest timestamp per unique prompt seen during scan */
    const latestByPrompt = new Map()
    /** @type {Map<string, string>} Per-scan canonical workspace path cache */
    const cwdCache = new Map()
    /** @type {Set<string>} */
    const failedIds = new Set()
    let order = 0

    for (let i = 0; i < candidates.length; i += 1) {
      if (signal?.aborted) break
      const { snap } = candidates[i]
      const sid = snap.header.id
      let currentCwd = await canonicalizeCwd(snap.header?.cwd ?? '', cwdCache)
      let handle = null
      try {
        handle = await sessionPersistence.open(sid, 'read', { signal })
        const result = await handle.read(undefined, undefined, { signal })
        const events = Array.isArray(result?.events) ? result.events : []
        const fallbackTs = Number(snap.header?.createdAt ?? Date.now())

        // Respect fork lineage: events copied from a fork parent (prefix before
        // `handle.inheritedEventCount` or `{ type: 'session/end-seed', data: { inherited: true } }`)
        // still advance `currentCwd` via `working-directory/change`, but their
        // `user/message` prompts belong to the parent session, NOT this branch.
        const inheritedCount = typeof handle.inheritedEventCount === 'number'
          && Number.isFinite(handle.inheritedEventCount)
          && handle.inheritedEventCount > 0
          ? Math.trunc(handle.inheritedEventCount)
          : 0
        let endSeedIndex = -1
        for (let idx = 0; idx < events.length; idx += 1) {
          const ev = events[idx]
          if (ev?.type === 'session/end-seed' && ev?.data?.inherited === true) {
            endSeedIndex = idx
          }
        }

        for (let idx = 0; idx < events.length; idx += 1) {
          const event = events[idx]
          // Follow DSH's `working-directory/change` events across the entire log
          // (including inherited prefix) so child prompts receive the exact cwd.
          if (
            event?.type === 'working-directory/change'
            && typeof event?.data?.cwd === 'string'
            && event.data.cwd.trim()
          ) {
            currentCwd = await canonicalizeCwd(event.data.cwd, cwdCache)
            continue
          }
          const isInherited = idx <= endSeedIndex
            || (inheritedCount > 0 && (typeof event?.seq === 'number' ? event.seq < inheritedCount : idx < inheritedCount))
          if (isInherited) continue

          const prompt = extractPromptFromSessionEvent(event)
          if (prompt === null) continue
          const ts = extractEventTime(event, fallbackTs)
          const messageId = typeof event?.data?.id === 'string' ? event.data.id.trim() : ''
          collected.push({ prompt, sessionId: sid, cwd: currentCwd, timestamp: ts, messageId, order: order++ })
          const prevTs = latestByPrompt.get(prompt)
          if (prevTs === undefined || ts > prevTs) {
            latestByPrompt.set(prompt, ts)
          }
        }
        resolvedIds.add(sid)
      } catch (error) {
        if (signal?.aborted) break
        if (error?.code === 'ENOENT') {
          resolvedIds.add(sid)
        } else {
          // Remember transiently unreadable sessions so they can be retried next startup.
          failedIds.add(sid)
        }
      } finally {
        if (handle) {
          try {
            await handle.close()
          } catch {
            // Ignore close errors during best-effort backfill.
          }
        }
      }

      // Fast-path early exit on initial full scan: once we have `cap` unique
      // prompts whose cap-th newest timestamp strictly beats every remaining
      // session's file mtime (+skew), no remaining session can enter the global
      // top `cap`. Re-read `resolveCap()` live so a lowered limit applies immediately.
      if (!retryOnly) {
        const liveCap = resolveCap()
        const nextCandidate = candidates[i + 1]
        if (nextCandidate && latestByPrompt.size >= liveCap) {
          const timestamps = Array.from(latestByPrompt.values()).sort((a, b) => b - a)
          const cutoff = timestamps[liveCap - 1]
          if (cutoff >= nextCandidate.activityTime + EARLY_EXIT_SKEW_MS) {
            break
          }
        }
      }
    }

    if (signal?.aborted) {
      return { imported: 0, skipped: true, pendingRetries: pendingKeys.length }
    }

    // Replay oldest -> newest so final recency order matches actual chronology.
    collected.sort((a, b) => (a.timestamp !== b.timestamp ? a.timestamp - b.timestamp : a.order - b.order))

    return this.#enqueue(() => this.#withFileLock(async (lockContext) => {
      if (signal?.aborted) {
        return { imported: 0, skipped: true, pendingRetries: pendingKeys.length }
      }
      const { state: baseState, stamp: baseStamp } = await this.#readAuthoritativeBaseLocked()

      // If clearAll() ran concurrently while backfill was scanning, never resurrect old sessions.
      if (baseState.clearEpoch > startClearEpoch) {
        this.#applyCommittedState(baseState, baseStamp)
        return { imported: 0, skipped: true, pendingRetries: 0 }
      }

      // If another Host already finished full backfill with no pending retries, adopt its state.
      if (!retryOnly && baseState.seeded && Object.keys(baseState.pendingBackfillSessions).length === 0) {
        this.#applyCommittedState(baseState, baseStamp)
        return { imported: 0, skipped: true, pendingRetries: 0 }
      }

      // Snapshot entries already present BEFORE this backfill pass so events
      // captured live concurrently while backfill was reading sessions are NOT
      // double-counted (checking persisted/in-memory messageId digest, live
      // event key, or exact session timestamp).
      const preBackfillEntries = new Map(baseState.entries)

      let imported = 0
      for (const item of collected) {
        const pHash = hashPrompt(item.prompt)
        const msgDigest = item.sessionId && item.messageId
          ? hashSeenMessage(item.sessionId, item.messageId, item.prompt)
          : ''
        if (
          msgDigest !== ''
          && (
            baseState.clearedMessageHashes.has(msgDigest)
            || this.#clearedMessageHashes.has(msgDigest)
            || baseState.pendingQueuedHashes.has(msgDigest)
            || this.#pendingQueuedHashes.has(msgDigest)
            || baseState.seenMessageHashes.has(msgDigest)
            || this.#seenMessageHashes.has(msgDigest)
          )
        ) {
          continue
        }
        if (item.sessionId && this.#liveEventKeys.has(`${item.sessionId}\0${pHash}\0${item.timestamp}`)) {
          continue
        }
        const preExisting = preBackfillEntries.get(item.prompt)
        if (
          preExisting !== undefined
          && item.sessionId
          && Object.hasOwn(preExisting.sessionRecency, item.sessionId)
          && preExisting.sessionRecency[item.sessionId][0] === item.timestamp
        ) {
          continue
        }

        applyEntryUpsert(baseState, {
          prompt: item.prompt,
          sessionId: item.sessionId,
          cwd: item.cwd,
          ts: item.timestamp,
          isBackfill: true,
        })
        imported += 1
        if (msgDigest !== '') {
          rememberBoundedSet(baseState.seenMessageHashes, msgDigest, MAX_SEEN_MESSAGE_HASHES)
        }
      }

      const nextPending = cloneNullProtoRecord(baseState.pendingBackfillSessions)
      for (const sid of resolvedIds) {
        delete nextPending[sid]
      }
      for (const sid of failedIds) {
        const attempts = sanitizeNonNegInt(nextPending[sid], 0) + 1
        if (attempts < MAX_BACKFILL_RETRIES) {
          nextPending[sid] = attempts
        } else {
          delete nextPending[sid]
        }
      }
      baseState.pendingBackfillSessions = sanitizePendingBackfill(nextPending)
      baseState.seeded = true
      trimStateEntries(baseState, resolveCap())

      const nextStamp = await this.#writeStateAtomically(baseState, lockContext, baseStamp)
      this.#applyCommittedState(baseState, nextStamp)
      if (imported > 0) this.#version += 1
      return {
        imported,
        skipped: false,
        pendingRetries: Object.keys(baseState.pendingBackfillSessions).length,
      }
    }, signal)).catch((error) => {
      if (signal?.aborted || error?.name === 'AbortError') {
        return { imported: 0, skipped: true, pendingRetries: pendingKeys.length }
      }
      throw error
    })
  }
}
