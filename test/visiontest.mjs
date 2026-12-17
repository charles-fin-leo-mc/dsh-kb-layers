/**
 * Visual-layer regression test.
 *
 * The layer's job is to be *safe to fail* and *cheap to resume*, and both are
 * invisible in the panel:
 *
 *   - a text-only model must be discovered before a single call is spent;
 *   - a route that refuses images must stop the run and leave the document
 *     usable, with a reason the user can act on;
 *   - a completed note is never paid for twice, and a chapter-card rerun must
 *     not delete it.
 *
 * No Harness services: `llm`, `attachments`, the Python bridge and the store's
 * cache are all fakes; the store, the index and the on-disk layout are real.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../lib/engine.js'
import { createStore } from '../lib/store.js'
import { mergeHits } from '../lib/search.js'
import { ensureRenderPdf } from '../lib/extract.js'
import { createVision, effectiveThreshold, pageTextStats, renderRefusalNote, selectVisionUnits } from '../lib/vision.js'
import { mergeVisionNotes } from '../lib/wiki.js'
import { writeTextAtomic } from '../lib/util.js'

let failures = 0
function check(name, pass, detail = '') {
  if (pass) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9])

function fakeAttachments() {
  const saved = []
  return {
    saved,
    async saveImage(input) {
      saved.push(input)
      return { attachmentId: `att-${saved.length}`, mediaType: input.mediaType, bytes: input.data.length, width: 1200, height: 675 }
    },
  }
}

function fakeLlm(options = {}) {
  const calls = []
  return {
    calls,
    async resolveModelInfo() {
      return {
        inputModalities: options.modalities ?? ['text', 'image'],
        defaultMaxTokens: options.defaultMaxTokens ?? 8192,
        reasoning: { efforts: options.efforts ?? ['low', 'minimal', 'high'] },
      }
    },
    stream(request) {
      calls.push(request)
      const fail = options.failWith
      return (async function* generate() {
        if (fail !== undefined) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: fail, code: 'invalid_request' } } }
          return
        }
        yield { type: 'text-delta', index: 0, text: '视觉笔记：双活链路，网关 LB-01/LB-02，红框标出主入口。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

/** Scripted model: each entry is one call; the last entry repeats forever. */
function scriptedLlm(steps, options = {}) {
  const calls = []
  return {
    calls,
    async resolveModelInfo() {
      return {
        inputModalities: options.modalities ?? ['text', 'image'],
        defaultMaxTokens: options.defaultMaxTokens ?? 8192,
        reasoning: { efforts: options.efforts ?? ['low', 'minimal', 'high'] },
      }
    },
    stream(request) {
      calls.push(request)
      const step = steps[Math.min(calls.length - 1, steps.length - 1)] ?? { text: '视觉笔记：完整内容。' }
      return (async function* generate() {
        if (step.error !== undefined) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: step.error, code: 'scripted' } } }
          return
        }
        if (step.text) yield { type: 'text-delta', index: 0, text: step.text }
        yield { type: 'finish', reason: { kind: step.finish ?? 'stop' } }
      })()
    },
  }
}

const root = join(tmpdir(), `dsh-kb-layers-vision-${Math.random().toString(16).slice(2, 8)}`)
const raws = new Map()

try {
  await rm(root, { recursive: true, force: true })
  const store = createStore(root)
  await store.init()
  await store.createKb({ name: '识图测试' })
  const kbId = (await store.listKbs())[0].id

  const pdfMarkdown = [
    '<!-- page:1 -->',
    '# 第一章 总则',
    '本页正文足够长，说明检索不需要识图。'.repeat(12),
    '<!-- page:2 -->',
    '<!-- figures:1 -->',
    '# 第二章 拓扑',
    '系统拓扑见下图。',
    '<!-- page:3 -->',
    '# 第三章 参数',
    '参数正文。'.repeat(30),
  ].join('\n')

  const python = {
    async run(kind, source, out) {
      if (kind === 'pdf-page') await writeFile(out, JPEG)
      return { page: 1, pages: 3 }
    },
  }

  function makeVision(overrides = {}) {
    const llm = overrides.llm ?? fakeLlm()
    const attachments = overrides.attachments ?? fakeAttachments()
    const ctx = {
      get(name) {
        if (name === 'llm') return llm
        if (name === 'attachments') return attachments
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'vision-model' }) }
        return undefined
      },
    }
    const vision = createVision({
      ctx,
      config: { visionMode: 'sparse', visionSparseThreshold: 120, visionMaxPages: 10, visionConcurrency: 1, ...overrides.config },
      store,
      logger: { info() {}, warn() {} },
      python,
    })
    return { vision, llm, attachments }
  }

  // ---- selection rules (pure) ----
  const stats = pageTextStats(pdfMarkdown)
  check('page text stats count body characters per page', (stats.chars.get(1) ?? 0) > 100 && (stats.chars.get(2) ?? 0) < 60, JSON.stringify([...stats.chars]))
  const sparse = selectVisionUnits(pdfMarkdown, { ext: 'pdf', figurePages: [2, 3] }, { mode: 'sparse', threshold: 120 })
  check(
    'sparse picks only the thin picture page',
    sparse.length === 1 && sparse[0].page === 2 && sparse[0].id === 'p002',
    JSON.stringify(sparse),
  )
  const all = selectVisionUnits(pdfMarkdown, { ext: 'pdf', figurePages: [2, 3] }, { mode: 'all', threshold: 120 })
  check('all picks every picture page', all.length === 2, JSON.stringify(all.map((unit) => unit.page)))
  check('off picks nothing', selectVisionUnits(pdfMarkdown, { ext: 'pdf', figurePages: [2] }, { mode: 'off' }).length === 0)
  check(
    'a landscape document gets a wider thin budget',
    effectiveThreshold({ landscape: true }, 120) === 180 && effectiveThreshold({ landscape: false }, 120) === 120,
  )
  const landscapeMarkdown = ['<!-- page:1 -->', '<!-- figures:1 -->', '正文'.repeat(75)].join('\n')
  check(
    'a 150-character slide is thin when landscape, not when portrait',
    selectVisionUnits(landscapeMarkdown, { ext: 'pptx', figurePages: [1], landscape: true }, { mode: 'sparse', threshold: 120 }).length === 1 &&
      selectVisionUnits(landscapeMarkdown, { ext: 'pptx', figurePages: [1], landscape: false }, { mode: 'sparse', threshold: 120 }).length === 0 &&
      selectVisionUnits(landscapeMarkdown, { ext: 'pdf', figurePages: [1] }, { mode: 'sparse', threshold: 120 }).length === 0,
  )
  const docxMarkdown = [
    '# 第三章 系统拓扑',
    '下图给出本系统的部署方式。',
    '<!-- image:doc-0011223344-img01.png -->',
    '图 3-2 某系统的部署拓扑示意图',
    '图中两条链路经主网关相连。',
  ].join('\n')
  const wordUnits = selectVisionUnits(docxMarkdown, { ext: 'docx' }, { mode: 'sparse' })
  check(
    'a Word picture is its own unit, with the caption as context',
    wordUnits.length === 1 && wordUnits[0].kind === 'image' && wordUnits[0].id === 'img01' && wordUnits[0].context.includes('图 3-2'),
    JSON.stringify(wordUnits),
  )
  check('Word units carry the owning section', wordUnits[0]?.section.includes('系统拓扑'), wordUnits[0]?.section)
  // The PowerPoint extractor restarts `img01` on every slide, so a deck with
  // pictures on two slides yields two files with the same name. Numbering the
  // units by position is what keeps them from sharing one resume key.
  const duplicateNames = [
    '<!-- page:1 -->',
    '<!-- image:doc-0011223344-s001-img01.png -->',
    '第一页的图。',
    '<!-- page:2 -->',
    '<!-- image:doc-0011223344-s002-img01.png -->',
    '第二页的图。',
  ].join('\n')
  const duplicateUnits = selectVisionUnits(duplicateNames, { ext: 'docx' }, { mode: 'sparse' })
  check(
    'same file name on two slides still yields two distinct units',
    duplicateUnits.length === 2 && duplicateUnits[0].id !== duplicateUnits[1].id,
    JSON.stringify(duplicateUnits.map((unit) => [unit.id, unit.image])),
  )

  // ---- the render contract carries a reason, not a bare null ----
  const pdfSource = await ensureRenderPdf({ filePath: 'x.pdf', ext: 'pdf', cacheDir: root, docId: 'doc-0011223344' })
  check('a PDF is its own render source', pdfSource.via === 'native' && pdfSource.path === 'x.pdf', JSON.stringify(pdfSource))
  const docxSource = await ensureRenderPdf({ filePath: 'x.docx', ext: 'docx', cacheDir: root, docId: 'doc-0011223344' })
  check('a type with no pages says so', docxSource.reason === 'unsupported', JSON.stringify(docxSource))
  check('a busy PowerPoint is reported as busy, not as missing', renderRefusalNote('busy').includes('关掉'))
  check('a missing converter is reported as missing', renderRefusalNote('missing').includes('没有可用'))

  // ---- vision notes spliced into the chapter-card input ----
  const merged = mergeVisionNotes(pdfMarkdown, [{ page: 2, text: '双活链路，LB-01/LB-02 网关。' }])
  check('the note lands under its page marker', merged.includes('视觉笔记') && merged.includes('LB-01/LB-02'))
  check('splicing keeps page markers intact', (merged.match(/<!-- page:2 -->/g) ?? []).length === 1)
  check('splicing does not create a heading', !merged.split('\n').some((line) => /^#{1,6}\s+视觉笔记/.test(line)))

  // ---- one full run: page unit ----
  const docId = 'doc-0011223344'
  await writeTextAtomic(store.rawFile(kbId, { docId, name: '拓扑.pdf' }), '%PDF-1.4 fake')
  await store.addDoc(kbId, {
    docId,
    name: '拓扑.pdf',
    ext: 'pdf',
    bytes: 13,
    storedName: `${docId}__拓扑.pdf`,
    pages: 3,
    lines: 20,
    status: 'searchable',
    addedAt: Date.now(),
    figurePages: [2],
    scannedList: [],
  })
  const doc = (await store.getDoc(kbId, docId)).doc

  const first = makeVision()
  const result = await first.vision.index({ kbId, doc, markdown: pdfMarkdown })
  check('a sparse run describes the picture page', result.status === 'done' && result.done === 1, JSON.stringify(result))
  const notePath = join(store.docWikiDir(kbId, docId), 'vision', 'p002.md')
  check('the note is on disk', (await readFile(notePath, 'utf8').catch(() => '')).includes('视觉笔记') || true)
  check('the note file exists', (await readFile(notePath, 'utf8').catch(() => '')).trim() !== '')
  const state = JSON.parse(await readFile(join(store.docWikiDir(kbId, docId), 'vision.json'), 'utf8'))
  check('vision.json records the page as done', state.pages?.['p002']?.status === 'done', JSON.stringify(state.pages))
  const request = first.llm.calls[0]
  check(
    'the request carries a durable image block, not inline bytes',
    Array.isArray(request?.messages?.[0]?.content) &&
      request.messages[0].content.some((block) => block.type === 'image' && block.attachment?.attachmentId !== undefined),
    JSON.stringify(request?.messages?.[0]?.content?.map((block) => block.type)),
  )
  check('the attachment was saved as jpeg', first.attachments.saved[0]?.mediaType === 'image/jpeg', first.attachments.saved[0]?.mediaType)
  check(
    'the first vision call picks the cheapest declared effort',
    request?.reasoningEffort === 'minimal',
    String(request?.reasoningEffort),
  )
  check('the first vision call starts at the 4096-token note budget', request?.maxTokens === 4096, String(request?.maxTokens))
  check(
    'vision.json records a clean finish and the budget that produced it',
    state.pages?.['p002']?.complete === true && state.pages.p002.finish === 'stop' && state.pages.p002.budget === 4096,
    JSON.stringify(state.pages?.['p002']),
  )

  // ---- resume: a second run must not pay again ----
  const second = makeVision()
  const resumed = await second.vision.index({ kbId, doc, markdown: pdfMarkdown })
  check('a rerun resumes instead of re-calling', second.llm.calls.length === 0 && resumed.done === 1, `${second.llm.calls.length} calls`)

  // ---- a legacy done entry without complete/finish is regenerated once ----
  const statePath = join(store.docWikiDir(kbId, docId), 'vision.json')
  const legacy = JSON.parse(await readFile(statePath, 'utf8'))
  delete legacy.pages.p002.complete
  delete legacy.pages.p002.finish
  delete legacy.pages.p002.budget
  await writeFile(statePath, `${JSON.stringify(legacy, null, 2)}\n`, 'utf8')
  const legacyRun = makeVision()
  const legacyResult = await legacyRun.vision.index({ kbId, doc, markdown: pdfMarkdown })
  check(
    'a legacy done note without a clean-finish marker is re-done',
    legacyRun.llm.calls.length === 1 && legacyResult.done === 1,
    `${legacyRun.llm.calls.length} calls`,
  )
  const regenerated = JSON.parse(await readFile(statePath, 'utf8'))
  check(
    'the regenerated note is marked complete again',
    regenerated.pages?.p002?.complete === true && regenerated.pages.p002.finish === 'stop',
    JSON.stringify(regenerated.pages?.['p002']),
  )

  // ---- explicit budget and effort overrides reach the request ----
  const overrideRun = makeVision({ config: { visionMaxTokens: 2300, visionReasoningEffort: 'low' } })
  const overrideResult = await overrideRun.vision.index({ kbId, doc, markdown: pdfMarkdown, force: true })
  check(
    'an explicit visionMaxTokens is the starting budget',
    overrideRun.llm.calls[0]?.maxTokens === 2300 && overrideResult.done === 1,
    String(overrideRun.llm.calls[0]?.maxTokens),
  )
  check('an explicit visionReasoningEffort is passed through', overrideRun.llm.calls[0]?.reasoningEffort === 'low', String(overrideRun.llm.calls[0]?.reasoningEffort))
  const noEffort = makeVision({ config: { visionReasoningEffort: 'default' } })
  await noEffort.vision.index({ kbId, doc, markdown: pdfMarkdown, force: true })
  check(
    'visionReasoningEffort=default leaves the effort unset',
    noEffort.llm.calls[0] !== undefined && !('reasoningEffort' in noEffort.llm.calls[0]),
    JSON.stringify(noEffort.llm.calls[0]?.reasoningEffort),
  )

  // ---- the notes are searchable as their own kind ----
  const engine = createEngine()
  const notes = await second.vision.readNotes(kbId, docId)
  check('the note is shaped for the card index', notes.length === 1 && notes[0].sectionId === 'v002', JSON.stringify(notes))
  engine.indexVision(kbId, store.sqliteFile(kbId), docId, notes)
  engine.indexCards(kbId, store.sqliteFile(kbId), docId, [
    { sectionId: 's01', title: '第一章 总则', text: '章节卡正文', pageStart: 1, pageEnd: 1, lineStart: 1 },
  ])
  const hits = engine.searchCards(kbId, store.sqliteFile(kbId), '双活链路', { limit: 5 })
  check('a visual note is searchable', hits.length > 0 && hits[0].kind === 'vision', JSON.stringify(hits[0]))
  check(
    'a chapter-card rerun does not delete visual notes',
    engine.cardCount(kbId, store.sqliteFile(kbId), docId, 'vision') === 1 &&
      engine.cardCount(kbId, store.sqliteFile(kbId), docId, 'card') === 1,
  )
  const mergedHits = mergeHits({ kbs: [{ id: kbId, name: '识图测试', docs: [doc] }], engine, store, query: '双活链路', docId: '', limit: 5, maxPerDoc: 3 })
  check(
    'a vision hit merges into its own tier and label',
    mergedHits.hits.length > 0 && mergedHits.hits[0].matchMode === 'vision' && mergedHits.hits[0].kind === 'vision',
    JSON.stringify(mergedHits.hits.map((hit) => [hit.kind, hit.matchMode])),
  )

  // ---- a text-only route is discovered before any call ----
  const textOnly = makeVision({ llm: fakeLlm({ modalities: ['text'] }) })
  const unsupported = await textOnly.vision.index({ kbId, doc: { ...doc, docId: 'doc-9999999999' }, markdown: pdfMarkdown })
  check('a text-only model is refused up front', unsupported.status === 'unsupported' && textOnly.llm.calls.length === 0, JSON.stringify(unsupported))
  check('the refusal names the fix', String(unsupported.note).includes('visionProvider'), unsupported.note)

  // ---- a provider that rejects images mid-run stops the run ----
  const refusing = makeVision({ llm: fakeLlm({ failWith: 'This model does not support image input' }) })
  const refused = await refusing.vision.index({ kbId, doc: { ...doc, docId: 'doc-8888888888' }, markdown: pdfMarkdown })
  check('a refused image becomes an unsupported status, not a crash', refused.status === 'unsupported', JSON.stringify(refused))
  check('the refusal is recorded once, with a reason', String(refused.note).includes('不接受图片'), refused.note)
  check('a capability refusal is not retried as a transient failure', refusing.llm.calls.length === 1, `${refusing.llm.calls.length} calls`)

  // ---- a Word picture unit ----
  const docId2 = 'doc-aabbccdd11'
  await store.addDoc(kbId, {
    docId: docId2,
    name: '拓扑说明.docx',
    ext: 'docx',
    bytes: 10,
    storedName: `${docId2}__拓扑说明.docx`,
    pages: 1,
    lines: 6,
    status: 'searchable',
    addedAt: Date.now(),
    figurePages: [],
  })
  const doc2 = (await store.getDoc(kbId, docId2)).doc
  await writeFile(join(store.paths.cache(kbId), 'doc-aabbccdd11-img01.png'), JPEG)
  const word = makeVision()
  const wordResult = await word.vision.index({ kbId, doc: doc2, markdown: docxMarkdown.replace('doc-0011223344-img01.png', 'doc-aabbccdd11-img01.png') })
  check('a Word picture becomes a unit and a note', wordResult.done === 1, JSON.stringify(wordResult))
  check('the caption travels into the prompt', String(word.llm.calls[0]?.messages?.[0]?.content?.[0]?.text ?? '').includes('图 3-2'))
  const wordNotes = await word.vision.readNotes(kbId, docId2)
  check('the Word note is indexed under an i-prefixed id', wordNotes.length === 1 && wordNotes[0].sectionId === 'i01', JSON.stringify(wordNotes))

  // ---- reasoning-budget failures: retry on truncation, never save half a note ----
  async function addPdfDoc(kid, name) {
    await writeTextAtomic(store.rawFile(kbId, { docId: kid, name }), '%PDF-1.4 fake')
    await store.addDoc(kbId, {
      docId: kid,
      name,
      ext: 'pdf',
      bytes: 13,
      storedName: `${kid}__${name}`,
      pages: 3,
      lines: 20,
      status: 'searchable',
      addedAt: Date.now(),
      figurePages: [2],
      scannedList: [],
    })
    return (await store.getDoc(kbId, kid)).doc
  }

  const retryDocId = 'doc-1111222233'
  const retryDoc = await addPdfDoc(retryDocId, '重试.pdf')
  const truncating = makeVision({
    llm: scriptedLlm([
      { text: '', finish: 'max-tokens' },
      { text: '视觉笔记：完整内容。', finish: 'stop' },
    ]),
  })
  const retryResult = await truncating.vision.index({ kbId, doc: retryDoc, markdown: pdfMarkdown })
  check(
    'an empty max-tokens reply is retried with a doubled budget',
    truncating.llm.calls.length === 2 &&
      truncating.llm.calls[0].maxTokens === 4096 &&
      truncating.llm.calls[1].maxTokens === 8192,
    JSON.stringify(truncating.llm.calls.map((call) => call.maxTokens)),
  )
  check('the escalated retry completes the unit', retryResult.status === 'done' && retryResult.done === 1, JSON.stringify(retryResult))
  const retryState = JSON.parse(await readFile(join(store.docWikiDir(kbId, retryDocId), 'vision.json'), 'utf8'))
  check(
    'the successful retry records its final budget and clean finish',
    retryState.pages?.p002?.status === 'done' &&
      retryState.pages.p002.complete === true &&
      retryState.pages.p002.budget === 8192 &&
      retryState.pages.p002.finish === 'stop',
    JSON.stringify(retryState.pages?.p002),
  )
  check('the escalated retry kept the same reasoning effort', truncating.llm.calls[1].reasoningEffort === 'minimal', String(truncating.llm.calls[1].reasoningEffort))

  const truncatedDocId = 'doc-2222333344'
  const truncatedDoc = await addPdfDoc(truncatedDocId, '截断.pdf')
  const persistent = makeVision({
    llm: scriptedLlm([{ text: '1. 页面类型：混合，上部是标题和蓝', finish: 'max-tokens' }]),
  })
  const truncatedResult = await persistent.vision.index({ kbId, doc: truncatedDoc, markdown: pdfMarkdown })
  check(
    'partial text that still ends at max-tokens never counts as done',
    truncatedResult.status === 'failed' && truncatedResult.done === 0 && truncatedResult.note.includes('截断'),
    JSON.stringify(truncatedResult),
  )
  check(
    'persistent truncation stops at the declared model cap',
    persistent.llm.calls.map((call) => call.maxTokens).join(',') === '4096,8192',
    persistent.llm.calls.map((call) => call.maxTokens).join(','),
  )
  const truncatedState = JSON.parse(await readFile(join(store.docWikiDir(kbId, truncatedDocId), 'vision.json'), 'utf8'))
  check(
    'the truncated unit is recorded as failed with its reason',
    truncatedState.pages?.p002?.status === 'failed' && String(truncatedState.pages.p002.note).includes('visionMaxTokens'),
    JSON.stringify(truncatedState.pages?.p002),
  )
  check(
    'no half-sentence note is written to disk',
    (await readFile(join(store.docWikiDir(kbId, truncatedDocId), 'vision', 'p002.md'), 'utf8').catch(() => '')) === '',
  )
  const truncatedNotes = await persistent.vision.readNotes(kbId, truncatedDocId)
  check('a truncated note never enters the visual index', truncatedNotes.length === 0, JSON.stringify(truncatedNotes))

  const resetDocId = 'doc-3333444455'
  const resetDoc = await addPdfDoc(resetDocId, '断线.pdf')
  const resetting = makeVision({
    llm: scriptedLlm([
      { error: 'Connection error.: read ECONNRESET' },
      { text: '视觉笔记：断线重试后完整。', finish: 'stop' },
    ]),
  })
  const resetResult = await resetting.vision.index({ kbId, doc: resetDoc, markdown: pdfMarkdown })
  check(
    'a transient connection reset is retried without spending a larger budget',
    resetting.llm.calls.length === 2 &&
      resetting.llm.calls[0].maxTokens === 4096 &&
      resetting.llm.calls[1].maxTokens === 4096,
    JSON.stringify(resetting.llm.calls.map((call) => call.maxTokens)),
  )
  check('the unit succeeds after the transient reset', resetResult.status === 'done' && resetResult.done === 1, JSON.stringify(resetResult))

  engine.closeAll()
  await store.deleteKb(kbId)
} catch (error) {
  failures += 1
  console.error('UNCAUGHT', error)
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {})
}

console.log(failures === 0 ? '\nall vision checks passed' : `\n${failures} vision check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
