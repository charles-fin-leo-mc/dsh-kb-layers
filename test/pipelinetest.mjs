/**
 * Build-pipeline regression test.
 *
 * Three state-machine rules are easy to break and invisible in the panel:
 *
 *   - a deferred batch summary must leave the document `searchable`, not flip it
 *     to `ready` after skipping the model;
 *   - the deferred summary runs on the next `summary` job and clears the flag;
 *   - a failed summary rerun on an indexed document degrades to `searchable`
 *     with a note, instead of marking a usable document `failed`.
 *
 * No Harness services: the wiki and hub are fakes, the extractor is real.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine } from '../lib/engine.js'
import { createPipeline } from '../lib/pipeline.js'
import { createStore } from '../lib/store.js'
import { writeTextAtomic } from '../lib/util.js'

let failures = 0
function check(name, pass, detail = '') {
  if (pass) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const root = join(tmpdir(), `dsh-kb-layers-pipe-${Math.random().toString(16).slice(2, 8)}`)
const TEXT = '第一章 总则\n超时重试计算采用指数退避策略。\n'

try {
  await rm(root, { recursive: true, force: true })
  const store = createStore(root)
  await store.init()
  await store.createKb({ name: '构建测试' })
  const kbId = (await store.listKbs())[0].id

  let summaryCalls = 0
  let failSummaries = false
  const wiki = {
    enabled: true,
    async summarize() {
      summaryCalls += 1
      if (failSummaries) throw new Error('Insufficient Balance')
      return { text: '## 一句话概述\n测试摘要。\n', model: 'test/model', segments: 1, note: '' }
    },
    async readCards() {
      return []
    },
    async rebuildIndex() {
      return ''
    },
  }
  const engine = createEngine()
  const pipeline = createPipeline({
    store,
    engine,
    wiki,
    hub: { broadcast() {} },
    python: { async run() {} },
    config: { summaryEnabled: true },
    logger: console,
  })

  async function addTextDoc(docId, extra = {}) {
    await writeTextAtomic(store.rawFile(kbId, { docId, name: `${docId}.txt` }), TEXT)
    await store.addDoc(kbId, {
      docId,
      name: `${docId}.txt`,
      ext: 'txt',
      bytes: TEXT.length,
      storedName: `${docId}__${docId}.txt`,
      status: 'queued',
      addedAt: Date.now(),
      ...extra,
    })
  }

  // ---- deferred upload: searchable, no model call, no summary file ----
  const deferred = 'doc-0011223344'
  await addTextDoc(deferred, { summaryPending: true })
  pipeline.enqueue(kbId, deferred, { reason: 'upload' })
  await pipeline.idle()
  const afterUpload = (await store.getDoc(kbId, deferred)).doc
  check('a deferred upload stays searchable', afterUpload.status === 'searchable', afterUpload.status)
  check('the deferred flag survives indexing', afterUpload.summaryPending === true, String(afterUpload.summaryPending))
  check('a deferred upload never calls the model', summaryCalls === 0, String(summaryCalls))
  const summaryPath = store.summaryFile(kbId, deferred)
  check('a deferred upload writes no summary file', (await readFile(summaryPath, 'utf8').catch(() => '')) === '')

  // ---- the next summary job runs it and clears the flag ----
  pipeline.enqueue(kbId, deferred, { reason: 'summary' })
  await pipeline.idle()
  const afterSummary = (await store.getDoc(kbId, deferred)).doc
  check('the summary job reaches ready', afterSummary.status === 'ready', afterSummary.status)
  check('the summary job calls the model once', summaryCalls === 1, String(summaryCalls))
  check('the deferred flag is cleared', afterSummary.summaryPending !== true)
  check(
    'the summary file is on disk',
    (await readFile(summaryPath, 'utf8').catch(() => '')).includes('测试摘要'),
  )

  // ---- a failed summary rerun must not demote a searchable document ----
  const indexed = 'doc-aabbccdd11'
  await addTextDoc(indexed)
  await writeTextAtomic(store.extractedFile(kbId, indexed), TEXT)
  await store.updateDoc(kbId, indexed, { status: 'ready', chunks: 2, summarySegments: 1 })
  failSummaries = true
  pipeline.enqueue(kbId, indexed, { reason: 'summary' })
  await pipeline.idle()
  const afterFailure = (await store.getDoc(kbId, indexed)).doc
  check('a failed summary rerun stays searchable', afterFailure.status === 'searchable', afterFailure.status)
  check('the failure is surfaced as a note', String(afterFailure.summaryNote).includes('Insufficient Balance'), afterFailure.summaryNote)

  engine.closeAll()
  await store.deleteKb(kbId)

  // ---- the visual stage: after searchable, deferred with the batch, harmless on failure ----
  failSummaries = false
  const kb3 = await store.createKb({ name: '识图阶段' })
  const kbId3 = kb3.id
  let visionCalls = 0
  let visionThrows = false
  const vision = {
    enabled: true,
    mode: 'sparse',
    maxPages: 10,
    async index({ onProgress }) {
      visionCalls += 1
      if (visionThrows) throw new Error('识图链路断了')
      onProgress?.(1, 1)
      return { status: 'done', done: 1, total: 1, model: 'v/model', note: '' }
    },
    async readNotes() {
      return [{ id: 'p001', kind: 'page', sectionId: 'v001', title: 'P1 视觉笔记', page: 1, line: 0, text: '视觉笔记正文' }]
    },
  }
  const pipeline2 = createPipeline({
    store,
    engine,
    wiki,
    vision,
    hub: { broadcast() {} },
    // The visual stage only runs for paged layouts and Word, so these documents
    // are `.pdf`: the fake parser writes the anchored text the real one would.
    python: {
      async run(kind, _source, out) {
        if (kind === 'pdf') await writeTextAtomic(out, `<!-- page:1 -->\n${TEXT}`)
        return {}
      },
    },
    config: { summaryEnabled: true },
    logger: console,
  })
  async function addPdfDoc(docId, extra = {}) {
    await writeTextAtomic(store.rawFile(kbId3, { docId, name: `${docId}.pdf` }), '%PDF-1.4 fake')
    await store.addDoc(kbId3, {
      docId,
      name: `${docId}.pdf`,
      ext: 'pdf',
      bytes: 13,
      storedName: `${docId}__${docId}.pdf`,
      status: 'queued',
      addedAt: Date.now(),
      ...extra,
    })
  }
  const withVision = 'doc-ccdd112233'
  await addPdfDoc(withVision, { summaryPending: true, visionPending: true })
  pipeline2.enqueue(kbId3, withVision, { reason: 'upload' })
  await pipeline2.idle()
  const deferredVision = (await store.getDoc(kbId3, withVision)).doc
  check('a deferred batch defers the vision stage too', visionCalls === 0, `${visionCalls} calls`)
  check('the vision defer flag survives indexing', deferredVision.visionPending === true)
  pipeline2.enqueue(kbId3, withVision, { reason: 'summary' })
  await pipeline2.idle()
  const afterVision = (await store.getDoc(kbId3, withVision)).doc
  check('the deferred vision stage runs on the summary job', visionCalls === 1, `${visionCalls} calls`)
  check('the vision result lands on the document', afterVision.visionStatus === 'done' && afterVision.visionPages === 1, JSON.stringify([afterVision.visionStatus, afterVision.visionPages]))
  check('the vision defer flag is cleared', afterVision.visionPending !== true)
  check('a document with vision work still reaches ready', afterVision.status === 'ready', afterVision.status)

  // A broken vision route must not take a usable document down with it: the
  // text index is the thing retrieval depends on.
  const brokenVisionDoc = 'doc-ddee445566'
  await addPdfDoc(brokenVisionDoc)
  visionThrows = true
  pipeline2.enqueue(kbId3, brokenVisionDoc, { reason: 'upload' })
  await pipeline2.idle()
  const afterBroken = (await store.getDoc(kbId3, brokenVisionDoc)).doc
  check('a failed vision stage does not fail the document', afterBroken.status === 'ready', afterBroken.status)
  check('the vision failure is recorded as a note', String(afterBroken.visionNote).includes('识图链路断了'), afterBroken.visionNote)

  engine.closeAll()
  await store.deleteKb(kbId3)
} catch (error) {
  failures += 1
  console.error('UNCAUGHT', error)
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {})
}

console.log(failures === 0 ? '\nall pipeline checks passed' : `\n${failures} pipeline check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
