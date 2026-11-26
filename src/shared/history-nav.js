/**
 * Pure input history navigation state machine.
 *
 * Navigation semantics:
 * - History list is newest-first (index 0 = most recent prompt).
 * - Entering history (index === -1) on ArrowUp triggers only when the composer
 *   is empty (and has no structured claim/chip content).
 * - While browsing (index >= 0):
 *   - ArrowUp on the first visual line moves to older entries (index + 1);
 *     on a multi-line entry when not on the first line, it yields to normal
 *     cursor movement.
 *   - ArrowDown on the last visual line moves to newer entries (index - 1), or
 *     exits browsing and restores the saved draft when leaving index 0.
 *   - On ArrowUp into a multi-line entry, caret lands at the start so repeated
 *     ArrowUp presses step smoothly through entries; on single-line entries or
 *     any ArrowDown, caret lands at the end.
 * - Any manual edit (text diverging from the active history entry, or a chip /
 *   command claim / submission phase change) exits browsing mode immediately.
 */

import { normalizePrompt } from './constants.js'

/**
 * Insert or move a prompt to the front of a newest-first history list
 * (global deduplication by normalized prompt text).
 * Rejects blank or over-length prompts identically to Host `normalizePrompt`.
 *
 * @param {readonly string[]} list
 * @param {string} rawPrompt
 * @param {number} maxEntries
 * @returns {string[]}
 */
export function prependHistoryPrompt(list, rawPrompt, maxEntries = 100) {
  const trimmed = normalizePrompt(rawPrompt)
  if (trimmed === null) return Array.isArray(list) ? [...list] : []
  const next = [trimmed]
  const limit = Math.max(1, maxEntries)
  if (Array.isArray(list)) {
    for (const item of list) {
      if (item !== trimmed) {
        next.push(item)
        if (next.length >= limit) break
      }
    }
  }
  return next
}

/**
 * Create a mutable, self-contained history navigation controller for one composer.
 * @param {readonly string[]} [initialHistory]
 */
export function createHistoryNav(initialHistory = []) {
  /** @type {string[]} */
  let history = Array.isArray(initialHistory) ? [...initialHistory] : []
  /**
   * `-1` when not browsing; `0..history.length-1` when pointing at a live entry;
   * `history.length` (with `evictedPrompt !== null`) when a background update
   * pushed the currently viewed oldest entry past `maxEntries` so ArrowDown
   * can still walk smoothly back through the list to the saved draft.
   * @type {number}
   */
  let index = -1
  /** @type {string | null} Retained text of a currently viewed entry evicted by background updates */
  let evictedPrompt = null
  /** @type {string} Draft saved before entering history mode */
  let savedDraft = ''
  /** @type {string | null} Text written programmatically by our latest step */
  let pendingProgrammaticText = null

  function currentActivePrompt() {
    if (index < 0) return null
    if (evictedPrompt !== null) return evictedPrompt
    return history[index] ?? null
  }

  /**
   * Return a shallow copy of the current backing prompt list.
   * @returns {string[]}
   */
  function getHistory() {
    return [...history]
  }

  /**
   * Snapshot for UI indicators and tests.
   */
  function getState() {
    const active = currentActivePrompt()
    return {
      browsing: index >= 0,
      index,
      total: history.length,
      current: index >= 0 ? Math.min(index + 1, history.length + (evictedPrompt !== null ? 1 : 0)) : 0,
      activePrompt: active,
      savedDraft,
    }
  }

  /**
   * Exit browsing mode without modifying the composer text.
   */
  function reset() {
    const wasBrowsing = index >= 0
    index = -1
    evictedPrompt = null
    savedDraft = ''
    pendingProgrammaticText = null
    return wasBrowsing
  }

  /**
   * Replace the backing history list (e.g. after a Host refresh or background update).
   * If currently browsing:
   * - When the active prompt is still present, pin `index` to its new slot.
   * - When the active prompt was evicted off the tail of a non-empty list, keep
   *   browsing at the virtual tail slot (`index = history.length`) so ArrowDown
   *   still steps seamlessly back through newer entries to the saved draft.
   * - When the list becomes empty (e.g. history cleared), exit browsing cleanly.
   *
   * @param {readonly string[]} nextHistory
   */
  function setHistory(nextHistory) {
    const normalized = Array.isArray(nextHistory)
      ? nextHistory.filter(item => typeof item === 'string' && item.length > 0)
      : []
    if (index >= 0) {
      const currentPrompt = currentActivePrompt()
      history = normalized
      const relocated = currentPrompt !== null ? history.indexOf(currentPrompt) : -1
      if (relocated >= 0) {
        index = relocated
        evictedPrompt = null
      } else if (currentPrompt !== null && history.length > 0) {
        index = history.length
        evictedPrompt = currentPrompt
      } else {
        index = -1
        evictedPrompt = null
        savedDraft = ''
        pendingProgrammaticText = null
      }
    } else {
      history = normalized
    }
    return getState()
  }

  /**
   * Prepend a freshly submitted prompt and reset browsing state.
   * @param {string} rawPrompt
   * @param {number} [maxEntries]
   */
  function recordLocal(rawPrompt, maxEntries = 100) {
    history = prependHistoryPrompt(history, rawPrompt, maxEntries)
    reset()
    return getState()
  }

  /**
   * Prepend a prompt received in the background (e.g. from another browser tab)
   * without disturbing the active composer text or browsing position.
   * If currently browsing, relocates `index` (or parks at the virtual tail slot
   * if the viewed oldest entry was pushed past `maxEntries`); once the user
   * returns to an empty draft and presses ArrowUp, the new prompt is at index 0.
   *
   * @param {string} rawPrompt
   * @param {number} [maxEntries]
   */
  function insertBackground(rawPrompt, maxEntries = 100) {
    const nextHistory = prependHistoryPrompt(history, rawPrompt, maxEntries)
    return setHistory(nextHistory)
  }

  /**
   * Observe live composer state changes so manual typing, pasting, command
   * claiming, or submission exits browsing mode immediately.
   *
   * @param {{ draft: string, phase?: string, hasStructuredContent?: boolean }} snapshot
   * @returns {boolean} true if browsing state changed
   */
  function observeComposer({ draft, phase = 'plain', hasStructuredContent = false }) {
    if (index < 0) {
      pendingProgrammaticText = null
      return false
    }
    if (phase !== 'plain' || hasStructuredContent) {
      return reset()
    }
    if (pendingProgrammaticText !== null) {
      if (draft === pendingProgrammaticText) {
        pendingProgrammaticText = null
        return false
      }
      // Draft diverged from what we programmatically wrote -> manual edit.
      return reset()
    }
    if (draft !== currentActivePrompt()) {
      return reset()
    }
    return false
  }

  /**
   * Handle ArrowUp inside the composer.
   *
   * @param {{ currentText: string, isOnFirstLine: boolean, hasStructuredContent?: boolean }} input
   * @returns {{
   *   handled: boolean,
   *   changed: boolean,
   *   text?: string,
   *   caretPreference?: 'start-if-multiline' | 'end',
   *   state: ReturnType<typeof getState>
   * }}
   */
  function stepUp({ currentText, isOnFirstLine, hasStructuredContent = false }) {
    if (history.length === 0) {
      return { handled: false, changed: false, state: getState() }
    }

    if (index === -1) {
      // Only enter history browsing when the composer is empty.
      if (currentText !== '' || hasStructuredContent) {
        return { handled: false, changed: false, state: getState() }
      }
      savedDraft = ''
      index = 0
      evictedPrompt = null
      const text = history[0]
      pendingProgrammaticText = text
      return {
        handled: true,
        changed: true,
        text,
        caretPreference: 'start-if-multiline',
        state: getState(),
      }
    }

    // Already browsing: allow normal cursor movement until on the first line.
    if (!isOnFirstLine) {
      return { handled: false, changed: false, state: getState() }
    }

    if (index >= history.length - 1) {
      // Already at (or evicted beyond) the oldest entry; consume key without losing browsing state.
      return { handled: true, changed: false, state: getState() }
    }

    index += 1
    evictedPrompt = null
    const text = history[index]
    pendingProgrammaticText = text
    return {
      handled: true,
      changed: true,
      text,
      caretPreference: 'start-if-multiline',
      state: getState(),
    }
  }

  /**
   * Handle ArrowDown inside the composer.
   *
   * @param {{ isOnLastLine: boolean }} input
   * @returns {{
   *   handled: boolean,
   *   changed: boolean,
   *   text?: string,
   *   caretPreference?: 'end',
   *   state: ReturnType<typeof getState>
   * }}
   */
  function stepDown({ isOnLastLine }) {
    if (index === -1) {
      return { handled: false, changed: false, state: getState() }
    }

    // Already browsing: allow normal cursor movement until on the last line.
    if (!isOnLastLine) {
      return { handled: false, changed: false, state: getState() }
    }

    if (index > 0) {
      index -= 1
      evictedPrompt = null
      const text = history[index]
      pendingProgrammaticText = text
      return {
        handled: true,
        changed: true,
        text,
        caretPreference: 'end',
        state: getState(),
      }
    }

    // Leaving index 0 restores the saved draft (empty string) and exits browsing.
    const restored = savedDraft
    index = -1
    evictedPrompt = null
    savedDraft = ''
    pendingProgrammaticText = null
    return {
      handled: true,
      changed: true,
      text: restored,
      caretPreference: 'end',
      state: getState(),
    }
  }

  return {
    getState,
    getHistory,
    reset,
    setHistory,
    recordLocal,
    insertBackground,
    observeComposer,
    stepUp,
    stepDown,
  }
}

/**
 * Extract the canonical prompt string from a DSH composer InputState snapshot.
 * `CommandChipNode.getTextContent()` already projects `claim.token` into `draft`
 * (e.g. `"/goal ship feature"`), so only prepend `claim.token` when `draft` does
 * not already begin with that exact token.
 *
 * @param {{ draft?: string, claim?: { token?: string } | null } | null | undefined} input
 * @returns {string}
 */
export function extractSubmittedPrompt(input) {
  if (!input) return ''
  const draft = typeof input.draft === 'string' ? input.draft.trim() : ''
  const claimToken = typeof input.claim?.token === 'string' ? input.claim.token.trim() : ''
  if (claimToken) {
    if (!draft) return claimToken
    if (
      draft === claimToken
      || draft.startsWith(`${claimToken} `)
      || draft.startsWith(`${claimToken}\t`)
      || draft.startsWith(`${claimToken}\n`)
    ) {
      return draft
    }
    return `${claimToken} ${draft}`
  }
  return draft
}

const TRIGGER_WORD_CHAR_RE = /[\p{L}\p{N}_]/u
const TRIGGER_WHITESPACE_RE = /\s/u

function isTriggerBoundary(line, idx, ch) {
  if (idx === 0) return true
  const prev = line.charAt(idx - 1)
  if (TRIGGER_WHITESPACE_RE.test(prev)) return true
  if (TRIGGER_WORD_CHAR_RE.test(prev)) return false
  if (ch === '/') {
    if (prev === '/') return false
    if (prev === ':' && idx >= 2 && !TRIGGER_WHITESPACE_RE.test(line.charAt(idx - 2))) return false
  }
  return true
}

/**
 * Locate a safe caret offset within the LAST line of `text` when placing the
 * caret at the very end would open DSH's `/` command menu or `@` reference
 * trigger menu.
 *
 * Returns `-1` when placing the caret at the end of `text` will NOT trigger a
 * popup, or a non-negative character offset within the last line (positioned
 * immediately before the trailing trigger token so the caret remains on the
 * last line for seamless ArrowDown navigation while suppressing trigger menus).
 *
 * @param {string} text
 * @returns {number}
 */
export function findTrailingTriggerOffsetInLastLine(text) {
  if (typeof text !== 'string' || text.length === 0) return -1
  if (text.startsWith('/') && !text.includes('\n')) return 0

  const lastNl = text.lastIndexOf('\n')
  const line = lastNl >= 0 ? text.slice(lastNl + 1) : text
  if (line.length === 0) return -1

  // Quoted trailing `@"..."` (possibly containing spaces) on the last line.
  const quotedAt = line.match(/(?:^|[^\p{L}\p{N}_])(@"[^"\n]*"?)$/u)
  if (quotedAt && typeof quotedAt.index === 'number') {
    const atIdx = line.length - quotedAt[1].length
    let safe = atIdx
    while (safe > 0 && !TRIGGER_WHITESPACE_RE.test(line.charAt(safe - 1))) safe -= 1
    return safe
  }

  // Unquoted trailing `@` or `/` token on the last line, matching DSH's detectTrigger.
  let tokenStart = line.length
  while (tokenStart > 0 && !TRIGGER_WHITESPACE_RE.test(line.charAt(tokenStart - 1))) {
    tokenStart -= 1
  }
  for (let i = line.length - 1; i >= tokenStart; i -= 1) {
    const ch = line.charAt(i)
    if ((ch === '@' || ch === '/') && isTriggerBoundary(line, i, ch)) {
      return tokenStart
    }
  }
  return -1
}

/**
 * Predict whether placing the caret at the end of `text` would immediately open
 * DSH's `/` slash-command menu or `@` reference trigger menu, so history recall
 * can position the caret safely synchronously and avoid a 1-frame popup flash.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function mightOpenTriggerMenu(text) {
  return findTrailingTriggerOffsetInLastLine(text) >= 0
}
