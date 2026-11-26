/**
 * Host plugin for @kabxx/dsh-input-history.
 *
 * - Registers the Host-only per-session `kabxxInputHistory` projection unit on
 *   `ctx.sessionProjections` (omits `wire` so DSH's Host-wide control stream
 *   never broadcasts unopened active sessions' prompt histories).
 * - Exposes a minimal owner-only read endpoint (`POST /api/dsh-input-history`)
 *   that returns ONLY the single requested opened session's bounded prompt
 *   history on demand, reading live sessions in 0ms and cold sessions through
 *   DSH's `sessionQuery.inspectSession` cache without activating them.
 */

import { API_PATH } from '../shared/constants.js'
import {
  computeHistoryVersion,
  inputHistoryProjectionDefinition,
  inputHistoryViewSchema,
  readHistoryEntries,
} from './projection.js'

const MAX_SESSION_ID_LENGTH = 512
const MAX_VERSION_LENGTH = 2048

export const name = 'input-history'
export const inject = ['sessionProjections', 'connection', 'sessions']

export { inputHistoryProjectionDefinition }

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function buildEntriesBody(state, sinceVersion) {
  const version = computeHistoryVersion(state)
  if (sinceVersion && sinceVersion === version) {
    return { unchanged: true, version }
  }
  const entries = inputHistoryViewSchema.parse(readHistoryEntries(state))
  return { version, entries }
}

/**
 * Read one session's bounded prompt entries on demand without activating cold
 * sessions or leaking other sessions' history. Supports conditional
 * `sinceVersion` checks so unchanged sessions avoid re-sending full prompts.
 *
 * @param {any} ctx
 * @param {import('@deepseek-ai/dsh-session-projection').ProjectionHandle<any>} handle
 * @param {string} sessionId
 * @param {string} sinceVersion
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{ status: number, body: Record<string, unknown> }>}
 */
async function readSessionEntries(ctx, handle, sessionId, sinceVersion, signal) {
  const remoteAccess = typeof ctx.get === 'function' ? ctx.get('remoteAccess') : undefined
  if (remoteAccess && typeof remoteAccess.allows === 'function') {
    if (!remoteAccess.allows({ kind: 'session', id: sessionId })) {
      return { status: 403, body: { error: 'forbidden' } }
    }
  }

  const live = ctx.sessions && typeof ctx.sessions.get === 'function'
    ? ctx.sessions.get(sessionId)
    : undefined
  if (live !== undefined) {
    const state = handle.stateOf(live)
    return { status: 200, body: buildEntriesBody(state, sinceVersion) }
  }

  const sessionQuery = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
  if (sessionQuery && typeof sessionQuery.inspectSession === 'function') {
    const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined
    if (persistence && typeof persistence.stat === 'function') {
      try {
        const stored = await persistence.stat(sessionId, signal ? { signal } : undefined)
        if (stored?.formatStatus === 'migration-required') {
          return { status: 200, body: buildEntriesBody(null, sinceVersion) }
        }
      } catch (error) {
        if (signal?.aborted) {
          return { status: 499, body: { error: 'cancelled' } }
        }
        // Let inspectSession report or map any persistence failure consistently.
      }
    }
    let observation = null
    try {
      // Warm & pin the cold PreparedEntry with `projectionMode: 'all'` when
      // `observeSession` is available so DSH hydrates projection cells from
      // the disk `session_projcache` checkpoint (skipping seq-0 replay) rather
      // than letting `inspectSession` (`projectionMode: 'none'`) refold the
      // entire log from scratch.
      if (typeof sessionQuery.observeSession === 'function') {
        observation = await sessionQuery.observeSession(
          sessionId,
          signal ? { projectionMode: 'all', signal } : { projectionMode: 'all' },
        )
      }
      const payload = await sessionQuery.inspectSession(
        sessionId,
        session => buildEntriesBody(handle.stateOf(session), sinceVersion),
        signal,
      )
      return { status: 200, body: payload }
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found') {
        return { status: 200, body: buildEntriesBody(null, sinceVersion) }
      }
      if (signal?.aborted || code === 'SESSION_QUERY_ABORTED') {
        return { status: 499, body: { error: 'cancelled' } }
      }
      throw error
    } finally {
      if (observation && typeof observation[Symbol.dispose] === 'function') {
        observation[Symbol.dispose]()
      }
    }
  }

  return { status: 200, body: buildEntriesBody(null, sinceVersion) }
}

/**
 * Activate the Host side of `@kabxx/dsh-input-history`.
 * Synchronous Cordis `apply`: registers both the Host-only projection unit and
 * the owner-only read route directly on `ctx`'s fiber so teardown is atomic.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const handlePromise = Promise.resolve(
    ctx.sessionProjections.register(inputHistoryProjectionDefinition),
  )
  // Prevent unhandled rejection if the fiber disposes before registration settles.
  handlePromise.catch(() => {})

  ctx.connection.fetch.register({
    path: API_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return jsonResponse(400, { error: 'invalid JSON body' })
      }
      const sessionId = body && typeof body === 'object' && typeof body.sessionId === 'string'
        ? body.sessionId.trim()
        : ''
      if (sessionId.length === 0 || sessionId.length > MAX_SESSION_ID_LENGTH) {
        return jsonResponse(400, { error: 'sessionId must be a non-empty string' })
      }
      const sinceVersion = body && typeof body === 'object' && typeof body.sinceVersion === 'string'
        && body.sinceVersion.length <= MAX_VERSION_LENGTH
        ? body.sinceVersion
        : ''
      try {
        const handle = await handlePromise
        if (request.signal?.aborted) {
          return jsonResponse(499, { error: 'cancelled' })
        }
        const result = await readSessionEntries(ctx, handle, sessionId, sinceVersion, request.signal)
        return jsonResponse(result.status, result.body)
      } catch (error) {
        if (request.signal?.aborted) {
          return jsonResponse(499, { error: 'cancelled' })
        }
        return jsonResponse(500, {
          error: error instanceof Error ? error.message : 'failed to read session input history',
        })
      }
    },
  })
}
