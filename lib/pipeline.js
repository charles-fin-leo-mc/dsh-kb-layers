/**
 * Background build queue.
 *
 * Upload returns as soon as bytes hit disk. Everything expensive — extraction,
 * chunking, indexing, summarization — runs here, one document at a time by
 * default, and every stage transition is pushed to the UI.
 *
 * A job is cancellable and re-checks its own subject before every write. A user
 * who deletes a document while its PDF is still parsing must not find the
 * library resurrected a minute later: extraction and summarization both take
 * long enough that "it finished after the delete" is the normal case, not the
 * rare one.
 */
import { access, readFile } from 'node:fs/promises'
import { chunkMarkdown } from './chunk.js'
import { extractDocument } from './extract.js'
import { writeTextAtomic } from './util.js'

export function createPipeline({ store, engine, wiki, hub, python, config, logger, vision }) {
  const concurrency = Math.max(1, Math.min(4, Number(config?.buildConcurrency) || 1))
  const chunkSize = Math.max(200, Number(config?.chunkSize) || 900)
  const overlap = Math.max(0, Number(config?.chunkOverlap) || 150)
  const timeoutMs = Math.max(30, Number(config?.extractTimeoutSec) || 300) * 1000

  const queue = []
  const queued = new Set()
  const cancelledDocs = new Set()
  const cancelledKbs = new Set()
  let active = 0
  let idleWaiters = []

  const jobKey = (kbId, docId) => `${kbId}/${docId}`

  function announce(kbId, docId, status, extra = {}) {
    hub.broadcast({ type: 'doc', kbId, docId, status, at: Date.now(), ...extra })
  }

  async function setStatus(kbId, docId, status, extra = {}) {
    await store.updateDoc(kbId, docId, { status, ...extra })
    announce(kbId, docId, status, extra)
  }

  async function onDisk(path) {
    try {
      await access(path)
      return true
    } catch {
      return false
    }
  }

  async function refreshMap(kbId, docName) {
    // The map is advisory: a failed rebuild must not mark a searchable
    // document as failed, or the user loses access to work that succeeded.
    try {
      await wiki.rebuildIndex(kbId)
    } catch (error) {
      logger?.warn?.(`dsh-kb-layers: 知识地图刷新失败（${docName}）：${String(error?.message ?? error)}`)
    }
    hub.broadcast({ type: 'kb', kbId })
  }

  /** True when this job's subject was deleted while the job was running. */
  async function gone(job) {
    if (cancelledKbs.has(job.kbId)) return true
    if (cancelledDocs.has(jobKey(job.kbId, job.docId))) return true
    const found = await store.getDoc(job.kbId, job.docId)
    return found === null
  }

  /**
   * Persist one summary, refusing to replace a real summary with a fallback.
   *
   * Summarizing a long manual takes several calls, and any one of them can fail
   * on a transport hiccup. Writing the deterministic outline over a complete
   * summary in that case turns a transient error into permanent data loss.
   */
  async function commitSummary(kbId, docId, summary) {
    const target = store.summaryFile(kbId, docId)
    const existing = await readFile(target, 'utf8').catch(() => '')
    if (summary.failed === true && existing.trim() !== '') {
      await store.updateDoc(kbId, docId, { summaryNote: summary.note ?? '' })
      logger?.info?.(`dsh-kb-layers: 摘要重建失败，保留原有摘要（${summary.note ?? ''}）`)
      return
    }
    await writeTextAtomic(target, `${summary.text.trim()}\n`)
    await store.updateDoc(kbId, docId, {
      summaryModel: summary.model ?? '',
      summaryNote: summary.note ?? '',
      summarySegments: summary.segments ?? 0,
    })
  }

  /**
   * Refresh the card index for one document from what is on disk.
   *
   * Cards are written one chapter at a time, so indexing them after the run is
   * enough for `kb_search`, and a failed index write must never fail the build:
   * the text index is the one retrieval depends on.
   */
  async function syncCards(kbId, docId) {
    try {
      const cards = await wiki.readCards(kbId, docId)
      // Index even an empty list: a re-planned run may have deleted the old
      // cards, and leaving their rows behind would answer with section ids that
      // no longer exist.
      return engine.indexCards(kbId, store.sqliteFile(kbId), docId, cards)
    } catch (error) {
      logger?.warn?.(`dsh-kb-layers: 章节卡索引刷新失败：${String(error?.message ?? error)}`)
      return 0
    }
  }

  /**
   * Refresh the visual-note rows for one document.
   *
   * Kept separate from `syncCards` because both stages write into the same
   * table under different `kind`s: a summary rerun must not delete the notes a
   * previous vision run paid for, and vice versa.
   */
  async function syncVision(kbId, docId) {
    if (vision === undefined) return 0
    try {
      const notes = await vision.readNotes(kbId, docId)
      return engine.indexVision(kbId, store.sqliteFile(kbId), docId, notes)
    } catch (error) {
      logger?.warn?.(`dsh-kb-layers: 视觉笔记索引刷新失败：${String(error?.message ?? error)}`)
      return 0
    }
  }

  /**
   * The visual stage, between "searchable" and the chapter cards.
   *
   * It runs *after* the text index exists, because a document that cannot answer
   * a text question yet should still answer one: the pictures are the slow part.
   * A failure here is recorded as a document field and never thrown — a
   * text-only model or a machine without PowerPoint must not fail a build whose
   * retrieval works.
   */
  async function runVisionStage(kb, doc, markdown, job) {
    if (vision === undefined || !vision.enabled) return null
    // Only paged layouts and Word have visual units. Running the stage for a
    // markdown note or a spreadsheet would only churn the document record.
    if (!['pdf', 'pptx', 'ppt', 'docx', 'doc'].includes(String(doc.ext ?? ''))) return null
    if (await gone(job)) return null
    await setStatus(kb.id, doc.docId, 'enriching', { visionStatus: 'running', visionStage: '准备渲染' })
    let result = null
    try {
      result = await vision.index({
        kbId: kb.id,
        doc,
        markdown,
        onProgress: (done, total) =>
          setStatus(kb.id, doc.docId, 'enriching', { visionStage: `${done}/${total}` }),
      })
    } catch (error) {
      const message = String(error?.message ?? error)
      logger?.warn?.(`dsh-kb-layers: ${doc.name} 识图失败：${message}`)
      result = { status: 'failed', done: 0, total: 0, model: '', note: message }
    }
    if (await gone(job)) return null
    await store.updateDoc(kb.id, doc.docId, {
      visionStatus: result.status,
      visionPages: result.done,
      visionNote: result.note,
      visionModel: result.model,
      visionStage: '',
    })
    if (result.done > 0) await syncVision(kb.id, doc.docId)
    if (result.note !== '') logger?.info?.(`dsh-kb-layers: ${doc.name} 识图：${result.note}`)
    return result
  }

  /**
   * Re-run only the knowledge layer for one document.
   *
   * A truncated or stale summary is the common reason to want this, and it must
   * not cost a full re-parse: the extracted text is already on disk.
   */
  async function summarizeOnly(kb, doc, job) {
    const markdown = await readFile(store.extractedFile(kb.id, doc.docId), 'utf8')
    if (markdown.trim() === '') throw new Error('还没有抽取文本，请改用「重新建库」')
    // The index is already complete: this job only rewrites the knowledge layer,
    // so the document stays searchable the whole time. Clearing the deferred flag
    // here is what stops a second deep read from queueing the same work again.
    await store.updateDoc(kb.id, doc.docId, { summaryPending: false, visionPending: false })
    await setStatus(kb.id, doc.docId, 'enriching')
    // The deferred batch work is "everything the model does", so the visual
    // stage is resumed here too: the agent's first real read is the signal.
    await runVisionStage(kb, (await store.getDoc(kb.id, doc.docId))?.doc ?? doc, markdown, job)
    if (await gone(job)) return
    // A summary job can now be triggered by the vision layer alone (the panel's
    // "generate summary" is the only way to resume deferred work), so the model
    // call must stay behind `wiki.enabled`: writing the deterministic fallback
    // over a real summary because a checkbox is off would be data loss.
    let summary = { model: null, segments: 0, note: '' }
    if (wiki.enabled) {
      summary = await wiki.summarize({
        kbId: kb.id,
        doc,
        markdown,
        visionNotes: vision === undefined ? [] : await vision.readNotes(kb.id, doc.docId),
        onProgress: (done, total) => setStatus(kb.id, doc.docId, 'enriching', { summaryStage: `${done}/${total}` }),
      })
      if (await gone(job)) return
      await commitSummary(kb.id, doc.docId, summary)
      await syncCards(kb.id, doc.docId)
    }
    await setStatus(kb.id, doc.docId, 'ready', { error: '', summaryStage: '', visionStage: '' })
    await refreshMap(kb.id, doc.name)
    logger?.info?.(`dsh-kb-layers: ${doc.name} 摘要已重建（模型 ${summary.model ?? '无'}，${summary.segments ?? 0} 章）`)
  }

  async function processJob(job) {
    const kb = await store.getKb(job.kbId)
    if (kb === null) return
    const doc = kb.docs.find((entry) => entry.docId === job.docId)
    if (doc === undefined) return

    try {
      // A summary-only job reuses the extracted text: re-parsing a 500-page PDF
      // to rewrite one paragraph costs minutes and rewrites a good index.
      if (job.reason === 'summary') {
        await summarizeOnly(kb, doc, job)
        return
      }

      // A rebuild must not leave the previous version searchable while the new
      // one is being produced: a half-swapped index answers with stale anchors.
      try {
        engine.removeDoc(kb.id, store.sqliteFile(kb.id), doc.docId)
      } catch {
        /* no index yet, or sqlite unavailable — the error surfaces at index time */
      }

      await setStatus(kb.id, doc.docId, 'parsing')
      const rawPath = store.rawFile(kb.id, doc)
      const extractedPath = store.extractedFile(kb.id, doc.docId)
      const result = await extractDocument({
        filePath: rawPath,
        ext: doc.ext,
        name: doc.name,
        outPath: extractedPath,
        cacheDir: store.paths.cache(kb.id),
        python,
        timeoutMs,
      })
      if (await gone(job)) {
        logger?.info?.(`dsh-kb-layers: ${doc.name} 在解析期间被删除，丢弃结果`)
        return
      }
      await store.updateDoc(kb.id, doc.docId, {
        pages: result.pages,
        lines: result.lines,
        chars: result.chars,
        via: result.via,
        // A scanned manual extracts to almost nothing; saying so up front is the
        // difference between "the library has no answer" and "this is an image".
        headings: result.headings ?? 0,
        tocSource: result.tocSource ?? '',
        scannedPages: result.scannedCount ?? 0,
        scannedList: result.scannedList ?? [],
        thinPages: result.thinCount ?? 0,
        // "N pages carry a picture the text layer cannot describe."
        figures: result.figureCount ?? 0,
        figurePages: result.figurePages ?? [],
        // PDF tables restored as Markdown by the extractor.
        tables: result.tableCount ?? 0,
        images: result.imageCount ?? 0,
        // Legacy .doc: pictures that exist but were not exported.
        pictures: result.pictureCount ?? 0,
        // Pages the vector layer flagged (a diagram drawn as lines, no bitmap)
        // and whether the document is landscape: a slide's "thin page" budget is
        // 180 characters, not a manual's 120.
        vectorPages: result.vectorPages ?? [],
        landscape: result.landscape === true,
      })

      await setStatus(kb.id, doc.docId, 'indexing')
      const chunks = chunkMarkdown(result.markdown, { chunkSize, overlap })
      const count = engine.indexDoc(kb.id, store.sqliteFile(kb.id), doc.docId, chunks)
      await store.updateDoc(kb.id, doc.docId, { chunks: count })
      if (await gone(job)) {
        try {
          engine.removeDoc(kb.id, store.sqliteFile(kb.id), doc.docId)
        } catch {
          /* the database may already be gone with the library */
        }
        return
      }

      // Extraction and indexing are done, so the document is usable *now*.
      // Digestion is a separate, slow, resumable job: an 800-page manual must be
      // searchable in seconds, not after forty chapter cards have been written.
      //
      // A large batch import keeps the same "searchable now" guarantee but does
      // not start the model: fifty regulation PDFs would otherwise queue hours of
      // summarization nobody asked for. `summaryPending` is the marker the agent
      // tools and the panel look at to trigger it later.
      const deferred = wiki.enabled && doc.summaryPending === true
      // The visual stage is deferred on the same trigger: importing fifty decks
      // should not start fifty renders and fifty image calls.
      const visionDeferred = vision !== undefined && vision.enabled && doc.visionPending === true
      await setStatus(kb.id, doc.docId, 'searchable', {
        error: '',
        indexedAt: Date.now(),
        summaryStage: '',
        visionStage: '',
        ...(deferred ? { summaryPending: true } : {}),
      })
      await refreshMap(kb.id, doc.name)
      logger?.info?.(`dsh-kb-layers: ${doc.name} 已可检索（${count} 片）${deferred ? '，摘要延后' : '，知识层继续构建'}`)
      // The deferred document stops here on purpose: `ready` means the knowledge
      // layer is done, and flipping it now would hide the fact that its summary
      // has not been written yet.
      if (deferred) return

      if (!visionDeferred) {
        // The job captured `doc` before extraction, so it has no `figurePages`,
        // no `landscape` and no `vectorPages` yet — and those are exactly what
        // the page picker needs. Re-read the record the extractor just wrote.
        await runVisionStage(kb, (await store.getDoc(kb.id, doc.docId))?.doc ?? doc, result.markdown, job)
        if (await gone(job)) return
      }

      if (wiki.enabled && !deferred) {
        await setStatus(kb.id, doc.docId, 'enriching')
        const summary = await wiki.summarize({
          kbId: kb.id,
          doc: { ...doc, pages: result.pages },
          markdown: result.markdown,
          visionNotes: vision === undefined ? [] : await vision.readNotes(kb.id, doc.docId),
          // One chapter card per call; the UI needs to see progress rather than
          // a document that sits at 0 for ten minutes.
          onProgress: (done, total) => setStatus(kb.id, doc.docId, 'enriching', { summaryStage: `${done}/${total}` }),
        })
        if (await gone(job)) return
        await commitSummary(kb.id, doc.docId, summary)
        await syncCards(kb.id, doc.docId)
      }

      if (await gone(job)) return
      await setStatus(kb.id, doc.docId, 'ready', { error: '', summaryStage: '', visionStage: '' })
      await refreshMap(kb.id, doc.name)
      logger?.info?.(`dsh-kb-layers: ${doc.name} 建库完成（${count} 片）`)
    } catch (error) {
      const message = String(error?.message ?? error)
      if (cancelledKbs.has(job.kbId) || cancelledDocs.has(jobKey(job.kbId, job.docId))) {
        logger?.info?.(`dsh-kb-layers: ${doc.name} 的构建已取消`)
        return
      }
      logger?.warn?.(`dsh-kb-layers: ${doc.name} ${job.reason === 'summary' ? '摘要任务' : '建库'}失败：${message}`)
      // A knowledge-layer rerun on an already-indexed document must not demote
      // it to `failed`: retrieval still works, and one bad model call would
      // otherwise take a usable manual out of the panel's healthy set.
      if (job.reason === 'summary' && Number(doc.chunks) > 0) {
        await setStatus(kb.id, doc.docId, 'searchable', { error: '', summaryNote: message, summaryStage: '' })
      } else {
        await setStatus(kb.id, doc.docId, 'failed', { error: message })
      }
      await refreshMap(kb.id, doc.name)
    } finally {
      cancelledDocs.delete(jobKey(job.kbId, job.docId))
    }
  }

  function pump() {
    while (active < concurrency && queue.length > 0) {
      const job = queue.shift()
      queued.delete(jobKey(job.kbId, job.docId))
      if (cancelledKbs.has(job.kbId) || cancelledDocs.has(jobKey(job.kbId, job.docId))) continue
      active += 1
      processJob(job)
        .catch((error) => logger?.warn?.(`dsh-kb-layers: 构建任务异常：${String(error?.message ?? error)}`))
        .finally(() => {
          active -= 1
          if (queue.length === 0 && active === 0) {
            const waiters = idleWaiters
            idleWaiters = []
            for (const resolve of waiters) resolve()
          }
          pump()
        })
    }
  }

  return {
    enqueue(kbId, docId, { reason = 'upload' } = {}) {
      if (cancelledKbs.has(kbId)) return false
      const key = jobKey(kbId, docId)
      if (queued.has(key)) return false
      queued.add(key)
      queue.push({ kbId, docId, reason })
      announce(kbId, docId, 'queued', { reason })
      pump()
      return true
    },

    /** Stop any running or queued work for one document. */
    cancel(kbId, docId) {
      if (typeof docId === 'string' && docId !== '') {
        cancelledDocs.add(jobKey(kbId, docId))
        return
      }
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        if (queue[index].kbId === kbId) queue.splice(index, 1)
      }
    },

    /** Stop everything for a library that is being deleted. */
    cancelKb(kbId) {
      cancelledKbs.add(kbId)
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        if (queue[index].kbId === kbId) queue.splice(index, 1)
      }
    },

    /** Resolve when the queue has drained (used by self-tests and rebuild waits). */
    async idle() {
      if (active === 0 && queue.length === 0) return
      await new Promise((resolve) => {
        idleWaiters.push(resolve)
      })
    },

    get pending() {
      return queue.length + active
    },

    /**
     * Re-enqueue documents left mid-build by a crash or a restart.
     *
     * A document that already has its text and its index only needs the
     * knowledge layer resumed; re-parsing a 500-page PDF to finish chapter 38
     * of 40 would throw away everything the previous run produced.
     */
    async recover(kbIds) {
      for (const kbId of kbIds) {
        if (cancelledKbs.has(kbId)) continue
        const pending = await store.pendingDocs(kbId)
        for (const doc of pending) {
          const indexed =
            Number(doc.chunks) > 0 &&
            (doc.status === 'searchable' || doc.status === 'enriching' || doc.status === 'summarizing') &&
            (await onDisk(store.extractedFile(kbId, doc.docId)))
          await store.updateDoc(kbId, doc.docId, { status: 'queued' })
          this.enqueue(kbId, doc.docId, { reason: indexed ? 'summary' : 'recover' })
        }
        // Migrate libraries built before the card index existed: their chapter
        // cards are already on disk, and a startup pass is the cheapest moment
        // to make them searchable again.
        const kb = await store.getKb(kbId)
        for (const doc of kb?.docs ?? []) {
          if (doc.status !== 'ready' && doc.status !== 'searchable' && doc.status !== 'enriching') continue
          try {
            const tree = await wiki.readTree(kbId, doc.docId)
            if (tree === null || tree.units.length === 0) continue
            if (engine.cardCount(kbId, store.sqliteFile(kbId), doc.docId) === 0) await syncCards(kbId, doc.docId)
          } catch {
            /* one unreadable tree must not stop recovery */
          }
        }
      }
    },

    async readExtracted(kbId, docId) {
      return readFile(store.extractedFile(kbId, docId), 'utf8')
    },
  }
}
