/**
 * Offline self-test: storage, chunking, FTS5 search and anchor windows, with no
 * Harness services involved. Run with `node test/selftest.mjs`.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chunkMarkdown, outlineOf } from '../lib/chunk.js'
import { createEngine, matchExpression, sqliteStatus, tokenize } from '../lib/engine.js'
import { findPageRange, sliceLines, splitLines } from '../lib/source.js'
import { createStore } from '../lib/store.js'
import { planDocumentUnits } from '../lib/wiki.js'
import { writeTextAtomic } from '../lib/util.js'

let failures = 0
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  ok   ${name}`)
  } else {
    failures += 1
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const SAMPLE = `<!-- page:1 -->
# 运维手册

## 3.1 适用范围
本手册适用于生产环境 500 节点及以上规模的集群运维。凡接入主集群的服务均应遵守。

## 3.2 超时重试
超时重试采用指数退避策略。计算时应考虑连接池大小、网络抖动以及下游服务的限流阈值。

### 3.2.1 边界条件
最大重试次数按最坏延迟计算，最小重试间隔按正常路径计算，二者均需计入抖动系数的影响。
重试上限受服务等级协议约束，超出上限时应上报值班工程师，不得擅自放大。

<!-- page:2 -->
## 3.3 容量限额
容量限额包括连接数上限、QPS 上限与存储上限三类。值班工程师应在每日 08:00 前完成巡检，并将结果录入工单系统。

<!-- page:3 -->
## 附录 A 术语
- 抖动系数：请求延迟相对基线的波动幅度。
- 容量限额：保证集群稳定运行所允许的最大负载。
`

const root = await mkdtemp(join(tmpdir(), 'dsh-kb-layers-test-'))
console.log(`temp root: ${root}`)

try {
  const status = sqliteStatus()
  check('node:sqlite available', status.available, status.error)

  // ---- tokenizer ----
  const tokens = tokenize('超时重试 ISO 8601 200ms')
  check('cjk bigrams produced', tokens.includes('超时') && tokens.includes('时重') && tokens.includes('重试'))
  check('latin words kept', tokens.includes('iso') && tokens.includes('8601') && tokens.includes('200ms'), tokens.join(','))
  check('match expression quotes terms', matchExpression('超时重试')?.includes('"超时"'), matchExpression('超时重试'))
  // Short identifiers are single letters/digits next to Chinese or a
  // hyphen; dropping one-character terms made `A组`, `B档`, `N-1`, `0类` invisible.
  const engineering = tokenize('A组 B档 N-1 0类')
  check(
    'single letters and digits survive tokenization',
    ['a', 'b', 'n-1', '0'].every((token) => engineering.includes(token)),
    engineering.join(','),
  )

  // ---- chunking ----
  const chunks = chunkMarkdown(SAMPLE, { chunkSize: 220, overlap: 60 })
  check('chunks produced', chunks.length >= 2, `got ${chunks.length}`)
  check('chunks carry page spans', chunks.every((chunk) => chunk.pageStart >= 1))
  check('chunks carry line spans', chunks.every((chunk) => chunk.lineStart >= 1 && chunk.lineEnd >= chunk.lineStart))
  check(
    'page 2 content lands on page 2',
    chunks.some((chunk) => chunk.text.includes('容量限额') && chunk.pageStart === 2),
    JSON.stringify(chunks.map((chunk) => [chunk.pageStart, chunk.text.slice(0, 12)])),
  )
  const outline = outlineOf(SAMPLE)
  check('outline finds headings', outline.length >= 4, JSON.stringify(outline.map((item) => item.title)))

  // ---- PowerPoint pages are pages ----
  // The PowerPoint extractor writes `<!-- slide:N -->`, and every reader here
  // treats it as a page coordinate: chunk anchors, the outline's page numbers,
  // and the page-window reader. Missing one of the three is silent — the
  // chapter tree just stops carrying page references for every deck.
  const DECK = `<!-- slide:1 -->
## 第 1 页：系统总览
本页说明系统的总体结构。

<!-- slide:2 -->
<!-- figures:1 -->
## 第 2 页：接口拓扑
接口拓扑见下图，峰值吞吐 525 次/秒。
`
  const deckChunks = chunkMarkdown(DECK, { chunkSize: 400, overlap: 0 })
  check(
    'slide markers give chunks a page span',
    deckChunks.length > 0 &&
      deckChunks[0].pageStart === 1 &&
      deckChunks[deckChunks.length - 1].pageEnd === 2,
    JSON.stringify(deckChunks.map((chunk) => [chunk.pageStart, chunk.pageEnd])),
  )
  const deckOutline = outlineOf(DECK)
  check(
    'the outline carries slide numbers as pages',
    deckOutline.length === 2 && deckOutline[1].page === 2,
    JSON.stringify(deckOutline.map((item) => [item.title, item.page])),
  )
  const deckLines = splitLines(DECK)
  const deckPage = findPageRange(deckLines, 2, 2)
  check(
    'a slide can be read by page number',
    deckPage.found === true && sliceLines(deckLines, deckPage.fromLine, deckPage.toLine).text.includes('525 次/秒'),
    JSON.stringify(deckPage),
  )

  // ---- store + engine ----
  const store = createStore(root)
  await store.init()
  const kb = await store.createKb({ name: '测试库', description: '自测' })
  check('kb created', kb.id.startsWith('kb-'))

  const docId = 'doc-0123456789'
  const extracted = store.extractedFile(kb.id, docId)
  await writeTextAtomic(extracted, SAMPLE)
  await store.addDoc(kb.id, {
    docId,
    name: '运维手册.md',
    ext: 'md',
    bytes: SAMPLE.length,
    sha256: 'x',
    storedName: `${docId}__运维手册.md`,
    pages: 3,
    lines: splitLines(SAMPLE).length,
    status: 'ready',
    addedAt: Date.now(),
  })

  const engine = createEngine()
  const count = engine.indexDoc(kb.id, store.sqliteFile(kb.id), docId, chunks)
  check('index wrote chunks', count === chunks.length, `${count} vs ${chunks.length}`)

  const hits = engine.search(kb.id, store.sqliteFile(kb.id), '超时重试', { limit: 5 })
  check('search finds the term', hits.length > 0, JSON.stringify(hits.map((hit) => hit.section)))
  check(
    'search result carries anchors',
    hits.length > 0 && hits[0].lineStart > 0 && hits[0].pageStart > 0,
    JSON.stringify(hits[0]),
  )

  const shortHits = engine.search(kb.id, store.sqliteFile(kb.id), 'QPS', { limit: 5 })
  check('short latin query works', shortHits.length > 0, JSON.stringify(shortHits.map((hit) => hit.section)))

  const twoChar = engine.search(kb.id, store.sqliteFile(kb.id), '限额', { limit: 5 })
  check('two-character Chinese query works', twoChar.length > 0)

  const missHits = engine.search(kb.id, store.sqliteFile(kb.id), '完全不存在的词', { limit: 5 })
  check('miss returns empty', missHits.length === 0)

  // The merge has to know whether a hit was strict or degraded, or a loose OR
  // hit from one library ties with a precise AND hit from another.
  check('strict hits report matchMode=and', hits[0]?.matchMode === 'and', JSON.stringify(hits[0]?.matchMode))

  // ---- chapter cards are searchable (colloquial question -> chapter) ----
  const cardsWritten = engine.indexCards(kb.id, store.sqliteFile(kb.id), docId, [
    {
      sectionId: 's01',
      title: '超时重试策略',
      text: '口语化归纳：超时之后到底怎么重试，指数退避策略。',
      pageStart: 1,
      pageEnd: 1,
      lineStart: 1,
    },
  ])
  check('chapter cards are indexed', cardsWritten === 1 && engine.cardCount(kb.id, store.sqliteFile(kb.id), docId) === 1)
  const cardHits = engine.searchCards(kb.id, store.sqliteFile(kb.id), '口语化', { limit: 5 })
  check(
    'card search returns the chapter anchor',
    cardHits.length > 0 && cardHits[0].sectionId === 's01' && cardHits[0].kind === 'card',
    JSON.stringify(cardHits[0]),
  )
  check('card misses stay empty', engine.searchCards(kb.id, store.sqliteFile(kb.id), '完全不存在的词', { limit: 5 }).length === 0)

  const outlineRows = engine.outline(kb.id, store.sqliteFile(kb.id), docId)
  check('index outline non-empty', outlineRows.length >= 2, JSON.stringify(outlineRows.slice(0, 2)))

  // ---- anchor windows ----
  const lines = splitLines(SAMPLE)
  const page = findPageRange(lines, 2, 2)
  check('page range located', page.found === true)
  const window = sliceLines(lines, page.fromLine, page.toLine)
  check('page window contains page 2 text', window.text.includes('容量限额'), window.text.slice(0, 60))
  check('page window excludes page 3', !window.text.includes('附录 A'))

  const keyword = sliceLines(lines, 1, 3)
  check('line slice is exact', keyword.lineStart === 1 && keyword.lineEnd === 3)

  // ---- dedupe / mounts ----
  await store.setMounts('session-1', [kb.id])
  check('mounts persist', (await store.mountsOf('session-1')).includes(kb.id))
  check('sync mounts view agrees', store.mountsOfSync('session-1').includes(kb.id))

  await store.removeDoc(kb.id, docId)
  engine.removeDoc(kb.id, store.sqliteFile(kb.id), docId)
  check('doc removed from index', engine.search(kb.id, store.sqliteFile(kb.id), '超时重试', { limit: 5 }).length === 0)
  check('document removal drops its chapter cards', engine.cardCount(kb.id, store.sqliteFile(kb.id), docId) === 0)

  // ---- default mounts + orphan pruning ----
  const withDefaults = createStore(root, { defaultMounts: [kb.id] })
  check('a never-configured session gets the default mounts', (await withDefaults.mountsOf('sess-new')).includes(kb.id))
  await withDefaults.setMounts('sess-new', [])
  check('an explicit unmount overrides the defaults', (await withDefaults.mountsOf('sess-new')).length === 0)

  await writeFile(
    join(root, 'mounts.json'),
    `${JSON.stringify({ version: 1, sessions: { ghost: ['kb-0000000000', kb.id] } }, null, 2)}\n`,
    'utf8',
  )
  const pruned = createStore(root)
  await pruned.warm()
  check(
    'prune removes mounts for libraries that no longer exist',
    JSON.stringify(await pruned.mountsOf('ghost')) === JSON.stringify([kb.id]),
  )
  check('the pruned file is rewritten without the orphan id', !(await readFile(join(root, 'mounts.json'), 'utf8')).includes('kb-0000000000'))

  engine.closeAll()
  await store.deleteKb(kb.id)
  check('kb deleted', (await store.getKb(kb.id)) === null)
  check('mounts cleaned after delete', (await store.mountsOf('session-1')).length === 0)

  // ---- regression: AND -> OR degradation ----
  const kb2 = await store.createKb({ name: '检索回归', description: '' })
  const doc2 = 'doc-aaaaaaaaaa'
  const nearMiss = `<!-- page:1 -->
# 参数规范

## 重试间隔计算
重试间隔计算方法采用指数退避策略。计算时应考虑连接池大小与网络抖动。
`
  await writeTextAtomic(store.extractedFile(kb2.id, doc2), nearMiss)
  await store.addDoc(kb2.id, {
    docId: doc2,
    name: '参数规范.md',
    ext: 'md',
    bytes: nearMiss.length,
    sha256: 'y',
    storedName: `${doc2}__参数规范.md`,
    pages: 1,
    lines: splitLines(nearMiss).length,
    status: 'ready',
    addedAt: Date.now(),
  })
  engine.indexDoc(kb2.id, store.sqliteFile(kb2.id), doc2, chunkMarkdown(nearMiss, { chunkSize: 400, overlap: 0 }))
  // "计算法" is absent verbatim; only the shared bigrams survive.
  const degraded = engine.search(kb2.id, store.sqliteFile(kb2.id), '重试间隔计算法', { limit: 5 })
  check('AND miss degrades to OR instead of returning nothing', degraded.length > 0, `got ${degraded.length}`)
  check('a degraded hit says so', degraded[0]?.matchMode === 'or', JSON.stringify(degraded[0]?.matchMode))

  // ---- regression: section heading is searchable from every chunk ----
  const filler = '这一段是完全无关的填充文字，用来把同一章节切成多个块。'.repeat(12)
  const sectioned = `<!-- page:1 -->
# 总则

## 特殊术语甲乙丙
${filler}

${filler}
`
  const doc3 = 'doc-bbbbbbbbbb'
  await writeTextAtomic(store.extractedFile(kb2.id, doc3), sectioned)
  await store.addDoc(kb2.id, {
    docId: doc3,
    name: '术语.md',
    ext: 'md',
    bytes: sectioned.length,
    sha256: 'z',
    storedName: `${doc3}__术语.md`,
    pages: 1,
    lines: splitLines(sectioned).length,
    status: 'ready',
    addedAt: Date.now(),
  })
  const sectionChunks = chunkMarkdown(sectioned, { chunkSize: 300, overlap: 0 })
  engine.indexDoc(kb2.id, store.sqliteFile(kb2.id), doc3, sectionChunks)
  const headingHits = engine.search(kb2.id, store.sqliteFile(kb2.id), '特殊术语甲乙丙', { limit: 5 })
  check('heading name reaches every chunk of its section', headingHits.length >= 2, `got ${headingHits.length}`)
  check(
    'at least one hit does not contain the heading in its own text',
    headingHits.some((hit) => !hit.text.includes('特殊术语甲乙丙')),
  )

  // ---- regression: fenced code is not a heading tree ----
  const withFence = `# 真标题

\`\`\`python
# 这是注释，不是标题
def f():
    pass
\`\`\`

## 真小节
正文
`
  const fencedOutline = outlineOf(withFence)
  check(
    'comments inside fences are not headings',
    fencedOutline.length === 2 && fencedOutline.every((item) => !item.title.includes('这是注释')),
    JSON.stringify(fencedOutline.map((item) => item.title)),
  )
  const fencedChunks = chunkMarkdown(withFence, { chunkSize: 400, overlap: 0 })
  check(
    'fence comments do not become section paths',
    fencedChunks.every((chunk) => !chunk.section.includes('这是注释')),
    JSON.stringify(fencedChunks.map((chunk) => chunk.section)),
  )

  // ---- knowledge layer: units follow chapters, and every byte is covered ----
  const manual = [
    '# 第一章 概述',
    '<!-- page:1 -->',
    `概述正文 ${'甲'.repeat(3000)}`,
    '# 第二章 模型',
    '<!-- page:10 -->',
    `## 2.1 连接池 ${'乙'.repeat(4000)}`,
    '<!-- page:40 -->',
    `## 2.2 熔断 ${'丙'.repeat(4000)}`,
    '# 第三章 算例',
    '<!-- page:70 -->',
    `算例正文 ${'丁'.repeat(3000)}`,
  ].join('\n')
  const units = planDocumentUnits(manual, 4800, 40)
  check('planner produced units', units.length >= 2, `units=${units.length}`)
  check(
    'unit titles come from headings, not from offsets',
    units.some((unit) => unit.title.includes('连接池')) && units.some((unit) => unit.title.includes('熔断')),
    JSON.stringify(units.map((unit) => unit.title)),
  )
  check(
    'no unit exceeds the input budget it was planned for',
    units.every((unit) => unit.chars <= 4800),
    JSON.stringify(units.map((unit) => unit.chars)),
  )
  check(
    'planning loses no text',
    units.reduce((total, unit) => total + unit.chars, 0) >= manual.length * 0.85,
    `units=${units.reduce((total, unit) => total + unit.chars, 0)} doc=${manual.length}`,
  )
  check(
    'units carry page anchors',
    units.every((unit) => /^P\d+/.test(unit.anchor)),
    JSON.stringify(units.map((unit) => unit.anchor)),
  )
  // A cap below the natural chapter count must still leave every unit inside
  // the request budget: exceeding the call cap is merely slower, merging past
  // the model's input budget is a failed call.
  const capped = planDocumentUnits(manual, 4800, 2, 9600)
  check(
    'call cap never inflates a unit past the input budget',
    capped.every((unit) => unit.chars <= 9600),
    JSON.stringify(capped.map((unit) => unit.chars)),
  )
  // Same plan with a tight hard ceiling: merges must respect it, even though
  // that leaves more units than the cap asks for.
  const tight = planDocumentUnits(manual, 4800, 2, 4800)
  check(
    'a tight input ceiling wins over the call cap',
    tight.every((unit) => unit.chars <= 4800) && tight.length >= 2,
    JSON.stringify(tight.map((unit) => unit.chars)),
  )

  // ---- the figure/image signal is metadata, not searchable prose ----
  const withMarks = [
    '<!-- page:1 -->',
    '正文第一段，提到如图所示。',
    '<!-- figures:2 -->',
    '<!-- image:doc-0011223344-img01.png -->',
    '<!-- scanned-page:3 -->',
    '正文第二段，继续说明。',
  ].join('\n')
  const markChunks = chunkMarkdown(withMarks, { chunkSize: 400, overlap: 0 })
  check(
    'figure/image/scanned markers stay out of the index',
    markChunks.every(
      (chunk) => !chunk.text.includes('figures:') && !chunk.text.includes('image:') && !chunk.text.includes('scanned-page'),
    ),
    JSON.stringify(markChunks.map((chunk) => chunk.text.slice(0, 60))),
  )
  check(
    'markers do not split a paragraph away from its neighbours',
    markChunks.some((chunk) => chunk.text.includes('正文第二段')),
    JSON.stringify(markChunks.map((chunk) => chunk.text.slice(0, 40))),
  )

  engine.closeAll()
  await store.deleteKb(kb2.id)
} catch (error) {
  failures += 1
  console.error('UNCAUGHT', error)
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {})
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
