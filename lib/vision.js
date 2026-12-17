/**
 * The visual layer: one note per visual unit, written by a multimodal model.
 *
 * A slide is usually a picture with six words on it. The text extractor keeps
 * the six words and the picture is lost to retrieval: asking "which page has the
 * 500 kV wiring diagram" cannot work when the answer is pixels. So the picture
 * is rendered, described, and the description goes into the same card index the
 * chapter cards use.
 *
 * One layer, two kinds of unit — the only thing that differs per file type is
 * how the picture is obtained and when it is worth one:
 *
 *   - `page`  (PDF / PPTX / PPT): the whole page, rendered from a cached PDF.
 *     A figure page is a candidate only when its *effective* text is thin, so a
 *     reporting page full of prose does not cost a call in `sparse` mode.
 *   - `image` (DOCX / legacy DOC): the picture the extractor already exported,
 *     because Word is reflowed: forcing it through PDF would both add an Office
 *     dependency and strip the picture away from the chapter and line it lives
 *     in. The three to five lines around the marker are sent along — that is
 *     where "图 3-2 某系统的部署拓扑" and the surrounding explanation sit, and a
 *     model aligns a diagram to its terminology far better with them.
 *
 * Two boundaries are deliberate:
 *
 *   - The note is retrieval bait, not a source. It says "this page shows two
 *     parallel links with gateways LB-01/LB-02"; the exact tick marks and device
 *     ids still come from `kb_inspect_raw` → `read_image`. A model that misreads
 *     a scale would otherwise become a citation.
 *   - Every unit is its own file on disk with its own status, so a crash, a
 *     restart or one refused image costs that unit and not the run. The files
 *     live under `wiki/<docId>/`, which the delete path already removes.
 *
 * The layer never blocks retrieval: a missing model, a text-only model, a
 * machine that cannot render, or a refused image all end with the document
 * `searchable` and a note saying why. That is the same rule the summary layer
 * follows, and for the same reason — a usable document must not go dark because
 * an optional stage failed.
 */
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureRenderPdf } from './extract.js'
import { pickEffort, readModelLimits } from './model-budget.js'
import { clamp, ensureDir, oneLine, readJson, writeJsonAtomic, writeTextAtomic } from './util.js'

export const VISION_MODES = ['off', 'sparse', 'all']

/**
 * A note is ~150-350 characters, but a reasoning model spends output tokens
 * thinking before it writes any. The original 1200-token cap was sized for the
 * visible note alone; on a reasoning route the thinking consumed it and the
 * call ended with an empty (or half-finished) body. These two numbers follow the
 * summary layer's per-card policy: start small enough to stay cheap on an
 * ordinary model, then double on truncation up to the model's declared limit.
 */
const NOTE_BASE_TOKENS = 4096
const NOTE_CAP_TOKENS = 32_768
const MAX_DECLARED_CAP = 65_536
/** Finish reasons that mean "the output budget ran out", across adapters. */
const TRUNCATED_FINISH = new Set(['max-tokens', 'length'])
/** Transient transport/provider failures worth one or two retries at the same budget. */
const TRANSIENT_FAILURE =
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|\bterminated\b|fetch failed|Connection error|network error|other side closed|unexpected end of file|rate.?limit|too many requests|\b(?:429|500|502|503|504)\b|overloaded|temporarily unavailable/i

const SYSTEM = [
  '你是文档的读图助手。',
  '只描述图面上确实存在的内容，不要补充原图没有出现的数字、结论或部件名。',
  '看不清的地方直接写“看不清”，不要猜。',
  '输出 Markdown 正文，不要代码围栏，不要客套话。',
].join('\n')

const PAGE_MARK = /^\s*<!--\s*(?:page|slide):(\d+)\s*-->\s*$/
const MARKER_ONLY = /^\s*<!--[^>]*-->\s*$/
const IMAGE_MARK = /^\s*<!--\s*image:([^\s>]+)\s*-->\s*$/
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/
/** Formats the attachment service can hand to a model. */
const RASTER = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
])

/**
 * Per-page character budget of the extracted text.
 *
 * Counting in JavaScript rather than asking the extractor keeps one threshold
 * for PDF and PPT at once, and makes the "is this a picture page?" decision
 * follow the configured setting instead of a value baked into Python.
 */
export function pageTextStats(markdown) {
  const chars = new Map()
  let maxPage = 0
  let page = 0
  for (const raw of String(markdown ?? '').split(/\r?\n/)) {
    const mark = PAGE_MARK.exec(raw)
    if (mark !== null) {
      page = Number(mark[1])
      if (page > maxPage) maxPage = page
      if (!chars.has(page)) chars.set(page, 0)
      continue
    }
    if (MARKER_ONLY.test(raw)) continue
    if (page === 0) continue
    chars.set(page, (chars.get(page) ?? 0) + raw.trim().length)
  }
  return { chars, maxPage }
}

/**
 * The "this page is a picture" budget.
 *
 * A landscape slide carries a title, a footer and a dozen labels inside the
 * drawing, so it reads as 60–120 characters of text even when the drawing is the
 * whole content. Judging it against a portrait-manual budget drops most real
 * architecture diagrams, which is exactly the page this layer exists for. The
 * configured threshold stays the floor; a landscape document gets 180.
 */
export function effectiveThreshold(doc, threshold) {
  const base = clamp(Number(threshold ?? 120) || 0, 0, 10000)
  if (doc?.landscape !== true) return base
  return Math.max(base, 180)
}

/** Pages the extractor says carry a picture, a scan or a vector drawing. */
function picturePages(doc) {
  const pages = new Set()
  for (const list of [doc?.figurePages, doc?.vectorPages, doc?.scannedList]) {
    for (const value of Array.isArray(list) ? list : []) {
      const page = Number(value)
      if (page > 0) pages.add(page)
    }
  }
  return pages
}

/**
 * Picture units inside an extracted Word document.
 *
 * The marker sits where the picture was in the flow, so the lines around it are
 * the caption and the paragraph that explains it — the strongest grounding a
 * model can get without rendering anything.
 */
function imageUnits(markdown, context = 4) {
  const lines = String(markdown ?? '').split(/\r?\n/)
  const units = []
  let page = 0
  const headingPath = []
  let seen = 0
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const pageMark = PAGE_MARK.exec(raw)
    if (pageMark !== null) {
      page = Number(pageMark[1])
      continue
    }
    const heading = HEADING.exec(raw)
    if (heading !== null) {
      headingPath.length = Math.max(0, heading[1].length - 1)
      headingPath[heading[1].length - 1] = heading[2].trim()
      continue
    }
    const marker = IMAGE_MARK.exec(raw)
    if (marker === null) continue
    seen += 1
    // Numbered by position in the document, not by the digits in the file name:
    // the PowerPoint extractor restarts `img01` on every slide, so trusting the
    // name would give two different pictures the same resume key and let one
    // note overwrite the other.
    const id = `img${String(seen).padStart(2, '0')}`
    const near = []
    for (let at = Math.max(0, index - context); at < Math.min(lines.length, index + context + 1); at += 1) {
      const line = lines[at]
      if (line.trim() === '' || MARKER_ONLY.test(line) || HEADING.test(line)) continue
      near.push(line.trim())
    }
    units.push({
      id,
      kind: 'image',
      image: marker[1],
      line: index + 1,
      page,
      section: headingPath.filter(Boolean).join(' / '),
      context: near.join('\n').slice(0, 1200),
    })
  }
  return units
}

/**
 * Which units are worth one model call.
 *
 * `sparse` is the default because it is the case text extraction cannot serve at
 * all: a picture page with almost no words. `all` costs one call per picture page
 * and exists for the reporting deck where the drawing sits next to plenty of
 * prose but still holds the conclusion — the curve, the arrow, the red box.
 * Word pictures are always whole units: there is no page to be thin or not.
 */
export function selectVisionUnits(markdown, doc, options = {}) {
  const mode = VISION_MODES.includes(options.mode) ? options.mode : 'sparse'
  if (mode === 'off') return []
  const maxUnits = clamp(Number(options.maxUnits ?? options.maxPages ?? 80) || 80, 1, 500)
  const threshold = effectiveThreshold(doc, options.threshold)
  if (doc?.ext === 'docx' || doc?.ext === 'doc') {
    return imageUnits(markdown).slice(0, maxUnits)
  }
  const pictures = picturePages(doc)
  if (pictures.size === 0) return []
  const stats = pageTextStats(markdown)
  const ceiling = Math.max(stats.maxPage, ...pictures)
  const units = []
  for (const page of [...pictures].sort((a, b) => a - b)) {
    if (page < 1 || page > ceiling) continue
    const chars = stats.chars.get(page) ?? 0
    const scanned = Array.isArray(doc?.scannedList) && doc.scannedList.map(Number).includes(page)
    if (mode === 'sparse' && !scanned && chars >= threshold) continue
    units.push({
      id: `p${String(page).padStart(3, '0')}`,
      kind: 'page',
      page,
      chars,
      reason: scanned ? 'scanned' : chars < threshold ? 'sparse-figure' : 'figure',
    })
    if (units.length >= maxUnits) break
  }
  return units
}

/** Kept as the page-only name other callers may already import. */
export function selectVisionPages(markdown, doc, options = {}) {
  return selectVisionUnits(markdown, doc, options)
    .filter((unit) => unit.kind === 'page')
    .map((unit) => unit.page)
}

/**
 * Errors that mean "this route will never accept an image", not "this unit
 * failed". Retrying the next unit only spends another call to learn the same
 * thing, so the run stops and the reason is recorded once.
 */
function refusedForVision(text) {
  const value = String(text ?? '')
  return (
    /multimodal|modality/i.test(value) ||
    /(?:does\s*not|doesn'?t|not)\s+support[^.]{0,48}(?:image|vision|图片|图像)/i.test(value) ||
    /(?:image|vision|图片|图像)[^.]{0,32}(?:not\s+support|unsupported|not\s+allowed|not\s+accepted|invalid)/i.test(value)
  )
}

/** A dead credential or an empty balance does not recover mid-run either. */
function routeIsDead(text) {
  const value = String(text ?? '')
  return /Insufficient Balance|Unauthorized|invalid[_ ]api[_ ]key|MissingSessionID|quota|余额|欠费/i.test(value)
}

function normalizeMode(value) {
  const mode = String(value ?? '').trim().toLowerCase()
  return VISION_MODES.includes(mode) ? mode : 'sparse'
}

/**
 * What to tell the user when the page cannot be rendered.
 *
 * "Close PowerPoint and retry" and "install a converter" are different
 * instructions, and the pipeline only knows which one applies because
 * `ensureRenderPdf` reports the reason instead of an empty result.
 */
export function renderRefusalNote(reason) {
  if (reason === 'busy') {
    return 'PowerPoint/WPS 正开着，无法在不碰用户窗口的前提下整页渲染：识图跳过；关掉后点「重建摘要」可补上'
  }
  if (reason === 'timeout') return '整页渲染超时：识图跳过，稍后点「重建摘要」可重试'
  if (reason === 'failed') return '整页渲染失败：识图跳过，需要看图请用 kb_inspect_raw 查看导出的散图'
  if (reason === 'unsupported') return '这种文件没有可渲染的页面（不是 PDF/PPT）'
  return '本机没有可用的 PowerPoint/WPS/LibreOffice，无法整页渲染：识图跳过，需要看图请用 kb_inspect_raw 查看导出的散图'
}

export function createVision({ ctx, config, store, logger, python }) {
  const mode = normalizeMode(config?.visionMode)
  const enabled = mode !== 'off'
  const threshold = clamp(Number(config?.visionSparseThreshold ?? 120) || 0, 0, 10000)
  const maxUnits = clamp(Number(config?.visionMaxPages ?? 80) || 80, 1, 500)
  const concurrency = clamp(Number(config?.visionConcurrency ?? 2) || 2, 1, 4)
  const maxTokensOverride = clamp(Number(config?.visionMaxTokens ?? 0) || 0, 0, MAX_DECLARED_CAP)
  // '' = pick the cheapest effort the model declares; 'default' = do not send an
  // effort at all; anything else is passed through verbatim.
  const effortOverride = String(config?.visionReasoningEffort ?? '').trim()

  // Process-wide: a route that refused an image refuses every document's images.
  // Remembered once so the next upload does not pay a call to find out again.
  let fused = ''

  const visionDir = (kbId, docId) => join(store.docWikiDir(kbId, docId), 'vision')
  const stateFile = (kbId, docId) => join(store.docWikiDir(kbId, docId), 'vision.json')
  const noteFile = (kbId, docId, id) => join(visionDir(kbId, docId), `${String(id).replace(/[^0-9a-z]/gi, '')}.md`)

  /** One writer per document, so concurrent units cannot clobber `vision.json`. */
  const locks = new Map()
  function persistLock(kbId, docId) {
    const key = `${kbId}/${docId}`
    let lock = locks.get(key)
    if (lock === undefined) {
      let tail = Promise.resolve()
      lock = (task) => {
        const run = tail.then(task, task)
        tail = run.then(
          () => undefined,
          () => undefined,
        )
        return run
      }
      locks.set(key, lock)
    }
    return lock
  }

  async function readState(kbId, docId) {
    const state = await readJson(stateFile(kbId, docId), null)
    if (state === null || typeof state !== 'object' || typeof state.pages !== 'object' || state.pages === null) {
      return { version: 1, docId, mode, model: '', note: '', updatedAt: 0, pages: {} }
    }
    return {
      version: 1,
      docId,
      mode: String(state.mode ?? mode),
      model: String(state.model ?? ''),
      note: String(state.note ?? ''),
      updatedAt: Number(state.updatedAt) || 0,
      pages: state.pages,
    }
  }

  async function writeState(kbId, docId, state) {
    return persistLock(kbId, docId)(() => {
      state.updatedAt = Date.now()
      return writeJsonAtomic(stateFile(kbId, docId), state)
    })
  }

  /**
   * Which model reads the pictures.
   *
   * Pinned on purpose, exactly like the summary route: background work must not
   * follow the chat model, or switching the conversation to a text-only model
   * turns every later upload into a run of refused pages. An empty pin falls
   * back to the summary route and then to the default model, which is the right
   * order — most people have no separate vision model, and the summary route is
   * the model they already chose for background work.
   */
  function resolveRoute() {
    const pinned = {
      provider: String(config?.visionProvider ?? '').trim(),
      model: String(config?.visionModel ?? '').trim(),
    }
    if (pinned.provider !== '' && pinned.model !== '') return { ...pinned, source: 'vision' }
    const summary = {
      provider: String(config?.summaryProvider ?? '').trim(),
      model: String(config?.summaryModel ?? '').trim(),
    }
    if (summary.provider !== '' && summary.model !== '') return { ...summary, source: 'summary' }
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
      if (selection?.provider && selection?.model) {
        return { provider: String(selection.provider), model: String(selection.model), source: 'default' }
      }
    } catch {
      /* no default model service in this composition */
    }
    return null
  }

  /**
   * Does the route declare image input?
   *
   * `inputModalities` is authoritative when the adapter publishes it: trying a
   * text-only route costs a real call and returns a provider error whose text
   * differs per gateway. When it is absent the capability is unknown, so the
   * first unit is the probe and `refusedForVision` catches the answer.
   */
  async function declaresImageInput(route) {
    try {
      const llm = ctx.get('llm')
      if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return true
      const info = await llm.resolveModelInfo(route.provider, route.model)
      const modalities = Array.isArray(info?.inputModalities) ? info.inputModalities : []
      if (modalities.length === 0) return true
      return modalities.map((entry) => String(entry)).includes('image')
    } catch {
      return true
    }
  }

  /**
   * The output budget and thinking level for one note.
   *
   * `visionMaxTokens` overrides the starting budget; 0 means automatic, starting
   * at 4096 and capping at the model's declared output limit (at most 32768
   * unless the user asks for more). Every retry doubles the budget; the cap is
   * the same value summary uses so a thinking model cannot spend forever.
   */
  async function resolveBudgets(route) {
    const limits = await readModelLimits(ctx.get('llm'), route)
    const modelCap = limits.maxTokens > 0 ? Math.min(MAX_DECLARED_CAP, limits.maxTokens) : NOTE_CAP_TOKENS
    const base = maxTokensOverride > 0 ? maxTokensOverride : Math.min(NOTE_BASE_TOKENS, modelCap)
    const cap = Math.max(base, modelCap)
    return {
      maxTokens: base,
      cap,
      modelMaxTokens: limits.maxTokens,
      reasoningEffort: pickEffort(limits.efforts, effortOverride),
    }
  }

  /**
   * One multimodal call.
   *
   * The image travels as a durable attachment reference (`{type:'image',
   * attachment}`), which is what this Harness's content-block union accepts —
   * there is no inline base64 field, and the adapter resizes the stored object
   * itself. That is also why the byte budget matters here: `saveImage` validates
   * the encoded raster before any request is built.
   */
  async function readStream(route, prompt, attachment, signal, budget, effort, sessionId) {
    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('llm 服务不可用')
    const parts = []
    let failure = ''
    let finish = 'stop'
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      system: SYSTEM,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image', attachment },
          ],
        },
      ],
      maxTokens: budget,
      temperature: 0.1,
      // Omitting this is not neutral: the adapter then applies the provider's
      // default, which is tuned for hard reasoning. See pickEffort.
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      // Same stable per-document channel the summary layer uses: a gateway that
      // routes per session then keeps one document on one route.
      ...(sessionId === undefined ? {} : { sessionId }),
      signal,
    })
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta') parts.push(String(chunk.text ?? ''))
      else if (chunk?.type === 'finish') {
        finish = String(chunk.reason?.kind ?? 'stop')
        if (chunk.reason?.kind === 'error') failure = String(chunk.reason.failure?.message ?? '模型调用失败')
        else if (chunk.reason?.kind === 'aborted') failure = '模型调用被取消'
      }
    }
    if (failure !== '') throw new Error(failure)
    return { text: parts.join('').trim(), finish }
  }

  /**
   * Ask for one note, escalating the budget on truncation and retrying
   * transient transport failures at the same budget.
   *
   * A truncated body is never a result — not even a non-empty one. The old
   * caller only rejected empty text, so a note cut off mid-sentence was saved
   * as `done` and indexed; now anything ending in max-tokens/length is retried
   * with twice the budget and, if the cap is reached, thrown as an error.
   */
  async function callModel(route, prompt, attachment, signal, startBudget, cap, effort, sessionId) {
    let budget = startBudget
    let lastFinish = ''
    let best = ''
    let bestFinish = ''
    let transientLeft = 2
    for (;;) {
      try {
        const result = await readStream(route, prompt, attachment, signal, budget, effort, sessionId)
        lastFinish = result.finish
        if (result.text !== '' && !TRUNCATED_FINISH.has(String(result.finish).toLowerCase())) {
          return { text: result.text, finish: result.finish, budget }
        }
        if (result.text.length > best.length) {
          best = result.text
          bestFinish = result.finish
        }
      } catch (error) {
        const message = String(error?.message ?? error)
        if (signal?.aborted || transientLeft <= 0 || routeIsDead(message) || !TRANSIENT_FAILURE.test(message)) {
          throw error
        }
        transientLeft -= 1
        await new Promise((resolve) => setTimeout(resolve, 800 * (3 - transientLeft)))
        continue
      }
      if (budget >= cap) break
      budget = Math.min(cap, budget * 2)
    }
    const tried = `，已尝试到 ${budget} token；可调大 visionMaxTokens`
    if (best !== '') throw new Error(`模型输出被截断（finish=${bestFinish || 'max-tokens'}${tried}）`)
    throw new Error(`模型返回空内容（finish=${lastFinish || 'stop'}，budget=${budget}；可调大 visionMaxTokens 或降低 visionReasoningEffort）`)
  }

  function buildPrompt({ doc, unit, total }) {
    const lines = [
      `文档：${doc.name}`,
      unit.kind === 'page'
        ? `页码：第 ${unit.page} 页${total > 0 ? `（共 ${total} 页）` : ''}`
        : `位置：第 ${unit.line} 行附近的插图${unit.page > 0 ? `（第 ${unit.page} 页）` : ''}`,
    ]
    if (unit.kind === 'page') {
      lines.push(
        unit.reason === 'scanned'
          ? '这一页没有文字层，图面几乎是全部信息。'
          : unit.reason === 'sparse-figure'
            ? `这一页正文只有 ${unit.chars ?? 0} 个字，图面几乎是全部信息。`
            : '这一页正文不少，图上的结论可能与正文互补。',
      )
    } else {
      if (unit.section !== '') lines.push(`所属章节：${unit.section}`)
      lines.push('图前后文字（可能就是图题与上下文，可用于对齐术语）：', unit.context === '' ? '（无）' : unit.context)
    }
    lines.push(
      '',
      '请只依据这张图与上面给出的上下文，写一段供检索定位用的视觉笔记，固定四段（每段 1-3 句，总长 150-350 字）：',
      '1. 页面类型：架构图 / 曲线图 / 现场照片 / 截图或表格 / 扫描件 / 混合',
      '2. 画面结构与结论：拓扑关系、趋势、红框或高亮的位置、流程走向',
      '3. 图中文字与关键参数：坐标轴、图例、型号、编号、数值、表格行列、条款词——照抄图上出现的文字',
      '4. 核对提示：是否含密集小字、模糊区域或必须看原图才能确认的细节；没有就写“无”',
    )
    return lines.join('\n')
  }

  /** Render one page of the cached PDF as a JPEG the attachment service accepts. */
  async function renderPage(pdfPath, page, outPath, scale = 'auto') {
    return python.run('pdf-page', pdfPath, outPath, `${page}:${scale}`, { timeoutMs: 120_000 })
  }

  /** The encoded bytes and media type for one unit, or a reason why there are none. */
  async function pictureFor({ kbId, doc, unit, pdf, scale = 'auto' }) {
    if (unit.kind === 'image') {
      const ext = String(unit.image).split('.').pop().toLowerCase()
      const mediaType = RASTER.get(ext)
      if (mediaType === undefined) {
        // .emf/.wmf and friends: the extractor converts them when it can, and
        // most gateways reject the raw metafile. Better a named gap than a 400.
        throw new Error(`图片是 .${ext} 矢量格式，模型不接受；请在原件里另存为 PNG 后重新上传`)
      }
      const path = join(store.paths.cache(kbId), unit.image)
      await access(path)
      return { data: await readFile(path), mediaType, name: unit.image }
    }
    const imagePath = join(store.paths.cache(kbId), `${doc.docId}-vision-p${String(unit.page).padStart(3, '0')}.jpg`)
    await renderPage(pdf.path, unit.page, imagePath, scale)
    return { data: await readFile(imagePath), mediaType: 'image/jpeg', name: `${doc.docId}-p${unit.page}.jpg` }
  }

  async function describeUnit({ kbId, doc, unit, pdf, total, route, budgets, signal }) {
    const attachments = ctx.get('attachments')
    if (attachments === undefined || typeof attachments.saveImage !== 'function') {
      throw new Error('当前宿主没有 attachments 服务，无法把图片交给模型')
    }
    let lastError = null
    // A 1600 px page is right for dense tables; a picture that still exceeds the
    // attachment limit is retried smaller rather than dropped, because half a
    // readable page beats a hole in the index.
    const attempts = unit.kind === 'page' ? ['auto', '1.2', '0.9'] : ['']
    for (const scale of attempts) {
      try {
        const picture = await pictureFor({ kbId, doc, unit, pdf, scale })
        const attachment = await attachments.saveImage({
          data: picture.data,
          mediaType: picture.mediaType,
          name: picture.name,
        })
        const result = await callModel(
          route,
          buildPrompt({ doc, unit, total }),
          attachment,
          signal,
          budgets.maxTokens,
          budgets.cap,
          budgets.reasoningEffort,
          `kb-${doc.docId}`,
        )
        return { text: result.text.trim(), finish: result.finish, budget: result.budget }
      } catch (error) {
        lastError = error
        const message = String(error?.message ?? error)
        // Only a *size* rejection can be fixed by rendering smaller. A refused
        // image, a dead route or a provider 500 answers the same way at every
        // scale, and retrying it spends two more calls to learn nothing.
        const sizeProblem = /too large|payload|exceeds?[^.]{0,24}(?:size|bytes|limit)|413|image[^.]{0,24}(?:big|large)/i.test(
          message,
        )
        if (unit.kind !== 'page' || !sizeProblem) break
      }
    }
    throw lastError ?? new Error('视觉笔记生成失败')
  }

  /**
   * Write the visual notes for one document.
   *
   * @returns {Promise<{status: string, done: number, total: number, model: string, note: string}>}
   */
  async function index({ kbId, doc, markdown, onProgress, force = false }) {
    if (!enabled) return { status: 'off', done: 0, total: 0, model: '', note: '' }
    const state = await readState(kbId, doc.docId)
    const units = selectVisionUnits(markdown, doc, { mode, threshold, maxUnits })
    // Resuming counts units that already have a note on disk: the file is the
    // resume point, so a note written by an interrupted run is never paid twice.
    // `complete` was not recorded before the truncation fix; a legacy done entry
    // may be a note cut off mid-sentence (the old caller accepted non-empty text
    // with finish=max-tokens), so legacy entries are regenerated once.
    const done = new Set()
    for (const [key, entry] of Object.entries(state.pages)) {
      if (force || entry?.status !== 'done') continue
      if (entry?.complete !== true) continue
      const text = await readFile(noteFile(kbId, doc.docId, key), 'utf8').catch(() => '')
      if (text.trim() !== '') done.add(key)
    }
    if (units.length === 0) {
      // Nothing to describe is the normal case for most documents (a markdown
      // note, a spreadsheet, a text-only PDF). Returning a note here would put a
      // warning badge on every one of them, which trains the user to ignore the
      // badge that actually matters.
      return { status: 'skipped', done: 0, total: 0, model: state.model, note: '' }
    }
    if (fused !== '') {
      return { status: 'unsupported', done: done.size, total: units.length, model: state.model, note: fused }
    }
    const route = resolveRoute()
    if (route === null) {
      // No model is a configuration fact the health payload already reports;
      // repeating it on every document is noise, not information.
      return { status: 'skipped', done: 0, total: units.length, model: '', note: '' }
    }
    const modelName = `${route.provider}/${route.model}`
    // A composition without the attachment service (headless, SDK, a stripped
    // profile) cannot hand an image to any model. Say it once here instead of
    // letting every page fail with the same error.
    const attachments = ctx.get('attachments')
    if (attachments === undefined || typeof attachments.saveImage !== 'function') {
      const note = '当前宿主没有 attachments 服务，无法把图片交给模型：识图跳过（检索与原文不受影响）'
      await writeState(kbId, doc.docId, { ...state, model: modelName, note })
      return { status: 'skipped', done: done.size, total: units.length, model: modelName, note }
    }
    if (!(await declaresImageInput(route))) {
      fused = `模型 ${modelName} 声明不支持图片输入，已跳过识图；可在设置里把 visionProvider/visionModel 指到多模态模型`
      logger?.info?.(`dsh-kb-layers: ${fused}`)
      await writeState(kbId, doc.docId, { ...state, model: modelName, note: fused })
      return { status: 'unsupported', done: done.size, total: units.length, model: modelName, note: fused }
    }
    // Only page units need a rendered whole page; Word pictures are already files.
    const needsPdf = units.some((unit) => unit.kind === 'page')
    const pdf = needsPdf
      ? await ensureRenderPdf({
          filePath: store.rawFile(kbId, doc),
          ext: doc.ext,
          cacheDir: store.paths.cache(kbId),
          docId: doc.docId,
        })
      : null
    if (needsPdf && pdf.path === undefined) {
      const note = renderRefusalNote(pdf.reason)
      await writeState(kbId, doc.docId, { ...state, model: modelName, note })
      return { status: 'skipped', done: done.size, total: units.length, model: modelName, note }
    }

    const stats = pageTextStats(markdown)
    const budgets = await resolveBudgets(route)
    const pending = units.filter((unit) => !done.has(unit.id))
    const total = units.length
    const controller = new AbortController()
    const waves = Math.ceil(pending.length / concurrency) + 1
    const timer = setTimeout(() => controller.abort(), Math.min(1_800_000, 90_000 + waves * 45_000))
    timer.unref?.()
    await ensureDir(visionDir(kbId, doc.docId))

    let finished = done.size
    let fatal = ''
    // Whether the fatal error was "this route refuses images" (a capability
    // problem the user fixes by picking another model) or "this route is dead"
    // (a credential/balance problem). The two need different status strings.
    let unsupported = ''
    let lastFailure = ''
    let streak = 0
    onProgress?.(finished, total)
    const queue = [...pending]
    const runOne = async (unit) => {
      if (fatal !== '') return
      try {
        const result = await describeUnit({
          kbId,
          doc,
          unit,
          pdf,
          total: stats.maxPage || total,
          route,
          budgets,
          signal: controller.signal,
        })
        const text = result.text
        await writeTextAtomic(noteFile(kbId, doc.docId, unit.id), `${text}\n`)
        state.pages[unit.id] = {
          status: 'done',
          // Only a call that ended cleanly reaches this branch. The marker lets
          // a later resume distinguish a real note from a legacy half-sentence.
          complete: true,
          finish: result.finish,
          budget: result.budget,
          at: Date.now(),
          chars: text.length,
          kind: unit.kind,
          // Where the unit sat, so a search hit can be anchored to a line even
          // after the run: a Word picture has no page number of its own.
          line: Number(unit.line) || 0,
          page: Number(unit.page) || 0,
        }
        streak = 0
      } catch (error) {
        const message = oneLine(String(error?.message ?? error), 200)
        if (refusedForVision(message)) {
          fused = `模型 ${modelName} 不接受图片输入（${message}），已停止剩余识图；可在设置里指定多模态模型`
          fatal = fused
          unsupported = fused
        } else if (routeIsDead(message)) {
          fatal = `视觉模型 ${modelName} 不可用：${message}`
        } else {
          state.pages[unit.id] = {
            status: 'failed',
            at: Date.now(),
            note: message,
            kind: unit.kind,
            line: Number(unit.line) || 0,
            page: Number(unit.page) || 0,
          }
          streak = message === lastFailure ? streak + 1 : 1
          lastFailure = message
        }
        logger?.warn?.(`dsh-kb-layers: ${doc.name} ${unit.id} 识图失败：${message}`)
      }
      finished += 1
      onProgress?.(finished, total)
      await writeState(kbId, doc.docId, { ...state, model: modelName, mode })
    }

    // A tiny pool rather than `Promise.all`: the image calls are the expensive
    // part and most gateways rate-limit past two or three at once.
    const size = Math.max(1, Math.min(concurrency, queue.length))
    const workers = []
    for (let slot = 0; slot < size; slot += 1) {
      workers.push(
        (async () => {
          for (;;) {
            const unit = queue.shift()
            if (unit === undefined || fatal !== '') return
            await runOne(unit)
          }
        })(),
      )
    }
    try {
      await Promise.all(workers)
    } finally {
      clearTimeout(timer)
    }

    const written = Object.values(state.pages).filter((entry) => entry?.status === 'done').length
    const failed = Object.values(state.pages).filter((entry) => entry?.status === 'failed').length
    const note = fatal !== '' ? fatal : failed > 0 ? `有 ${failed} 个单元识图失败（${oneLine(lastFailure, 80)}）` : ''
    await writeState(kbId, doc.docId, { ...state, model: modelName, mode, note })
    const status =
      fatal !== '' ? (unsupported !== '' ? 'unsupported' : 'failed') : failed > 0 ? (written > 0 ? 'partial' : 'failed') : 'done'
    return { status, done: written, total, model: modelName, note }
  }

  /**
   * Every finished note, shaped for the card index and the chapter cards.
   *
   * `sectionId` is `v005` for a page unit and `i03` for a picture unit, so a
   * search hit can be labelled without re-reading the unit list.
   */
  async function readNotes(kbId, docId) {
    const state = await readState(kbId, docId)
    const out = []
    for (const [key, entry] of Object.entries(state.pages)) {
      if (entry?.status !== 'done') continue
      const text = (await readFile(noteFile(kbId, docId, key), 'utf8').catch(() => '')).trim()
      if (text === '') continue
      const page = /^p(\d+)$/.exec(key)
      const image = /^img(\d+)$/.exec(key)
      out.push({
        id: key,
        kind: entry?.kind === 'image' ? 'image' : 'page',
        sectionId: page !== null ? `v${page[1]}` : `i${String(Number(image?.[1] ?? 0)).padStart(2, '0')}`,
        title:
          page !== null
            ? `P${Number(page[1])} 视觉笔记`
            : `${key} 视觉笔记${String(entry?.section ?? '').trim() === '' ? '' : `（${entry.section}）`}`,
        page: page === null ? Number(entry?.page) || 0 : Number(page[1]),
        line: Number(entry?.line) || 0,
        text,
      })
    }
    out.sort((a, b) => (a.page || 0) - (b.page || 0) || a.id.localeCompare(b.id))
    return out
  }

  /** One unit's note, for a targeted read. */
  async function readNote(kbId, docId, id) {
    const key = String(id ?? '').trim()
    if (key === '') return ''
    return (await readFile(noteFile(kbId, docId, key), 'utf8').catch(() => '')).trim()
  }

  async function describeState(kbId, docId) {
    const state = await readState(kbId, docId)
    const pages = Object.entries(state.pages)
    return {
      mode,
      enabled,
      model: state.model,
      note: state.note,
      done: pages.filter(([, entry]) => entry?.status === 'done').length,
      failed: pages.filter(([, entry]) => entry?.status === 'failed').length,
      updatedAt: state.updatedAt,
    }
  }

  return {
    enabled,
    mode,
    threshold,
    maxPages: maxUnits,
    concurrency,
    index,
    readNotes,
    readNote,
    describeState,
    describeModel: () => {
      if (!enabled) return ''
      const route = resolveRoute()
      return route === null ? '' : `${route.provider}/${route.model}`
    },
    /** Health payload: why the layer is idle, in the same shape as the summary one. */
    describe() {
      const route = resolveRoute()
      return {
        mode,
        enabled,
        model: route === null ? null : `${route.provider}/${route.model}`,
        routeSource: route?.source ?? 'none',
        fused,
        threshold,
        maxPages: maxUnits,
        concurrency,
        // The configured policy, before model limits are applied; the actual
        // per-document start/cap is resolved at call time from the model.
        maxTokensOverride,
        reasoningEffort: effortOverride === '' ? 'auto' : effortOverride,
      }
    },
  }
}
