/**
 * Regression harness for the Client-half context proxy.
 *
 * The Host's `ReflectService.handler.get` throws
 *   cannot get property "<name>" without inject
 * for any service property the plugin did not declare. A throw raised while a
 * component renders blanks the panel, so this harness rebuilds that proxy with
 * the same traps and drives the real client.js through it.
 *
 *   node ctxguard.mjs nolocale   # inject ignored: no locale, no layout
 *   node ctxguard.mjs locale     # both services present
 */
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const MODE = process.argv[2] === 'locale' ? 'locale' : process.argv[2] === 'get' ? 'get' : 'nolocale'
const SRC = process.env.CLIENT_SRC ?? fileURLToPath(new URL('../client.js', import.meta.url))
const code = fs.readFileSync(SRC, 'utf8')

// ---------------------------------------------------------------- the guard --
// Mirrors ReflectService.handler.get: symbols, "then", numeric strings and
// underscore-prefixed keys bypass the check; a property that exists on the
// target is served; anything else throws.
const SPECIAL = ['prototype', 'then']
function isSpecialProperty(prop) {
  return typeof prop === 'symbol' || SPECIAL.includes(prop) || parseInt(prop).toString() === prop || prop.startsWith('_')
}
function guard(target, label) {
  return new Proxy(target, {
    get(t, prop) {
      if (isSpecialProperty(prop)) return Reflect.get(t, prop)
      if (Reflect.has(t, prop)) return Reflect.get(t, prop)
      const error = new Error(`cannot get property "${String(prop)}" without inject`)
      error.guardTarget = label
      throw error
    },
  })
}

// ------------------------------------------------------------- fake React ----
const effects = []
const fakeReact = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.length > 0 ? children : (props?.children ?? null) },
  }),
  Component: class Component {
    constructor(props) {
      this.props = props ?? {}
      this.state = {}
    }
    setState() {}
  },
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (init) => ({ current: init }),
  useEffect: (fn) => {
    effects.push(fn)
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
}
globalThis.document = {
  createElement: () => ({ setAttribute() {}, remove() {}, textContent: '', style: {} }),
  head: { appendChild() {} },
}
globalThis.fetch = () => new Promise(() => {})
Object.defineProperty(globalThis, 'navigator', {
  value: { language: MODE === 'nolocale' ? 'en-US' : 'zh-CN' },
  configurable: true,
  writable: true,
})

vm.runInThisContext(code, { filename: 'client.js' })
if (plugin === null) throw new Error('client.js did not call __ModuleLoader__.load')

// ------------------------------------------------------------- the contexts --
const selectPanelCalls = []
const localeSnapshot = { id: 'zh-CN' }
const localeService = {
  getLocale: () => localeSnapshot,
  subscribe: () => () => {},
}
const layoutService = { selectPanel: (id) => selectPanelCalls.push(id) }

const registrations = []
function makeCtx(withServices) {
  const base = {
    slots: {
      inject: (name, callback) => {
        const effect = callback()
        registrations.push({ name, effect })
        return () => {}
      },
      register: (opts, component) => {
        registrations.push({ slot: opts.name, opts, component })
        return () => {}
      },
    },
    effect: (fn) => {
      effects.push(fn)
      return () => {}
    },
  }
  if (MODE === 'get') {
    // Models the real shell: the plugin injected only `slots`, so locale and
    // layout are absent as properties, but the context still resolves them.
    const services = { locale: localeService, layout: layoutService, slots: base.slots }
    base.get = (name, strict) => {
      const value = services[name]
      if (value === undefined && strict !== false) throw new Error(`service "${name}" not found`)
      return value
    }
  }
  if (withServices) {
    base.locale = localeService
    base.layout = layoutService
  }
  return guard(base, MODE)
}

const results = []
function check(name, fn) {
  try {
    const value = fn()
    results.push({ name, ok: true, value })
  } catch (error) {
    results.push({ name, ok: false, error: `${error?.message ?? error}` })
  }
}

const ctx = makeCtx(MODE === 'locale')
check('apply()', () => {
  plugin.apply(ctx)
  return 'applied'
})

check('inject declaration', () => JSON.stringify(plugin.inject ?? null))

const rail = registrations.find((r) => r.slot === 'sidebar.panellist')
check('rail label()', () => String(rail?.opts?.label?.() ?? ''))

for (const entry of registrations) {
  if (typeof entry.component !== 'function') continue
  check(`render ${entry.slot}`, () => {
    const tree = entry.component({})
    return tree === null || tree === undefined ? 'null' : 'tree'
  })
}

// Effects are where the original throw lived: useLocaleTick reads ctx.locale.
check('effects', () => {
  let ran = 0
  for (const fn of effects) {
    fn()
    ran += 1
  }
  return `${ran} effects`
})

// The "manage" button jumps to the panel through ctx.layout.
check('layout.selectPanel', () => {
  const dock = registrations.find((r) => r.slot === 'conversation.input.dock')
  const tree = dock?.component?.({})
  return tree === undefined ? 'no tree' : 'dock rendered'
})

const failed = results.filter((r) => !r.ok)
console.log(`mode=${MODE}`)
for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? ' -> ' + r.value : ' -> ' + r.error}`)
console.log(`selectPanel calls: ${JSON.stringify(selectPanelCalls)}`)
console.log(failed.length === 0 ? 'RESULT ok' : `RESULT ${failed.length} failed`)
process.exit(failed.length === 0 ? 0 : 1)
