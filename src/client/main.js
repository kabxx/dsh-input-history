/**
 * Browser client body for `@kabxx/dsh-input-history`.
 *
 * Injected into `dist/client.js` by `scripts/build-client.mjs` where `React` and
 * the shared modules (`constants.js`, `history-nav.js`) are already in scope.
 *
 * Zero-config, per-session architecture:
 * - Fetches durable prompt history ON DEMAND strictly for the currently opened
 *   session via the owner-only `POST api/dsh-input-history` endpoint backed by
 *   DSH's Host-only `kabxxInputHistory` projection — unopened active sessions'
 *   prompt histories NEVER cross the Host-wide control stream.
 * - Uses conditional `sinceVersion` requests and prompt-only reactive signals
 *   (`openState`, `pendingSubmissions`, `awaitingFirstTurn`, `inbox`, and
 *   prompt-only `turnOutline` fields — ignoring `response`, `running`, and
 *   `updatedAt`) so assistant reply completion never triggers redundant full
 *   history downloads.
 * - Maintains a small bounded in-memory LRU map ONLY for ephemeral client-side
 *   slash commands executed within the active tab, capturing menu-picked bare
 *   commands via DSH's authoritative `command/executed` event (skipping failed
 *   executions).
 */

const h = React.createElement
const { useCallback, useEffect, useLayoutEffect, useMemo, useRef } = React
const useLayoutEffectSafe = typeof window !== 'undefined' ? useLayoutEffect : useEffect
const useMemoSafe = typeof useMemo === 'function' ? useMemo : (fn) => fn()

const VISUAL_LINE_TOLERANCE_PX = 3
const SAFARI_COMPOSITION_GUARD_MS = 10
const MAX_LOCAL_SESSIONS = 32
const FAST_SUBMIT_WINDOW_MS = 600
const COMMAND_DEDUPE_WINDOW_MS = 30_000
const COMMAND_NAME_RE = /^[a-z][a-z0-9_-]*$/i

/* -------------------------------------------------------------------------- */
/*  Ephemeral per-session local slash-command store (bounded LRU, in-memory)  */
/* -------------------------------------------------------------------------- */

function extractLeadingSlashCommandName(rawPrompt) {
  if (typeof rawPrompt !== 'string') return ''
  const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/iu.exec(rawPrompt.trimStart())
  return match && match[1] ? match[1].toLowerCase() : ''
}

function createLocalSessionStore() {
  /**
   * Maps `sessionId` -> ephemeral local slash commands and cached merge state.
   * Map insertion order acts as LRU (oldest first, newest last).
   * @type {Map<string, {
   *   localCommands: Array<{ prompt: string, afterOrder: number | null, localSeq: number }>,
   *   nextLocalSeq: number,
   *   lastEntries: Array<{ prompt: string, order: number }> | null,
   *   merged: string[],
   *   recentRecordedCommands: Map<string, number>,
   * }>}
   */
  const entries = new Map()
  /** @type {Set<string>} Sessions whose mounted composer is currently in `submitting` phase for a claimed command. */
  const submittingSessions = new Set()
  /**
   * Preserves full slash-command text (including arguments) across session
   * switches while a command is still executing on Host, so a late
   * `command/executed` receipt records `/goal fix docs` instead of bare `/goal`.
   * @type {Map<string, { text: string, commandName: string, at: number }>}
   */
  const inFlightCommands = new Map()
  /** @type {Map<string, Set<(payload: { history: string[], refreshHost: boolean }) => void>>} */
  const listenersBySession = new Map()

  function touch(sessionId, entry) {
    entries.delete(sessionId)
    entries.set(sessionId, entry)
    while (entries.size > MAX_LOCAL_SESSIONS) {
      const oldestKey = entries.keys().next().value
      if (oldestKey === undefined) break
      entries.delete(oldestKey)
    }
  }

  function getOrCreate(sessionId) {
    let entry = entries.get(sessionId)
    if (!entry) {
      entry = {
        localCommands: [],
        nextLocalSeq: 1,
        highWaterOrder: 0,
        lastEntries: null,
        lastVersion: '',
        merged: [],
        recentRecordedCommands: new Map(),
      }
    }
    touch(sessionId, entry)
    return entry
  }

  function pruneRecentCommands(map, now) {
    for (const [cmdName, recordedAt] of map) {
      if (now - recordedAt > COMMAND_DEDUPE_WINDOW_MS) {
        map.delete(cmdName)
      }
    }
  }

  function pruneInFlightCommands(now) {
    for (const [sid, item] of inFlightCommands) {
      if (now - item.at > COMMAND_DEDUPE_WINDOW_MS) {
        inFlightCommands.delete(sid)
      }
    }
    while (inFlightCommands.size > MAX_LOCAL_SESSIONS) {
      const oldestKey = inFlightCommands.keys().next().value
      if (oldestKey === undefined) break
      inFlightCommands.delete(oldestKey)
    }
  }

  function bindAndPruneLocalCommands(entry, durable) {
    const headOrder = getProjectionHeadOrder(durable)
    if (headOrder > entry.highWaterOrder) {
      entry.highWaterOrder = headOrder
    }
    const durableOrderByPrompt = new Map()
    for (const item of durable) {
      durableOrderByPrompt.set(item.prompt, item.order)
    }

    const nextLocal = []
    for (const cmd of entry.localCommands) {
      const boundAfterOrder = cmd.afterOrder === null ? entry.highWaterOrder : cmd.afterOrder
      const durableOrder = durableOrderByPrompt.get(cmd.prompt)
      if (durableOrder !== undefined && durableOrder > boundAfterOrder) {
        // Superseded by a newer durable submission of the same prompt.
        continue
      }
      nextLocal.push(
        cmd.afterOrder === boundAfterOrder
          ? cmd
          : { prompt: cmd.prompt, afterOrder: boundAfterOrder, localSeq: cmd.localSeq },
      )
    }
    entry.localCommands = nextLocal
  }

  function notifySessionListeners(sessionId, history, refreshHost) {
    const listeners = listenersBySession.get(sessionId)
    if (!listeners || listeners.size === 0) return
    for (const listener of [...listeners]) {
      try {
        listener({ history, refreshHost })
      } catch {
        // Contain listener failures.
      }
    }
  }

  function recordLocalSlashCommand(sessionId, rawPrompt, currentRawEntries, canonicalCommandName = '') {
    if (!sessionId) return null
    const normalized = normalizePrompt(rawPrompt)
    if (normalized === null) return null
    const entry = getOrCreate(sessionId)

    let durable = entry.lastEntries
    if (Array.isArray(currentRawEntries)) {
      durable = normalizeProjectionEntries(currentRawEntries, MAX_ENTRIES)
      entry.lastEntries = durable
      bindAndPruneLocalCommands(entry, durable)
    }

    const afterOrder = durable !== null ? entry.highWaterOrder : null
    const filtered = entry.localCommands.filter(cmd => cmd.prompt !== normalized)
    filtered.push({
      prompt: normalized,
      afterOrder,
      localSeq: entry.nextLocalSeq,
    })
    entry.nextLocalSeq += 1
    entry.localCommands = filtered.length > MAX_ENTRIES
      ? filtered.slice(filtered.length - MAX_ENTRIES)
      : filtered
    entry.merged = mergeSessionHistory(durable ?? undefined, entry.localCommands, MAX_ENTRIES)

    inFlightCommands.delete(sessionId)
    const now = Date.now()
    pruneRecentCommands(entry.recentRecordedCommands, now)
    const cmdName = extractLeadingSlashCommandName(normalized)
    if (cmdName) {
      entry.recentRecordedCommands.set(cmdName, now)
    }
    const cleanCanonical = typeof canonicalCommandName === 'string'
      ? canonicalCommandName.trim().toLowerCase()
      : ''
    if (COMMAND_NAME_RE.test(cleanCanonical)) {
      entry.recentRecordedCommands.set(cleanCanonical, now)
    }

    touch(sessionId, entry)
    return entry.merged
  }

  return {
    /**
     * Read the cached merged history for `sessionId` (0ms warm read on tab/session return).
     * @param {string} sessionId
     * @returns {string[]}
     */
    getMerged(sessionId) {
      if (!sessionId) return []
      const existing = entries.get(sessionId)
      if (!existing) return []
      touch(sessionId, existing)
      return existing.merged
    },

    /**
     * Read the last authoritative Host version token seen for `sessionId`.
     * @param {string} sessionId
     * @returns {string}
     */
    getVersion(sessionId) {
      if (!sessionId) return ''
      const existing = entries.get(sessionId)
      return existing ? existing.lastVersion : ''
    },

    /**
     * Record that Host confirmed the cached history for `sessionId` is unchanged
     * at `version`, keeping LRU freshness without mutating entries.
     * @param {string} sessionId
     * @param {string} version
     */
    confirmVersion(sessionId, version) {
      if (!sessionId || typeof version !== 'string' || version.length === 0) return
      const existing = entries.get(sessionId)
      if (!existing) return
      existing.lastVersion = version
      touch(sessionId, existing)
    },

    /**
     * Synchronize the authoritative durable Host entries for `sessionId` with
     * any ephemeral local slash commands recorded in this tab.
     *
     * @param {string} sessionId
     * @param {unknown} rawEntries
     * @param {string} [version]
     * @returns {string[]}
     */
    syncEntries(sessionId, rawEntries, version = '') {
      if (!sessionId) return []
      const existing = entries.get(sessionId)
      if (!Array.isArray(rawEntries)) {
        if (!existing) return []
        touch(sessionId, existing)
        return existing.merged
      }

      const durable = normalizeProjectionEntries(rawEntries, MAX_ENTRIES)
      const headOrder = getProjectionHeadOrder(durable)
      const entry = existing ?? getOrCreate(sessionId)
      if (headOrder > entry.highWaterOrder) {
        entry.highWaterOrder = headOrder
      }
      if (typeof version === 'string' && version.length > 0) {
        entry.lastVersion = version
      }
      if (entry.localCommands.length === 0) {
        const prompts = durable.map(item => item.prompt)
        entry.lastEntries = durable
        entry.merged = prompts
        touch(sessionId, entry)
        return prompts
      }

      bindAndPruneLocalCommands(entry, durable)
      const nextMerged = mergeSessionHistory(durable, entry.localCommands, MAX_ENTRIES)
      entry.lastEntries = durable
      entry.merged = nextMerged
      touch(sessionId, entry)
      return nextMerged
    },

    recordLocalSlashCommand,

    /**
     * Track whether `sessionId` currently has a mounted composer in its
     * `submitting` phase (so `command/executed` does not overwrite full args
     * while the composer itself is about to record the full line).
     * @param {string} sessionId
     * @param {boolean} active
     */
    setSubmittingCommand(sessionId, active) {
      if (!sessionId) return
      if (active) {
        submittingSessions.add(sessionId)
      } else {
        submittingSessions.delete(sessionId)
      }
    },

    /**
     * Remember an in-flight slash command's full text (including arguments)
     * across session switches until either the composer completes or Host emits
     * `command/executed`.
     * @param {string} sessionId
     * @param {string} rawText
     * @param {string} [canonicalCommandName]
     */
    setInFlightCommand(sessionId, rawText, canonicalCommandName = '') {
      if (!sessionId) return
      const normalized = normalizePrompt(rawText)
      if (normalized === null) return
      const cleanCanonical = typeof canonicalCommandName === 'string'
        ? canonicalCommandName.trim().toLowerCase()
        : ''
      const commandName = COMMAND_NAME_RE.test(cleanCanonical)
        ? cleanCanonical
        : extractLeadingSlashCommandName(normalized)
      if (!commandName) return
      const now = Date.now()
      pruneInFlightCommands(now)
      inFlightCommands.delete(sessionId)
      inFlightCommands.set(sessionId, { text: normalized, commandName, at: now })
    },

    /**
     * Clear any saved in-flight slash command for `sessionId` (e.g. when a
     * submission failed and returned the draft to the composer).
     * @param {string} sessionId
     */
    clearInFlightCommand(sessionId) {
      if (!sessionId) return
      inFlightCommands.delete(sessionId)
    },

    /**
     * Observe DSH's official client `command/executed` event so bare commands
     * executed via slash-menu mouse click (e.g. clicking `/compact`), keyboard
     * menu pick, or popups are captured reliably without duplicating claimed
     * commands that already carry full arguments — and preserving full
     * arguments when the user switched away from the session mid-execution.
     *
     * @param {unknown} sessionId
     * @param {unknown} commandName
     * @param {unknown} result
     */
    handleCommandExecuted(sessionId, commandName, result) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      if (typeof commandName !== 'string') return
      const cleanName = commandName.trim().toLowerCase()
      if (!COMMAND_NAME_RE.test(cleanName)) return
      const now = Date.now()
      pruneInFlightCommands(now)
      const inFlight = inFlightCommands.get(sessionId)
      const matchesInFlight = inFlight !== undefined && inFlight.commandName === cleanName

      if (result && typeof result === 'object' && result.kind === 'error') {
        // Error outcomes keep the draft in the composer for correction.
        if (matchesInFlight) inFlightCommands.delete(sessionId)
        return
      }
      if (submittingSessions.has(sessionId)) {
        // Mounted claimed composer submission (e.g. `/plan fix bug` or localized
        // `/计划 ...`) records its full command line via the composer submit path.
        return
      }

      const existing = entries.get(sessionId)
      if (existing) {
        pruneRecentCommands(existing.recentRecordedCommands, now)
        if (existing.recentRecordedCommands.has(cleanName)) {
          // Consume the one-time dedupe token minted at t=0ms by Enter or
          // composer submit so a subsequent execution of the same command within
          // the TTL window is still recorded, while asking the active controller
          // to refresh Host state in case the command emitted a durable message.
          existing.recentRecordedCommands.delete(cleanName)
          notifySessionListeners(sessionId, existing.merged, true)
          return
        }
      }

      if (matchesInFlight) {
        inFlightCommands.delete(sessionId)
      }
      const promptToRecord = matchesInFlight ? inFlight.text : `/${cleanName}`
      const updated = recordLocalSlashCommand(sessionId, promptToRecord, undefined, cleanName)
      if (updated) {
        notifySessionListeners(sessionId, updated, true)
      }
    },

    subscribe(sessionId, listener) {
      if (!sessionId || typeof listener !== 'function') return () => {}
      let set = listenersBySession.get(sessionId)
      if (!set) {
        set = new Set()
        listenersBySession.set(sessionId, set)
      }
      set.add(listener)
      return () => {
        set.delete(listener)
        if (set.size === 0) listenersBySession.delete(sessionId)
      }
    },
  }
}

/* -------------------------------------------------------------------------- */
/*  On-demand per-opened-session Host read & signal helpers                   */
/* -------------------------------------------------------------------------- */

async function fetchSessionEntries(sessionId, sinceVersion, signal) {
  if (typeof fetch !== 'function') return null
  const payload = sinceVersion ? { sessionId, sinceVersion } : { sessionId }
  const response = await fetch(API_ROUTE, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
  if (!response.ok) return null
  const data = await response.json()
  if (!data || typeof data !== 'object') return null
  const version = typeof data.version === 'string' ? data.version : ''
  if (data.unchanged === true) {
    return { unchanged: true, version }
  }
  if (!Array.isArray(data.entries)) return null
  return { unchanged: false, version, entries: data.entries }
}

const inboxMessageSigCache = typeof WeakMap === 'function' ? new WeakMap() : null

function hashShortString(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function getInboxMessageSignature(msg) {
  if (!msg || typeof msg !== 'object') return ''
  if (inboxMessageSigCache) {
    const cached = inboxMessageSigCache.get(msg)
    if (cached !== undefined) return cached
  }
  const id = typeof msg.id === 'string' ? msg.id : ''
  let contentSig = ''
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        contentSig += `${block.text.length}:${hashShortString(block.text)};`
      }
    }
  }
  const sig = `${id}:${contentSig}`
  if (inboxMessageSigCache) {
    inboxMessageSigCache.set(msg, sig)
  }
  return sig
}

function computeInboxSignal(inbox) {
  if (!inbox || typeof inbox !== 'object') return ''
  const nextTurn = Array.isArray(inbox['next-turn']) ? inbox['next-turn'] : []
  const nextStep = Array.isArray(inbox['next-step']) ? inbox['next-step'] : []
  if (nextTurn.length === 0 && nextStep.length === 0) return ''
  const parts = []
  for (const [prefix, list] of [['t', nextTurn], ['s', nextStep]]) {
    for (const msg of list) {
      parts.push(`${prefix}:${getInboxMessageSignature(msg)}`)
    }
  }
  return parts.join('|')
}

/**
 * Derive a prompt-only reactive signature from DSH's `turnOutline` projection.
 * Deliberately ignores `turn.response` so assistant reply completion (`turn/end`)
 * never triggers redundant full-history fetches.
 */
function computeTurnPromptSignal(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return ''
  const last = turns[turns.length - 1]
  const turnNum = last && typeof last.turn === 'number' ? last.turn : ''
  const seq = last && typeof last.seq === 'number' ? last.seq : ''
  const prompt = last && typeof last.prompt === 'string' ? last.prompt : ''
  return `${turns.length}:${turnNum}:${seq}:${prompt}`
}

/* -------------------------------------------------------------------------- */
/*  DOM caret & visual-line geometry helpers for Lexical contentEditable      */
/* -------------------------------------------------------------------------- */

function getFirstTextNode(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  return walker.nextNode()
}

function getLastTextNode(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let last = null
  let current = walker.nextNode()
  while (current !== null) {
    last = current
    current = walker.nextNode()
  }
  return last
}

function getNonEmptyRect(rectList) {
  if (!rectList || rectList.length === 0) return null
  for (let i = 0; i < rectList.length; i += 1) {
    const r = rectList[i]
    if (r.height > 0 || r.width > 0) return r
  }
  return rectList[0] || null
}

function getLastNonEmptyRect(rectList) {
  if (!rectList || rectList.length === 0) return null
  for (let i = rectList.length - 1; i >= 0; i -= 1) {
    const r = rectList[i]
    if (r.height > 0 || r.width > 0) return r
  }
  return rectList[rectList.length - 1] || null
}

/**
 * Measure the visual rect of a collapsed DOM caret range, accurately handling
 * soft-wrapped inline `<span>` nodes, wrap boundaries, and empty `<p><br></p>`.
 */
function getCaretRect(range, editorEl) {
  const direct = getNonEmptyRect(range.getClientRects())
  if (direct && direct.height > 0) return direct

  const container = range.startContainer
  const offset = range.startOffset

  if (container.nodeType === Node.TEXT_NODE) {
    const textLen = container.textContent ? container.textContent.length : 0
    if (textLen > 0) {
      const probe = document.createRange()
      if (offset < textLen) {
        probe.setStart(container, offset)
        probe.setEnd(container, offset + 1)
        const r = getNonEmptyRect(probe.getClientRects())
        if (r && r.height > 0) return r
      }
      if (offset > 0) {
        probe.setStart(container, offset - 1)
        probe.setEnd(container, offset)
        const r = getLastNonEmptyRect(probe.getClientRects())
        if (r && r.height > 0) return r
      }
    }
  } else if (container.nodeType === Node.ELEMENT_NODE) {
    const el = /** @type {Element} */ (container)
    const atEnd = offset >= el.childNodes.length
    const child = atEnd ? el.childNodes[el.childNodes.length - 1] : el.childNodes[offset]
    if (child && child.nodeType === Node.ELEMENT_NODE) {
      const childEl = /** @type {Element} */ (child)
      const rects = childEl.getClientRects()
      const lineRect = atEnd ? getLastNonEmptyRect(rects) : getNonEmptyRect(rects)
      if (lineRect && lineRect.height > 0) return lineRect
    }
    const ownRects = el.getClientRects()
    const ownLine = atEnd ? getLastNonEmptyRect(ownRects) : getNonEmptyRect(ownRects)
    if (ownLine && ownLine.height > 0) return ownLine
  }

  return editorEl.getBoundingClientRect()
}

/**
 * Measure the visual first-line rect and last-line rect inside `[data-composer-input]`.
 */
function getVisualLineBounds(editorEl) {
  const blocks = editorEl.children
  const firstBlock = blocks.length > 0 ? blocks[0] : editorEl
  const lastBlock = blocks.length > 0 ? blocks[blocks.length - 1] : editorEl

  let firstRect = null
  const firstText = getFirstTextNode(firstBlock)
  if (firstText && firstText.textContent && firstText.textContent.length > 0) {
    const probe = document.createRange()
    probe.setStart(firstText, 0)
    probe.setEnd(firstText, 1)
    firstRect = getNonEmptyRect(probe.getClientRects())
  }
  if (!firstRect || firstRect.height === 0) {
    firstRect = getNonEmptyRect(firstBlock.getClientRects()) || firstBlock.getBoundingClientRect()
  }

  let lastRect = null
  const lastText = getLastTextNode(lastBlock)
  if (lastText && lastText.textContent && lastText.textContent.length > 0) {
    const len = lastText.textContent.length
    const probe = document.createRange()
    probe.setStart(lastText, len - 1)
    probe.setEnd(lastText, len)
    lastRect = getLastNonEmptyRect(probe.getClientRects())
  }
  if (!lastRect || lastRect.height === 0) {
    lastRect = getLastNonEmptyRect(lastBlock.getClientRects()) || lastBlock.getBoundingClientRect()
  }

  return { firstRect, lastRect }
}

function getSelectionLineFlags(editorEl) {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) {
    return { valid: false, isOnFirstLine: false, isOnLastLine: false }
  }
  const range = selection.getRangeAt(0)
  if (!editorEl.contains(range.startContainer)) {
    return { valid: false, isOnFirstLine: false, isOnLastLine: false }
  }

  const caretRect = getCaretRect(range, editorEl)
  const { firstRect, lastRect } = getVisualLineBounds(editorEl)
  if (!caretRect || !firstRect || !lastRect) {
    return { valid: false, isOnFirstLine: false, isOnLastLine: false }
  }

  const isOnFirstLine = caretRect.top <= firstRect.top + VISUAL_LINE_TOLERANCE_PX
  const isOnLastLine = caretRect.bottom >= lastRect.bottom - VISUAL_LINE_TOLERANCE_PX

  return { valid: true, isOnFirstLine, isOnLastLine }
}

function hasMultipleVisualLines(editorEl, text) {
  if (typeof text === 'string' && text.includes('\n')) return true
  const { firstRect, lastRect } = getVisualLineBounds(editorEl)
  if (!firstRect || !lastRect) return false
  return lastRect.top - firstRect.top > VISUAL_LINE_TOLERANCE_PX
}

function findTextPointAtOffset(rootNode, targetOffset) {
  let remaining = Math.max(0, Math.trunc(targetOffset))
  let lastTextNode = null
  const stack = [rootNode]
  while (stack.length > 0) {
    const node = stack.pop()
    if (!node) continue
    if (node.nodeType === 3) {
      const len = node.textContent ? node.textContent.length : 0
      if (remaining <= len) {
        return { node, offset: remaining }
      }
      remaining -= len
      lastTextNode = node
    } else if (node.childNodes && node.childNodes.length > 0) {
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push(node.childNodes[i])
      }
    }
  }
  if (lastTextNode) {
    return { node: lastTextNode, offset: lastTextNode.textContent ? lastTextNode.textContent.length : 0 }
  }
  return null
}

function placeCaret(editorEl, scrollEl, position, lastLineOffset = 0) {
  if (!editorEl) return
  if (document.activeElement !== editorEl && !editorEl.contains(document.activeElement)) {
    editorEl.focus({ preventScroll: true })
  }
  const selection = window.getSelection()
  if (!selection) return

  const range = document.createRange()
  if (position === 'start') {
    const firstBlock = editorEl.firstElementChild || editorEl
    const firstText = getFirstTextNode(firstBlock)
    if (firstText) {
      range.setStart(firstText, 0)
    } else {
      range.setStart(firstBlock, 0)
    }
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    if (scrollEl) scrollEl.scrollTop = 0
  } else if (position === 'last-line-offset') {
    const lastBlock = editorEl.lastElementChild || editorEl
    const point = findTextPointAtOffset(lastBlock, lastLineOffset)
    if (point) {
      range.setStart(point.node, point.offset)
    } else {
      range.setStart(lastBlock, 0)
    }
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight
  } else {
    const lastBlock = editorEl.lastElementChild || editorEl
    const lastText = getLastTextNode(lastBlock)
    if (lastText) {
      range.setStart(lastText, lastText.textContent ? lastText.textContent.length : 0)
    } else {
      range.setStart(lastBlock, lastBlock.childNodes.length)
    }
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight
  }
}

function hasCardQuoteNode(cardEl) {
  return Boolean(cardEl && typeof cardEl.querySelector === 'function' && cardEl.querySelector('[data-composer-quote]') !== null)
}

function hasComposerStructuredContent(inputState, cardEl) {
  if (!inputState) return false
  if (inputState.claim) return true
  if (Array.isArray(inputState.attachmentIds) && inputState.attachmentIds.length > 0) return true
  if (Array.isArray(inputState.occurrences) && inputState.occurrences.length > 0) return true
  if (hasCardQuoteNode(cardEl)) return true
  return false
}

function createEmptyGesture() {
  return {
    text: '',
    sessionId: '',
    at: 0,
    isClaimed: false,
  }
}

/* -------------------------------------------------------------------------- */
/*  Composer overlay controller: invisible per-session keyboard navigation    */
/* -------------------------------------------------------------------------- */

function createComposerHistoryController(sessionStore) {
  return function ComposerHistoryController(props) {
    const {
      sessionId,
      useInput,
      inputActions,
      useSession,
      useProjection,
    } = props
    const activeSessionId = typeof sessionId === 'string' ? sessionId : ''
    const anchorRef = useRef(null)
    const navRef = useRef(null)

    const input = typeof useInput === 'function' ? useInput(s => s) : undefined

    // Reactive triggers strictly scoped to THIS opened session's user-input
    // activity (explicitly excluding `running`, `updatedAt`, and assistant
    // `turnOutline.response` previews so reply completion never triggers a
    // redundant history fetch).
    const sessionOpenState = activeSessionId && typeof useSession === 'function'
      ? useSession(s => s?.openState ?? 'cold')
      : 'open'
    const sessionPendingCount = activeSessionId && typeof useSession === 'function'
      ? useSession(s => (Array.isArray(s?.pendingSubmissions) ? s.pendingSubmissions.length : 0))
      : 0
    const sessionAwaitingFirstTurn = activeSessionId && typeof useSession === 'function'
      ? useSession(s => Boolean(s?.awaitingFirstTurn))
      : false
    const inboxProjection = activeSessionId && typeof useProjection === 'function'
      ? useProjection('inbox')
      : undefined
    const turnOutlineProjection = activeSessionId && typeof useProjection === 'function'
      ? useProjection('turnOutline')
      : undefined
    const inboxSignal = useMemoSafe(
      () => computeInboxSignal(inboxProjection),
      [inboxProjection],
    )
    const turnPromptSignal = useMemoSafe(
      () => computeTurnPromptSignal(turnOutlineProjection),
      [turnOutlineProjection],
    )

    if (navRef.current === null) {
      navRef.current = createHistoryNav(sessionStore.getMerged(activeSessionId))
    }

    const inputRef = useRef(input)
    inputRef.current = input
    const inputActionsRef = useRef(inputActions)
    inputActionsRef.current = inputActions
    const sessionIdRef = useRef(activeSessionId)
    sessionIdRef.current = activeSessionId

    // Committed outgoing session snapshot updated AFTER layout cleanup runs, so
    // session switches and unmounts restore untouched recalled drafts before
    // DSH's `DefaultConversationViews` unbinds draft persistence.
    const boundSessionRef = useRef({
      sessionId: activeSessionId,
      input,
      actions: inputActions,
    })

    const prevSessionIdRef = useRef(activeSessionId)
    const prevPhaseRef = useRef(input?.phase ?? 'plain')
    const lastEditablePromptRef = useRef('')
    const pendingSubmitRef = useRef(null)
    const recentSubmitGestureRef = useRef(createEmptyGesture())

    // Per-controller on-demand fetch cancellation and burst coalescing state.
    const fetchSeqRef = useRef(0)
    const abortControllerRef = useRef(null)
    const inFlightSessionRef = useRef('')
    const dirtyWhileInFlightRef = useRef(false)
    const mountedRef = useRef(true)

    const cancelInFlightFetch = useCallback(() => {
      fetchSeqRef.current += 1
      dirtyWhileInFlightRef.current = false
      inFlightSessionRef.current = ''
      if (abortControllerRef.current) {
        try {
          abortControllerRef.current.abort()
        } catch {
          // Ignore abort errors in restricted environments.
        }
        abortControllerRef.current = null
      }
    }, [])

    const restoreUntouchedRecall = useCallback((snapshot) => {
      const state = navRef.current?.getState?.()
      if (!state?.browsing || state.activePrompt === null) return false
      const targetInput = snapshot ? snapshot.input : inputRef.current
      const targetActions = snapshot ? snapshot.actions : inputActionsRef.current
      if (!targetInput || !targetActions || typeof targetActions.setDraft !== 'function') return false
      if (targetInput.phase !== 'plain') return false
      const cardEl = anchorRef.current && typeof anchorRef.current.closest === 'function'
        ? anchorRef.current.closest('[data-composer-card]')
        : null
      if (hasComposerStructuredContent(targetInput, cardEl)) return false
      if (targetInput.draft !== state.activePrompt) return false
      targetActions.setDraft(state.savedDraft)
      navRef.current.reset()
      return true
    }, [])

    const requestRefresh = useCallback((targetSessionId = sessionIdRef.current) => {
      if (!targetSessionId || !mountedRef.current) return
      if (inFlightSessionRef.current === targetSessionId) {
        dirtyWhileInFlightRef.current = true
        return
      }
      if (inFlightSessionRef.current && inFlightSessionRef.current !== targetSessionId) {
        cancelInFlightFetch()
      }

      const seq = fetchSeqRef.current + 1
      fetchSeqRef.current = seq
      inFlightSessionRef.current = targetSessionId
      dirtyWhileInFlightRef.current = false

      const controller = typeof AbortController === 'function' ? new AbortController() : null
      abortControllerRef.current = controller
      const sinceVersion = sessionStore.getVersion(targetSessionId)

      void fetchSessionEntries(targetSessionId, sinceVersion, controller ? controller.signal : undefined)
        .then((result) => {
          if (!mountedRef.current || seq !== fetchSeqRef.current || sessionIdRef.current !== targetSessionId) {
            return
          }
          if (!result) return
          if (result.unchanged) {
            sessionStore.confirmVersion(targetSessionId, result.version)
            return
          }
          if (Array.isArray(result.entries)) {
            const merged = sessionStore.syncEntries(targetSessionId, result.entries, result.version)
            if (merged.length === 0) {
              restoreUntouchedRecall()
            }
            navRef.current.setHistory(merged)
          }
        })
        .catch(() => {
          // Silently keep cached/local history when offline or aborted.
        })
        .finally(() => {
          if (seq !== fetchSeqRef.current) return
          inFlightSessionRef.current = ''
          abortControllerRef.current = null
          if (dirtyWhileInFlightRef.current && mountedRef.current && sessionIdRef.current === targetSessionId) {
            dirtyWhileInFlightRef.current = false
            requestRefresh(targetSessionId)
          }
        })
    }, [cancelInFlightFetch, restoreUntouchedRecall])

    // Track unmount synchronously in layout cleanup so stale async fetches never apply after unmount.
    useLayoutEffectSafe(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        cancelInFlightFetch()
      }
    }, [cancelInFlightFetch])

    // LayoutEffect #1: cleanup runs FIRST on session change or unmount, before
    // `boundSessionRef` updates and before DSH's `useEffect` draft unbind.
    useLayoutEffectSafe(() => () => {
      restoreUntouchedRecall(boundSessionRef.current)
      sessionStore.setSubmittingCommand(boundSessionRef.current.sessionId, false)
      cancelInFlightFetch()
    }, [activeSessionId, restoreUntouchedRecall, cancelInFlightFetch])

    // LayoutEffect #2: refresh committed snapshot for the active session.
    useLayoutEffectSafe(() => {
      boundSessionRef.current = {
        sessionId: activeSessionId,
        input,
        actions: inputActions,
      }
    }, [activeSessionId, input, inputActions])

    // LayoutEffect #3: immediately warm-hydrate from LRU cache on session switch.
    useLayoutEffectSafe(() => {
      if (prevSessionIdRef.current !== activeSessionId) {
        prevSessionIdRef.current = activeSessionId
        prevPhaseRef.current = input?.phase ?? 'plain'
        pendingSubmitRef.current = null
        lastEditablePromptRef.current = ''
        recentSubmitGestureRef.current = createEmptyGesture()
        navRef.current.reset()
        navRef.current.setHistory(sessionStore.getMerged(activeSessionId))
      }
    }, [activeSessionId])

    // Subscribe to root `command/executed` updates targeting this opened session.
    useEffect(() => {
      if (!activeSessionId) return
      return sessionStore.subscribe(activeSessionId, ({ history, refreshHost }) => {
        if (sessionIdRef.current !== activeSessionId) return
        if (history.length === 0) {
          restoreUntouchedRecall()
        }
        navRef.current.setHistory(history)
        if (refreshHost) requestRefresh(activeSessionId)
      })
    }, [activeSessionId, requestRefresh, restoreUntouchedRecall])

    // Trigger on-demand Host read ONLY for this opened session when opened or when
    // its own user-input activity signals advance (not on assistant reply completion).
    useEffect(() => {
      if (!activeSessionId) return
      requestRefresh(activeSessionId)
    }, [
      activeSessionId,
      sessionOpenState,
      sessionPendingCount,
      sessionAwaitingFirstTurn,
      inboxSignal,
      turnPromptSignal,
      requestRefresh,
    ])

    // Refresh opened session on tab focus/visibility, and clear untouched recalled
    // text on page refresh/unload so it never sticks as a saved draft.
    useEffect(() => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
      function handlePageLeave() {
        restoreUntouchedRecall()
      }
      function handleFocus() {
        if (sessionIdRef.current) requestRefresh(sessionIdRef.current)
      }
      function handleVisibilityChange() {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible' && sessionIdRef.current) {
          requestRefresh(sessionIdRef.current)
        }
      }
      window.addEventListener('pagehide', handlePageLeave)
      window.addEventListener('beforeunload', handlePageLeave)
      window.addEventListener('focus', handleFocus)
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', handleVisibilityChange)
      }
      return () => {
        window.removeEventListener('pagehide', handlePageLeave)
        window.removeEventListener('beforeunload', handlePageLeave)
        window.removeEventListener('focus', handleFocus)
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', handleVisibilityChange)
        }
      }
    }, [restoreUntouchedRecall, requestRefresh])

    // Observe composer state transitions for manual edits, durable sends, and
    // client-side slash commands (including menu-clicked commands).
    useEffect(() => {
      if (!input) return
      const cardEl = anchorRef.current && typeof anchorRef.current.closest === 'function'
        ? anchorRef.current.closest('[data-composer-card]')
        : null
      const prevPhase = prevPhaseRef.current
      const nextPhase = input.phase
      prevPhaseRef.current = nextPhase

      const currentPromptText = extractSubmittedPrompt(input)
      const wasEditablePhase = prevPhase === 'plain' || prevPhase === 'claimed'
      const isSubmittingPhase = nextPhase === 'adjudicating' || nextPhase === 'submitting' || nextPhase === 'sending'

      const claimName = input.claim && typeof input.claim.name === 'string'
        ? input.claim.name.trim().toLowerCase()
        : ''
      if (wasEditablePhase && isSubmittingPhase) {
        const captured = currentPromptText || lastEditablePromptRef.current
        if (captured) {
          pendingSubmitRef.current = {
            text: captured,
            sessionId: sessionIdRef.current,
            claimName,
            viaSending: nextPhase === 'sending',
            viaSubmitting: nextPhase === 'submitting',
          }
        }
      } else if (pendingSubmitRef.current && isSubmittingPhase) {
        if (nextPhase === 'sending') pendingSubmitRef.current.viaSending = true
        if (nextPhase === 'submitting') pendingSubmitRef.current.viaSubmitting = true
        if (claimName && !pendingSubmitRef.current.claimName) {
          pendingSubmitRef.current.claimName = claimName
        }
      }

      const ownsPendingCommand = pendingSubmitRef.current !== null
        && pendingSubmitRef.current.sessionId === sessionIdRef.current
      const isActiveCommandSubmit = ownsPendingCommand
        && (nextPhase === 'submitting' || (pendingSubmitRef.current.viaSubmitting === true && isSubmittingPhase))
      sessionStore.setSubmittingCommand(sessionIdRef.current, isActiveCommandSubmit)
      if (
        isSubmittingPhase
        && ownsPendingCommand
        && !pendingSubmitRef.current.viaSending
        && (isActiveCommandSubmit || pendingSubmitRef.current.text.trimStart().startsWith('/') || Boolean(pendingSubmitRef.current.claimName))
      ) {
        sessionStore.setInFlightCommand(
          sessionIdRef.current,
          pendingSubmitRef.current.text,
          pendingSubmitRef.current.claimName,
        )
      }

      if (nextPhase === 'plain' && input.draft === '' && !input.claim) {
        if (pendingSubmitRef.current) {
          const pending = pendingSubmitRef.current
          pendingSubmitRef.current = null
          lastEditablePromptRef.current = ''
          recentSubmitGestureRef.current = createEmptyGesture()
          const isSlashCommand = pending.viaSubmitting
            || (!pending.viaSending && pending.text.trimStart().startsWith('/'))
          if (isSlashCommand) {
            const updated = sessionStore.recordLocalSlashCommand(
              pending.sessionId,
              pending.text,
              undefined,
              pending.claimName,
            )
            if (updated && pending.sessionId === sessionIdRef.current) {
              navRef.current.setHistory(updated)
            }
          } else if (pending.sessionId === sessionIdRef.current) {
            requestRefresh(pending.sessionId)
          }
          navRef.current.reset()
          return
        }

        // Fallback for fast synchronous slash commands where React batches
        // `plain -> adjudicating -> plain` into a single render.
        const recent = recentSubmitGestureRef.current
        if (
          recent.text
          && recent.sessionId === sessionIdRef.current
          && Date.now() - recent.at <= FAST_SUBMIT_WINDOW_MS
        ) {
          recentSubmitGestureRef.current = createEmptyGesture()
          lastEditablePromptRef.current = ''
          const isSlashCommand = recent.isClaimed || recent.text.trimStart().startsWith('/')
          if (isSlashCommand) {
            const updated = sessionStore.recordLocalSlashCommand(recent.sessionId, recent.text)
            if (updated) {
              navRef.current.setHistory(updated)
            }
          } else {
            requestRefresh(recent.sessionId)
          }
          navRef.current.reset()
          return
        }
      }

      if ((nextPhase === 'plain' || nextPhase === 'claimed') && currentPromptText) {
        lastEditablePromptRef.current = currentPromptText
      } else if (nextPhase === 'plain' && input.draft === '' && !input.claim) {
        lastEditablePromptRef.current = ''
      }

      if (
        (nextPhase === 'plain' || nextPhase === 'claimed')
        && (input.draft !== '' || Boolean(input.claim))
        && pendingSubmitRef.current
        && !isSubmittingPhase
      ) {
        sessionStore.clearInFlightCommand(pendingSubmitRef.current.sessionId)
        pendingSubmitRef.current = null
      }

      navRef.current.observeComposer({
        draft: input.draft,
        phase: input.phase,
        hasStructuredContent: hasComposerStructuredContent(input, cardEl),
      })
    }, [input, requestRefresh])

    // Attach bubble-phase keyboard, composition, menu-pick, and submit-click listeners.
    useEffect(() => {
      const anchor = anchorRef.current
      if (!anchor) return
      const cardEl = anchor.closest('[data-composer-card]')
      if (!cardEl) return

      let postRenderRaf = 0
      let isComposingLocal = false
      let composingUntil = 0

      function isEditorActiveAndEditable(editorEl) {
        if (!editorEl) return false
        if (!editorEl.isContentEditable) return false
        if (editorEl.getAttribute('aria-disabled') === 'true') return false
        return true
      }

      function isPrimarySubmitBlocked() {
        const primaryBtn = cardEl.querySelector('button[aria-busy]')
        return primaryBtn instanceof HTMLButtonElement && primaryBtn.disabled
      }

      function clearRecentGesture() {
        recentSubmitGestureRef.current = createEmptyGesture()
      }

      function captureRecentGesture() {
        const currentInput = inputRef.current
        const text = extractSubmittedPrompt(currentInput)
        if (!text) return
        recentSubmitGestureRef.current = {
          text,
          sessionId: sessionIdRef.current,
          at: Date.now(),
          isClaimed: Boolean(currentInput?.claim),
        }
      }

      function handleCompositionStart() {
        isComposingLocal = true
      }

      function handleCompositionEnd() {
        isComposingLocal = false
        composingUntil = performance.now() + SAFARI_COMPOSITION_GUARD_MS
      }

      function handleCardClick(event) {
        const target = event.target
        if (!(target instanceof Element)) return
        const btn = target.closest('button[aria-busy]')
        if (!(btn instanceof HTMLButtonElement) || btn.disabled) return
        const editorEl = cardEl.querySelector('[data-composer-input]')
        if (!isEditorActiveAndEditable(editorEl)) return
        captureRecentGesture()
      }

      function handleCut() {
        clearRecentGesture()
      }

      function handleKeyDown(event) {
        const editorEl = cardEl.querySelector('[data-composer-input]')
        if (!isEditorActiveAndEditable(editorEl)) return

        if (event.key === 'Backspace' || event.key === 'Delete' || event.key === 'Escape') {
          clearRecentGesture()
        }

        const imeActive = event.isComposing
          || event.keyCode === 229
          || isComposingLocal
          || performance.now() < composingUntil
          || editorEl.hasAttribute('data-composer-composing')

        // Capture Enter, Ctrl+Enter, and Meta+Enter submissions for fast synchronous
        // slash commands (matching DSH's `keymap.ts` submit gesture rules).
        const altGraph = typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')
        const isSubmitEnter = event.key === 'Enter'
          && !event.repeat
          && !event.shiftKey
          && !event.altKey
          && !altGraph
          && !(event.ctrlKey && event.metaKey)
        if (
          isSubmitEnter
          && !imeActive
          && cardEl.querySelector('[data-trigger-menu]') === null
          && !isPrimarySubmitBlocked()
        ) {
          captureRecentGesture()
          return
        }

        if (event.defaultPrevented) return
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (imeActive) return

        // Only act when this composer's editor holds keyboard focus.
        const active = document.activeElement
        if (!active || (active !== editorEl && !editorEl.contains(active))) {
          return
        }

        // Never interfere when `/` command menu or `@` reference menu is open.
        if (cardEl.querySelector('[data-trigger-menu]') !== null) {
          return
        }

        const currentInput = inputRef.current
        const actions = inputActionsRef.current
        if (!currentInput || !actions || typeof actions.setDraft !== 'function') return
        if (currentInput.phase !== 'plain') return

        const lineFlags = getSelectionLineFlags(editorEl)
        const hasStructured = hasComposerStructuredContent(currentInput, cardEl)

        let result
        if (event.key === 'ArrowUp') {
          const browsing = navRef.current.getState().browsing
          if (browsing && !lineFlags.valid) return
          result = navRef.current.stepUp({
            currentText: currentInput.draft,
            isOnFirstLine: browsing ? lineFlags.isOnFirstLine : true,
            hasStructuredContent: hasStructured,
          })
        } else {
          if (!navRef.current.getState().browsing) return
          if (!lineFlags.valid) return
          result = navRef.current.stepDown({
            isOnLastLine: lineFlags.isOnLastLine,
          })
        }

        if (!result.handled) return

        event.preventDefault()

        if (result.changed && typeof result.text === 'string') {
          const scrollEl = cardEl.querySelector('[data-input-scroll]')
          const expectedPrompt = result.text
          const preferStartIfTall = result.caretPreference === 'start-if-multiline'
          actions.setDraft(expectedPrompt)

          const isTall = hasMultipleVisualLines(editorEl, expectedPrompt)
          const triggerOffset = findTrailingTriggerOffsetInLastLine(expectedPrompt)
          let caretPos = 'end'
          let caretOffset = 0
          if (preferStartIfTall) {
            caretPos = isTall ? 'start' : 'end'
          }
          // Prevent DSH's `/` command or `@` reference popup from flashing and
          // stealing Up/Down. On multi-line entries navigated via ArrowDown, place
          // the caret on the LAST line right before the trailing trigger token so
          // the very next ArrowDown advances in one keypress instead of jumping to line 1.
          if (caretPos === 'end' && triggerOffset >= 0) {
            if (isTall) {
              caretPos = 'last-line-offset'
              caretOffset = triggerOffset
            } else {
              caretPos = 'start'
            }
          }

          placeCaret(editorEl, scrollEl, caretPos, caretOffset)

          if (postRenderRaf) cancelAnimationFrame(postRenderRaf)
          if (caretPos === 'end' && expectedPrompt.length > 0) {
            postRenderRaf = requestAnimationFrame(() => {
              postRenderRaf = 0
              const state = navRef.current.getState()
              if (!state.browsing || state.activePrompt !== expectedPrompt) return
              const openedTrigger = cardEl.querySelector('[data-trigger-menu]') !== null
              const wrappedTall = hasMultipleVisualLines(editorEl, expectedPrompt)
              if (preferStartIfTall && (openedTrigger || wrappedTall)) {
                placeCaret(editorEl, scrollEl, 'start')
              } else if (!preferStartIfTall && openedTrigger) {
                if (wrappedTall) {
                  placeCaret(editorEl, scrollEl, 'last-line-offset', triggerOffset >= 0 ? triggerOffset : 0)
                } else {
                  placeCaret(editorEl, scrollEl, 'start')
                }
              }
            })
          }
        }
      }

      cardEl.addEventListener('keydown', handleKeyDown, false)
      cardEl.addEventListener('compositionstart', handleCompositionStart, true)
      cardEl.addEventListener('compositionend', handleCompositionEnd, true)
      cardEl.addEventListener('click', handleCardClick, true)
      cardEl.addEventListener('cut', handleCut, true)
      return () => {
        if (postRenderRaf) cancelAnimationFrame(postRenderRaf)
        cardEl.removeEventListener('keydown', handleKeyDown, false)
        cardEl.removeEventListener('compositionstart', handleCompositionStart, true)
        cardEl.removeEventListener('compositionend', handleCompositionEnd, true)
        cardEl.removeEventListener('click', handleCardClick, true)
        cardEl.removeEventListener('cut', handleCut, true)
      }
    }, [])

    return h('div', {
      ref: anchorRef,
      style: { display: 'none' },
      'data-dsh-input-history': '',
    })
  }
}

return {
  inject: ['slots'],
  apply(ctx) {
    const sessionStore = createLocalSessionStore()
    if (typeof ctx.on === 'function') {
      ctx.on('command/executed', (sessionId, commandName, result) => {
        sessionStore.handleCommandExecuted(sessionId, commandName, result)
      })
    }
    const Controller = createComposerHistoryController(sessionStore)
    ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
      name: 'conversation.input.overlay',
      id: 'dsh-input-history-controller',
      order: 0,
    }, Controller))
  },
}
