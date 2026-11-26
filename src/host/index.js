/**
 * Host plugin for @kabxx/dsh-input-history.
 *
 * - Persists composer input history as a compact, atomic JSON file under
 *   `ctx.dshHomePath('plugins', '@kabxx', 'dsh-input-history', 'v<version>', 'history.json')`.
 * - Captures user-authored prompts from live `session/event` streams and
 *   performs a one-time cold-start backfill from recent non-subagent sessions.
 * - Serves `/api/dsh-input-history` (authenticated by `ctx.connection.fetch`)
 *   for listing, recording (including slash commands), reading/updating live
 *   `.volatile()` config via `ctx.configEditor`, and clearing stored history.
 */
import manifest from '../../package.json' with { type: 'json' }
import {
  DEFAULT_CONFIG,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_SCOPE,
  HISTORY_SCOPES,
  HOST_ENDPOINT,
  MAX_MAX_ENTRIES,
  MIN_MAX_ENTRIES,
  normalizeMaxEntries,
  normalizePrompt,
  normalizeScope,
} from '../shared/constants.js'
import { importDshModule } from './dsh-modules.js'
import {
  HistoryStore,
  canonicalizeCwd,
  extractEventTime,
  extractPromptFromSessionEvent,
  extractQueuedUserMessagesFromSessionEvent,
} from './history-store.js'

// Load Schemastery via ESM entrypoint to match Host runtime cleanly on Node 26.
const schemasteryMod = await importDshModule(['@deepseek-ai/schemastery', 'schemastery'])
const Schema = schemasteryMod.default ?? schemasteryMod.Schema ?? schemasteryMod

export const inject = ['connection', 'dshHomePath', 'sessions', 'sessionPersistence']

export const Config = Schema.object({
  scope: Schema.union([
    Schema.const('global'),
    Schema.const('workspace'),
    Schema.const('session'),
  ]).default(DEFAULT_SCOPE).volatile(),
  maxEntries: Schema.natural().min(MIN_MAX_ENTRIES).max(MAX_MAX_ENTRIES).default(DEFAULT_MAX_ENTRIES).volatile(),
})

function readVolatile(field, fallback) {
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') {
    const value = field.get()
    return value === undefined ? fallback : value
  }
  return field === undefined ? fallback : field
}

function readLiveConfig(config) {
  return {
    scope: normalizeScope(readVolatile(config?.scope, DEFAULT_CONFIG.scope), DEFAULT_CONFIG.scope),
    maxEntries: normalizeMaxEntries(readVolatile(config?.maxEntries, DEFAULT_CONFIG.maxEntries), DEFAULT_CONFIG.maxEntries),
  }
}

function sanitizeOptionalString(value, maxLen = 4096) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) return ''
  return trimmed
}

function resolveStoragePaths(dshHomePath) {
  const pkgSegments = manifest.name.split('/').filter(Boolean)
  const versionDir = `v${manifest.version}`
  return {
    filePath: dshHomePath('plugins', ...pkgSegments, versionDir, 'history.json'),
    packageDir: dshHomePath('plugins', ...pkgSegments),
  }
}

async function resolveSessionCwd(ctx, sessionId, fallbackCwd, signal) {
  let rawCwd = ''
  if (sessionId) {
    try {
      const session = ctx.sessions?.get?.(sessionId)
      if (session) {
        const wd = ctx.get?.('workingDirectory')
        if (wd && typeof wd.get === 'function') {
          const liveCwd = wd.get(session)
          if (typeof liveCwd === 'string' && liveCwd.trim()) {
            rawCwd = liveCwd.trim()
          }
        }
        if (!rawCwd && fallbackCwd) rawCwd = fallbackCwd
        if (!rawCwd && typeof session.header?.cwd === 'string' && session.header.cwd.trim()) {
          rawCwd = session.header.cwd.trim()
        }
      }
    } catch {
      // Fall through to fallback / persisted header lookup.
    }
  }
  if (!rawCwd && fallbackCwd) rawCwd = fallbackCwd
  if (!rawCwd && sessionId) {
    try {
      const snap = await ctx.sessionPersistence?.stat?.(sessionId, { signal })
      if (typeof snap?.header?.cwd === 'string' && snap.header.cwd.trim()) {
        rawCwd = snap.header.cwd.trim()
      }
    } catch {
      // Best-effort cwd lookup; missing session metadata falls back to empty string.
    }
  }
  return rawCwd ? canonicalizeCwd(rawCwd) : ''
}

function validateConfigPatch(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return { error: 'Invalid configuration payload.' }
  }
  const next = {}
  if ('scope' in patch) {
    if (!HISTORY_SCOPES.includes(patch.scope)) {
      return { error: 'Scope must be global, workspace, or session.' }
    }
    next.scope = patch.scope
  }
  if ('maxEntries' in patch) {
    const raw = patch.maxEntries
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_MAX_ENTRIES || raw > MAX_MAX_ENTRIES) {
      return { error: `maxEntries must be an integer between ${MIN_MAX_ENTRIES} and ${MAX_MAX_ENTRIES}.` }
    }
    next.maxEntries = raw
  }
  if (Object.keys(next).length === 0) {
    return { error: 'No valid configuration fields provided.' }
  }
  return { patch: next }
}

/**
 * Activate the Host side of `@kabxx/dsh-input-history`.
 * Uses a synchronous `apply` so every Cordis effect, listener, and HTTP route
 * registers immediately with clean disposal even if teardown races startup.
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const lifecycle = new AbortController()
  let activeStore = null
  let localClearGeneration = 0
  let configVersion = Date.now()
  let backfillReady = Promise.resolve({ imported: 0, skipped: true })

  const bumpConfigVersion = () => {
    configVersion = Math.max(Date.now(), configVersion + 1)
    return configVersion
  }

  const paths = resolveStoragePaths(ctx.dshHomePath)
  const getLiveMaxEntries = () => readLiveConfig(config).maxEntries

  const storeReady = Promise.resolve()
    .then(() => HistoryStore.open({
      ...paths,
      getMaxEntries: getLiveMaxEntries,
      signal: lifecycle.signal,
    }))
    .then((store) => {
      if (lifecycle.signal.aborted) return null
      activeStore = store
      backfillReady = store.backfillFromSessions(ctx.sessionPersistence, {
        signal: lifecycle.signal,
        getMaxEntries: getLiveMaxEntries,
      }).catch(() => ({ imported: 0, skipped: true }))
      return store
    })

  // Prevent unhandled rejection if plugin disposes while HistoryStore.open fails.
  storeReady.catch(() => {})

  ctx.effect(() => () => {
    lifecycle.abort()
    const storeToFlush = activeStore
    activeStore = null
    if (storeToFlush) {
      return storeToFlush.flush().catch(() => {})
    }
  }, 'input-history: store lifecycle')

  // Capture user-authored messages across all non-subagent sessions (Web GUI, CLI, queued turns).
  // DSH emits `session/event` with `(session: Session, event: SessionEvent)`:
  // - `agent/inbox/spliced` fires immediately when a user prompt is submitted/queued,
  //   carrying `message.id` and canonical serialized Markdown.
  // - `user/message` fires when the agent loop admits the prompt (carrying the same
  //   `message.id`, which HistoryStore deduplicates even if queued > 5s or across clears).
  if (typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('session/event', (sessionOrId, event) => {
      /** @type {Array<{ prompt: string, messageId: string, messageStage: 'queued' | 'delivered' }>} */
      let items = []
      if (event?.type === 'agent/inbox/spliced') {
        items = extractQueuedUserMessagesFromSessionEvent(event)
          .map(item => ({ ...item, messageStage: 'queued' }))
      } else if (event?.type === 'user/message') {
        const prompt = extractPromptFromSessionEvent(event)
        if (prompt !== null) {
          const messageId = typeof event?.data?.id === 'string' ? event.data.id.trim() : ''
          items = [{ prompt, messageId, messageStage: 'delivered' }]
        }
      }
      if (items.length === 0) return

      const session = (sessionOrId !== null && typeof sessionOrId === 'object')
        ? sessionOrId
        : (typeof sessionOrId === 'string' ? ctx.sessions?.get?.(sessionOrId) : undefined)
      if (session?.header?.origin === 'subagent') return
      if (typeof session?.isOwnSeq === 'function' && typeof event?.seq === 'number' && !session.isOwnSeq(event.seq)) {
        return
      }
      const sessionId = sanitizeOptionalString(
        typeof sessionOrId === 'string'
          ? sessionOrId
          : (session?.id ?? session?.header?.id ?? ''),
        1024,
      )
      let liveCwd = ''
      if (session) {
        try {
          const wd = ctx.get?.('workingDirectory')
          liveCwd = wd?.get?.(session) ?? ''
        } catch {
          liveCwd = ''
        }
      }
      const cwd = sanitizeOptionalString(liveCwd || session?.header?.cwd || '')
      const ts = extractEventTime(event, Date.now())
      const eventClearGen = localClearGeneration

      const dispatchToStore = (store) => {
        if (!store || lifecycle.signal.aborted) return
        const clearedBeforeDispatch = eventClearGen !== localClearGeneration
        const expectedLocalClearSeq = clearedBeforeDispatch ? -1 : store.clearCommitSeq
        const maxEntries = getLiveMaxEntries()
        for (const item of items) {
          if (clearedBeforeDispatch && !item.messageId) continue
          void store.record({
            prompt: item.prompt,
            sessionId,
            cwd,
            timestamp: ts,
            maxEntries,
            source: 'session-event',
            messageId: item.messageId,
            messageStage: item.messageStage,
            expectedLocalClearSeq,
          }).catch(() => {})
        }
      }

      // Enqueue synchronously when store is already open so an immediately
      // following `action: 'list'` (`await store.flush()`) always sees it.
      if (activeStore) {
        dispatchToStore(activeStore)
      } else {
        void storeReady.then(dispatchToStore).catch(() => {})
      }
    }), 'input-history: session event capture')

    // Trim on disk immediately whenever `maxEntries` is lowered through ANY
    // Cordis config editor / YAML / external configuration entry point.
    ctx.effect(() => ctx.on('loader/volatile-update', () => {
      if (lifecycle.signal.aborted) return
      bumpConfigVersion()
      const runTrim = (store) => {
        if (!store || lifecycle.signal.aborted) return
        return store.trim(getLiveMaxEntries(), lifecycle.signal)
      }
      if (activeStore) {
        void runTrim(activeStore)?.catch(() => {})
      } else {
        void storeReady.then(runTrim).catch(() => {})
      }
    }), 'input-history: volatile config trim')
  }

  // Authenticated Host API route (exact /api/* path automatically requires owner auth).
  const unregisterFetch = ctx.connection.fetch.register({
    path: HOST_ENDPOINT,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const signal = AbortSignal.any([request.signal, lifecycle.signal])
      try {
        signal.throwIfAborted()
        const body = await request.json().catch(() => null)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return Response.json({ ok: false, error: 'Malformed JSON body.' }, { status: 400 })
        }

        const store = await storeReady
        signal.throwIfAborted()
        if (!store) {
          return Response.json({ ok: false, error: 'Input history store unavailable.' }, { status: 503 })
        }

        const action = body.action
        const liveConfig = readLiveConfig(config)

        if (action === 'list') {
          await Promise.race([
            backfillReady,
            new Promise(resolve => setTimeout(resolve, 2500)),
          ])
          await store.flush()
          await store.syncFromDiskIfChanged()
          signal.throwIfAborted()
          const sessionId = sanitizeOptionalString(body.sessionId, 1024)
          const explicitCwd = sanitizeOptionalString(body.cwd, 4096)
          const cwd = await resolveSessionCwd(ctx, sessionId, explicitCwd, signal)
          const latestConfig = readLiveConfig(config)
          const result = store.list({
            scope: latestConfig.scope,
            sessionId,
            cwd,
            limit: latestConfig.maxEntries,
          })
          return Response.json({
            ok: true,
            prompts: result.prompts,
            total: result.total,
            totalStored: result.totalStored,
            cwd,
            config: latestConfig,
            configVersion,
            clearEpoch: store.clearEpoch,
            version: store.version,
          })
        }

        if (action === 'record') {
          const prompt = normalizePrompt(body.prompt)
          if (prompt === null) {
            return Response.json({
              ok: true,
              recorded: false,
              clearEpoch: store.clearEpoch,
              version: store.version,
            })
          }
          const reqClearGen = localClearGeneration
          const reqClearCommitSeq = store.clearCommitSeq
          await store.syncFromDiskIfChanged()
          signal.throwIfAborted()
          if (reqClearGen !== localClearGeneration || store.clearCommitSeq > reqClearCommitSeq) {
            return Response.json({
              ok: true,
              recorded: false,
              staleAfterClear: true,
              totalStored: store.size,
              clearEpoch: store.clearEpoch,
              version: store.version,
            })
          }
          const expectedClearEpoch = store.clearEpoch
          const sessionId = sanitizeOptionalString(body.sessionId, 1024)
          if (sessionId) {
            const liveSession = ctx.sessions?.get?.(sessionId)
            const origin = liveSession?.header?.origin
              ?? (await ctx.sessionPersistence?.stat?.(sessionId, { signal }).catch(() => null))?.header?.origin
            if (origin === 'subagent') {
              return Response.json({
                ok: true,
                recorded: false,
                ignored: true,
                totalStored: store.size,
                clearEpoch: store.clearEpoch,
                version: store.version,
              })
            }
          }
          const explicitCwd = sanitizeOptionalString(body.cwd, 4096)
          const cwd = await resolveSessionCwd(ctx, sessionId, explicitCwd, signal)
          signal.throwIfAborted()
          if (reqClearGen !== localClearGeneration || store.clearCommitSeq > reqClearCommitSeq) {
            return Response.json({
              ok: true,
              recorded: false,
              staleAfterClear: true,
              cwd,
              totalStored: store.size,
              clearEpoch: store.clearEpoch,
              version: store.version,
            })
          }
          const res = await store.record({
            prompt,
            sessionId,
            cwd,
            timestamp: Date.now(),
            maxEntries: getLiveMaxEntries(),
            source: 'client',
            expectedClearEpoch,
            expectedLocalClearSeq: reqClearCommitSeq,
          })
          return Response.json({
            ok: true,
            recorded: res.recorded,
            ...(res.deduplicated ? { deduplicated: true } : {}),
            ...(res.staleAfterClear ? { staleAfterClear: true } : {}),
            cwd: res.cwd ?? cwd,
            totalStored: store.size,
            clearEpoch: store.clearEpoch,
            version: store.version,
          })
        }

        if (action === 'getConfig') {
          await Promise.race([
            backfillReady,
            new Promise(resolve => setTimeout(resolve, 1500)),
          ])
          await store.flush()
          await store.syncFromDiskIfChanged()
          const latestConfig = readLiveConfig(config)
          const entry = ctx.fiber?.entry
          const editor = ctx.get?.('configEditor')
          return Response.json({
            ok: true,
            config: latestConfig,
            configVersion,
            totalStored: store.size,
            editable: entry !== undefined && editor !== undefined,
            clearEpoch: store.clearEpoch,
            version: store.version,
          })
        }

        if (action === 'setConfig') {
          const validated = validateConfigPatch(body.patch)
          if (validated.error) {
            return Response.json({ ok: false, error: validated.error }, { status: 400 })
          }
          const entry = ctx.fiber?.entry
          const editor = ctx.get?.('configEditor')
          if (entry === undefined || editor === undefined) {
            return Response.json(
              { ok: false, code: 'readonly', error: 'Configuration cannot be saved in this profile.' },
              { status: 409 },
            )
          }
          try {
            await editor.edit(entry, current => ({
              ...(current && typeof current === 'object' ? current : {}),
              ...validated.patch,
            }))
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return Response.json({ ok: false, error: message }, { status: 409 })
          }
          const updated = readLiveConfig(config)
          const nextConfigVersion = bumpConfigVersion()
          await store.trim(updated.maxEntries, lifecycle.signal)
          return Response.json({
            ok: true,
            config: updated,
            configVersion: nextConfigVersion,
            totalStored: store.size,
            clearEpoch: store.clearEpoch,
            version: store.version,
          })
        }

        if (action === 'clear') {
          const prevClearCommitSeq = store.clearCommitSeq
          try {
            const res = await store.clearAll()
            return Response.json({
              ok: true,
              cleared: res.cleared,
              totalStored: store.size,
              clearEpoch: store.clearEpoch,
              version: store.version,
            })
          } finally {
            if (store.clearCommitSeq > prevClearCommitSeq) {
              localClearGeneration += 1
            }
          }
        }

        return Response.json({ ok: false, error: 'Unknown action.' }, { status: 400 })
      } catch (error) {
        if (signal.aborted) {
          return Response.json({ ok: false, error: 'Request aborted.' }, { status: 499 })
        }
        const message = error instanceof Error ? error.message : String(error)
        return Response.json({ ok: false, error: message }, { status: 500 })
      }
    },
  })

  if (typeof unregisterFetch === 'function') {
    ctx.effect(() => unregisterFetch, 'input-history: http route')
  }
}
