import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { API_ROUTE, MAX_ENTRIES, PROJECTION_KEY } from '../src/shared/constants.js'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DIST_CLIENT_PATH = resolve(ROOT_DIR, 'dist/client.js')

/** Helper to construct durable Host history entries in newest-first order. */
function durableEntries(prompts, baseOrder = prompts.length) {
  return prompts.map((prompt, i) => ({ prompt, order: baseOrder - i }))
}

async function flushMicrotasks(turns = 16) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

/**
 * Minimal synchronous React hook, DOM, Host fetch, and strict DSH 0.2.2-rc.5
 * SlotRegistry guard harness for exercising the compiled `dist/client.js` bundle
 * inside an isolated Node VM.
 */
function createClientHarness({ declareSlotAfterApply = false, customFetch = null } = {}) {
  const clientSource = readFileSync(DIST_CLIENT_PATH, 'utf8')
  const declaredSlots = new Map()
  const injectCallbacks = new Map()
  const registeredSlots = new Map()
  const windowListeners = new Map()
  const documentListeners = new Map()
  const ctxEventListeners = new Map()
  const fetchCalls = []
  const projectionKeysQueried = new Set()

  function declareSlot(name, spec) {
    declaredSlots.set(name, spec)
    const callbacks = injectCallbacks.get(name)
    if (callbacks) {
      for (const cb of [...callbacks]) cb()
    }
  }

  if (!declareSlotAfterApply) {
    declareSlot('conversation.input.overlay', { kind: 'list', scope: 'session' })
  }

  let currentHooks = null
  let hookIdx = 0
  let pendingLayoutEffects = []
  let pendingEffects = []

  const ReactMock = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useRef(initial) {
      const idx = hookIdx++
      if (!(idx in currentHooks)) currentHooks[idx] = { current: initial }
      return currentHooks[idx]
    },
    useCallback(fn, deps) {
      const idx = hookIdx++
      const prev = currentHooks[idx]
      if (!prev || !depsEqual(prev.deps, deps)) {
        currentHooks[idx] = { fn, deps }
      }
      return currentHooks[idx].fn
    },
    useMemo(fn, deps) {
      const idx = hookIdx++
      const prev = currentHooks[idx]
      if (!prev || !depsEqual(prev.deps, deps)) {
        currentHooks[idx] = { value: fn(), deps }
      }
      return currentHooks[idx].value
    },
    useLayoutEffect(fn, deps) {
      const idx = hookIdx++
      const prev = currentHooks[idx]
      if (!prev || !depsEqual(prev.deps, deps)) {
        pendingLayoutEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup })
      }
    },
    useEffect(fn, deps) {
      const idx = hookIdx++
      const prev = currentHooks[idx]
      if (!prev || !depsEqual(prev.deps, deps)) {
        pendingEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup })
      }
    },
  }

  function depsEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false
    }
    return true
  }

  class FakeElement {
    constructor(tag = 'DIV') {
      this.tagName = tag
      this.nodeType = 1
      this.childNodes = []
      this.children = []
      this.attributes = new Map()
      this.listeners = new Map()
      this.isContentEditable = false
      this.disabled = false
      this.scrollTop = 0
      this.scrollHeight = 100
      this._rect = { top: 0, bottom: 20, left: 0, right: 200, width: 200, height: 20 }
      this.parentNode = null
      this.id = ''
      this._textContent = null
    }
    get textContent() {
      if (this._textContent !== null) return this._textContent
      return this.childNodes.map(c => c.textContent ?? '').join('')
    }
    set textContent(v) {
      this._textContent = v
    }
    get firstElementChild() { return this.children[0] ?? null }
    get lastElementChild() { return this.children[this.children.length - 1] ?? null }
    setAttribute(k, v) {
      this.attributes.set(k, String(v))
      if (k === 'id') this.id = String(v)
    }
    removeAttribute(k) {
      this.attributes.delete(k)
      if (k === 'id') this.id = ''
    }
    getAttribute(k) {
      if (k === 'id' && this.id) return this.id
      return this.attributes.has(k) ? this.attributes.get(k) : null
    }
    hasAttribute(k) { return this.attributes.has(k) || (k === 'id' && Boolean(this.id)) }
    appendChild(child) {
      child.parentNode = this
      this.childNodes.push(child)
      if (child.nodeType === 1) this.children.push(child)
      return child
    }
    contains(node) {
      let cur = node
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    closest(selector) {
      let cur = this
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur
        cur = cur.parentNode
      }
      return null
    }
    getBoundingClientRect() { return this._rect }
    getClientRects() { return [this._rect] }
    focus() { sandbox.document.activeElement = this }
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${capture ? 'c' : 'b'}`
      if (!this.listeners.has(key)) this.listeners.set(key, new Set())
      this.listeners.get(key).add(fn)
    }
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${capture ? 'c' : 'b'}`
      this.listeners.get(key)?.delete(fn)
    }
    dispatch(type, event, capture = false) {
      const key = `${type}:${capture ? 'c' : 'b'}`
      for (const fn of [...(this.listeners.get(key) ?? [])]) {
        fn(event)
      }
    }
  }

  function matchesSimpleSelector(el, selector) {
    if (!el || el.nodeType !== 1) return false
    if (selector === '[data-composer-card]') return el === cardEl
    if (selector === 'button[aria-busy]') return el instanceof FakeButton && el.hasAttribute('aria-busy')
    if (selector === '[data-trigger-menu] [role="option"]') {
      return el.getAttribute('role') === 'option' && hasAncestorWithAttr(el.parentNode, 'data-trigger-menu')
    }
    if (selector === '[data-trigger-menu] [role="button"]') {
      return el.getAttribute('role') === 'button' && hasAncestorWithAttr(el.parentNode, 'data-trigger-menu')
    }
    return false
  }

  function hasAncestorWithAttr(el, attr) {
    let cur = el
    while (cur) {
      if (cur.nodeType === 1 && cur.hasAttribute(attr)) return true
      cur = cur.parentNode
    }
    return false
  }

  class FakeButton extends FakeElement {
    constructor() { super('BUTTON') }
  }

  class FakeTextNode {
    constructor(text, parent, rect) {
      this.nodeType = 3
      this.textContent = text
      this.parentNode = parent
      this._rect = rect
    }
  }

  function buildEditorLines(editorEl, text) {
    editorEl.children = []
    editorEl.childNodes = []
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const p = new FakeElement('P')
      p.parentNode = editorEl
      const lineRect = { top: i * 20, bottom: (i + 1) * 20, left: 0, right: 200, width: 200, height: 20 }
      p._rect = lineRect
      const tn = new FakeTextNode(lines[i], p, lineRect)
      p.childNodes.push(tn)
      editorEl.children.push(p)
      editorEl.childNodes.push(p)
    }
    editorEl._rect = { top: 0, bottom: lines.length * 20, left: 0, right: 200, width: 200, height: lines.length * 20 }
  }

  let currentSelectionRange = null
  const selectionMock = {
    get rangeCount() { return currentSelectionRange ? 1 : 0 },
    get isCollapsed() { return currentSelectionRange ? currentSelectionRange.collapsed : false },
    getRangeAt() { return currentSelectionRange },
    removeAllRanges() { currentSelectionRange = null },
    addRange(r) { currentSelectionRange = r },
  }

  const cardEl = new FakeElement('DIV')
  const editorEl = new FakeElement('DIV')
  editorEl.isContentEditable = true
  editorEl.parentNode = cardEl
  const scrollEl = new FakeElement('DIV')
  scrollEl.parentNode = cardEl
  const submitBtn = new FakeButton()
  submitBtn.setAttribute('aria-busy', 'false')
  submitBtn.parentNode = cardEl
  let hasQuote = false
  let triggerMenuEl = null
  let selectedMenuOptionEl = null

  cardEl.querySelector = (sel) => {
    if (sel === '[data-composer-input]') return editorEl
    if (sel === '[data-input-scroll]') return scrollEl
    if (sel === '[data-composer-quote]') return hasQuote ? new FakeElement('SPAN') : null
    if (sel === '[data-trigger-menu]') return triggerMenuEl
    if (sel === '[data-trigger-menu] [role="option"][aria-selected="true"]') return selectedMenuOptionEl
    if (sel === 'button[aria-busy]') return submitBtn
    return null
  }

  const anchorEl = new FakeElement('DIV')
  anchorEl.parentNode = cardEl

  const state = {
    sessionId: 'session-a',
    input: { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] },
    hostEntriesBySession: {},
    sessionSnapshotBySession: {},
    sessionsById: {},
    otherProjectionsBySession: {},
    setDraftCalls: [],
  }

  async function mockFetch(url, init = {}) {
    const parsedBody = init.body ? JSON.parse(init.body) : null
    if (customFetch) {
      fetchCalls.push({ url, method: init.method, body: parsedBody, signal: init.signal })
      return customFetch(url, init, parsedBody)
    }
    assert.equal(url, API_ROUTE)
    assert.equal(init.method, 'POST')
    const sid = parsedBody?.sessionId
    const entries = state.hostEntriesBySession[sid] ?? []
    const version = entries.map(e => `${e.order}:${e.prompt}`).join('|') || 'empty'
    const unchanged = typeof parsedBody?.sinceVersion === 'string' && parsedBody.sinceVersion === version
    fetchCalls.push({ url, method: init.method, body: parsedBody, signal: init.signal, unchanged })
    return {
      ok: true,
      status: 200,
      async json() {
        return unchanged ? { unchanged: true, version } : { version, entries }
      },
    }
  }

  let loadedModule = null
  const sandbox = {
    console,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Promise,
    JSON,
    AbortController,
    fetch: mockFetch,
    performance: { now: () => Date.now() },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    Element: FakeElement,
    HTMLButtonElement: FakeButton,
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    NodeFilter: { SHOW_TEXT: 4 },
    window: {
      getSelection: () => selectionMock,
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set())
        windowListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        windowListeners.get(type)?.delete(fn)
      },
    },
    document: {
      activeElement: editorEl,
      visibilityState: 'visible',
      addEventListener(type, fn) {
        if (!documentListeners.has(type)) documentListeners.set(type, new Set())
        documentListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        documentListeners.get(type)?.delete(fn)
      },
      createTreeWalker(root) {
        const nodes = []
        const walk = (n) => {
          if (!n) return
          if (n.nodeType === 3) nodes.push(n)
          for (const c of n.childNodes ?? []) walk(c)
        }
        walk(root)
        let i = 0
        return { nextNode: () => (i < nodes.length ? nodes[i++] : null) }
      },
      createRange() {
        return {
          startContainer: null,
          startOffset: 0,
          endContainer: null,
          endOffset: 0,
          collapsed: true,
          setStart(node, offset) { this.startContainer = node; this.startOffset = offset },
          setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; this.collapsed = false },
          collapse() { this.endContainer = this.startContainer; this.endOffset = this.startOffset; this.collapsed = true },
          getClientRects() {
            const c = this.startContainer
            if (c && c._rect) return [c._rect]
            if (c && c.parentNode && c.parentNode._rect) return [c.parentNode._rect]
            return [editorEl._rect]
          },
        }
      },
    },
    __ModuleLoader__: {
      load({ id, factory }) {
        loadedModule = { id, exports: factory((name) => {
          if (name === 'react') return ReactMock
          throw new Error(`Unexpected require: ${name}`)
        }) }
      },
    },
  }
  sandbox.window.window = sandbox.window
  sandbox.window.__ModuleLoader__ = sandbox.__ModuleLoader__

  vm.runInNewContext(clientSource, sandbox)
  assert.ok(loadedModule, 'dist/client.js must register with __ModuleLoader__')
  assert.deepEqual([...loadedModule.exports.inject], ['slots'])

  const strictSlots = {
    spec(name) {
      return declaredSlots.get(name)
    },
    inject(slotName, callback) {
      if (typeof slotName !== 'string' || slotName.length === 0) {
        throw new Error('slots.inject(name, callback) needs a non-empty string name')
      }
      if (typeof callback !== 'function') {
        throw new Error('slots.inject(name, callback) needs a callback function')
      }
      if (!injectCallbacks.has(slotName)) injectCallbacks.set(slotName, new Set())
      injectCallbacks.get(slotName).add(callback)
      if (declaredSlots.has(slotName)) {
        callback()
      }
      return () => {
        injectCallbacks.get(slotName)?.delete(callback)
      }
    },
    register(rawOptions, component) {
      if (typeof rawOptions !== 'object' || rawOptions === null) {
        throw new Error('slots.register(options, component) needs an options object with a `name`')
      }
      const slot = rawOptions.name
      if (typeof slot !== 'string' || slot.length === 0) {
        throw new Error('slots.register options need a string `name`')
      }
      const spec = declaredSlots.get(slot)
      if (!spec) {
        throw new Error(`slots.register target slot "${slot}" is not declared`)
      }
      if (spec.kind === 'list' && (typeof rawOptions.id !== 'string' || rawOptions.id.length === 0)) {
        throw new Error(`list slot "${slot}" registration requires a non-empty string \`id\``)
      }
      if (typeof component !== 'function') {
        throw new Error('slots.register(options, component) requires a React component function')
      }
      registeredSlots.set(slot, { options: { ...rawOptions }, component })
      return () => {
        if (registeredSlots.get(slot)?.component === component) {
          registeredSlots.delete(slot)
        }
      }
    },
  }

  loadedModule.exports.apply({
    slots: strictSlots,
    on(eventName, listener) {
      if (!ctxEventListeners.has(eventName)) ctxEventListeners.set(eventName, new Set())
      ctxEventListeners.get(eventName).add(listener)
      return () => ctxEventListeners.get(eventName)?.delete(listener)
    },
  })

  if (declareSlotAfterApply) {
    assert.equal(registeredSlots.size, 0, 'must wait for slots.inject declaration before registering')
    declareSlot('conversation.input.overlay', { kind: 'list', scope: 'session' })
  }

  const overlayEntry = registeredSlots.get('conversation.input.overlay')
  assert.ok(overlayEntry, 'must register conversation.input.overlay slot with options object and component')
  assert.equal(overlayEntry.options.name, 'conversation.input.overlay')
  assert.equal(overlayEntry.options.id, 'dsh-input-history-controller')
  assert.equal(typeof overlayEntry.component, 'function')
  assert.equal(registeredSlots.size, 1, 'must not register config page or right-bar indicator slots')

  function render() {
    if (currentHooks === null) currentHooks = []
    hookIdx = 0
    pendingLayoutEffects = []
    pendingEffects = []

    const activeProps = {
      sessionId: state.sessionId,
      useInput: (sel) => sel(state.input),
      useSession: (sel) => sel(state.sessionSnapshotBySession[state.sessionId] ?? {
        openState: 'open',
        running: false,
        pendingSubmissions: [],
        awaitingFirstTurn: false,
      }),
      useSessions: (sel) => sel({ byId: state.sessionsById }),
      useProjection: (key) => {
        projectionKeysQueried.add(key)
        return state.otherProjectionsBySession[state.sessionId]?.[key]
      },
      inputActions: {
        setDraft(text) {
          state.setDraftCalls.push({ sessionId: state.sessionId, text })
          state.input = { ...state.input, draft: text }
          buildEditorLines(editorEl, text)
        },
      },
    }

    const rendered = overlayEntry.component(activeProps)
    if (rendered.props.ref) rendered.props.ref.current = anchorEl

    for (const eff of pendingLayoutEffects) {
      if (typeof eff.prevCleanup === 'function') eff.prevCleanup()
    }
    for (const eff of pendingLayoutEffects) {
      const cleanup = eff.fn()
      currentHooks[eff.idx] = { deps: eff.deps, cleanup }
    }
    for (const eff of pendingEffects) {
      if (typeof eff.prevCleanup === 'function') eff.prevCleanup()
    }
    for (const eff of pendingEffects) {
      const cleanup = eff.fn()
      currentHooks[eff.idx] = { deps: eff.deps, cleanup }
    }
  }

  async function renderAndSync() {
    render()
    await flushMicrotasks()
  }

  function unmount() {
    if (!currentHooks) return
    for (const slot of currentHooks) {
      if (slot && typeof slot.cleanup === 'function') slot.cleanup()
    }
    currentHooks = null
  }

  function pressKey(key, mods = {}) {
    let prevented = false
    const ev = {
      key,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 0,
      defaultPrevented: false,
      getModifierState: () => false,
      preventDefault() { prevented = true; this.defaultPrevented = true },
      ...mods,
    }
    cardEl.dispatch('keydown', ev, true)
    cardEl.dispatch('keydown', ev, false)
    return { prevented, selection: currentSelectionRange }
  }

  function buildMenuOption({
    id = 'dsh-slash-option-command-0',
    label = 'Compact',
    alias = '',
    description = 'Compact older conversation history',
    withIcon = true,
    withDrill = false,
  } = {}) {
    const menu = new FakeElement('DIV')
    menu.setAttribute('data-trigger-menu', '')
    menu.parentNode = cardEl

    const btn = new FakeButton()
    btn.setAttribute('id', id)
    btn.setAttribute('role', 'option')
    btn.setAttribute('aria-selected', 'true')
    menu.appendChild(btn)

    if (withIcon) {
      const icon = new FakeElement('SPAN')
      icon.setAttribute('aria-hidden', 'true')
      icon.textContent = '★'
      btn.appendChild(icon)
    }
    const nameSpan = new FakeElement('SPAN')
    nameSpan.textContent = label
    btn.appendChild(nameSpan)

    if (alias) {
      const aliasSpan = new FakeElement('SPAN')
      aliasSpan.textContent = alias
      btn.appendChild(aliasSpan)
    }
    if (description) {
      const descSpan = new FakeElement('SPAN')
      descSpan.textContent = description
      btn.appendChild(descSpan)
    }
    let drillBtn = null
    if (withDrill) {
      const trailing = new FakeElement('SPAN')
      drillBtn = new FakeElement('SPAN')
      drillBtn.setAttribute('role', 'button')
      trailing.appendChild(drillBtn)
      btn.appendChild(trailing)
    }
    return { menu, option: btn, nameSpan, drillBtn }
  }

  function mouseDownOn(targetEl, button = 0) {
    cardEl.dispatch('mousedown', { target: targetEl, button }, true)
  }

  function emitCtxEvent(eventName, ...args) {
    for (const fn of [...(ctxEventListeners.get(eventName) ?? [])]) {
      fn(...args)
    }
  }

  buildEditorLines(editorEl, '')

  return {
    state,
    cardEl,
    editorEl,
    fetchCalls,
    projectionKeysQueried,
    setHasQuote(v) { hasQuote = v },
    setTriggerMenu(menuEl, selectedOpt = null) {
      triggerMenuEl = menuEl
      selectedMenuOptionEl = selectedOpt
    },
    buildMenuOption,
    mouseDownOn,
    emitCtxEvent,
    render,
    renderAndSync,
    unmount,
    pressKey,
    getSelection: () => currentSelectionRange,
    dispatchWindowEvent(type) {
      for (const fn of [...(windowListeners.get(type) ?? [])]) fn()
    },
  }
}

test('P1 regression: dist/client.js mounts via DSH 0.2.2-rc.5 slots.inject + slots.register(options, component) even when slot is declared later', async () => {
  const h = createClientHarness({ declareSlotAfterApply: true })
  h.state.hostEntriesBySession = {
    'session-a': durableEntries(['mounted-ok']),
  }
  await h.renderAndSync()

  assert.equal(h.projectionKeysQueried.has(PROJECTION_KEY), false, 'client must NOT subscribe to a Host-wide wired inputHistory projection')
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'mounted-ok')
})

test('P2 regression: client fetches history strictly on demand for the opened session only, never unopened active sessions', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = {
    'session-a': durableEntries(['alpha-2', 'alpha-1']),
    'session-b': durableEntries(['beta-1']),
    'session-unopened': durableEntries(['secret-never-fetched']),
  }
  await h.renderAndSync()

  assert.deepEqual(h.fetchCalls.map(c => c.body.sessionId), ['session-a'])

  // ArrowUp recalls session-a's prompts
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'alpha-2')
  h.render()

  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'alpha-1')
  h.render()

  // Switch to session-b: restores untouched recalled draft in session-a and fetches only session-b
  h.state.sessionId = 'session-b'
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  await h.renderAndSync()

  assert.equal(h.state.setDraftCalls.some(c => c.text === ''), true)
  assert.deepEqual(h.fetchCalls.map(c => c.body.sessionId), ['session-a', 'session-b'])
  assert.equal(h.fetchCalls.some(c => c.body.sessionId === 'session-unopened'), false)

  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'beta-1')
  h.render()

  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'beta-1')
})

test('P3 regression: slash-menu bare command records ONLY after Host execution succeeds (failed menu executions are never recorded)', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = { 'session-a': durableEntries(['durable-1'], 1) }
  await h.renderAndSync()

  // Case 1: Mouse click `/compact` in `[data-trigger-menu]` clears draft immediately,
  // but Host RPC fails (so `command/executed` is NEVER emitted). Must NOT pollute history!
  const { menu: failMenu, nameSpan: failLabel } = h.buildMenuOption({
    id: 'dsh-slash-option-command-0',
    label: 'Compact',
    description: 'Compact older conversation history',
  })
  h.state.input = { draft: '/com', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.setTriggerMenu(failMenu)
  h.render()
  h.mouseDownOn(failLabel)
  h.setTriggerMenu(null)
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()

  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'durable-1', 'failed menu pick without command/executed must not enter history')
  h.render()
  h.pressKey('ArrowDown')
  assert.equal(h.state.input.draft, '')
  h.render()

  // Case 2: Mouse click `/compact` where Host handler returns `{ kind: 'error' }`.
  h.state.input = { draft: '/com', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.setTriggerMenu(failMenu)
  h.render()
  h.mouseDownOn(failLabel)
  h.setTriggerMenu(null)
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.emitCtxEvent('command/executed', 'session-a', 'compact', { kind: 'error', text: 'cannot compact while empty' })
  await flushMicrotasks()

  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'durable-1', 'menu pick with error CommandResult must not enter history')
  h.render()
  h.pressKey('ArrowDown')
  assert.equal(h.state.input.draft, '')
  h.render()

  // Case 3: Mouse click `/compact` succeeds -> DSH emits `command/executed(..., 'compact', { kind: 'success' })`.
  h.state.input = { draft: '/com', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.setTriggerMenu(failMenu)
  h.render()
  h.mouseDownOn(failLabel)
  h.setTriggerMenu(null)
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.emitCtxEvent('command/executed', 'session-a', 'compact', { kind: 'success' })
  await flushMicrotasks()

  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, '/compact')
  h.render()
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'durable-1')
  h.render()
  h.pressKey('ArrowDown')
  h.render()
  h.pressKey('ArrowDown')
  h.render()

  // Case 4: Non-English localized menu pick (e.g. Spanish `Compacto` with alias `compact`)
  // records ONLY canonical `/compact` via `command/executed` — never a duplicate `/compacto`.
  const { menu: esMenu, nameSpan: esLabel } = h.buildMenuOption({
    id: 'dsh-slash-option-command-2',
    label: 'Compacto',
    alias: 'compact',
    description: 'Compactar historial',
  })
  h.state.input = { draft: '/', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.setTriggerMenu(esMenu)
  h.render()
  h.mouseDownOn(esLabel)
  h.setTriggerMenu(null)
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.emitCtxEvent('command/executed', 'session-a', 'compact', { kind: 'success' })
  await flushMicrotasks()

  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, '/compact')
  h.render()
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'durable-1', 'Spanish menu label must never create a duplicate /compacto entry')
  h.render()
  h.pressKey('ArrowDown')
  h.render()
  h.pressKey('ArrowDown')
  h.render()

  // Case 5: Localized Chinese menu pick (`导出对话` -> DSH emits canonical `export`).
  h.emitCtxEvent('command/executed', 'session-a', 'export', { kind: 'success' })
  await flushMicrotasks()
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, '/export')
  h.render()
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, '/compact')
})

test('P3 regression: when the sole history item (queued prompt) is canceled remotely while recalled untouched, composer clears back to empty draft', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = {
    'session-a': durableEntries(['only-queued-prompt'], 1),
  }
  h.state.otherProjectionsBySession['session-a'] = {
    inbox: {
      'next-turn': [{ id: 'q1', content: [{ type: 'text', text: 'only-queued-prompt' }] }],
      'next-step': [],
    },
  }
  await h.renderAndSync()

  // User presses ArrowUp to recall the sole queued prompt without editing it.
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'only-queued-prompt')
  h.render()

  // Another tab cancels `q1`: inbox empties and Host now returns `[]`.
  h.state.hostEntriesBySession['session-a'] = []
  h.state.otherProjectionsBySession['session-a'] = {
    inbox: { 'next-turn': [], 'next-step': [] },
  }
  await h.renderAndSync()

  // Untouched recalled text must NOT remain stuck in the composer!
  assert.equal(h.state.input.draft, '', 'canceling sole recalled history item must restore empty composer draft')
  assert.equal(h.pressKey('ArrowUp').prevented, false)
})

test('P3 regression: assistant reply completion (turnOutline.response / running / updatedAt) does not trigger redundant full-history downloads', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = {
    'session-a': durableEntries(['prompt-2', 'prompt-1']),
  }
  h.state.sessionSnapshotBySession['session-a'] = {
    openState: 'open',
    running: true,
    pendingSubmissions: [],
    awaitingFirstTurn: false,
  }
  h.state.sessionsById['session-a'] = { updatedAt: 100 }
  h.state.otherProjectionsBySession['session-a'] = {
    inbox: { 'next-turn': [], 'next-step': [] },
    turnOutline: [{ turn: 1, seq: 0, prompt: 'prompt-2', response: '' }],
  }
  await h.renderAndSync()
  assert.equal(h.fetchCalls.length, 1)
  assert.equal(h.fetchCalls[0].unchanged, false)

  // Assistant finishes replying: `turnOutline[0].response` is populated, `running` flips to false,
  // and `sessionsById.updatedAt` ticks — input history did NOT change!
  h.state.sessionSnapshotBySession['session-a'] = {
    openState: 'open',
    running: false,
    pendingSubmissions: [],
    awaitingFirstTurn: false,
  }
  h.state.sessionsById['session-a'] = { updatedAt: 200 }
  h.state.otherProjectionsBySession['session-a'] = {
    inbox: { 'next-turn': [], 'next-step': [] },
    turnOutline: [{ turn: 1, seq: 0, prompt: 'prompt-2', response: 'Here is my completed reply preview...' }],
  }
  await h.renderAndSync()
  assert.equal(h.fetchCalls.length, 1, 'reply completion must issue ZERO redundant history fetches')

  // Even when a focus check runs while history is unchanged, client sends `sinceVersion` and Host skips full payload.
  h.dispatchWindowEvent('focus')
  await flushMicrotasks()
  assert.equal(h.fetchCalls.length, 2)
  assert.ok(h.fetchCalls[1].body.sinceVersion)
  assert.equal(h.fetchCalls[1].unchanged, true)

  // When a new user turn actually arrives (`turnOutline` grows with new turn prompt), client fetches new entries!
  h.state.hostEntriesBySession['session-a'] = durableEntries(['prompt-3', 'prompt-2', 'prompt-1'])
  h.state.otherProjectionsBySession['session-a'] = {
    inbox: { 'next-turn': [], 'next-step': [] },
    turnOutline: [
      { turn: 1, seq: 0, prompt: 'prompt-2', response: 'Here is my completed reply preview...' },
      { turn: 2, seq: 10, prompt: 'prompt-3', response: '' },
    ],
  }
  await h.renderAndSync()
  assert.equal(h.fetchCalls.length, 3)
  assert.equal(h.fetchCalls[2].unchanged, false)
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'prompt-3')
})

test('claimed commands with args preserve full text while @ mentions, drill chevrons, and popup cancels do not false-trigger', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = { 'session-a': durableEntries(['base-1'], 1) }
  await h.renderAndSync()

  // Clicking an `@` file mention option or drill chevron never emits `command/executed`.
  const { menu: fileMenu, nameSpan: fileLabel } = h.buildMenuOption({
    id: 'dsh-slash-option-file-0',
    label: 'README.md',
    description: 'file',
  })
  h.state.input = { draft: '@READ', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.setTriggerMenu(fileMenu)
  h.render()
  h.mouseDownOn(fileLabel)
  h.setTriggerMenu(null)
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()

  // Claimed command `/计划 fix bug` enters `submitting`; `command/executed('plan')` during `submitting`
  // must NOT inject bare `/plan`, leaving full `/计划 fix bug` as the recorded entry.
  h.state.input = { draft: '/计划 fix bug', phase: 'claimed', claim: { token: '/计划 ' }, attachmentIds: [], occurrences: [] }
  h.render()
  h.state.input = { draft: '/计划 fix bug', phase: 'submitting', claim: { token: '/计划 ' }, attachmentIds: [], occurrences: [] }
  h.render()
  h.emitCtxEvent('command/executed', 'session-a', 'plan', { kind: 'success' })
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()

  // Keyboard Enter on highlighted `/compact` inside open `[data-trigger-menu]` followed by Host success.
  const { menu: kbMenu, option: kbOpt } = h.buildMenuOption({
    id: 'dsh-slash-option-command-1',
    label: 'Compact',
  })
  h.state.input = { draft: '/com', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.setTriggerMenu(kbMenu, kbOpt)
  h.render()
  h.pressKey('Enter')
  h.setTriggerMenu(null, null)
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.emitCtxEvent('command/executed', 'session-a', 'compact', { kind: 'success' })
  await flushMicrotasks()

  // Verify exact recall: `/compact` -> `/计划 fix bug` -> `base-1` (no bare `/plan`, no `README.md`).
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, '/compact')
  h.render()
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, '/计划 fix bug')
  h.render()
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, 'base-1')
})

test('dist/client.js blocks ArrowUp when attachments or quote chips are present', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = { 'session-a': durableEntries(['previous prompt']) }
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: ['att-1'], occurrences: [] }
  await h.renderAndSync()

  assert.equal(h.pressKey('ArrowUp').prevented, false)
  assert.equal(h.state.input.draft, '')

  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.setHasQuote(true)
  h.render()
  assert.equal(h.pressKey('ArrowUp').prevented, false)
  assert.equal(h.state.input.draft, '')
})

test('dist/client.js positions caret on last line before trailing @README.md on ArrowDown for single-step advance', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = {
    'session-a': durableEntries(['line 1\ncheck @README.md', 'older entry']),
  }
  await h.renderAndSync()

  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, 'line 1\ncheck @README.md')
  assert.equal(h.getSelection().startContainer.textContent, 'line 1')
  assert.equal(h.getSelection().startOffset, 0)
  h.render()

  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, 'older entry')
  h.render()

  h.pressKey('ArrowDown')
  assert.equal(h.state.input.draft, 'line 1\ncheck @README.md')
  assert.equal(h.getSelection().startContainer.textContent, 'check @README.md')
  assert.equal(h.getSelection().startOffset, 6)
  h.render()

  h.pressKey('ArrowDown')
  assert.equal(h.state.input.draft, '')
})

test('dist/client.js captures ephemeral local slash commands with Enter, Ctrl+Enter, and Meta+Enter and refreshes on live inbox/turn signals', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = { 'session-a': durableEntries(['durable-1'], 1) }
  await h.renderAndSync()

  // Fast batched slash command via Ctrl+Enter
  h.state.input = { draft: '/plan', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.pressKey('Enter', { ctrlKey: true })
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()

  // Fast batched slash command via Meta+Enter
  h.state.input = { draft: '/compact', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.pressKey('Enter', { metaKey: true })
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()

  // Shift+Enter must NOT be treated as submit
  h.state.input = { draft: '/ignored', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.pressKey('Enter', { shiftKey: true })
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()

  // Recall order: /compact -> /plan -> durable-1
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, '/compact')
  h.render()
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, '/plan')
  h.render()
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, 'durable-1')
  h.render()

  // Another client sends durable-2 -> DSH updates `turnOutline` for THIS opened session -> on-demand refresh pulls durable-2!
  h.state.hostEntriesBySession = { 'session-a': durableEntries(['durable-2', 'durable-1'], 2) }
  h.state.otherProjectionsBySession = { 'session-a': { turnOutline: [{ turn: 2, prompt: 'durable-2' }] } }
  await h.renderAndSync()

  h.pressKey('ArrowDown')
  assert.equal(h.state.input.draft, '/plan')
  h.render()
  h.pressKey('ArrowDown')
  assert.equal(h.state.input.draft, '/compact')
  h.render()
  h.pressKey('ArrowDown')
  assert.equal(h.state.input.draft, 'durable-2')
  h.render()
  h.pressKey('ArrowDown')
  assert.equal(h.state.input.draft, '')
})

test('P2 regression: switching away after /plan while another client sends B and re-sends old head A keeps [A, B, /plan] even at full capacity', async () => {
  const h = createClientHarness()
  const initialPrompts = ['A', ...Array.from({ length: MAX_ENTRIES - 1 }, (_, i) => `old-${MAX_ENTRIES - 1 - i}`)]
  h.state.hostEntriesBySession = {
    'session-a': durableEntries(initialPrompts, MAX_ENTRIES),
    'session-b': durableEntries(['b-only'], 1),
  }
  await h.renderAndSync()

  // Execute local /plan in session-a
  h.state.input = { draft: '/plan', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.pressKey('Enter')
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()

  // Switch away to session-b
  h.state.sessionId = 'session-b'
  await h.renderAndSync()

  // Another client sends B (order 101), then re-sends A (order 102) in session-a.
  const updatedPrompts = [
    { prompt: 'A', order: MAX_ENTRIES + 2 },
    { prompt: 'B', order: MAX_ENTRIES + 1 },
    ...initialPrompts.slice(1, MAX_ENTRIES - 1).map((prompt, i) => ({
      prompt,
      order: MAX_ENTRIES - 1 - i,
    })),
  ]
  h.state.hostEntriesBySession = {
    ...h.state.hostEntriesBySession,
    'session-a': updatedPrompts,
  }

  // Switch back to session-a -> fetches fresh session-a entries and merges exactly
  h.state.sessionId = 'session-a'
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  await h.renderAndSync()

  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, 'A')
  h.render()
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, 'B')
  h.render()
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, '/plan')
  h.render()
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, 'old-99')
})

test('dist/client.js clears untouched recalled text on unmount and pagehide, but keeps manually edited drafts', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = { 'session-a': durableEntries(['peek-only']) }
  await h.renderAndSync()

  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, 'peek-only')
  h.render()
  h.dispatchWindowEvent('pagehide')
  assert.equal(h.state.input.draft, '')
  h.render()

  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, 'peek-only')
  h.render()
  h.state.input = { ...h.state.input, draft: 'peek-only edited' }
  h.render()
  h.unmount()
  assert.equal(h.state.input.draft, 'peek-only edited')
})

test('dist/client.js promotes re-sent durable head prompt ahead of local slash command via Host order bump and rejects oversized slash commands', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = { 'session-a': durableEntries(['head-durable'], 1) }
  await h.renderAndSync()

  h.state.input = { draft: '/plan', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.pressKey('Enter')
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()

  const hugeCmd = `/${'x'.repeat(50_005)}`
  h.state.input = { draft: hugeCmd, phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.pressKey('Enter')
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()

  // Re-send 'head-durable' -> Host bumps order from 1 to 2; new turn in turnOutline triggers refresh
  h.state.hostEntriesBySession = { 'session-a': [{ prompt: 'head-durable', order: 2 }] }
  h.state.otherProjectionsBySession = {
    'session-a': {
      turnOutline: [{ turn: 2, seq: 10, prompt: 'head-durable', response: '' }],
    },
  }
  await h.renderAndSync()

  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, 'head-durable')
  h.render()
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, '/plan')
  h.render()
  h.pressKey('ArrowUp')
  assert.equal(h.state.input.draft, '/plan')
})

test('dist/client.js aborts stale in-flight session-a fetch on switch and never leaks session-a history into session-c', async () => {
  let resolveA = null
  const resolvers = new Map()
  const h = createClientHarness({
    customFetch(_url, init, body) {
      return new Promise((resolve) => {
        const sid = body.sessionId
        if (sid === 'session-a') {
          resolveA = () => resolve({
            ok: true,
            status: 200,
            async json() { return { entries: durableEntries(['secret-from-a']) } },
          })
          return
        }
        resolvers.set(sid, { resolve, signal: init.signal })
      })
    },
  })

  // Render session-a (fetch stays pending), then switch to session-c before session-a resolves.
  h.render()
  assert.equal(h.fetchCalls.length, 1)
  const signalA = h.fetchCalls[0].signal
  assert.equal(signalA.aborted, false)

  h.state.sessionId = 'session-c'
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  assert.equal(signalA.aborted, true, 'in-flight fetch for outgoing session must be aborted on switch')

  // Late response for session-a arrives after switch -> must be ignored!
  resolveA()
  await flushMicrotasks()
  assert.equal(h.pressKey('ArrowUp').prevented, false)
  assert.equal(h.state.input.draft, '')

  // Once session-c responds, ArrowUp immediately recalls hello-c
  resolvers.get('session-c').resolve({
    ok: true,
    status: 200,
    async json() { return { entries: durableEntries(['hello-c']) } },
  })
  await flushMicrotasks()
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'hello-c')
})

test('P3 regression: switching sessions while /goal or localized claimed command is executing preserves full arguments on late command/executed', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = {
    'session-a': durableEntries(['durable-a']),
    'session-b': durableEntries(['durable-b']),
  }
  await h.renderAndSync()

  // User submits `/goal 修正文档` in session-a -> enters `submitting` phase.
  h.state.input = {
    draft: '/goal 修正文档',
    phase: 'claimed',
    claim: { name: 'goal', token: '/goal ' },
    attachmentIds: [],
    occurrences: [],
  }
  h.render()
  h.state.input = {
    draft: '/goal 修正文档',
    phase: 'submitting',
    claim: { name: 'goal', token: '/goal ' },
    attachmentIds: [],
    occurrences: [],
  }
  h.render()

  // Switch to session-b BEFORE Host finishes executing `/goal 修正文档`.
  h.state.sessionId = 'session-b'
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  await flushMicrotasks()

  // Host completes `/goal 修正文档` on session-a while user is viewing session-b.
  h.emitCtxEvent('command/executed', 'session-a', 'goal', { kind: 'ok' })
  await flushMicrotasks()

  // Return to session-a -> ArrowUp must recall full `/goal 修正文档`, NOT bare `/goal`.
  h.state.sessionId = 'session-a'
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  await flushMicrotasks()

  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, '/goal 修正文档')
  h.render()
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, 'durable-a')
  h.render()
  h.pressKey('ArrowDown')
  h.render()
  h.pressKey('ArrowDown')
  h.render()

  // Same flow for localized claimed command `/计划 清理缓存` (claim.name = 'plan')
  // followed by error outcome -> must NOT record anything.
  h.state.input = {
    draft: '/计划 清理缓存',
    phase: 'claimed',
    claim: { name: 'plan', token: '/计划 ' },
    attachmentIds: [],
    occurrences: [],
  }
  h.render()
  h.state.input = {
    draft: '/计划 清理缓存',
    phase: 'submitting',
    claim: { name: 'plan', token: '/计划 ' },
    attachmentIds: [],
    occurrences: [],
  }
  h.render()
  h.state.sessionId = 'session-b'
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  h.emitCtxEvent('command/executed', 'session-a', 'plan', { kind: 'error' })
  await flushMicrotasks()

  h.state.sessionId = 'session-a'
  h.state.input = { draft: '', phase: 'plain', claim: null, attachmentIds: [], occurrences: [] }
  h.render()
  await flushMicrotasks()
  assert.equal(h.pressKey('ArrowUp').prevented, true)
  assert.equal(h.state.input.draft, '/goal 修正文档', 'failed in-flight command after switch must not be recorded')
})

test('P3 regression: editing draft does not re-scan unchanged inbox message texts (useMemo + WeakMap cache)', async () => {
  const h = createClientHarness()
  h.state.hostEntriesBySession = {
    'session-a': durableEntries(['initial']),
  }

  let textReads = 0
  const queuedMessages = Array.from({ length: 100 }, (_, i) => {
    const rawText = `queued-body-${i}-` + 'x'.repeat(200)
    const block = {
      type: 'text',
      get text() {
        textReads += 1
        return rawText
      },
    }
    return Object.freeze({ id: `q-${i}`, content: Object.freeze([block]) })
  })
  const inboxObj = Object.freeze({ 'next-turn': Object.freeze(queuedMessages), 'next-step': Object.freeze([]) })
  h.state.otherProjectionsBySession['session-a'] = { inbox: inboxObj }
  await h.renderAndSync()

  const readsAfterInitialRender = textReads
  assert.ok(readsAfterInitialRender > 0, 'initial inbox render computes message signatures')

  // Simulate 50 draft keystrokes while inbox reference stays unchanged -> ZERO text reads!
  for (let i = 1; i <= 50; i += 1) {
    h.state.input = {
      draft: 'typing draft '.repeat(i % 5 + 1) + String(i),
      phase: 'plain',
      claim: null,
      attachmentIds: [],
      occurrences: [],
    }
    h.render()
  }
  assert.equal(
    textReads,
    readsAfterInitialRender,
    'draft edits with unchanged inbox reference must not re-scan queued message text',
  )

  // Append 1 new queued message reusing the 100 frozen existing Message objects ->
  // WeakMap hits all 100 existing messages and scans ONLY the 1 new message!
  let newMsgReads = 0
  const newMsg = Object.freeze({
    id: 'q-100',
    content: Object.freeze([{
      type: 'text',
      get text() {
        newMsgReads += 1
        return 'brand-new-queued-item'
      },
    }]),
  })
  h.state.otherProjectionsBySession['session-a'] = {
    inbox: Object.freeze({
      'next-turn': Object.freeze([...queuedMessages, newMsg]),
      'next-step': Object.freeze([]),
    }),
  }
  h.render()
  assert.equal(textReads, readsAfterInitialRender, 'existing frozen queued messages must hit WeakMap cache')
  assert.ok(newMsgReads > 0, 'only the newly added message is scanned')
})
