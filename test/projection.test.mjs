import test from 'node:test'
import assert from 'node:assert/strict'
import {
  API_PATH,
  MAX_ENTRIES,
  MAX_PROMPT_LENGTH,
  PROJECTION_KEY,
  PROJECTION_STATE_VERSION,
} from '../src/shared/constants.js'
import {
  computeHistoryVersion,
  extractUserTextFromContent,
  hashPromptText,
  inputHistoryProjectionDefinition,
  inputHistoryStateSchema,
  inputHistoryViewSchema,
  readHistoryEntries,
} from '../src/host/projection.js'
import * as hostPlugin from '../src/host/index.js'

function userMsgEvent(seq, text, { id = `m-${seq}`, kind = 'user' } = {}) {
  return {
    type: 'user/message',
    seq,
    data: {
      id,
      source: { kind },
      content: typeof text === 'string' ? [{ type: 'text', text }] : text,
    },
  }
}

function inboxSpliceEvent(
  seq,
  inserted,
  { target = 'next-turn', start = 0, removedCount = 0, outcome = undefined } = {},
) {
  return {
    type: 'agent/inbox/spliced',
    seq,
    data: {
      target,
      start,
      removedCount,
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
    },
  }
}

function fold(events, inheritedEventCount = 0) {
  let state = inputHistoryProjectionDefinition.init({ id: 'session-1', createdAt: 1, cwd: '/tmp' }, inheritedEventCount)
  for (const event of events) {
    state = inputHistoryProjectionDefinition.apply(state, event)
  }
  return state
}

function promptsOf(state) {
  return readHistoryEntries(state).map(entry => entry.prompt)
}

test('P2 regression: Host projection is strictly Host-only (omits wire) and serves only the requested opened session via /api/dsh-input-history', async () => {
  assert.equal(hostPlugin.name, 'input-history')
  assert.deepEqual(hostPlugin.inject, ['sessionProjections', 'connection', 'sessions'])
  assert.equal('wire' in inputHistoryProjectionDefinition, false, 'Host-only projection must omit wire so control.ts never broadcasts unopened active sessions')

  const liveSessions = new Map([
    ['session-open', {
      id: 'session-open',
      state: fold([
        userMsgEvent(0, 'open-prompt-1'),
        inboxSpliceEvent(1, [{ id: 'q1', source: { kind: 'user' }, content: [{ type: 'text', text: 'open-queued-2' }] }]),
      ]),
    }],
    ['session-unopened', { id: 'session-unopened', state: fold([userMsgEvent(0, 'secret-unopened-prompt')]) }],
  ])
  const coldSessions = new Map([
    ['session-cold', { id: 'session-cold', state: fold([userMsgEvent(0, 'cold-prompt-1')]) }],
  ])

  let registeredDef = null
  let registeredRoute = null
  const mockCtx = {
    effect: () => () => {},
    sessionProjections: {
      async register(def) {
        registeredDef = def
        return {
          dispose: async () => {},
          stateOf: (session) => session.state,
          readerFor: (session) => () => session.state,
        }
      },
    },
    connection: {
      fetch: {
        register(route) {
          registeredRoute = route
          return async () => {}
        },
      },
    },
    sessions: {
      get: (id) => liveSessions.get(id),
    },
    get(serviceName) {
      if (serviceName === 'sessionQuery') {
        return {
          async inspectSession(sessionId, read) {
            const cold = coldSessions.get(sessionId)
            if (!cold) {
              const err = new Error('not found')
              err.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
              throw err
            }
            return read(cold)
          },
        }
      }
      if (serviceName === 'sessionPersistence') {
        return {
          async stat(sessionId) {
            if (sessionId === 'session-needs-migration') {
              return { formatStatus: 'migration-required' }
            }
            return undefined
          },
        }
      }
      if (serviceName === 'remoteAccess') {
        return {
          allows: ({ id }) => id !== 'session-forbidden',
        }
      }
      return undefined
    },
  }

  await hostPlugin.apply(mockCtx)
  assert.equal(registeredDef, inputHistoryProjectionDefinition)
  assert.equal(registeredDef.key, PROJECTION_KEY)
  assert.equal(registeredDef.stateVersion, PROJECTION_STATE_VERSION)
  assert.ok(registeredRoute)
  assert.equal(registeredRoute.path, API_PATH)
  assert.deepEqual(registeredRoute.methods, ['POST'])
  assert.equal(registeredRoute.requestBody, 'buffered')

  async function callApi(payload) {
    const req = new Request('http://localhost' + API_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const res = await registeredRoute.fetch(req)
    return { status: res.status, body: await res.json() }
  }

  // Requesting opened live session returns its delivered + active queued entries (never leaks unopened live session).
  const openRes = await callApi({ sessionId: 'session-open' })
  assert.equal(openRes.status, 200)
  assert.equal(typeof openRes.body.version, 'string')
  assert.ok(openRes.body.version.length > 0)
  assert.deepEqual(openRes.body.entries, [
    { prompt: 'open-queued-2', order: 2 },
    { prompt: 'open-prompt-1', order: 1 },
  ])
  assert.equal(JSON.stringify(openRes.body).includes('secret-unopened-prompt'), false)

  // Conditional request with matching `sinceVersion` returns compact `{ unchanged: true, version }` without re-sending prompts.
  const unchangedRes = await callApi({ sessionId: 'session-open', sinceVersion: openRes.body.version })
  assert.equal(unchangedRes.status, 200)
  assert.deepEqual(unchangedRes.body, { unchanged: true, version: openRes.body.version })
  assert.equal('entries' in unchangedRes.body, false)

  // Cold persisted session served via sessionQuery.inspectSession without activating it.
  const coldRes = await callApi({ sessionId: 'session-cold' })
  assert.equal(coldRes.status, 200)
  assert.deepEqual(coldRes.body.entries, [{ prompt: 'cold-prompt-1', order: 1 }])

  // Missing / blank session returns empty list (HTTP 200).
  const missingRes = await callApi({ sessionId: 'session-brand-new' })
  assert.equal(missingRes.status, 200)
  assert.deepEqual(missingRes.body.entries, [])

  // Migration-required session returns empty list without triggering migration.
  const migRes = await callApi({ sessionId: 'session-needs-migration' })
  assert.equal(migRes.status, 200)
  assert.deepEqual(migRes.body.entries, [])

  // Forbidden session blocked with 403.
  const forbiddenRes = await callApi({ sessionId: 'session-forbidden' })
  assert.equal(forbiddenRes.status, 403)

  // Invalid sessionId rejected with 400.
  const badRes = await callApi({ sessionId: '' })
  assert.equal(badRes.status, 400)
})

test('projection folds user/message newest-first with monotonic order, deduplicates, preserves Markdown hard line breaks and user-typed <system-reminder>', () => {
  const events = [
    userMsgEvent(0, 'first prompt'),
    userMsgEvent(1, 'line 1  \r\nline 2'),
    userMsgEvent(2, '<system-reminder>user typed literal tag</system-reminder>'),
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'reply' }] } } },
    userMsgEvent(4, 'scheduled task', { kind: 'scheduled' }),
    userMsgEvent(5, 'runtime context', { kind: 'runtime-context' }),
    userMsgEvent(6, 'first prompt'),
  ]

  const state = fold(events)
  assert.deepEqual(readHistoryEntries(state), [
    { prompt: 'first prompt', order: 4 },
    { prompt: '<system-reminder>user typed literal tag</system-reminder>', order: 3 },
    { prompt: 'line 1  \nline 2', order: 2 },
  ])
  assert.deepEqual(state.pending['next-turn'], [])
  assert.deepEqual(state.pending['next-step'], [])
  assert.deepEqual(state.claimed, [])
  assert.equal(state.lastCanceled, null)
  assert.equal(state.nextOrder, 5)
  assert.deepEqual(inputHistoryStateSchema.parse(state), state)
  assert.deepEqual(inputHistoryViewSchema.parse(readHistoryEntries(state)), readHistoryEntries(state))
})

test('projection surfaces active queued prompts immediately, uses SHA-256 digests on loop claim, and preserves submission order on delivery', () => {
  let state = inputHistoryProjectionDefinition.init({}, 0)

  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(1, [
    { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'first queued' }] },
  ], { target: 'next-turn', start: 0 }))
  assert.deepEqual(promptsOf(state), ['first queued'])
  assert.equal(state.entries.length, 0)
  assert.equal(state.pending['next-turn'].length, 1)

  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(2, [
    { id: 'm2', source: { kind: 'user' }, content: [{ type: 'text', text: 'second queued' }] },
  ], { target: 'next-turn', start: 1 }))
  assert.deepEqual(promptsOf(state), ['second queued', 'first queued'])
  assert.equal(state.pending['next-turn'].length, 2)

  // Agent-loop claim removes m1 from pending without outcome: 'canceled' ->
  // promotes m1 into entries immediately (zero preStep gap / survives Stop) and
  // records opaque SHA-256 digest in claimed for idempotent delivery.
  const afterClaim = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(3, [], {
    target: 'next-turn',
    start: 0,
    removedCount: 1,
  }))
  assert.equal(afterClaim.pending['next-turn'].length, 1)
  assert.deepEqual(afterClaim.entries, [{ prompt: 'first queued', order: 1 }])
  assert.deepEqual(readHistoryEntries(afterClaim), [
    { prompt: 'second queued', order: 2 },
    { prompt: 'first queued', order: 1 },
  ])
  assert.deepEqual(afterClaim.claimed, [{ id: 'm1', hash: hashPromptText('first queued'), order: 1 }])
  assert.equal(JSON.stringify(afterClaim.claimed).includes('first queued'), false)

  // Delivering m1 consumes the digest cleanly while keeping entries & order identical.
  const versionBeforeDeliver = computeHistoryVersion(afterClaim)
  const afterDeliver1 = inputHistoryProjectionDefinition.apply(afterClaim, userMsgEvent(4, 'first queued', { id: 'm1' }))
  assert.equal(afterDeliver1.entries, afterClaim.entries)
  assert.equal(computeHistoryVersion(afterDeliver1), versionBeforeDeliver)
  assert.deepEqual(readHistoryEntries(afterDeliver1), [
    { prompt: 'second queued', order: 2 },
    { prompt: 'first queued', order: 1 },
  ])
  assert.deepEqual(afterDeliver1.claimed, [])

  // Delivering m2 drains pending and keeps exact [second queued, first queued] order.
  const afterClaim2 = inputHistoryProjectionDefinition.apply(afterDeliver1, inboxSpliceEvent(5, [], {
    target: 'next-turn',
    start: 0,
    removedCount: 1,
  }))
  const afterDeliver2 = inputHistoryProjectionDefinition.apply(afterClaim2, userMsgEvent(6, 'second queued', { id: 'm2' }))
  assert.deepEqual(readHistoryEntries(afterDeliver2), [
    { prompt: 'second queued', order: 2 },
    { prompt: 'first queued', order: 1 },
  ])
  assert.equal(afterDeliver2.pending['next-turn'].length, 0)
  assert.deepEqual(afterDeliver2.claimed, [])
  assert.deepEqual(inputHistoryStateSchema.parse(afterDeliver2), afterDeliver2)
})

test('P2 regression: confirmed sent prompt claimed before preStep Stop (or mid-turn steer) stays recallable with zero gap', () => {
  let state = inputHistoryProjectionDefinition.init({}, 0)
  state = inputHistoryProjectionDefinition.apply(state, { type: 'turn/start', seq: 0, data: { turn: 1 } })
  state = inputHistoryProjectionDefinition.apply(state, userMsgEvent(1, 'opening prompt', { id: 'm0' }))

  // User queues a mid-turn steering prompt and DSH claims it in preStep.
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(2, [
    { id: 'm-steer', source: { kind: 'user' }, content: [{ type: 'text', text: 'confirmed steer prompt' }] },
  ], { target: 'next-step', start: 0 }))
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(3, [], {
    target: 'next-step',
    start: 0,
    removedCount: 1,
    outcome: 'claimed',
  }))

  // Even BEFORE user/message arrives — or if the user presses Stop right here
  // (turn/end with aborted, never emitting user/message) — the confirmed prompt
  // is immediately present in `entries` with zero gap.
  assert.deepEqual(readHistoryEntries(state), [
    { prompt: 'confirmed steer prompt', order: 2 },
    { prompt: 'opening prompt', order: 1 },
  ])
  const afterStop = inputHistoryProjectionDefinition.apply(state, {
    type: 'turn/end',
    seq: 4,
    data: { turn: 1, reason: { kind: 'aborted' } },
  })
  assert.deepEqual(readHistoryEntries(afterStop), [
    { prompt: 'confirmed steer prompt', order: 2 },
    { prompt: 'opening prompt', order: 1 },
  ])
  assert.deepEqual(inputHistoryStateSchema.parse(afterStop), afterStop)
})

test('P3 regression: canceling a queued prompt removes it immediately (parent + forked child) and leaves zero plaintext in checkpoint', () => {
  const secretPrompt = 'canceled-sensitive-prompt-text-xyz'
  const parentEvents = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    userMsgEvent(1, 'delivered-turn-1'),
    inboxSpliceEvent(2, [
      { id: 'm-cancel', source: { kind: 'user' }, content: [{ type: 'text', text: secretPrompt }] },
    ], { target: 'next-turn', start: 0 }),
    inboxSpliceEvent(3, [], {
      target: 'next-turn',
      start: 0,
      removedCount: 1,
      outcome: 'canceled',
    }),
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]

  // Verify canceled prompt disappears right at seq 3 (before turn/end) with zero plaintext in checkpoint.
  const rightAfterCancel = fold(parentEvents.slice(0, 4))
  assert.deepEqual(promptsOf(rightAfterCancel), ['delivered-turn-1'])
  assert.deepEqual(rightAfterCancel.pending['next-turn'], [])
  assert.deepEqual(rightAfterCancel.lastCanceled, { id: 'm-cancel', hash: hashPromptText(secretPrompt), order: 2 })
  assert.equal(JSON.stringify(inputHistoryStateSchema.parse(rightAfterCancel)).includes(secretPrompt), false)

  // After turn/end, even the single-step `lastCanceled` digest is cleared.
  const parentAtTurnEnd = fold(parentEvents)
  assert.deepEqual(promptsOf(parentAtTurnEnd), ['delivered-turn-1'])
  assert.equal(parentAtTurnEnd.lastCanceled, null)
  const parentJson = JSON.stringify(inputHistoryStateSchema.parse(parentAtTurnEnd))
  assert.equal(parentJson.includes(secretPrompt), false)
  assert.equal(parentJson.includes('m-cancel'), false)

  // Forked child inherits parent events [0..4] + `session/end-seed { inherited: true }`.
  const childEvents = [
    ...parentEvents,
    { type: 'session/end-seed', seq: 5, time: 1000, data: { inherited: true } },
  ]
  const childState = fold(childEvents, parentEvents.length)
  assert.deepEqual(promptsOf(childState), ['delivered-turn-1'])
  const childJson = JSON.stringify(inputHistoryStateSchema.parse(childState))
  assert.equal(childJson.includes(secretPrompt), false, 'forked child must not recall or retain canceled parent queue input')
  assert.equal(childJson.includes('m-cancel'), false)

  // Even if forked immediately at the cancel event (no turn/end in between), session/end-seed wipes lastCanceled too.
  const immediateForkChild = fold([
    ...parentEvents.slice(0, 4),
    { type: 'session/end-seed', seq: 4, time: 1000, data: { inherited: true } },
  ], 4)
  assert.deepEqual(promptsOf(immediateForkChild), ['delivered-turn-1'])
  assert.equal(immediateForkChild.lastCanceled, null)
  assert.equal(JSON.stringify(inputHistoryStateSchema.parse(immediateForkChild)).includes(secretPrompt), false)
})

test('canceling a queued duplicate of an already-delivered prompt preserves the delivered history entry at its original order', () => {
  const state = fold([
    userMsgEvent(0, 'A'),
    userMsgEvent(1, 'B'),
    inboxSpliceEvent(2, [{ id: 'm-dup', source: { kind: 'user' }, content: [{ type: 'text', text: 'A' }] }]),
    inboxSpliceEvent(3, [], { target: 'next-turn', start: 0, removedCount: 1, outcome: 'canceled' }),
  ])
  assert.deepEqual(readHistoryEntries(state), [
    { prompt: 'B', order: 2 },
    { prompt: 'A', order: 1 },
  ])
})

test('P3 regression: steering a queued message into the current turn preserves original submission order even after remove emits outcome: canceled', () => {
  let state = inputHistoryProjectionDefinition.init({}, 0)

  // Enqueue A (m1, order=1), then enqueue B (m2, order=2) -> submission order is [B, A].
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(1, [
    { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'A' }] },
  ], { target: 'next-turn', start: 0 }))
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(2, [
    { id: 'm2', source: { kind: 'user' }, content: [{ type: 'text', text: 'B' }] },
  ], { target: 'next-turn', start: 1 }))
  assert.deepEqual(promptsOf(state), ['B', 'A'])

  // DSH `updateQueue({ action: { kind: 'steer' } })` removes m1 from `next-turn`
  // with `outcome: 'canceled'` and immediately calls `agent.steer(message)` into `next-step`.
  const afterRemove = inputHistoryProjectionDefinition.apply(
    state,
    inboxSpliceEvent(3, [], { target: 'next-turn', start: 0, removedCount: 1, outcome: 'canceled' }),
  )
  assert.deepEqual(afterRemove.lastCanceled, { id: 'm1', hash: hashPromptText('A'), order: 1 })

  const afterSteer = inputHistoryProjectionDefinition.apply(
    afterRemove,
    inboxSpliceEvent(4, [
      { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'A' }] },
    ], { target: 'next-step', start: 0 }),
  )
  assert.deepEqual(readHistoryEntries(afterSteer), [
    { prompt: 'B', order: 2 },
    { prompt: 'A', order: 1 },
  ])
  assert.equal(afterSteer.lastCanceled, null)

  // Steered m1 is claimed & delivered BEFORE m2 -> order stays [B (2), A (1)].
  const afterClaimA = inputHistoryProjectionDefinition.apply(
    afterSteer,
    inboxSpliceEvent(5, [], { target: 'next-step', start: 0, removedCount: 1 }),
  )
  const afterDeliverA = inputHistoryProjectionDefinition.apply(afterClaimA, userMsgEvent(6, 'A', { id: 'm1' }))
  assert.deepEqual(readHistoryEntries(afterDeliverA), [
    { prompt: 'B', order: 2 },
    { prompt: 'A', order: 1 },
  ])

  const afterClaimB = inputHistoryProjectionDefinition.apply(
    afterDeliverA,
    inboxSpliceEvent(7, [], { target: 'next-turn', start: 0, removedCount: 1 }),
  )
  const afterDeliverB = inputHistoryProjectionDefinition.apply(afterClaimB, userMsgEvent(8, 'B', { id: 'm2' }))
  assert.deepEqual(readHistoryEntries(afterDeliverB), [
    { prompt: 'B', order: 2 },
    { prompt: 'A', order: 1 },
  ])
  assert.deepEqual(afterDeliverB.pending['next-turn'], [])
  assert.deepEqual(afterDeliverB.pending['next-step'], [])
  assert.deepEqual(afterDeliverB.claimed, [])
  assert.deepEqual(inputHistoryStateSchema.parse(afterDeliverB), afterDeliverB)
})

test('editing a queued message in place replaces the unsent draft and keeps subsequent steer/delivery ordered', () => {
  let state = inputHistoryProjectionDefinition.init({}, 0)
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(1, [
    { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'draft A' }] },
  ], { target: 'next-turn', start: 0 }))
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(2, [
    { id: 'm2', source: { kind: 'user' }, content: [{ type: 'text', text: 'draft B' }] },
  ], { target: 'next-turn', start: 1 }))

  // User edits m1 in queue via `agent.inbox.replace('m1', ...)` (same id, new text)
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(3, [
    { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'edited A' }] },
  ], { target: 'next-turn', start: 0, removedCount: 1, outcome: 'canceled' }))
  assert.deepEqual(promptsOf(state), ['edited A', 'draft B'])
  assert.equal(JSON.stringify(state).includes('draft A'), false)

  // Steering edited m1 preserves its order (3) above draft B (2)
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(4, [], {
    target: 'next-turn',
    start: 0,
    removedCount: 1,
    outcome: 'canceled',
  }))
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(5, [
    { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'edited A' }] },
  ], { target: 'next-step', start: 0 }))
  assert.deepEqual(readHistoryEntries(state), [
    { prompt: 'edited A', order: 3 },
    { prompt: 'draft B', order: 2 },
  ])

  // Delivering edited m1 keeps order [edited A (3), draft B (2)]
  state = inputHistoryProjectionDefinition.apply(state, userMsgEvent(6, 'edited A', { id: 'm1' }))
  assert.deepEqual(readHistoryEntries(state), [
    { prompt: 'edited A', order: 3 },
    { prompt: 'draft B', order: 2 },
  ])
  assert.deepEqual(state.pending['next-step'], [])
  assert.equal(state.pending['next-turn'].length, 1)
})

test('P3 regression: CRLF prompts that normalize to exact MAX_PROMPT_LENGTH (50,000) are accepted, while 50,001 after normalization are rejected', () => {
  // Raw length is 50,001 due to one CRLF; normalized LF length is exactly 50,000.
  const singleCrlfAtLimit = `${'a'.repeat(MAX_PROMPT_LENGTH - 2)}\r\nb`
  assert.equal(singleCrlfAtLimit.length, MAX_PROMPT_LENGTH + 1)
  const extractedSingle = extractUserTextFromContent([{ type: 'text', text: singleCrlfAtLimit }])
  assert.notEqual(extractedSingle, null)
  assert.equal(extractedSingle.length, MAX_PROMPT_LENGTH)

  // Many CRLFs (raw length 99,998; normalized length 50,000).
  const manyCrlfAtLimit = `x${'\r\n'.repeat(MAX_PROMPT_LENGTH - 2)}y`
  assert.equal(manyCrlfAtLimit.length, MAX_PROMPT_LENGTH * 2 - 2)
  const extractedMany = extractUserTextFromContent([{ type: 'text', text: manyCrlfAtLimit }])
  assert.notEqual(extractedMany, null)
  assert.equal(extractedMany.length, MAX_PROMPT_LENGTH)

  // Multi-block CRLF summing to exact 50,000 after join + LF normalization.
  const half = MAX_PROMPT_LENGTH / 2
  const multiBlockCrlf = [
    { type: 'text', text: `${'a'.repeat(half - 2)}\r\nb` }, // normalized length = 25,000
    { type: 'text', text: `${'c'.repeat(half - 3)}\r\nd` }, // normalized length = 24,999; + join '\n' = 50,000
  ]
  const extractedMulti = extractUserTextFromContent(multiBlockCrlf)
  assert.notEqual(extractedMulti, null)
  assert.equal(extractedMulti.length, MAX_PROMPT_LENGTH)

  // Normalized length 50,001 is still rejected.
  const oneOverAfterCrlf = `${'a'.repeat(MAX_PROMPT_LENGTH - 1)}\r\nb`
  assert.equal(extractUserTextFromContent([{ type: 'text', text: oneOverAfterCrlf }]), null)

  // Projection records the valid CRLF boundary prompt cleanly.
  const state = fold([userMsgEvent(0, singleCrlfAtLimit)])
  assert.equal(state.entries.length, 1)
  assert.equal(state.entries[0].prompt.length, MAX_PROMPT_LENGTH)
  assert.deepEqual(inputHistoryStateSchema.parse(state), state)
})

test('P3 regression: canceling the 513th item in a large queue uses exact inbox indices without drift or stale recall', () => {
  let state = inputHistoryProjectionDefinition.init({}, 0)
  for (let i = 0; i < 513; i += 1) {
    state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(i + 1, [
      { id: `q-${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `queued-item-${i}` }] },
    ], { target: 'next-turn', start: i }))
  }
  assert.equal(state.pending['next-turn'].length, 513)
  assert.equal(promptsOf(state)[0], 'queued-item-512')

  // Cancel the 513th (index 512) item using DSH's full-queue index.
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(600, [], {
    target: 'next-turn',
    start: 512,
    removedCount: 1,
    outcome: 'canceled',
  }))
  assert.equal(state.pending['next-turn'].length, 512)
  assert.equal(promptsOf(state)[0], 'queued-item-511')
  assert.equal(promptsOf(state).includes('queued-item-512'), false)
  assert.deepEqual(inputHistoryStateSchema.parse(state), state)
})

test('P3 regression: batch-claiming 513 next-step items preserves earliest submission order on delivery without promoting item 0', () => {
  let state = inputHistoryProjectionDefinition.init({}, 0)
  for (let i = 0; i < 513; i += 1) {
    state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(i + 1, [
      { id: `s-${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `step-${i}` }] },
    ], { target: 'next-step', start: i }))
  }
  // Claim all 513 items in a single DSH batch take.
  state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(600, [], {
    target: 'next-step',
    start: 0,
    removedCount: 513,
    outcome: 'claimed',
  }))
  assert.equal(state.pending['next-step'].length, 0)
  assert.equal(state.claimed.length, 513)
  assert.deepEqual(inputHistoryStateSchema.parse(state), state)

  // Deliver all 513 messages in FIFO order; step-0 must keep order 1, NOT jump to top.
  for (let i = 0; i < 513; i += 1) {
    state = inputHistoryProjectionDefinition.apply(state, userMsgEvent(700 + i, `step-${i}`, { id: `s-${i}` }))
  }
  assert.equal(state.claimed.length, 0)
  const finalEntries = readHistoryEntries(state)
  assert.equal(finalEntries.length, MAX_ENTRIES)
  assert.equal(finalEntries[0].prompt, 'step-512')
  assert.equal(finalEntries[0].order, 513)
  assert.equal(finalEntries[MAX_ENTRIES - 1].prompt, 'step-413')
  assert.equal(finalEntries[MAX_ENTRIES - 1].order, 414)
  assert.equal(finalEntries.some(item => item.prompt === 'step-0'), false)
})

test('P3 regression: computeHistoryVersion stays fixed-length (64-char SHA-256) even with 500 four-digit-order pending items and round-trips sinceVersion', async () => {
  let state = inputHistoryProjectionDefinition.init({}, 0)
  // Advance nextOrder past 1000 so pending orders have 4 digits.
  for (let i = 0; i < 1000; i += 1) {
    state = inputHistoryProjectionDefinition.apply(state, userMsgEvent(i, `delivered-${i}`))
  }
  for (let i = 0; i < 500; i += 1) {
    state = inputHistoryProjectionDefinition.apply(state, inboxSpliceEvent(1000 + i, [
      { id: `p-${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `pending-${i}` }] },
    ], { target: 'next-turn', start: i }))
  }

  const version = computeHistoryVersion(state)
  assert.match(version, /^[0-9a-f]{64}$/)
  assert.equal(computeHistoryVersion(null), computeHistoryVersion(inputHistoryProjectionDefinition.init({}, 0)))

  // Host route accepts its own generated version token and returns `{ unchanged: true }`.
  let registeredRoute = null
  const mockCtx = {
    sessionProjections: {
      register: () => ({ stateOf: () => state }),
    },
    connection: {
      fetch: { register: (route) => { registeredRoute = route } },
    },
    sessions: { get: () => ({ id: 's-many-pending' }) },
    get: () => undefined,
  }
  hostPlugin.apply(mockCtx)

  const res = await registeredRoute.fetch(new Request('http://localhost' + API_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's-many-pending', sinceVersion: version }),
  }))
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(body, { unchanged: true, version })
})

test('P3 regression: cold session query hydrates via observeSession(projectionMode: all) before inspectSession and always disposes lease', async () => {
  const coldState = fold([userMsgEvent(0, 'warm-from-checkpoint')])
  const callOrder = []
  let disposedCount = 0
  let failInspect = false
  let registeredRoute = null

  const mockCtx = {
    sessionProjections: {
      register: () => ({ stateOf: () => coldState }),
    },
    connection: {
      fetch: { register: (route) => { registeredRoute = route } },
    },
    sessions: { get: () => undefined },
    get(serviceName) {
      if (serviceName === 'sessionQuery') {
        return {
          async observeSession(sessionId, options) {
            callOrder.push({ fn: 'observeSession', sessionId, projectionMode: options?.projectionMode })
            return {
              source: 'prepared',
              [Symbol.dispose]() {
                disposedCount += 1
                callOrder.push({ fn: 'dispose', sessionId })
              },
            }
          },
          async inspectSession(sessionId, read) {
            callOrder.push({ fn: 'inspectSession', sessionId })
            if (failInspect) throw new Error('boom during inspect')
            return read({ id: sessionId })
          },
        }
      }
      return undefined
    },
  }
  hostPlugin.apply(mockCtx)

  const res1 = await registeredRoute.fetch(new Request('http://localhost' + API_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'cold-1' }),
  }))
  assert.equal(res1.status, 200)
  const body1 = await res1.json()
  assert.deepEqual(body1.entries, [{ prompt: 'warm-from-checkpoint', order: 1 }])
  assert.deepEqual(callOrder, [
    { fn: 'observeSession', sessionId: 'cold-1', projectionMode: 'all' },
    { fn: 'inspectSession', sessionId: 'cold-1' },
    { fn: 'dispose', sessionId: 'cold-1' },
  ])
  assert.equal(disposedCount, 1)

  // Verify lease is still disposed when inspectSession fails.
  failInspect = true
  const res2 = await registeredRoute.fetch(new Request('http://localhost' + API_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'cold-1' }),
  }))
  assert.equal(res2.status, 500)
  assert.equal(disposedCount, 2)
})

test('projection preserves Object.is reference stability on uninteresting events, image-only messages, oversized prompts, and bumps order on fresh head re-send', () => {
  let state = inputHistoryProjectionDefinition.init({}, 0)
  const unrelated = inputHistoryProjectionDefinition.apply(state, { type: 'turn/start', seq: 0, data: { turn: 1 } })
  assert.equal(unrelated, state)

  const imgOnly = inputHistoryProjectionDefinition.apply(state, userMsgEvent(1, [{ type: 'image', url: 'x' }]))
  assert.equal(imgOnly, state)

  const huge = inputHistoryProjectionDefinition.apply(state, userMsgEvent(2, 'a'.repeat(MAX_PROMPT_LENGTH + 1)))
  assert.equal(huge, state)

  state = inputHistoryProjectionDefinition.apply(state, userMsgEvent(3, 'hello'))
  assert.deepEqual(state.entries, [{ prompt: 'hello', order: 1 }])

  const repeat = inputHistoryProjectionDefinition.apply(state, userMsgEvent(4, 'hello'))
  assert.deepEqual(repeat.entries, [{ prompt: 'hello', order: 2 }])
  assert.equal(repeat.nextOrder, 3)
})

test('projection folds visible inherited conversation history in forked sessions and caps at MAX_ENTRIES (100)', () => {
  const events = []
  for (let i = 1; i <= MAX_ENTRIES + 15; i += 1) {
    events.push(userMsgEvent(i - 1, `prompt-${i}`))
  }
  const state = fold(events, 50)
  assert.equal(state.entries.length, MAX_ENTRIES)
  assert.equal(state.entries[0].prompt, `prompt-${MAX_ENTRIES + 15}`)
  assert.equal(state.entries[0].order, MAX_ENTRIES + 15)
  assert.equal(state.entries[MAX_ENTRIES - 1].prompt, 'prompt-16')
  assert.equal(state.entries[MAX_ENTRIES - 1].order, 16)
})

test('extractUserTextFromContent joins text blocks and ignores non-text blocks without allocating huge strings', () => {
  assert.equal(
    extractUserTextFromContent([
      { type: 'text', text: 'part 1  ' },
      { type: 'image', assetId: 'img-1' },
      { type: 'text', text: 'part 2' },
    ]),
    'part 1  \npart 2',
  )
  assert.equal(extractUserTextFromContent([{ type: 'text', text: 'x'.repeat(MAX_PROMPT_LENGTH + 1) }]), null)
  assert.equal(extractUserTextFromContent([]), null)
})

test('stateSchema and viewSchema strictly reject malformed checkpoint payloads and mismatched hashes', () => {
  const validEmpty = {
    entries: [],
    pending: { 'next-turn': [], 'next-step': [] },
    claimed: [],
    lastCanceled: null,
    nextOrder: 1,
  }
  assert.deepEqual(inputHistoryStateSchema.parse(validEmpty), validEmpty)
  assert.throws(() => inputHistoryStateSchema.parse(null))
  assert.throws(() => inputHistoryStateSchema.parse({ ...validEmpty, extra: 1 }))
  assert.throws(() => inputHistoryStateSchema.parse({
    ...validEmpty,
    entries: [{ prompt: 'dup', order: 2 }, { prompt: 'dup', order: 1 }],
    nextOrder: 3,
  }))
  assert.throws(() => inputHistoryStateSchema.parse({
    ...validEmpty,
    entries: [{ prompt: 'a', order: 1 }, { prompt: 'b', order: 2 }],
    nextOrder: 3,
  }))
  assert.throws(() => inputHistoryStateSchema.parse({
    ...validEmpty,
    entries: [{ prompt: 'a', order: 2 }],
    nextOrder: 2,
  }))
  assert.throws(() => inputHistoryStateSchema.parse({
    ...validEmpty,
    entries: [{ prompt: '  untrimmed  ', order: 1 }],
    nextOrder: 2,
  }))
  assert.throws(() => inputHistoryStateSchema.parse({
    ...validEmpty,
    entries: Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ prompt: `p${i}`, order: MAX_ENTRIES + 2 - i })),
    nextOrder: MAX_ENTRIES + 3,
  }))
  // Legacy v3 `{ queued, pendingIds }` shape must be rejected by v4 schema.
  assert.throws(() => inputHistoryStateSchema.parse({
    entries: [],
    queued: [],
    pendingIds: { 'next-turn': [], 'next-step': [] },
    lastCanceled: null,
    nextOrder: 1,
  }))
  assert.throws(() => inputHistoryStateSchema.parse({
    ...validEmpty,
    claimed: [{ id: 'm1', hash: 'not-a-sha256', order: 1 }],
    nextOrder: 2,
  }))
  assert.throws(() => inputHistoryStateSchema.parse({
    ...validEmpty,
    claimed: [
      { id: 'dup', hash: hashPromptText('a'), order: 1 },
      { id: 'dup', hash: hashPromptText('b'), order: 2 },
    ],
    nextOrder: 3,
  }))
  assert.throws(() => inputHistoryStateSchema.parse({
    ...validEmpty,
    pending: {
      'next-turn': [{ id: 'm1', prompt: 'hello', hash: hashPromptText('wrong'), order: 1 }],
      'next-step': [],
    },
    nextOrder: 2,
  }))
  assert.throws(() => inputHistoryStateSchema.parse({
    ...validEmpty,
    entries: [{ prompt: 'a', order: 1 }],
    pending: {
      'next-turn': [{ id: 'm1', prompt: 'b', hash: hashPromptText('b'), order: 1 }],
      'next-step': [],
    },
    nextOrder: 2,
  }))
  assert.throws(() => inputHistoryViewSchema.parse(['legacy-string']))
  assert.throws(() => inputHistoryViewSchema.parse([{ prompt: '', order: 1 }]))
  assert.throws(() => inputHistoryViewSchema.parse('not-an-array'))
})
