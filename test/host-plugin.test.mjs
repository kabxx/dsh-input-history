import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { Config, apply, inject } from '../src/host/index.js'
import { DEFAULT_MAX_ENTRIES, HOST_ENDPOINT, PACKAGE_NAME } from '../src/shared/constants.js'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'))

async function createMockHostContext(initialConfig = { scope: 'global', maxEntries: DEFAULT_MAX_ENTRIES }) {
  const homeDir = await mkdtemp(join(tmpdir(), 'dsh-host-plugin-test-'))
  let storedConfig = { ...initialConfig }
  let registeredRoute = null
  const eventHandlers = new Map()
  const disposers = []

  const volatileField = key => ({
    get: () => storedConfig[key],
  })

  const configObj = {
    scope: volatileField('scope'),
    maxEntries: volatileField('maxEntries'),
  }

  const configEditor = {
    async edit(_entry, updater) {
      storedConfig = updater({ ...storedConfig })
    },
  }

  const workingDirectory = {
    get(session) {
      if (!session || typeof session !== 'object') {
        throw new TypeError('workingDirectory.get requires a Session object')
      }
      return session.liveCwd ?? session.header?.cwd ?? '/workspace/demo'
    },
  }

  const liveSessions = new Map([
    ['s1', { id: 's1', header: { id: 's1', cwd: '/workspace/demo' } }],
    ['s-switched', { id: 's-switched', liveCwd: '/workspace/after-cd', header: { id: 's-switched', cwd: '/workspace/before-cd' } }],
    ['sub-99', { id: 'sub-99', header: { id: 'sub-99', origin: 'subagent', cwd: '/w' } }],
  ])

  const ctx = {
    fiber: { entry: { id: 'input-history' } },
    dshHomePath(...segments) {
      return join(homeDir, ...segments)
    },
    sessions: {
      get(id) {
        if (typeof id !== 'string') return undefined
        return liveSessions.get(id)
      },
    },
    sessionPersistence: {
      async list() { return [] },
      async stat() { return null },
    },
    connection: {
      fetch: {
        register(route) {
          registeredRoute = route
          return () => { registeredRoute = null }
        },
      },
    },
    get(serviceName) {
      if (serviceName === 'configEditor') return configEditor
      if (serviceName === 'workingDirectory') return workingDirectory
      return undefined
    },
    on(eventName, listener) {
      const set = eventHandlers.get(eventName) || new Set()
      set.add(listener)
      eventHandlers.set(eventName, set)
      return () => set.delete(listener)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }

  async function callApi(body) {
    assert.ok(registeredRoute, 'HTTP route must be registered')
    const req = new Request(`http://127.0.0.1${HOST_ENDPOINT}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const res = await registeredRoute.fetch(req)
    return { status: res.status, json: await res.json() }
  }

  return {
    homeDir,
    ctx,
    configObj,
    callApi,
    emitSessionEvent(sessionOrId, event) {
      for (const fn of eventHandlers.get('session/event') || []) {
        fn(sessionOrId, event)
      }
    },
    setExternalConfig(patch) {
      storedConfig = { ...storedConfig, ...patch }
      const paths = Object.keys(patch).map(k => [k])
      for (const fn of eventHandlers.get('loader/volatile-update') || []) {
        fn(paths)
      }
    },
    async dispose() {
      for (const d of disposers) await d()
      await rm(homeDir, { recursive: true, force: true })
    },
    getRoute: () => registeredRoute,
  }
}

test('Host Config schema validates defaults (global scope, 100 entries, no indicator) and injects dshHomePath', () => {
  assert.ok(Array.isArray(inject))
  assert.ok(inject.includes('dshHomePath'))
  assert.ok(inject.includes('connection'))
  assert.equal(inject.includes('storageDomain'), false)
  const defaults = Config({})
  assert.equal(defaults.scope.get(), 'global')
  assert.equal(defaults.maxEntries.get(), 100)
  assert.equal('showIndicator' in defaults, false)
  assert.throws(() => Config({ scope: 'invalid' }))
  assert.throws(() => Config({ maxEntries: 3 }))
})

test('Host plugin stores history under ~/.dsh/plugins/@kabxx/dsh-input-history/v<version>/history.json and trims on maxEntries shrink', async () => {
  const harness = await createMockHostContext()
  try {
    apply(harness.ctx, harness.configObj)
    assert.equal(harness.getRoute().path, HOST_ENDPOINT)

    // Record via HTTP API (e.g. slash command)
    const rec1 = await harness.callApi({ action: 'record', prompt: '/plan', sessionId: 's1' })
    assert.equal(rec1.status, 200)
    assert.equal(rec1.json.recorded, true)

    // HTTP record from a subagent session must be ignored
    const recSub = await harness.callApi({ action: 'record', prompt: 'subagent direct record', sessionId: 'sub-99' })
    assert.equal(recSub.status, 200)
    assert.equal(recSub.json.recorded, false)
    assert.equal(recSub.json.ignored, true)

    // Capture ordinary user message via DSH's real `session/event` `(sessionObject, event)` signature with `event.time`
    const sessionS2 = { id: 's2', liveCwd: '/workspace/live-s2', header: { id: 's2', cwd: '/workspace/demo' } }
    const sessionSub = { id: 'sub-99', header: { id: 'sub-99', origin: 'subagent', cwd: '/w' } }
    harness.emitSessionEvent(sessionS2, {
      type: 'user/message',
      time: Date.now() + 10_000,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'summarize logs' }] },
    })
    harness.emitSessionEvent(sessionSub, {
      type: 'user/message',
      time: Date.now() + 20_000,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'subagent prompt' }] },
    })

    const listGlobal = await harness.callApi({ action: 'list', sessionId: 's1' })
    assert.equal(listGlobal.status, 200)
    assert.deepEqual(listGlobal.json.prompts, ['summarize logs', '/plan'])

    // Verify exact versioned file path under dshHomePath
    const expectedPath = join(
      harness.homeDir,
      'plugins',
      '@kabxx',
      'dsh-input-history',
      `v${manifest.version}`,
      'history.json',
    )
    const onDisk = JSON.parse(await readFile(expectedPath, 'utf8'))
    assert.equal(onDisk.entries.length, 2)
    assert.equal(onDisk.entries[0].prompt, 'summarize logs')

    // Workspace scope matches live workingDirectory cwd
    await harness.callApi({ action: 'setConfig', patch: { scope: 'workspace' } })
    const listLiveWs = await harness.callApi({ action: 'list', sessionId: 'other', cwd: '/workspace/live-s2' })
    assert.deepEqual(listLiveWs.json.prompts, ['summarize logs'])

    // Session after working_directory change: even if client submits stale header.cwd
    // and Host observes live workingDirectory cwd, the prompt lands ONLY in the live workspace.
    const recSwitched = await harness.callApi({
      action: 'record',
      prompt: 'post-cd prompt',
      sessionId: 's-switched',
      cwd: '/workspace/before-cd',
    })
    assert.equal(recSwitched.status, 200)
    assert.equal(recSwitched.json.cwd, '/workspace/after-cd')
    harness.emitSessionEvent(harness.ctx.sessions.get('s-switched'), {
      type: 'user/message',
      time: Date.now() + 50,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'post-cd prompt' }] },
    })
    const listBeforeCd = await harness.callApi({ action: 'list', sessionId: 'other', cwd: '/workspace/before-cd' })
    const listAfterCd = await harness.callApi({ action: 'list', sessionId: 's-switched', cwd: '/workspace/before-cd' })
    assert.deepEqual(listBeforeCd.json.prompts, [])
    assert.deepEqual(listAfterCd.json.prompts, ['post-cd prompt'])

    // Populate 15 total entries then shrink maxEntries to 10 via setConfig -> trims immediately
    for (let i = 1; i <= 15; i += 1) {
      await harness.callApi({ action: 'record', prompt: `extra-${i}`, sessionId: 's1' })
    }
    const shrunk = await harness.callApi({
      action: 'setConfig',
      patch: { scope: 'session', maxEntries: 10 },
    })
    assert.equal(shrunk.status, 200)
    assert.deepEqual(shrunk.json.config, { scope: 'session', maxEntries: 10 })
    assert.equal(shrunk.json.totalStored, 10)

    // Clear history
    const cleared = await harness.callApi({ action: 'clear' })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.cleared, 10)
    assert.equal(cleared.json.totalStored, 0)
  } finally {
    await harness.dispose()
    assert.equal(harness.getRoute(), null)
  }
})

test('Built dist/client.js loads cleanly via window.__ModuleLoader__.load with zero in-composer indicator slot', () => {
  const clientCode = readFileSync(resolve(rootDir, 'dist/client.js'), 'utf8')
  let loadedModule = null
  let channelClosed = false
  class MockBroadcastChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
    }
    postMessage() {}
    close() {
      channelClosed = true
    }
  }
  const sandbox = {
    BroadcastChannel: MockBroadcastChannel,
    window: {
      __ModuleLoader__: {
        load(spec) {
          loadedModule = spec
        },
      },
    },
  }
  vm.runInNewContext(clientCode, sandbox)
  assert.ok(loadedModule, 'client bundle must call window.__ModuleLoader__.load')
  assert.equal(loadedModule.id, PACKAGE_NAME)
  assert.equal(PACKAGE_NAME, '@kabxx/dsh-input-history')
  assert.equal(typeof loadedModule.factory, 'function')

  const fakeReact = {
    createElement: () => null,
    Fragment: Symbol('Fragment'),
    useCallback: fn => fn,
    useEffect: () => {},
    useRef: v => ({ current: v }),
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
  }
  const plugin = loadedModule.factory((id) => {
    assert.equal(id, 'react', 'client plugin must only require react')
    return fakeReact
  })
  assert.deepEqual([...plugin.inject], ['slots', 'locale'])
  assert.equal(typeof plugin.apply, 'function')

  const registeredSlots = []
  const registeredLocales = []
  const effectDisposers = []
  plugin.apply({
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effectDisposers.push(dispose)
    },
    locale: {
      register(ns, dicts) {
        registeredLocales.push({ ns, langs: Object.keys(dicts).sort() })
        return () => {}
      },
    },
    slots: {
      inject(slotName, fn) { fn() },
      register(meta) {
        registeredSlots.push(meta)
        return () => {}
      },
    },
  })

  assert.deepEqual(registeredLocales, [{ ns: 'inputHistory', langs: ['en', 'zh'] }])
  assert.equal(registeredSlots.length, 2)
  assert.equal(registeredSlots[0].name, 'conversation.input.overlay')
  assert.equal(registeredSlots[1].name, 'plugins.bundle.config')
  assert.equal(registeredSlots[1].key, PACKAGE_NAME)
  for (const dispose of effectDisposers) dispose()
  assert.equal(channelClosed, true)
})

test('Built dist/client.js clears stale global list immediately on scope switch, invalidates in-flight list on clear, and prefers workingDirectory projection', async () => {
  const clientCode = readFileSync(resolve(rootDir, 'dist/client.js'), 'utf8')
  let loadedModule = null
  const channels = []
  class MockBroadcastChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      channels.push(this)
    }
    postMessage(data) {
      for (const ch of channels) {
        if (ch !== this && ch.name === this.name && typeof ch.onmessage === 'function') {
          ch.onmessage({ data })
        }
      }
    }
    close() {}
  }

  const pendingFetches = []
  const recordedPayloads = []
  const fakeFetch = (_url, init) => {
    const body = JSON.parse(init.body)
    recordedPayloads.push(body)
    return new Promise((resolvePromise, rejectPromise) => {
      pendingFetches.push({
        body,
        signal: init.signal,
        resolve(payload) {
          resolvePromise({ ok: true, status: 200, json: async () => payload })
        },
        reject: rejectPromise,
      })
    })
  }

  const cardListeners = new Map()
  const editorEl = {
    isContentEditable: true,
    children: [],
    childNodes: [],
    contains: () => true,
    getAttribute: () => null,
    hasAttribute: () => false,
    focus() {},
    getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20, width: 100 }),
    getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 100 }],
  }
  const cardEl = {
    querySelector(sel) {
      if (sel === '[data-composer-input]') return editorEl
      return null
    },
    addEventListener(type, fn) {
      cardListeners.set(type, fn)
    },
    removeEventListener(type) {
      cardListeners.delete(type)
    },
  }
  const anchorEl = {
    closest(sel) {
      return sel === '[data-composer-card]' ? cardEl : null
    },
  }

  const windowObj = {
    __ModuleLoader__: {
      load(spec) {
        loadedModule = spec
      },
    },
    addEventListener() {},
    removeEventListener() {},
    getSelection: () => ({
      rangeCount: 1,
      isCollapsed: true,
      getRangeAt: () => ({
        startContainer: editorEl,
        startOffset: 0,
        getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 2 }],
      }),
      removeAllRanges() {},
      addRange() {},
    }),
  }

  const sandbox = {
    AbortController,
    BroadcastChannel: MockBroadcastChannel,
    Date,
    Element: class {},
    HTMLButtonElement: class {},
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    NodeFilter: { SHOW_TEXT: 4 },
    performance: { now: () => 1000 },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    fetch: fakeFetch,
    window: windowObj,
    document: {
      visibilityState: 'visible',
      activeElement: editorEl,
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ textContent: '', remove() {} }),
      createTreeWalker: () => ({ nextNode: () => null }),
      createRange: () => ({ setStart() {}, setEnd() {}, collapse() {} }),
      addEventListener() {},
      removeEventListener() {},
    },
  }
  vm.runInNewContext(clientCode, sandbox)

  const refs = []
  const effects = []
  let refCursor = 0
  const fakeReact = {
    createElement: (_tag, props) => {
      if (props?.ref) props.ref.current = anchorEl
      return null
    },
    Fragment: Symbol('Fragment'),
    useCallback: fn => fn,
    useEffect: (fn) => {
      effects.push(fn)
    },
    useRef: (initial) => {
      if (!refs[refCursor]) refs[refCursor] = { current: initial }
      return refs[refCursor++]
    },
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
  }

  const plugin = loadedModule.factory(() => fakeReact)
  const slots = new Map()
  const disposers = []
  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    locale: { register: () => () => {} },
    slots: {
      inject(_name, fn) { fn() },
      register(meta, Comp) {
        slots.set(meta.name, Comp)
        return () => {}
      },
    },
  })

  const Controller = slots.get('conversation.input.overlay')
  const drafts = []
  Controller({
    sessionId: 's1',
    useInput: sel => sel({ phase: 'plain', draft: '', claim: null, occurrences: [] }),
    inputActions: { setDraft: text => drafts.push(text) },
    useSession: sel => sel({ subagent: null }),
    useSessions: sel => sel({ byId: { s1: { cwd: '/proj/initial' } } }),
    useProjection: key => (key === 'workingDirectory' ? '/proj/effective' : undefined),
  })

  const effectCleanups = effects.map(fn => fn()).filter(fn => typeof fn === 'function')
  await new Promise(r => setImmediate(r))

  // 1) Initial list request MUST carry workingDirectory projection (/proj/effective), not header.cwd
  assert.equal(pendingFetches.length, 1)
  assert.equal(pendingFetches[0].body.action, 'list')
  assert.equal(pendingFetches[0].body.cwd, '/proj/effective')

  pendingFetches[0].resolve({
    ok: true,
    prompts: ['global-only-prompt'],
    config: { scope: 'global', maxEntries: 100 },
    totalStored: 1,
  })
  await new Promise(r => setImmediate(r))

  const keydown = cardListeners.get('keydown')
  assert.equal(typeof keydown, 'function')

  // Verify ArrowUp recalls the global prompt
  let prevented = false
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  assert.deepEqual(drafts, ['global-only-prompt'])

  // 2) Switch config from 'global' -> 'session' via deployment-scoped BroadcastChannel
  // BEFORE the new session-scoped list fetch resolves, ArrowUp MUST NOT recall the stale global list!
  const remoteTab = new MockBroadcastChannel('dsh-input-history-sync-v1:default')
  remoteTab.postMessage({
    tabId: 'other-tab',
    deploymentScope: 'default',
    type: 'config',
    config: { scope: 'session', maxEntries: 100 },
    totalStored: 1,
  })
  await new Promise(r => setImmediate(r))
  assert.equal(pendingFetches.length, 2)
  assert.equal(pendingFetches[1].body.action, 'list')

  drafts.length = 0
  prevented = false
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() { prevented = true } })
  assert.equal(prevented, false)
  assert.deepEqual(drafts, [])

  // 3) While pendingFetches[1] is STILL in flight, clear history arrives!
  // It MUST abort pendingFetches[1], and even if pendingFetches[1] resolves late with stale data,
  // the cleared list MUST NOT be repopulated.
  remoteTab.postMessage({ tabId: 'other-tab', deploymentScope: 'default', type: 'cleared' })
  assert.equal(pendingFetches[1].signal.aborted, true)

  pendingFetches[1].resolve({
    ok: true,
    prompts: ['zombie-prompt-from-stale-fetch'],
    config: { scope: 'session', maxEntries: 100 },
    totalStored: 1,
  })
  await new Promise(r => setImmediate(r))

  drafts.length = 0
  prevented = false
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() { prevented = true } })
  assert.equal(prevented, false)
  assert.deepEqual(drafts, [])

  for (const cleanup of effectCleanups) cleanup()
  for (const d of disposers) d()
})

test('Built dist/client.js config page sends diff-only patch so concurrent tabs never clobber scope, and localStorage leaves zero plaintext', async () => {
  const harness = await createMockHostContext({ scope: 'global', maxEntries: 100 })
  try {
    apply(harness.ctx, harness.configObj)
    const clientCode = readFileSync(resolve(rootDir, 'dist/client.js'), 'utf8')

    function mountConfigTab() {
      let loadedModule = null
      const storageMap = new Map()
      const apiCalls = []
      const sandbox = {
        AbortController,
        Date,
        setTimeout,
        clearTimeout,
        fetch: async (_url, opts) => {
          const body = JSON.parse(opts.body)
          apiCalls.push(body)
          const res = await harness.callApi(body)
          return { ok: res.status >= 200 && res.status < 300, status: res.status, async json() { return res.json } }
        },
        window: {
          addEventListener() {},
          removeEventListener() {},
          localStorage: {
            setItem(k, v) { storageMap.set(k, v) },
            removeItem(k) { storageMap.delete(k) },
            getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null },
          },
          __ModuleLoader__: { load(spec) { loadedModule = spec } },
        },
        document: {
          visibilityState: 'visible',
          addEventListener() {},
          removeEventListener() {},
          getElementById: () => null,
          createElement: () => ({ id: '', textContent: '', remove() {} }),
          head: { appendChild() {} },
        },
      }
      vm.runInNewContext(clientCode, sandbox)

      // Minimal stateful React hook harness so ConfigPage renders, updates state, and submits cleanly
      const states = []
      const refs = []
      const ranEffects = new Map()
      let stateCursor = 0
      let refCursor = 0
      let effectCursor = 0
      const pendingEffects = []
      let lastTree = null
      let Comp = null

      const fakeReact = {
        createElement(type, props, ...children) {
          return { type, props: props || {}, children }
        },
        Fragment: Symbol('Fragment'),
        useCallback: fn => fn,
        useRef(initial) {
          const idx = refCursor++
          if (!(idx in refs)) refs[idx] = { current: initial }
          return refs[idx]
        },
        useState(initial) {
          const idx = stateCursor++
          if (!(idx in states)) {
            states[idx] = typeof initial === 'function' ? initial() : initial
          }
          const setter = (next) => {
            states[idx] = typeof next === 'function' ? next(states[idx]) : next
          }
          return [states[idx], setter]
        },
        useEffect(fn, deps) {
          const idx = effectCursor++
          const prev = ranEffects.get(idx)
          const changed = !prev || !deps || deps.length !== prev.deps?.length
            || deps.some((d, i) => !Object.is(d, prev.deps[i]))
          if (changed) {
            pendingEffects.push({ idx, fn, deps })
          }
        },
      }

      const plugin = loadedModule.factory(() => fakeReact)
      const slots = new Map()
      const disposers = []
      plugin.apply({
        effect(fn) {
          const d = fn()
          if (typeof d === 'function') disposers.push(d)
        },
        locale: { register: () => () => {} },
        slots: {
          inject(_name, fn) { fn() },
          register(meta, Component) {
            slots.set(meta.name, Component)
            return () => {}
          },
        },
      })
      Comp = slots.get('plugins.bundle.config')

      const stableT = k => k
      function render() {
        stateCursor = 0
        refCursor = 0
        effectCursor = 0
        pendingEffects.length = 0
        lastTree = Comp({ t: stableT })
        for (const eff of pendingEffects) {
          const prev = ranEffects.get(eff.idx)
          if (prev?.cleanup) prev.cleanup()
          const cleanup = eff.fn()
          ranEffects.set(eff.idx, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
        }
        return lastTree
      }

      function findNode(tree, predicate) {
        if (!tree || typeof tree !== 'object') return null
        if (predicate(tree)) return tree
        for (const child of tree.children || []) {
          const hit = findNode(child, predicate)
          if (hit) return hit
        }
        return null
      }

      return {
        render,
        findNode,
        apiCalls,
        storageMap,
        cleanup() {
          for (const entry of ranEffects.values()) {
            if (entry.cleanup) entry.cleanup()
          }
          for (const d of disposers) d()
        },
      }
    }

    const tabA = mountConfigTab()
    const tabB = mountConfigTab()
    try {
      tabA.render()
      tabB.render()
      let treeA = null
      let treeB = null
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await new Promise(r => setTimeout(r, 10))
        treeA = tabA.render()
        treeB = tabB.render()
        if (tabA.findNode(treeA, n => n.type === 'form') && tabB.findNode(treeB, n => n.type === 'form')) {
          break
        }
      }

      // Tab A changes scope -> 'session' and saves
      const sessionRadioA = tabA.findNode(treeA, n => n.type === 'input' && n.props.value === 'session')
      assert.ok(sessionRadioA, 'Tab A config form should finish loading')
      sessionRadioA.props.onChange()
      treeA = tabA.render()
      await treeA.props.onSubmit({ preventDefault() {} })
      treeA = tabA.render()

      // Tab B (still displaying old scope 'global', with no BroadcastChannel) ONLY edits maxEntries -> 50 and saves
      const maxInputB = tabB.findNode(treeB, n => n.type === 'input' && n.props.id === 'dsh-ih-max-entries')
      maxInputB.props.onChange({ target: { value: '50' } })
      treeB = tabB.render()
      await treeB.props.onSubmit({ preventDefault() {} })
      treeB = tabB.render()

      // Tab B MUST have sent ONLY { maxEntries: 50 } without clobbering scope back to 'global'!
      const setCallsB = tabB.apiCalls.filter(c => c.action === 'setConfig')
      assert.equal(setCallsB.length, 1)
      assert.deepEqual(setCallsB[0].patch, { maxEntries: 50 })

      // Host config MUST now have BOTH changes: scope='session' and maxEntries=50!
      const finalCfg = await harness.callApi({ action: 'getConfig' })
      assert.deepEqual(finalCfg.json.config, { scope: 'session', maxEntries: 50 })

      // Fallback localStorage broadcast MUST leave zero entries at rest!
      assert.equal(tabA.storageMap.size, 0)
      assert.equal(tabB.storageMap.size, 0)
    } finally {
      tabA.cleanup()
      tabB.cleanup()
    }
  } finally {
    await harness.dispose()
  }
})

test('Built dist/client.js blocks ArrowUp when attachments are present and defers quoted messages to Host session/event without duplicates', async () => {
  const harness = await createMockHostContext({ scope: 'global', maxEntries: 100 })
  try {
    apply(harness.ctx, harness.configObj)
    await harness.callApi({ action: 'record', prompt: 'earlier prompt', sessionId: 's1' })

    const clientCode = readFileSync(resolve(rootDir, 'dist/client.js'), 'utf8')
    let loadedModule = null
    const cardListeners = new Map()
    const apiCalls = []
    let hasQuoteDom = false
    const storageMap = new Map()

    const editorEl = {
      isContentEditable: true,
      children: [],
      childNodes: [],
      firstElementChild: null,
      lastElementChild: null,
      getAttribute: () => null,
      hasAttribute: () => false,
      contains: node => node === editorEl,
      focus() {},
      getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20, width: 100 }),
      getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 100 }],
    }
    const cardEl = {
      querySelector(sel) {
        if (sel === '[data-composer-input]') return editorEl
        if (sel === '[data-composer-quote]') return hasQuoteDom ? { nodeType: 1 } : null
        return null
      },
      addEventListener(type, fn) { cardListeners.set(type, fn) },
      removeEventListener(type) { cardListeners.delete(type) },
    }
    const anchorEl = { closest: sel => (sel === '[data-composer-card]' ? cardEl : null) }

    const sandbox = {
      AbortController,
      Date,
      performance: { now: () => 10_000 },
      setTimeout,
      clearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame() {},
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
      NodeFilter: { SHOW_TEXT: 4 },
      Element: class {},
      HTMLButtonElement: class {},
      fetch: async (_url, opts) => {
        const body = JSON.parse(opts.body)
        apiCalls.push(body)
        const res = await harness.callApi(body)
        return { ok: res.status >= 200 && res.status < 300, status: res.status, async json() { return res.json } }
      },
      window: {
        addEventListener() {},
        removeEventListener() {},
        localStorage: {
          setItem(k, v) { storageMap.set(k, v) },
          removeItem(k) { storageMap.delete(k) },
          getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null },
        },
        getSelection: () => ({
          rangeCount: 1,
          isCollapsed: true,
          getRangeAt: () => ({
            startContainer: editorEl,
            startOffset: 0,
            getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 1 }],
          }),
          removeAllRanges() {},
          addRange() {},
        }),
        __ModuleLoader__: { load(spec) { loadedModule = spec } },
      },
      document: {
        activeElement: editorEl,
        visibilityState: 'visible',
        addEventListener() {},
        removeEventListener() {},
        getElementById: () => null,
        createElement: () => ({ id: '', textContent: '', remove() {} }),
        head: { appendChild() {} },
        createTreeWalker: () => ({ nextNode: () => null }),
        createRange: () => ({ setStart() {}, setEnd() {}, collapse() {}, getClientRects: () => [] }),
      },
    }
    vm.runInNewContext(clientCode, sandbox)

    const refs = []
    const ranEffects = new Map()
    let refCursor = 0
    let effectCursor = 0
    const pendingEffects = []

    const fakeReact = {
      createElement(_type, props) {
        if (props?.ref) props.ref.current = anchorEl
        return null
      },
      Fragment: Symbol('Fragment'),
      useCallback: fn => fn,
      useRef(initial) {
        const idx = refCursor++
        if (!(idx in refs)) refs[idx] = { current: initial }
        return refs[idx]
      },
      useState: v => [typeof v === 'function' ? v() : v, () => {}],
      useEffect(fn, deps) {
        const idx = effectCursor++
        const prev = ranEffects.get(idx)
        const changed = !prev || !deps || deps.length !== prev.deps?.length
          || deps.some((d, i) => !Object.is(d, prev.deps[i]))
        if (changed) pendingEffects.push({ idx, fn, deps })
      },
    }

    const plugin = loadedModule.factory(() => fakeReact)
    const slots = new Map()
    const disposers = []
    plugin.apply({
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      locale: { register: () => () => {} },
      slots: {
        inject(_name, fn) { fn() },
        register(meta, Comp) {
          slots.set(meta.name, Comp)
          return () => {}
        },
      },
    })

    const Controller = slots.get('conversation.input.overlay')
    const drafts = []
    let currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: ['att-img-1'] }

    function renderController() {
      refCursor = 0
      effectCursor = 0
      pendingEffects.length = 0
      Controller({
        sessionId: 's1',
        useInput: sel => sel(currentInput),
        inputActions: { setDraft: text => drafts.push(text) },
        useSession: sel => sel({ subagent: null }),
        useSessions: sel => sel({ byId: { s1: { cwd: '/workspace/demo' } } }),
        useProjection: () => '/workspace/demo',
      })
      for (const eff of pendingEffects) {
        const prev = ranEffects.get(eff.idx)
        if (prev?.cleanup) prev.cleanup()
        const cleanup = eff.fn()
        ranEffects.set(eff.idx, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
      }
    }

    renderController()
    await new Promise(r => setTimeout(r, 20))

    // 1) Composer has empty text draft BUT has a pending image attachment ->
    // ArrowUp MUST NOT inject 'earlier prompt' into the image-only draft!
    const keydown = cardListeners.get('keydown')
    let prevented = false
    keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() { prevented = true } })
    assert.equal(prevented, false)
    assert.deepEqual(drafts, [])

    // 2) Removing attachment lets ArrowUp work normally
    currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [] }
    renderController()
    keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() { prevented = true } })
    assert.equal(prevented, true)
    assert.deepEqual(drafts, ['earlier prompt'])

    // 3) Submitting a message containing a chat quote (`[data-composer-quote]`):
    // Browser clipboardText puts quote + body on one line, while Host receives
    // serialized Markdown with `\n\n` paragraph separation. Client MUST defer to
    // Host `session/event` so ONLY 1 canonical entry is recorded (no duplicates!).
    apiCalls.length = 0
    hasQuoteDom = true
    currentInput = {
      phase: 'plain',
      draft: '> quoted line 请解释一下',
      claim: null,
      occurrences: [],
      attachmentIds: [],
    }
    renderController()

    // Enter sending phase (DSH defaultSink)
    currentInput = { ...currentInput, phase: 'sending' }
    renderController()

    // Host emits canonical serialized user/message event (`\n\n` paragraph separation)
    harness.emitSessionEvent(harness.ctx.sessions.get('s1'), {
      type: 'user/message',
      time: Date.now() + 50,
      data: {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '> quoted line\n\n请解释一下' }],
      },
    })

    // Composer clears back to plain
    hasQuoteDom = false
    currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [] }
    renderController()
    await new Promise(r => setTimeout(r, 30))

    // Client MUST NOT have called action:'record' with raw single-line clipboardText!
    assert.equal(apiCalls.filter(c => c.action === 'record').length, 0)

    // Host history MUST contain ONLY the single canonical Markdown quote entry + earlier prompt
    const hostList = await harness.callApi({ action: 'list', sessionId: 's1' })
    assert.deepEqual(hostList.json.prompts, ['> quoted line\n\n请解释一下', 'earlier prompt'])

    // LocalStorage fallback MUST remain empty at rest
    assert.equal(storageMap.size, 0)

    for (const entry of ranEffects.values()) {
      if (entry.cleanup) entry.cleanup()
    }
    for (const d of disposers) d()
  } finally {
    await harness.dispose()
  }
})

test('Host route blocks late pre-clear record waiting on session stat from writing back after clearAll', async () => {
  const harness = await createMockHostContext({ scope: 'global', maxEntries: 100 })
  try {
    let releaseStat = null
    let statCalls = 0
    harness.ctx.sessionPersistence.stat = async () => {
      statCalls += 1
      if (statCalls === 1) {
        await new Promise((resolve) => { releaseStat = resolve })
      }
      return { header: { id: 's-late', cwd: '/workspace/demo' } }
    }

    apply(harness.ctx, harness.configObj)
    // Ensure store is initialized before racing record vs clear
    const initial = await harness.callApi({ action: 'list', sessionId: 's1' })
    assert.equal(initial.status, 200)

    // Start a record for 's-late' which pauses inside sessionPersistence.stat()
    const lateRecordPromise = harness.callApi({
      action: 'record',
      prompt: 'stale-prompt-before-clear',
      sessionId: 's-late',
      cwd: '/workspace/demo',
    })
    while (!releaseStat) await new Promise(r => setImmediate(r))

    // Meanwhile clear succeeds completely
    const clearRes = await harness.callApi({ action: 'clear' })
    assert.equal(clearRes.status, 200)
    assert.equal(clearRes.json.ok, true)

    // Now release the paused stat() so the late record finishes
    releaseStat()
    const lateRecordRes = await lateRecordPromise
    assert.equal(lateRecordRes.status, 200)
    assert.equal(lateRecordRes.json.recorded, false)
    assert.equal(lateRecordRes.json.staleAfterClear, true)

    // Both live list and disk MUST remain empty
    const listAfter = await harness.callApi({ action: 'list', sessionId: 's-late' })
    assert.deepEqual(listAfter.json.prompts, [])
    const historyFile = join(harness.homeDir, 'plugins', '@kabxx', 'dsh-input-history', `v${manifest.version}`, 'history.json')
    const disk = JSON.parse(await readFile(historyFile, 'utf8'))
    assert.equal(disk.entries.length, 0)

    // A brand-new record submitted AFTER clear MUST still succeed
    harness.ctx.sessionPersistence.stat = async () => ({ header: { id: 's-new', cwd: '/workspace/demo' } })
    const freshRes = await harness.callApi({
      action: 'record',
      prompt: 'fresh-after-clear',
      sessionId: 's-new',
      cwd: '/workspace/demo',
    })
    assert.equal(freshRes.json.recorded, true)
    const listFresh = await harness.callApi({ action: 'list', sessionId: 's-new' })
    assert.deepEqual(listFresh.json.prompts, ['fresh-after-clear'])
  } finally {
    await harness.dispose()
  }
})

test('Lowering maxEntries during paused initial backfill trims BOTH returned list and disk file to the new limit', async () => {
  const harness = await createMockHostContext({ scope: 'global', maxEntries: 100 })
  try {
    let releaseBackfill = null
    const events = Array.from({ length: 25 }, (_, i) => ({
      seq: i,
      type: 'user/message',
      time: 10_000 + i * 100,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `backfill-msg-${i + 1}` }] },
    }))
    harness.ctx.sessionPersistence = {
      async list() {
        return [{ header: { id: 's-bf', cwd: '/workspace/demo', createdAt: 10_000, updatedAt: 13_000 } }]
      },
      async stat() { return null },
      async open() {
        await new Promise((resolve) => { releaseBackfill = resolve })
        return {
          inheritedEventCount: 0,
          async read() { return { events } },
          async close() {},
        }
      },
    }

    apply(harness.ctx, harness.configObj)
    while (!releaseBackfill) await new Promise(r => setImmediate(r))

    // Lower maxEntries from 100 -> 10 while backfill is paused
    const setRes = await harness.callApi({ action: 'setConfig', patch: { maxEntries: 10 } })
    assert.equal(setRes.status, 200)
    assert.equal(setRes.json.config.maxEntries, 10)

    // Resume backfill
    releaseBackfill()
    const listRes = await harness.callApi({ action: 'list', sessionId: 's-bf' })
    assert.equal(listRes.status, 200)
    assert.equal(listRes.json.prompts.length, 10)
    assert.equal(listRes.json.prompts[0], 'backfill-msg-25')
    assert.equal(listRes.json.totalStored, 10)

    // Verify disk file ALSO strictly has 10 entries, NOT 25!
    const historyFile = join(harness.homeDir, 'plugins', '@kabxx', 'dsh-input-history', `v${manifest.version}`, 'history.json')
    const disk = JSON.parse(await readFile(historyFile, 'utf8'))
    assert.equal(disk.entries.length, 10)
  } finally {
    await harness.dispose()
  }
})

test('Built dist/client.js isolates BroadcastChannel across same-origin deployments with different path prefixes', async () => {
  const clientCode = readFileSync(resolve(rootDir, 'dist/client.js'), 'utf8')
  const channelsByName = new Map()
  class SharedMockBroadcastChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      const set = channelsByName.get(name) || new Set()
      set.add(this)
      channelsByName.set(name, set)
    }
    postMessage(data) {
      for (const peer of channelsByName.get(this.name) || []) {
        if (peer !== this && typeof peer.onmessage === 'function') peer.onmessage({ data })
      }
    }
    close() {
      channelsByName.get(this.name)?.delete(this)
    }
  }

  function mountDeploymentTab(baseURI, initialPrompts) {
    let loadedModule = null
    const cardListeners = new Map()
    const drafts = []
    let currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [] }
    const editorEl = {
      isContentEditable: true,
      children: [],
      contains: () => true,
      getAttribute: () => null,
      hasAttribute: () => false,
      focus() {},
      getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20, width: 100 }),
      getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 100 }],
      firstElementChild: null,
      lastElementChild: null,
      childNodes: [],
    }
    const cardEl = {
      addEventListener(type, fn) { cardListeners.set(type, fn) },
      removeEventListener(type) { cardListeners.delete(type) },
      querySelector(sel) {
        if (sel === '[data-composer-input]') return editorEl
        return null
      },
    }
    const anchorEl = { closest: sel => (sel === '[data-composer-card]' ? cardEl : null) }

    const sandbox = {
      URL,
      AbortController,
      Date,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame() {},
      performance: { now: () => Date.now() },
      Element: class {},
      HTMLButtonElement: class {},
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
      NodeFilter: { SHOW_TEXT: 4 },
      BroadcastChannel: SharedMockBroadcastChannel,
      fetch: async (_url, opts) => {
        const body = JSON.parse(opts.body)
        if (body.action === 'list') {
          return {
            ok: true,
            status: 200,
            async json() {
              return { ok: true, prompts: initialPrompts, config: { scope: 'global', maxEntries: 100 }, totalStored: initialPrompts.length }
            },
          }
        }
        return { ok: true, status: 200, async json() { return { ok: true, recorded: true, totalStored: initialPrompts.length + 1 } } }
      },
      window: {
        location: { href: baseURI },
        addEventListener() {},
        removeEventListener() {},
        getSelection: () => ({
          rangeCount: 1,
          isCollapsed: true,
          getRangeAt: () => ({
            startContainer: editorEl,
            startOffset: 0,
            getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 0 }],
          }),
          removeAllRanges() {},
          addRange() {},
        }),
        __ModuleLoader__: { load(mod) { loadedModule = mod } },
      },
      document: {
        baseURI,
        activeElement: editorEl,
        visibilityState: 'visible',
        head: { appendChild() {} },
        getElementById: () => null,
        createElement: () => ({ textContent: '', remove() {} }),
        createTreeWalker: () => ({ nextNode: () => null }),
        createRange: () => ({ setStart() {}, setEnd() {}, collapse() {}, getClientRects: () => [] }),
        addEventListener() {},
        removeEventListener() {},
      },
    }
    vm.runInNewContext(clientCode, sandbox)

    const refs = []
    const ranEffects = new Map()
    let refCursor = 0
    let effectCursor = 0
    const pendingEffects = []
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useCallback: fn => fn,
      useRef: (init) => {
        const idx = refCursor++
        if (refs.length <= idx) refs.push({ current: init === null && idx === 0 ? anchorEl : init })
        return refs[idx]
      },
      useEffect: (fn, deps) => {
        const idx = effectCursor++
        const prev = ranEffects.get(idx)
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
          || deps.some((d, i) => !Object.is(d, prev.deps[i]))
        if (changed) pendingEffects.push({ idx, fn, deps })
      },
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
    }

    const plugin = loadedModule.factory(() => fakeReact)
    const slots = new Map()
    const disposers = []
    plugin.apply({
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      locale: { register: () => () => {} },
      slots: {
        inject(_n, fn) { fn() },
        register(meta, Comp) { slots.set(meta.name, Comp); return () => {} },
      },
    })

    const Controller = slots.get('conversation.input.overlay')
    function render() {
      refCursor = 0
      effectCursor = 0
      pendingEffects.length = 0
      Controller({
        sessionId: 's1',
        useInput: sel => sel(currentInput),
        inputActions: { setDraft: text => drafts.push(text) },
        useSession: sel => sel({ subagent: null, pendingSubmissions: [], running: false }),
        useSessions: sel => sel({ byId: { s1: { cwd: '/proj', updatedAt: 1000 } } }),
        useProjection: key => (key === 'workingDirectory' ? '/proj' : undefined),
      })
      for (const eff of pendingEffects) {
        if (ranEffects.get(eff.idx)?.cleanup) ranEffects.get(eff.idx).cleanup()
        const cleanup = eff.fn()
        ranEffects.set(eff.idx, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
      }
    }

    render()
    return {
      drafts,
      submitCommand(text) {
        currentInput = { phase: 'claimed', draft: text, claim: { token: text.split(/\s+/)[0] }, occurrences: [], attachmentIds: [] }
        render()
        currentInput = { ...currentInput, phase: 'submitting' }
        render()
        currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [] }
        render()
      },
      pressUp() {
        drafts.length = 0
        let prevented = false
        cardListeners.get('keydown')({ key: 'ArrowUp', defaultPrevented: false, preventDefault() { prevented = true } })
        return { prevented, drafts: [...drafts] }
      },
      dispose() {
        for (const e of ranEffects.values()) if (e.cleanup) e.cleanup()
        for (const d of disposers) d()
      },
    }
  }

  const deployA1 = mountDeploymentTab('https://dev.example.com/dsh-a/', ['a-old'])
  const deployA2 = mountDeploymentTab('https://dev.example.com/dsh-a/?session=s2', ['a-old'])
  const deployB = mountDeploymentTab('https://dev.example.com/dsh-b/', ['b-old'])
  await new Promise(r => setTimeout(r, 20))

  // Submitting in /dsh-a/ MUST sync to /dsh-a/?session=s2, and MUST NOT leak into /dsh-b/!
  deployA1.submitCommand('/plan secret-from-deploy-a')
  await new Promise(r => setTimeout(r, 20))

  assert.deepEqual(deployA2.pressUp().drafts, ['/plan secret-from-deploy-a'])
  assert.deepEqual(deployB.pressUp().drafts, ['b-old'])

  deployA1.dispose()
  deployA2.dispose()
  deployB.dispose()
})

test('Built dist/client.js updates open config page count & Clear button live when another tab records the first prompt', async () => {
  const harness = await createMockHostContext({ scope: 'global', maxEntries: 100 })
  try {
    apply(harness.ctx, harness.configObj)
    const clientCode = readFileSync(resolve(rootDir, 'dist/client.js'), 'utf8')
    const channelsByName = new Map()
    class SharedMockBroadcastChannel {
      constructor(name) {
        this.name = name
        this.onmessage = null
        const set = channelsByName.get(name) || new Set()
        set.add(this)
        channelsByName.set(name, set)
      }
      postMessage(data) {
        for (const peer of channelsByName.get(this.name) || []) {
          if (peer !== this && typeof peer.onmessage === 'function') peer.onmessage({ data })
        }
      }
      close() {
        channelsByName.get(this.name)?.delete(this)
      }
    }

    let loadedModule = null
    const sandbox = {
      URL,
      AbortController,
      Date,
      setTimeout,
      clearTimeout,
      BroadcastChannel: SharedMockBroadcastChannel,
      fetch: async (_url, opts) => {
        const body = JSON.parse(opts.body)
        const res = await harness.callApi(body)
        return { ok: res.status >= 200 && res.status < 300, status: res.status, async json() { return res.json } }
      },
      window: {
        location: { href: 'http://127.0.0.1:3080/' },
        addEventListener() {},
        removeEventListener() {},
        __ModuleLoader__: { load(mod) { loadedModule = mod } },
      },
      document: {
        baseURI: 'http://127.0.0.1:3080/',
        visibilityState: 'visible',
        head: { appendChild() {} },
        getElementById: () => null,
        createElement: () => ({ textContent: '', remove() {} }),
        addEventListener() {},
        removeEventListener() {},
      },
    }
    vm.runInNewContext(clientCode, sandbox)

    const states = []
    const refs = []
    const callbacks = []
    const ranEffects = new Map()
    let stateCursor = 0
    let refCursor = 0
    let callbackCursor = 0
    let effectCursor = 0
    let latestTree = null
    let renderQueued = false
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useCallback: (fn, deps) => {
        const idx = callbackCursor++
        const prev = callbacks[idx]
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
          || deps.some((d, i) => !Object.is(d, prev.deps[i]))
        if (changed) callbacks[idx] = { fn, deps }
        return callbacks[idx].fn
      },
      useRef: (init) => {
        const idx = refCursor++
        if (refs.length <= idx) refs.push({ current: init })
        return refs[idx]
      },
      useState: (init) => {
        const idx = stateCursor++
        if (states.length <= idx) states.push(typeof init === 'function' ? init() : init)
        return [states[idx], (val) => {
          const next = typeof val === 'function' ? val(states[idx]) : val
          if (Object.is(next, states[idx])) return
          states[idx] = next
          if (!renderQueued) {
            renderQueued = true
            queueMicrotask(() => {
              renderQueued = false
              rerender()
            })
          }
        }]
      },
      useEffect: (fn, deps) => {
        const idx = effectCursor++
        const prev = ranEffects.get(idx)
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
          || deps.some((d, i) => !Object.is(d, prev.deps[i]))
        if (changed) pendingEffects.push({ idx, fn, deps })
      },
    }
    let pendingEffects = []

    const plugin = loadedModule.factory(() => fakeReact)
    const slots = new Map()
    const disposers = []
    plugin.apply({
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      locale: { register: () => () => {} },
      slots: {
        inject(_n, fn) { fn() },
        register(meta, Comp) { slots.set(meta.name, Comp); return () => {} },
      },
    })
    const ConfigPage = slots.get('plugins.bundle.config')
    function rerender() {
      stateCursor = 0
      refCursor = 0
      callbackCursor = 0
      effectCursor = 0
      pendingEffects = []
      latestTree = ConfigPage({ t: k => k })
      const toRun = pendingEffects
      pendingEffects = []
      for (const eff of toRun) {
        if (ranEffects.get(eff.idx)?.cleanup) ranEffects.get(eff.idx).cleanup()
        ranEffects.set(eff.idx, { deps: eff.deps, cleanup: null })
        const cleanup = eff.fn()
        ranEffects.set(eff.idx, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
      }
    }
    function findButtons(node, out = []) {
      if (!node || typeof node !== 'object') return out
      if (node.type === 'button') out.push(node)
      for (const child of node.children || []) findButtons(child, out)
      return out
    }

    rerender()
    await new Promise(r => setTimeout(r, 30))

    // Initially empty: Clear button MUST be disabled
    const clearBtnBefore = findButtons(latestTree).find(b => b.children.includes('config.clear'))
    assert.ok(clearBtnBefore)
    assert.equal(clearBtnBefore.props.disabled, true)

    // Another tab records the first prompt on Host and broadcasts `recorded` on the deployment channel
    await harness.callApi({ action: 'record', prompt: 'first-ever-prompt', sessionId: 's1', cwd: '/workspace/demo' })
    const siblingChannel = new SharedMockBroadcastChannel(
      'dsh-input-history-sync-v1:http://127.0.0.1:3080/api/dsh-input-history',
    )
    siblingChannel.postMessage({
      tabId: 'sibling-tab',
      deploymentScope: 'http://127.0.0.1:3080/api/dsh-input-history',
      type: 'recorded',
      entry: { prompt: 'first-ever-prompt', sessionId: 's1', cwd: '/workspace/demo' },
    })
    await new Promise(r => setTimeout(r, 30))

    // Open ConfigPage MUST now reflect 1 entry and enable the Clear button without reopening!
    const clearBtnAfter = findButtons(latestTree).find(b => b.children.includes('config.clear'))
    assert.ok(clearBtnAfter)
    assert.equal(clearBtnAfter.props.disabled, false)

    for (const e of ranEffects.values()) if (e.cleanup) e.cleanup()
    for (const d of disposers) d()
  } finally {
    await harness.dispose()
  }
})

test('Built dist/client.js surfaces remote records received while browsing and refreshes when queued quoted messages drain', async () => {
  const clientCode = readFileSync(resolve(rootDir, 'dist/client.js'), 'utf8')
  const channelsByName = new Map()
  class SharedMockBroadcastChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      const set = channelsByName.get(name) || new Set()
      set.add(this)
      channelsByName.set(name, set)
    }
    postMessage(data) {
      for (const peer of channelsByName.get(this.name) || []) {
        if (peer !== this && typeof peer.onmessage === 'function') peer.onmessage({ data })
      }
    }
    close() {
      channelsByName.get(this.name)?.delete(this)
    }
  }

  let loadedModule = null
  const cardListeners = new Map()
  let hostPrompts = ['old-1']
  let hasQuoteDom = false
  const editorEl = {
    isContentEditable: true,
    children: [],
    contains: () => true,
    getAttribute: () => null,
    hasAttribute: () => false,
    focus() {},
    getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20, width: 100 }),
    getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 100 }],
    firstElementChild: null,
    lastElementChild: null,
    childNodes: [],
  }
  const cardEl = {
    addEventListener(type, fn) { cardListeners.set(type, fn) },
    removeEventListener(type) { cardListeners.delete(type) },
    querySelector(sel) {
      if (sel === '[data-composer-input]') return editorEl
      if (sel === '[data-composer-quote]') return hasQuoteDom ? {} : null
      return null
    },
  }
  const anchorEl = { closest: sel => (sel === '[data-composer-card]' ? cardEl : null) }

  const sandbox = {
    URL,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    performance: { now: () => Date.now() },
    Element: class {},
    HTMLButtonElement: class {},
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    NodeFilter: { SHOW_TEXT: 4 },
    BroadcastChannel: SharedMockBroadcastChannel,
    fetch: async (_url, opts) => {
      const body = JSON.parse(opts.body)
      if (body.action === 'list') {
        return {
          ok: true,
          status: 200,
          async json() {
            return { ok: true, prompts: [...hostPrompts], config: { scope: 'global', maxEntries: 100 }, totalStored: hostPrompts.length }
          },
        }
      }
      return { ok: true, status: 200, async json() { return { ok: true, recorded: true, totalStored: hostPrompts.length } } }
    },
    window: {
      location: { href: 'http://127.0.0.1:3080/' },
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => ({
        rangeCount: 1,
        isCollapsed: true,
        getRangeAt: () => ({
          startContainer: editorEl,
          startOffset: 0,
          getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 0 }],
        }),
        removeAllRanges() {},
        addRange() {},
      }),
      __ModuleLoader__: { load(mod) { loadedModule = mod } },
    },
    document: {
      baseURI: 'http://127.0.0.1:3080/',
      activeElement: editorEl,
      visibilityState: 'visible',
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ textContent: '', remove() {} }),
      createTreeWalker: () => ({ nextNode: () => null }),
      createRange: () => ({ setStart() {}, setEnd() {}, collapse() {}, getClientRects: () => [] }),
      addEventListener() {},
      removeEventListener() {},
    },
  }
  vm.runInNewContext(clientCode, sandbox)

  const refs = []
  const callbacks = []
  const ranEffects = new Map()
  let refCursor = 0
  let callbackCursor = 0
  let effectCursor = 0
  const pendingEffects = []
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useCallback: (fn, deps) => {
      const idx = callbackCursor++
      const prev = callbacks[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) callbacks[idx] = { fn, deps }
      return callbacks[idx].fn
    },
    useRef: (init) => {
      const idx = refCursor++
      if (refs.length <= idx) refs.push({ current: init === null && idx === 0 ? anchorEl : init })
      return refs[idx]
    },
    useEffect: (fn, deps) => {
      const idx = effectCursor++
      const prev = ranEffects.get(idx)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) pendingEffects.push({ idx, fn, deps })
    },
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }

  const plugin = loadedModule.factory(() => fakeReact)
  const slots = new Map()
  const disposers = []
  plugin.apply({
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    locale: { register: () => () => {} },
    slots: {
      inject(_n, fn) { fn() },
      register(meta, Comp) { slots.set(meta.name, Comp); return () => {} },
    },
  })

  const Controller = slots.get('conversation.input.overlay')
  const drafts = []
  let currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [], queue: [] }
  let currentSession = { subagent: null, pendingSubmissions: [], running: false }
  let currentInbox = { 'next-turn': [], 'next-step': [] }

  function render() {
    refCursor = 0
    callbackCursor = 0
    effectCursor = 0
    pendingEffects.length = 0
    Controller({
      sessionId: 's1',
      useInput: sel => sel(currentInput),
      inputActions: {
        setDraft(text) {
          drafts.push(text)
          currentInput = { ...currentInput, draft: text }
        },
      },
      useSession: sel => sel(currentSession),
      useSessions: sel => sel({ byId: { s1: { cwd: '/proj', updatedAt: 1000 } } }),
      useProjection: key => (key === 'workingDirectory' ? '/proj' : (key === 'inbox' ? currentInbox : undefined)),
    })
    for (const eff of pendingEffects) {
      if (ranEffects.get(eff.idx)?.cleanup) ranEffects.get(eff.idx).cleanup()
      ranEffects.set(eff.idx, { deps: eff.deps, cleanup: null })
      const cleanup = eff.fn()
      ranEffects.set(eff.idx, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
    }
  }

  render()
  await new Promise(r => setTimeout(r, 20))

  const keydown = cardListeners.get('keydown')

  // Part A: Start browsing 'old-1', receive a new record from sibling tab while browsing,
  // step back to empty draft, then press ArrowUp -> MUST immediately recall 'from-sibling-while-browsing'!
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, 'old-1')

  const sibling = new SharedMockBroadcastChannel(
    'dsh-input-history-sync-v1:http://127.0.0.1:3080/api/dsh-input-history',
  )
  sibling.postMessage({
    tabId: 'other-tab',
    deploymentScope: 'http://127.0.0.1:3080/api/dsh-input-history',
    type: 'recorded',
    entry: { prompt: 'from-sibling-while-browsing', sessionId: 's2', cwd: '/proj' },
  })
  // Step down: 'old-1' -> 'from-sibling-while-browsing' -> ''
  keydown({ key: 'ArrowDown', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, 'from-sibling-while-browsing')
  keydown({ key: 'ArrowDown', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, '')

  // Press ArrowUp again from empty draft -> immediately recalls 'from-sibling-while-browsing'
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, 'from-sibling-while-browsing')
  // Exit back to empty
  keydown({ key: 'ArrowDown', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, '')

  // Part B: Submit a queued quoted message while running; Host does NOT record it during
  // the initial 0ms & 250ms polls (it's sitting in inbox['next-turn']).
  hostPrompts = ['from-sibling-while-browsing', 'old-1']
  currentSession = { subagent: null, pendingSubmissions: [], running: true }
  hasQuoteDom = true
  currentInput = { phase: 'plain', draft: '> quote queued msg', claim: null, occurrences: [], attachmentIds: [], queue: [] }
  render()
  currentInput = { ...currentInput, phase: 'sending' }
  render()
  hasQuoteDom = false
  currentInbox = { 'next-turn': [{ id: 'q1' }], 'next-step': [] }
  currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [], queue: [{ id: 'q1' }] }
  render()
  // Wait past the initial 250ms deferred sync timer while item is STILL queued (not committed on Host yet)
  await new Promise(r => setTimeout(r, 300))

  // Now (later!) the queued message drains on Host into durable user/message and leaves inbox['next-turn']
  hostPrompts = ['> quote\n\nqueued msg', 'from-sibling-while-browsing', 'old-1']
  currentInbox = { 'next-turn': [], 'next-step': [] }
  currentInput = { ...currentInput, queue: [] }
  render()
  await new Promise(r => setTimeout(r, 30))

  // ArrowUp MUST immediately recall the newly drained queued quoted message without manual refresh!
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, '> quote\n\nqueued msg')

  for (const e of ranEffects.values()) if (e.cleanup) e.cleanup()
  for (const d of disposers) d()
})

test('Host trims disk immediately on Cordis loader/volatile-update when maxEntries is lowered externally', async () => {
  const harness = await createMockHostContext({ scope: 'global', maxEntries: 50 })
  try {
    apply(harness.ctx, harness.configObj)
    for (let i = 1; i <= 25; i += 1) {
      await harness.callApi({ action: 'record', prompt: `entry-${i}`, sessionId: 's1', cwd: '/workspace/demo' })
    }

    const storagePath = join(
      harness.homeDir,
      'plugins',
      '@kabxx',
      'dsh-input-history',
      `v${manifest.version}`,
      'history.json',
    )
    assert.equal(JSON.parse(await readFile(storagePath, 'utf8')).entries.length, 25)

    // External config editor lowers maxEntries to 12 and fires Cordis `loader/volatile-update`
    harness.setExternalConfig({ maxEntries: 12 })
    // Wait for async trim to flush (getConfig awaits store.flush())
    const cfg = await harness.callApi({ action: 'getConfig' })
    assert.equal(cfg.json.totalStored, 12)
    assert.equal(JSON.parse(await readFile(storagePath, 'utf8')).entries.length, 12)
  } finally {
    await harness.dispose()
  }
})

test('Host captures queued ordinary messages once via agent/inbox/spliced and deduplicates delayed user/message > 5s later', async () => {
  const harness = await createMockHostContext({ scope: 'global', maxEntries: 100 })
  try {
    apply(harness.ctx, harness.configObj)
    // Ensure store is open
    await harness.callApi({ action: 'list', sessionId: 's1' })

    const s1 = harness.ctx.sessions.get('s1')
    const s2 = harness.ctx.sessions.get('s-switched')

    // t=1s: Session A enqueues a prompt (agent/inbox/spliced)
    harness.emitSessionEvent(s1, {
      type: 'agent/inbox/spliced',
      time: 1_000,
      data: {
        target: 'next-turn',
        start: 0,
        inserted: [{ id: 'msg-queue-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'queued-in-A' }] }],
      },
    })

    // t=10s: Session B sends a newer prompt
    harness.emitSessionEvent(s2, {
      type: 'agent/inbox/spliced',
      time: 10_000,
      data: {
        target: 'next-turn',
        start: 0,
        inserted: [{ id: 'msg-b-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'sent-in-B' }] }],
      },
    })

    // t=35s (> 5s later): Session A's queued message finally runs and emits user/message
    harness.emitSessionEvent(s1, {
      type: 'user/message',
      time: 35_000,
      data: { id: 'msg-queue-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'queued-in-A' }] },
    })

    const listed = await harness.callApi({ action: 'list', sessionId: 's1' })
    assert.deepEqual(listed.json.prompts, ['sent-in-B', 'queued-in-A'])

    const storagePath = join(
      harness.homeDir,
      'plugins',
      '@kabxx',
      'dsh-input-history',
      `v${manifest.version}`,
      'history.json',
    )
    const onDisk = JSON.parse(await readFile(storagePath, 'utf8'))
    assert.equal(onDisk.entries.find(e => e.prompt === 'queued-in-A').useCount, 1)
  } finally {
    await harness.dispose()
  }
})

test('Built dist/client.js clears untouched recalled prompt on clear/session-switch, rejects >50k prompts, and places ArrowDown caret on last line before @README.md', async () => {
  const clientCode = readFileSync(resolve(rootDir, 'dist/client.js'), 'utf8')
  const channelsByName = new Map()
  class SharedMockBroadcastChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      const set = channelsByName.get(name) || new Set()
      set.add(this)
      channelsByName.set(name, set)
    }
    postMessage(data) {
      for (const peer of channelsByName.get(this.name) || []) {
        if (peer !== this && typeof peer.onmessage === 'function') peer.onmessage({ data })
      }
    }
    close() { channelsByName.get(this.name)?.delete(this) }
  }

  let hostPrompts = ['line 1\ncheck @README.md', 'older-secret']
  const recordedPayloads = []
  let forceRejectRecord = false

  // Multi-block mock editor DOM so placeCaret('last-line-offset', offset) is genuinely verified!
  let blockNodes = []
  let lastSelectionRange = null
  const cardListeners = new Map()
  const editorEl = {
    isContentEditable: true,
    getAttribute: () => null,
    hasAttribute: () => false,
    contains: node => node === editorEl || blockNodes.includes(node) || blockNodes.some(b => b.childNodes.includes(node)),
    focus() {},
    get children() { return blockNodes },
    get firstElementChild() { return blockNodes[0] ?? null },
    get lastElementChild() { return blockNodes[blockNodes.length - 1] ?? null },
    get childNodes() { return blockNodes },
    getBoundingClientRect: () => ({ top: 0, bottom: blockNodes.length > 1 ? 40 : 20, height: blockNodes.length > 1 ? 40 : 20 }),
  }
  const scrollEl = { scrollTop: 0, scrollHeight: 200 }
  const cardEl = {
    querySelector: sel => (sel === '[data-composer-input]' ? editorEl : (sel === '[data-input-scroll]' ? scrollEl : null)),
    addEventListener: (type, fn) => cardListeners.set(type, fn),
    removeEventListener: (type) => cardListeners.delete(type),
  }
  const anchorEl = { closest: sel => (sel === '[data-composer-card]' ? cardEl : null) }

  function syncBlocksFromText(text) {
    const lines = String(text ?? '').split('\n')
    blockNodes = lines.map((line, lineIdx) => {
      const textNode = {
        nodeType: 3,
        textContent: line,
        lineIdx,
        parentNode: null,
        childNodes: [],
      }
      const p = {
        nodeType: 1,
        lineIdx,
        textContent: line,
        childNodes: line.length > 0 ? [textNode] : [],
        firstChild: line.length > 0 ? textNode : null,
        lastChild: line.length > 0 ? textNode : null,
        getClientRects: () => [{ top: lineIdx * 20, bottom: (lineIdx + 1) * 20, height: 20 }],
        getBoundingClientRect: () => ({ top: lineIdx * 20, bottom: (lineIdx + 1) * 20, height: 20 }),
      }
      textNode.parentNode = p
      return p
    })
  }
  syncBlocksFromText('')

  const fakeRange = {
    collapsed: true,
    startContainer: null,
    startOffset: 0,
    setStart(node, offset) {
      this.startContainer = node
      this.startOffset = offset
    },
    collapse() { this.collapsed = true },
    selectNodeContents(node) { this._contentsOf = node },
    getClientRects() {
      // If measuring full editor contents, return one rect per line block.
      if (this._contentsOf === editorEl) {
        return blockNodes.map((_, i) => ({ top: i * 20, bottom: (i + 1) * 20, height: 20 }))
      }
      const idx = this.startContainer?.lineIdx ?? 0
      return [{ top: idx * 20, bottom: (idx + 1) * 20, height: 20 }]
    },
    getBoundingClientRect() {
      const rects = this.getClientRects()
      return rects[0] ?? { top: 0, bottom: 20, height: 20 }
    },
  }
  const fakeSelection = {
    rangeCount: 1,
    isCollapsed: true,
    getRangeAt: () => lastSelectionRange ?? fakeRange,
    removeAllRanges() { lastSelectionRange = null },
    addRange(r) {
      lastSelectionRange = {
        ...r,
        getClientRects: fakeRange.getClientRects,
        getBoundingClientRect: fakeRange.getBoundingClientRect,
        cloneRange() { return this },
      }
    },
  }

  let loadedModule = null
  const sandbox = {
    NodeFilter: { SHOW_TEXT: 4 },
    window: {
      __ModuleLoader__: { load(mod) { loadedModule = mod } },
      location: { href: 'http://127.0.0.1:3080/' },
      getSelection: () => fakeSelection,
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      baseURI: 'http://127.0.0.1:3080/',
      activeElement: editorEl,
      visibilityState: 'visible',
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' }),
      createTreeWalker: (root) => {
        const texts = []
        const walk = (n) => {
          if (!n) return
          if (n.nodeType === 3) texts.push(n)
          for (const c of n.childNodes || []) walk(c)
        }
        walk(root)
        let idx = -1
        return {
          nextNode() {
            idx += 1
            return idx < texts.length ? texts[idx] : null
          },
        }
      },
      createRange: () => ({
        startContainer: null,
        startOffset: 0,
        endContainer: null,
        endOffset: 0,
        _contentsOf: null,
        setStart(node, offset) { this.startContainer = node; this.startOffset = offset },
        setEnd(node, offset) { this.endContainer = node; this.endOffset = offset },
        collapse() {},
        selectNodeContents(node) { this._contentsOf = node },
        getClientRects() {
          const idx = this.startContainer?.lineIdx ?? 0
          return [{ top: idx * 20, bottom: (idx + 1) * 20, height: 20 }]
        },
        getBoundingClientRect() {
          const idx = this.startContainer?.lineIdx ?? 0
          return { top: idx * 20, bottom: (idx + 1) * 20, height: 20 }
        },
      }),
      addEventListener() {},
      removeEventListener() {},
    },
    Element: class {},
    HTMLButtonElement: class {},
    BroadcastChannel: SharedMockBroadcastChannel,
    AbortController,
    performance: { now: () => Date.now() },
    requestAnimationFrame: fn => setTimeout(fn, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout,
    clearTimeout,
    URL,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.action === 'record') {
        recordedPayloads.push(body)
        if (forceRejectRecord) {
          return { ok: true, status: 200, async json() { return { ok: true, recorded: false, totalStored: hostPrompts.length } } }
        }
        hostPrompts = [body.prompt, ...hostPrompts.filter(p => p !== body.prompt)]
        return { ok: true, status: 200, async json() { return { ok: true, recorded: true, cwd: '/proj', totalStored: hostPrompts.length } } }
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, prompts: [...hostPrompts], total: hostPrompts.length, totalStored: hostPrompts.length, cwd: '/proj', config: { scope: 'global', maxEntries: 100 } }
        },
      }
    },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(clientCode, sandbox)

  const refs = []
  const callbacks = []
  const ranLayoutEffects = new Map()
  const ranEffects = new Map()
  let refCursor = 0
  let cbCursor = 0
  let layoutCursor = 0
  let effCursor = 0
  const pendingLayout = []
  const pendingEff = []

  const fakeReact = {
    createElement: () => null,
    useCallback: (fn, deps) => {
      const idx = cbCursor++
      const prev = callbacks[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) callbacks[idx] = { fn, deps }
      return callbacks[idx].fn
    },
    useRef: (init) => {
      const idx = refCursor++
      if (refs.length <= idx) refs.push({ current: init === null && idx === 0 ? anchorEl : init })
      return refs[idx]
    },
    useLayoutEffect: (fn, deps) => {
      const idx = layoutCursor++
      const prev = ranLayoutEffects.get(idx)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) pendingLayout.push({ idx, fn, deps })
    },
    useEffect: (fn, deps) => {
      const idx = effCursor++
      const prev = ranEffects.get(idx)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) pendingEff.push({ idx, fn, deps })
    },
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }

  const plugin = loadedModule.factory(() => fakeReact)
  const slots = new Map()
  const disposers = []
  plugin.apply({
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    locale: { register: () => () => {} },
    slots: {
      inject(_n, fn) { fn() },
      register(meta, Comp) { slots.set(meta.name, Comp); return () => {} },
    },
  })

  const Controller = slots.get('conversation.input.overlay')
  const draftsBySession = { s1: '', s2: '' }
  let activeSid = 's1'
  let currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [], queue: [] }
  const actionsBySession = {
    s1: {
      setDraft(text) {
        draftsBySession.s1 = text
        if (activeSid === 's1') {
          currentInput = { ...currentInput, draft: text }
          syncBlocksFromText(text)
        }
      },
    },
    s2: {
      setDraft(text) {
        draftsBySession.s2 = text
        if (activeSid === 's2') {
          currentInput = { ...currentInput, draft: text }
          syncBlocksFromText(text)
        }
      },
    },
  }

  function render() {
    refCursor = 0
    cbCursor = 0
    layoutCursor = 0
    effCursor = 0
    pendingLayout.length = 0
    pendingEff.length = 0
    Controller({
      sessionId: activeSid,
      useInput: sel => sel(currentInput),
      inputActions: actionsBySession[activeSid],
      useSession: sel => sel({ subagent: null, pendingSubmissions: [], running: false }),
      useSessions: sel => sel({ byId: { [activeSid]: { cwd: '/proj', updatedAt: 1000 } } }),
      useProjection: key => (key === 'workingDirectory' ? '/proj' : undefined),
    })
    // Run ALL layout cleanups before layout effects (matching React's exact commit phase!)
    for (const eff of pendingLayout) {
      if (ranLayoutEffects.get(eff.idx)?.cleanup) ranLayoutEffects.get(eff.idx).cleanup()
    }
    for (const eff of pendingLayout) {
      const cleanup = eff.fn()
      ranLayoutEffects.set(eff.idx, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
    }
    for (const eff of pendingEff) {
      if (ranEffects.get(eff.idx)?.cleanup) ranEffects.get(eff.idx).cleanup()
    }
    for (const eff of pendingEff) {
      const cleanup = eff.fn()
      ranEffects.set(eff.idx, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
    }
  }

  render()
  await new Promise(r => setTimeout(r, 20))

  const keydown = cardListeners.get('keydown')

  // B7: Multi-line prompt ending with '@README.md' recalled via ArrowDown keeps caret on LAST line!
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, 'line 1\ncheck @README.md')
  assert.equal(lastSelectionRange.startContainer.lineIdx, 0) // ArrowUp -> line 0

  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, 'older-secret')

  // Step Down onto multi-line prompt ending with '@README.md':
  keydown({ key: 'ArrowDown', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, 'line 1\ncheck @README.md')
  // Caret MUST land on line 1 (last block) right before '@README.md' (offset 6), NOT line 0!
  assert.equal(lastSelectionRange.startContainer.lineIdx, 1)
  assert.equal(lastSelectionRange.startOffset, 6)

  // Next single ArrowDown MUST immediately exit back to '' in ONE keypress!
  keydown({ key: 'ArrowDown', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, '')

  // A4-1: Peeking via ArrowUp in s1 and switching to s2 MUST clear untouched recalled prompt from s1's draft!
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(draftsBySession.s1, 'line 1\ncheck @README.md')
  activeSid = 's2'
  currentInput = { phase: 'plain', draft: draftsBySession.s2, claim: null, occurrences: [], attachmentIds: [], queue: [] }
  syncBlocksFromText(draftsBySession.s2)
  render()
  assert.equal(draftsBySession.s1, '')

  // A4-2: Recalling via ArrowUp and MANUALLY editing in s2 MUST preserve the user's edited draft across switch!
  await new Promise(r => setTimeout(r, 20))
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() {} })
  render()
  currentInput = { ...currentInput, draft: 'edited draft by user' }
  draftsBySession.s2 = 'edited draft by user'
  syncBlocksFromText(draftsBySession.s2)
  render()
  activeSid = 's1'
  currentInput = { phase: 'plain', draft: draftsBySession.s1, claim: null, occurrences: [], attachmentIds: [], queue: [] }
  syncBlocksFromText(draftsBySession.s1)
  render()
  assert.equal(draftsBySession.s2, 'edited draft by user')

  // A4-3: Peeking via ArrowUp in s1 and receiving a 'cleared' broadcast MUST clear s1's composer draft!
  await new Promise(r => setTimeout(r, 20))
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(draftsBySession.s1, 'line 1\ncheck @README.md')
  const peer = new SharedMockBroadcastChannel(
    'dsh-input-history-sync-v1:http://127.0.0.1:3080/api/dsh-input-history',
  )
  peer.postMessage({
    tabId: 'other-tab',
    deploymentScope: 'http://127.0.0.1:3080/api/dsh-input-history',
    type: 'cleared',
  })
  render()
  assert.equal(draftsBySession.s1, '')

  // B3: Over-50,000-char slash command is rejected BEFORE optimistic nav/HTTP;
  // and Host `{ recorded: false }` rolls back optimistic entry via refresh!
  hostPrompts = ['kept-entry']
  const hugeCmd = `/plan ${'a'.repeat(50_010)}`
  currentInput = { phase: 'claimed', draft: hugeCmd, claim: { token: '/plan' }, occurrences: [], attachmentIds: [], queue: [] }
  render()
  currentInput = { ...currentInput, phase: 'submitting' }
  render()
  currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [], queue: [] }
  render()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(recordedPayloads.length, 0)

  forceRejectRecord = true
  currentInput = { phase: 'claimed', draft: '/plan rejected-by-host', claim: { token: '/plan' }, occurrences: [], attachmentIds: [], queue: [] }
  render()
  currentInput = { ...currentInput, phase: 'submitting' }
  render()
  currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [], queue: [] }
  render()
  await new Promise(r => setTimeout(r, 30))
  keydown({ key: 'ArrowUp', defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, 'kept-entry')

  for (const e of ranLayoutEffects.values()) if (e.cleanup) e.cleanup()
  for (const e of ranEffects.values()) if (e.cleanup) e.cleanup()
  for (const d of disposers) d()
})

test('Host drops agent/inbox/spliced events arriving while clearAll waits on file lock, and prevents later user/message resurrection', async () => {
  const harness = await createMockHostContext({ scope: 'global', maxEntries: 50 })
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' })
  try {
    apply(harness.ctx, harness.configObj)
    const session = { id: 'sess-clear-race', header: { id: 'sess-clear-race', origin: 'user', cwd: '/repo' } }

    // Seed one prompt so history.json exists on disk.
    harness.emitSessionEvent(session, {
      type: 'agent/inbox/spliced',
      time: 1000,
      data: {
        inserted: [{ id: 'msg-initial', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'initial prompt' }] }],
      },
    })
    const before = await harness.callApi({ action: 'list' })
    assert.deepEqual(before.json.prompts, ['initial prompt'])

    // Hold the cross-process lock with a live child PID so `action: 'clear'` blocks inside `#withFileLock`.
    const historyFile = join(
      harness.homeDir,
      'plugins',
      '@kabxx',
      'dsh-input-history',
      `v${manifest.version}`,
      'history.json',
    )
    const lockPath = `${historyFile}.lock`
    await writeFile(lockPath, JSON.stringify({
      pid: sleeper.pid,
      host: hostname(),
      instanceId: 'other-proc',
      token: 'external-holder',
      time: Date.now(),
    }), 'utf8')

    // Start clear while lock is held.
    const clearPromise = harness.callApi({ action: 'clear' })
    await new Promise(r => setTimeout(r, 60))

    // While clear is waiting for the lock, receive an `agent/inbox/spliced` event!
    harness.emitSessionEvent(session, {
      type: 'agent/inbox/spliced',
      time: 2000,
      data: {
        inserted: [{ id: 'msg-during-clear', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'queued while clearing' }] }],
      },
    })
    await new Promise(r => setTimeout(r, 20))

    // Release external lock so clear finishes and queued record runs behind it.
    await unlink(lockPath)
    const clearRes = await clearPromise
    assert.equal(clearRes.json.ok, true)
    assert.equal(clearRes.json.totalStored, 0)

    // List flushes `#writeChain`: the pre-clear queued prompt MUST NOT appear!
    const afterList = await harness.callApi({ action: 'list' })
    assert.equal(afterList.json.totalStored, 0)
    assert.deepEqual(afterList.json.prompts, [])

    const diskRaw = await readFile(historyFile, 'utf8')
    assert.equal(diskRaw.includes('queued while clearing'), false)
    assert.deepEqual(JSON.parse(diskRaw).entries, [])

    // Even when `user/message` with the same pre-clear messageId arrives later, it still must NOT resurrect!
    harness.emitSessionEvent(session, {
      type: 'user/message',
      time: 5000,
      data: {
        id: 'msg-during-clear',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'queued while clearing' }],
      },
    })
    const afterDelayedExec = await harness.callApi({ action: 'list' })
    assert.equal(afterDelayedExec.json.totalStored, 0)
    assert.deepEqual(afterDelayedExec.json.prompts, [])

    // Meanwhile, a brand-new message arriving AFTER clear completed MUST record normally.
    harness.emitSessionEvent(session, {
      type: 'agent/inbox/spliced',
      time: 6000,
      data: {
        inserted: [{ id: 'msg-after-clear', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'brand new after clear' }] }],
      },
    })
    const afterNew = await harness.callApi({ action: 'list' })
    assert.equal(afterNew.json.totalStored, 1)
    assert.deepEqual(afterNew.json.prompts, ['brand new after clear'])
  } finally {
    try { sleeper.kill() } catch {}
    await harness.dispose()
  }
})

test('Built dist/client.js handles SecurityError on window.localStorage getter gracefully during clear, save, and record', async () => {
  const bundleSource = await readFile(resolve(rootDir, 'dist', 'client.js'), 'utf8')
  let stateSlotIndex = 0
  const states = []
  let refSlotIndex = 0
  const refs = []
  const ranEffects = new Map()
  let effectIndex = 0
  const pendingEffects = []

  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: Symbol('Fragment'),
    useState(init) {
      const i = stateSlotIndex++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [states[i], (val) => { states[i] = typeof val === 'function' ? val(states[i]) : val }]
    },
    useRef(init) {
      const i = refSlotIndex++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useCallback: fn => fn,
    useEffect(fn, deps) {
      const i = effectIndex++
      const prev = ranEffects.get(i)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))
      if (changed) pendingEffects.push({ i, fn, deps })
    },
    useLayoutEffect(fn, deps) {
      return fakeReact.useEffect(fn, deps)
    },
  }

  function findNode(tree, predicate) {
    if (!tree) return null
    if (Array.isArray(tree)) {
      for (const item of tree) {
        const hit = findNode(item, predicate)
        if (hit) return hit
      }
      return null
    }
    if (typeof tree !== 'object') return null
    if (predicate(tree)) return tree
    for (const child of (tree.children || [])) {
      const hit = findNode(child, predicate)
      if (hit) return hit
    }
    return null
  }

  let loadedModule = null
  const windowObj = {
    location: { href: 'http://127.0.0.1:3080/' },
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: {
      load(mod) {
        loadedModule = mod
      },
    },
  }
  // Simulate strict browser privacy mode where reading `window.localStorage` itself throws SecurityError!
  Object.defineProperty(windowObj, 'localStorage', {
    configurable: true,
    get() {
      const err = new Error("Failed to read the 'localStorage' property from 'Window': Access is denied.")
      err.name = 'SecurityError'
      throw err
    },
  })

  let hostConfig = { scope: 'global', maxEntries: 100 }
  let hostTotalStored = 5
  const sandbox = {
    window: windowObj,
    document: {
      baseURI: 'http://127.0.0.1:3080/',
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' }),
      addEventListener() {},
      removeEventListener() {},
      visibilityState: 'visible',
    },
    fetch: async (_url, init) => {
      const req = JSON.parse(init.body)
      if (req.action === 'getConfig') {
        return { ok: true, async json() { return { ok: true, config: { ...hostConfig }, totalStored: hostTotalStored, editable: true } } }
      }
      if (req.action === 'setConfig') {
        hostConfig = { ...hostConfig, ...req.patch }
        return { ok: true, async json() { return { ok: true, config: { ...hostConfig }, totalStored: hostTotalStored } } }
      }
      if (req.action === 'clear') {
        hostTotalStored = 0
        return { ok: true, async json() { return { ok: true, cleared: 5, totalStored: 0 } } }
      }
      return { ok: true, async json() { return { ok: true } } }
    },
    // BroadcastChannel unavailable so broadcast() MUST exercise the localStorage fallback path too!
    BroadcastChannel: undefined,
    AbortController,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    performance: { now: () => Date.now() },
  }

  vm.runInNewContext(bundleSource, sandbox)
  assert.ok(loadedModule && typeof loadedModule.factory === 'function')

  const plugin = loadedModule.factory(() => fakeReact)
  const slots = new Map()
  const disposers = []
  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    locale: { register: () => () => {} },
    slots: {
      inject(_name, fn) { fn() },
      register(meta, Component) {
        slots.set(meta.name, Component)
        return () => {}
      },
    },
  })
  const registeredConfigPage = slots.get('plugins.bundle.config')
  assert.equal(typeof registeredConfigPage, 'function')

  const stableT = key => key
  const render = () => {
    stateSlotIndex = 0
    refSlotIndex = 0
    effectIndex = 0
    pendingEffects.length = 0
    const tree = registeredConfigPage({ t: stableT })
    for (const eff of pendingEffects) {
      const prev = ranEffects.get(eff.i)
      if (prev?.cleanup) prev.cleanup()
      const cleanup = eff.fn()
      ranEffects.set(eff.i, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
    }
    return tree
  }

  render()
  await new Promise(r => setTimeout(r, 20))
  let tree = render()

  // 1) Click Clear -> Confirm Clear: must report success, NOT error!
  const clearBtn = findNode(tree, n => n.type === 'button' && n.children?.includes('config.clear'))
  assert.ok(clearBtn)
  clearBtn.props.onClick()
  tree = render()
  const confirmBtn = findNode(tree, n => n.type === 'button' && n.children?.includes('config.clear.confirm'))
  assert.ok(confirmBtn)
  await confirmBtn.props.onClick()
  tree = render()
  const clearSuccess = findNode(tree, n => n.props?.['data-tone'] === 'success' && n.children?.includes('config.clear.done'))
  const clearError = findNode(tree, n => n.props?.['data-tone'] === 'error')
  assert.ok(clearSuccess, 'clear must report success even when window.localStorage getter throws SecurityError')
  assert.equal(clearError, null)

  // 2) Edit maxEntries and Save with BroadcastChannel undefined + localStorage throwing: must report saved!
  const maxInput = findNode(tree, n => n.type === 'input' && n.props?.type === 'number')
  assert.ok(maxInput)
  maxInput.props.onChange({ target: { value: '50' } })
  tree = render()
  await tree.props.onSubmit({ preventDefault() {} })
  tree = render()
  const saveSuccess = findNode(tree, n => n.props?.['data-tone'] === 'success' && n.children?.includes('config.saved'))
  assert.ok(saveSuccess, 'save must report success even when BroadcastChannel is absent and localStorage throws SecurityError')

  for (const e of ranEffects.values()) if (e.cleanup) e.cleanup()
  for (const d of disposers) d()
})

test('Built dist/client.js captures fast synchronous slash commands submitted via Enter, Ctrl+Enter, and Meta+Enter (and ignores non-submit Enter combos)', async () => {
  const bundleSource = await readFile(resolve(rootDir, 'dist', 'client.js'), 'utf8')
  const cardListeners = new Map()
  const recordedPayloads = []

  const editorEl = {
    isContentEditable: true,
    firstElementChild: null,
    lastElementChild: null,
    children: [],
    childNodes: [],
    getAttribute: () => null,
    hasAttribute: () => false,
    contains: () => true,
    focus() {},
  }
  const cardEl = {
    querySelector: sel => (sel === '[data-composer-input]' ? editorEl : null),
    addEventListener: (ev, fn) => cardListeners.set(ev, fn),
    removeEventListener: (ev) => cardListeners.delete(ev),
  }

  let stateIdx = 0
  const states = []
  let refIdx = 0
  const refs = []
  const ranEffects = new Map()
  let effectIdx = 0
  const pendingEffects = []
  const reactMock = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: Symbol('Fragment'),
    useState(init) {
      const i = stateIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v }]
    },
    useRef(init) {
      const i = refIdx++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useCallback: fn => fn,
    useEffect(fn, deps) {
      const i = effectIdx++
      const prev = ranEffects.get(i)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))
      if (changed) pendingEffects.push({ i, fn, deps })
    },
    useLayoutEffect(fn, deps) {
      return reactMock.useEffect(fn, deps)
    },
  }

  let loadedModule = null
  const sandbox = {
    window: {
      location: { href: 'http://127.0.0.1:3080/' },
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => null,
      __ModuleLoader__: {
        load(mod) {
          loadedModule = mod
        },
      },
    },
    document: {
      baseURI: 'http://127.0.0.1:3080/',
      activeElement: editorEl,
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' }),
      addEventListener() {},
      removeEventListener() {},
      visibilityState: 'visible',
    },
    Element: class {},
    HTMLButtonElement: class {},
    fetch: async (_url, init) => {
      const req = JSON.parse(init.body)
      if (req.action === 'list') {
        return { ok: true, async json() { return { ok: true, prompts: [], total: 0, totalStored: recordedPayloads.length, config: { scope: 'global', maxEntries: 100 } } } }
      }
      if (req.action === 'record') {
        recordedPayloads.push(req.prompt)
        return { ok: true, async json() { return { ok: true, recorded: true, totalStored: recordedPayloads.length } } }
      }
      return { ok: true, async json() { return { ok: true } } }
    },
    BroadcastChannel: undefined,
    AbortController,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    performance: { now: () => Date.now() },
  }

  vm.runInNewContext(bundleSource, sandbox)
  assert.ok(loadedModule && typeof loadedModule.factory === 'function')
  const plugin = loadedModule.factory(() => reactMock)
  const slots = new Map()
  const disposers = []
  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    locale: { register: () => () => {} },
    slots: {
      inject(_name, fn) { fn() },
      register(meta, Component) {
        slots.set(meta.name, Component)
        return () => {}
      },
    },
  })
  const overlayComp = slots.get('conversation.input.overlay')
  assert.equal(typeof overlayComp, 'function')

  let currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [], queue: [] }
  const render = () => {
    stateIdx = 0
    refIdx = 0
    effectIdx = 0
    pendingEffects.length = 0
    const el = overlayComp({
      sessionId: 's-fast-cmd',
      useInput: () => currentInput,
      inputActions: { setDraft(v) { currentInput = { ...currentInput, draft: v } } },
      useSessions: sel => sel({ byId: { 's-fast-cmd': { cwd: '/repo', origin: 'user' } } }),
      useProjection: () => '/repo',
    })
    if (el?.props?.ref && !el.props.ref.current) {
      el.props.ref.current = { closest: sel => (sel === '[data-composer-card]' ? cardEl : null) }
    }
    for (const eff of pendingEffects) {
      const prev = ranEffects.get(eff.i)
      if (prev?.cleanup) prev.cleanup()
      const cleanup = eff.fn()
      ranEffects.set(eff.i, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
    }
  }

  // Mount and bind anchorRef
  render()
  render()
  await new Promise(r => setTimeout(r, 20))
  const keydown = cardListeners.get('keydown')
  assert.equal(typeof keydown, 'function')

  // Helper simulating React batching a synchronous slash command directly:
  // plain(cmd) -> keydown(Enter combo) -> plain('') with no intermediate submitting render.
  const runFastSlashCommand = async (cmd, keyEvent) => {
    currentInput = { phase: 'plain', draft: cmd, claim: null, occurrences: [], attachmentIds: [], queue: [] }
    render()
    keydown({
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 13,
      defaultPrevented: true,
      getModifierState: () => false,
      ...keyEvent,
    })
    currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [], queue: [] }
    render()
    await new Promise(r => setTimeout(r, 15))
  }

  // 1) Plain Enter -> MUST record
  await runFastSlashCommand('/cmd-plain', {})
  // 2) Ctrl+Enter -> MUST record
  await runFastSlashCommand('/cmd-ctrl', { ctrlKey: true })
  // 3) Meta+Enter -> MUST record
  await runFastSlashCommand('/cmd-meta', { metaKey: true })

  // 4) Non-submit Enter combos (matching DSH keymap.ts) -> MUST NOT record
  await runFastSlashCommand('/ignored-shift', { shiftKey: true })
  await runFastSlashCommand('/ignored-alt', { altKey: true })
  await runFastSlashCommand('/ignored-ctrl-meta', { ctrlKey: true, metaKey: true })
  await runFastSlashCommand('/ignored-altgraph', { getModifierState: mod => mod === 'AltGraph' })
  await runFastSlashCommand('/ignored-repeat', { repeat: true })

  assert.deepEqual(recordedPayloads, ['/cmd-plain', '/cmd-ctrl', '/cmd-meta'])

  for (const e of ranEffects.values()) if (e.cleanup) e.cleanup()
  for (const d of disposers) d()
})

test('client cachedPrompts bounds scope caches with LRU eviction and skips caching empty lists', async () => {
  const clientCode = await readFile(
    new URL('../dist/client.js', import.meta.url),
    'utf8',
  )

  let loadedModule = null
  const cardListeners = new Map()
  let pauseFetch = false
  /** @type {Array<() => void>} */
  const pausedResolvers = []

  const editorEl = {
    isContentEditable: true,
    children: [],
    contains: () => true,
    getAttribute: () => null,
    hasAttribute: () => false,
    focus() {},
    getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20, width: 100 }),
    getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 100 }],
    firstElementChild: null,
    lastElementChild: null,
    childNodes: [],
  }
  const cardEl = {
    addEventListener(type, fn) { cardListeners.set(type, fn) },
    removeEventListener(type) { cardListeners.delete(type) },
    querySelector(sel) {
      if (sel === '[data-composer-input]') return editorEl
      return null
    },
  }

  const sandbox = {
    URL,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    performance: { now: () => Date.now() },
    Element: class {},
    HTMLButtonElement: class {},
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    NodeFilter: { SHOW_TEXT: 4 },
    fetch: async (_url, opts) => {
      const body = JSON.parse(opts.body)
      if (pauseFetch) {
        await new Promise((resolve) => {
          pausedResolvers.push(resolve)
        })
      }
      const sid = body.sessionId || ''
      const prompts = sid.startsWith('empty-') ? [] : [`prompt-${sid}`]
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            prompts,
            config: { scope: 'session', maxEntries: 100 },
            totalStored: 33,
          }
        },
      }
    },
    window: {
      location: { href: 'http://127.0.0.1:3080/' },
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => ({
        rangeCount: 1,
        isCollapsed: true,
        getRangeAt: () => ({
          startContainer: editorEl,
          startOffset: 0,
          getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 0 }],
        }),
        removeAllRanges() {},
        addRange() {},
      }),
      __ModuleLoader__: { load(mod) { loadedModule = mod } },
    },
    document: {
      baseURI: 'http://127.0.0.1:3080/',
      activeElement: editorEl,
      visibilityState: 'visible',
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ textContent: '', remove() {} }),
      createTreeWalker: () => ({ nextNode: () => null }),
      createRange: () => ({ setStart() {}, setEnd() {}, collapse() {}, getClientRects: () => [] }),
      addEventListener() {},
      removeEventListener() {},
    },
  }
  vm.runInNewContext(clientCode, sandbox)

  const refs = []
  const ranEffects = new Map()
  const pendingEffects = []
  let refIdx = 0
  let effectIdx = 0
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef(init) {
      const i = refIdx++
      if (refs.length <= i) refs.push({ current: init })
      return refs[i]
    },
    useCallback: fn => fn,
    useEffect(fn, deps) {
      const i = effectIdx++
      const prev = ranEffects.get(i)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))
      if (changed) pendingEffects.push({ i, fn, deps })
    },
  }
  fakeReact.useLayoutEffect = fakeReact.useEffect

  const plugin = loadedModule.factory(() => fakeReact)
  const slots = new Map()
  const disposers = []
  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    locale: { register: () => () => {} },
    slots: {
      inject(_name, fn) { fn() },
      register(meta, Component) {
        slots.set(meta.name, Component)
        return () => {}
      },
    },
  })
  const overlayComp = slots.get('conversation.input.overlay')
  assert.equal(typeof overlayComp, 'function')

  let currentSessionId = 's-0'
  let currentDraft = ''
  const render = () => {
    refIdx = 0
    effectIdx = 0
    pendingEffects.length = 0
    const el = overlayComp({
      sessionId: currentSessionId,
      useInput: () => ({ phase: 'plain', draft: currentDraft, claim: null, occurrences: [], attachmentIds: [], queue: [] }),
      inputActions: { setDraft(v) { currentDraft = v } },
      useSessions: sel => sel({ byId: { [currentSessionId]: { cwd: '/repo', origin: 'user' } } }),
      useProjection: () => '/repo',
    })
    if (el?.props?.ref && !el.props.ref.current) {
      el.props.ref.current = { closest: sel => (sel === '[data-composer-card]' ? cardEl : null) }
    }
    for (const eff of pendingEffects) {
      const prev = ranEffects.get(eff.i)
      if (prev?.cleanup) prev.cleanup()
      const cleanup = eff.fn()
      ranEffects.set(eff.i, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
    }
  }

  const switchTo = async (sid) => {
    currentSessionId = sid
    currentDraft = ''
    render()
    await new Promise(r => setTimeout(r, 5))
  }

  // Mount and populate 32 distinct non-empty sessions (s-0 .. s-31)
  render()
  for (let i = 0; i < 32; i += 1) {
    await switchTo(`s-${i}`)
  }

  // Touch s-0 so it becomes most-recently-used and s-1 becomes least-recently-used.
  await switchTo('s-0')

  // Visit a 33rd non-empty session (s-32): must evict s-1, keeping s-0 and s-2..s-32.
  await switchTo('s-32')

  // Visit 20 empty sessions: empty results must NOT evict any populated scope cache.
  for (let i = 0; i < 20; i += 1) {
    await switchTo(`empty-${i}`)
  }

  // Pause network fetches so ArrowUp tests purely hot-cache hits vs evicted misses.
  pauseFetch = true
  const pressArrowUp = () => {
    const keydown = cardListeners.get('keydown')
    assert.equal(typeof keydown, 'function')
    let prevented = false
    keydown({
      key: 'ArrowUp',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
      keyCode: 38,
      defaultPrevented: false,
      preventDefault() { prevented = true },
    })
    return prevented
  }

  // s-0 was promoted via LRU hit and must still be warm in cache.
  currentSessionId = 's-0'
  currentDraft = ''
  render()
  pressArrowUp()
  assert.equal(currentDraft, 'prompt-s-0')

  // s-2 was never evicted by the 20 empty sessions and must still be warm.
  currentSessionId = 's-2'
  currentDraft = ''
  render()
  pressArrowUp()
  assert.equal(currentDraft, 'prompt-s-2')

  // s-1 was the least-recently-used key when s-32 was inserted, so it must be evicted.
  currentSessionId = 's-1'
  currentDraft = ''
  render()
  pressArrowUp()
  assert.equal(currentDraft, '')

  for (const resolve of pausedResolvers) resolve()
  for (const e of ranEffects.values()) if (e.cleanup) e.cleanup()
  for (const d of disposers) d()
})

test('Built dist/client.js clears untouched recalled prompt on scope switch and workspace cwd change while keeping edited drafts', async () => {
  const clientCode = await readFile(join(rootDir, 'dist', 'client.js'), 'utf8')
  let loadedModule = null
  const cardListeners = new Map()
  const channels = new Set()

  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      channels.add(this)
    }
    postMessage(data) {
      for (const peer of channels) {
        if (peer !== this && peer.name === this.name && typeof peer.onmessage === 'function') {
          peer.onmessage({ data })
        }
      }
    }
    close() {
      channels.delete(this)
    }
  }

  let currentDraft = ''
  let currentCwd = '/repo-a'
  let serverScope = 'global'
  const editorEl = {
    isContentEditable: true,
    children: [],
    childNodes: [],
    lastElementChild: null,
    firstElementChild: null,
    getAttribute: () => null,
    hasAttribute: () => false,
    focus() {},
    getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20, width: 100 }),
    getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 100 }],
    contains: node => node === editorEl,
  }
  const cardEl = {
    addEventListener(type, fn) { cardListeners.set(type, fn) },
    removeEventListener(type) { cardListeners.delete(type) },
    querySelector(sel) {
      if (sel === '[data-composer-input]') return editorEl
      return null
    },
  }

  const sandbox = {
    URL,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    BroadcastChannel: FakeBroadcastChannel,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    performance: { now: () => Date.now() },
    Element: class {},
    HTMLButtonElement: class {},
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    NodeFilter: { SHOW_TEXT: 4 },
    fetch: async (_url, opts) => {
      const body = JSON.parse(opts.body)
      const prompts = serverScope === 'global'
        ? ['global-secret']
        : (body.cwd === '/repo-a' ? ['repo-a-prompt'] : ['repo-b-prompt'])
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            prompts,
            cwd: body.cwd || currentCwd,
            config: { scope: serverScope, maxEntries: 100 },
            totalStored: 3,
            clearEpoch: 0,
          }
        },
      }
    },
    window: {
      location: { href: 'http://127.0.0.1:3080/' },
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => ({
        rangeCount: 1,
        isCollapsed: true,
        getRangeAt: () => ({
          startContainer: editorEl,
          startOffset: 0,
          getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 0 }],
        }),
        removeAllRanges() {},
        addRange() {},
      }),
      __ModuleLoader__: { load(mod) { loadedModule = mod } },
    },
    document: {
      baseURI: 'http://127.0.0.1:3080/',
      activeElement: editorEl,
      visibilityState: 'visible',
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ textContent: '', remove() {} }),
      createTreeWalker: () => ({ nextNode: () => null }),
      createRange: () => ({ setStart() {}, setEnd() {}, collapse() {}, getClientRects: () => [] }),
      addEventListener() {},
      removeEventListener() {},
    },
  }
  vm.runInNewContext(clientCode, sandbox)

  const refs = []
  const callbacks = []
  const ranEffects = new Map()
  const pendingEffects = []
  let refIdx = 0
  let cbIdx = 0
  let effectIdx = 0
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef(init) {
      const i = refIdx++
      if (refs.length <= i) refs.push({ current: init })
      return refs[i]
    },
    useCallback(fn, deps) {
      const i = cbIdx++
      const prev = callbacks[i]
      const changed = !prev || !deps || !prev.deps
        || deps.length !== prev.deps.length
        || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))
      if (changed) callbacks[i] = { fn, deps }
      return callbacks[i].fn
    },
    useEffect(fn, deps) {
      const i = effectIdx++
      const prev = ranEffects.get(i)
      const changed = !prev || !deps || !prev.deps
        || deps.length !== prev.deps.length
        || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))
      if (changed) pendingEffects.push({ i, fn, deps })
    },
    useLayoutEffect(fn, deps) {
      fakeReact.useEffect(fn, deps)
    },
  }

  const slotComponents = new Map()
  const disposers = []
  const mod = loadedModule.factory(() => fakeReact)
  mod.apply({
    slots: {
      inject(_name, fn) { fn() },
      register(meta, Component) {
        slotComponents.set(meta.name, Component)
        return () => {}
      },
    },
    locale: { register: () => () => {} },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
  })

  const Controller = slotComponents.get('conversation.input.overlay')
  const render = () => {
    refIdx = 0
    cbIdx = 0
    effectIdx = 0
    pendingEffects.length = 0
    const vnode = Controller({
      sessionId: 'sess-1',
      useInput: sel => sel({
        phase: 'plain',
        draft: currentDraft,
        claim: null,
        attachmentIds: [],
        occurrences: [],
        queue: [],
      }),
      inputActions: {
        setDraft(next) { currentDraft = next },
      },
      useSession: sel => sel({ subagent: null, pendingSubmissions: [], running: false }),
      useSessions: sel => sel({ byId: { 'sess-1': { cwd: currentCwd, updatedAt: 1000 } } }),
      useProjection: key => (key === 'workingDirectory' ? currentCwd : undefined),
    })
    if (vnode?.props?.ref) {
      vnode.props.ref.current = { closest: sel => (sel === '[data-composer-card]' ? cardEl : null) }
    }
    for (const eff of pendingEffects.splice(0)) {
      const prev = ranEffects.get(eff.i)
      if (prev?.cleanup) prev.cleanup()
      const cleanup = eff.fn()
      ranEffects.set(eff.i, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
    }
  }

  const pressArrowUp = () => {
    const keydown = cardListeners.get('keydown')
    keydown({
      key: 'ArrowUp',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
      keyCode: 38,
      defaultPrevented: false,
      preventDefault() {},
    })
  }

  // 1) Initial load in global scope -> ArrowUp recalls 'global-secret' (untouched).
  render()
  await new Promise(r => setTimeout(r, 15))
  pressArrowUp()
  assert.equal(currentDraft, 'global-secret')
  render()
  assert.equal(currentDraft, 'global-secret')

  // 2) Switch scope to 'workspace' via cross-tab config broadcast -> untouched 'global-secret' MUST clear!
  serverScope = 'workspace'
  const channelName = Array.from(channels)[0].name
  const deploymentScope = channelName.slice(channelName.indexOf(':') + 1)
  const peer = new FakeBroadcastChannel(channelName)
  peer.postMessage({
    type: 'config',
    config: { scope: 'workspace', maxEntries: 100 },
    totalStored: 3,
    clearEpoch: 0,
    deploymentScope,
    tabId: 'other-tab',
    ts: Date.now(),
  })
  assert.equal(currentDraft, '')
  render()
  await new Promise(r => setTimeout(r, 15))

  // 3) Recall 'repo-a-prompt' in workspace scope, then change session cwd -> untouched recall MUST clear!
  pressArrowUp()
  assert.equal(currentDraft, 'repo-a-prompt')
  render()
  assert.equal(currentDraft, 'repo-a-prompt')
  currentCwd = '/repo-b'
  render()
  assert.equal(currentDraft, '')
  render()
  await new Promise(r => setTimeout(r, 15))

  // 4) Recall 'repo-b-prompt', manually edit it, then switch scope -> edited draft MUST survive!
  pressArrowUp()
  assert.equal(currentDraft, 'repo-b-prompt')
  render()
  assert.equal(currentDraft, 'repo-b-prompt')
  currentDraft = 'repo-b-prompt edited by user'
  render()
  serverScope = 'session'
  peer.postMessage({
    type: 'config',
    config: { scope: 'session', maxEntries: 100 },
    totalStored: 3,
    clearEpoch: 0,
    deploymentScope,
    tabId: 'other-tab',
    ts: Date.now(),
  })
  assert.equal(currentDraft, 'repo-b-prompt edited by user')

  peer.close()
  for (const e of ranEffects.values()) if (e.cleanup) e.cleanup()
  for (const d of disposers) d()
})

test('Built dist/client.js drops late cross-tab recorded/stats broadcasts sent before clear while accepting post-clear broadcasts', async () => {
  const clientCode = await readFile(join(rootDir, 'dist', 'client.js'), 'utf8')
  const channels = new Set()

  class QueuedBroadcastChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      channels.add(this)
    }
    postMessage(data) {
      for (const peer of channels) {
        if (peer !== this && peer.name === this.name && typeof peer.onmessage === 'function') {
          peer.onmessage({ data })
        }
      }
    }
    close() {
      channels.delete(this)
    }
  }

  function mountTab(tabFetch) {
    let loadedModule = null
    const cardListeners = new Map()
    let currentDraft = ''
    const editorEl = {
      isContentEditable: true,
      children: [],
      childNodes: [],
      lastElementChild: null,
      firstElementChild: null,
      getAttribute: () => null,
      hasAttribute: () => false,
      focus() {},
      getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20, width: 100 }),
      getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 100 }],
      contains: node => node === editorEl,
    }
    const cardEl = {
      addEventListener(type, fn) { cardListeners.set(type, fn) },
      removeEventListener(type) { cardListeners.delete(type) },
      querySelector(sel) {
        if (sel === '[data-composer-input]') return editorEl
        return null
      },
    }
    const sandbox = {
      URL,
      AbortController,
      Date,
      setTimeout,
      clearTimeout,
      BroadcastChannel: QueuedBroadcastChannel,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame() {},
      performance: { now: () => Date.now() },
      Element: class {},
      HTMLButtonElement: class {},
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
      NodeFilter: { SHOW_TEXT: 4 },
      fetch: tabFetch,
      window: {
        location: { href: 'http://127.0.0.1:3080/' },
        addEventListener() {},
        removeEventListener() {},
        getSelection: () => ({
          rangeCount: 1,
          isCollapsed: true,
          getRangeAt: () => ({
            startContainer: editorEl,
            startOffset: 0,
            getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 0 }],
          }),
          removeAllRanges() {},
          addRange() {},
        }),
        __ModuleLoader__: { load(mod) { loadedModule = mod } },
      },
      document: {
        baseURI: 'http://127.0.0.1:3080/',
        activeElement: editorEl,
        visibilityState: 'visible',
        head: { appendChild() {} },
        getElementById: () => null,
        createElement: () => ({ textContent: '', remove() {} }),
        createTreeWalker: () => ({ nextNode: () => null }),
        createRange: () => ({ setStart() {}, setEnd() {}, collapse() {}, getClientRects: () => [] }),
        addEventListener() {},
        removeEventListener() {},
      },
    }
    vm.runInNewContext(clientCode, sandbox)

    const refs = []
    const ranEffects = new Map()
    const pendingEffects = []
    let refIdx = 0
    let effectIdx = 0
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useRef(init) {
        const i = refIdx++
        if (refs.length <= i) refs.push({ current: init })
        return refs[i]
      },
      useCallback: fn => fn,
      useEffect(fn, deps) {
        const i = effectIdx++
        const prev = ranEffects.get(i)
        const changed = !prev || !deps || !prev.deps
          || deps.length !== prev.deps.length
          || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))
        if (changed) pendingEffects.push({ i, fn, deps })
      },
      useLayoutEffect(fn, deps) {
        fakeReact.useEffect(fn, deps)
      },
    }

    const slotComponents = new Map()
    const disposers = []
    const mod = loadedModule.factory(() => fakeReact)
    mod.apply({
      slots: {
        inject(_name, fn) { fn() },
        register(meta, Component) {
          slotComponents.set(meta.name, Component)
          return () => {}
        },
      },
      locale: { register: () => () => {} },
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    })

    const Controller = slotComponents.get('conversation.input.overlay')
    const render = () => {
      refIdx = 0
      effectIdx = 0
      pendingEffects.length = 0
      const vnode = Controller({
        sessionId: 'sess-tab',
        useInput: sel => sel({
          phase: 'plain',
          draft: currentDraft,
          claim: null,
          attachmentIds: [],
          occurrences: [],
          queue: [],
        }),
        inputActions: {
          setDraft(next) { currentDraft = next },
        },
        useSession: sel => sel({ subagent: null, pendingSubmissions: [], running: false }),
        useSessions: sel => sel({ byId: { 'sess-tab': { cwd: '/repo', updatedAt: 1000 } } }),
        useProjection: key => (key === 'workingDirectory' ? '/repo' : undefined),
      })
      if (vnode?.props?.ref) {
        vnode.props.ref.current = { closest: sel => (sel === '[data-composer-card]' ? cardEl : null) }
      }
      for (const eff of pendingEffects.splice(0)) {
        const prev = ranEffects.get(eff.i)
        if (prev?.cleanup) prev.cleanup()
        const cleanup = eff.fn()
        ranEffects.set(eff.i, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
      }
    }
    const pressArrowUp = () => {
      const keydown = cardListeners.get('keydown')
      keydown({
        key: 'ArrowUp',
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isComposing: false,
        keyCode: 38,
        defaultPrevented: false,
        preventDefault() {},
      })
    }
    return {
      render,
      pressArrowUp,
      getDraft: () => currentDraft,
      setDraft: v => { currentDraft = v },
      cleanup() {
        for (const e of ranEffects.values()) if (e.cleanup) e.cleanup()
        for (const d of disposers) d()
      },
    }
  }

  const tabB = mountTab(async () => ({
    ok: true,
    status: 200,
    async json() {
      return { ok: true, prompts: [], cwd: '/repo', config: { scope: 'global', maxEntries: 100 }, totalStored: 0, clearEpoch: 0 }
    },
  }))
  tabB.render()
  await new Promise(r => setTimeout(r, 15))

  const channelName = Array.from(channels)[0].name
  const deploymentScope = channelName.slice(channelName.indexOf(':') + 1)
  const peer = new QueuedBroadcastChannel(channelName)
  const beforeClearTs = Date.now()

  // Simulate: Clear commits (clearEpoch -> 1) FIRST on Tab B...
  peer.postMessage({
    type: 'cleared',
    clearEpoch: 1,
    clearedAt: beforeClearTs + 5,
    deploymentScope,
    tabId: 'tab-clearer',
    ts: beforeClearTs + 5,
  })

  // ...then a delayed `recorded` broadcast from BEFORE the clear (clearEpoch: 0) arrives!
  peer.postMessage({
    type: 'recorded',
    entry: { prompt: 'stale-before-clear', sessionId: 'sess-tab', cwd: '/repo' },
    totalStored: 1,
    clearEpoch: 0,
    deploymentScope,
    tabId: 'tab-sender',
    ts: beforeClearTs,
  })

  // Also test a legacy payload without clearEpoch whose timestamp precedes clearedAt.
  peer.postMessage({
    type: 'recorded',
    entry: { prompt: 'stale-legacy-ts', sessionId: 'sess-tab', cwd: '/repo' },
    deploymentScope,
    tabId: 'tab-legacy',
    ts: beforeClearTs,
  })

  tabB.pressArrowUp()
  assert.equal(tabB.getDraft(), '')

  // A genuinely POST-clear broadcast (clearEpoch: 1, ts >= clearedAt) MUST be accepted!
  peer.postMessage({
    type: 'recorded',
    entry: { prompt: 'fresh-after-clear', sessionId: 'sess-tab', cwd: '/repo' },
    totalStored: 1,
    clearEpoch: 1,
    deploymentScope,
    tabId: 'tab-sender',
    ts: beforeClearTs + 10,
  })

  tabB.pressArrowUp()
  assert.equal(tabB.getDraft(), 'fresh-after-clear')

  peer.close()
  tabB.cleanup()
})

test('Built dist/client.js ignores delayed cleared broadcast from an older clearEpoch while accepting newer clears', async () => {
  const clientCode = await readFile(join(rootDir, 'dist', 'client.js'), 'utf8')
  const channels = new Set()
  class SharedChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      channels.add(this)
    }
    postMessage(data) {
      for (const peer of channels) {
        if (peer !== this && peer.name === this.name && typeof peer.onmessage === 'function') {
          peer.onmessage({ data })
        }
      }
    }
    close() { channels.delete(this) }
  }

  let loadedModule = null
  const cardListeners = new Map()
  let currentDraft = ''
  const editorEl = {
    isContentEditable: true,
    children: [],
    childNodes: [],
    lastElementChild: null,
    firstElementChild: null,
    getAttribute: () => null,
    hasAttribute: () => false,
    focus() {},
    getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20, width: 100 }),
    getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 100 }],
    contains: node => node === editorEl,
  }
  const cardEl = {
    addEventListener(type, fn) { cardListeners.set(type, fn) },
    removeEventListener(type) { cardListeners.delete(type) },
    querySelector: sel => (sel === '[data-composer-input]' ? editorEl : null),
  }
  const sandbox = {
    URL, AbortController, Date, setTimeout, clearTimeout,
    BroadcastChannel: SharedChannel,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    performance: { now: () => Date.now() },
    Element: class {}, HTMLButtonElement: class {},
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 }, NodeFilter: { SHOW_TEXT: 4 },
    fetch: async () => ({
      ok: true,
      async json() {
        return { ok: true, prompts: [], cwd: '/repo', config: { scope: 'global', maxEntries: 100 }, totalStored: 0, clearEpoch: 0 }
      },
    }),
    window: {
      location: { href: 'http://127.0.0.1:3080/' },
      addEventListener() {}, removeEventListener() {},
      getSelection: () => ({
        rangeCount: 1, isCollapsed: true,
        getRangeAt: () => ({ startContainer: editorEl, startOffset: 0, getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 0 }] }),
        removeAllRanges() {}, addRange() {},
      }),
      __ModuleLoader__: { load(mod) { loadedModule = mod } },
    },
    document: {
      baseURI: 'http://127.0.0.1:3080/', activeElement: editorEl, visibilityState: 'visible',
      head: { appendChild() {} }, getElementById: () => null,
      createElement: () => ({ textContent: '', remove() {} }),
      createTreeWalker: () => ({ nextNode: () => null }),
      createRange: () => ({ setStart() {}, setEnd() {}, collapse() {}, getClientRects: () => [] }),
      addEventListener() {}, removeEventListener() {},
    },
  }
  vm.runInNewContext(clientCode, sandbox)

  const refs = []
  const ranEffects = new Map()
  const pendingEffects = []
  let refIdx = 0
  let effectIdx = 0
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef(init) { const i = refIdx++; if (refs.length <= i) refs.push({ current: init }); return refs[i] },
    useCallback: fn => fn,
    useEffect(fn, deps) {
      const i = effectIdx++
      const prev = ranEffects.get(i)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))
      if (changed) pendingEffects.push({ i, fn, deps })
    },
    useLayoutEffect(fn, deps) { fakeReact.useEffect(fn, deps) },
  }
  const slots = new Map()
  const disposers = []
  const mod = loadedModule.factory(() => fakeReact)
  mod.apply({
    slots: { inject(_n, fn) { fn() }, register(meta, Comp) { slots.set(meta.name, Comp); return () => {} } },
    locale: { register: () => () => {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  })
  const Controller = slots.get('conversation.input.overlay')
  const render = () => {
    refIdx = 0
    effectIdx = 0
    pendingEffects.length = 0
    const el = Controller({
      sessionId: 's1',
      useInput: sel => sel({ phase: 'plain', draft: currentDraft, claim: null, attachmentIds: [], occurrences: [], queue: [] }),
      useSession: sel => sel({ subagent: null, pendingSubmissions: [], running: false }),
      useProjection: key => (key === 'workingDirectory' ? '/repo' : null),
      useSessions: sel => sel({ byId: { s1: { cwd: '/repo', updatedAt: 1 } } }),
      inputActions: { setDraft(text) { currentDraft = text } },
    })
    if (el?.props?.ref) el.props.ref.current = { closest: s => (s === '[data-composer-card]' ? cardEl : null) }
    while (pendingEffects.length > 0) {
      const { i, fn, deps } = pendingEffects.shift()
      const prev = ranEffects.get(i)
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      const cleanup = fn()
      ranEffects.set(i, { deps, cleanup })
    }
  }
  const pressArrowUp = () => {
    render()
    cardListeners.get('keydown')?.({
      key: 'ArrowUp', target: editorEl, defaultPrevented: false, isComposing: false, keyCode: 38,
      altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() {},
    })
  }
  render()
  await new Promise(r => setTimeout(r, 15))

  const channelName = Array.from(channels)[0].name
  const deploymentScope = channelName.slice(channelName.indexOf(':') + 1)
  const peer = new SharedChannel(channelName)

  // Receive a newer epoch-2 prompt first.
  peer.postMessage({
    type: 'recorded',
    entry: { prompt: 'epoch-2-fresh', sessionId: 's1', cwd: '/repo' },
    totalStored: 1,
    clearEpoch: 2,
    deploymentScope,
    tabId: 'other-tab',
    ts: Date.now(),
  })

  // Now an older epoch-1 `cleared` broadcast arrives late -> MUST be ignored!
  peer.postMessage({
    type: 'cleared',
    clearEpoch: 1,
    clearedAt: Date.now() - 1000,
    deploymentScope,
    tabId: 'other-tab',
    ts: Date.now() - 1000,
  })
  // Even a delayed `cleared` for epoch 2 (already superseded by epoch-2 live write) MUST be ignored!
  peer.postMessage({
    type: 'cleared',
    clearEpoch: 2,
    clearedAt: Date.now() - 500,
    deploymentScope,
    tabId: 'other-tab',
    ts: Date.now() - 500,
  })

  pressArrowUp()
  assert.equal(currentDraft, 'epoch-2-fresh')
  render()

  // A genuinely newer epoch-3 clear MUST wipe it and clear untouched recall.
  peer.postMessage({
    type: 'cleared',
    clearEpoch: 3,
    clearedAt: Date.now() + 10,
    deploymentScope,
    tabId: 'other-tab',
    ts: Date.now() + 10,
  })
  assert.equal(currentDraft, '')
  pressArrowUp()
  assert.equal(currentDraft, '')

  peer.close()
  for (const d of disposers) d()
})

test('Built dist/client.js does not broadcast failed HTTP 500 records or stale pre-clear HTTP 200 record responses to sibling tabs', async () => {
  const clientCode = await readFile(join(rootDir, 'dist', 'client.js'), 'utf8')
  const channels = new Set()
  const observedBroadcasts = []
  class SharedChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      channels.add(this)
    }
    postMessage(data) {
      observedBroadcasts.push(data)
      for (const peer of channels) {
        if (peer !== this && peer.name === this.name && typeof peer.onmessage === 'function') {
          peer.onmessage({ data })
        }
      }
    }
    close() { channels.delete(this) }
  }

  function mountTab(tabFetch, initialCwd = '/raw-proj') {
    let loadedModule = null
    const cardListeners = new Map()
    let currentDraft = ''
    let currentPhase = 'plain'
    let currentClaim = null
    const editorEl = {
      isContentEditable: true,
      children: [], childNodes: [], lastElementChild: null, firstElementChild: null,
      getAttribute: () => null, hasAttribute: () => false, focus() {},
      getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20, width: 100 }),
      getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 100 }],
      contains: node => node === editorEl,
    }
    const cardEl = {
      addEventListener(type, fn) { cardListeners.set(type, fn) },
      removeEventListener(type) { cardListeners.delete(type) },
      querySelector: sel => (sel === '[data-composer-input]' ? editorEl : null),
    }
    const sandbox = {
      URL, AbortController, Date, setTimeout, clearTimeout,
      BroadcastChannel: SharedChannel,
      requestAnimationFrame: () => 0, cancelAnimationFrame() {},
      performance: { now: () => Date.now() },
      Element: class {}, HTMLButtonElement: class {},
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 }, NodeFilter: { SHOW_TEXT: 4 },
      fetch: tabFetch,
      window: {
        location: { href: 'http://127.0.0.1:3080/' },
        addEventListener() {}, removeEventListener() {},
        getSelection: () => ({
          rangeCount: 1, isCollapsed: true,
          getRangeAt: () => ({ startContainer: editorEl, startOffset: 0, getClientRects: () => [{ top: 0, bottom: 20, height: 20, width: 0 }] }),
          removeAllRanges() {}, addRange() {},
        }),
        __ModuleLoader__: { load(mod) { loadedModule = mod } },
      },
      document: {
        baseURI: 'http://127.0.0.1:3080/', activeElement: editorEl, visibilityState: 'visible',
        head: { appendChild() {} }, getElementById: () => null,
        createElement: () => ({ textContent: '', remove() {} }),
        createTreeWalker: () => ({ nextNode: () => null }),
        createRange: () => ({ setStart() {}, setEnd() {}, collapse() {}, getClientRects: () => [] }),
        addEventListener() {}, removeEventListener() {},
      },
    }
    vm.runInNewContext(clientCode, sandbox)

    const refs = []
    const ranEffects = new Map()
    const pendingEffects = []
    let refIdx = 0
    let effectIdx = 0
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useRef(init) { const i = refIdx++; if (refs.length <= i) refs.push({ current: init }); return refs[i] },
      useCallback: fn => fn,
      useEffect(fn, deps) {
        const i = effectIdx++
        const prev = ranEffects.get(i)
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))
        if (changed) pendingEffects.push({ i, fn, deps })
      },
      useLayoutEffect(fn, deps) { fakeReact.useEffect(fn, deps) },
    }
    const slots = new Map()
    const disposers = []
    const mod = loadedModule.factory(() => fakeReact)
    mod.apply({
      slots: { inject(_n, fn) { fn() }, register(meta, Comp) { slots.set(meta.name, Comp); return () => {} } },
      locale: { register: () => () => {} },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    })
    const Controller = slots.get('conversation.input.overlay')
    const render = () => {
      refIdx = 0
      effectIdx = 0
      pendingEffects.length = 0
      const el = Controller({
        sessionId: 's1',
        useInput: sel => sel({ phase: currentPhase, draft: currentDraft, claim: currentClaim, attachmentIds: [], occurrences: [], queue: [] }),
        useSession: sel => sel({ subagent: null, pendingSubmissions: [], running: false }),
        useProjection: key => (key === 'workingDirectory' ? initialCwd : null),
        useSessions: sel => sel({ byId: { s1: { cwd: initialCwd, updatedAt: 1 } } }),
        inputActions: { setDraft(text) { currentDraft = text } },
      })
      if (el?.props?.ref) el.props.ref.current = { closest: s => (s === '[data-composer-card]' ? cardEl : null) }
      while (pendingEffects.length > 0) {
        const { i, fn, deps } = pendingEffects.shift()
        const prev = ranEffects.get(i)
        if (prev && typeof prev.cleanup === 'function') prev.cleanup()
        const cleanup = fn()
        ranEffects.set(i, { deps, cleanup })
      }
    }
    return {
      render,
      submitSlashCommand(cmd) {
        currentPhase = 'claimed'
        currentClaim = { token: cmd }
        currentDraft = ''
        render()
        currentPhase = 'submitting'
        render()
        currentPhase = 'plain'
        currentClaim = null
        currentDraft = ''
        render()
      },
      pressArrowUp() {
        render()
        cardListeners.get('keydown')?.({
          key: 'ArrowUp', target: editorEl, defaultPrevented: false, isComposing: false, keyCode: 38,
          altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() {},
        })
      },
      getDraft: () => currentDraft,
      resetDraft() { currentDraft = ''; render() },
      cleanup() {
        for (const [, entry] of ranEffects) {
          if (typeof entry.cleanup === 'function') entry.cleanup()
        }
        for (const d of disposers) d()
      },
    }
  }

  let recordHandler = async () => ({ ok: false, status: 500, async json() { return { ok: false, error: 'disk down' } } })
  let hostPrompts = []
  let hostClearEpoch = 0

  const tabFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body)
    if (body.action === 'record') return recordHandler(body)
    return {
      ok: true,
      async json() {
        return {
          ok: true,
          prompts: [...hostPrompts],
          cwd: '/canonical-proj',
          config: { scope: 'global', maxEntries: 100 },
          totalStored: hostPrompts.length,
          clearEpoch: hostClearEpoch,
        }
      },
    }
  }

  const tabA = mountTab(tabFetch, '/raw-proj')
  const tabB = mountTab(tabFetch, '/raw-proj')
  tabA.render()
  tabB.render()
  await new Promise(r => setTimeout(r, 20))

  // Case 1: Host returns HTTP 500 on `record` -> sibling Tab B MUST NOT receive `/failed-cmd`!
  tabA.submitSlashCommand('/failed-cmd')
  await new Promise(r => setTimeout(r, 20))
  tabB.pressArrowUp()
  assert.equal(tabB.getDraft(), '', 'Sibling tab must not show prompt whose Host record returned HTTP 500')
  tabA.pressArrowUp()
  assert.equal(tabA.getDraft(), '', 'Origin tab must also roll back prompt whose Host record returned HTTP 500')
  assert.equal(
    observedBroadcasts.filter(m => m.type === 'recorded' && m.entry?.prompt === '/failed-cmd').length,
    0,
    'Failed record must never broadcast recorded to sibling tabs',
  )

  // Case 2: Pre-clear HTTP 200 response with different cwd resolves AFTER clear -> MUST NOT re-broadcast!
  let resolveDeferredRecord
  recordHandler = () => new Promise((resolve) => {
    resolveDeferredRecord = resolve
  })
  tabA.submitSlashCommand('/pre-clear-cmd')
  await new Promise(r => setTimeout(r, 10))

  // Clear happens (clearEpoch -> 1) while Tab A's record HTTP response is still in flight.
  hostPrompts = []
  hostClearEpoch = 1
  const channelName = Array.from(channels)[0].name
  const deploymentScope = channelName.slice(channelName.indexOf(':') + 1)
  const clearerPeer = new SharedChannel(channelName)
  clearerPeer.postMessage({
    type: 'cleared',
    clearEpoch: 1,
    clearedAt: Date.now(),
    deploymentScope,
    tabId: 'tab-clearer',
    ts: Date.now(),
  })

  // Now the delayed pre-clear HTTP 200 response arrives with a different canonical cwd and clearEpoch: 0.
  resolveDeferredRecord({
    ok: true,
    async json() {
      return {
        ok: true,
        recorded: true,
        cwd: '/canonical-proj',
        totalStored: 1,
        clearEpoch: 0,
      }
    },
  })
  await new Promise(r => setTimeout(r, 25))

  tabB.resetDraft()
  tabB.pressArrowUp()
  assert.equal(tabB.getDraft(), '', 'Delayed pre-clear HTTP 200 response must not re-broadcast old prompt into sibling tab')
  tabA.resetDraft()
  tabA.pressArrowUp()
  assert.equal(tabA.getDraft(), '', 'Delayed pre-clear HTTP 200 response must not repopulate origin tab after clear')

  // Case 3: Genuine post-clear HTTP 200 write DOES broadcast to sibling Tab B!
  hostPrompts = ['/post-clear-ok']
  recordHandler = async () => ({
    ok: true,
    async json() {
      return {
        ok: true,
        recorded: true,
        cwd: '/canonical-proj',
        totalStored: 1,
        clearEpoch: 1,
      }
    },
  })
  tabA.submitSlashCommand('/post-clear-ok')
  await new Promise(r => setTimeout(r, 25))
  tabB.resetDraft()
  tabB.pressArrowUp()
  assert.equal(tabB.getDraft(), '/post-clear-ok')

  clearerPeer.close()
  tabA.cleanup()
  tabB.cleanup()
})

test('Built dist/client.js ignores out-of-order older config broadcasts and Host returns monotonic configVersion', async () => {
  // Part 1: Verify Host API returns strictly monotonic configVersion on setConfig.
  const harness = await createMockHostContext()
  apply(harness.ctx, harness.configObj)
  try {
    const cfg0 = await harness.callApi({ action: 'getConfig' })
    assert.equal(typeof cfg0.json.configVersion, 'number')
    const set1 = await harness.callApi({ action: 'setConfig', patch: { scope: 'session' } })
    const set2 = await harness.callApi({ action: 'setConfig', patch: { maxEntries: 50 } })
    assert.ok(set1.json.configVersion > cfg0.json.configVersion)
    assert.ok(set2.json.configVersion > set1.json.configVersion)
  } finally {
    await harness.dispose()
  }

  // Part 2: Verify open ConfigPage rejects out-of-order older config broadcasts (both by configVersion and by ts).
  const clientCode = await readFile(join(rootDir, 'dist', 'client.js'), 'utf8')
  const channels = new Set()
  class SharedChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      channels.add(this)
    }
    postMessage(data) {
      for (const peer of channels) {
        if (peer !== this && peer.name === this.name && typeof peer.onmessage === 'function') {
          peer.onmessage({ data })
        }
      }
    }
    close() { channels.delete(this) }
  }

  let loadedModule = null
  const sandbox = {
    URL, AbortController, Date, setTimeout, clearTimeout,
    BroadcastChannel: SharedChannel,
    fetch: async () => ({
      ok: true,
      async json() {
        return {
          ok: true,
          config: { scope: 'global', maxEntries: 100 },
          configVersion: 1000,
          totalStored: 5,
          editable: true,
          clearEpoch: 0,
        }
      },
    }),
    window: {
      location: { href: 'http://127.0.0.1:3080/' },
      addEventListener() {}, removeEventListener() {},
      __ModuleLoader__: { load(mod) { loadedModule = mod } },
    },
    document: {
      baseURI: 'http://127.0.0.1:3080/', visibilityState: 'visible',
      head: { appendChild() {} }, getElementById: () => null,
      createElement: () => ({ textContent: '', remove() {} }),
      addEventListener() {}, removeEventListener() {},
    },
  }
  vm.runInNewContext(clientCode, sandbox)

  const states = []
  const refs = []
  const ranEffects = new Map()
  const pendingEffects = []
  let stateIdx = 0
  let refIdx = 0
  let effectIdx = 0
  let latestTree = null
  let ConfigPage = null
  const render = () => {
    stateIdx = 0
    refIdx = 0
    effectIdx = 0
    pendingEffects.length = 0
    latestTree = ConfigPage({ t: k => k })
    while (pendingEffects.length > 0) {
      const { i, fn, deps } = pendingEffects.shift()
      const prev = ranEffects.get(i)
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      const cleanup = fn()
      ranEffects.set(i, { deps, cleanup })
    }
  }
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(init) {
      const i = stateIdx++
      if (states.length <= i) states.push(typeof init === 'function' ? init() : init)
      const setter = (val) => {
        const next = typeof val === 'function' ? val(states[i]) : val
        if (!Object.is(next, states[i])) {
          states[i] = next
          render()
        }
      }
      return [states[i], setter]
    },
    useRef(init) { const i = refIdx++; if (refs.length <= i) refs.push({ current: init }); return refs[i] },
    useCallback: fn => fn,
    useEffect(fn, deps) {
      const i = effectIdx++
      const prev = ranEffects.get(i)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))
      if (changed) pendingEffects.push({ i, fn, deps })
    },
    useLayoutEffect(fn, deps) { fakeReact.useEffect(fn, deps) },
  }
  const slots = new Map()
  const disposers = []
  const mod = loadedModule.factory(() => fakeReact)
  mod.apply({
    slots: { inject(_n, fn) { fn() }, register(meta, Comp) { slots.set(meta.name, Comp); return () => {} } },
    locale: { register: () => () => {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  })
  ConfigPage = slots.get('plugins.bundle.config')
  render()
  await new Promise(r => setTimeout(r, 20))

  const findCheckedScope = (node) => {
    if (!node || typeof node !== 'object') return null
    if (node.type === 'input' && node.props?.type === 'radio' && node.props?.checked) {
      return node.props.value
    }
    for (const child of node.children || []) {
      const found = findCheckedScope(child)
      if (found) return found
    }
    return null
  }

  assert.equal(findCheckedScope(latestTree), 'global')

  const channelName = Array.from(channels)[0].name
  const deploymentScope = channelName.slice(channelName.indexOf(':') + 1)
  const peer = new SharedChannel(channelName)

  // Newer config broadcast arrives FIRST (configVersion 3000, ts 3000 -> scope: 'session').
  peer.postMessage({
    type: 'config',
    config: { scope: 'session', maxEntries: 50 },
    configVersion: 3000,
    totalStored: 5,
    clearEpoch: 0,
    deploymentScope,
    tabId: 'tab-new',
    ts: 3000,
  })
  assert.equal(findCheckedScope(latestTree), 'session')

  // Delayed older config broadcast (configVersion 2000, ts 2000 -> scope: 'global') arrives SECOND -> MUST be ignored!
  peer.postMessage({
    type: 'config',
    config: { scope: 'global', maxEntries: 100 },
    configVersion: 2000,
    totalStored: 5,
    clearEpoch: 0,
    deploymentScope,
    tabId: 'tab-old',
    ts: 2000,
  })
  assert.equal(findCheckedScope(latestTree), 'session', 'Older configVersion broadcast must not overwrite newer config')

  // Also test versionless legacy broadcast with older ts -> MUST be ignored too!
  peer.postMessage({
    type: 'config',
    config: { scope: 'workspace', maxEntries: 80 },
    totalStored: 5,
    clearEpoch: 0,
    deploymentScope,
    tabId: 'tab-legacy',
    ts: 2500,
  })
  assert.equal(findCheckedScope(latestTree), 'session', 'Older timestamp broadcast must not overwrite newer config')

  peer.close()
  for (const [, entry] of ranEffects) {
    if (typeof entry.cleanup === 'function') entry.cleanup()
  }
  for (const d of disposers) d()
})

test('Client rollback on failed write preserves previous local history even when follow-up refresh also fails', async () => {
  const clientCode = await readFile(join(rootDir, 'dist', 'client.js'), 'utf8')
  const slots = new Map()
  const states = []
  const refs = []
  const callbacks = []
  const ranEffects = new Map()
  const ranLayoutEffects = new Map()
  const pendingEffects = []
  const pendingLayout = []
  let stateIdx = 0
  let refIdx = 0
  let cbIdx = 0
  let effectIdx = 0
  let layoutIdx = 0
  let currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [], queue: [] }
  let Controller = null

  const cardListeners = new Map()
  const composerInputEl = {
    isContentEditable: true,
    children: [],
    childNodes: [],
    hasAttribute: () => false,
    getAttribute: () => null,
    contains: () => true,
    getBoundingClientRect: () => ({ top: 0, bottom: 20, left: 0, right: 200, height: 20, width: 200 }),
    getClientRects: () => [{ top: 0, bottom: 20, left: 0, right: 200, height: 20, width: 200 }],
  }
  const composerCardEl = {
    addEventListener(type, fn) { cardListeners.set(type, fn) },
    removeEventListener(type, fn) { if (cardListeners.get(type) === fn) cardListeners.delete(type) },
    querySelector(sel) { return sel === '[data-composer-input]' ? composerInputEl : null },
    contains: () => true,
  }
  const anchorEl = { closest: sel => (sel === '[data-composer-card]' ? composerCardEl : null) }

  let failRequests = false
  const render = () => {
    stateIdx = 0
    refIdx = 0
    cbIdx = 0
    effectIdx = 0
    layoutIdx = 0
    Controller({
      sessionId: 's-rollback',
      useInput: fn => fn(currentInput),
      useSessions: fn => fn({ byId: { 's-rollback': { cwd: '/repo', origin: 'user', updatedAt: 1 } } }),
      useProjection: () => null,
      useSession: fn => fn({ pendingSubmissions: [], running: false }),
      inputActions: {
        setDraft(next) {
          currentInput = { ...currentInput, draft: next }
        },
      },
    })
    while (pendingLayout.length > 0) {
      const { i, fn, deps } = pendingLayout.shift()
      const prev = ranLayoutEffects.get(i)
      if (prev?.cleanup) prev.cleanup()
      ranLayoutEffects.set(i, { deps, cleanup: fn() })
    }
    while (pendingEffects.length > 0) {
      const { i, fn, deps } = pendingEffects.shift()
      const prev = ranEffects.get(i)
      if (prev?.cleanup) prev.cleanup()
      ranEffects.set(i, { deps, cleanup: fn() })
    }
  }

  const fakeReact = {
    createElement(type, props) {
      if (props && typeof props.ref === 'object' && props.ref) props.ref.current = anchorEl
      return { type, props }
    },
    useState(init) {
      const i = stateIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; render() }]
    },
    useRef(init) {
      const i = refIdx++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useCallback(fn, deps) {
      const i = cbIdx++
      const prev = callbacks[i]
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        callbacks[i] = { fn, deps }
      }
      return callbacks[i].fn
    },
    useMemo: fn => fn(),
    useEffect(fn, deps) {
      const i = effectIdx++
      const prev = ranEffects.get(i)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))
      if (changed) pendingEffects.push({ i, fn, deps })
    },
    useLayoutEffect(fn, deps) {
      const i = layoutIdx++
      const prev = ranLayoutEffects.get(i)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))
      if (changed) pendingLayout.push({ i, fn, deps })
    },
  }

  let loadedModule = null
  const sandbox = {
    window: {
      __ModuleLoader__: { load(mod) { loadedModule = mod } },
      __DSH_TRANSPORT__: { streamBaseUrl: 'http://127.0.0.1:3080/api/' },
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => ({ rangeCount: 0, removeAllRanges() {}, addRange() {} }),
    },
    document: {
      baseURI: 'http://127.0.0.1:3080/',
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' }),
      createTreeWalker: () => ({ nextNode: () => null }),
      createRange: () => ({ selectNodeContents() {}, setStart() {}, collapse() {}, getClientRects: () => [] }),
      addEventListener() {},
      removeEventListener() {},
      activeElement: composerInputEl,
      visibilityState: 'visible',
    },
    location: { href: 'http://127.0.0.1:3080/' },
    AbortController,
    URL,
    performance,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    NodeFilter: { SHOW_TEXT: 4 },
    fetch: async (_url, opts) => {
      const body = JSON.parse(opts.body)
      if (failRequests) {
        return { ok: false, status: 500, json: async () => ({ error: 'boom' }) }
      }
      if (body.action === 'list') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            prompts: ['earlier-prompt-1', 'earlier-prompt-2'],
            config: { scope: 'global', maxEntries: 100 },
            configVersion: 10,
            totalStored: 2,
            clearEpoch: 0,
            cwd: '/repo',
          }),
        }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(clientCode, sandbox)

  const disposers = []
  const mod = loadedModule.factory(() => fakeReact)
  mod.apply({
    slots: { inject(_n, fn) { fn() }, register(meta, Comp) { slots.set(meta.name, Comp); return () => {} } },
    locale: { register: () => () => {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  })
  Controller = slots.get('conversation.input.overlay')
  render()
  await new Promise(r => setTimeout(r, 20))

  // Now Host fails BOTH record and follow-up list refresh (HTTP 500).
  failRequests = true
  currentInput = { phase: 'claimed', draft: '/plan fail-write', claim: { token: '/plan' }, occurrences: [], attachmentIds: [], queue: [] }
  render()
  currentInput = { ...currentInput, phase: 'submitting' }
  render()
  currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [], queue: [] }
  render()
  await new Promise(r => setTimeout(r, 30))

  // ArrowUp MUST still recall `earlier-prompt-1`, NOT an empty list!
  const keydown = cardListeners.get('keydown')
  keydown({ key: 'ArrowUp', target: composerInputEl, defaultPrevented: false, preventDefault() {} })
  render()
  assert.equal(currentInput.draft, 'earlier-prompt-1')

  for (const e of ranLayoutEffects.values()) if (e.cleanup) e.cleanup()
  for (const e of ranEffects.values()) if (e.cleanup) e.cleanup()
  for (const d of disposers) d()
})

test('Delayed older clear HTTP response does not push client epoch ahead of Host, and stale pre-clear setConfig does not revive totalStored', async () => {
  const clientCode = await readFile(join(rootDir, 'dist', 'client.js'), 'utf8')
  const slots = new Map()
  const channels = new Set()

  class SharedChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      channels.add(this)
    }
    postMessage(data) {
      for (const ch of channels) {
        if (ch !== this && ch.name === this.name && typeof ch.onmessage === 'function') {
          ch.onmessage({ data })
        }
      }
    }
    close() { channels.delete(this) }
  }

  // Mount BOTH ComposerController and ConfigPage on the same hub.
  const cfgStates = []
  const cfgRefs = []
  const cfgCbs = []
  const cfgEffects = new Map()
  const cfgPendingEffects = []
  let cfgS = 0; let cfgR = 0; let cfgC = 0; let cfgE = 0
  let ConfigPage = null
  let latestCfgTree = null

  const compStates = []
  const compRefs = []
  const compCbs = []
  const compEffects = new Map()
  const compLayout = new Map()
  const compPendingEffects = []
  const compPendingLayout = []
  let compS = 0; let compR = 0; let compC = 0; let compE = 0; let compL = 0
  let Controller = null
  let currentInput = { phase: 'plain', draft: '', claim: null, occurrences: [], attachmentIds: [], queue: [] }
  const cardListeners = new Map()
  const composerInputEl = {
    isContentEditable: true,
    children: [],
    childNodes: [],
    hasAttribute: () => false,
    getAttribute: () => null,
    contains: () => true,
    getBoundingClientRect: () => ({ top: 0, bottom: 20, left: 0, right: 200, height: 20, width: 200 }),
    getClientRects: () => [{ top: 0, bottom: 20, left: 0, right: 200, height: 20, width: 200 }],
  }
  const composerCardEl = {
    addEventListener(type, fn) { cardListeners.set(type, fn) },
    removeEventListener(type, fn) { if (cardListeners.get(type) === fn) cardListeners.delete(type) },
    querySelector(sel) { return sel === '[data-composer-input]' ? composerInputEl : null },
    contains: () => true,
  }
  const anchorEl = { closest: sel => (sel === '[data-composer-card]' ? composerCardEl : null) }

  let renderMode = 'cfg'
  const renderCfg = () => {
    renderMode = 'cfg'
    cfgS = 0; cfgR = 0; cfgC = 0; cfgE = 0
    latestCfgTree = ConfigPage({ t: k => k })
    while (cfgPendingEffects.length > 0) {
      const { i, fn, deps } = cfgPendingEffects.shift()
      const prev = cfgEffects.get(i)
      if (prev?.cleanup) prev.cleanup()
      cfgEffects.set(i, { deps, cleanup: fn() })
    }
  }
  const renderComp = () => {
    renderMode = 'comp'
    compS = 0; compR = 0; compC = 0; compE = 0; compL = 0
    Controller({
      sessionId: 's-epoch',
      useInput: fn => fn(currentInput),
      useSessions: fn => fn({ byId: { 's-epoch': { cwd: '/repo', origin: 'user', updatedAt: 1 } } }),
      useProjection: () => null,
      useSession: fn => fn({ pendingSubmissions: [], running: false }),
      inputActions: { setDraft(next) { currentInput = { ...currentInput, draft: next } } },
    })
    while (compPendingLayout.length > 0) {
      const { i, fn, deps } = compPendingLayout.shift()
      const prev = compLayout.get(i)
      if (prev?.cleanup) prev.cleanup()
      compLayout.set(i, { deps, cleanup: fn() })
    }
    while (compPendingEffects.length > 0) {
      const { i, fn, deps } = compPendingEffects.shift()
      const prev = compEffects.get(i)
      if (prev?.cleanup) prev.cleanup()
      compEffects.set(i, { deps, cleanup: fn() })
    }
  }

  const fakeReact = {
    createElement(type, props, ...children) {
      if (renderMode === 'comp' && props && typeof props.ref === 'object' && props.ref) {
        props.ref.current = anchorEl
      }
      return { type, props: props || {}, children: children.flat() }
    },
    useState(init) {
      if (renderMode === 'cfg') {
        const i = cfgS++
        if (!(i in cfgStates)) cfgStates[i] = typeof init === 'function' ? init() : init
        return [cfgStates[i], v => {
          const next = typeof v === 'function' ? v(cfgStates[i]) : v
          if (!Object.is(next, cfgStates[i])) {
            cfgStates[i] = next
            renderCfg()
          }
        }]
      }
      const i = compS++
      if (!(i in compStates)) compStates[i] = typeof init === 'function' ? init() : init
      return [compStates[i], v => {
        const next = typeof v === 'function' ? v(compStates[i]) : v
        if (!Object.is(next, compStates[i])) {
          compStates[i] = next
          renderComp()
        }
      }]
    },
    useRef(init) {
      if (renderMode === 'cfg') {
        const i = cfgR++
        if (!(i in cfgRefs)) cfgRefs[i] = { current: init }
        return cfgRefs[i]
      }
      const i = compR++
      if (!(i in compRefs)) compRefs[i] = { current: init }
      return compRefs[i]
    },
    useCallback(fn, deps) {
      const store = renderMode === 'cfg' ? cfgCbs : compCbs
      const i = renderMode === 'cfg' ? cfgC++ : compC++
      const prev = store[i]
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        store[i] = { fn, deps }
      }
      return store[i].fn
    },
    useMemo: fn => fn(),
    useEffect(fn, deps) {
      if (renderMode === 'cfg') {
        const i = cfgE++
        const prev = cfgEffects.get(i)
        if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
          cfgPendingEffects.push({ i, fn, deps })
        }
        return
      }
      const i = compE++
      const prev = compEffects.get(i)
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        compPendingEffects.push({ i, fn, deps })
      }
    },
    useLayoutEffect(fn, deps) {
      const i = compL++
      const prev = compLayout.get(i)
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        compPendingLayout.push({ i, fn, deps })
      }
    },
  }

  let resolveClearReq = null
  let resolveSaveReq = null
  let hostListResponse = {
    ok: true,
    prompts: ['epoch0-prompt'],
    config: { scope: 'global', maxEntries: 100 },
    configVersion: 10,
    totalStored: 1,
    clearEpoch: 0,
    cwd: '/repo',
  }

  let loadedModule = null
  const sandbox = {
    window: {
      __ModuleLoader__: { load(mod) { loadedModule = mod } },
      __DSH_TRANSPORT__: { streamBaseUrl: 'http://127.0.0.1:3080/api/' },
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => ({ rangeCount: 0, removeAllRanges() {}, addRange() {} }),
    },
    document: {
      baseURI: 'http://127.0.0.1:3080/',
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' }),
      createTreeWalker: () => ({ nextNode: () => null }),
      createRange: () => ({ selectNodeContents() {}, setStart() {}, collapse() {}, getClientRects: () => [] }),
      addEventListener() {},
      removeEventListener() {},
      activeElement: composerInputEl,
      visibilityState: 'visible',
    },
    location: { href: 'http://127.0.0.1:3080/' },
    BroadcastChannel: SharedChannel,
    AbortController,
    URL,
    performance,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    NodeFilter: { SHOW_TEXT: 4 },
    fetch: async (_url, opts) => {
      const body = JSON.parse(opts.body)
      if (body.action === 'getConfig') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            config: { scope: 'global', maxEntries: 100 },
            configVersion: 10,
            editable: true,
            totalStored: 5,
            clearEpoch: 0,
          }),
        }
      }
      if (body.action === 'list') {
        return { ok: true, json: async () => hostListResponse }
      }
      if (body.action === 'clear') {
        return new Promise(resolve => {
          resolveClearReq = (payload) => resolve({ ok: true, json: async () => payload })
        })
      }
      if (body.action === 'setConfig') {
        return new Promise(resolve => {
          resolveSaveReq = (payload) => resolve({ ok: true, json: async () => payload })
        })
      }
      return { ok: true, json: async () => ({ ok: true }) }
    },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(clientCode, sandbox)

  const disposers = []
  const mod = loadedModule.factory(() => fakeReact)
  mod.apply({
    slots: { inject(_n, fn) { fn() }, register(meta, Comp) { slots.set(meta.name, Comp); return () => {} } },
    locale: { register: () => () => {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  })
  ConfigPage = slots.get('plugins.bundle.config')
  Controller = slots.get('conversation.input.overlay')

  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    if (pred(node)) return node
    for (const child of node.children || []) {
      const found = findNode(child, pred)
      if (found) return found
    }
    return null
  }

  renderCfg()
  renderComp()
  await new Promise(r => setTimeout(r, 20))

  // Click Clear -> opens confirm -> click confirm Clear (in-flight clear HTTP request).
  const openClearBtn = findNode(latestCfgTree, n => n.type === 'button' && n.props?.className?.includes('danger') && !n.props?.disabled)
  openClearBtn.props.onClick()
  const confirmClearBtn = findNode(latestCfgTree, n => n.type === 'button' && n.props?.className?.includes('danger') && n.props?.onClick)
  const clearClickPromise = confirmClearBtn.props.onClick()
  await new Promise(r => setTimeout(r, 10))

  // While clear #1 is in flight, a peer tab broadcasts a NEWER clear at epoch 2!
  const channelName = Array.from(channels)[0].name
  const deploymentScope = channelName.slice(channelName.indexOf(':') + 1)
  const peer = new SharedChannel(channelName)
  peer.postMessage({
    type: 'cleared',
    clearEpoch: 2,
    clearedAt: Date.now() + 50,
    deploymentScope,
    tabId: 'tab-newer-clear',
  })

  // Now the delayed older clear HTTP response (clearEpoch: 1) arrives!
  resolveClearReq({ ok: true, cleared: true, totalStored: 0, clearEpoch: 1 })
  await clearClickPromise

  // Host subsequently records a prompt at epoch 2 and serves `list` at clearEpoch: 2.
  // If client wrongly bumped its epoch to 3, this epoch-2 list would be dropped!
  hostListResponse = {
    ok: true,
    prompts: ['post-epoch2-prompt'],
    config: { scope: 'global', maxEntries: 100 },
    configVersion: 10,
    totalStored: 1,
    clearEpoch: 2,
    cwd: '/repo',
  }
  peer.postMessage({
    type: 'sync-needed',
    clearEpoch: 2,
    deploymentScope,
    tabId: 'tab-sync',
  })
  await new Promise(r => setTimeout(r, 20))

  const keydown = cardListeners.get('keydown')
  keydown({ key: 'ArrowUp', target: composerInputEl, defaultPrevented: false, preventDefault() {} })
  renderComp()
  assert.equal(currentInput.draft, 'post-epoch2-prompt', 'Client must not advance epoch to 3 on stale clearEpoch 1 response')

  // Part 2: Start saving config (`scope: 'session'`) BEFORE a clear at epoch 3.
  const sessionRadio = findNode(latestCfgTree, n => n.type === 'input' && n.props?.type === 'radio' && n.props?.value === 'session')
  sessionRadio.props.onChange()
  const form = findNode(latestCfgTree, n => n.type === 'form')
  const savePromise = form.props.onSubmit({ preventDefault() {} })
  await new Promise(r => setTimeout(r, 10))

  // A clear at epoch 3 arrives while setConfig is in flight -> totalStored becomes 0.
  peer.postMessage({
    type: 'cleared',
    clearEpoch: 3,
    clearedAt: Date.now() + 100,
    deploymentScope,
    tabId: 'tab-clear-3',
  })
  const clearBtnAfterClear = findNode(latestCfgTree, n => n.type === 'button' && n.props?.className?.includes('danger'))
  assert.equal(clearBtnAfterClear.props.disabled, true)

  // Now the pre-clear setConfig response arrives with configVersion 20, clearEpoch 2, totalStored 5!
  resolveSaveReq({
    ok: true,
    config: { scope: 'session', maxEntries: 100 },
    configVersion: 20,
    totalStored: 5,
    clearEpoch: 2,
  })
  await savePromise

  // Config scope MUST update to 'session', yet totalStored MUST stay 0 (Clear button still disabled)!
  const checkedRadio = findNode(latestCfgTree, n => n.type === 'input' && n.props?.type === 'radio' && n.props?.checked)
  assert.equal(checkedRadio.props.value, 'session')
  const clearBtnAfterStaleSave = findNode(latestCfgTree, n => n.type === 'button' && n.props?.className?.includes('danger'))
  assert.equal(clearBtnAfterStaleSave.props.disabled, true, 'Stale pre-clear setConfig totalStored must not re-enable Clear button')

  peer.close()
  for (const [, entry] of cfgEffects) if (entry.cleanup) entry.cleanup()
  for (const [, entry] of compLayout) if (entry.cleanup) entry.cleanup()
  for (const [, entry] of compEffects) if (entry.cleanup) entry.cleanup()
  for (const d of disposers) d()
})
