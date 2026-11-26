import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HistoryStore,
  canonicalizeCwd,
  extractEventTime,
  extractPromptFromSessionEvent,
  extractQueuedUserMessagesFromSessionEvent,
} from '../src/host/history-store.js'
import { DEFAULT_MAX_ENTRIES, normalizePrompt, normalizeWorkspacePath } from '../src/shared/constants.js'

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-input-history-test-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('extractPromptFromSessionEvent preserves user prompts starting with <system-reminder> and filters non-user sources', () => {
  assert.equal(
    extractPromptFromSessionEvent({
      type: 'user/message',
      data: {
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '<system-reminder>user literal text</system-reminder>  \r\n  indented line' },
        ],
      },
    }),
    '<system-reminder>user literal text</system-reminder>  \n  indented line',
  )

  assert.equal(
    extractPromptFromSessionEvent({
      type: 'user/message',
      data: {
        role: 'user',
        source: { kind: 'runtime-context' },
        content: [{ type: 'text', text: '<system-reminder>runtime context</system-reminder>' }],
      },
    }),
    null,
  )

  assert.equal(
    extractPromptFromSessionEvent({
      type: 'user/message',
      data: {
        role: 'user',
        source: { kind: 'goal-continuation' },
        content: [{ type: 'text', text: 'Continue goal' }],
      },
    }),
    null,
  )

  assert.equal(
    extractPromptFromSessionEvent({
      type: 'assistant/message',
      data: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Hi' }] },
    }),
    null,
  )

  assert.deepEqual(
    extractQueuedUserMessagesFromSessionEvent({
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-turn',
        start: 0,
        inserted: [
          { id: 'msg-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'queued  \r\nline 2' }] },
          { id: 'msg-2', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'ctx' }] },
        ],
      },
    }),
    [{ prompt: 'queued  \nline 2', messageId: 'msg-1' }],
  )
})

test('normalizePrompt unifies CRLF and preserves Markdown hard line breaks and indentation', () => {
  assert.equal(DEFAULT_MAX_ENTRIES, 100)
  assert.equal(normalizePrompt('line1  \r\n  line2  \rline3  '), 'line1  \n  line2  \nline3')
  assert.equal(normalizePrompt('x'.repeat(50_001)), null)
  assert.equal(extractEventTime({ time: 5000, timestamp: 1000 }, 999), 5000)
  assert.equal(extractEventTime({ timestamp: 2000 }, 999), 2000)
  assert.equal(extractEventTime({}, 999), 999)
})

test('HistoryStore persists compact atomic JSON, deduplicates globally, keeps per-scope recency independent, and reloads cleanly', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath })

    await store.record({ prompt: 'alpha', sessionId: 's1', cwd: '/proj/a', timestamp: 1000, source: 'client' })
    await store.record({ prompt: 'beta', sessionId: 's2', cwd: '/proj/b', timestamp: 2000, source: 'client' })
    await store.record({ prompt: 'gamma', sessionId: 's1', cwd: '/proj/a', timestamp: 3000, source: 'client' })
    // Re-submitting 'alpha' in s2 (/proj/b) moves it to top globally & in s2 (/proj/b),
    // while leaving s1 (/proj/a)'s own chronological order ['gamma', 'alpha'] intact.
    await store.record({ prompt: 'alpha', sessionId: 's2', cwd: '/proj/b', timestamp: 10_000, source: 'client' })

    assert.deepEqual(store.list({ scope: 'global' }).prompts, ['alpha', 'gamma', 'beta'])
    assert.deepEqual(store.list({ scope: 'workspace', cwd: '/proj/a' }).prompts, ['gamma', 'alpha'])
    assert.deepEqual(store.list({ scope: 'workspace', cwd: '/proj/b' }).prompts, ['alpha', 'beta'])
    assert.deepEqual(store.list({ scope: 'session', sessionId: 's1' }).prompts, ['gamma', 'alpha'])
    assert.deepEqual(store.list({ scope: 'session', sessionId: 's2' }).prompts, ['alpha', 'beta'])

    // Verify compact on-disk structure and clean reload preserving independent per-scope order
    const raw = JSON.parse(await readFile(filePath, 'utf8'))
    assert.equal(raw.schemaVersion, 1)
    assert.equal(Array.isArray(raw.entries), true)
    assert.equal(raw.entries.length, 3)
    assert.equal(raw.entries[0].prompt, 'alpha')
    assert.ok(raw.entries[0].sessionRecency && typeof raw.entries[0].sessionRecency === 'object')
    assert.ok(raw.entries[0].cwdRecency && typeof raw.entries[0].cwdRecency === 'object')

    const reloaded = await HistoryStore.open({ filePath })
    assert.deepEqual(reloaded.list({ scope: 'global' }).prompts, ['alpha', 'gamma', 'beta'])
    assert.deepEqual(reloaded.list({ scope: 'workspace', cwd: '/proj/a' }).prompts, ['gamma', 'alpha'])
    assert.deepEqual(reloaded.list({ scope: 'session', sessionId: 's1' }).prompts, ['gamma', 'alpha'])
  })
})

test('HistoryStore strictly enforces maxEntries without hidden floor and supports live trim()', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath, maxEntries: 15 })

    for (let i = 1; i <= 25; i += 1) {
      await store.record({ prompt: `prompt-${i}`, sessionId: 's1', timestamp: i * 10_000, maxEntries: 15 })
    }
    assert.equal(store.size, 15)
    assert.equal(store.list({ scope: 'global', limit: 20 }).prompts[0], 'prompt-25')
    assert.equal(store.list({ scope: 'global', limit: 20 }).prompts.at(-1), 'prompt-11')

    const trimmed = await store.trim(10)
    assert.equal(trimmed.trimmed, 5)
    assert.equal(store.size, 10)
    assert.equal(store.list({ scope: 'global', limit: 20 }).prompts.at(-1), 'prompt-16')
  })
})

test('HistoryStore suppresses only complementary client+host double capture and preserves fast A -> B -> A ordering within 5s', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath })

    // Complementary client + session-event for the exact same submission deduplicates and backfills missing cwd
    const first = await store.record({ prompt: '继续', sessionId: 's1', cwd: '', timestamp: 100_000, source: 'client' })
    const dup = await store.record({ prompt: '继续', sessionId: 's1', cwd: '/proj/a', timestamp: 100_080, source: 'session-event' })
    assert.equal(first.recorded, true)
    assert.equal(dup.recorded, false)
    assert.equal(dup.deduplicated, true)
    assert.deepEqual(store.list({ scope: 'workspace', cwd: '/proj/a' }).prompts, ['继续'])

    // User sends another message 1s later
    const mid = await store.record({ prompt: '另一条消息', sessionId: 's1', cwd: '/proj/a', timestamp: 101_000, source: 'client' })
    const midDup = await store.record({ prompt: '另一条消息', sessionId: 's1', cwd: '/proj/a', timestamp: 101_050, source: 'session-event' })
    assert.equal(mid.recorded, true)
    assert.equal(midDup.deduplicated, true)
    assert.deepEqual(store.list({ scope: 'session', sessionId: 's1' }).prompts, ['另一条消息', '继续'])

    // User sends '继续' again 2s later (still well within 5s of the first '继续'):
    // MUST NOT be suppressed as duplicate capture; must move '继续' back to the top!
    const again = await store.record({ prompt: '继续', sessionId: 's1', cwd: '/proj/a', timestamp: 103_000, source: 'client' })
    const againDup = await store.record({ prompt: '继续', sessionId: 's1', cwd: '/proj/a', timestamp: 103_060, source: 'session-event' })
    assert.equal(again.recorded, true)
    assert.equal(againDup.deduplicated, true)
    assert.deepEqual(store.list({ scope: 'global' }).prompts, ['继续', '另一条消息'])
    assert.deepEqual(store.list({ scope: 'session', sessionId: 's1' }).prompts, ['继续', '另一条消息'])
    assert.deepEqual(store.list({ scope: 'workspace', cwd: '/proj/a' }).prompts, ['继续', '另一条消息'])

    const persisted = JSON.parse(await readFile(filePath, 'utf8'))
    const continueEntry = persisted.entries.find(e => e.prompt === '继续')
    assert.equal(continueEntry.useCount, 2)
  })
})

test('HistoryStore carries forward from prior v*/history.json, upgrades flat arrays, and clearAll wipes sibling version files', async () => {
  await withTempDir(async (dir) => {
    const packageDir = join(dir, 'plugins', '@kabxx', 'dsh-input-history')
    const v1Path = join(packageDir, 'v0.1.0', 'history.json')
    const v2Path = join(packageDir, 'v0.2.0', 'history.json')

    // Seed an existing v0.1.0 file using earlier flat sessions/cwds shape
    await mkdir(join(packageDir, 'v0.1.0'), { recursive: true })
    await writeFile(v1Path, JSON.stringify({
      schemaVersion: 1,
      seeded: true,
      nextSeq: 5,
      entries: [
        {
          prompt: 'secret prompt  \r\n  line2',
          createdAt: 1000,
          updatedAt: 2000,
          seq: 2,
          sessionId: 's1',
          cwd: '/repo',
          useCount: 1,
          sessions: ['s1'],
          cwds: ['/repo'],
        },
      ],
    }))

    // Upgrade to v0.2.0 carries forward entries cleanly (preserving Markdown hard line breaks)
    const upgraded = await HistoryStore.open({ filePath: v2Path, packageDir, maxEntries: 100 })
    assert.equal(upgraded.isSeeded(), true)
    assert.deepEqual(upgraded.list({ scope: 'global' }).prompts, ['secret prompt  \n  line2'])
    assert.deepEqual(upgraded.list({ scope: 'workspace', cwd: '/repo' }).prompts, ['secret prompt  \n  line2'])

    // Clearing in v0.2.0 must also remove v0.1.0/history.json so no plaintext survives on disk
    const cleared = await upgraded.clearAll()
    assert.equal(cleared.cleared, 1)
    assert.equal(upgraded.size, 0)
    await assert.rejects(() => access(v1Path), /ENOENT/)

    // Reopening v0.1.0 after v0.2.0 clear stays empty and seeded (does not recover old plaintext)
    const reopenedV1 = await HistoryStore.open({ filePath: v1Path, packageDir, maxEntries: 100 })
    assert.equal(reopenedV1.isSeeded(), true)
    assert.deepEqual(reopenedV1.list({ scope: 'global' }).prompts, [])
  })
})

test('HistoryStore one-time backfill tracks working-directory/change events, skips subagents, uses event.time, exits early, and respects clearAll', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath, maxEntries: 10 })

    const openedIds = []
    const logs = {
      'main-1': [
        {
          type: 'user/message',
          time: 500_000,
          data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'before-cd' }] },
        },
        {
          type: 'working-directory/change',
          time: 500_500,
          data: { cwd: '/repo-switched' },
        },
        ...Array.from({ length: 9 }, (_, idx) => ({
          type: 'user/message',
          time: 501_000 + idx * 1000,
          data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `after-cd-${idx}` }] },
        })),
      ],
      'main-2-old': [
        {
          type: 'user/message',
          time: 100_000,
          data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'very old prompt' }] },
        },
      ],
      'sub-1': [
        {
          type: 'user/message',
          time: 900_000,
          data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'delegated subagent prompt' }] },
        },
      ],
    }

    const mockPersistence = {
      async list() {
        return [
          { header: { id: 'main-1', cwd: '/repo-initial', updatedAt: 509_000 } },
          { header: { id: 'main-2-old', cwd: '/repo-initial', updatedAt: 100_000 } },
          { header: { id: 'sub-1', cwd: '/repo-initial', origin: 'subagent', updatedAt: 900_000 } },
        ]
      },
      async open(id, mode) {
        assert.equal(mode, 'read')
        openedIds.push(id)
        return {
          async read() {
            return { eventState: 'detached', events: logs[id] || [] }
          },
          async close() {},
        }
      },
    }

    const res = await store.backfillFromSessions(mockPersistence, { maxEntries: 10 })
    assert.equal(res.skipped, false)
    assert.equal(res.imported, 10)
    // Early exit skipped opening main-2-old AND sub-1 was never opened
    assert.deepEqual(openedIds, ['main-1'])
    assert.equal(store.size, 10)
    assert.equal(store.list({ scope: 'global', limit: 10 }).prompts[0], 'after-cd-8')
    // Workspace attribution tracks working-directory/change cleanly
    assert.deepEqual(store.list({ scope: 'workspace', cwd: '/repo-initial' }).prompts, ['before-cd'])
    assert.equal(store.list({ scope: 'workspace', cwd: '/repo-switched' }).prompts.length, 9)
    assert.equal(store.list({ scope: 'workspace', cwd: '/repo-switched' }).prompts[0], 'after-cd-8')

    // Clear history keeps seeded=true so a subsequent backfill does not resurrect old prompts
    const cleared = await store.clearAll()
    assert.equal(cleared.cleared, 10)
    assert.equal(store.size, 0)
    const secondBackfill = await store.backfillFromSessions(mockPersistence, { maxEntries: 10 })
    assert.equal(secondBackfill.skipped, true)
    assert.equal(store.size, 0)
  })
})

test('Two HistoryStore instances sharing one history.json merge concurrent writes and never resurrect cleared prompts', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0', 'history.json')
    const storeA = await HistoryStore.open({ filePath })
    const storeB = await HistoryStore.open({ filePath })

    // Concurrent writes from two Host instances must both survive on disk.
    const [resA, resB] = await Promise.all([
      storeA.record({ prompt: 'from-host-A', sessionId: 'sA', cwd: '/a', timestamp: 1000, source: 'client' }),
      storeB.record({ prompt: 'from-host-B', sessionId: 'sB', cwd: '/b', timestamp: 2000, source: 'client' }),
    ])
    assert.equal(resA.recorded, true)
    assert.equal(resB.recorded, true)

    const diskAfterBoth = await HistoryStore.open({ filePath })
    const bothPrompts = diskAfterBoth.list({ scope: 'global' }).prompts
    assert.equal(bothPrompts.length, 2)
    assert.deepEqual(new Set(bothPrompts), new Set(['from-host-B', 'from-host-A']))

    // Store A clears history; Store B (still holding old memory) writes a new prompt ->
    // old prompts MUST NOT come back.
    await storeA.clearAll()
    await storeB.record({ prompt: 'after-clear-B', sessionId: 'sB', cwd: '/b', timestamp: 3000, source: 'client' })

    const diskAfterClearAndWrite = await HistoryStore.open({ filePath })
    assert.deepEqual(diskAfterClearAndWrite.list({ scope: 'global' }).prompts, ['after-clear-B'])

    // Store A picks up Store B's write via stat-based syncFromDiskIfChanged().
    const updated = await storeA.syncFromDiskIfChanged()
    assert.equal(updated, true)
    assert.deepEqual(storeA.list({ scope: 'global' }).prompts, ['after-clear-B'])
  })
})

test('Failed disk write leaves in-memory list and dual-capture dedupe untouched so retry succeeds', async () => {
  await withTempDir(async (dir) => {
    const versionDir = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0')
    const filePath = join(versionDir, 'history.json')
    const store = await HistoryStore.open({ filePath })

    await store.record({ prompt: 'baseline', sessionId: 's1', cwd: '/repo', timestamp: 1000, source: 'client' })
    assert.deepEqual(store.list({ scope: 'global' }).prompts, ['baseline'])

    // Make versionDir read-only to force write failure (skip only if running as root where chmod 0500 still allows writes).
    await chmod(versionDir, 0o500)
    let writeFailed = false
    try {
      await store.record({ prompt: 'transient-fail', sessionId: 's1', cwd: '/repo', timestamp: 5000, source: 'client' })
    } catch {
      writeFailed = true
    } finally {
      await chmod(versionDir, 0o700)
    }

    assert.equal(writeFailed, true, 'expected write to fail on read-only directory')
    // Failed prompt MUST NOT appear in memory list.
    assert.deepEqual(store.list({ scope: 'global' }).prompts, ['baseline'])

    // Complementary live path arrives 50ms later after disk recovers ->
    // MUST NOT be suppressed as duplicate and MUST persist cleanly.
    const retryRes = await store.record({
      prompt: 'transient-fail',
      sessionId: 's1',
      cwd: '/repo',
      timestamp: 5050,
      source: 'session-event',
    })
    assert.equal(retryRes.recorded, true)
    assert.deepEqual(store.list({ scope: 'global' }).prompts, ['transient-fail', 'baseline'])

    const reopened = await HistoryStore.open({ filePath })
    assert.deepEqual(reopened.list({ scope: 'global' }).prompts, ['transient-fail', 'baseline'])
  })
})

test('Transient session read error during backfill is retried on next restart and dropped on clearAll', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0', 'history.json')
    let flakyShouldFail = true
    const opened = []

    const mockPersistence = {
      async list() {
        return [
          { header: { id: 's-ok', cwd: '/repo', updatedAt: 2000 } },
          { header: { id: 's-flaky', cwd: '/repo', updatedAt: 3000 } },
        ]
      },
      async open(id) {
        opened.push(id)
        if (id === 's-flaky' && flakyShouldFail) {
          throw new Error('EIO: transient read error')
        }
        return {
          async read() {
            const text = id === 's-ok' ? 'from-ok-session' : 'from-flaky-session'
            const time = id === 's-ok' ? 2000 : 3000
            return {
              events: [{
                type: 'user/message',
                time,
                data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
              }],
            }
          },
          async close() {},
        }
      },
    }

    // Startup #1: s-flaky fails transiently; s-ok is imported and s-flaky is persisted for retry.
    const store1 = await HistoryStore.open({ filePath })
    const res1 = await store1.backfillFromSessions(mockPersistence, { maxEntries: 100 })
    assert.equal(res1.skipped, false)
    assert.equal(res1.imported, 1)
    assert.equal(res1.pendingRetries, 1)
    assert.deepEqual(store1.list({ scope: 'global' }).prompts, ['from-ok-session'])

    // Startup #2: s-flaky recovers -> ONLY s-flaky is reopened, NOT s-ok!
    flakyShouldFail = false
    opened.length = 0
    const store2 = await HistoryStore.open({ filePath })
    const res2 = await store2.backfillFromSessions(mockPersistence, { maxEntries: 100 })
    assert.equal(res2.skipped, false)
    assert.equal(res2.imported, 1)
    assert.equal(res2.pendingRetries, 0)
    assert.deepEqual(opened, ['s-flaky'])
    assert.deepEqual(store2.list({ scope: 'global' }).prompts, ['from-flaky-session', 'from-ok-session'])

    // Startup #3: everything resolved -> skipped with zero session opens.
    opened.length = 0
    const store3 = await HistoryStore.open({ filePath })
    const res3 = await store3.backfillFromSessions(mockPersistence, { maxEntries: 100 })
    assert.equal(res3.skipped, true)
    assert.deepEqual(opened, [])

    // Also verify clearAll() aborts concurrent backfill and wipes pending retries so nothing resurrects.
    const filePath2 = join(dir, 'plugins', '@kabxx', 'dsh-input-history2', 'v0.1.0', 'history.json')
    const store4 = await HistoryStore.open({ filePath: filePath2 })
    let releaseRead
    const slowPersistence = {
      async list() {
        return [{ header: { id: 's-slow', cwd: '/repo', updatedAt: 4000 } }]
      },
      async open() {
        await new Promise((resolve) => { releaseRead = resolve })
        return {
          async read() {
            return {
              events: [{
                type: 'user/message',
                time: 4000,
                data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'must-not-resurrect' }] },
              }],
            }
          },
          async close() {},
        }
      },
    }
    const backfillPromise = store4.backfillFromSessions(slowPersistence, { maxEntries: 100 })
    // Wait until slowPersistence.open is paused
    while (!releaseRead) await new Promise(r => setImmediate(r))
    await store4.clearAll()
    releaseRead()
    const bfResult = await backfillPromise
    assert.equal(bfResult.skipped, true)
    assert.deepEqual(store4.list({ scope: 'global' }).prompts, [])
  })
})

test('clearAll infers packageDir, removes orphan temp & sibling files, and blocks stale sibling-version resurrection', async () => {
  await withTempDir(async (dir) => {
    const pkgDir = join(dir, 'plugins', '@kabxx', 'dsh-input-history')
    const v1Path = join(pkgDir, 'v0.1.0', 'history.json')
    const v2Path = join(pkgDir, 'v0.2.0', 'history.json')
    const v1Tmp = join(pkgDir, 'v0.1.0', 'history.json.tmp.1234.abcd')
    const v2Tmp = join(pkgDir, 'v0.2.0', 'history.json.tmp.5678.ef01')
    const rootFile = join(pkgDir, 'history.json')

    const v1Store = await HistoryStore.open({ filePath: v1Path })
    await v1Store.record({ prompt: 'top-secret-plaintext', sessionId: 's1', cwd: '/r', timestamp: 1000 })
    await writeFile(v1Tmp, '{"entries":[{"prompt":"temp-secret-1"}]}')
    await mkdir(join(pkgDir, 'v0.2.0'), { recursive: true })
    await writeFile(v2Tmp, '{"entries":[{"prompt":"temp-secret-2"}]}')
    await writeFile(rootFile, '{"entries":[{"prompt":"root-secret"}]}')

    // Open v0.2.0 WITHOUT passing packageDir (auto-inferred from v0.2.0 parent dir)
    const v2Store = await HistoryStore.open({ filePath: v2Path })
    assert.deepEqual(v2Store.list({ scope: 'global' }).prompts, ['top-secret-plaintext'])

    await v2Store.clearAll()
    await assert.rejects(() => access(v1Path), /ENOENT/)
    await assert.rejects(() => access(v1Tmp), /ENOENT/)
    await assert.rejects(() => access(v2Tmp), /ENOENT/)
    await assert.rejects(() => access(rootFile), /ENOENT/)

    // Stale already-open v0.1.0 instance writing later MUST NOT resurrect 'top-secret-plaintext'.
    await v1Store.record({ prompt: 'fresh-after-v2-clear', sessionId: 's1', cwd: '/r', timestamp: 2000 })
    const diskV1 = await HistoryStore.open({ filePath: v1Path })
    assert.deepEqual(diskV1.list({ scope: 'global' }).prompts, ['fresh-after-v2-clear'])
  })
})

test('clearAll rejects when a residual temp file fails to delete, and scrubs writable plaintext', async () => {
  await withTempDir(async (dir) => {
    const pkgDir = join(dir, 'plugins', '@kabxx', 'dsh-input-history')
    const v1Dir = join(pkgDir, 'v0.1.0')
    const v2Path = join(pkgDir, 'v0.2.0', 'history.json')
    const v1TmpWritable = join(v1Dir, 'history.json.tmp.111.aaaa')
    const v1TmpReadonly = join(v1Dir, 'history.json.tmp.222.bbbb')

    await mkdir(v1Dir, { recursive: true })
    await writeFile(v1TmpWritable, '{"entries":[{"prompt":"writable-temp-secret"}]}', { mode: 0o600 })
    await writeFile(v1TmpReadonly, '{"entries":[{"prompt":"readonly-temp-secret"}]}', { mode: 0o400 })

    const v2Store = await HistoryStore.open({ filePath: v2Path })
    await v2Store.record({ prompt: 'live-secret', sessionId: 's1', cwd: '/r', timestamp: 1000 })

    // Block unlink inside v0.1.0 by removing write permission on the sibling directory.
    await chmod(v1Dir, 0o500)
    try {
      await assert.rejects(
        () => v2Store.clearAll(),
        /Failed to remove residual history file/,
      )
      // Main file and memory are cleared, and the writable temp file had its plaintext scrubbed.
      assert.deepEqual(v2Store.list({ scope: 'global' }).prompts, [])
      assert.equal(await readFile(v1TmpWritable, 'utf8'), '')
    } finally {
      await chmod(v1Dir, 0o700)
      await chmod(v1TmpReadonly, 0o600)
    }
  })
})

test('HistoryStore skips fork-inherited parent prompts during backfill while keeping inherited cwd changes', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath })

    const mockPersistence = {
      async list() {
        return [
          { header: { id: 's-parent', cwd: '/repo/orig', createdAt: 1000, updatedAt: 2000 } },
          { header: { id: 's-branch', cwd: '/repo/orig', isSeeded: true, createdAt: 2500, updatedAt: 4000 } },
        ]
      },
      async open(id) {
        if (id === 's-parent') {
          return {
            inheritedEventCount: 0,
            async read() {
              return {
                events: [
                  {
                    seq: 0,
                    type: 'user/message',
                    time: 1500,
                    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'parent-only-prompt' }] },
                  },
                  {
                    seq: 1,
                    type: 'working-directory/change',
                    time: 1600,
                    data: { cwd: '/repo/after-cd' },
                  },
                ],
              }
            },
            async close() {},
          }
        }
        return {
          // Forked after seq 1: events 0..1 are inherited from s-parent, seq 2 is session/end-seed.
          inheritedEventCount: 2,
          async read() {
            return {
              events: [
                {
                  seq: 0,
                  type: 'user/message',
                  time: 1500,
                  data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'parent-only-prompt' }] },
                },
                {
                  seq: 1,
                  type: 'working-directory/change',
                  time: 1600,
                  data: { cwd: '/repo/after-cd' },
                },
                {
                  seq: 2,
                  type: 'session/end-seed',
                  time: 1600,
                  data: { inherited: true },
                },
                {
                  seq: 3,
                  type: 'user/message',
                  time: 3500,
                  data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'branch-own-prompt' }] },
                },
              ],
            }
          },
          async close() {},
        }
      },
    }

    await store.backfillFromSessions(mockPersistence, { maxEntries: 100 })

    // Parent session owns parent-only-prompt; branch session owns ONLY branch-own-prompt!
    assert.deepEqual(store.list({ scope: 'session', sessionId: 's-parent' }).prompts, ['parent-only-prompt'])
    assert.deepEqual(store.list({ scope: 'session', sessionId: 's-branch' }).prompts, ['branch-own-prompt'])
    // Branch prompt MUST inherit the working-directory/change applied before the fork cut!
    assert.deepEqual(store.list({ scope: 'workspace', cwd: '/repo/after-cd' }).prompts, ['branch-own-prompt'])
    assert.deepEqual(store.list({ scope: 'workspace', cwd: '/repo/orig' }).prompts, ['parent-only-prompt'])
  })
})

test('HistoryStore migration skips corrupt newest prior version and falls back to earlier valid copy, and aborted load never trims disk', async () => {
  await withTempDir(async (dir) => {
    const pkgDir = join(dir, 'plugins', '@kabxx', 'dsh-input-history')
    const v1Path = join(pkgDir, 'v0.1.0', 'history.json')
    const v15Path = join(pkgDir, 'v0.1.5', 'history.json')
    const v2Path = join(pkgDir, 'v0.2.0', 'history.json')

    const v1Store = await HistoryStore.open({ filePath: v1Path })
    for (let i = 1; i <= 20; i += 1) {
      await v1Store.record({ prompt: `item-${i}`, sessionId: 's1', cwd: '/repo', timestamp: 1000 + i })
    }

    // Create a newer-mtime corrupt v0.1.5/history.json
    await mkdir(join(pkgDir, 'v0.1.5'), { recursive: true })
    await writeFile(v15Path, '{not valid json', 'utf8')
    const futureTime = new Date(Date.now() + 60_000)
    await utimes(v15Path, futureTime, futureTime)

    // Opening v0.2.0 MUST skip corrupt v0.1.5 and migrate valid v0.1.0 (all 20 entries).
    const v2Store = await HistoryStore.open({ filePath: v2Path, maxEntries: 100 })
    assert.equal(v2Store.size, 20)
    assert.equal(v2Store.list({ scope: 'global' }).prompts[0], 'item-20')

    // Now test aborted load: hold lock on v2Path while starting load({ maxEntries: 10, signal }),
    // abort before lock releases -> disk MUST retain all 20 entries (never trimmed to 10!).
    const lockPath = `${v2Path}.lock`
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, time: Date.now() }), 'utf8')
    const abortController = new AbortController()
    const abortedStore = new HistoryStore(v2Path)
    const loadPromise = abortedStore.load({ maxEntries: 10, signal: abortController.signal })
    await new Promise(r => setTimeout(r, 30))
    abortController.abort()
    await rm(lockPath, { force: true })
    const loadResult = await loadPromise
    assert.equal(loadResult.source, 'aborted')

    // Disk file MUST still have all 20 entries untouched!
    const onDisk = JSON.parse(await readFile(v2Path, 'utf8'))
    assert.equal(onDisk.entries.length, 20)
  })
})

test('Workspace canonicalization unifies symlinks, trailing slashes, and equivalent Windows path spellings', async () => {
  assert.equal(normalizeWorkspacePath('C:\\Users\\Dev\\MyApp\\'), 'c:\\users\\dev\\myapp')
  assert.equal(normalizeWorkspacePath('c:/users/dev/myapp'), 'c:\\users\\dev\\myapp')
  assert.equal(normalizeWorkspacePath('\\\\?\\C:\\Users\\Dev\\.\\sub\\..\\MyApp\\'), 'c:\\users\\dev\\myapp')
  assert.equal(normalizeWorkspacePath('C:\\'), 'c:\\')
  assert.equal(normalizeWorkspacePath('\\\\Server\\Share\\Dir\\'), '\\\\server\\share\\dir')
  assert.equal(normalizeWorkspacePath('//home/user/proj/'), '/home/user/proj')
  assert.equal(normalizeWorkspacePath('/a/b/../c/'), '/a/c')

  await withTempDir(async (dir) => {
    const realProj = join(dir, 'real-proj')
    const linkProj = join(dir, 'link-proj')
    await mkdir(realProj, { recursive: true })
    await symlink(realProj, linkProj)

    assert.equal(await canonicalizeCwd(linkProj), await canonicalizeCwd(realProj))

    const filePath = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath })

    // Record via symlink and via real path + trailing slash -> single unified workspace
    await store.record({ prompt: 'from-symlink', sessionId: 's1', cwd: linkProj, timestamp: 1000 })
    await store.record({ prompt: 'from-real', sessionId: 's2', cwd: `${realProj}/`, timestamp: 2000 })

    assert.deepEqual(store.list({ scope: 'workspace', cwd: linkProj }).prompts, ['from-real', 'from-symlink'])
    assert.deepEqual(store.list({ scope: 'workspace', cwd: realProj }).prompts, ['from-real', 'from-symlink'])

    // Equivalent Windows spellings map into one unified workspace
    await store.record({ prompt: 'win-backslash', sessionId: 's3', cwd: 'C:\\Users\\Dev\\Proj\\', timestamp: 3000 })
    await store.record({ prompt: 'win-slash', sessionId: 's4', cwd: 'c:/users/dev/proj', timestamp: 4000 })
    await store.record({ prompt: 'win-extended', sessionId: 's5', cwd: '\\\\?\\C:\\Users\\Dev\\.\\x\\..\\Proj', timestamp: 5000 })

    assert.deepEqual(
      store.list({ scope: 'workspace', cwd: 'c:\\users\\dev\\proj' }).prompts,
      ['win-extended', 'win-slash', 'win-backslash'],
    )
  })
})

test('Lock never breaks a live same-host process even if mtime > 15s, breaks dead-PID lock immediately, and enforces timeout when stale lock unlink fails', async () => {
  await withTempDir(async (dir) => {
    const storeDir = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0')
    const filePath = join(storeDir, 'history.json')
    const lockPath = `${filePath}.lock`
    await mkdir(storeDir, { recursive: true })

    // Seed an initial entry.
    const seed = await HistoryStore.open({ filePath })
    await seed.record({ prompt: 'existing-secret', sessionId: 's1', cwd: '/r', timestamp: 1000 })

    // Spawn a real independent live child process and simulate its lock being > 20s old
    // (as if Process 1 paused > 15s while holding the lock, carrying its real bootId & pidStartTime on Linux).
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
    try {
      assert.ok(sleeper.pid > 0)
      let sleeperBootId = null
      let sleeperStartTime = null
      if (process.platform === 'linux') {
        try {
          sleeperBootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
          const rawStat = await readFile(`/proc/${sleeper.pid}/stat`, 'utf8')
          const closeParen = rawStat.lastIndexOf(')')
          if (closeParen !== -1) {
            sleeperStartTime = rawStat.slice(closeParen + 2).trim().split(/\s+/)[19] || null
          }
        } catch {}
      }
      await writeFile(lockPath, `${JSON.stringify({
        pid: sleeper.pid,
        host: hostname(),
        ...(sleeperBootId ? { bootId: sleeperBootId } : {}),
        ...(sleeperStartTime ? { pidStartTime: sleeperStartTime } : {}),
        instanceId: 'other-proc',
        token: `${sleeper.pid}-live`,
        time: Date.now() - 25_000,
      })}\n`)
      const past = new Date(Date.now() - 25_000)
      await utimes(lockPath, past, past)

      // Process 2 MUST NOT steal a live process's lock -> must time out cleanly rather than falsely clearing!
      const store2 = await HistoryStore.open({ filePath, lockTimeoutMs: 180 })
      const t0 = Date.now()
      await assert.rejects(() => store2.clearAll(), /Timed out waiting for history lock/)
      assert.ok(Date.now() - t0 >= 150)

      // Once Process 1 dies, Process 2 breaks the dead-PID lock immediately without waiting 15s!
      const exited = new Promise(resolve => sleeper.once('exit', resolve))
      sleeper.kill('SIGKILL')
      await exited
      const cleared = await store2.clearAll()
      assert.equal(cleared.cleared, 1)
      assert.equal(store2.size, 0)
    } finally {
      try { sleeper.kill('SIGKILL') } catch {}
    }

    // Undeletable expired lock (e.g. non-writable directory causing unlink EACCES):
    // MUST hit lockTimeoutMs cleanly instead of spinning forever!
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      await writeFile(lockPath, `${JSON.stringify({
        pid: 999_999_999,
        host: hostname(),
        instanceId: 'dead-proc',
        token: 'dead-token',
        time: Date.now() - 30_000,
      })}\n`)
      const oldTime = new Date(Date.now() - 30_000)
      await utimes(lockPath, oldTime, oldTime)
      await chmod(storeDir, 0o500)
      try {
        const store3 = await HistoryStore.open({ filePath, lockTimeoutMs: 160 })
        const started = Date.now()
        await assert.rejects(() => store3.clearAll(), /Timed out waiting for history lock/)
        const elapsed = Date.now() - started
        assert.ok(elapsed >= 130 && elapsed < 2_000, `Expected bounded timeout, got ${elapsed}ms`)
      } finally {
        await chmod(storeDir, 0o700)
        await rm(lockPath, { force: true })
      }
    }
  })
})

test('Queued prompt recorded on agent/inbox/spliced is not double-counted or reordered when user/message arrives > 5s later (nor resurrected after clear)', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath })

    // t=1s: Session A enqueues a prompt (agent/inbox/spliced with messageId 'm-queued')
    const enq = await store.record({
      prompt: 'queued-from-A',
      sessionId: 'sA',
      cwd: '/a',
      timestamp: 1_000,
      source: 'session-event',
      messageId: 'm-queued',
    })
    assert.equal(enq.recorded, true)

    // t=10s: Session B sends another prompt later
    await store.record({
      prompt: 'newer-from-B',
      sessionId: 'sB',
      cwd: '/b',
      timestamp: 10_000,
      source: 'session-event',
      messageId: 'm-b',
    })

    // t=35s (> 5s later!): Session A's queued message finally executes as user/message with same messageId
    const exec = await store.record({
      prompt: 'queued-from-A',
      sessionId: 'sA',
      cwd: '/a',
      timestamp: 35_000,
      source: 'session-event',
      messageId: 'm-queued',
    })
    assert.equal(exec.recorded, false)
    assert.equal(exec.deduplicated, true)

    // Order MUST remain ['newer-from-B', 'queued-from-A'] and useCount MUST remain 1!
    assert.deepEqual(store.list({ scope: 'global' }).prompts, ['newer-from-B', 'queued-from-A'])
    const onDisk = JSON.parse(await readFile(filePath, 'utf8'))
    const queuedEntry = onDisk.entries.find(e => e.prompt === 'queued-from-A')
    assert.equal(queuedEntry.useCount, 1)

    // If user clears history while another queued message 'm-preclear' is waiting,
    // its later user/message execution MUST NOT resurrect cleared history!
    await store.record({
      prompt: 'pre-clear-queued',
      sessionId: 'sA',
      cwd: '/a',
      timestamp: 40_000,
      source: 'session-event',
      messageId: 'm-preclear',
    })
    await store.clearAll()
    const lateExec = await store.record({
      prompt: 'pre-clear-queued',
      sessionId: 'sA',
      cwd: '/a',
      timestamp: 60_000,
      source: 'session-event',
      messageId: 'm-preclear',
    })
    assert.equal(lateExec.recorded, false)
    assert.equal(lateExec.deduplicated, true)
    assert.deepEqual(store.list({ scope: 'global' }).prompts, [])
  })
})

test('Prompt reused across > 50 sessions and > 30 workspaces remains discoverable in the earliest session and workspace', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath, maxEntries: 100 })

    for (let i = 0; i < 65; i += 1) {
      await store.record({
        prompt: '继续',
        sessionId: `sess-${i}`,
        cwd: `/work/proj-${i % 40}`,
        timestamp: 10_000 + i * 1000,
        source: 'session-event',
      })
    }

    assert.equal(store.size, 1)
    assert.deepEqual(store.list({ scope: 'session', sessionId: 'sess-0' }).prompts, ['继续'])
    assert.deepEqual(store.list({ scope: 'session', sessionId: 'sess-64' }).prompts, ['继续'])
    assert.deepEqual(store.list({ scope: 'workspace', cwd: '/work/proj-0' }).prompts, ['继续'])
    assert.deepEqual(store.list({ scope: 'workspace', cwd: '/work/proj-39' }).prompts, ['继续'])

    const reloaded = await HistoryStore.open({ filePath, maxEntries: 100 })
    assert.deepEqual(reloaded.list({ scope: 'session', sessionId: 'sess-0' }).prompts, ['继续'])
    assert.deepEqual(reloaded.list({ scope: 'workspace', cwd: '/work/proj-0' }).prompts, ['继续'])
  })
})

test('System clock rollback does not silently drop a newly submitted prompt when store is at maxEntries', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath, maxEntries: 10 })

    // Fill to capacity with timestamps 20_000 .. 29_000
    for (let i = 0; i < 10; i += 1) {
      await store.record({
        prompt: `old-${i}`,
        sessionId: 's1',
        cwd: '/repo',
        timestamp: 20_000 + i * 1000,
        maxEntries: 10,
      })
    }

    // Wall clock jumps backward to 5_000!
    const res = await store.record({
      prompt: 'sent-after-clock-rollback',
      sessionId: 's1',
      cwd: '/repo',
      timestamp: 5_000,
      maxEntries: 10,
    })
    assert.equal(res.recorded, true)
    assert.equal(store.list({ scope: 'global', limit: 10 }).prompts[0], 'sent-after-clock-rollback')
    assert.equal(store.size, 10)

    // Reopening from disk MUST still contain 'sent-after-clock-rollback' at index 0!
    const reopened = await HistoryStore.open({ filePath, maxEntries: 10 })
    assert.equal(reopened.list({ scope: 'global', limit: 10 }).prompts[0], 'sent-after-clock-rollback')
  })
})

test('Concurrent cold backfill and live capture of the same event do not double-count useCount', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath, maxEntries: 100 })

    let releaseRead
    const readPaused = new Promise((resolve) => { releaseRead = resolve })
    let openStarted
    const openEntered = new Promise((resolve) => { openStarted = resolve })

    const mockPersistence = {
      async list() {
        return [{ header: { id: 's1', origin: 'user', cwd: '/repo', createdAt: 1000, updatedAt: 5000 } }]
      },
      async open() {
        openStarted()
        await readPaused
        return {
          async read() {
            return {
              events: [
                {
                  type: 'user/message',
                  time: 5000,
                  data: { id: 'msg-with-id', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'concurrent-with-id' }] },
                },
                {
                  type: 'user/message',
                  time: 6000,
                  data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'concurrent-no-id' }] },
                },
              ],
            }
          },
          async close() {},
        }
      },
    }

    const backfillPromise = store.backfillFromSessions(mockPersistence, { maxEntries: 100 })
    await openEntered

    // While backfill is paused, live capture commits BOTH of those exact events.
    await store.record({
      prompt: 'concurrent-with-id',
      sessionId: 's1',
      cwd: '/repo',
      timestamp: 5000,
      source: 'session-event',
      messageId: 'msg-with-id',
    })
    await store.record({
      prompt: 'concurrent-no-id',
      sessionId: 's1',
      cwd: '/repo',
      timestamp: 6000,
      source: 'session-event',
    })

    releaseRead()
    await backfillPromise

    const onDisk = JSON.parse(await readFile(filePath, 'utf8'))
    const e1 = onDisk.entries.find(e => e.prompt === 'concurrent-with-id')
    const e2 = onDisk.entries.find(e => e.prompt === 'concurrent-no-id')
    assert.equal(e1.useCount, 1)
    assert.equal(e2.useCount, 1)
  })
})

test('Message ID deduplication persists across HistoryStore restarts and clears with zero plaintext leakage', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'v0.1.0', 'history.json')

    // 1) First instance records a queued message with a durable messageId.
    const store1 = await HistoryStore.open({ filePath, maxEntries: 100 })
    const r1 = await store1.record({
      prompt: 'secret queued prompt',
      sessionId: 'sess-restart',
      cwd: '/repo',
      timestamp: 1000,
      source: 'session-event',
      messageId: 'msg-persist-1',
    })
    assert.equal(r1.recorded, true)

    const rawBeforeClear = await readFile(filePath, 'utf8')
    const parsedBeforeClear = JSON.parse(rawBeforeClear)
    assert.equal(parsedBeforeClear.entries.length, 1)
    assert.equal(parsedBeforeClear.entries[0].useCount, 1)
    assert.equal(Array.isArray(parsedBeforeClear.seenMessageHashes), true)
    assert.equal(parsedBeforeClear.seenMessageHashes.length, 1)
    assert.match(parsedBeforeClear.seenMessageHashes[0], /^[0-9a-f]{64}$/)

    // 2) Simulate plugin restart: reopen a brand-new HistoryStore from disk.
    const store2 = await HistoryStore.open({ filePath, maxEntries: 100 })
    const r2 = await store2.record({
      prompt: 'secret queued prompt',
      sessionId: 'sess-restart',
      cwd: '/repo',
      timestamp: 25_000,
      source: 'session-event',
      messageId: 'msg-persist-1',
    })
    assert.equal(r2.recorded, false)
    assert.equal(r2.deduplicated, true)

    const parsedAfterRestart = JSON.parse(await readFile(filePath, 'utf8'))
    assert.equal(parsedAfterRestart.entries[0].useCount, 1)

    // 3) Clear history, verify zero plaintext/session/messageId leak on disk,
    //    then restart AGAIN and confirm delayed user/message still cannot resurrect.
    await store2.clearAll()
    const rawAfterClear = await readFile(filePath, 'utf8')
    assert.equal(rawAfterClear.includes('secret queued prompt'), false)
    assert.equal(rawAfterClear.includes('sess-restart'), false)
    assert.equal(rawAfterClear.includes('msg-persist-1'), false)
    const parsedAfterClear = JSON.parse(rawAfterClear)
    assert.deepEqual(parsedAfterClear.entries, [])
    assert.equal(parsedAfterClear.seenMessageHashes, undefined)
    assert.equal(parsedAfterClear.clearedMessageHashes.length, 1)

    const store3 = await HistoryStore.open({ filePath, maxEntries: 100 })
    const r3 = await store3.record({
      prompt: 'secret queued prompt',
      sessionId: 'sess-restart',
      cwd: '/repo',
      timestamp: 50_000,
      source: 'session-event',
      messageId: 'msg-persist-1',
    })
    assert.equal(r3.recorded, false)
    assert.equal(r3.deduplicated, true)
    assert.equal(store3.size, 0)
  })
})

test('Multi-Host: event captured in Host B while Host A is clearing is dropped after Host A commits', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0', 'history.json')
    const lockPath = `${filePath}.lock`
    const storeA = await HistoryStore.open({ filePath, maxEntries: 100 })
    const storeB = await HistoryStore.open({ filePath, maxEntries: 100 })

    await storeA.record({ prompt: 'initial', sessionId: 's1', cwd: '/r', timestamp: 1000, source: 'client' })
    await storeB.syncFromDiskIfChanged()

    // Hold an external fresh lock briefly so Host A's clearAll() starts and waits on the lock
    // while disk still holds clearEpoch = 0.
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
    try {
      assert.ok(sleeper.pid > 0)
      await writeFile(lockPath, JSON.stringify({
        pid: sleeper.pid,
        host: hostname(),
        instanceId: 'gate',
        token: 'gate-token',
        time: Date.now(),
      }), 'utf8')

      const clearPromise = storeA.clearAll()
      await new Promise(r => setTimeout(r, 40))

      // Host B captures a queued message BEFORE Host A's clear commits (disk still at clearEpoch = 0).
      const lateRecordPromise = storeB.record({
        prompt: 'captured-during-hostA-clear',
        sessionId: 'sB',
        cwd: '/b',
        timestamp: 2000,
        source: 'session-event',
        messageId: 'msg-cross-host-clear',
      })
      await new Promise(r => setTimeout(r, 20))

      // Release the gate lock so Host A commits clearAll() (clearEpoch -> 1) and Host B runs next.
      await unlink(lockPath)
      await clearPromise
      const lateRes = await lateRecordPromise

      // Whether Host B acquired the lock before Host A (and got wiped by clearAll)
      // or after Host A (and got rejected as staleAfterClear), final disk MUST be empty.
      const diskAfter = await HistoryStore.open({ filePath, maxEntries: 100 })
      assert.deepEqual(diskAfter.list({ scope: 'global' }).prompts, [])
      assert.equal(diskAfter.size, 0)
      assert.ok(lateRes.staleAfterClear === true || lateRes.recorded === true)

      // Later user/message for the same messageId MUST also be suppressed.
      const followUp = await storeB.record({
        prompt: 'captured-during-hostA-clear',
        sessionId: 'sB',
        cwd: '/b',
        timestamp: 3000,
        source: 'session-event',
        messageId: 'msg-cross-host-clear',
      })
      assert.equal(followUp.recorded, false)
      assert.equal(followUp.deduplicated, true)

      // A genuinely NEW event captured AFTER Host A finished clearing MUST still record!
      const fresh = await storeB.record({
        prompt: 'genuinely-after-clear',
        sessionId: 'sB',
        cwd: '/b',
        timestamp: 4000,
        source: 'session-event',
        messageId: 'msg-fresh-after-clear',
      })
      assert.equal(fresh.recorded, true)
      const diskFinal = await HistoryStore.open({ filePath, maxEntries: 100 })
      assert.deepEqual(diskFinal.list({ scope: 'global' }).prompts, ['genuinely-after-clear'])
    } finally {
      try { sleeper.kill('SIGKILL') } catch {}
    }
  })
})

test('Stale lock pointing to an unrelated live process (PID reuse / reboot / missing pidStartTime) is recovered cleanly', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux /proc PID identity checks only apply on Linux')
    return
  }
  await withTempDir(async (dir) => {
    const storeDir = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0')
    const filePath = join(storeDir, 'history.json')
    const lockPath = `${filePath}.lock`
    await mkdir(storeDir, { recursive: true })

    const store = await HistoryStore.open({ filePath, lockTimeoutMs: 400 })
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
    try {
      assert.ok(sleeper.pid > 0)
      const currentBootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()

      // Case 1: Lock records a DIFFERENT pidStartTime (same-boot PID reuse by unrelated live process) -> broken immediately!
      await writeFile(lockPath, JSON.stringify({
        pid: sleeper.pid,
        host: hostname(),
        bootId: currentBootId,
        pidStartTime: '1',
        instanceId: 'crashed-proc',
        token: 'recycled-token',
        time: Date.now(),
      }), 'utf8')
      const r1 = await store.record({ prompt: 'after-pid-reuse', sessionId: 's1', cwd: '/r', timestamp: 1000 })
      assert.equal(r1.recorded, true)

      // Case 2: Lock records a DIFFERENT bootId (rebooted host + unrelated live process with same PID) -> broken immediately!
      await writeFile(lockPath, JSON.stringify({
        pid: sleeper.pid,
        host: hostname(),
        bootId: '00000000-0000-0000-0000-000000000000',
        pidStartTime: '99999999',
        instanceId: 'pre-reboot-proc',
        token: 'reboot-token',
        time: Date.now(),
      }), 'utf8')
      const r2 = await store.record({ prompt: 'after-reboot', sessionId: 's1', cwd: '/r', timestamp: 2000 })
      assert.equal(r2.recorded, true)

      // Case 3: Legacy/synthetic stale lock (>15s old) missing pidStartTime pointing at live unrelated PID -> broken!
      await writeFile(lockPath, JSON.stringify({
        pid: sleeper.pid,
        host: hostname(),
        instanceId: 'legacy-proc',
        token: 'legacy-token',
        time: Date.now() - 25_000,
      }), 'utf8')
      const past = new Date(Date.now() - 25_000)
      await utimes(lockPath, past, past)
      const r3 = await store.record({ prompt: 'after-legacy-stale', sessionId: 's1', cwd: '/r', timestamp: 3000 })
      assert.equal(r3.recorded, true)

      assert.deepEqual(store.list({ scope: 'global' }).prompts, [
        'after-legacy-stale',
        'after-reboot',
        'after-pid-reuse',
      ])
    } finally {
      try { sleeper.kill('SIGKILL') } catch {}
    }
  })
})

test('HistoryStore: pre-clear queued tombstone is NOT evicted by 512+ post-clear messages (even across restart)', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath })

    // 1. Pre-clear queued message recorded with sessionId + messageId.
    const r0 = await store.record({
      prompt: 'cleared-secret-prompt',
      sessionId: 's-queued',
      cwd: '/repo',
      timestamp: 1_000,
      maxEntries: 20,
      source: 'session-event',
      messageId: 'msg-cleared-1',
    })
    assert.equal(r0.recorded, true)

    // 2. Clear history (promotes pending queued digest into dedicated clearedMessageHashes).
    await store.clearAll()
    assert.equal(store.size, 0)

    // 3. Record 540 distinct post-clear queued messages (> MAX_SEEN_MESSAGE_HASHES = 512).
    for (let i = 0; i < 540; i += 1) {
      const res = await store.record({
        prompt: `post-clear-${i % 15}`,
        sessionId: 's-post',
        cwd: '/repo',
        timestamp: 2_000 + i,
        maxEntries: 20,
        source: 'session-event',
        messageId: `msg-post-${i}`,
      })
      assert.equal(res.recorded, true)
    }

    // 4a. Delayed user/message for the pre-clear queued message arrives on same instance -> rejected!
    const lateSame = await store.record({
      prompt: 'cleared-secret-prompt',
      sessionId: 's-queued',
      cwd: '/repo',
      timestamp: 100_000,
      maxEntries: 20,
      source: 'session-event',
      messageId: 'msg-cleared-1',
      messageStage: 'delivered',
    })
    assert.equal(lateSame.recorded, false)
    assert.equal(lateSame.staleAfterClear, true)
    assert.ok(!store.list({ scope: 'global' }).prompts.includes('cleared-secret-prompt'))

    // 4b. Reopen after restart -> dedicated cleared tombstone still blocks delayed delivery and has zero plaintext!
    const rawDisk = await readFile(filePath, 'utf8')
    assert.ok(!rawDisk.includes('cleared-secret-prompt'))
    assert.ok(!rawDisk.includes('msg-cleared-1'))

    const reopened = await HistoryStore.open({ filePath })
    const lateAfterRestart = await reopened.record({
      prompt: 'cleared-secret-prompt',
      sessionId: 's-queued',
      cwd: '/repo',
      timestamp: 200_000,
      maxEntries: 20,
      source: 'session-event',
      messageId: 'msg-cleared-1',
      messageStage: 'delivered',
    })
    assert.equal(lateAfterRestart.recorded, false)
    assert.equal(lateAfterRestart.staleAfterClear, true)
    assert.ok(!reopened.list({ scope: 'global' }).prompts.includes('cleared-secret-prompt'))
  })
})

test('HistoryStore: in-flight queued message stays deduplicated even after 540 other completed messages', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0', 'history.json')
    const store = await HistoryStore.open({ filePath })

    // Long-waiting queued message in session A.
    const q1 = await store.record({
      prompt: 'long-waiting-queued',
      sessionId: 's-a',
      cwd: '/repo',
      timestamp: 1_000,
      maxEntries: 50,
      source: 'session-event',
      messageId: 'msg-long-wait',
      messageStage: 'queued',
    })
    assert.equal(q1.recorded, true)

    // 540 unrelated messages enqueue and complete in session B.
    for (let i = 0; i < 540; i += 1) {
      await store.record({
        prompt: `other-${i % 10}`,
        sessionId: 's-b',
        cwd: '/repo',
        timestamp: 2_000 + i * 2,
        maxEntries: 50,
        source: 'session-event',
        messageId: `msg-other-${i}`,
        messageStage: 'queued',
      })
      const dup = await store.record({
        prompt: `other-${i % 10}`,
        sessionId: 's-b',
        cwd: '/repo',
        timestamp: 2_000 + i * 2 + 1,
        maxEntries: 50,
        source: 'session-event',
        messageId: `msg-other-${i}`,
        messageStage: 'delivered',
      })
      assert.equal(dup.recorded, false)
      assert.equal(dup.deduplicated, true)
    }

    // Long-waiting queued message finally delivers -> still deduplicated, does NOT jump to top or double-count!
    const delivered = await store.record({
      prompt: 'long-waiting-queued',
      sessionId: 's-a',
      cwd: '/repo',
      timestamp: 500_000,
      maxEntries: 50,
      source: 'session-event',
      messageId: 'msg-long-wait',
      messageStage: 'delivered',
    })
    assert.equal(delivered.recorded, false)
    assert.equal(delivered.deduplicated, true)
    assert.notEqual(store.list({ scope: 'global' }).prompts[0], 'long-waiting-queued')
  })
})

test('HistoryStore: clearAll refuses to follow symlinks when sibling history unlink fails', async () => {
  await withTempDir(async (dir) => {
    const outsideTarget = join(dir, 'outside-secret.txt')
    await writeFile(outsideTarget, 'DO-NOT-OVERWRITE-OUTSIDE', 'utf8')

    const pkgDir = join(dir, 'plugins', '@kabxx', 'dsh-input-history')
    const oldDir = join(pkgDir, 'v0.1.0')
    const newDir = join(pkgDir, 'v0.2.0')
    await mkdir(oldDir, { recursive: true })
    await mkdir(newDir, { recursive: true })
    await symlink(outsideTarget, join(oldDir, 'history.json'))

    const store = await HistoryStore.open({ filePath: join(newDir, 'history.json') })
    await store.record({
      prompt: 'current-version-entry',
      sessionId: 's1',
      cwd: '/repo',
      timestamp: 10_000,
    })

    // Make `v0.1.0` read-only so `unlink(v0.1.0/history.json)` fails with EACCES.
    await chmod(oldDir, 0o500)
    try {
      await assert.rejects(() => store.clearAll(), /Failed to remove residual history file/i)
      // Symlink target outside the plugin directory MUST remain completely untouched!
      const outsideAfter = await readFile(outsideTarget, 'utf8')
      assert.equal(outsideAfter, 'DO-NOT-OVERWRITE-OUTSIDE')
      // Current version store itself IS cleared.
      assert.deepEqual(store.list({ scope: 'global' }).prompts, [])
    } finally {
      await chmod(oldDir, 0o700)
    }
  })
})

test('HistoryStore: cross-instance late delivered duplicate event after clearAll does NOT resurrect cleared prompt', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'plugins', '@kabxx', 'dsh-input-history', 'v0.1.0', 'history.json')
    const storeA = await HistoryStore.open({ filePath })
    const storeB = await HistoryStore.open({ filePath })

    // Host A records an already-delivered user/message (not queued).
    const rec = await storeA.record({
      prompt: 'delivered-before-clear',
      sessionId: 's-shared',
      cwd: '/repo',
      timestamp: 10_000,
      source: 'session-event',
      messageId: 'msg-delivered-42',
      messageStage: 'delivered',
    })
    assert.equal(rec.recorded, true)

    // Host A clears history -> delivered digest MUST be promoted into clearedMessageHashes (zero plaintext).
    await storeA.clearAll()
    const rawDisk = await readFile(filePath, 'utf8')
    assert.ok(!rawDisk.includes('delivered-before-clear'))
    assert.ok(!rawDisk.includes('msg-delivered-42'))

    // Host B syncs cleared state, then receives a late duplicate delivered event for msg-delivered-42.
    await storeB.syncFromDiskIfChanged()
    assert.equal(storeB.clearEpoch, storeA.clearEpoch)
    const lateDup = await storeB.record({
      prompt: 'delivered-before-clear',
      sessionId: 's-shared',
      cwd: '/repo',
      timestamp: 10_500,
      source: 'session-event',
      messageId: 'msg-delivered-42',
      messageStage: 'delivered',
    })
    assert.equal(lateDup.recorded, false)
    assert.equal(lateDup.staleAfterClear, true)
    assert.deepEqual(storeB.list({ scope: 'global' }).prompts, [])

    // A brand-new post-clear message with the same text but a new messageId MUST still record!
    const fresh = await storeB.record({
      prompt: 'delivered-before-clear',
      sessionId: 's-shared',
      cwd: '/repo',
      timestamp: 11_000,
      source: 'session-event',
      messageId: 'msg-delivered-99',
      messageStage: 'delivered',
    })
    assert.equal(fresh.recorded, true)
    assert.deepEqual(storeB.list({ scope: 'global' }).prompts, ['delivered-before-clear'])
  })
})

test('HistoryStore safely records and recalls special prototype-like session IDs such as __proto__ and constructor', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'v0.1.0', 'history.json')
    const store = new HistoryStore(file)
    await store.load()

    const recProto = await store.record({
      prompt: 'proto-session-prompt',
      sessionId: '__proto__',
      cwd: '/tmp/__proto__',
      timestamp: 1000,
    })
    assert.equal(recProto.recorded, true)

    const recCtor = await store.record({
      prompt: 'ctor-session-prompt',
      sessionId: 'constructor',
      cwd: '/tmp/constructor',
      timestamp: 2000,
    })
    assert.equal(recCtor.recorded, true)

    assert.deepEqual(store.list({ scope: 'session', sessionId: '__proto__' }).prompts, ['proto-session-prompt'])
    assert.deepEqual(store.list({ scope: 'session', sessionId: 'constructor' }).prompts, ['ctor-session-prompt'])
    assert.deepEqual(store.list({ scope: 'workspace', cwd: '/tmp/__proto__' }).prompts, ['proto-session-prompt'])

    // Reload from disk and verify JSON round-trip preserves exact session/workspace lookup.
    const reloaded = new HistoryStore(file)
    await reloaded.load()
    assert.deepEqual(reloaded.list({ scope: 'session', sessionId: '__proto__' }).prompts, ['proto-session-prompt'])
    assert.deepEqual(reloaded.list({ scope: 'session', sessionId: 'constructor' }).prompts, ['ctor-session-prompt'])
    assert.deepEqual(reloaded.list({ scope: 'workspace', cwd: '/tmp/__proto__' }).prompts, ['proto-session-prompt'])
    assert.equal(reloaded.size, 2)
  })
})
