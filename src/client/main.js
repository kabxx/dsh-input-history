/**
 * Browser client body for `@kabxx/dsh-input-history`.
 * Bundled by `scripts/build-client.mjs` with `src/shared/constants.js`,
 * `src/shared/history-nav.js`, and `locale/{en,zh}.json` into `dist/client.js`.
 *
 * Expects the following symbols in enclosing scope from the build wrapper:
 * - `React` (from `require('react')`)
 * - `PACKAGE_NAME`, `LOCALE_NAMESPACE`, `CLIENT_ENDPOINT`, `HISTORY_SCOPES`,
 *   `DEFAULT_CONFIG`, `MIN_MAX_ENTRIES`, `MAX_MAX_ENTRIES`,
 *   `normalizeMaxEntries`, `normalizeScope`
 * - `createHistoryNav`, `prependHistoryPrompt`, `extractSubmittedPrompt`,
 *   `mightOpenTriggerMenu`
 * - `LOCALE_EN`, `LOCALE_ZH`
 */

const h = React.createElement
const { useCallback, useEffect, useRef, useState } = React
const useLayoutEffectSafe = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : useEffect

const STYLE_ELEMENT_ID = 'dsh-input-history-styles'
const VISUAL_LINE_TOLERANCE_PX = 4
const FOCUS_REFRESH_COOLDOWN_MS = 400
const SAFARI_COMPOSITION_GUARD_MS = 10
const SYNC_CHANNEL_NAME = 'dsh-input-history-sync-v1'
const SYNC_STORAGE_KEY = 'dsh:input-history:sync:v1'
const MAX_CACHED_SCOPE_LISTS = 32

const PLUGIN_CSS = `
.dsh-ih-anchor {
  position: relative;
  display: block;
  width: 0;
  height: 0;
  pointer-events: none;
}

.dsh-ih-config {
  display: flex;
  flex-direction: column;
  gap: 20px;
  max-width: 100%;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 1.5;
}

.dsh-ih-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dsh-ih-section-divider {
  padding-top: 18px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}

.dsh-ih-heading {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsh-ih-hint {
  margin: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}

.dsh-ih-radio-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dsh-ih-radio-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-card-fill);
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}

@media (hover: hover) {
  .dsh-ih-radio-card:not([data-disabled="true"]):hover {
    background: var(--dsw-alias-card-fill-hover);
  }
}

.dsh-ih-radio-card[data-checked="true"] {
  border-color: var(--dsw-alias-border-selected);
  background: var(--dsw-alias-bg-module-platform);
}

.dsh-ih-radio-card[data-disabled="true"] {
  opacity: 0.55;
  cursor: not-allowed;
}

.dsh-ih-radio-card:has(:focus-visible) {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: var(--dsw-focus-ring-offset, 2px);
}

.dsh-ih-radio-input {
  margin: 3px 0 0;
  flex: 0 0 auto;
  accent-color: var(--dsw-alias-state-business-primary);
}

.dsh-ih-radio-input:focus-visible {
  outline: none;
}

.dsh-ih-radio-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.dsh-ih-radio-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.dsh-ih-radio-desc {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}

.dsh-ih-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.dsh-ih-row-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 220px;
  min-width: 0;
}

.dsh-ih-number {
  width: 96px;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm);
  border: 0.5px solid var(--dsw-alias-border-l4);
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  box-sizing: border-box;
}

@media (pointer: coarse) {
  .dsh-ih-number {
    font-size: 16px;
  }
}

.dsh-ih-number[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary);
}

.dsh-ih-number:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: var(--dsw-focus-ring-offset, 2px);
}

.dsh-ih-number:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

@media (prefers-reduced-motion: reduce) {
  .dsh-ih-radio-card,
  .dsh-ih-btn {
    transition: none;
  }
}

.dsh-ih-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.dsh-ih-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  padding: 0 14px;
  border-radius: var(--dsw-radius-sm);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-button-elevated-fill);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, opacity 120ms ease;
}

@media (hover: hover) {
  .dsh-ih-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsh-ih-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: var(--dsw-focus-ring-offset, 2px);
}

.dsh-ih-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.dsh-ih-btn-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
}

@media (hover: hover) {
  .dsh-ih-btn-primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover);
  }
}

.dsh-ih-btn-danger {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
}

@media (hover: hover) {
  .dsh-ih-btn-danger:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-danger);
  }
}

.dsh-ih-status {
  margin: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}

.dsh-ih-status[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary);
}

.dsh-ih-status[data-tone="success"] {
  color: var(--dsw-alias-state-success-primary);
}
`

function mountStyles() {
  if (typeof document === 'undefined') return () => {}
  let el = document.getElementById(STYLE_ELEMENT_ID)
  if (!el) {
    el = document.createElement('style')
    el.id = STYLE_ELEMENT_ID
    document.head.appendChild(el)
  }
  el.textContent = PLUGIN_CSS
  return () => {
    const current = document.getElementById(STYLE_ELEMENT_ID)
    if (current) current.remove()
  }
}

async function callHostApi(payload, signal) {
  const response = await fetch(CLIENT_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
  let data = null
  try {
    data = await response.json()
  } catch {
    data = null
  }
  if (!response.ok || !data || data.ok !== true) {
    const error = new Error(data?.error || `HTTP ${response.status}`)
    error.code = data?.code
    error.status = response.status
    throw error
  }
  return data
}

function resolveDeploymentScope() {
  try {
    const transportBase = typeof globalThis !== 'undefined'
      ? globalThis.__DSH_TRANSPORT__?.streamBaseUrl
      : undefined
    const base = (typeof transportBase === 'string' && transportBase.trim())
      ? transportBase.trim()
      : (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI)
        ? document.baseURI
        : (typeof window !== 'undefined' && typeof window.location?.href === 'string' && window.location.href)
          ? window.location.href
          : ''
    if (base) {
      const resolved = new URL(CLIENT_ENDPOINT, base)
      return `${resolved.origin}${resolved.pathname}`
    }
  } catch {
    // Fall through to default scope.
  }
  return 'default'
}

/**
 * Shared client-side coordination hub so config edits, history clears,
 * and newly submitted prompts stay in sync across all mounted composers
 * and browser tabs belonging to the SAME DSH deployment (origin + mount path).
 */
function createClientHub() {
  let config = { ...DEFAULT_CONFIG }
  let configVersion = 0
  let lastConfigTs = 0
  let totalStored = 0
  let epoch = 0
  let clearEpoch = 0
  let lastClearedAt = 0
  const deploymentScope = resolveDeploymentScope()
  const syncChannelName = `${SYNC_CHANNEL_NAME}:${deploymentScope}`
  const syncStorageKey = `${SYNC_STORAGE_KEY}:${deploymentScope}`
  const tabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const listeners = new Set()
  /** @type {Map<string, string[]>} */
  const cachedPrompts = new Map()
  /** @type {Set<Promise<any>>} */
  const pendingRecords = new Set()

  function scopeCacheKey(scope, sessionId, cwd) {
    if (scope === 'workspace') {
      const normCwd = normalizeWorkspacePath(cwd)
      return normCwd ? `workspace:${normCwd}` : (sessionId ? `session:${sessionId}` : '')
    }
    if (scope === 'session') return sessionId ? `session:${sessionId}` : ''
    return 'global'
  }

  function touchCachedList(key, list) {
    if (cachedPrompts.has(key)) {
      cachedPrompts.delete(key)
    }
    cachedPrompts.set(key, list)
    while (cachedPrompts.size > MAX_CACHED_SCOPE_LISTS) {
      const oldestKey = cachedPrompts.keys().next().value
      if (oldestKey === undefined) break
      cachedPrompts.delete(oldestKey)
    }
  }

  function prependToCachedLists(entry) {
    if (!entry || typeof entry.prompt !== 'string') return
    const maxEntries = config.maxEntries
    const globalList = cachedPrompts.get('global')
    if (globalList) {
      touchCachedList('global', prependHistoryPrompt(globalList, entry.prompt, maxEntries))
    }
    const normCwd = normalizeWorkspacePath(entry.cwd)
    if (normCwd) {
      const wsKey = `workspace:${normCwd}`
      const wsList = cachedPrompts.get(wsKey)
      if (wsList) {
        touchCachedList(wsKey, prependHistoryPrompt(wsList, entry.prompt, maxEntries))
      }
    }
    if (entry.sessionId) {
      const sKey = `session:${entry.sessionId}`
      const sList = cachedPrompts.get(sKey)
      if (sList) {
        touchCachedList(sKey, prependHistoryPrompt(sList, entry.prompt, maxEntries))
      }
    }
  }

  function emit(event) {
    for (const fn of listeners) {
      try {
        fn(event)
      } catch {
        // Isolate listener failures.
      }
    }
  }

  function advanceClearEpoch(nextClearEpoch) {
    if (typeof nextClearEpoch !== 'number' || !Number.isFinite(nextClearEpoch)) return false
    const normalized = Math.trunc(nextClearEpoch)
    if (normalized > clearEpoch) {
      clearEpoch = normalized
      // Any cached lists from an earlier clear epoch are superseded.
      cachedPrompts.clear()
      return true
    }
    return false
  }

  function isStaleConfigUpdate(nextConfigVersion, msgTs) {
    const incomingVer = typeof nextConfigVersion === 'number' && Number.isFinite(nextConfigVersion)
      ? Math.trunc(nextConfigVersion)
      : null
    const incomingTs = typeof msgTs === 'number' && Number.isFinite(msgTs)
      ? msgTs
      : null
    if (incomingVer !== null) {
      if (incomingVer < configVersion) return true
      if (incomingVer === configVersion && incomingTs !== null && lastConfigTs > 0 && incomingTs < lastConfigTs) {
        return true
      }
      return false
    }
    if (incomingTs !== null && lastConfigTs > 0 && incomingTs < lastConfigTs) {
      return true
    }
    return false
  }

  function recordConfigFreshness(nextConfigVersion, msgTs) {
    const incomingVer = typeof nextConfigVersion === 'number' && Number.isFinite(nextConfigVersion)
      ? Math.trunc(nextConfigVersion)
      : null
    const incomingTs = typeof msgTs === 'number' && Number.isFinite(msgTs)
      ? msgTs
      : null
    if (incomingVer !== null && incomingVer > configVersion) {
      configVersion = incomingVer
    }
    if (incomingTs !== null && incomingTs > lastConfigTs) {
      lastConfigTs = incomingTs
    }
  }

  function isStaleAfterClear(msg) {
    const msgClearEpoch = typeof msg.clearEpoch === 'number' && Number.isFinite(msg.clearEpoch)
      ? Math.trunc(msg.clearEpoch)
      : null
    if (msgClearEpoch !== null) {
      if (msgClearEpoch < clearEpoch) return true
      if (msgClearEpoch > clearEpoch) {
        advanceClearEpoch(msgClearEpoch)
        return false
      }
    }
    if (lastClearedAt > 0 && typeof msg.ts === 'number' && Number.isFinite(msg.ts) && msg.ts < lastClearedAt) {
      return true
    }
    return false
  }

  function applyRemoteMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.tabId === tabId) return
    if (msg.deploymentScope !== deploymentScope) return
    if (msg.type === 'recorded' && msg.entry && typeof msg.entry.prompt === 'string') {
      const prevClearEpoch = clearEpoch
      if (isStaleAfterClear(msg)) return
      const clearEpochAdvanced = clearEpoch > prevClearEpoch
      const normalizedEntry = {
        ...msg.entry,
        cwd: normalizeWorkspacePath(msg.entry.cwd),
      }
      prependToCachedLists(normalizedEntry)
      if (typeof msg.totalStored === 'number' && Number.isFinite(msg.totalStored)) {
        totalStored = msg.totalStored
      } else if (totalStored === 0) {
        totalStored = 1
      }
      emit({ type: 'recorded', entry: normalizedEntry, totalStored, clearEpoch, clearEpochAdvanced, remote: true })
    } else if (msg.type === 'stats' && typeof msg.totalStored === 'number' && Number.isFinite(msg.totalStored)) {
      if (isStaleAfterClear(msg)) return
      totalStored = msg.totalStored
      emit({ type: 'stats', totalStored, clearEpoch, remote: true })
    } else if (msg.type === 'sync-needed') {
      advanceClearEpoch(msg.clearEpoch)
      emit({ type: 'sync-needed', remote: true })
    } else if (msg.type === 'config' && msg.config) {
      if (isStaleConfigUpdate(msg.configVersion, msg.ts)) return
      recordConfigFreshness(msg.configVersion, msg.ts)
      const remoteClearEpoch = typeof msg.clearEpoch === 'number' && Number.isFinite(msg.clearEpoch)
        ? Math.trunc(msg.clearEpoch)
        : null
      const staleClear = (remoteClearEpoch !== null && remoteClearEpoch < clearEpoch)
        || (remoteClearEpoch === null && lastClearedAt > 0 && typeof msg.ts === 'number' && Number.isFinite(msg.ts) && msg.ts < lastClearedAt)
      if (!staleClear) {
        advanceClearEpoch(msg.clearEpoch)
      }
      config = {
        scope: normalizeScope(msg.config.scope, config.scope),
        maxEntries: normalizeMaxEntries(msg.config.maxEntries, config.maxEntries),
      }
      const freshTotalStored = !staleClear && typeof msg.totalStored === 'number' && Number.isFinite(msg.totalStored)
        ? msg.totalStored
        : undefined
      if (freshTotalStored !== undefined) {
        totalStored = freshTotalStored
      }
      cachedPrompts.clear()
      epoch += 1
      emit({
        type: 'config',
        config,
        configVersion,
        ...(freshTotalStored !== undefined ? { totalStored: freshTotalStored } : {}),
        epoch,
        clearEpoch,
        remote: true,
      })
    } else if (msg.type === 'cleared') {
      const remoteEpoch = typeof msg.clearEpoch === 'number' && Number.isFinite(msg.clearEpoch)
        ? Math.trunc(msg.clearEpoch)
        : null
      const remoteClearedAt = typeof msg.clearedAt === 'number' && Number.isFinite(msg.clearedAt)
        ? msg.clearedAt
        : (typeof msg.ts === 'number' && Number.isFinite(msg.ts) ? msg.ts : null)
      if (remoteEpoch !== null) {
        // Reject delayed clear broadcasts from an older or already-superseded
        // epoch so newer post-clear history is never wiped locally.
        if (remoteEpoch <= clearEpoch) return
        clearEpoch = remoteEpoch
      } else {
        if (lastClearedAt > 0 && remoteClearedAt !== null && remoteClearedAt < lastClearedAt) {
          return
        }
        clearEpoch += 1
      }
      lastClearedAt = Math.max(lastClearedAt, remoteClearedAt ?? Date.now())
      totalStored = 0
      epoch += 1
      cachedPrompts.clear()
      emit({ type: 'cleared', epoch, clearEpoch, remote: true })
    }
  }

  function getSafeLocalStorage() {
    if (typeof window === 'undefined') return null
    try {
      return window.localStorage || null
    } catch {
      // Browser privacy/sandbox policies throw SecurityError on the getter itself.
      return null
    }
  }

  function clearSyncStorageKey() {
    const storage = getSafeLocalStorage()
    if (!storage) return
    try {
      storage.removeItem(syncStorageKey)
      storage.removeItem(SYNC_STORAGE_KEY)
    } catch {
      // Ignore private mode / storage restrictions.
    }
  }

  let broadcastChannel = null
  try {
    if (typeof BroadcastChannel === 'function') {
      broadcastChannel = new BroadcastChannel(syncChannelName)
      broadcastChannel.onmessage = (event) => {
        applyRemoteMessage(event?.data)
      }
    }
  } catch {
    broadcastChannel = null
  }

  let storageListener = null
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    storageListener = (event) => {
      if (!event || event.key !== syncStorageKey || typeof event.newValue !== 'string') return
      try {
        applyRemoteMessage(JSON.parse(event.newValue))
      } catch {
        // Ignore malformed cross-tab payloads.
      }
    }
    window.addEventListener('storage', storageListener)
  }

  function broadcast(payload) {
    const envelope = {
      ...payload,
      deploymentScope,
      tabId,
      ts: typeof payload.ts === 'number' && Number.isFinite(payload.ts) ? payload.ts : Date.now(),
    }
    if (broadcastChannel) {
      try {
        broadcastChannel.postMessage(envelope)
        return
      } catch {
        // Fall through to localStorage fallback.
      }
    }
    const storage = getSafeLocalStorage()
    if (!storage) return
    try {
      // Immediately remove after setItem: sibling tabs still receive the
      // `storage` event while zero prompt plaintext remains in localStorage.
      storage.setItem(syncStorageKey, JSON.stringify(envelope))
      storage.removeItem(syncStorageKey)
    } catch {
      // Ignore storage quota / private mode restrictions.
    }
  }

  return {
    getDeploymentScope() {
      return deploymentScope
    },
    getConfig() {
      return config
    },
    getTotalStored() {
      return totalStored
    },
    getEpoch() {
      return epoch
    },
    getClearEpoch() {
      return clearEpoch
    },
    getCachedPrompts(sessionId, cwd) {
      const key = scopeCacheKey(config.scope, sessionId, cwd)
      if (!key) return []
      const list = cachedPrompts.get(key)
      if (!Array.isArray(list)) return []
      cachedPrompts.delete(key)
      cachedPrompts.set(key, list)
      return [...list]
    },
    setCachedPrompts(scope, sessionId, cwd, prompts, expectedEpoch) {
      if (expectedEpoch !== undefined && expectedEpoch !== epoch) return
      const key = scopeCacheKey(scope, sessionId, cwd)
      if (!key || !Array.isArray(prompts)) return
      if (prompts.length === 0) {
        cachedPrompts.delete(key)
        return
      }
      touchCachedList(key, [...prompts])
    },
    clearCache() {
      cachedPrompts.clear()
    },
    trackPendingRecord(promise) {
      if (!promise || typeof promise.then !== 'function') return promise
      pendingRecords.add(promise)
      const cleanup = () => {
        pendingRecords.delete(promise)
      }
      promise.then(cleanup, cleanup)
      return promise
    },
    async awaitPendingRecords() {
      if (pendingRecords.size === 0) return
      await Promise.allSettled(Array.from(pendingRecords))
    },
    isStaleConfigVersion(nextConfigVersion) {
      return isStaleConfigUpdate(nextConfigVersion, null)
    },
    syncQuiet(nextConfig, nextTotalStored, nextClearEpoch, nextConfigVersion) {
      const staleClear = typeof nextClearEpoch === 'number' && Number.isFinite(nextClearEpoch)
        && Math.trunc(nextClearEpoch) < clearEpoch
      advanceClearEpoch(nextClearEpoch)
      if (nextConfig && typeof nextConfig === 'object' && !isStaleConfigUpdate(nextConfigVersion, null)) {
        recordConfigFreshness(nextConfigVersion, null)
        const nextScope = normalizeScope(nextConfig.scope, config.scope)
        const nextMaxEntries = normalizeMaxEntries(nextConfig.maxEntries, config.maxEntries)
        if (nextScope !== config.scope || nextMaxEntries < config.maxEntries) {
          cachedPrompts.clear()
        }
        config = {
          scope: nextScope,
          maxEntries: nextMaxEntries,
        }
      }
      if (!staleClear && typeof nextTotalStored === 'number' && Number.isFinite(nextTotalStored) && nextTotalStored !== totalStored) {
        totalStored = nextTotalStored
        emit({ type: 'stats', totalStored, clearEpoch })
      }
    },
    setConfig(nextConfig, nextTotalStored, nextClearEpoch, nextConfigVersion) {
      if (isStaleConfigUpdate(nextConfigVersion, null)) return false
      const now = Date.now()
      const parsedClearEpoch = typeof nextClearEpoch === 'number' && Number.isFinite(nextClearEpoch)
        ? Math.trunc(nextClearEpoch)
        : null
      const staleClear = parsedClearEpoch !== null && parsedClearEpoch < clearEpoch
      if (!staleClear) {
        advanceClearEpoch(nextClearEpoch)
      }
      recordConfigFreshness(nextConfigVersion, now)
      if (nextConfig && typeof nextConfig === 'object') {
        config = {
          scope: normalizeScope(nextConfig.scope, config.scope),
          maxEntries: normalizeMaxEntries(nextConfig.maxEntries, config.maxEntries),
        }
      }
      const freshTotalStored = !staleClear
        && typeof nextTotalStored === 'number'
        && Number.isFinite(nextTotalStored)
        ? nextTotalStored
        : undefined
      if (freshTotalStored !== undefined) {
        totalStored = freshTotalStored
      }
      cachedPrompts.clear()
      epoch += 1
      const effectiveVer = configVersion > 0 ? configVersion : undefined
      emit({
        type: 'config',
        config,
        configVersion: effectiveVer,
        ...(freshTotalStored !== undefined ? { totalStored: freshTotalStored } : {}),
        epoch,
        clearEpoch,
      })
      broadcast({
        type: 'config',
        config,
        configVersion: effectiveVer,
        ...(freshTotalStored !== undefined ? { totalStored: freshTotalStored } : {}),
        clearEpoch,
        ts: now,
      })
      return true
    },
    notifyRecordedLocal(entry) {
      const normalizedEntry = {
        ...entry,
        cwd: normalizeWorkspacePath(entry?.cwd),
      }
      prependToCachedLists(normalizedEntry)
      if (totalStored === 0) {
        totalStored = 1
      }
      emit({ type: 'recorded', entry: normalizedEntry, totalStored, clearEpoch })
    },
    broadcastRecorded(entry, nextTotalStored, nextClearEpoch) {
      const normalizedEntry = {
        ...entry,
        cwd: normalizeWorkspacePath(entry?.cwd),
      }
      const effectiveClearEpoch = typeof nextClearEpoch === 'number' && Number.isFinite(nextClearEpoch)
        ? Math.trunc(nextClearEpoch)
        : clearEpoch
      broadcast({
        type: 'recorded',
        entry: normalizedEntry,
        ...(typeof nextTotalStored === 'number' && Number.isFinite(nextTotalStored) ? { totalStored: nextTotalStored } : {}),
        clearEpoch: effectiveClearEpoch,
      })
    },
    emitLocalSyncNeeded() {
      emit({ type: 'sync-needed', clearEpoch })
    },
    notifyTotalStored(nextTotalStored, nextClearEpoch) {
      if (typeof nextClearEpoch === 'number' && Number.isFinite(nextClearEpoch) && Math.trunc(nextClearEpoch) < clearEpoch) {
        return
      }
      advanceClearEpoch(nextClearEpoch)
      if (typeof nextTotalStored !== 'number' || !Number.isFinite(nextTotalStored)) return
      totalStored = nextTotalStored
      emit({ type: 'stats', totalStored, clearEpoch })
      broadcast({ type: 'stats', totalStored, clearEpoch })
    },
    notifySyncNeeded() {
      emit({ type: 'sync-needed', clearEpoch })
      broadcast({ type: 'sync-needed', clearEpoch })
    },
    notifyCleared(nextClearEpoch) {
      const now = Date.now()
      const hasFiniteEpoch = typeof nextClearEpoch === 'number' && Number.isFinite(nextClearEpoch)
      if (hasFiniteEpoch) {
        const parsed = Math.trunc(nextClearEpoch)
        // Reject delayed or already-applied clear responses so an older HTTP
        // response can never push client `clearEpoch` ahead of Host or wipe
        // prompts recorded in a newer epoch.
        if (parsed <= clearEpoch) return false
        clearEpoch = parsed
      } else {
        clearEpoch += 1
      }
      lastClearedAt = Math.max(lastClearedAt, now)
      totalStored = 0
      epoch += 1
      cachedPrompts.clear()
      emit({ type: 'cleared', epoch, clearEpoch })
      broadcast({ type: 'cleared', clearEpoch, clearedAt: lastClearedAt })
      clearSyncStorageKey()
      return true
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    dispose() {
      if (broadcastChannel) {
        try {
          broadcastChannel.close()
        } catch {
          // Ignore close errors.
        }
        broadcastChannel = null
      }
      if (storageListener && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('storage', storageListener)
        storageListener = null
      }
    },
  }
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

function formatMessage(template, params) {
  if (typeof template !== 'string') return ''
  return template.replace(/\{(\w+)\}/g, (_, key) => (key in params ? String(params[key]) : `{${key}}`))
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

/* -------------------------------------------------------------------------- */
/*  Composer overlay controller: invisible keyboard & history sync            */
/* -------------------------------------------------------------------------- */

function createComposerHistoryController(hub) {
  return function ComposerHistoryController(props) {
    const { sessionId, useInput, inputActions, useSession, useSessions, useProjection } = props
    const anchorRef = useRef(null)
    const navRef = useRef(null)
    const input = typeof useInput === 'function' ? useInput(s => s) : undefined
    const isSubagent = typeof useSession === 'function' ? Boolean(useSession(s => s?.subagent != null)) : false
    const pendingSubmissionCount = typeof useSession === 'function'
      ? Number(useSession(s => (Array.isArray(s?.pendingSubmissions) ? s.pendingSubmissions.length : 0)) ?? 0)
      : 0
    const sessionRunning = typeof useSession === 'function' ? Boolean(useSession(s => s?.running)) : false
    const projectedCwd = typeof useProjection === 'function' ? useProjection('workingDirectory') : undefined
    const inboxProjection = typeof useProjection === 'function' ? useProjection('inbox') : undefined
    const headerCwd = typeof useSessions === 'function'
      ? useSessions(s => (sessionId ? s?.byId?.[sessionId]?.cwd ?? '' : ''))
      : ''
    const sessionUpdatedAt = typeof useSessions === 'function'
      ? Number(useSessions(s => (sessionId ? s?.byId?.[sessionId]?.updatedAt ?? 0 : 0)) ?? 0)
      : 0
    const cwd = (typeof projectedCwd === 'string' && projectedCwd.trim())
      ? projectedCwd.trim()
      : (typeof headerCwd === 'string' ? headerCwd.trim() : '')
    const normalizedCwd = normalizeWorkspacePath(cwd)

    const inboxNextTurn = Array.isArray(inboxProjection?.['next-turn'])
      ? inboxProjection['next-turn']
      : (Array.isArray(input?.queue) ? input.queue : [])
    const inboxNextStep = Array.isArray(inboxProjection?.['next-step']) ? inboxProjection['next-step'] : []
    const queuedCount = inboxNextTurn.length + inboxNextStep.length

    if (navRef.current === null) {
      navRef.current = createHistoryNav(hub.getCachedPrompts(sessionId || '', normalizedCwd))
    }

    const inputRef = useRef(input)
    inputRef.current = input
    const inputActionsRef = useRef(inputActions)
    inputActionsRef.current = inputActions
    const sessionIdRef = useRef(sessionId || '')
    sessionIdRef.current = sessionId || ''
    const cwdRef = useRef(cwd)
    cwdRef.current = cwd
    const canonicalCwdRef = useRef(normalizedCwd)
    const isSubagentRef = useRef(isSubagent)
    isSubagentRef.current = isSubagent

    const lastRefreshRef = useRef(0)
    const fetchSeqRef = useRef(0)
    const fetchAbortRef = useRef(null)
    // Snapshot of the currently committed session + input + actions updated in
    // `useLayoutEffectSafe`, so session-switch / unmount cleanups always inspect
    // the outgoing session BEFORE `DefaultConversationViews` unbinds draft persistence.
    const boundSessionRef = useRef({
      sessionId: sessionId || '',
      input,
      actions: inputActions,
    })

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

    useLayoutEffectSafe(() => {
      boundSessionRef.current = {
        sessionId: sessionId || '',
        input,
        actions: inputActions,
      }
    }, [sessionId, input, inputActions])

    useLayoutEffectSafe(() => () => {
      // Runs before React's `useEffect` cleanups (including `DefaultConversationViews`'s
      // `unbindDraftPersistence`), so peeking via ArrowUp never leaves an untouched
      // recalled prompt persisted in DSH's session draft across session switches or
      // Settings navigation. Keyed ONLY on `sessionId` (not `inputActions`) so a
      // non-memoized prop identity change within the same session never wipes recall.
      restoreUntouchedRecall(boundSessionRef.current)
    }, [sessionId, restoreUntouchedRecall])

    const invalidateInFlightList = useCallback(() => {
      fetchSeqRef.current += 1
      if (fetchAbortRef.current) {
        fetchAbortRef.current.abort()
        fetchAbortRef.current = null
      }
    }, [])

    useEffect(() => () => {
      invalidateInFlightList()
    }, [invalidateInFlightList])

    const refreshHistory = useCallback(async (force = false) => {
      const now = Date.now()
      if (!force && now - lastRefreshRef.current < FOCUS_REFRESH_COOLDOWN_MS) return
      lastRefreshRef.current = now
      invalidateInFlightList()
      const seq = fetchSeqRef.current
      const controller = new AbortController()
      fetchAbortRef.current = controller
      const reqEpoch = hub.getEpoch()
      try {
        await hub.awaitPendingRecords()
        if (seq !== fetchSeqRef.current || controller.signal.aborted || reqEpoch !== hub.getEpoch()) return
        const reqSessionId = sessionIdRef.current
        const reqCwd = cwdRef.current
        const data = await callHostApi({
          action: 'list',
          sessionId: reqSessionId,
          cwd: reqCwd,
        }, controller.signal)
        if (seq !== fetchSeqRef.current || controller.signal.aborted || reqEpoch !== hub.getEpoch()) return
        const respClearEpoch = typeof data.clearEpoch === 'number' && Number.isFinite(data.clearEpoch)
          ? Math.trunc(data.clearEpoch)
          : null
        if (respClearEpoch !== null && respClearEpoch < hub.getClearEpoch()) return
        if (data.config && hub.isStaleConfigVersion(data.configVersion)) return
        if (data.config) {
          const prevScope = hub.getConfig().scope
          hub.syncQuiet(data.config, data.totalStored, data.clearEpoch, data.configVersion)
          if (data.config.scope && data.config.scope !== prevScope) {
            restoreUntouchedRecall()
            navRef.current.reset()
          }
        } else if (typeof data.clearEpoch === 'number') {
          hub.syncQuiet(null, data.totalStored, data.clearEpoch)
        }
        const resolvedCwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : normalizeWorkspacePath(reqCwd)
        if (resolvedCwd) {
          canonicalCwdRef.current = resolvedCwd
        }
        const prompts = Array.isArray(data.prompts) ? data.prompts : []
        const effectiveScope = data.config?.scope ?? hub.getConfig().scope
        hub.setCachedPrompts(effectiveScope, reqSessionId, resolvedCwd || reqCwd, prompts, reqEpoch)
        navRef.current.setHistory(prompts)
      } catch {
        // Keep current local history silently if Host is transiently unreachable or aborted.
      } finally {
        if (fetchAbortRef.current === controller) {
          fetchAbortRef.current = null
        }
      }
    }, [invalidateInFlightList, restoreUntouchedRecall])

    // Track submission lifecycle & manual edits via InputState.
    const prevSessionIdRef = useRef(sessionId || '')
    const prevPhaseRef = useRef(input?.phase ?? 'plain')
    const lastEditablePromptRef = useRef('')
    const lastEditableMetaRef = useRef({ hasQuote: false, hasOccurrences: false })
    const pendingSubmitRef = useRef(null)
    const recentSubmitGestureRef = useRef({
      text: '',
      sessionId: '',
      cwd: '',
      at: 0,
      hasQuote: false,
      hasOccurrences: false,
      isClaimed: false,
    })
    const deferredSyncTimerRef = useRef(0)
    const deferredSyncArmedRef = useRef(false)
    const prevActivityRef = useRef({
      sessionId: sessionId || '',
      pendingSubmissionCount,
      queuedCount,
      sessionRunning,
      sessionUpdatedAt,
    })

    const cancelDeferredSync = useCallback(() => {
      if (deferredSyncTimerRef.current) {
        clearTimeout(deferredSyncTimerRef.current)
        deferredSyncTimerRef.current = 0
      }
    }, [])

    useEffect(() => () => {
      cancelDeferredSync()
      deferredSyncArmedRef.current = false
    }, [cancelDeferredSync])

    const scheduleDeferredHostSync = useCallback(() => {
      cancelDeferredSync()
      deferredSyncArmedRef.current = true
      hub.clearCache()
      void refreshHistory(true)
      hub.notifySyncNeeded()
      deferredSyncTimerRef.current = setTimeout(() => {
        deferredSyncTimerRef.current = 0
        void refreshHistory(true)
        hub.notifySyncNeeded()
      }, 250)
    }, [cancelDeferredSync, refreshHistory])

    // Reactively refresh when queued or pending submissions drain into durable
    // Host `user/message` events (e.g. a quoted message queued while running
    // that commits seconds or minutes later, long after the 250ms retry).
    useEffect(() => {
      const sid = sessionId || ''
      const prev = prevActivityRef.current
      prevActivityRef.current = {
        sessionId: sid,
        pendingSubmissionCount,
        queuedCount,
        sessionRunning,
        sessionUpdatedAt,
      }
      if (prev.sessionId !== sid || isSubagentRef.current) return

      const pendingDrained = pendingSubmissionCount < prev.pendingSubmissionCount
      const queueDrained = queuedCount < prev.queuedCount
      const runStopped = prev.sessionRunning && !sessionRunning
      const updatedAdvanced = deferredSyncArmedRef.current && sessionUpdatedAt > prev.sessionUpdatedAt

      if (pendingDrained || queueDrained || runStopped || updatedAdvanced) {
        const wasArmed = deferredSyncArmedRef.current
        if (wasArmed && pendingSubmissionCount === 0 && queuedCount === 0 && !sessionRunning) {
          deferredSyncArmedRef.current = false
        }
        hub.clearCache()
        void refreshHistory(true)
        if (wasArmed || queueDrained) {
          hub.notifySyncNeeded()
          cancelDeferredSync()
          deferredSyncTimerRef.current = setTimeout(() => {
            deferredSyncTimerRef.current = 0
            void refreshHistory(true)
            hub.notifySyncNeeded()
          }, 200)
        }
      }
    }, [sessionId, pendingSubmissionCount, queuedCount, sessionRunning, sessionUpdatedAt, cancelDeferredSync, refreshHistory])

    // Initial load & reload on sessionId / cwd change.
    useEffect(() => {
      const nextSid = sessionId || ''
      const sessionChanged = prevSessionIdRef.current !== nextSid
      canonicalCwdRef.current = normalizedCwd
      if (sessionChanged) {
        prevSessionIdRef.current = nextSid
        prevPhaseRef.current = inputRef.current?.phase ?? 'plain'
        lastEditablePromptRef.current = ''
        lastEditableMetaRef.current = { hasQuote: false, hasOccurrences: false }
        pendingSubmitRef.current = null
        deferredSyncArmedRef.current = false
        recentSubmitGestureRef.current = {
          text: '',
          sessionId: '',
          cwd: '',
          at: 0,
          hasQuote: false,
          hasOccurrences: false,
          isClaimed: false,
        }
      }
      cancelDeferredSync()
      invalidateInFlightList()
      if (!sessionChanged) {
        // Working directory changed within the active session: only workspace
        // scope switches the backing history list. Restore any untouched recall
        // before resetting navigation so recalled text is never stranded.
        if (hub.getConfig().scope === 'workspace') {
          restoreUntouchedRecall()
          navRef.current.reset()
          navRef.current.setHistory(hub.getCachedPrompts(nextSid, normalizedCwd))
        }
      } else {
        navRef.current.reset()
        navRef.current.setHistory(hub.getCachedPrompts(nextSid, normalizedCwd))
      }
      void refreshHistory(true)
    }, [sessionId, cwd, normalizedCwd, cancelDeferredSync, invalidateInFlightList, refreshHistory, restoreUntouchedRecall])

    // Subscribe to hub events (config changes, clear history, sibling/cross-tab submissions).
    useEffect(() => hub.subscribe((event) => {
      if (event.type === 'config') {
        cancelDeferredSync()
        deferredSyncArmedRef.current = false
        invalidateInFlightList()
        restoreUntouchedRecall()
        navRef.current.reset()
        navRef.current.setHistory(hub.getCachedPrompts(sessionIdRef.current, canonicalCwdRef.current || cwdRef.current))
        void refreshHistory(true)
      } else if (event.type === 'cleared') {
        cancelDeferredSync()
        deferredSyncArmedRef.current = false
        invalidateInFlightList()
        restoreUntouchedRecall()
        navRef.current.setHistory([])
        navRef.current.reset()
      } else if (event.type === 'sync-needed') {
        // `nav.setHistory` preserves active browsing position safely without
        // disturbing composer text, so sync even while browsing.
        void refreshHistory(true)
      } else if (event.type === 'recorded') {
        if (fetchAbortRef.current || event.clearEpochAdvanced) {
          void refreshHistory(true)
        }
        const liveScope = hub.getConfig().scope
        const { entry } = event
        const entryCwd = normalizeWorkspacePath(entry?.cwd)
        const localCwd = canonicalCwdRef.current || normalizeWorkspacePath(cwdRef.current)
        const matches = liveScope === 'global'
          || (liveScope === 'workspace' && entryCwd !== '' && entryCwd === localCwd)
          || (liveScope === 'session' && entry.sessionId && entry.sessionId === sessionIdRef.current)
        if (event.clearEpochAdvanced) {
          restoreUntouchedRecall()
          navRef.current.setHistory(matches ? [entry.prompt] : [])
          navRef.current.reset()
        } else if (matches) {
          if (navRef.current.getState().browsing) {
            // Update backing history in place without moving the editor caret;
            // exiting to empty draft and pressing ArrowUp immediately surfaces the new prompt.
            navRef.current.insertBackground(entry.prompt, hub.getConfig().maxEntries)
          } else {
            navRef.current.recordLocal(entry.prompt, hub.getConfig().maxEntries)
          }
        }
      }
    }), [cancelDeferredSync, invalidateInFlightList, refreshHistory, restoreUntouchedRecall])

    // Gently refresh on window focus / tab visibility when idle (picks up CLI or other-tab submissions),
    // and clear untouched ArrowUp peeks before tab unload/reload so DSH's draft storage stays clean.
    useEffect(() => {
      function onWindowVisible() {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        if (!navRef.current.getState().browsing) {
          void refreshHistory(false)
        }
      }
      function onPageLeave() {
        restoreUntouchedRecall(boundSessionRef.current)
      }
      window.addEventListener('focus', onWindowVisible)
      document.addEventListener('visibilitychange', onWindowVisible)
      window.addEventListener('pagehide', onPageLeave)
      window.addEventListener('beforeunload', onPageLeave)
      return () => {
        window.removeEventListener('focus', onWindowVisible)
        document.removeEventListener('visibilitychange', onWindowVisible)
        window.removeEventListener('pagehide', onPageLeave)
        window.removeEventListener('beforeunload', onPageLeave)
      }
    }, [refreshHistory, restoreUntouchedRecall])

    const commitSubmittedPrompt = useCallback((submitted, meta) => {
      if (!submitted || isSubagentRef.current) return
      const normalized = normalizePrompt(submitted)
      if (normalized === null) return
      const sid = meta?.sessionId ?? sessionIdRef.current
      const rawCwd = meta?.cwd ?? cwdRef.current
      const optimisticCwd = canonicalCwdRef.current || normalizeWorkspacePath(rawCwd)
      const maxEntries = hub.getConfig().maxEntries
      const startClearEpoch = hub.getClearEpoch()
      const prevPrompts = navRef.current.getHistory()
      navRef.current.recordLocal(normalized, maxEntries)
      let failed = false
      let recordData = null
      const recordPromise = callHostApi({
        action: 'record',
        prompt: normalized,
        sessionId: sid,
        cwd: rawCwd,
      }).then((data) => {
        recordData = data
      }).catch(() => {
        failed = true
      })
      hub.trackPendingRecord(recordPromise)
      // Update same-tab state immediately for zero-latency local UX, but defer
      // cross-tab `recorded` broadcasts until the Host confirms persistence so
      // sibling tabs never display prompts from failed/rejected writes.
      hub.notifyRecordedLocal({ prompt: normalized, sessionId: sid, cwd: optimisticCwd })
      recordPromise.then(() => {
        const responseClearEpoch = typeof recordData?.clearEpoch === 'number' && Number.isFinite(recordData.clearEpoch)
          ? Math.trunc(recordData.clearEpoch)
          : null
        const rejectedByHost = recordData !== null
          && recordData.recorded === false
          && !recordData.deduplicated
        if (failed || recordData?.staleAfterClear || rejectedByHost) {
          if (responseClearEpoch !== null) {
            hub.syncQuiet(null, recordData.totalStored, responseClearEpoch)
          }
          if (!recordData?.staleAfterClear && hub.getClearEpoch() === startClearEpoch && sessionIdRef.current === sid) {
            navRef.current.setHistory(prevPrompts)
          }
          hub.clearCache()
          hub.emitLocalSyncNeeded()
          void refreshHistory(true)
          return
        }
        // Reject delayed pre-clear HTTP 200 responses that resolved after a
        // newer clear epoch was already applied locally or from another tab.
        const staleResponse = responseClearEpoch !== null
          ? responseClearEpoch < hub.getClearEpoch()
          : hub.getClearEpoch() > startClearEpoch
        if (staleResponse) {
          return
        }
        const advancedClearEpoch = responseClearEpoch !== null
          && responseClearEpoch > hub.getClearEpoch()
        if (advancedClearEpoch) {
          hub.syncQuiet(null, recordData.totalStored, responseClearEpoch)
        }
        const resolvedCwd = (typeof recordData?.cwd === 'string' && recordData.cwd)
          ? recordData.cwd
          : optimisticCwd
        if (resolvedCwd !== optimisticCwd) {
          canonicalCwdRef.current = resolvedCwd
          hub.notifyRecordedLocal({ prompt: normalized, sessionId: sid, cwd: resolvedCwd })
        }
        hub.broadcastRecorded(
          { prompt: normalized, sessionId: sid, cwd: resolvedCwd },
          recordData?.totalStored,
          responseClearEpoch ?? hub.getClearEpoch(),
        )
        if (advancedClearEpoch) {
          hub.notifySyncNeeded()
        }
        if (typeof recordData?.totalStored === 'number') {
          hub.notifyTotalStored(recordData.totalStored, responseClearEpoch ?? undefined)
        }
      })
    }, [refreshHistory])

    useEffect(() => {
      if (!input) return
      const cardEl = anchorRef.current && typeof anchorRef.current.closest === 'function'
        ? anchorRef.current.closest('[data-composer-card]')
        : null
      const prevPhase = prevPhaseRef.current
      const nextPhase = input.phase
      prevPhaseRef.current = nextPhase

      const isSubmittingPhase = nextPhase === 'adjudicating' || nextPhase === 'submitting' || nextPhase === 'sending'
      const wasEditablePhase = prevPhase === 'plain' || prevPhase === 'claimed'
      const currentPromptText = extractSubmittedPrompt(input)
      const hasQuoteNow = hasCardQuoteNode(cardEl)
      const hasOccurrencesNow = Array.isArray(input.occurrences) && input.occurrences.length > 0

      if (wasEditablePhase && isSubmittingPhase) {
        const candidate = currentPromptText || lastEditablePromptRef.current
        if (candidate) {
          pendingSubmitRef.current = {
            text: candidate,
            sessionId: sessionIdRef.current,
            cwd: cwdRef.current,
            viaSending: nextPhase === 'sending',
            viaSubmitting: nextPhase === 'submitting',
            hasQuote: hasQuoteNow || lastEditableMetaRef.current.hasQuote,
            hasOccurrences: hasOccurrencesNow || lastEditableMetaRef.current.hasOccurrences,
          }
        }
      } else if (pendingSubmitRef.current && isSubmittingPhase) {
        if (nextPhase === 'sending') pendingSubmitRef.current.viaSending = true
        if (nextPhase === 'submitting') pendingSubmitRef.current.viaSubmitting = true
        if (hasQuoteNow) pendingSubmitRef.current.hasQuote = true
        if (hasOccurrencesNow) pendingSubmitRef.current.hasOccurrences = true
      }

      if (nextPhase === 'plain' && input.draft === '' && !input.claim) {
        if (pendingSubmitRef.current) {
          const pending = pendingSubmitRef.current
          pendingSubmitRef.current = null
          lastEditablePromptRef.current = ''
          lastEditableMetaRef.current = { hasQuote: false, hasOccurrences: false }
          recentSubmitGestureRef.current = {
            text: '',
            sessionId: '',
            cwd: '',
            at: 0,
            hasQuote: false,
            hasOccurrences: false,
            isClaimed: false,
          }
          // All ordinary prompt submissions (`viaSending`, whether plain, quoted,
          // carrying `@ref` chips, idle, queued, or steered) are captured
          // authoritatively by the Host on `agent/inbox/spliced` (at submission
          // time) and deduplicated against the later `user/message` by `messageId`.
          // Only slash commands (which may execute client-side without emitting
          // durable `user/message` events) call `POST action: 'record'`.
          const isSlashCommand = pending.viaSubmitting
            || (!pending.viaSending && pending.text.trimStart().startsWith('/'))
          if (!isSlashCommand) {
            if (!isSubagentRef.current) scheduleDeferredHostSync()
          } else {
            commitSubmittedPrompt(pending.text, { sessionId: pending.sessionId, cwd: pending.cwd })
          }
          return
        }
        // Fallback for fast synchronous slash commands where React batches
        // plain -> adjudicating -> plain into a single render.
        const recent = recentSubmitGestureRef.current
        if (recent.text && recent.sessionId === sessionIdRef.current && Date.now() - recent.at <= 600) {
          recentSubmitGestureRef.current = {
            text: '',
            sessionId: '',
            cwd: '',
            at: 0,
            hasQuote: false,
            hasOccurrences: false,
            isClaimed: false,
          }
          lastEditablePromptRef.current = ''
          lastEditableMetaRef.current = { hasQuote: false, hasOccurrences: false }
          const isSlashCommand = recent.isClaimed || recent.text.trimStart().startsWith('/')
          if (!isSlashCommand) {
            if (!isSubagentRef.current) scheduleDeferredHostSync()
          } else {
            commitSubmittedPrompt(recent.text, { sessionId: recent.sessionId, cwd: recent.cwd })
          }
          return
        }
      }

      if ((nextPhase === 'plain' || nextPhase === 'claimed') && currentPromptText) {
        lastEditablePromptRef.current = currentPromptText
        lastEditableMetaRef.current = { hasQuote: hasQuoteNow, hasOccurrences: hasOccurrencesNow }
      } else if (nextPhase === 'plain' && input.draft === '' && !input.claim) {
        lastEditablePromptRef.current = ''
        lastEditableMetaRef.current = { hasQuote: false, hasOccurrences: false }
      }

      if (nextPhase === 'plain' && input.draft !== '' && pendingSubmitRef.current && !isSubmittingPhase) {
        pendingSubmitRef.current = null
      }

      const hasStructured = hasComposerStructuredContent(input, cardEl)
      navRef.current.observeComposer({
        draft: input.draft,
        phase: input.phase,
        hasStructuredContent: hasStructured,
      })
    }, [input, commitSubmittedPrompt, scheduleDeferredHostSync])

    // Attach bubble-phase keyboard, composition, and submit-click listeners to our owning card.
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
        recentSubmitGestureRef.current = {
          text: '',
          sessionId: '',
          cwd: '',
          at: 0,
          hasQuote: false,
          hasOccurrences: false,
          isClaimed: false,
        }
      }

      function captureRecentGesture() {
        const currentInput = inputRef.current
        const text = extractSubmittedPrompt(currentInput)
        if (!text) return
        recentSubmitGestureRef.current = {
          text,
          sessionId: sessionIdRef.current,
          cwd: cwdRef.current,
          at: Date.now(),
          hasQuote: hasCardQuoteNode(cardEl),
          hasOccurrences: Array.isArray(currentInput?.occurrences) && currentInput.occurrences.length > 0,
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

      function handleCardFocusIn() {
        if (!navRef.current.getState().browsing) {
          void refreshHistory(false)
        }
      }

      function handleKeyDown(event) {
        const editorEl = cardEl.querySelector('[data-composer-input]')
        if (!isEditorActiveAndEditable(editorEl)) return

        // Manual deletion or cancellation immediately disarms any pending Enter fallback.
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
      cardEl.addEventListener('focusin', handleCardFocusIn, true)
      return () => {
        if (postRenderRaf) cancelAnimationFrame(postRenderRaf)
        cardEl.removeEventListener('keydown', handleKeyDown, false)
        cardEl.removeEventListener('compositionstart', handleCompositionStart, true)
        cardEl.removeEventListener('compositionend', handleCompositionEnd, true)
        cardEl.removeEventListener('click', handleCardClick, true)
        cardEl.removeEventListener('cut', handleCut, true)
        cardEl.removeEventListener('focusin', handleCardFocusIn, true)
      }
    }, [refreshHistory])

    return h('div', { ref: anchorRef, className: 'dsh-ih-anchor', 'data-dsh-input-history': '' })
  }
}

/* -------------------------------------------------------------------------- */
/*  Plugin Manager bundle configuration page (`plugins.bundle.config`)        */
/* -------------------------------------------------------------------------- */

function createBundleConfigPage(hub) {
  return function InputHistoryConfigPage({ t }) {
    const [loading, setLoading] = useState(true)
    const [loadError, setLoadError] = useState('')
    const [editable, setEditable] = useState(true)
    const [savedConfig, setSavedConfig] = useState(() => hub.getConfig())
    const [scope, setScope] = useState(() => hub.getConfig().scope)
    const [maxEntriesText, setMaxEntriesText] = useState(() => String(hub.getConfig().maxEntries))
    const [totalStored, setTotalStored] = useState(() => hub.getTotalStored())

    const [saving, setSaving] = useState(false)
    const [saveMessage, setSaveMessage] = useState({ tone: '', text: '' })
    const [confirmingClear, setConfirmingClear] = useState(false)
    const [clearing, setClearing] = useState(false)
    const [clearMessage, setClearMessage] = useState({ tone: '', text: '' })

    const tRef = useRef(t)
    tRef.current = t
    const statsSeqRef = useRef(0)

    useEffect(() => {
      const controller = new AbortController()
      const initSeq = ++statsSeqRef.current
      const initEpoch = hub.getEpoch()
      setLoading(true)
      setLoadError('')
      callHostApi({ action: 'getConfig' }, controller.signal)
        .then((data) => {
          if (controller.signal.aborted) return
          const cfg = data.config || DEFAULT_CONFIG
          const respClearEpoch = typeof data.clearEpoch === 'number' && Number.isFinite(data.clearEpoch)
            ? Math.trunc(data.clearEpoch)
            : null
          if (initSeq === statsSeqRef.current && initEpoch === hub.getEpoch() && !hub.isStaleConfigVersion(data.configVersion)) {
            setSavedConfig(cfg)
            setScope(cfg.scope)
            setMaxEntriesText(String(cfg.maxEntries))
            if (typeof data.totalStored === 'number' && (respClearEpoch === null || respClearEpoch >= hub.getClearEpoch())) {
              setTotalStored(data.totalStored)
            }
            hub.syncQuiet(cfg, data.totalStored, data.clearEpoch, data.configVersion)
          }
          setEditable(data.editable !== false)
          setLoading(false)
        })
        .catch(() => {
          if (controller.signal.aborted) return
          setLoadError(tRef.current('config.loadError'))
          setLoading(false)
        })
      return () => {
        controller.abort()
      }
    }, [])

    const savedConfigRef = useRef(savedConfig)
    savedConfigRef.current = savedConfig
    const scopeRef = useRef(scope)
    scopeRef.current = scope
    const maxEntriesTextRef = useRef(maxEntriesText)
    maxEntriesTextRef.current = maxEntriesText
    const statsAbortRef = useRef(null)
    const statsRetryTimerRef = useRef(0)

    const refreshStats = useCallback(() => {
      if (statsAbortRef.current) {
        statsAbortRef.current.abort()
      }
      const controller = new AbortController()
      statsAbortRef.current = controller
      const reqSeq = ++statsSeqRef.current
      const reqEpoch = hub.getEpoch()
      callHostApi({ action: 'getConfig' }, controller.signal)
        .then((data) => {
          if (controller.signal.aborted || reqSeq !== statsSeqRef.current || reqEpoch !== hub.getEpoch()) return
          const staleConfig = hub.isStaleConfigVersion(data.configVersion)
          const prev = savedConfigRef.current
          const next = (!staleConfig && data.config) ? data.config : prev
          if (!staleConfig) {
            if (scopeRef.current === prev.scope) {
              setScope(next.scope)
            }
            if (maxEntriesTextRef.current.trim() === String(prev.maxEntries)) {
              setMaxEntriesText(String(next.maxEntries))
            }
            setSavedConfig(next)
          }
          const respClearEpoch = typeof data.clearEpoch === 'number' && Number.isFinite(data.clearEpoch)
            ? Math.trunc(data.clearEpoch)
            : null
          if (typeof data.totalStored === 'number' && (respClearEpoch === null || respClearEpoch >= hub.getClearEpoch())) {
            setTotalStored(data.totalStored)
          }
          setEditable(data.editable !== false)
          hub.syncQuiet(staleConfig ? null : next, data.totalStored, data.clearEpoch, staleConfig ? undefined : data.configVersion)
        })
        .catch(() => {
          // Ignore transient stats refresh errors while settings page stays open.
        })
        .finally(() => {
          if (statsAbortRef.current === controller) {
            statsAbortRef.current = null
          }
        })
    }, [])

    useEffect(() => () => {
      if (statsAbortRef.current) {
        statsAbortRef.current.abort()
        statsAbortRef.current = null
      }
      if (statsRetryTimerRef.current) {
        clearTimeout(statsRetryTimerRef.current)
        statsRetryTimerRef.current = 0
      }
    }, [])

    useEffect(() => hub.subscribe((event) => {
      if (event.type === 'config' && event.config) {
        if (statsAbortRef.current) {
          statsAbortRef.current.abort()
          statsAbortRef.current = null
        }
        const prev = savedConfigRef.current
        const next = event.config
        // Keep any locally edited (dirty) field intact while updating untouched
        // fields so concurrent settings tabs stay cleanly in sync.
        if (scopeRef.current === prev.scope) {
          setScope(next.scope)
        }
        if (maxEntriesTextRef.current.trim() === String(prev.maxEntries)) {
          setMaxEntriesText(String(next.maxEntries))
        }
        setSavedConfig(next)
        if (typeof event.totalStored === 'number') {
          setTotalStored(event.totalStored)
        }
      } else if (event.type === 'stats' && typeof event.totalStored === 'number') {
        setTotalStored(event.totalStored)
      } else if (event.type === 'recorded') {
        if (typeof event.totalStored === 'number' && event.totalStored > 0) {
          setTotalStored(event.totalStored)
        } else {
          setTotalStored(prev => (prev === 0 ? 1 : prev))
        }
        refreshStats()
      } else if (event.type === 'sync-needed') {
        refreshStats()
        if (statsRetryTimerRef.current) clearTimeout(statsRetryTimerRef.current)
        statsRetryTimerRef.current = setTimeout(() => {
          statsRetryTimerRef.current = 0
          refreshStats()
        }, 300)
      } else if (event.type === 'cleared') {
        if (statsAbortRef.current) {
          statsAbortRef.current.abort()
          statsAbortRef.current = null
        }
        if (statsRetryTimerRef.current) {
          clearTimeout(statsRetryTimerRef.current)
          statsRetryTimerRef.current = 0
        }
        setTotalStored(0)
        setConfirmingClear(false)
      }
    }), [refreshStats])

    useEffect(() => {
      function onVisible() {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        refreshStats()
      }
      window.addEventListener('focus', onVisible)
      document.addEventListener('visibilitychange', onVisible)
      return () => {
        window.removeEventListener('focus', onVisible)
        document.removeEventListener('visibilitychange', onVisible)
      }
    }, [refreshStats])

    const parsedMax = Number(maxEntriesText.trim())
    const maxValid = maxEntriesText.trim() !== ''
      && Number.isInteger(parsedMax)
      && parsedMax >= MIN_MAX_ENTRIES
      && parsedMax <= MAX_MAX_ENTRIES

    const dirty = scope !== savedConfig.scope
      || (maxValid && parsedMax !== savedConfig.maxEntries)

    const handleSave = useCallback(async (event) => {
      event.preventDefault()
      if (!maxValid || !editable || saving) return
      // Send ONLY the fields changed relative to `savedConfig` so editing
      // `maxEntries` in one tab can never clobber a concurrent `scope` change
      // saved from another tab.
      const patch = {}
      if (scope !== savedConfig.scope) patch.scope = scope
      if (parsedMax !== savedConfig.maxEntries) patch.maxEntries = parsedMax
      if (Object.keys(patch).length === 0) return

      setSaving(true)
      setSaveMessage({ tone: '', text: '' })
      const startClearEpoch = hub.getClearEpoch()
      try {
        const data = await callHostApi({
          action: 'setConfig',
          patch,
        })
        const updated = data.config || { ...savedConfig, ...patch }
        const respClearEpoch = typeof data.clearEpoch === 'number' && Number.isFinite(data.clearEpoch)
          ? Math.trunc(data.clearEpoch)
          : null
        const staleClear = respClearEpoch !== null
          ? respClearEpoch < hub.getClearEpoch()
          : hub.getClearEpoch() > startClearEpoch
        const freshTotalStored = !staleClear && typeof data.totalStored === 'number' && Number.isFinite(data.totalStored)
          ? data.totalStored
          : undefined
        if (!hub.isStaleConfigVersion(data.configVersion)) {
          setSavedConfig(updated)
          setScope(updated.scope)
          setMaxEntriesText(String(updated.maxEntries))
          if (freshTotalStored !== undefined) setTotalStored(freshTotalStored)
          hub.setConfig(updated, freshTotalStored, data.clearEpoch, data.configVersion)
        }
        setSaveMessage({ tone: 'success', text: t('config.saved') })
      } catch (error) {
        const text = error?.code === 'readonly' ? t('config.readonly') : t('config.saveError')
        setSaveMessage({ tone: 'error', text })
      } finally {
        setSaving(false)
      }
    }, [editable, maxValid, parsedMax, savedConfig, saving, scope, t])

    const handleConfirmClear = useCallback(async () => {
      if (clearing) return
      setClearing(true)
      setClearMessage({ tone: '', text: '' })
      try {
        const res = await callHostApi({ action: 'clear' })
        setConfirmingClear(false)
        const applied = hub.notifyCleared(res?.clearEpoch)
        if (applied) {
          setTotalStored(0)
        }
        setClearMessage({ tone: 'success', text: t('config.clear.done') })
      } catch {
        setClearMessage({ tone: 'error', text: t('config.clear.error') })
      } finally {
        setClearing(false)
      }
    }, [clearing, t])

    if (loading) {
      return h('div', { className: 'dsh-ih-config' }, h('p', { className: 'dsh-ih-hint' }, '…'))
    }

    if (loadError) {
      return h(
        'div',
        { className: 'dsh-ih-config' },
        h('p', { className: 'dsh-ih-status', role: 'alert', 'data-tone': 'error' }, loadError),
      )
    }

    const controlsDisabled = !editable || saving
    const storageSummary = totalStored === 0
      ? t('config.storage.empty')
      : totalStored === 1
        ? t('config.storage.countOne')
        : formatMessage(t('config.storage.count'), { count: totalStored })

    return h(
      'form',
      { className: 'dsh-ih-config', onSubmit: handleSave },
      // Scope selector
      h(
        'div',
        { className: 'dsh-ih-section' },
        h('h4', { className: 'dsh-ih-heading' }, t('config.scope.label')),
        h('p', { className: 'dsh-ih-hint' }, t('config.scope.hint')),
        h(
          'div',
          { className: 'dsh-ih-radio-group', role: 'radiogroup', 'aria-label': t('config.scope.label') },
          ...HISTORY_SCOPES.map((option) => h(
            'label',
            {
              key: option,
              className: 'dsh-ih-radio-card',
              'data-checked': String(scope === option),
              'data-disabled': String(controlsDisabled),
            },
            h('input', {
              type: 'radio',
              name: 'dsh-ih-scope',
              value: option,
              checked: scope === option,
              disabled: controlsDisabled,
              className: 'dsh-ih-radio-input',
              onChange: () => {
                setScope(option)
                setSaveMessage({ tone: '', text: '' })
              },
            }),
            h(
              'span',
              { className: 'dsh-ih-radio-body' },
              h('span', { className: 'dsh-ih-radio-title' }, t(`config.scope.${option}`)),
              h('span', { className: 'dsh-ih-radio-desc' }, t(`config.scope.${option}.desc`)),
            ),
          )),
        ),
      ),

      // Max entries
      h(
        'div',
        { className: 'dsh-ih-section' },
        h(
          'div',
          { className: 'dsh-ih-row' },
          h(
            'div',
            { className: 'dsh-ih-row-text' },
            h('label', { className: 'dsh-ih-heading', htmlFor: 'dsh-ih-max-entries' }, t('config.maxEntries.label')),
            h('p', { className: 'dsh-ih-hint' }, t('config.maxEntries.hint')),
          ),
          h('input', {
            id: 'dsh-ih-max-entries',
            type: 'number',
            min: MIN_MAX_ENTRIES,
            max: MAX_MAX_ENTRIES,
            step: 1,
            value: maxEntriesText,
            disabled: controlsDisabled,
            'aria-invalid': !maxValid || undefined,
            'aria-describedby': !maxValid ? 'dsh-ih-max-error' : undefined,
            className: 'dsh-ih-number',
            onChange: (e) => {
              setMaxEntriesText(e.target.value)
              setSaveMessage({ tone: '', text: '' })
            },
          }),
        ),
        !maxValid
          ? h('p', { id: 'dsh-ih-max-error', className: 'dsh-ih-status', role: 'alert', 'data-tone': 'error' }, t('config.invalidMax'))
          : null,
      ),

      // Save actions
      h(
        'div',
        { className: 'dsh-ih-actions' },
        h(
          'button',
          {
            type: 'submit',
            className: 'dsh-ih-btn dsh-ih-btn-primary',
            disabled: !editable || !dirty || !maxValid || saving,
          },
          saving ? t('config.saving') : t('config.save'),
        ),
        !editable
          ? h('span', { className: 'dsh-ih-status', role: 'status', 'data-tone': 'error' }, t('config.readonly'))
          : saveMessage.text
            ? h('span', { className: 'dsh-ih-status', role: 'status', 'data-tone': saveMessage.tone }, saveMessage.text)
            : null,
      ),

      // Storage management section
      h(
        'div',
        { className: 'dsh-ih-section dsh-ih-section-divider' },
        h(
          'div',
          { className: 'dsh-ih-row' },
          h(
            'div',
            { className: 'dsh-ih-row-text' },
            h('h4', { className: 'dsh-ih-heading' }, t('config.storage.title')),
            h('p', { className: 'dsh-ih-hint' }, storageSummary),
          ),
          confirmingClear
            ? h(
                'div',
                { className: 'dsh-ih-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ih-btn dsh-ih-btn-danger',
                    disabled: clearing,
                    onClick: handleConfirmClear,
                  },
                  clearing ? t('config.clear.clearing') : t('config.clear.confirm'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ih-btn',
                    disabled: clearing,
                    onClick: () => setConfirmingClear(false),
                  },
                  t('config.clear.cancel'),
                ),
              )
            : h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ih-btn dsh-ih-btn-danger',
                  disabled: totalStored === 0 || clearing,
                  onClick: () => {
                    setConfirmingClear(true)
                    setClearMessage({ tone: '', text: '' })
                  },
                },
                t('config.clear'),
              ),
        ),
        clearMessage.text
          ? h('p', { className: 'dsh-ih-status', role: 'status', 'data-tone': clearMessage.tone }, clearMessage.text)
          : null,
      ),
    )
  }
}

return {
  inject: ['slots', 'locale'],
  apply(ctx) {
    const hub = createClientHub()

    ctx.effect(() => () => hub.dispose(), 'input-history: sync channel')
    ctx.effect(() => mountStyles(), 'input-history: styles')
    ctx.effect(
      () => ctx.locale.register(LOCALE_NAMESPACE, { en: LOCALE_EN, zh: LOCALE_ZH }),
      'input-history: locale',
    )

    const Controller = createComposerHistoryController(hub)
    ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
      name: 'conversation.input.overlay',
      id: 'dsh-input-history-controller',
      order: 20,
      locale: LOCALE_NAMESPACE,
    }, Controller))

    const ConfigPage = createBundleConfigPage(hub)
    ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
      name: 'plugins.bundle.config',
      key: PACKAGE_NAME,
      locale: LOCALE_NAMESPACE,
    }, ConfigPage))
  },
}
