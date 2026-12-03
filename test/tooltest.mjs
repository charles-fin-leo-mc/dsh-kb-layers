/**
 * Tool-surface regression test.
 *
 * The four agent tools are the contract the model actually sees, and their
 * `execute` bodies are the only place two hard-won behaviours live:
 *
 *   - `kb_overview(doc_id, section_id)` must return that chapter's card, or the
 *     knowledge tree is a directory nobody can open.
 *   - `kb_read_source` must place its "next" cursor at the line where a long
 *     window was cut, not at the end of the requested window. The old cursor
 *     made the agent skip everything between the cut and the page end.
 *
 * Runs against a temporary library, so it touches nothing real.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createEngine } from '../lib/engine.js'
import { createStore } from '../lib/store.js'
import { registerTools } from '../lib/tools.js'
import { createWiki } from '../lib/wiki.js'
import { writeTextAtomic, writeJsonAtomic } from '../lib/util.js'

let failures = 0
function check(name, pass, detail = '') {
  if (pass) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const root = join(tmpdir(), `dsh-kb-layers-tool-${Math.random().toString(16).slice(2, 8)}`)
const kbId = 'kb-0011223344'
const docId = 'doc-0011223344'
const SESSION = 'sess-tool-test'

try {
  await rm(root, { recursive: true, force: true })
  await mkdir(root, { recursive: true })

  const store = createStore(root)
  await store.init()
  await store.createKb({ name: '测试库' })
  const created = (await store.listKbs())[0]
  const kb = created.id

  // A three-chapter document with real page markers, 40 body lines per page so
  // a small max_chars is guaranteed to cut mid-page.
  const filler = (tag) => Array.from({ length: 40 }, (_, i) => `${tag}-第 ${i + 1} 行：参数说明与限制条件`).join('\n')
  const markdown = [
    '<!-- page:1 -->',
    '# 第一章 概述',
    filler('甲'),
    '<!-- page:2 -->',
    '<!-- figures:2 -->',
    '# 第二章 模型',
    filler('乙'),
    '<!-- page:3 -->',
    '# 第三章 算例',
    filler('丙'),
  ].join('\n')
  await writeTextAtomic(store.extractedFile(kb, docId), markdown)

  const chunks = [
    { text: markdown.slice(0, 400), section: '第一章 概述', lineStart: 1, lineEnd: 40, pageStart: 1, pageEnd: 1 },
    { text: markdown.slice(400, 800), section: '第二章 模型', lineStart: 41, lineEnd: 80, pageStart: 2, pageEnd: 2 },
  ]
  const engine = createEngine()
  engine.indexDoc(kb, store.sqliteFile(kb), docId, chunks)
  // The chapter card is a separate index: it answers the colloquial question
  // the manual's own words never contain.
  engine.indexCards(kb, store.sqliteFile(kb), docId, [
    {
      sectionId: 's02',
      title: '第二章 模型',
      text: '卡片专用关键词乙组：超时退避与熔断阈值，取值 200ms。',
      pageStart: 2,
      pageEnd: 2,
      lineStart: 41,
    },
  ])

  await store.addDoc(kb, {
    docId,
    name: '测试手册.pdf',
    ext: 'pdf',
    bytes: markdown.length,
    pages: 3,
    lines: markdown.split('\n').length,
    chars: markdown.length,
    chunks: 2,
    status: 'ready',
    addedAt: Date.now(),
    headings: 3,
    tocSource: 'bookmark',
    scannedPages: 0,
    figures: 1,
    figurePages: [2],
  })
  await store.setMounts(SESSION, [kb])

  // Knowledge layer files, written the way the pipeline writes them.
  const treeDir = join(store.paths.wiki(kb), docId)
  await mkdir(join(treeDir, 'sections'), { recursive: true })
  const units = [
    { id: 's01', title: '第一章 概述', level: 1, anchor: 'P1', chars: 900, status: 'done' },
    { id: 's02', title: '第二章 模型', level: 1, anchor: 'P2', chars: 900, status: 'done' },
    { id: 's03', title: '第三章 算例', level: 1, anchor: 'P3', chars: 900, status: 'done' },
  ]
  await writeJsonAtomic(join(treeDir, 'tree.json'), { version: 2, docId, model: 'test/model', chunks: 3, units })
  await writeTextAtomic(join(treeDir, 'sections', 's02.md'), '- 卡片专用关键词乙组：超时退避与熔断阈值 [P2]\n')
  await writeTextAtomic(store.summaryFile(kb, docId), '## 一句话定位\n这是一份测试手册的导读卡。\n')

  // A fake ctx that captures the registered tool definitions.
  const defs = new Map()
  const ctx = {
    get: () => undefined,
    tools: {
      register(def, options) {
        defs.set(def.name, def)
        return () => {}
      },
    },
  }
  const wiki = createWiki({ ctx, config: { summaryEnabled: false }, store, logger: console })
  const enqueued = []
  const pipeline = {
    enqueue(kbId, docId, options = {}) {
      enqueued.push({ kbId, docId, reason: options.reason ?? 'upload' })
      return true
    },
  }
  const tools = registerTools({
    ctx,
    store,
    engine,
    wiki,
    pipeline,
    python: { run: async () => ({}) },
    logger: console,
  })

  const exec = { agent: { id: SESSION } }
  const call = async (name, args) => {
    const def = defs.get(name)
    if (def === undefined) throw new Error(`tool ${name} was not registered`)
    const value = await def.execute(args, exec)
    return String(value?.text ?? '')
  }

  check('four tools registered', defs.size === 4, [...defs.keys()].join(','))

  // ---- kb_overview: tree + one chapter card ----
  const overview = await call('kb_overview', { doc_id: docId })
  check('overview lists the chapter tree', overview.includes('s01') && overview.includes('s03'), overview.slice(0, 200))
  check('overview shows the overview card', overview.includes('这是一份测试手册的导读卡'))
  check('overview mentions the page anchor', overview.includes('P2'))

  const section = await call('kb_overview', { doc_id: docId, section_id: 's02' })
  check('section_id returns that chapter card', section.includes('超时退避与熔断阈值'), section.slice(0, 200))
  check('section card carries its own title', section.includes('第二章 模型'))

  // A bad section id must throw with the valid ids listed, not return silence:
  // an agent that gets an empty answer will conclude the chapter is empty.
  let missing = ''
  try {
    missing = await call('kb_overview', { doc_id: docId, section_id: 's99' })
  } catch (error) {
    missing = String(error?.message ?? error)
  }
  check('unknown section_id names the valid ids', missing.includes('s01') && missing.includes('s03'), missing)

  // ---- kb_search: section id, figure hint, card hits, per-doc cap ----
  const search = await call('kb_search', { query: '第二章' })
  check('search names the chapter id', search.includes('section_id=s02'), search.slice(0, 360))
  check('search warns when the hit page carries a diagram', search.includes('该页含图'), search.slice(0, 360))
  check('search reports its strict match mode', search.includes('match="AND"'), search.slice(0, 140))

  const cardSearch = await call('kb_search', { query: '卡片专用关键词' })
  check(
    'card-only matches surface as chapter cards',
    cardSearch.includes('kind=chapter-card') && cardSearch.includes('section_id=s02'),
    cardSearch.slice(0, 360),
  )

  const bulkId = 'doc-99aa88bb77'
  await writeTextAtomic(store.extractedFile(kb, bulkId), '<!-- page:1 -->\n# 霸榜文档\n霸榜关键词。\n')
  engine.indexDoc(
    kb,
    store.sqliteFile(kb),
    bulkId,
    Array.from({ length: 5 }, (_, index) => ({
      text: `霸榜关键词 第 ${index + 1} 段`,
      section: '霸榜文档',
      lineStart: index + 1,
      lineEnd: index + 1,
      pageStart: 1,
      pageEnd: 1,
    })),
  )
  await store.addDoc(kb, {
    docId: bulkId,
    name: '大手册.pdf',
    ext: 'pdf',
    bytes: 100,
    pages: 1,
    lines: 5,
    chars: 20,
    chunks: 5,
    status: 'ready',
    addedAt: Date.now(),
  })
  const countBulk = (text) => (text.match(new RegExp(`doc_id=${bulkId}`, 'g')) ?? []).length
  const capped = await call('kb_search', { query: '霸榜关键词', limit: 8 })
  check('default max_per_doc keeps one manual to 3 hits', countBulk(capped) === 3, `${countBulk(capped)} hits`)
  const oneEach = await call('kb_search', { query: '霸榜关键词', limit: 8, max_per_doc: 1 })
  check('max_per_doc can be tightened', countBulk(oneEach) === 1, `${countBulk(oneEach)} hits`)

  // ---- kb_read_source: the truncation cursor ----
  const first = await call('kb_read_source', { doc_id: docId, page_start: 1, max_chars: 400 })
  const nextMatch = /下一段 line_start=(\d+)/.exec(first)
  check('truncated read reports a next cursor', nextMatch !== null, first.slice(0, 300))
  const next = nextMatch === null ? 0 : Number(nextMatch[1])
  const lineCount = markdown.split('\n').length
  const windowEnd = Math.min(lineCount, 81) // page 1 spans marker 1 .. page-2 marker
  check('cursor is not the end of the requested window', next < windowEnd, `next=${next} windowEnd=${windowEnd}`)

  // The line the cursor points at must be the one the body stopped on (the
  // partially shown line), so nothing between cut and window end is skipped.
  const bodyLines = first.split('--- 原文 ---\n')[1]?.split('\n…（本次返回在此截断')[0]?.split('\n') ?? []
  const lastShown = bodyLines[bodyLines.length - 1] ?? ''
  const docLines = markdown.split('\n')
  check(
    'cursor points at the line the cut landed on',
    (docLines[next - 1] ?? '').trim().startsWith(lastShown.trim()),
    `lastShown=${JSON.stringify(lastShown)} line${next}=${JSON.stringify(docLines[next - 1])}`,
  )

  // Walking forward from that cursor must reach the end without a gap.
  const second = await call('kb_read_source', { doc_id: docId, line_start: next, max_chars: 8000 })
  check('resuming from the cursor continues the same text', second.includes('甲-第'), second.slice(0, 200))
  check('the first truncated read did not lose the tail of page 1', second.includes('甲-第 40 行'))

  // ---- the figure signal must reach the agent, not only the file ----
  const pageTwo = await call('kb_read_source', { doc_id: docId, page_start: 2, max_chars: 8000 })
  check('a page with a diagram is announced', pageTwo.includes('含图') && pageTwo.includes('P2'), pageTwo.slice(0, 320))
  check('the announcement names the render tool', pageTwo.includes('kb_inspect_raw'))

  // A window that starts *below* `<!-- page:N -->` (and below its figures
  // marker) used to start with pageCursor=0 and silently drop the signal.
  // Lines: 43 = page:2, 44 = figures:2, 45 = heading, 46 = body.
  const midPage = await call('kb_read_source', { doc_id: docId, line_start: 46, line_end: 60, max_chars: 8000 })
  check(
    'a mid-page window still reports its page diagram',
    midPage.includes('含图') && midPage.includes('P2'),
    midPage.slice(0, 320),
  )

  // ---- Word/PowerPoint pictures: markers on disk, paths in the tool ----
  const docxId = 'doc-5566778899'
  await writeTextAtomic(
    store.extractedFile(kb, docxId),
    `# 第一章 测试\n\n正文提到如图 1.1 所示。\n\n<!-- image:${docxId}-img01.png -->\n\n图 1.1 系统架构\n`,
  )
  await store.addDoc(kb, {
    docId: docxId,
    name: '带图的方案.docx',
    ext: 'docx',
    bytes: 1000,
    pages: 1,
    lines: 6,
    chars: 40,
    chunks: 1,
    status: 'ready',
    addedAt: Date.now(),
    images: 1,
  })
  const cacheDir = store.paths.cache(kb)
  await mkdir(cacheDir, { recursive: true })
  await writeFile(join(cacheDir, `${docxId}-img01.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const images = await call('kb_inspect_raw', { doc_id: docxId })
  check('docx pictures are listed as files', images.includes(`${docxId}-img01.png`), images.slice(0, 320))
  check('the listing tells the agent to use read_image', images.includes('read_image'), images.slice(0, 200))

  // A .doc that went through the Word/WPS conversion behaves exactly like a
  // .docx here; one that fell back to the direct reader must say why its
  // pictures are missing instead of pretending there are none.
  const docPicId = 'doc-aabbccdd11'
  await writeTextAtomic(store.extractedFile(kb, docPicId), `# 第一章 测试\n\n<!-- image:${docPicId}-img01.png -->\n\n图 1.1\n`)
  await store.addDoc(kb, {
    docId: docPicId,
    name: '带图的旧规范.doc',
    ext: 'doc',
    bytes: 2000,
    pages: 1,
    lines: 4,
    chars: 20,
    chunks: 1,
    status: 'ready',
    addedAt: Date.now(),
    images: 1,
    pictures: 0,
  })
  const converted = await call('kb_inspect_raw', { doc_id: docPicId })
  check('converted .doc lists its exported picture', converted.includes(`${docPicId}-img01.png`), converted.slice(0, 320))

  const fallbackId = 'doc-aabbccdd22'
  await writeTextAtomic(store.extractedFile(kb, fallbackId), '# 第一章 测试\n\n只有文字，图片没导出。\n')
  await store.addDoc(kb, {
    docId: fallbackId,
    name: '没转换的旧规范.doc',
    ext: 'doc',
    bytes: 2000,
    pages: 1,
    lines: 2,
    chars: 20,
    chunks: 1,
    status: 'ready',
    addedAt: Date.now(),
    images: 0,
    pictures: 3,
  })
  const fallback = await call('kb_inspect_raw', { doc_id: fallbackId })
  check('unconverted .doc explains the missing pictures', fallback.includes('3 处图片') && fallback.includes('.docx'), fallback.slice(0, 260))

  // ---- a deferred summary is started by the agent's first deep read ----
  const lazyDocId = 'doc-deadbeef01'
  await writeTextAtomic(store.extractedFile(kb, lazyDocId), '<!-- page:1 -->\n# 延后摘要\n正文内容，足够精读。\n')
  await store.addDoc(kb, {
    docId: lazyDocId,
    name: '批量导入手册.pdf',
    ext: 'pdf',
    bytes: 100,
    pages: 1,
    lines: 3,
    chars: 20,
    chunks: 1,
    status: 'searchable',
    summaryPending: true,
    addedAt: Date.now(),
  })
  const lazyDefs = new Map()
  const lazyCtx = {
    get: () => undefined,
    tools: {
      register(def) {
        lazyDefs.set(def.name, def)
        return () => {}
      },
    },
  }
  const lazyWiki = createWiki({
    ctx: lazyCtx,
    config: { summaryEnabled: true, summaryProvider: 'test', summaryModel: 'fake' },
    store,
    logger: console,
  })
  registerTools({
    ctx: lazyCtx,
    store,
    engine,
    wiki: lazyWiki,
    pipeline,
    python: { run: async () => ({}) },
    logger: console,
  })
  const lazyRead = await (async () => {
    const value = await lazyDefs.get('kb_read_source').execute({ doc_id: lazyDocId, line_start: 1 }, exec)
    return String(value?.text ?? '')
  })()
  check(
    'the first deep read enqueues the deferred summary',
    enqueued.some((entry) => entry.docId === lazyDocId && entry.reason === 'summary'),
    JSON.stringify(enqueued),
  )
  check('the read tells the agent the summary was triggered', lazyRead.includes('批量上传'), lazyRead.slice(0, 320))
  check(
    'the deferred flag is cleared before enqueueing',
    (await store.getDoc(kb, lazyDocId)).doc.summaryPending !== true,
  )

  // Close the database before deleting the tree: Windows keeps the WAL/shm
  // handles open and the unlink fails with EBUSY. The delete route does the same.
  engine.close(kb)
  engine.closeAll()
  await store.deleteKb(kb)
  tools.dispose()
} catch (error) {
  failures += 1
  console.error('UNCAUGHT', error)
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {})
}

console.log(failures === 0 ? '\nall tool checks passed' : `\n${failures} tool check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1

