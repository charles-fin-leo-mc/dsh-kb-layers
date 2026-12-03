/**
 * Route-surface regression test.
 *
 * The HTTP routes are the only channel the panel has, and four behaviours are
 * easy to break while the UI still renders:
 *
 *   - deleting a document must remove `wiki/<docId>/` (tree + cards), not just
 *     the extracted text;
 *   - `/kb/wiki` must return the map only — the `summaries` field was dead
 *     weight that read every document on each refresh;
 *   - the retrieval tester must return the same hits `kb_search` does;
 *   - a deferred batch summary must be queued by `/kb/doc/finish`, while a
 *     document that is already building is not queued twice.
 *
 * Runs against a temporary library; no Harness services are involved.
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createEngine } from '../lib/engine.js'
import { createRoutes } from '../lib/routes.js'
import { createStore } from '../lib/store.js'
import { createWiki } from '../lib/wiki.js'
import { writeJsonAtomic, writeTextAtomic } from '../lib/util.js'

let failures = 0
function check(name, pass, detail = '') {
  if (pass) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const root = join(tmpdir(), `dsh-kb-layers-route-${Math.random().toString(16).slice(2, 8)}`)
const DOC = 'doc-0011223344'
const PENDING = 'doc-aabbccdd11'

function makeRes() {
  const chunks = []
  return {
    status: 0,
    headers: {},
    headersSent: false,
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
      this.headersSent = true
    },
    end(value) {
      if (value !== undefined && value !== null) chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(String(value)))
      this.body = Buffer.concat(chunks)
    },
    destroy() {},
    on() {},
  }
}

async function call(handler, method, url, payload) {
  const body = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]
  const req = Readable.from(body)
  req.method = method
  req.url = url
  req.headers = {}
  const res = makeRes()
  await handler(req, res)
  let json = null
  if (String(res.headers['content-type'] ?? '').includes('application/json')) {
    try {
      json = JSON.parse(res.body.toString('utf8'))
    } catch {
      json = null
    }
  }
  return { status: res.status, json, res }
}

try {
  await rm(root, { recursive: true, force: true })
  await mkdir(root, { recursive: true })
  const store = createStore(root)
  await store.init()
  await store.createKb({ name: '路由测试库' })
  const kb = (await store.listKbs())[0].id

  const markdown = '<!-- page:1 -->\n# 第一章 总则\n超时重试计算采用指数退避策略。\n'
  await writeTextAtomic(store.extractedFile(kb, DOC), markdown)
  await mkdir(join(store.paths.wiki(kb), DOC, 'sections'), { recursive: true })
  await writeJsonAtomic(join(store.paths.wiki(kb), DOC, 'tree.json'), {
    version: 2,
    docId: DOC,
    model: 'test/model',
    chunks: 1,
    units: [{ id: 's01', title: '第一章 总则', level: 1, anchor: 'P1', lineStart: 1, chars: 20, status: 'done' }],
  })
  await writeTextAtomic(join(store.paths.wiki(kb), DOC, 'sections', 's01.md'), '- 超时重试用指数退避策略 [P1]\n')
  await store.addDoc(kb, {
    docId: DOC,
    name: '路由手册.pdf',
    ext: 'pdf',
    bytes: markdown.length,
    storedName: `${DOC}__路由手册.pdf`,
    pages: 1,
    lines: 3,
    chunks: 1,
    status: 'ready',
    addedAt: Date.now(),
    summarySegments: 1,
    figurePages: [1],
  })

  const engine = createEngine()
  engine.indexDoc(kb, store.sqliteFile(kb), DOC, [
    { text: markdown.split('\n').slice(2).join('\n'), section: '第一章 总则', lineStart: 3, lineEnd: 3, pageStart: 1, pageEnd: 1 },
  ])
  engine.indexCards(kb, store.sqliteFile(kb), DOC, [
    { sectionId: 's01', title: '第一章 总则', text: '- 超时重试用指数退避策略 [P1]', pageStart: 1, pageEnd: 1, lineStart: 1 },
  ])

  const enqueued = []
  const pipeline = {
    pending: 0,
    cancel() {},
    cancelKb() {},
    enqueue(kbId, docId, options = {}) {
      enqueued.push({ kbId, docId, reason: options.reason ?? 'upload' })
      return true
    },
    async recover() {},
    async idle() {},
  }
  const hub = { broadcast() {}, attach() {}, closeAll() {} }
  const rendered = []
  const python = {
    async status() {
      return { available: true, timeoutSec: 60 }
    },
    async run(kind, src, out, extra) {
      rendered.push({ kind, extra })
      // A one-pixel PNG is enough: the route reads the cache file back.
      await writeFile(
        out,
        Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f6d0000000049454e44ae426082', 'hex'),
      )
      return { page: Number(extra) || 1, pages: 10 }
    },
  }
  // A fake config editor: the settings route must write through it, and only
// through it — never by rewriting the profile's YAML by hand.
const configWrites = []
const configRow = { id: 'include:dsh-kb-layers', name: 'dsh-kb-layers', patchId: 'dsh-kb-layers' }
const ctx = {
  get(name) {
    if (name !== 'configEditor') return undefined
    return {
      entries: () => [configRow],
      async edit(row, mutate) {
        configWrites.push({ row: row.name, next: mutate({ summaryEnabled: true, chunkSize: 900, root: '' }) })
      },
    }
  },
}
  const wiki = createWiki({ ctx, config: { summaryEnabled: true }, store, logger: console })
  await wiki.rebuildIndex(kb)

  const handler = createRoutes({
    store,
    engine,
    wiki,
    hub,
    pipeline,
    python,
    config: { maxUploadMb: 1 },
    logger: console,
    ctx,
  })

  // ---- /kb/health: version must come from the manifest, not a literal ----
  const healthRes = await call(handler, 'GET', '/kb/health')
  const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  check(
    '/kb/health reports the installed version, not a hard-coded one',
    healthRes.status === 200 && healthRes.json?.version === pkgVersion,
    JSON.stringify({ reported: healthRes.json?.version, package: pkgVersion }),
  )

  // ---- /kb/wiki: map only ----
  const wikiRes = await call(handler, 'GET', `/kb/wiki?kbId=${kb}`)
  check('/kb/wiki answers', wikiRes.status === 200 && typeof wikiRes.json?.index === 'string', JSON.stringify(wikiRes.json))
  check('/kb/wiki returns no per-document summaries', wikiRes.json?.summaries === undefined, Object.keys(wikiRes.json ?? {}).join(','))

  // ---- /kb/search: same merge as the tool, with section id and figure hint ----
  const searchRes = await call(handler, 'GET', `/kb/search?kbId=${kb}&q=${encodeURIComponent('超时重试')}`)
  check('/kb/search answers', searchRes.status === 200, JSON.stringify(searchRes.json))
  check(
    '/kb/search returns the section id and figure flag',
    searchRes.json?.hits?.[0]?.sectionId === 's01' && searchRes.json?.hits?.[0]?.figure === true,
    JSON.stringify(searchRes.json?.hits?.[0]),
  )

  // ---- PDF page rendering: a bad `page` is clamped, not passed through ----
  const imageRes = await call(handler, 'GET', `/kb/doc/image?kbId=${kb}&docId=${DOC}&page=abc`)
  check('/kb/doc/image clamps a NaN page to 1', imageRes.status === 200 && rendered.at(-1)?.extra === '1', JSON.stringify(rendered))
  const hugeRes = await call(handler, 'GET', `/kb/doc/image?kbId=${kb}&docId=${DOC}&page=99999`)
  check('/kb/doc/image clamps a huge page to 5000', hugeRes.status === 200 && rendered.at(-1)?.extra === '5000', JSON.stringify(rendered.at(-1)))

  // ---- deferred summary: /kb/doc/finish queues it ----
  await writeTextAtomic(store.extractedFile(kb, PENDING), markdown)
  await store.addDoc(kb, {
    docId: PENDING,
    name: '批量手册.pdf',
    ext: 'pdf',
    bytes: markdown.length,
    storedName: `${PENDING}__批量手册.pdf`,
    pages: 1,
    lines: 3,
    chunks: 1,
    status: 'searchable',
    summaryPending: true,
    addedAt: Date.now(),
  })
  const finish = await call(handler, 'POST', '/kb/doc/finish', { kbId: kb })
  check(
    '/kb/doc/finish queues the deferred summary',
    finish.status === 200 && finish.json?.queued === 1 && enqueued.some((entry) => entry.docId === PENDING && entry.reason === 'summary'),
    JSON.stringify({ body: finish.json, enqueued }),
  )
  check(
    '/kb/doc/finish skips already-finished documents',
    enqueued.filter((entry) => entry.docId === DOC).length === 0,
    JSON.stringify(enqueued),
  )

  // ---- doc/delete removes the chapter tree, not only the text ----
  const before = await stat(store.docWikiDir(kb, DOC)).then(() => true, () => false)
  const del = await call(handler, 'POST', '/kb/doc/delete', { kbId: kb, docId: DOC })
  const after = await stat(store.docWikiDir(kb, DOC)).then(() => true, () => false)
  check(
    'deleting a document removes its chapter tree directory',
    del.status === 200 && before === true && after === false,
    JSON.stringify({ status: del.status, before, after }),
  )
  check('deleting a document removes its record', (await store.getDoc(kb, DOC)) === null)

  // The extracted file is gone too, and the remaining pending doc is untouched.
  check('deleting a document removes its extracted text', (await stat(store.extractedFile(kb, DOC)).then(() => true, () => false)) === false)
  check('the other document is untouched', (await store.getDoc(kb, PENDING)) !== null)

  // ---- /kb/config: the settings form is Host-declared, and writes go through
  // the config editor rather than by rewriting the profile's YAML ----
  const cfg = await call(handler, 'GET', '/kb/config')
  check('/kb/config answers', cfg.status === 200 && Array.isArray(cfg.json?.fields), JSON.stringify(cfg.json))
  check('/kb/config reports the row as writable', cfg.json?.writable === true, JSON.stringify(cfg.json?.writable))
  check(
    '/kb/config falls back to the schema defaults for keys the row omits',
    cfg.json?.values?.chunkSize === 900 && cfg.json?.values?.summarySectionChars === 24000 && cfg.json?.values?.guidance === true,
    JSON.stringify(cfg.json?.values),
  )

  const badKey = await call(handler, 'POST', '/kb/config', { patch: { nope: 1 } })
  check(
    '/kb/config rejects an unknown key',
    badKey.status === 400 && String(badKey.json?.error ?? '').includes('未知配置项'),
    JSON.stringify(badKey.json),
  )

  const outOfRange = await call(handler, 'POST', '/kb/config', { patch: { chunkSize: 999999 } })
  check(
    '/kb/config rejects an out-of-range number',
    outOfRange.status === 400 && String(outOfRange.json?.error ?? '').includes('chunkSize'),
    JSON.stringify(outOfRange.json),
  )

  const emptyPatch = await call(handler, 'POST', '/kb/config', { patch: {} })
  check('/kb/config rejects an empty patch', emptyPatch.status === 400, JSON.stringify(emptyPatch.json))

  const stale = await call(handler, 'POST', '/kb/config', { patch: { chunkSize: 1200 }, expected: { chunkSize: 300 } })
  check(
    '/kb/config refuses a stale draft instead of overwriting it',
    stale.status === 409 && Array.isArray(stale.json?.stale) && stale.json.stale.includes('chunkSize'),
    JSON.stringify(stale.json),
  )
  check('/kb/config leaves the row alone after a conflict', configWrites.length === 0, JSON.stringify(configWrites))

  const saved = await call(handler, 'POST', '/kb/config', {
    patch: { chunkSize: 1200, guidance: false },
    expected: { chunkSize: 900, guidance: true },
  })
  check(
    '/kb/config writes when the draft still matches the row',
    saved.status === 200 &&
      configWrites.length === 1 &&
      configWrites[0].next.chunkSize === 1200 &&
      configWrites[0].next.guidance === false,
    JSON.stringify({ status: saved.status, configWrites }),
  )
  check(
    '/kb/config keeps the keys it did not touch',
    configWrites[0]?.next?.summaryEnabled === true && configWrites[0]?.next?.root === '',
    JSON.stringify(configWrites[0]),
  )
  check('/kb/config says a reload follows the write', saved.json?.restart === true, JSON.stringify(saved.json))

  engine.closeAll()
  await store.deleteKb(kb)
} catch (error) {
  failures += 1
  console.error('UNCAUGHT', error)
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {})
}

console.log(failures === 0 ? '\nall route checks passed' : `\n${failures} route check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
