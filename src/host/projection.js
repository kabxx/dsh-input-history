/**
 * Pure Host-only DSH Session Projection for per-session input history.
 *
 * Folds only the owning session's `user/message` and `agent/inbox/spliced`
 * events into:
 * - `entries`: delivered `user/message` prompts only (max `MAX_ENTRIES`, newest-first)
 * - `pending`: live un-canceled inbox slots (`next-turn` / `next-step`), merged
 *   with `entries` by `readHistoryEntries(state)` so queued prompts are immediately
 *   recallable while active, yet disappear cleanly (leaving zero plaintext in
 *   the checkpoint and never leaking into forked child sessions) when canceled
 * - `claimed` / `lastCanceled`: opaque SHA-256 digests (`{ id, hash, order }`,
 *   zero plaintext) so `updateQueue('steer')` and loop-claim delivery preserve
 *   original submission order without duplicate promotion
 *
 * Intentionally omits `wire` so DSH's Host-wide control stream never broadcasts
 * unopened active sessions' prompt histories; the Host read endpoint serves
 * `readHistoryEntries(state)` on demand for the single opened session.
 */

import { createHash } from 'node:crypto'
import {
  MAX_ENTRIES,
  MAX_PROMPT_LENGTH,
  PROJECTION_KEY,
  PROJECTION_STATE_VERSION,
  normalizePrompt,
} from '../shared/constants.js'

const MAX_MESSAGE_ID_LENGTH = 256
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const EMPTY_HISTORY_VERSION = createHash('sha256')
  .update('v1:1:0:|nt:|ns:', 'utf8')
  .digest('hex')

/**
 * @typedef {{ prompt: string, order: number }} HistoryEntry
 * @typedef {{ id: string, prompt: string | null, hash: string | null, order: number }} PendingSlot
 * @typedef {{ id: string, hash: string, order: number }} ClaimedDigest
 * @typedef {{
 *   entries: readonly HistoryEntry[],
 *   pending: {
 *     readonly 'next-turn': readonly PendingSlot[],
 *     readonly 'next-step': readonly PendingSlot[],
 *   },
 *   claimed: readonly ClaimedDigest[],
 *   lastCanceled: ClaimedDigest | null,
 *   nextOrder: number,
 * }} InputHistoryProjectionState
 */

const EMPTY_PENDING = Object.freeze({
  'next-turn': Object.freeze([]),
  'next-step': Object.freeze([]),
})

const EMPTY_CLAIMED = Object.freeze([])

/** @type {InputHistoryProjectionState} */
const EMPTY_STATE = Object.freeze({
  entries: Object.freeze([]),
  pending: EMPTY_PENDING,
  claimed: EMPTY_CLAIMED,
  lastCanceled: null,
  nextOrder: 1,
})

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Compute an opaque SHA-256 hex digest for a normalized prompt string so
 * `claimed` and `lastCanceled` never store prompt plaintext outside `entries`/`pending`.
 *
 * @param {string} prompt
 * @returns {string}
 */
export function hashPromptText(prompt) {
  return createHash('sha256').update(prompt, 'utf8').digest('hex')
}

/**
 * Extract normalized user prompt text from a DSH `user/message` or inbox
 * `UserMessage` content block array.
 * Only relies on `source.kind === 'user'` (checked by caller) — never filters
 * user-typed text by prefix, and preserves Markdown hard line breaks.
 *
 * Fast-path DoS bound uses `MAX_PROMPT_LENGTH * 2`: replacing `\r\n` with `\n`
 * can at most halve a trimmed string's length, so any block sum exceeding
 * `MAX_PROMPT_LENGTH * 2` is mathematically guaranteed to exceed
 * `MAX_PROMPT_LENGTH` after normalization, while valid CRLF strings that
 * normalize to `<= MAX_PROMPT_LENGTH` are never prematurely rejected.
 *
 * @param {unknown} content
 * @returns {string | null}
 */
export function extractUserTextFromContent(content) {
  if (!Array.isArray(content) || content.length === 0) return null
  const fastBound = MAX_PROMPT_LENGTH * 2
  const parts = []
  let approxContentLen = 0
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const trimmedLen = block.text.trim().length
    if (trimmedLen > fastBound) return null
    approxContentLen += trimmedLen
    if (approxContentLen > fastBound) return null
    parts.push(block.text)
  }
  if (parts.length === 0) return null
  return normalizePrompt(parts.join('\n'))
}

/**
 * Insert or update `{ prompt, order }` in a strictly-descending, deduplicated
 * `entries` array capped at `maxEntries`. Preserves higher `order` when `prompt`
 * is already present (e.g. out-of-order delivery of an older queued duplicate).
 *
 * @param {readonly HistoryEntry[]} entries
 * @param {string} prompt
 * @param {number} order
 * @param {number} [maxEntries]
 * @returns {readonly HistoryEntry[]}
 */
function upsertHistoryEntry(entries, prompt, order, maxEntries = MAX_ENTRIES) {
  let effectiveOrder = order
  let existingIdx = -1
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i].prompt === prompt) {
      existingIdx = i
      if (entries[i].order > effectiveOrder) {
        effectiveOrder = entries[i].order
      }
      break
    }
  }
  if (existingIdx >= 0 && entries[existingIdx].order === effectiveOrder) {
    return entries
  }
  if (
    existingIdx < 0
    && entries.length >= maxEntries
    && effectiveOrder <= entries[entries.length - 1].order
  ) {
    return entries
  }

  const filtered = existingIdx >= 0
    ? [...entries.slice(0, existingIdx), ...entries.slice(existingIdx + 1)]
    : entries

  let insertAt = filtered.length
  for (let i = 0; i < filtered.length; i += 1) {
    if (effectiveOrder > filtered[i].order) {
      insertAt = i
      break
    }
  }

  const next = [
    ...filtered.slice(0, insertAt),
    Object.freeze({ prompt, order: effectiveOrder }),
    ...filtered.slice(insertAt),
  ]
  if (next.length > maxEntries) {
    next.length = maxEntries
  }
  return Object.freeze(next)
}

/**
 * Merge delivered `entries` with currently-live `pending` inbox slots into the
 * newest-first, deduplicated, bounded read view returned to the client.
 *
 * Fast-path returns `state.entries` directly (zero allocations) when no pending
 * inbox user prompts exist.
 *
 * @param {InputHistoryProjectionState | null | undefined} state
 * @param {number} [maxEntries]
 * @returns {readonly HistoryEntry[]}
 */
export function readHistoryEntries(state, maxEntries = MAX_ENTRIES) {
  if (!state || typeof state !== 'object') return []
  const delivered = Array.isArray(state.entries) ? state.entries : []
  const nextTurn = Array.isArray(state.pending?.['next-turn']) ? state.pending['next-turn'] : []
  const nextStep = Array.isArray(state.pending?.['next-step']) ? state.pending['next-step'] : []

  let hasPendingPrompts = false
  for (const slot of nextTurn) {
    if (slot && typeof slot.prompt === 'string' && slot.order > 0) {
      hasPendingPrompts = true
      break
    }
  }
  if (!hasPendingPrompts) {
    for (const slot of nextStep) {
      if (slot && typeof slot.prompt === 'string' && slot.order > 0) {
        hasPendingPrompts = true
        break
      }
    }
  }
  if (!hasPendingPrompts) return delivered

  const combined = []
  for (const item of delivered) {
    combined.push({ prompt: item.prompt, order: item.order })
  }
  for (const slot of nextTurn) {
    if (slot && typeof slot.prompt === 'string' && slot.order > 0) {
      combined.push({ prompt: slot.prompt, order: slot.order })
    }
  }
  for (const slot of nextStep) {
    if (slot && typeof slot.prompt === 'string' && slot.order > 0) {
      combined.push({ prompt: slot.prompt, order: slot.order })
    }
  }

  combined.sort((a, b) => b.order - a.order)
  const seen = new Set()
  const out = []
  for (const item of combined) {
    if (seen.has(item.prompt)) continue
    seen.add(item.prompt)
    out.push({ prompt: item.prompt, order: item.order })
    if (out.length >= maxEntries) break
  }
  return out
}

/**
 * Compute a fixed-length (64-char SHA-256 hex) deterministic version token for
 * `readHistoryEntries(state)` so the Host read endpoint can return
 * `{ unchanged: true, version }` without re-sending up to 100 full prompt
 * strings when nothing in input history changed, regardless of pending queue size.
 *
 * @param {InputHistoryProjectionState | null | undefined} state
 * @returns {string}
 */
export function computeHistoryVersion(state) {
  if (!state || typeof state !== 'object') return EMPTY_HISTORY_VERSION
  const entries = Array.isArray(state.entries) ? state.entries : []
  const nextTurn = Array.isArray(state.pending?.['next-turn']) ? state.pending['next-turn'] : []
  const nextStep = Array.isArray(state.pending?.['next-step']) ? state.pending['next-step'] : []
  const nextOrder = Number.isSafeInteger(state.nextOrder) ? state.nextOrder : 1
  const hash = createHash('sha256')
  hash.update(`v1:${nextOrder}:${entries.length}:`, 'utf8')
  for (const item of entries) {
    if (item && Number.isSafeInteger(item.order)) {
      hash.update(`${item.order},`, 'utf8')
    }
  }
  hash.update('|nt:', 'utf8')
  for (const slot of nextTurn) {
    if (slot && typeof slot.prompt === 'string' && slot.order > 0) {
      hash.update(`${slot.order}:${slot.hash || ''},`, 'utf8')
    }
  }
  hash.update('|ns:', 'utf8')
  for (const slot of nextStep) {
    if (slot && typeof slot.prompt === 'string' && slot.order > 0) {
      hash.update(`${slot.order}:${slot.hash || ''},`, 'utf8')
    }
  }
  return hash.digest('hex')
}

function readMessageId(message) {
  if (!message || typeof message !== 'object') return ''
  const id = message.id
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_MESSAGE_ID_LENGTH) return ''
  return id
}

function upsertClaimedDigest(claimed, digest) {
  const next = claimed.filter(item => item.id !== digest.id)
  next.push(Object.freeze({ id: digest.id, hash: digest.hash, order: digest.order }))
  // Keep transient claimed digests 1:1 with the in-flight batch (no head
  // truncation) so even a >512 batch claim preserves the earliest item's
  // original order; every digest is deleted as its `user/message` arrives.
  return Object.freeze(next)
}

function removeClaimedId(claimed, msgId) {
  const idx = claimed.findIndex(item => item.id === msgId)
  if (idx < 0) return { nextClaimed: claimed, matched: null }
  const matched = claimed[idx]
  const next = [...claimed.slice(0, idx), ...claimed.slice(idx + 1)]
  return {
    nextClaimed: next.length === 0 ? EMPTY_CLAIMED : Object.freeze(next),
    matched,
  }
}

function removePendingById(pending, msgId) {
  for (const target of /** @type {const} */ (['next-turn', 'next-step'])) {
    const list = pending[target]
    const idx = list.findIndex(slot => slot.id === msgId)
    if (idx >= 0) {
      const matched = list[idx]
      const nextList = Object.freeze([...list.slice(0, idx), ...list.slice(idx + 1)])
      const nextPending = Object.freeze({
        ...pending,
        [target]: nextList,
      })
      return { nextPending, matched }
    }
  }
  return { nextPending: pending, matched: null }
}

function splicePendingSlots(list, start, removedCount, insertedSlots) {
  const hasValidRange = Number.isSafeInteger(start)
    && start >= 0
    && start <= list.length
    && start + removedCount <= list.length
  let removedSlots = []
  let next
  if (hasValidRange) {
    removedSlots = removedCount > 0 ? list.slice(start, start + removedCount) : []
    next = [
      ...list.slice(0, start),
      ...insertedSlots,
      ...list.slice(start + removedCount),
    ]
  } else if (insertedSlots.length > 0) {
    next = [...list, ...insertedSlots]
  } else {
    return { nextList: list, removedSlots: [] }
  }
  // Mirror DSH's own `inbox` projection 1:1 without head truncation so
  // positional `data.start` indices remain exact even above 512 pending items;
  // every slot disappears as soon as it is delivered or canceled.
  return { nextList: Object.freeze(next), removedSlots }
}

function hasOrderCollision(entries, pending, order, excludePrompt = null) {
  for (const item of entries) {
    if (item.order === order && item.prompt !== excludePrompt) return true
  }
  for (const target of /** @type {const} */ (['next-turn', 'next-step'])) {
    for (const slot of pending[target]) {
      if (slot.order === order) return true
    }
  }
  return false
}

/**
 * Validate a bounded, deduplicated, strictly-descending array of `{ prompt, order }`.
 *
 * @param {unknown} value
 * @returns {HistoryEntry[]}
 */
function parseEntriesArray(value) {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) {
    throw new Error('inputHistory entries must be an array within MAX_ENTRIES')
  }
  const seenPrompts = new Set()
  const out = []
  let prevOrder = Infinity
  for (const item of value) {
    if (!isPlainObject(item)) {
      throw new Error('inputHistory entry must be a plain object')
    }
    const keys = Object.keys(item)
    if (keys.length !== 2 || !Object.hasOwn(item, 'prompt') || !Object.hasOwn(item, 'order')) {
      throw new Error('inputHistory entry must contain exact keys prompt and order')
    }
    if (typeof item.prompt !== 'string') {
      throw new Error('inputHistory entry prompt must be a string')
    }
    const normalized = normalizePrompt(item.prompt)
    if (normalized === null || normalized !== item.prompt) {
      throw new Error('inputHistory entry prompt must be a normalized non-empty string')
    }
    if (!Number.isSafeInteger(item.order) || item.order < 1) {
      throw new Error('inputHistory entry order must be a positive safe integer')
    }
    if (item.order >= prevOrder) {
      throw new Error('inputHistory entries must be ordered strictly descending by order')
    }
    if (seenPrompts.has(item.prompt)) {
      throw new Error('inputHistory entry prompts must be unique')
    }
    seenPrompts.add(item.prompt)
    prevOrder = item.order
    out.push({ prompt: item.prompt, order: item.order })
  }
  return out
}

function parseClaimedDigest(item, label) {
  if (!isPlainObject(item)) {
    throw new Error(`${label} must be a plain object`)
  }
  const keys = Object.keys(item)
  if (
    keys.length !== 3
    || !Object.hasOwn(item, 'id')
    || !Object.hasOwn(item, 'hash')
    || !Object.hasOwn(item, 'order')
  ) {
    throw new Error(`${label} must contain exact keys id, hash, and order`)
  }
  if (typeof item.id !== 'string' || item.id.length === 0 || item.id.length > MAX_MESSAGE_ID_LENGTH) {
    throw new Error(`${label} id must be a bounded non-empty string`)
  }
  if (typeof item.hash !== 'string' || !SHA256_HEX_RE.test(item.hash)) {
    throw new Error(`${label} hash must be a 64-character lowercase SHA-256 hex digest`)
  }
  if (!Number.isSafeInteger(item.order) || item.order < 1) {
    throw new Error(`${label} order must be a positive safe integer`)
  }
  return { id: item.id, hash: item.hash, order: item.order }
}

function parseClaimedArray(value) {
  if (!Array.isArray(value)) {
    throw new Error('inputHistory claimed must be an array')
  }
  const seenIds = new Set()
  const out = []
  for (const item of value) {
    const parsed = parseClaimedDigest(item, 'inputHistory claimed item')
    if (seenIds.has(parsed.id)) {
      throw new Error('inputHistory claimed ids must be unique')
    }
    seenIds.add(parsed.id)
    out.push(parsed)
  }
  return out
}

function parsePendingSlot(item, label) {
  if (!isPlainObject(item)) {
    throw new Error(`${label} must be a plain object`)
  }
  const keys = Object.keys(item)
  if (
    keys.length !== 4
    || !Object.hasOwn(item, 'id')
    || !Object.hasOwn(item, 'prompt')
    || !Object.hasOwn(item, 'hash')
    || !Object.hasOwn(item, 'order')
  ) {
    throw new Error(`${label} must contain exact keys id, prompt, hash, and order`)
  }
  if (typeof item.id !== 'string' || item.id.length > MAX_MESSAGE_ID_LENGTH) {
    throw new Error(`${label} id must be a bounded string`)
  }
  if (item.prompt === null) {
    if (item.hash !== null || item.order !== 0) {
      throw new Error(`${label} placeholder slot must have hash=null and order=0`)
    }
    return { id: item.id, prompt: null, hash: null, order: 0 }
  }
  if (typeof item.prompt !== 'string') {
    throw new Error(`${label} prompt must be a string or null`)
  }
  const normalized = normalizePrompt(item.prompt)
  if (normalized === null || normalized !== item.prompt) {
    throw new Error(`${label} prompt must be a normalized non-empty string`)
  }
  if (typeof item.hash !== 'string' || !SHA256_HEX_RE.test(item.hash)) {
    throw new Error(`${label} hash must be a 64-character lowercase SHA-256 hex digest`)
  }
  if (item.hash !== hashPromptText(item.prompt)) {
    throw new Error(`${label} hash must match prompt digest`)
  }
  if (!Number.isSafeInteger(item.order) || item.order < 1) {
    throw new Error(`${label} order must be a positive safe integer`)
  }
  return { id: item.id, prompt: item.prompt, hash: item.hash, order: item.order }
}

function parsePendingSlotList(value, label) {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`)
  }
  const out = []
  for (const item of value) {
    out.push(parsePendingSlot(item, label))
  }
  return out
}

function parsePending(value) {
  if (!isPlainObject(value)) {
    throw new Error('inputHistory pending must be a plain object')
  }
  const keys = Object.keys(value)
  if (keys.length !== 2 || !Object.hasOwn(value, 'next-turn') || !Object.hasOwn(value, 'next-step')) {
    throw new Error('inputHistory pending must contain exact keys next-turn and next-step')
  }
  return {
    'next-turn': parsePendingSlotList(value['next-turn'], 'inputHistory pending.next-turn'),
    'next-step': parsePendingSlotList(value['next-step'], 'inputHistory pending.next-step'),
  }
}

/** Strict runtime validator for persisted projection checkpoints. */
export const inputHistoryStateSchema = {
  parse(value) {
    if (!isPlainObject(value)) {
      throw new Error('inputHistory state must be a plain object')
    }
    const keys = Object.keys(value)
    if (
      keys.length !== 5
      || !Object.hasOwn(value, 'entries')
      || !Object.hasOwn(value, 'pending')
      || !Object.hasOwn(value, 'claimed')
      || !Object.hasOwn(value, 'lastCanceled')
      || !Object.hasOwn(value, 'nextOrder')
    ) {
      throw new Error('inputHistory state must contain exact keys entries, pending, claimed, lastCanceled, and nextOrder')
    }
    const entries = parseEntriesArray(value.entries)
    const pending = parsePending(value.pending)
    const claimed = parseClaimedArray(value.claimed)
    const lastCanceled = value.lastCanceled === null
      ? null
      : parseClaimedDigest(value.lastCanceled, 'inputHistory lastCanceled')
    if (!Number.isSafeInteger(value.nextOrder) || value.nextOrder < 1) {
      throw new Error('inputHistory nextOrder must be a positive safe integer')
    }
    const usedOrders = new Set()
    for (const item of entries) {
      if (item.order >= value.nextOrder) {
        throw new Error('inputHistory nextOrder must exceed every entry order')
      }
      usedOrders.add(item.order)
    }
    for (const target of /** @type {const} */ (['next-turn', 'next-step'])) {
      for (const slot of pending[target]) {
        if (slot.order === 0) continue
        if (slot.order >= value.nextOrder) {
          throw new Error('inputHistory nextOrder must exceed every pending order')
        }
        if (usedOrders.has(slot.order)) {
          throw new Error('inputHistory positive orders must be unique across entries and pending')
        }
        usedOrders.add(slot.order)
      }
    }
    for (const item of claimed) {
      if (item.order >= value.nextOrder) {
        throw new Error('inputHistory nextOrder must exceed every claimed order')
      }
    }
    if (lastCanceled !== null && lastCanceled.order >= value.nextOrder) {
      throw new Error('inputHistory nextOrder must exceed lastCanceled order')
    }
    return { entries, pending, claimed, lastCanceled, nextOrder: value.nextOrder }
  },
}

/** Strict runtime validator for on-demand read payloads. */
export const inputHistoryViewSchema = {
  parse(value) {
    return parseEntriesArray(value)
  },
}

/**
 * Host-only projection unit registered on `ctx.sessionProjections`.
 * Intentionally omits `wire` so DSH's Host-wide control stream never pushes
 * unopened active sessions' prompt histories to clients.
 */
export const inputHistoryProjectionDefinition = {
  key: PROJECTION_KEY,
  stateVersion: PROJECTION_STATE_VERSION,
  stateSchema: inputHistoryStateSchema,
  init: () => EMPTY_STATE,
  apply(state, event) {
    if (!event || typeof event !== 'object') return state

    if (event.type === 'session/end-seed' && event.data?.inherited === true) {
      if (state.lastCanceled === null && state.claimed.length === 0) {
        return state
      }
      return {
        entries: state.entries,
        pending: state.pending,
        claimed: EMPTY_CLAIMED,
        lastCanceled: null,
        nextOrder: state.nextOrder,
      }
    }

    if (event.type === 'agent/inbox/spliced') {
      const data = event.data
      if (!data || typeof data !== 'object') {
        if (state.lastCanceled === null) return state
        return { ...state, lastCanceled: null }
      }

      const target = data.target === 'next-turn' || data.target === 'next-step'
        ? data.target
        : null
      const inserted = Array.isArray(data.inserted) ? data.inserted : []
      const removedCountRaw = data.removedCount ?? 0
      const removedCount = Number.isSafeInteger(removedCountRaw) && removedCountRaw > 0
        ? removedCountRaw
        : 0
      const isCanceled = data.outcome === 'canceled'

      if (target === null || (inserted.length === 0 && removedCount === 0)) {
        if (state.lastCanceled === null) return state
        return { ...state, lastCanceled: null }
      }

      // Pure deletion (no inserted messages): either user cancellation / first
      // half of `steer`, or agent-loop claim prior to `user/message` delivery.
      if (inserted.length === 0) {
        const { nextList, removedSlots } = splicePendingSlots(
          state.pending[target],
          data.start,
          removedCount,
          [],
        )
        const nextPending = nextList === state.pending[target]
          ? state.pending
          : Object.freeze({ ...state.pending, [target]: nextList })

        if (isCanceled) {
          let nextLastCanceled = null
          if (removedSlots.length === 1) {
            const only = removedSlots[0]
            if (only.id.length > 0 && only.hash !== null && only.order > 0) {
              nextLastCanceled = Object.freeze({
                id: only.id,
                hash: only.hash,
                order: only.order,
              })
            }
          }
          if (nextPending === state.pending && nextLastCanceled === state.lastCanceled) {
            return state
          }
          return {
            entries: state.entries,
            pending: nextPending,
            claimed: state.claimed,
            lastCanceled: nextLastCanceled,
            nextOrder: state.nextOrder,
          }
        }

        // Agent-loop claim: promote confirmed sent prompts into `entries`
        // immediately at their original submission `order` so pressing Stop
        // during async `preStep` never loses confirmed user input and cross-tab
        // polls for steering messages never hit an empty gap, while keeping
        // opaque SHA-256 digests in `claimed` so the upcoming `user/message`
        // stays idempotent without re-promoting.
        let nextEntries = state.entries
        let nextClaimed = state.claimed
        for (const slot of removedSlots) {
          if (slot.hash !== null && slot.order > 0) {
            if (typeof slot.prompt === 'string') {
              nextEntries = upsertHistoryEntry(nextEntries, slot.prompt, slot.order, MAX_ENTRIES)
            }
            if (slot.id.length > 0) {
              nextClaimed = upsertClaimedDigest(nextClaimed, slot)
            }
          }
        }
        if (
          nextEntries === state.entries
          && nextPending === state.pending
          && nextClaimed === state.claimed
          && state.lastCanceled === null
        ) {
          return state
        }
        return {
          entries: nextEntries,
          pending: nextPending,
          claimed: nextClaimed,
          lastCanceled: null,
          nextOrder: state.nextOrder,
        }
      }

      // Insertion or replacement (`enqueue`, `steer`, `edit`).
      const currentTargetList = state.pending[target]
      const hasValidRange = Number.isSafeInteger(data.start)
        && data.start >= 0
        && data.start <= currentTargetList.length
        && data.start + removedCount <= currentTargetList.length
      const previewRemoved = hasValidRange && removedCount > 0
        ? currentTargetList.slice(data.start, data.start + removedCount)
        : []

      let nextClaimed = state.claimed
      let nextLastCanceled = state.lastCanceled
      let nextOrder = state.nextOrder
      const insertedSlots = []

      for (const message of inserted) {
        const msgId = readMessageId(message)
        if (!message || typeof message !== 'object' || message.source?.kind !== 'user') {
          insertedSlots.push(Object.freeze({ id: msgId, prompt: null, hash: null, order: 0 }))
          continue
        }
        const prompt = extractUserTextFromContent(message.content)
        if (prompt === null) {
          insertedSlots.push(Object.freeze({ id: msgId, prompt: null, hash: null, order: 0 }))
          continue
        }

        const hash = hashPromptText(prompt)
        let order = 0

        if (msgId && nextLastCanceled !== null && nextLastCanceled.id === msgId) {
          if (nextLastCanceled.hash === hash) {
            order = nextLastCanceled.order
          }
          nextLastCanceled = null
        }

        if (order === 0 && msgId) {
          const sameRemoved = previewRemoved.find(
            slot => slot.id === msgId && slot.hash === hash && slot.order > 0,
          )
          if (sameRemoved) {
            order = sameRemoved.order
          }
        }

        if (order === 0 && msgId) {
          const { nextClaimed: prunedClaimed, matched } = removeClaimedId(nextClaimed, msgId)
          if (matched) {
            nextClaimed = prunedClaimed
            if (matched.hash === hash) {
              order = matched.order
            }
          }
        }

        if (order === 0) {
          order = nextOrder
          nextOrder += 1
        }

        insertedSlots.push(Object.freeze({ id: msgId, prompt, hash, order }))
      }

      const { nextList } = splicePendingSlots(
        currentTargetList,
        data.start,
        removedCount,
        insertedSlots,
      )
      const nextPending = Object.freeze({
        ...state.pending,
        [target]: nextList,
      })

      return {
        entries: state.entries,
        pending: nextPending,
        claimed: nextClaimed,
        lastCanceled: null,
        nextOrder,
      }
    }

    if (event.type === 'user/message') {
      const data = event.data
      if (!data || typeof data !== 'object' || data.source?.kind !== 'user') {
        if (state.lastCanceled === null) return state
        return { ...state, lastCanceled: null }
      }

      const msgId = readMessageId(data)
      const prompt = extractUserTextFromContent(data.content)
      let nextClaimed = state.claimed
      let nextPending = state.pending
      let matched = null

      if (msgId) {
        const fromClaimed = removeClaimedId(nextClaimed, msgId)
        if (fromClaimed.matched) {
          nextClaimed = fromClaimed.nextClaimed
          matched = fromClaimed.matched
        } else {
          const fromPending = removePendingById(nextPending, msgId)
          if (fromPending.matched) {
            nextPending = fromPending.nextPending
            matched = fromPending.matched
          }
        }
      }

      if (prompt === null) {
        if (
          nextClaimed === state.claimed
          && nextPending === state.pending
          && state.lastCanceled === null
        ) {
          return state
        }
        return {
          entries: state.entries,
          pending: nextPending,
          claimed: nextClaimed,
          lastCanceled: null,
          nextOrder: state.nextOrder,
        }
      }

      const promptHash = hashPromptText(prompt)
      let nextOrder = state.nextOrder
      let order = 0
      if (
        matched !== null
        && matched.hash === promptHash
        && matched.order > 0
        && !hasOrderCollision(state.entries, nextPending, matched.order, prompt)
      ) {
        order = matched.order
      } else {
        order = nextOrder
        nextOrder += 1
      }

      const nextEntries = upsertHistoryEntry(state.entries, prompt, order, MAX_ENTRIES)
      if (
        nextEntries === state.entries
        && nextPending === state.pending
        && nextClaimed === state.claimed
        && state.lastCanceled === null
        && nextOrder === state.nextOrder
      ) {
        return state
      }
      return {
        entries: nextEntries,
        pending: nextPending,
        claimed: nextClaimed,
        lastCanceled: null,
        nextOrder,
      }
    }

    // Any other event (e.g. `turn/end`, `assistant/message`) clears the single-step
    // `lastCanceled` steer carrier so canceled message digests never linger.
    if (state.lastCanceled !== null) {
      return {
        entries: state.entries,
        pending: state.pending,
        claimed: state.claimed,
        lastCanceled: null,
        nextOrder: state.nextOrder,
      }
    }

    return state
  },
}
