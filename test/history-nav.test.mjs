import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createHistoryNav,
  extractSubmittedPrompt,
  findTrailingTriggerOffsetInLastLine,
  mergeSessionHistory,
  mightOpenTriggerMenu,
  prependHistoryPrompt,
} from '../src/shared/history-nav.js'

test('prependHistoryPrompt trims outer whitespace, preserves Markdown hard line breaks, enforces max length, deduplicates globally, and enforces limit', () => {
  assert.deepEqual(prependHistoryPrompt(['a', 'b'], '   '), ['a', 'b'])
  assert.deepEqual(prependHistoryPrompt(['a', 'b', 'c'], '  b  ', 10), ['b', 'a', 'c'])
  assert.deepEqual(prependHistoryPrompt(['a', 'b', 'c'], 'd', 3), ['d', 'a', 'b'])
  // Preserves internal newlines, leading indentation, and Markdown two-space hard line breaks
  assert.deepEqual(
    prependHistoryPrompt(['old'], '\n  line 1  \r\n    line 2  \n', 10),
    ['line 1  \n    line 2', 'old'],
  )
  // Rejects prompts exceeding MAX_PROMPT_LENGTH (50,000) identically to Host
  const huge = 'x'.repeat(50_001)
  assert.deepEqual(prependHistoryPrompt(['old'], huge, 10), ['old'])
})

test('entry rule: ArrowUp enters history only when composer is empty', () => {
  const nav = createHistoryNav(['newest', 'middle', 'oldest'])

  // Non-empty draft: must NOT hijack ArrowUp
  const blocked = nav.stepUp({ currentText: 'in progress draft', isOnFirstLine: true })
  assert.equal(blocked.handled, false)
  assert.equal(nav.getState().browsing, false)

  // Structured content (claim / chip): must NOT hijack ArrowUp
  const blockedChip = nav.stepUp({ currentText: '', isOnFirstLine: true, hasStructuredContent: true })
  assert.equal(blockedChip.handled, false)

  // Empty composer: enters history at index 0 (newest)
  const enter = nav.stepUp({ currentText: '', isOnFirstLine: true })
  assert.equal(enter.handled, true)
  assert.equal(enter.changed, true)
  assert.equal(enter.text, 'newest')
  assert.equal(enter.caretPreference, 'start-if-multiline')
  assert.deepEqual(nav.getState(), {
    browsing: true,
    index: 0,
    total: 3,
    current: 1,
    activePrompt: 'newest',
    savedDraft: '',
  })
})

test('stepping Up to oldest and Down back to empty draft', () => {
  const nav = createHistoryNav(['newest', 'middle', 'oldest'])

  assert.equal(nav.stepUp({ currentText: '', isOnFirstLine: true }).text, 'newest')
  assert.equal(nav.stepUp({ currentText: 'newest', isOnFirstLine: true }).text, 'middle')
  assert.equal(nav.stepUp({ currentText: 'middle', isOnFirstLine: true }).text, 'oldest')

  // At oldest: consumes ArrowUp without changing text or losing browsing state
  const atOldest = nav.stepUp({ currentText: 'oldest', isOnFirstLine: true })
  assert.equal(atOldest.handled, true)
  assert.equal(atOldest.changed, false)
  assert.equal(nav.getState().index, 2)

  // Stepping Down returns caretPreference === 'end'
  const down1 = nav.stepDown({ isOnLastLine: true })
  assert.equal(down1.handled, true)
  assert.equal(down1.changed, true)
  assert.equal(down1.text, 'middle')
  assert.equal(down1.caretPreference, 'end')

  const down2 = nav.stepDown({ isOnLastLine: true })
  assert.equal(down2.text, 'newest')
  assert.equal(down2.caretPreference, 'end')

  // Leaving index 0 restores empty draft and exits browsing
  const exit = nav.stepDown({ isOnLastLine: true })
  assert.equal(exit.handled, true)
  assert.equal(exit.changed, true)
  assert.equal(exit.text, '')
  assert.equal(nav.getState().browsing, false)

  // ArrowDown when not browsing does nothing
  assert.equal(nav.stepDown({ isOnLastLine: true }).handled, false)
})

test('multi-line entries yield ArrowUp/ArrowDown until caret reaches first/last visual line', () => {
  const nav = createHistoryNav(['line1\nline2\nline3', 'older'])

  nav.stepUp({ currentText: '', isOnFirstLine: true })
  assert.equal(nav.getState().index, 0)

  // Not on first line -> yields ArrowUp to editor
  assert.equal(nav.stepUp({ currentText: 'line1\nline2\nline3', isOnFirstLine: false }).handled, false)
  assert.equal(nav.getState().index, 0)

  // Not on last line -> yields ArrowDown to editor
  assert.equal(nav.stepDown({ isOnLastLine: false }).handled, false)
  assert.equal(nav.getState().index, 0)

  // On first line -> steps to older entry
  const older = nav.stepUp({ currentText: 'line1\nline2\nline3', isOnFirstLine: true })
  assert.equal(older.handled, true)
  assert.equal(older.text, 'older')

  // On last line -> steps forward back to multi-line entry with caret at end
  const back = nav.stepDown({ isOnLastLine: true })
  assert.equal(back.handled, true)
  assert.equal(back.text, 'line1\nline2\nline3')
  assert.equal(back.caretPreference, 'end')
})

test('observeComposer ignores own programmatic setDraft and exits immediately on manual edit or submit', () => {
  const nav = createHistoryNav(['first', 'second'])

  nav.stepUp({ currentText: '', isOnFirstLine: true })
  // Our own programmatic setDraft completes -> stays browsing
  assert.equal(nav.observeComposer({ draft: 'first', phase: 'plain' }), false)
  assert.equal(nav.getState().browsing, true)

  // User types one character -> exits browsing immediately
  assert.equal(nav.observeComposer({ draft: 'first!', phase: 'plain' }), true)
  assert.equal(nav.getState().browsing, false)

  // Re-enter and check phase transition exits browsing
  nav.stepUp({ currentText: '', isOnFirstLine: true })
  nav.observeComposer({ draft: 'first', phase: 'plain' })
  assert.equal(nav.observeComposer({ draft: 'first', phase: 'sending' }), true)
  assert.equal(nav.getState().browsing, false)
})

test('setHistory preserves active prompt index when background refresh arrives during browsing', () => {
  const nav = createHistoryNav(['p2', 'p1'])
  nav.stepUp({ currentText: '', isOnFirstLine: true }) // browsing 'p2' (index 0)

  // Background refresh prepends a newer prompt 'p3' from another session
  nav.setHistory(['p3', 'p2', 'p1'])
  assert.equal(nav.getState().browsing, true)
  assert.equal(nav.getState().index, 1)
  assert.equal(nav.getState().activePrompt, 'p2')

  // If history is cleared, browsing cleanly resets
  nav.setHistory([])
  assert.equal(nav.getState().browsing, false)
})

test('extractSubmittedPrompt avoids duplicating claimed command tokens already in draft', () => {
  assert.equal(extractSubmittedPrompt({ draft: 'hello world', claim: null }), 'hello world')
  assert.equal(extractSubmittedPrompt({ draft: '', claim: { token: '/plan' } }), '/plan')
  assert.equal(extractSubmittedPrompt({ draft: '/goal', claim: { token: '/goal' } }), '/goal')
  assert.equal(
    extractSubmittedPrompt({ draft: '/goal ship feature', claim: { token: '/goal' } }),
    '/goal ship feature',
  )
  assert.equal(
    extractSubmittedPrompt({ draft: 'ship feature', claim: { token: '/goal' } }),
    '/goal ship feature',
  )
})

test('mightOpenTriggerMenu predicts slash commands and trailing @ mentions without false positives on emails', () => {
  assert.equal(mightOpenTriggerMenu('/plan'), true)
  assert.equal(mightOpenTriggerMenu('/goal run tests'), true)
  assert.equal(mightOpenTriggerMenu('inspect @src/index.js'), true)
  assert.equal(mightOpenTriggerMenu('@README.md'), true)
  assert.equal(mightOpenTriggerMenu('send to user@example.com'), false)
  assert.equal(mightOpenTriggerMenu('inspect @src/index.js please'), false)
  assert.equal(mightOpenTriggerMenu('/plan\nsecond line'), false)
  assert.equal(mightOpenTriggerMenu('plain prompt'), false)
})

test('insertBackground updates history while browsing without jumping draft, so returning to empty immediately recalls the new prompt', () => {
  const nav = createHistoryNav(['old-2', 'old-1'])
  const first = nav.stepUp({ currentText: '', isOnFirstLine: true })
  assert.equal(first.text, 'old-2')
  assert.equal(nav.getState().index, 0)

  // Another tab submits 'fresh-from-other-tab' while this tab is actively browsing 'old-2'.
  nav.insertBackground('fresh-from-other-tab', 100)
  assert.equal(nav.getState().browsing, true)
  assert.equal(nav.getState().activePrompt, 'old-2')
  assert.equal(nav.getState().index, 1)

  // Stepping down moves directly to the newly received prompt, then back to empty draft.
  const down1 = nav.stepDown({ isOnLastLine: true })
  assert.equal(down1.text, 'fresh-from-other-tab')
  const down2 = nav.stepDown({ isOnLastLine: true })
  assert.equal(down2.text, '')
  assert.equal(nav.getState().browsing, false)

  // Pressing ArrowUp from empty draft immediately surfaces the newly received prompt.
  const upAgain = nav.stepUp({ currentText: '', isOnFirstLine: true })
  assert.equal(upAgain.text, 'fresh-from-other-tab')
})

test('background insert that evicts the currently viewed oldest entry keeps ArrowDown navigation intact back to empty draft', () => {
  // 10 entries: p10 (newest) .. p1 (oldest)
  const initial = Array.from({ length: 10 }, (_, i) => `p${10 - i}`)
  const nav = createHistoryNav(initial)

  // Step all the way to the oldest entry (p1)
  let currentText = ''
  for (let i = 0; i < 10; i += 1) {
    const res = nav.stepUp({ currentText, isOnFirstLine: true })
    assert.equal(res.handled, true)
    assert.equal(res.changed, true)
    currentText = res.text
    nav.observeComposer({ draft: currentText, phase: 'plain' })
  }
  assert.equal(currentText, 'p1')
  assert.equal(nav.getState().browsing, true)

  // Another tab submits p11 with maxEntries = 10 -> p1 is pushed out of the list!
  nav.insertBackground('p11', 10)
  assert.equal(nav.getState().browsing, true)
  assert.equal(nav.getState().activePrompt, 'p1')
  // Untouched draft keeps browsing active
  assert.equal(nav.observeComposer({ draft: 'p1', phase: 'plain' }), false)
  assert.equal(nav.getState().browsing, true)

  // Pressing ArrowUp at evicted oldest stays cleanly consumed without breaking state
  const stillOldest = nav.stepUp({ currentText: 'p1', isOnFirstLine: true })
  assert.equal(stillOldest.handled, true)
  assert.equal(stillOldest.changed, false)

  // Pressing ArrowDown steps cleanly through p2 .. p11 and back to '' (empty draft)
  const walked = []
  for (let i = 0; i < 11; i += 1) {
    const down = nav.stepDown({ isOnLastLine: true })
    assert.equal(down.handled, true)
    assert.equal(down.changed, true)
    walked.push(down.text)
    nav.observeComposer({ draft: down.text, phase: 'plain' })
  }
  assert.deepEqual(walked, ['p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11', ''])
  assert.equal(nav.getState().browsing, false)
})

test('findTrailingTriggerOffsetInLastLine locates safe last-line offsets for multi-line @ and / suffixes', () => {
  assert.equal(findTrailingTriggerOffsetInLastLine('line 1\ncheck @README.md'), 6)
  assert.equal(findTrailingTriggerOffsetInLastLine('line 1\n@README.md'), 0)
  assert.equal(findTrailingTriggerOffsetInLastLine('line 1\ncheck @"my file.md"'), 6)
  assert.equal(findTrailingTriggerOffsetInLastLine('line 1\n/plan'), 0)
  assert.equal(findTrailingTriggerOffsetInLastLine('/plan'), 0)
  assert.equal(findTrailingTriggerOffsetInLastLine('line 1\nsee https://example.com/a/b'), -1)
  assert.equal(findTrailingTriggerOffsetInLastLine('line 1\nemail user@example.com'), -1)
  assert.equal(findTrailingTriggerOffsetInLastLine('line 1\nplain tail'), -1)
})

test('mergeSessionHistory interleaves durable entries and local slash commands in exact order (including P2 re-sent head and full-list scenarios)', () => {
  // Without local slash commands, directly mirrors durable prompts.
  assert.deepEqual(
    mergeSessionHistory([{ prompt: 'm2', order: 2 }, { prompt: 'm1', order: 1 }], [], 100),
    ['m2', 'm1'],
  )

  // Local slash command recorded before initial projection arrives (afterOrder: null) stays in front.
  assert.deepEqual(
    mergeSessionHistory(
      [{ prompt: 'm2', order: 2 }, { prompt: 'm1', order: 1 }],
      [{ prompt: '/plan', afterOrder: null, localSeq: 1 }],
      100,
    ),
    ['/plan', 'm2', 'm1'],
  )

  // Durable prompt arriving after a local slash command prepends ahead of it.
  assert.deepEqual(
    mergeSessionHistory(
      [{ prompt: 'm2', order: 2 }, { prompt: 'm1', order: 1 }],
      [{ prompt: '/plan', afterOrder: 1, localSeq: 1 }],
      100,
    ),
    ['m2', '/plan', 'm1'],
  )

  // P2 exact regression: session had [A (1)], tab ran /plan (afterOrder: 1),
  // then another client sent B (2) and re-sent A (3).
  // B must appear right after A and ahead of /plan — NEVER pushed to the tail.
  assert.deepEqual(
    mergeSessionHistory(
      [{ prompt: 'A', order: 3 }, { prompt: 'B', order: 2 }],
      [{ prompt: '/plan', afterOrder: 1, localSeq: 1 }],
      100,
    ),
    ['A', 'B', '/plan'],
  )

  // P2 full-list regression: when durable history is already at full capacity
  // (limit = 3), sending B and re-sending old head A must NOT drop B.
  assert.deepEqual(
    mergeSessionHistory(
      [{ prompt: 'A', order: 5 }, { prompt: 'B', order: 4 }, { prompt: 'C', order: 2 }],
      [{ prompt: '/plan', afterOrder: 3, localSeq: 1 }],
      3,
    ),
    ['A', 'B', '/plan'],
  )

  // Slash command that also produces a newer durable prompt deduplicates cleanly.
  assert.deepEqual(
    mergeSessionHistory(
      [{ prompt: '/skill', order: 2 }, { prompt: 'm1', order: 1 }],
      [{ prompt: '/skill', afterOrder: 1, localSeq: 1 }],
      100,
    ),
    ['/skill', 'm1'],
  )
})
