/**
 * Panel render harness: drives the real management page through state changes.
 *
 * `_clientguard.mjs` proves the panel does not *throw*; it cannot prove anything
 * is on screen, because its fake React drops `setState` and never re-renders —
 * exactly the blind spot that let a blank panel pass an earlier "it's fixed".
 *
 * So this harness implements state that survives re-renders, a settle loop for
 * async effects, and canned Host responses, then clicks the real buttons:
 * 章节 → 章节列表 → 某一章 → 该章卡片 → 返回.
 */
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const SRC = process.env.CLIENT_SRC ?? fileURLToPath(new URL('../client.js', import.meta.url))
const code = fs.readFileSync(SRC, 'utf8')

let failures = 0
const check = (name, pass, detail = '') => {
  if (pass) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ------------------------------------------------------------- fake React ----
let hookIndex = 0
let dirty = true
const slots = { state: [], ref: [], deps: [] }
let effectQueue = []
let renderTree = null

const createElement = (type, props, ...children) => ({
  type,
  props: { ...(props ?? {}), children: children.length > 0 ? children : (props?.children ?? null) },
})

const fakeReact = {
  createElement,
  Component: class Component {
    constructor(props) {
      this.props = props ?? {}
      this.state = {}
    }
    setState(patch) {
      this.state = { ...this.state, ...(typeof patch === 'function' ? patch(this.state) : patch) }
      dirty = true
    }
    render() {
      return null
    }
  },
  useState(init) {
    const index = hookIndex
    hookIndex += 1
    if (!(index in slots.state)) slots.state[index] = typeof init === 'function' ? init() : init
    return [
      slots.state[index],
      (value) => {
        const next = typeof value === 'function' ? value(slots.state[index]) : value
        if (Object.is(next, slots.state[index])) return
        slots.state[index] = next
        dirty = true
      },
    ]
  },
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef(init) {
    const index = hookIndex
    hookIndex += 1
    if (!(index in slots.ref)) slots.ref[index] = { current: init }
    return slots.ref[index]
  },
  useEffect(fn, deps) {
    const index = hookIndex
    hookIndex += 1
    const key = deps === undefined ? `every-${index}` : JSON.stringify(deps)
    if (slots.deps[index] === key) return
    slots.deps[index] = key
    effectQueue.push(fn)
  },
}

// ------------------------------------------------------------- the shell -----
let plugin = null
globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      plugin = spec.factory((name) => {
        if (name === 'react') return fakeReact
        throw new Error(`unexpected require(${JSON.stringify(name)})`)
      })
    },
  },
  addEventListener() {},
  removeEventListener() {},
  confirm: () => true,
  open() {},
}
globalThis.document = {
  createElement: () => ({ setAttribute() {}, remove() {}, textContent: '', style: {} }),
  head: { appendChild() {} },
}
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true, writable: true })

// ---------------------------------------------------------- canned Host ------
const KB = 'kb-0011223344'
const DOC = 'doc-0011223344'
const units = [
  { id: 's01', title: '第一章 概述', level: 1, anchor: 'P1-P10', chars: 9000, status: 'done', note: '' },
  { id: 's02', title: '2.2 重试与熔断配置', level: 2, anchor: 'P20-P40', chars: 15000, status: 'done', note: '' },
  { id: 's03', title: '第三章 示例', level: 1, anchor: 'P41-P60', chars: 8000, status: 'failed', note: '模型返回空内容' },
]

const modelPosts = []
const configPosts = []
const routes = [
  [/\/kb\/list/, () => ({    ok: true,
    root: 'C:/kb',
    kbs: [{ id: KB, name: '运维手册', description: '', docCount: 1, readyCount: 1, searchableCount: 0, failedCount: 0, building: 0, createdAt: 1, updatedAt: 1 }],
  })],
  [/\/kb\/health/, () => ({ ok: true, sqlite: { available: true }, python: { available: true }, model: 'test/model', queue: 0 })],
  [/\/kb\/doc\/list/, () => ({
    ok: true,
    kb: { id: KB, name: '运维手册', description: '' },
    docs: [
      {
        docId: DOC,
        name: '平台运维手册.pdf',
        ext: 'pdf',
        bytes: 23027807,
        sizeText: '22.0 MB',
        pages: 578,
        lines: 47482,
        chunks: 650,
        status: 'ready',
        error: '',
        addedAt: 1,
        summaryModel: 'test/model',
        summaryNote: '',
        summaryStage: '',
        summarySegments: 3,
        headings: 527,
        tocSource: 'bookmark',
        scannedPages: 0,
        thinPages: 0,
      },
    ],
  })],
  [/\/kb\/wiki/, () => ({ ok: true, index: '# 知识地图\n' })],
  [/\/kb\/search/, () => ({
    ok: true,
    query: '超时',
    mode: 'AND',
    degraded: false,
    hits: [
      {
        docId: DOC,
        docName: '平台运维手册.pdf',
        kind: 'text',
        matchMode: 'and',
        sectionId: 's02',
        section: '第二章 模型',
        pageStart: 20,
        pageEnd: 20,
        lineStart: 100,
        lineEnd: 110,
        figure: true,
        text: '超时重试采用指数退避策略。',
      },
    ],
  })],
  [/\/kb\/config$/, () => ({
    ok: true,
    root: 'C:/kb',
    writable: true,
    fields: [
      { group: 'summary', key: 'summaryEnabled', kind: 'boolean', default: true },
      { group: 'summary', key: 'summarySectionChars', kind: 'number', min: 0, max: 200000, step: 1000, default: 24000 },
      { group: 'summary', key: 'summaryReasoningEffort', kind: 'select', options: ['', 'low'], default: '' },
      { group: 'build', key: 'chunkSize', kind: 'number', min: 200, max: 4000, step: 50, default: 900 },
    ],
    values: { summaryEnabled: true, summarySectionChars: 24000, summaryReasoningEffort: '', chunkSize: 900 },
  })],
  [/\/kb\/models/, () => ({
    ok: true,
    routes: [
      { provider: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
      { provider: 'opencode-go', name: 'OpenCode Go', models: [{ id: 'deepseek-v4.1-flash', name: 'v4.1 Flash' }] },
    ],
    choice: { provider: 'deepseek-official', model: 'deepseek-flash', source: 'pinned', pinnedMissing: '', configured: { provider: 'deepseek-official', model: 'deepseek-flash' } },
  })],
  [/\/kb\/doc\/tree.*[?&]section=/, (url) => {
    const id = /section=([^&]+)/.exec(url)?.[1] ?? ''
    const unit = units.find((entry) => entry.id === id)
    return { ok: true, section: unit, card: `- 这是 ${id} 的章节卡：重试退避参数 [P20]\n- 最大重试次数 3 次 [P21]\n` }
  }],
  [/\/kb\/doc\/tree/, () => ({ ok: true, doc: { docId: DOC, name: '平台运维手册.pdf', status: 'ready', pages: 578 }, units, overview: '## 一句话定位\n这是导读卡。\n' })],
  [/\/kb\/doc\/source/, () => ({ ok: true, name: 'x.pdf', text: '原文第一行\n原文第二行', lineStart: 40, lineEnd: 41, totalLines: 47482 })],
]

globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  const method = String(init?.method ?? 'GET').toUpperCase()
  if (target.includes('/kb/config') && method === 'POST') {
    const sent = JSON.parse(String(init.body ?? '{}'))
    configPosts.push(sent)
    return { ok: true, status: 200, json: async () => ({ ok: true, values: sent.patch ?? {}, saved: sent.patch ?? {}, restart: true }) }
  }
  if (target.includes('/kb/models') && method === 'POST') {
    const sent = JSON.parse(String(init.body ?? '{}'))
    modelPosts.push(sent)
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        choice: { provider: sent.provider, model: sent.model, source: 'pinned', pinnedMissing: '', configured: sent },
      }),
    }
  }
  const hit = routes.find(([pattern]) => pattern.test(target))
  const body = hit === undefined ? { ok: false, error: `no canned response for ${target}` } : hit[1](target)
  return {
    ok: body.ok !== false,
    status: body.ok === false ? 500 : 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

vm.runInThisContext(code, { filename: 'client.js' })
if (plugin === null) throw new Error('client.js did not call __ModuleLoader__.load')

// ---------------------------------------------------------- the contexts -----
const registrations = []
const localeService = { getLocale: () => ({ id: 'zh-CN' }), subscribe: () => () => {} }
const layoutService = { selectPanel: () => {} }
const ctx = {
  get: (name, strict) => {
    if (name === 'locale') return localeService
    if (name === 'layout') return layoutService
    if (strict === false) return undefined
    return undefined
  },
  slots: {
    inject: (_name, callback) => {
      registrations.push({ effect: callback() })
      return () => {}
    },
    register: (opts, component) => {
      registrations.push({ slot: opts.name, opts, component })
      return () => {}
    },
  },
  effect: () => () => {},
}
plugin.apply(ctx)

const panelEntry =
  registrations.find((entry) => entry.slot === 'main') ??
  registrations.find((entry) => entry.component !== undefined)
if (process.env.PANEL_DEBUG === '1') {
  console.log(
    'REGISTRATIONS:',
    JSON.stringify(registrations.map((entry) => ({ slot: entry.slot, name: entry.opts?.name, has: typeof entry.component }))),
  )
}

// ------------------------------------------------------------- rendering -----
/**
 * Resolve class and function components into host elements.
 *
 * The panel root is `h(KbBoundary, null, h(KbPanel))`, so calling the registered
 * component returns a *class*, not markup. Without this expansion the harness
 * renders an empty tree and every assertion silently passes on nothing.
 */
function expand(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node === 'string' || typeof node === 'number') return node
  const type = node.type
  const props = node.props ?? {}
  if (typeof type === 'function') {
    if (type.prototype !== undefined && typeof type.prototype.render === 'function') {
      const instance = new type(props)
      instance.props = props
      return expand(instance.render())
    }
    return expand(type(props))
  }
  return { ...node, props: { ...props, children: expand(props.children) } }
}

function renderOnce() {
  hookIndex = 0
  effectQueue = []
  const tree = expand(panelEntry.component({}))
  for (const fn of effectQueue) {
    try {
      fn()
    } catch (error) {
      throw new Error(`effect threw: ${error?.message ?? error}`)
    }
  }
  renderTree = tree
  return tree
}

async function settle(limit = 100) {
  // A fetch resolves on a later macrotask, so "not dirty right now" is not the
  // same as "settled": wait several consecutive clean rounds before returning.
  let idle = 0
  for (let round = 0; round < limit; round += 1) {
    if (dirty) {
      dirty = false
      renderOnce()
      idle = 0
    } else {
      idle += 1
      if (idle >= 4) return renderTree
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return renderTree
}

function* walk(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const child of node) yield* walk(child)
    return
  }
  if (typeof node === 'string' || typeof node === 'number') {
    yield { text: String(node) }
    return
  }
  yield node
  yield* walk(node?.props?.children)
}

const textOf = (node) =>
  [...walk(node)]
    .map((entry) => entry.text ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()

const byClass = (tree, className) =>
  [...walk(tree)].filter((node) => node?.type !== undefined && node?.props?.className === className)

/** Find a node by tag name, e.g. every <select> in the tree. */
const byTag = (tree, tag) => [...walk(tree)].filter((node) => node?.type === tag)

const click = async (node) => {
  if (node === undefined) throw new Error('nothing to click')
  await node.props.onClick()
  return settle()
}

// ------------------------------------------------------------- the script ----
let tree = await settle()
if (process.env.PANEL_DEBUG === '1') {
  console.log('TEXT:', JSON.stringify(textOf(tree).slice(0, 400)))
  const classes = [...walk(tree)].filter((node) => node?.props?.className).map((node) => node.props.className)
  console.log('CLASSES:', JSON.stringify(classes.slice(0, 30)))
}
check('panel renders documents', byClass(tree, 'kb-doc').length === 1, textOf(tree).slice(0, 160))

// ---- summary model picker: shows the pinned route, and saves a new one ----
const picker = byTag(tree, 'select')[0]
check('the header has a summary-model picker', picker !== undefined)
check(
  'the picker shows the pinned route, not the chat model',
  picker?.props?.value === 'deepseek-official/deepseek-flash',
  String(picker?.props?.value),
)
const groups = [...walk(picker)].filter((node) => node?.type === 'optgroup')
check('every provider is offered', groups.length === 2, `${groups.length} groups`)
const options = [...walk(picker)].filter((node) => node?.type === 'option' && node?.props?.value)
check('every model is offered', options.length === 2, JSON.stringify(options.map((node) => node.props.value)))

// Choosing a model must persist it, not just change a local dropdown.
await picker.props.onChange({ target: { value: 'opencode-go/deepseek-v4.1-flash' } })
tree = await settle()
check(
  'choosing a model posts the exact route',
  modelPosts.length === 1 && modelPosts[0].provider === 'opencode-go' && modelPosts[0].model === 'deepseek-v4.1-flash',
  JSON.stringify(modelPosts),
)
check('the choice is confirmed to the user', textOf(tree).includes('摘要模型已固定为'), textOf(tree).slice(0, 200))
check(
  'the picker shows the new pin',
  byTag(tree, 'select')[0]?.props?.value === 'opencode-go/deepseek-v4.1-flash',
  String(byTag(tree, 'select')[0]?.props?.value),
)

const chapterButton = byClass(tree, 'kb-btn').find((node) => textOf(node).includes('章节'))
check('a 章节 button exists on the document row', chapterButton !== undefined)

tree = await click(chapterButton)
check('chapters tab is active', byClass(tree, 'kb-tab').some((node) => node.props['data-active'] === 'true' && textOf(node).includes('章节')))
const rows = byClass(tree, 'kb-treerow')
check('chapter rows render', rows.length === 3, `${rows.length} rows`)
check('row text carries id, title, anchor and size', textOf(rows[1]).includes('s02') && textOf(rows[1]).includes('重试与熔断配置') && textOf(rows[1]).includes('P20-P40'), textOf(rows[1]))
check('failed chapter is marked', textOf(rows[2]).includes('失败'), textOf(rows[2]))
check('overview card is shown', byClass(tree, 'kb-ov').length === 1 && textOf(tree).includes('这是导读卡'))

tree = await click(rows[1])
const card = byClass(tree, 'kb-pre')
check('clicking a chapter shows its card', card.length === 1 && textOf(card[0]).includes('重试退避参数'), card.map(textOf).join(' | '))
check('card header keeps the chapter name', textOf(tree).includes('2.2 重试与熔断配置'))

const backButton = byClass(tree, 'kb-btn').find((node) => textOf(node).includes('返回章节列表'))
tree = await click(backButton)
check('back returns to the row list', byClass(tree, 'kb-treerow').length === 3)

const sourceButton = byClass(tree, 'kb-treerow')[1]
tree = await click(sourceButton)
const sourceButton2 = byClass(tree, 'kb-btn').find((node) => textOf(node).includes('看这一章原文'))
tree = await click(sourceButton2)
check('“看这一章原文” lands on the source view', byClass(tree, 'kb-pre').some((node) => textOf(node).includes('原文第一行')))

// ---- retrieval tester: same merge as the agent's kb_search ----
const searchTab = byClass(tree, 'kb-tab').find((node) => textOf(node).includes('检索测试'))
check('the panel offers a retrieval tester', searchTab !== undefined)
tree = await click(searchTab)
const queryInput = byTag(tree, 'input').find((node) => node.props.type === 'search')
check('the tester has a query box', queryInput !== undefined)
await queryInput.props.onChange({ target: { value: '超时' } })
tree = await settle()
const runButton = byTag(tree, 'button').find((node) => textOf(node) === '检索')
tree = await click(runButton)
const hits = byClass(tree, 'kb-hit')
check('the tester renders hits', hits.length === 1, `${hits.length} hits`)
check(
  'a hit carries document, anchor and snippet',
  textOf(hits[0]).includes('平台运维手册') &&
    textOf(hits[0]).includes('P20') &&
    textOf(hits[0]).includes('超时重试采用指数退避策略'),
  textOf(hits[0]),
)
check('a figure hit is flagged', textOf(hits[0]).includes('该页含图'))

// ---- settings form: the only editable surface besides the model picker ----
const settingsButton = byTag(tree, 'button').find((node) => textOf(node) === '设置')
check('the header offers a settings button', settingsButton !== undefined)
tree = await click(settingsButton)
tree = await settle()
check('the settings form renders', byClass(tree, 'kb-form').length === 1, String(byClass(tree, 'kb-form').length))
const groupTitles = byClass(tree, 'kb-group-title').map(textOf)
check('the form groups its fields', groupTitles.length >= 2 && groupTitles.join('|').includes('摘要'), groupTitles.join('|'))
check('a boolean field renders as a checkbox', byTag(tree, 'input').some((node) => node.props.type === 'checkbox'))
const numbers = byTag(tree, 'input').filter((node) => node.props.type === 'number')
check('number fields render with their bounds', numbers.length >= 2 && numbers[0].props.max === 200000, JSON.stringify(numbers.map((n) => [n.props.value, n.props.min, n.props.max])))
check('the select field offers the auto option', byTag(tree, 'select').some((node) => textOf(node).includes('自动')))

numbers[1].props.onChange({ target: { value: '1200' } })
tree = await settle()
const saveButton = byTag(tree, 'button').find((node) => textOf(node) === '保存')
check('the form has a save button', saveButton !== undefined)
tree = await click(saveButton)
tree = await settle()
check(
  'saving posts only the changed key, with the value it loaded',
  configPosts.length === 1 &&
    Object.keys(configPosts[0].patch ?? {}).length === 1 &&
    configPosts[0].patch?.chunkSize === '1200' &&
    configPosts[0].expected?.chunkSize === 900,
  JSON.stringify(configPosts),
)
check(
  'the form offers a reload so a draft cannot go stale',
  byTag(tree, 'button').some((node) => textOf(node) === '重新读取'),
)
check('the form reports the save', textOf(tree).includes('已保存'), textOf(tree).slice(0, 120))

const settingsBackButton = byTag(tree, 'button').find((node) => textOf(node) === '返回上一级')
check('the header button turns into a back control while settings are open', settingsBackButton !== undefined)
tree = await click(settingsBackButton)
tree = await settle()
check('back returns to the tab the user left', byClass(tree, 'kb-tabs').length === 1)

// The same form is also mounted on the bundle's own configuration page, which
// is where the Plugin Manager looks for a plugin's settings.
const bundleEntry = registrations.find((entry) => entry.slot === 'plugins.bundle.config')
check(
  'the settings form is registered on the bundle config slot',
  bundleEntry !== undefined && bundleEntry.opts.key === 'dsh-kb-layers',
  JSON.stringify(bundleEntry?.opts),
)

console.log(failures === 0 ? '\nall panel checks passed' : `\n${failures} panel check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1

