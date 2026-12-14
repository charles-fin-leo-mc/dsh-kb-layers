/**
 * The HTTP surface shared by the panel and the composer control.
 *
 * A third-party bundle cannot declare a Remote namespace, so a same-origin
 * route the Host registers is the one channel both halves own. Mutations are
 * POST with a JSON body; the upload route is the exception and streams the raw
 * file body, which keeps a 200 MB PDF off the JSON path entirely.
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { appendFile, readFile, rename, stat, unlink } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { sqliteStatus } from './engine.js'
import { PLUGIN_VERSION } from './identity.js'
import { extractionKind, legacyTarget } from './extract.js'
import { mergeHits, sectionForHit, snippet } from './search.js'
import { EDITABLE, configEntry, readValues, saveConfig, validatePatch } from './settings.js'
import { findKeywordWindow, findPageRange, loadExtracted, sliceLines, splitLines } from './source.js'
import {
  clamp,
  exists,
  extensionOf,
  formatBytes,
  isDocId,
  isKbId,
  newId,
  removeTree,
  safeFileName,
} from './util.js'

const JSON_LIMIT = 1 * 1024 * 1024

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function readBody(req, limit = JSON_LIMIT) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (total === 0) return null
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function methodNotAllowed(res) {
  sendJson(res, 405, { ok: false, error: 'method not allowed' })
}

const MIME = new Map([
  ['pdf', 'application/pdf'],
  ['doc', 'application/msword'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['txt', 'text/plain; charset=utf-8'],
  ['md', 'text/markdown; charset=utf-8'],
  ['json', 'application/json; charset=utf-8'],
  ['csv', 'text/csv; charset=utf-8'],
  ['html', 'text/html; charset=utf-8'],
])

export function createRoutes({ store, engine, wiki, hub, pipeline, python, config, logger, ctx, vision }) {
  const maxUpload = Math.max(1, Number(config?.maxUploadMb) || 200) * 1024 * 1024

  async function summaryOf(kb) {
    const docs = kb.docs ?? []
    const building = docs.filter((doc) =>
      ['queued', 'parsing', 'indexing', 'searchable', 'enriching', 'summarizing'].includes(doc.status),
    ).length
    return {
      id: kb.id,
      name: kb.name,
      description: kb.description,
      createdAt: kb.createdAt,
      updatedAt: kb.updatedAt,
      docCount: docs.length,
      readyCount: docs.filter((doc) => doc.status === 'ready').length,
      // Retrieval works for these too: "usable" and "fully digested" are now
      // different states, and the panel must not hide a searchable document.
      searchableCount: docs.filter((doc) => doc.status === 'searchable' || doc.status === 'enriching').length,
      failedCount: docs.filter((doc) => doc.status === 'failed').length,
      building,
    }
  }

  async function handleList(res) {
    const kbs = await store.listKbs()
    const out = []
    for (const kb of kbs) out.push(await summaryOf(kb))
    sendJson(res, 200, { ok: true, root: store.root, kbs: out })
  }

  async function handleHealth(res) {
    const pythonStatus = await python.status()
    let summary = null
    try {
      summary = await wiki.describeBudgets()
    } catch {
      /* the model may be unregistered; health must still answer */
    }
    sendJson(res, 200, {
      ok: true,
      version: PLUGIN_VERSION,
      root: store.root,
      sqlite: sqliteStatus(),
      python: pythonStatus,
      queue: pipeline.pending,
      model: wiki.describeModel(),
      summaryEnabled: wiki.enabled,
      // Above this many files in one drop the panel asks the Host to defer the
      // model work; the number lives in config, not in the web half.
      summaryLazyThreshold: wiki.lazyThreshold,
      defaultMountKbIds: store.defaultMounts,
      // Which route the knowledge layer is pinned to, and whether the pin still
      // exists. A stale pin falls back to the default model, and this is the
      // only place that fact is visible.
      choice: wiki.describeChoice(),
      // What the summary call will actually be given: the context window and
      // the output cap are separate limits, and both are resolved from the model.
      summary,
      // The visual layer answers "why is it idle" in one place: off, no vision
      // model, a route that refused images, or nothing worth describing.
      vision: vision?.describe?.() ?? null,
    })
  }

  async function handleCreate(req, res) {
    const body = await readBody(req)
    const name = String(body?.name ?? '').trim()
    if (name === '') return sendJson(res, 400, { ok: false, error: '库名不能为空' })
    const kb = await store.createKb({ name, description: body?.description })
    hub.broadcast({ type: 'kb-list' })
    sendJson(res, 200, { ok: true, kb: await summaryOf(kb) })
  }

  async function handleUpdate(req, res) {
    const body = await readBody(req)
    if (!isKbId(body?.kbId)) return sendJson(res, 400, { ok: false, error: 'kbId 非法' })
    const kb = await store.updateKb(body.kbId, { name: body?.name, description: body?.description })
    if (kb === null) return sendJson(res, 404, { ok: false, error: '知识库不存在' })
    hub.broadcast({ type: 'kb-list' })
    sendJson(res, 200, { ok: true, kb: await summaryOf(kb) })
  }

  async function handleDeleteKb(req, res) {
    const body = await readBody(req)
    if (!isKbId(body?.kbId)) return sendJson(res, 400, { ok: false, error: 'kbId 非法' })
    // Stop the build queue first: a job that finishes after the directory is
    // gone would recreate the library's files and its index.
    pipeline.cancelKb(body.kbId)
    engine.close(body.kbId)
    const removed = await store.deleteKb(body.kbId)
    hub.broadcast({ type: 'kb-list' })
    sendJson(res, 200, { ok: removed })
  }

  async function handleDocList(url, res) {
    const kbId = url.searchParams.get('kbId') ?? ''
    if (!isKbId(kbId)) return sendJson(res, 400, { ok: false, error: 'kbId 非法' })
    const kb = await store.getKb(kbId)
    if (kb === null) return sendJson(res, 404, { ok: false, error: '知识库不存在' })
    sendJson(res, 200, {
      ok: true,
      kb: { id: kb.id, name: kb.name, description: kb.description },
      docs: kb.docs.map((doc) => ({
        docId: doc.docId,
        name: doc.name,
        ext: doc.ext,
        bytes: doc.bytes,
        sizeText: formatBytes(doc.bytes),
        pages: doc.pages ?? 0,
        lines: doc.lines ?? 0,
        chunks: doc.chunks ?? 0,
        status: doc.status,
        error: doc.error ?? '',
        addedAt: doc.addedAt ?? 0,
        summaryModel: doc.summaryModel ?? '',
        summaryNote: doc.summaryNote ?? '',
        summaryStage: doc.summaryStage ?? '',
        summarySegments: doc.summarySegments ?? 0,
        // A batch import can deliberately leave the model work for later; the
        // panel shows a "generate summary" action instead of a failure badge.
        summaryPending: doc.summaryPending === true,
        // Extraction quality, so the panel can warn about a scanned PDF instead
        // of showing a green "ready" badge over an empty index.
        headings: doc.headings ?? 0,
        tocSource: doc.tocSource ?? '',
        scannedPages: doc.scannedPages ?? 0,
        thinPages: doc.thinPages ?? 0,
        // Pictures the text layer cannot describe. The panel shows the count so
        // "why can't it answer about that diagram" has a visible reason.
        figures: doc.figures ?? 0,
        images: doc.images ?? 0,
        tables: doc.tables ?? 0,
        // Legacy .doc pictures that could not be exported to the cache.
        pictures: doc.pictures ?? 0,
        // The visual layer: how many pages/pictures carry a model-written note,
        // and why not (text-only model, no renderer, refused image).
        visionPages: doc.visionPages ?? 0,
        visionStatus: doc.visionStatus ?? '',
        visionNote: doc.visionNote ?? '',
        visionStage: doc.visionStage ?? '',
        visionPending: doc.visionPending === true,
      })),
    })
  }

  async function handleUpload(req, res, url) {
    const kbId = url.searchParams.get('kbId') ?? ''
    if (!isKbId(kbId)) return sendJson(res, 400, { ok: false, error: 'kbId 非法' })
    const kb = await store.getKb(kbId)
    if (kb === null) return sendJson(res, 404, { ok: false, error: '知识库不存在' })

    const rawName = url.searchParams.get('name') ?? ''
    let decodedName = rawName
    try {
      decodedName = decodeURIComponent(rawName)
    } catch {
      decodedName = rawName
    }
    const name = safeFileName(decodedName, 'document')
    const ext = extensionOf(name)
    const kind = extractionKind(ext)
    if (kind === 'unsupported' || kind === 'legacy') {
      return sendJson(res, 415, {
        ok: false,
        error:
          kind === 'legacy'
            ? `不支持旧版 .${ext} 格式，请另存为 .${legacyTarget(ext)} 后重试`
            : `不支持的文件类型 .${ext}`,
      })
    }

    const docId = newId('doc')
    const storedName = `${docId}__${name}`
    const target = join(store.paths.raw(kbId), storedName)
    const temp = `${target}.part`
    const hash = createHash('sha256')
    let bytes = 0
    // The panel sends how many files this drop contains. Above the configured
    // threshold the document is still parsed and indexed immediately, but the
    // model work waits for a real read — importing a whole standards library
    // should not silently spend a chapter card per section on every file.
    const batch = Math.max(1, Number(url.searchParams.get('batch') ?? 1) || 1)
    const deferSummary = wiki.enabled && wiki.lazyThreshold > 0 && batch > wiki.lazyThreshold
    // The visual stage is the more expensive of the two, so it follows the same
    // rule: a bulk import indexes now and describes pictures only when a
    // document is actually read.
    const deferVision = vision?.enabled === true && wiki.lazyThreshold > 0 && batch > wiki.lazyThreshold

    try {
      const out = createWriteStream(temp)
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > maxUpload) {
          out.destroy()
          throw new Error(`文件超过 ${formatBytes(maxUpload)} 上限`)
        }
        hash.update(chunk)
        if (!out.write(chunk)) await once(out, 'drain')
      }
      await new Promise((resolve, reject) => {
        out.end((error) => (error ? reject(error) : resolve()))
      })
      await rename(temp, target)
    } catch (error) {
      try {
        await unlink(temp)
      } catch {
        /* nothing to clean up */
      }
      return sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    }

    const sha256 = hash.digest('hex')
    const duplicate = await store.findDocBySha(kbId, sha256)
    // Any live state counts as a duplicate, including one still building: the
    // second drop of the same file would otherwise queue a parallel build of
    // identical bytes. Only a previously failed record is retried from scratch.
    if (duplicate !== null && duplicate.status !== 'failed') {
      try {
        await unlink(target)
      } catch {
        /* the duplicate copy is harmless if it stays */
      }
      return sendJson(res, 200, { ok: true, deduped: true, doc: duplicate })
    }
    if (duplicate !== null) {
      pipeline.cancel(kbId, duplicate.docId)
      await removeTree(store.extractedFile(kbId, duplicate.docId))
      await removeTree(store.summaryFile(kbId, duplicate.docId))
      // Chapter cards and `tree.json` live in their own directory. Leaving it
      // behind left an orphan that the next document with the same docId (never
      // happens) or a library export would show as a ghost chapter tree.
      await removeTree(store.docWikiDir(kbId, duplicate.docId))
      await purgeCache(kbId, duplicate.docId)
      await store.removeDoc(kbId, duplicate.docId)
    }

    const doc = {
      docId,
      name,
      ext,
      bytes,
      sha256,
      storedName,
      pages: 0,
      lines: 0,
      chars: 0,
      chunks: 0,
      status: 'queued',
      error: '',
      addedAt: Date.now(),
      updatedAt: Date.now(),
      ...(deferSummary ? { summaryPending: true } : {}),
      ...(deferVision ? { visionPending: true } : {}),
    }
    await store.addDoc(kbId, doc)
    hub.broadcast({ type: 'doc', kbId, docId, status: 'queued' })
    pipeline.enqueue(kbId, docId)
    sendJson(res, 200, { ok: true, doc })
  }

  async function handleDocDelete(req, res) {
    const body = await readBody(req)
    const { kbId, docId } = body ?? {}
    if (!isKbId(kbId) || !isDocId(docId)) return sendJson(res, 400, { ok: false, error: '参数非法' })
    const found = await store.getDoc(kbId, docId)
    if (found === null) return sendJson(res, 404, { ok: false, error: '文档不存在' })
    // Cancel before removing anything: the running job re-checks its subject
    // before each write, so this flag is what stops the resurrect.
    pipeline.cancel(kbId, docId)
    try {
      engine.removeDoc(kbId, store.sqliteFile(kbId), docId)
    } catch {
      /* index may not exist */
    }
    await removeTree(store.rawFile(kbId, found.doc))
    await removeTree(store.extractedFile(kbId, docId))
    await removeTree(store.summaryFile(kbId, docId))
    // The chapter tree is per-document data like the summary; without this the
    // library keeps megabytes of orphan cards nothing can ever reach.
    await removeTree(store.docWikiDir(kbId, docId))
    await purgeCache(kbId, docId)
    await store.removeDoc(kbId, docId)
    await wiki.rebuildIndex(kbId)
    hub.broadcast({ type: 'kb', kbId })
    sendJson(res, 200, { ok: true })
  }

  /** Rendered pages and sheet dumps are per-document cache, not library data. */
  async function purgeCache(kbId, docId) {
    const dir = store.paths.cache(kbId)
    for (const entry of await store.listDir(dir)) {
      if (!entry.isFile() || !entry.name.startsWith(`${docId}-`)) continue
      try {
        await unlink(join(dir, entry.name))
      } catch {
        /* a locked cache file is harmless */
      }
    }
  }

  async function handleDocRebuild(req, res) {
    const body = await readBody(req)
    const { kbId, docId } = body ?? {}
    if (!isKbId(kbId) || !isDocId(docId)) return sendJson(res, 400, { ok: false, error: '参数非法' })
    const found = await store.getDoc(kbId, docId)
    if (found === null) return sendJson(res, 404, { ok: false, error: '文档不存在' })
    // An explicit rebuild is a "do everything again" request, so the deferred
    // model work is cleared too: leaving `visionPending` set would skip the very
    // stage the user is asking for.
    await store.updateDoc(kbId, docId, { status: 'queued', error: '', summaryPending: false, visionPending: false })
    pipeline.enqueue(kbId, docId, { reason: 'rebuild' })
    sendJson(res, 200, { ok: true })
  }

  /**
   * Rewrite one document's summary from the extracted text it already has.
   *
   * Separate from rebuild on purpose: a truncated summary is a knowledge-layer
   * problem, and re-parsing a 500-page PDF to fix it wastes minutes.
   */
  async function handleDocSummarize(req, res) {
    const body = await readBody(req)
    const { kbId, docId } = body ?? {}
    if (!isKbId(kbId) || !isDocId(docId)) return sendJson(res, 400, { ok: false, error: '参数非法' })
    const found = await store.getDoc(kbId, docId)
    if (found === null) return sendJson(res, 404, { ok: false, error: '文档不存在' })
    if (!wiki.enabled && vision?.enabled !== true) {
      return sendJson(res, 400, { ok: false, error: '摘要与识图都已关闭' })
    }
    await store.updateDoc(kbId, docId, { status: 'queued', error: '' })
    pipeline.enqueue(kbId, docId, { reason: 'summary' })
    sendJson(res, 200, { ok: true })
  }

  async function handleSource(url, res) {
    const kbId = url.searchParams.get('kbId') ?? ''
    const docId = url.searchParams.get('docId') ?? ''
    if (!isKbId(kbId) || !isDocId(docId)) return sendJson(res, 400, { ok: false, error: '参数非法' })
    const found = await store.getDoc(kbId, docId)
    if (found === null) return sendJson(res, 404, { ok: false, error: '文档不存在' })
    const text = await loadExtracted(store, kbId, docId)
    if (text === '') return sendJson(res, 404, { ok: false, error: '还没有抽取文本，可能仍在构建中' })
    const lines = splitLines(text)
    const pageStart = Number(url.searchParams.get('pageStart') ?? 0)
    const pageEnd = Number(url.searchParams.get('pageEnd') ?? 0)
    const keyword = url.searchParams.get('keyword') ?? ''

    if (pageStart > 0) {
      const range = findPageRange(lines, pageStart, pageEnd || pageStart)
      if (range.found === false) {
        return sendJson(res, 200, { ok: true, text: '', totalLines: lines.length, note: `文档只有 ${range.maxPage} 页` })
      }
      const window = sliceLines(lines, range.fromLine, range.toLine)
      return sendJson(res, 200, { ok: true, name: found.doc.name, ...window, pageStart, pageEnd: pageEnd || pageStart })
    }
    if (keyword !== '') {
      const hit = findKeywordWindow(
        lines,
        keyword,
        clamp(Number(url.searchParams.get('context') ?? 40), 5, 300),
        Number(url.searchParams.get('occurrence') ?? 0),
      )
      if (hit === null) return sendJson(res, 200, { ok: true, text: '', totalLines: lines.length, note: '没有命中关键词' })
      const window = sliceLines(lines, hit.lineStart, hit.lineEnd)
      return sendJson(res, 200, { ok: true, name: found.doc.name, ...window, hits: hit.hits })
    }
    const from = clamp(Number(url.searchParams.get('lineStart') ?? 1), 1, Math.max(1, lines.length))
    const to = clamp(Number(url.searchParams.get('lineEnd') ?? from + 199), from, Math.max(from, lines.length))
    const window = sliceLines(lines, from, to)
    sendJson(res, 200, { ok: true, name: found.doc.name, ...window })
  }

  /**
   * The chapter tree for one document, and one chapter's card.
   *
   * Deliberately the same source of truth as `kb_overview(doc_id, section_id)`:
   * if the panel showed a different tree than the agent reads, a human could
   * not tell whether a chapter is really digested or merely listed. `section`
   * switches the response from "tree" to "that chapter's card".
   */
  async function handleDocTree(url, res) {
    const kbId = url.searchParams.get('kbId') ?? ''
    const docId = url.searchParams.get('docId') ?? ''
    if (!isKbId(kbId) || !isDocId(docId)) return sendJson(res, 400, { ok: false, error: '参数非法' })
    const found = await store.getDoc(kbId, docId)
    if (found === null) return sendJson(res, 404, { ok: false, error: '文档不存在' })
    const tree = await wiki.readTree(kbId, docId)
    const sectionId = (url.searchParams.get('section') ?? '').trim()

    if (sectionId !== '') {
      const unit = tree?.units.find((entry) => entry.id === sectionId)
      if (unit === undefined) {
        return sendJson(res, 404, { ok: false, error: `没有章节 ${sectionId}，可能还在构建或计划已重建` })
      }
      const card = await wiki.readSection(kbId, docId, sectionId)
      return sendJson(res, 200, { ok: true, section: unit, card })
    }

    sendJson(res, 200, {
      ok: true,
      doc: {
        docId,
        name: found.doc.name,
        status: found.doc.status,
        pages: found.doc.pages ?? 0,
        headings: found.doc.headings ?? 0,
        scannedPages: found.doc.scannedPages ?? 0,
        summaryNote: found.doc.summaryNote ?? '',
        summaryStage: found.doc.summaryStage ?? '',
      },
      units: (tree?.units ?? []).map((unit) => ({
        id: unit.id,
        title: unit.title,
        level: unit.level ?? 1,
        anchor: unit.anchor ?? '',
        chars: unit.chars ?? 0,
        status: unit.status ?? 'pending',
        note: unit.note ?? '',
      })),
      overview: await wiki.readSummary(kbId, docId),
    })
  }

  async function handleRaw(url, res) {
    const kbId = url.searchParams.get('kbId') ?? ''
    const docId = url.searchParams.get('docId') ?? ''
    if (!isKbId(kbId) || !isDocId(docId)) return sendJson(res, 400, { ok: false, error: '参数非法' })
    const found = await store.getDoc(kbId, docId)
    if (found === null) return sendJson(res, 404, { ok: false, error: '文档不存在' })
    const file = store.rawFile(kbId, found.doc)
    let info
    try {
      info = await stat(file)
    } catch {
      return sendJson(res, 404, { ok: false, error: '原始文件已不存在' })
    }
    const mime = MIME.get(found.doc.ext) ?? 'application/octet-stream'
    const encoded = encodeURIComponent(found.doc.name)
    res.writeHead(200, {
      'content-type': mime,
      'content-length': info.size,
      'cache-control': 'no-store',
      'content-disposition': `inline; filename*=UTF-8''${encoded}`,
    })
    const stream = createReadStream(file)
    // A half-copied or locked original must end the response, not crash the
    // process with an unhandled stream error.
    stream.on('error', (error) => {
      logger?.warn?.(`dsh-kb-layers: 读取原文件失败（${found.doc.name}）：${String(error?.message ?? error)}`)
      try {
        res.destroy()
      } catch {
        /* the socket may already be gone */
      }
    })
    res.on('close', () => stream.destroy())
    stream.pipe(res)
  }

  async function handleImage(url, res) {
    const kbId = url.searchParams.get('kbId') ?? ''
    const docId = url.searchParams.get('docId') ?? ''
    // `Math.max(1, NaN)` is NaN, and NaN would reach the cache filename and the
    // Python argv. Clamp exactly like the `kb_inspect_raw` tool does.
    const page = clamp(Math.trunc(Number(url.searchParams.get('page') ?? 1)) || 1, 1, 5000)
    if (!isKbId(kbId) || !isDocId(docId)) return sendJson(res, 400, { ok: false, error: '参数非法' })
    const found = await store.getDoc(kbId, docId)
    if (found === null) return sendJson(res, 404, { ok: false, error: '文档不存在' })
    if (found.doc.ext !== 'pdf') return sendJson(res, 400, { ok: false, error: '只有 PDF 支持按页渲染' })
    const out = join(store.paths.cache(kbId), `${docId}-p${page}.png`)
    try {
      await stat(out)
    } catch {
      try {
        await python.run('pdf-page', store.rawFile(kbId, found.doc), out, String(page), { timeoutMs: 120_000 })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    }
    const buffer = await readFile(out)
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': buffer.length })
    res.end(buffer)
  }

  async function handleWiki(url, res) {
    const kbId = url.searchParams.get('kbId') ?? ''
    if (!isKbId(kbId)) return sendJson(res, 400, { ok: false, error: 'kbId 非法' })
    const kb = await store.getKb(kbId)
    if (kb === null) return sendJson(res, 404, { ok: false, error: '知识库不存在' })
    let index = ''
    try {
      index = await readFile(store.wikiIndexFile(kbId), 'utf8')
    } catch {
      index = await wiki.rebuildIndex(kbId)
    }
    // Only the map. Every document's summary used to be read and shipped here on
    // each open, while the panel never read the `summaries` field at all: on a
    // large library that was hundreds of file reads per SSE refresh for nothing.
    sendJson(res, 200, { ok: true, index })
  }

  /**
   * Retrieval tester for the panel.
   *
   * Deliberately the same merge the agent's `kb_search` uses: a preview that
   * ranks differently from the tool teaches the user the wrong thing about what
   * the library can answer.
   */
  async function handleSearch(url, res) {
    const kbId = url.searchParams.get('kbId') ?? ''
    if (!isKbId(kbId)) return sendJson(res, 400, { ok: false, error: 'kbId 非法' })
    const kb = await store.getKb(kbId)
    if (kb === null) return sendJson(res, 404, { ok: false, error: '知识库不存在' })
    const query = (url.searchParams.get('q') ?? '').trim()
    if (query === '') return sendJson(res, 400, { ok: false, error: '检索词不能为空' })
    const limit = clamp(Number(url.searchParams.get('limit')) || 10, 1, 30)
    const maxPerDoc = clamp(Number(url.searchParams.get('max_per_doc')) || 3, 1, 30)
    const { hits, modes, degraded } = mergeHits({
      kbs: [kb],
      engine,
      store,
      logger,
      query,
      docId: '',
      limit,
      maxPerDoc,
    })
    const mode = modes.has('and') ? 'AND' : modes.has('or') ? 'OR' : modes.has('card') ? 'CARD' : 'LIKE'
    const trees = new Map()
    const sectionOf = async (hit) => {
      if (hit.kind === 'card') return hit.sectionId ?? ''
      if (!trees.has(hit.docId)) trees.set(hit.docId, await wiki.readTree(kbId, hit.docId).catch(() => null))
      return sectionForHit(trees.get(hit.docId), hit)
    }
    const out = []
    for (const hit of hits) {
      const doc = kb.docs.find((entry) => entry.docId === hit.docId)
      out.push({
        docId: hit.docId,
        docName: doc?.name ?? hit.docId,
        kind: hit.kind,
        matchMode: hit.matchMode,
        sectionId: await sectionOf(hit),
        section: hit.kind === 'card' ? hit.title : hit.section,
        pageStart: hit.pageStart,
        pageEnd: hit.pageEnd,
        lineStart: hit.lineStart,
        lineEnd: hit.lineEnd,
        figure: Number(hit.pageStart) > 0 && Array.isArray(doc?.figurePages) && doc.figurePages.includes(hit.pageStart),
        text: snippet(hit.text, query, 360),
      })
    }
    sendJson(res, 200, { ok: true, query, mode, degraded, hits: out })
  }

  /**
   * Queue the knowledge layer for every document that still needs it.
   *
   * The common case is a batch import (whose summaries were deferred) plus a
   * handful of chapters that failed on a flaky route. Documents without any
   * extracted text are rebuilt instead of re-summarized.
   */
  async function handleFinish(req, res) {
    const body = await readBody(req)
    const { kbId } = body ?? {}
    if (!isKbId(kbId)) return sendJson(res, 400, { ok: false, error: 'kbId 非法' })
    const kb = await store.getKb(kbId)
    if (kb === null) return sendJson(res, 404, { ok: false, error: '知识库不存在' })
    if (!wiki.enabled) return sendJson(res, 400, { ok: false, error: '摘要功能已关闭' })
    let queued = 0
    const skipped = []
    for (const doc of kb.docs) {
      if (['queued', 'parsing', 'indexing', 'summarizing', 'enriching'].includes(doc.status)) {
        skipped.push(doc.name)
        continue
      }
      const indexed = Number(doc.chunks) > 0 && (await exists(store.extractedFile(kbId, doc.docId)))
      const needsSummary =
        doc.summaryPending === true ||
        String(doc.summaryNote ?? '').trim() !== '' ||
        Number(doc.summarySegments ?? 0) === 0
      if (doc.status === 'failed' && !indexed) {
        await store.updateDoc(kbId, doc.docId, { status: 'queued', error: '' })
        if (pipeline.enqueue(kbId, doc.docId, { reason: 'rebuild' }) !== false) queued += 1
      } else if (indexed && (doc.status === 'failed' || needsSummary)) {
        await store.updateDoc(kbId, doc.docId, { status: 'queued', error: '', summaryPending: false })
        if (pipeline.enqueue(kbId, doc.docId, { reason: 'summary' }) !== false) queued += 1
      } else {
        skipped.push(doc.name)
      }
    }
    hub.broadcast({ type: 'kb', kbId })
    sendJson(res, 200, { ok: true, queued, skipped })
  }

  /** Which providers and models the summary route can be pinned to, right now. */
  async function handleModels(res) {
    let routes = []
    try {
      routes = await wiki.listRoutes()
    } catch {
      /* llm absent: answer with an empty list rather than a failed panel */
    }
    sendJson(res, 200, { ok: true, routes, choice: wiki.describeChoice() })
  }

  async function handleSaveModel(req, res) {
    const body = await readBody(req)
    const provider = String(body?.provider ?? '').trim()
    const model = String(body?.model ?? '').trim()
    if (provider === '' || model === '') return sendJson(res, 400, { ok: false, error: 'provider 和 model 都不能为空' })
    const known = await wiki.listRoutes()
    const route = known.find((entry) => entry.provider === provider)
    if (route === undefined) return sendJson(res, 400, { ok: false, error: `没有已注册的 provider：${provider}` })
    if (route.models.length > 0 && !route.models.some((item) => item.id === model)) {
      return sendJson(res, 400, { ok: false, error: `${provider} 没有模型 ${model}` })
    }
    try {
      await wiki.saveRoute(provider, model)
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
    hub.broadcast({ type: 'kb-list' })
    logger?.info?.(`dsh-kb-layers: 摘要模型固定为 ${provider}/${model}`)
    // Report what was just persisted, not what this instance currently reads:
    // the config write only takes effect once the Loader reconciles, and echoing
    // the old value here makes the panel show the previous choice right after a
    // successful save.
    sendJson(res, 200, {
      ok: true,
      choice: { provider, model, source: 'pinned', pinnedMissing: '', configured: { provider, model } },
    })
  }

  /**
   * The editable config surface.
   *
   * DSH renders no schema-driven settings form, so the panel owns one: the Host
   * decides which fields may be written and within which bounds, the client
   * renders whatever it receives. Saving goes through the config editor, so the
   * value lands in the profile's patch and the plugin restarts to apply it.
   */
  async function handleConfigGet(res) {
    let writable = false
    try {
      writable = ctx !== undefined && configEntry(ctx) !== undefined
    } catch {
      writable = false
    }
    sendJson(res, 200, { ok: true, root: store.root, writable, fields: EDITABLE, values: readValues(config) })
  }

  /**
   * Write the panel's config patch.
   *
   * Two surfaces render the same form (the bundle's page in the Plugin Manager
   * and the panel's own settings page), and they hold independent drafts. The
   * write is therefore optimistic: the caller sends `expected`, the values it
   * loaded, and a key that moved underneath it is a conflict rather than a
   * silent overwrite. Only the keys being written are compared, so a stale
   * draft never clobbers an unrelated field.
   */
  async function handleConfigPost(req, res) {
    const body = await readBody(req)
    const checked = validatePatch(body?.patch)
    if (checked.error !== undefined) return sendJson(res, 400, { ok: false, error: checked.error })
    if (ctx === undefined) return sendJson(res, 501, { ok: false, error: '当前上下文不支持保存配置' })
    const current = readValues(config)
    const expected = body?.expected
    if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
      const stale = Object.keys(checked.patch).filter((key) => {
        if (!Object.hasOwn(expected, key)) return false
        const want = expected[key]
        const now = current[key]
        if (typeof now === 'number') return Number(want) !== now
        if (typeof now === 'boolean') return want !== now
        return String(want ?? '').trim() !== String(now ?? '').trim()
      })
      if (stale.length > 0) {
        return sendJson(res, 409, {
          ok: false,
          error: `这些配置在别处被改过了，请先重新读取：${stale.join(', ')}`,
          stale,
          values: current,
        })
      }
    }
    try {
      await saveConfig(ctx, checked.patch)
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
    logger?.info?.(`dsh-kb-layers: 配置已更新（${Object.keys(checked.patch).join(', ')}），插件将重载`)
    hub.broadcast({ type: 'kb-list' })
    // Report what was persisted, not what this instance still reads: the write
    // only lands after the Loader reconciles the row.
    sendJson(res, 200, { ok: true, values: { ...current, ...checked.patch }, saved: checked.patch, restart: true })
  }

  async function handleMountsGet(url, res) {
    const sessionId = url.searchParams.get('sessionId') ?? ''
    const kbIds = await store.mountsOf(sessionId)
    sendJson(res, 200, { ok: true, kbIds })
  }

  async function handleMountsPost(req, res) {
    const body = await readBody(req)
    const sessionId = String(body?.sessionId ?? '')
    if (sessionId === '') return sendJson(res, 400, { ok: false, error: 'sessionId 必填' })
    const kbIds = await store.setMounts(sessionId, body?.kbIds)
    hub.broadcast({ type: 'mounts', sessionId, kbIds })
    sendJson(res, 200, { ok: true, kbIds })
  }

  /**
   * Client-side failure intake.
   *
   * The Web half runs in a browser this Host cannot read, so a thrown render or
   * a rejected promise leaves no trace here. The client posts what it caught and
   * the host keeps it next to the library data, where a normal log read finds it.
   */
  async function handleClientReport(req, res) {
    const body = await readBody(req)
    const entry = {
      at: new Date().toISOString(),
      kind: String(body?.kind ?? 'unknown'),
      message: String(body?.message ?? ''),
      stack: String(body?.stack ?? '').slice(0, 8000),
      url: String(body?.url ?? ''),
    }
    logger?.warn?.(`dsh-kb-layers: 客户端异常 [${entry.kind}] ${entry.message}`)
    try {
      const file = join(store.root, '.runtime', 'client-errors.log')
      await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch {
      /* reporting must never fail the request */
    }
    sendJson(res, 200, { ok: true })
  }

  return async function handle(req, res) {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad url' })
    }
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] !== 'kb') return sendJson(res, 404, { ok: false, error: 'not found' })
    const rest = parts.slice(1).join('/')
    const method = req.method ?? 'GET'

    try {
      if (rest === 'health') {
        if (method !== 'GET') return methodNotAllowed(res)
        return await handleHealth(res)
      }
      if (rest === 'events') {
        if (method !== 'GET') return methodNotAllowed(res)
        hub.attach(req, res)
        return
      }
      if (rest === 'list') {
        if (method !== 'GET') return methodNotAllowed(res)
        return await handleList(res)
      }
      if (rest === 'create') {
        if (method !== 'POST') return methodNotAllowed(res)
        return await handleCreate(req, res)
      }
      if (rest === 'update') {
        if (method !== 'POST') return methodNotAllowed(res)
        return await handleUpdate(req, res)
      }
      if (rest === 'delete') {
        if (method !== 'POST') return methodNotAllowed(res)
        return await handleDeleteKb(req, res)
      }
      if (rest === 'doc/list') {
        if (method !== 'GET') return methodNotAllowed(res)
        return await handleDocList(url, res)
      }
      if (rest === 'doc/upload') {
        if (method !== 'POST') return methodNotAllowed(res)
        return await handleUpload(req, res, url)
      }
      if (rest === 'doc/delete') {
        if (method !== 'POST') return methodNotAllowed(res)
        return await handleDocDelete(req, res)
      }
      if (rest === 'doc/rebuild') {
        if (method !== 'POST') return methodNotAllowed(res)
        return await handleDocRebuild(req, res)
      }
      if (rest === 'doc/summarize') {
        if (method !== 'POST') return methodNotAllowed(res)
        return await handleDocSummarize(req, res)
      }
      if (rest === 'doc/finish') {
        if (method !== 'POST') return methodNotAllowed(res)
        return await handleFinish(req, res)
      }
      if (rest === 'doc/source') {
        if (method !== 'GET') return methodNotAllowed(res)
        return await handleSource(url, res)
      }
      if (rest === 'doc/tree') {
        if (method !== 'GET') return methodNotAllowed(res)
        return await handleDocTree(url, res)
      }
      if (rest === 'doc/raw') {
        if (method !== 'GET') return methodNotAllowed(res)
        return await handleRaw(url, res)
      }
      if (rest === 'doc/image') {
        if (method !== 'GET') return methodNotAllowed(res)
        return await handleImage(url, res)
      }
      if (rest === 'wiki') {
        if (method !== 'GET') return methodNotAllowed(res)
        return await handleWiki(url, res)
      }
      if (rest === 'search') {
        if (method !== 'GET') return methodNotAllowed(res)
        return await handleSearch(url, res)
      }
      if (rest === 'client-report') {
        if (method !== 'POST') return methodNotAllowed(res)
        return await handleClientReport(req, res)
      }
      if (rest === 'models') {
        if (method === 'GET') return await handleModels(res)
        if (method === 'POST') return await handleSaveModel(req, res)
        return methodNotAllowed(res)
      }
      if (rest === 'config') {
        if (method === 'GET') return await handleConfigGet(res)
        if (method === 'POST') return await handleConfigPost(req, res)
        return methodNotAllowed(res)
      }
      if (rest === 'session/mounts') {
        if (method === 'GET') return await handleMountsGet(url, res)
        if (method === 'POST') return await handleMountsPost(req, res)
        return methodNotAllowed(res)
      }
      return sendJson(res, 404, { ok: false, error: `unknown route ${rest}` })
    } catch (error) {
      logger?.warn?.(`dsh-kb-layers: ${req.method} ${url.pathname} 失败：${String(error?.message ?? error)}`)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      else
        try {
          res.end()
        } catch {
          /* the socket is already gone */
        }
    }
  }
}
