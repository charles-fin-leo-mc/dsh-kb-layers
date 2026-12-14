/**
 * The four-stage agent tool chain.
 *
 * Every tool declares a full JSON Schema (top level `type: object` + properties
 * + a required array) because a hand-written registration is forwarded verbatim
 * into the request body: the flat "required inside the property" dialect works
 * on tolerant backends and fails the whole turn on strict ones.
 *
 * Each tool returns `{ text }`. The model reads text; keeping the output schema
 * to one string means a shape mismatch can never invalidate a whole entry.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { outlineOf } from './chunk.js'
import { ensureRenderPdf } from './extract.js'
import { mergeHits, sectionForHit, snippet } from './search.js'
import { findKeywordWindow, findPageRange, loadExtracted, sliceLines, splitLines } from './source.js'
import { clamp, formatBytes, isDocId, isKbId } from './util.js'

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    required: ['text'],
    properties: {
      text: { type: 'string', description: '给模型阅读的纯文本结果' },
    },
  },
  render(_args, value) {
    return [{ type: 'text', text: String(value?.text ?? '') }]
  },
}

function describeDoc(doc) {
  const bits = [doc.ext || '?', doc.pages ? `${doc.pages} 页` : '', doc.lines ? `${doc.lines} 行` : '', formatBytes(doc.bytes)]
  return `${doc.name}（${bits.filter(Boolean).join('，')}）doc_id=${doc.docId}`
}

function anchor({ docName, section, pageStart, pageEnd, lineStart, lineEnd }) {
  const parts = []
  if (docName) parts.push(`《${docName}》`)
  if (section) parts.push(`§${section}`)
  if (pageStart) parts.push(pageEnd && pageEnd !== pageStart ? `P${pageStart}-${pageEnd}` : `P${pageStart}`)
  if (lineStart) parts.push(lineEnd && lineEnd !== lineStart ? `L${lineStart}-${lineEnd}` : `L${lineStart}`)
  return parts.join(' · ')
}

// PowerPoint pages are `<!-- slide:N -->`; to every reader here they are pages.
const PAGE_MARK = /^\s*<!--\s*(?:page|slide):(\d+)/
const FIGURE_MARK = /^\s*<!--\s*figures:/
const IMAGE_MARK = /^\s*<!--\s*image:([^\s>]+)\s*-->\s*$/

/**
 * Figure pages touched by a read window, including the page the window starts
 * in the middle of.
 *
 * A window that begins below `<!-- page:N -->` used to start with `pageCursor =
 * 0`, so a `<!-- figures:N -->` marker on that page was silently dropped and the
 * agent never learned the diagram existed. The prefix scan finds the page the
 * window belongs to even when its marker is outside the window.
 */
function figurePagesAround(lines, lineStart, lineEnd) {
  let page = 0
  let pageMarkAt = -1
  for (let index = 0; index < Math.min(lines.length, lineStart - 1); index += 1) {
    const mark = PAGE_MARK.exec(lines[index])
    if (mark !== null) {
      page = Number(mark[1])
      pageMarkAt = index
    }
  }
  const pages = []
  // The figure marker sits directly under the page marker; when the requested
  // line range starts between them it is only visible in the prefix.
  for (let index = Math.max(0, pageMarkAt + 1); index < lineStart - 1; index += 1) {
    if (FIGURE_MARK.test(lines[index]) && page > 0) pages.push(page)
  }
  let cursor = page
  for (let index = lineStart - 1; index < Math.min(lines.length, lineEnd); index += 1) {
    const mark = PAGE_MARK.exec(lines[index])
    if (mark !== null) cursor = Number(mark[1])
    else if (FIGURE_MARK.test(lines[index]) && cursor > 0) pages.push(cursor)
  }
  return [...new Set(pages)]
}

export function registerTools({ ctx, store, engine, wiki, pipeline, python, logger, vision }) {
  const disposers = []

  async function mountedKbs(exec, requestedKbId) {
    const sessionId = exec?.agent?.id
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error('知识库工具只能在会话内调用')
    }
    const ids = await store.mountsOf(sessionId)
    if (ids.length === 0) {
      throw new Error('当前会话没有挂载知识库。请在输入框左下角的「知识库」里勾选一个库后再试。')
    }
    let wanted = ids
    if (typeof requestedKbId === 'string' && requestedKbId !== '') {
      if (!isKbId(requestedKbId)) throw new Error(`kb_id 非法：${requestedKbId}`)
      if (!ids.includes(requestedKbId)) throw new Error(`知识库 ${requestedKbId} 没有挂载到当前会话`)
      wanted = [requestedKbId]
    }
    const kbs = []
    for (const id of wanted) {
      const kb = await store.getKb(id)
      if (kb !== null) kbs.push(kb)
    }
    if (kbs.length === 0) throw new Error('挂载的知识库已不存在，请重新勾选')
    return kbs
  }

  function findDoc(kbs, docId) {
    for (const kb of kbs) {
      const doc = kb.docs.find((entry) => entry.docId === docId)
      if (doc !== undefined) return { kb, doc }
    }
    return null
  }

  const when = async ({ agent }) => {
    if (typeof agent?.id !== 'string' || agent.id === '') return false
    const ids = await store.mountsOf(agent.id)
    return ids.length > 0
  }

  // ------------------------------------------------------------ L1 overview ---

  disposers.push(
    ctx.tools.register(
      {
        name: 'kb_overview',
        description:
          '知识库鸟瞰。列出当前会话已挂载的知识库、每个库里有哪些文档、以及各文档的章节树与导读卡。回答宏观问题、总结类问题，或不确定该查哪篇文档时先用它定位。传 doc_id 看某篇文档的章节树；再传 section_id 读某一章的知识卡（比整篇导读细、比原文省）。',
        parameters: {
          type: 'object',
          properties: {
            kb_id: { type: 'string', description: '只看某个知识库（可选，默认全部已挂载的库）' },
            doc_id: { type: 'string', description: '只看某篇文档的导读卡与章节树（可选）' },
            section_id: {
              type: 'string',
              description: '章节 id，如 s003（可选，需同时给 doc_id）：直接读这一章的要点卡片',
            },
            max_chars: { type: 'integer', description: '返回内容上限，默认 6000 字符' },
          },
          required: [],
        },
        output: TEXT_OUTPUT,
        async execute(args, exec) {
          const maxChars = clamp(Number(args?.max_chars) || 6000, 800, 20000)
          const kbs = await mountedKbs(exec, args?.kb_id)
          const docId = typeof args?.doc_id === 'string' ? args.doc_id : ''

          if (docId !== '') {
            if (!isDocId(docId)) throw new Error(`doc_id 非法：${docId}`)
            const found = findDoc(kbs, docId)
            if (found === null) throw new Error(`已挂载的知识库里没有 doc_id=${docId}`)
            const tree = await wiki.readTree(found.kb.id, docId)
            const sectionId = typeof args?.section_id === 'string' ? args.section_id.trim() : ''

            // Reading one chapter's card is the middle rung the agent needs:
            // the overview is too coarse for "what does chapter 4 actually say"
            // and the raw text is too much for it.
            if (sectionId !== '') {
              if (tree === null) {
                throw new Error('这篇文档还没有章节树。先不带 section_id 调一次 kb_overview 看结构，或直接 kb_search。')
              }
              const unit = tree.units.find((entry) => entry.id === sectionId)
              if (unit === undefined) {
                throw new Error(
                  `没有 section_id=${sectionId}。可用：${tree.units.slice(0, 24).map((entry) => entry.id).join('、')}`,
                )
              }
              const card = (await wiki.readSection(found.kb.id, docId, unit.id)).trim()
              const lines = [
                `<kb_overview doc="${found.doc.name}" kb="${found.kb.name}" section="${unit.id}">`,
                `## ${unit.title}（${unit.anchor}${unit.chars ? ` · ${unit.chars} 字` : ''}）`,
                card === '' ? `（这一章还没有要点${unit.status === 'failed' ? '：上一次调用失败，可点「重建摘要」只补失败的章' : '，知识层可能仍在构建'}）` : card,
                '',
                `需要原文时：kb_read_source doc_id=${docId} ${unit.anchor.startsWith('P') ? `page_start=${unit.anchor.replace(/^P(\d+).*/, '$1')}` : ''}`,
                '</kb_overview>',
              ].join('\n')
              return { text: lines.length > maxChars ? `${lines.slice(0, maxChars)}\n…（已截断）` : lines }
            }

            const markdown = await loadExtracted(store, found.kb.id, docId)
            const outline = outlineOf(markdown)
            const summary = await wiki.readSummary(found.kb.id, docId)
            const notes = []
            const doc = found.doc
            const scanned = Number(doc.scannedPages) || 0
            const ratio = doc.pages ? scanned / doc.pages : 0
            if (scanned > 0 && ratio >= 0.2) {
              notes.push(
                `⚠ 有 ${scanned}/${doc.pages} 页是图片扫描页（${Math.round(ratio * 100)}%），文字检索覆盖不到这些页；需要看图请用 kb_inspect_raw 渲染对应页。`,
              )
            } else if (scanned > 0) {
              notes.push(`注意：${scanned} 页没有文字层（图片页），检索不到；需要看图请用 kb_inspect_raw。`)
            }
            if ((Number(doc.headings) || 0) === 0) {
              notes.push('这篇文档没有标题层级，章节树是按页切分的。')
            }
            const figures = Number(doc.figures) || 0
            if (figures > 0) {
              notes.push(
                `有 ${figures}/${doc.pages || '?'} 页含图/框图（抽取文本里以 \`<!-- figures:N -->\` 标注）。文字层描述不了图里的刻度、上下标、编号，涉及图形细节时用 kb_inspect_raw 渲染该页再 read_image。`,
              )
            }
            const vectorPages = Array.isArray(doc.vectorPages) ? doc.vectorPages.length : 0
            if (vectorPages > 0) {
              notes.push(
                `另有 ${vectorPages} 页的图形是用矢量线画出来的（没有位图）：这些页的正文往往也不多，涉及图形细节同样要 kb_inspect_raw 看原页。`,
              )
            }
            const images = Number(doc.images) || 0
            if (images > 0) {
              notes.push(`文档内嵌 ${images} 张图片，已导出到缓存目录，用 kb_inspect_raw 列出图片路径后用 read_image 打开。`)
            }
            // The visual layer is the only way a picture-only page is reachable
            // from text search; say how many pages carry a note, and say why when
            // none do, so "the library has no answer" is distinguishable from
            // "nothing described the pictures".
            const visionPages = Number(doc.visionPages) || 0
            if (visionPages > 0) {
              notes.push(
                `已有 ${visionPages} 页/张图生成了视觉笔记（可用 kb_search 命中 kind=vision）。笔记是对图面的描述，精确刻度、编号与小字仍要用 kb_inspect_raw 看原图核对。`,
              )
            } else if (doc.visionNote) {
              notes.push(`识图未完成：${doc.visionNote}`)
            } else if (doc.visionPending === true) {
              notes.push('识图已随批量导入延后：首次用 kb_read_source 精读会自动补，也可在面板点「生成摘要」触发。')
            } else if (figures > 0) {
              // Figures but no notes: the visual layer is off, has no model, or
              // found every page too text-heavy. Saying so is the difference
              // between "this manual never drew anything" and "nothing described
              // the drawings".
              notes.push(
                `这篇文档有 ${figures} 页含图但没有视觉笔记（识图关闭、没有可用模型，或这些页正文已经够多）：纯图页只能用 kb_inspect_raw 看原图。`,
              )
            }
            if (doc.ext === 'doc') {
              // Word stores no layout in the .doc container, so there is no page
              // grid to cite even though the printed page numbers exist.
              notes.push('旧版 .doc：没有可靠分页信息，引用请用行号（line_start）而不是页码。')
              const pictures = Number(doc.pictures) || 0
              if (pictures > 0) {
                notes.push(
                  `文档里有 ${pictures} 处图片，这次只抽了文字，图片没有导出；需要看图请把原件另存为 .docx 重新上传。`,
                )
              }
            }
            if (doc.status === 'searchable' || doc.status === 'enriching') {
              notes.push(`知识层仍在构建（${doc.summaryStage || '进行中'}），检索已经可用。`)
            }
            if (doc.summaryPending === true) {
              notes.push('批量上传时延后了章节摘要：检索与原文都可用，首次用 kb_read_source 精读会自动补，也可在面板点「生成摘要」。')
            }
            if (doc.summaryNote) notes.push(`摘要未完成：${doc.summaryNote}`)

            const treeText =
              tree === null || tree.units.length === 0
                ? outline.length === 0
                  ? '（无标题层级，可用 kb_search 直接检索）'
                  : outline
                      .slice(0, 200)
                      .map((item) => `${'  '.repeat(Math.max(0, item.level - 1))}- ${item.title}（P${item.page} · L${item.line}）`)
                      .join('\n')
                : tree.units
                    .map((unit) => {
                      const indent = '  '.repeat(Math.max(0, Math.min(4, Number(unit.level) || 1) - 1))
                      const flag = unit.status === 'failed' ? ' ✗' : ''
                      return `${indent}- ${unit.id} ${unit.title}（${unit.anchor}${unit.chars ? ` · ${unit.chars} 字` : ''}）${flag}`
                    })
                    .join('\n')

            // Which pages a model has actually looked at. Without this the
            // agent sees a chapter tree with "第 5–20 页无正文" and concludes the
            // decimal has nothing to say, when the notes for those pages are
            // already searchable under `kind=vision`.
            const visionNotes = vision === undefined ? [] : await vision.readNotes(found.kb.id, docId)
            const lines = [
              `<kb_overview doc="${found.doc.name}" kb="${found.kb.name}" status="${doc.status}">`,
              describeDoc(doc),
              ...notes,
              '',
              '## 导读卡',
              summary === '' ? '（暂无摘要，文档可能仍在构建）' : summary.trim(),
              '',
              `## 章节树（${tree === null ? '标题层级' : `共 ${tree.units.length} 章`} · section_id · 页码范围）`,
              treeText,
              ...(visionNotes.length === 0
                ? []
                : [
                    '',
                    `## 视觉笔记（${visionNotes.length} 页/张图）`,
                    visionNotes
                      .map((note) => (note.page > 0 ? `P${note.page}` : note.id))
                      .join('、'),
                    '这些页是模型看图写的描述，可用 kb_search 命中（kind=vision）；引用其中的数值前请用 kb_inspect_raw 看原页。',
                  ]),
              '',
              `提示：某章要点用 kb_overview doc_id=${docId} section_id=<上面的 id>；原文用 kb_read_source doc_id=${docId} + page_start / line_start / keyword。`,
              '</kb_overview>',
            ].join('\n')
            return { text: lines.length > maxChars ? `${lines.slice(0, maxChars)}\n…（已截断）` : lines }
          }

          const blocks = ['<kb_overview>', `当前会话挂载了 ${kbs.length} 个知识库。`, '']
          for (const kb of kbs) {
            blocks.push(`## ${kb.name}（kb_id=${kb.id}）`)
            if (kb.description !== '') blocks.push(kb.description)
            blocks.push('')
            if (kb.docs.length === 0) {
              blocks.push('（空库）')
              blocks.push('')
              continue
            }
            blocks.push('文档：')
            for (const doc of kb.docs) {
              // ✓ means "you can rely on retrieval right now". A document whose
              // index is built but whose knowledge layer is still running is
              // usable, and an agent that skips it loses real content.
              const mark =
                doc.status === 'ready' || doc.status === 'searchable'
                  ? '✓'
                  : doc.status === 'enriching' || doc.status === 'summarizing'
                    ? '◐'
                    : doc.status === 'failed'
                      ? '✗'
                      : '…'
              // A truncated summary is a knowledge-layer gap the agent must know
              // about before it trusts the map over the source text.
              const warn = doc.summaryNote ? `（摘要未完成：${doc.summaryNote}）` : ''
              const stage =
                doc.status === 'enriching' || doc.status === 'summarizing'
                  ? `（知识层 ${doc.summaryStage || '构建中'}，检索已可用）`
                  : doc.summaryPending === true
                    ? '（摘要延后，首次精读触发）'
                    : ''
              const media = [
                Number(doc.scannedPages) > 0 ? `${doc.scannedPages}/${doc.pages || '?'} 页无文字层` : '',
                Number(doc.figures) > 0 ? `${doc.figures} 页含图` : '',
                Number(doc.images) > 0 ? `${doc.images} 张内嵌图` : '',
                Number(doc.visionPages) > 0 ? `${doc.visionPages} 页识图` : '',
              ]
                .filter(Boolean)
                .join('、')
              const scanned = media === '' ? '' : `（${media}，需要看图用 kb_inspect_raw）`
              blocks.push(
                `- ${mark} ${describeDoc(doc)}${scanned}${stage}${warn}${doc.error ? ` 失败原因：${doc.error}` : ''}`,
              )
            }
            blocks.push('')
          }
          // One compact index per mounted library. The bullet list above is
          // human-readable; this table is what carries `doc_id` and build state
          // for each document, and it must be there for every library, not just
          // when exactly one happens to be mounted.
          for (const kb of kbs) {
            const index = await readFile(store.wikiIndexFile(kb.id), 'utf8').catch(() => '')
            if (index === '') continue
            const table = index.split('## 各文档要点')[0].trim()
            if (table === '') continue
            const room = Math.max(400, Math.floor((maxChars - blocks.join('\n').length) / kbs.length))
            blocks.push(`## ${kb.name} 文档索引`, table.slice(0, room), '')
          }
          blocks.push('', '下一步：用 kb_search 检索具体内容；命中片段被截断或需要完整前后文时用 kb_read_source 翻原文。', '</kb_overview>')
          const text = blocks.join('\n')
          return { text: text.length > maxChars ? `${text.slice(0, maxChars)}\n…（已截断）` : text }
        },
      },
      { when },
    ),
  )

  // -------------------------------------------------------------- L2 search ---

  disposers.push(
    ctx.tools.register(
      {
        name: 'kb_search',
        description:
          '在已挂载的知识库里做全文检索（SQLite FTS5 + 章节卡索引，中文按二元词切分），返回带页码/行号/章节 id 的命中片段。查具体概念、事实、规则、参数、条款、代码片段时用它；口语化问法可能命中章节卡（kind=chapter-card）。每篇文档默认最多 3 条，可用 max_per_doc 调整。命中被截断或需要完整上下文时，用 kb_read_source 按锚点翻原文。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索词或问题关键词，中文可用原文中的短语' },
            kb_id: { type: 'string', description: '限定某个知识库（可选）' },
            doc_id: { type: 'string', description: '限定某篇文档（可选）' },
            limit: { type: 'integer', description: '返回条数，默认 8，最多 30' },
            max_per_doc: {
              type: 'integer',
              description: '每篇文档最多占几条结果（可选；默认 3，避免一本大手册霸榜；指定 doc_id 时不限）',
            },
          },
          required: ['query'],
        },
        output: TEXT_OUTPUT,
        async execute(args, exec) {
          const query = String(args?.query ?? '').trim()
          if (query === '') throw new Error('query 不能为空')
          const limit = clamp(Number(args?.limit) || 8, 1, 30)
          const docId = typeof args?.doc_id === 'string' && args.doc_id !== '' ? args.doc_id : ''
          if (docId !== '' && !isDocId(docId)) throw new Error(`doc_id 非法：${docId}`)
          const maxPerDoc = clamp(Number(args?.max_per_doc) || 3, 1, 30)
          const kbs = await mountedKbs(exec, args?.kb_id)

          const { hits: top, modes, degraded } = mergeHits({
            kbs,
            engine,
            store,
            logger,
            query,
            docId,
            limit,
            maxPerDoc,
          })

          if (top.length === 0) {
            return {
              text: [
                `<kb_search query="${query}" hits="0">`,
                `在 ${kbs.map((kb) => kb.name).join('、')} 里没有命中。`,
                '建议：换用原文里更可能出现的词（专有名词、型号、条款号、参数名）；或先用 kb_overview 看章节树，再用 kb_read_source 的 keyword 参数在单篇文档内定位。',
                '</kb_search>',
              ].join('\n'),
            }
          }

          // The chapter tree is the bridge between a hit and a card: with a
          // `section_id` the agent can jump straight to `kb_overview(doc_id,
          // section_id)` instead of guessing which chapter the page belongs to.
          const trees = new Map()
          const treeFor = async (kb, docId) => {
            const key = `${kb.id}/${docId}`
            if (!trees.has(key)) trees.set(key, await wiki.readTree(kb.id, docId))
            return trees.get(key)
          }

          const mode = modes.has('and')
            ? 'AND'
            : modes.has('or')
              ? 'OR'
              : modes.has('card')
                ? 'CARD'
                : modes.has('vision')
                  ? 'VISION'
                  : 'LIKE'
          const lines = [`<kb_search query="${query}" hits="${top.length}" match="${mode}">`]
          if (degraded) {
            lines.push(
              '注意：本次严格匹配（AND）没有命中，结果来自 OR/LIKE 降级，可能混入弱相关片段。换用原文更精确的词（型号、条款号、参数名、专有名词）可提升精度。',
            )
          }
          for (let index = 0; index < top.length; index += 1) {
            const hit = top[index]
            const doc = hit.kb.docs.find((entry) => entry.docId === hit.docId)
            const docName = doc?.name ?? hit.docId
            const tree = await treeFor(hit.kb, hit.docId)
            const sectionId = sectionForHit(tree, hit)
            const isVision = hit.kind === 'vision'
            const where = anchor({
              docName,
              section: hit.kind === 'card' || isVision ? hit.title : hit.section,
              pageStart: hit.pageStart,
              pageEnd: hit.pageEnd,
              lineStart: hit.lineStart,
              lineEnd: hit.lineEnd,
            })
            lines.push('')
            lines.push(`${index + 1}. ${where}`)
            lines.push(
              `   kb_id=${hit.kb.id} doc_id=${hit.docId}${sectionId === '' ? '' : ` section_id=${sectionId}`}${
                hit.kind === 'card' ? ' kind=chapter-card' : ''
              }${isVision ? ` kind=vision${Number(hit.pageStart) > 0 ? ` page=${Number(hit.pageStart)}` : ''}` : ''}${
                hit.kind !== 'card' && !isVision && hit.matchMode !== 'and' ? ` match=${hit.matchMode.toUpperCase()}` : ''
              }`,
            )
            // A picture leaves no words behind. Naming the page is what makes
            // `kb_inspect_raw` discoverable *from a search hit*, not only after
            // the agent happens to read that page in full.
            // A diagram can be a bitmap (figurePages) or drawn as vectors
            // (vectorPages); to the agent both mean "the words are not the page".
            const picturePages = [
              ...(Array.isArray(doc?.figurePages) ? doc.figurePages : []),
              ...(Array.isArray(doc?.vectorPages) ? doc.vectorPages : []),
            ].map(Number)
            if (Number(hit.pageStart) > 0 && picturePages.includes(Number(hit.pageStart))) {
              lines.push('   ⚠ 该页含图/框图：文字层描述不了刻度、上下标、编号；需要细节时用 kb_inspect_raw 渲染该页再 read_image。')
            }
            // A visual note is a model's reading of pixels. It is the only way a
            // pure-picture page is reachable at all, and it is also the only hit
            // that can be confidently wrong about a number, so it is labelled as
            // a description and pointed at the page it came from.
            if (isVision) {
              lines.push(
                '   ⚠ 这条是视觉笔记（对图面的文字描述），不是原文：引用数值/编号/小字前，请用 kb_inspect_raw' +
                  `（doc_id=${hit.docId}${Number(hit.pageStart) > 0 ? `, page=${Number(hit.pageStart)}` : ''}）看原页核对。`,
              )
            }
            lines.push(`   ${snippet(hit.text, query)}`)
            // A visual note has no chapter card to open: its `section_id` is the
            // page it describes, and pointing the agent at
            // `kb_overview(section_id=v002)` would send it to a dead pointer.
            if (sectionId !== '' && !isVision) {
              lines.push(`   章节卡：kb_overview doc_id=${hit.docId} section_id=${sectionId}`)
            }
          }
          lines.push('')
          lines.push('如果片段被截断、或需要完整条款/表格/推导，调用 kb_read_source（doc_id + line_start/line_end 或 page_start）。')
          lines.push('</kb_search>')
          return { text: lines.join('\n') }
        },
      },
      { when },
    ),
  )

  // --------------------------------------------------------- L3 read source ---

  disposers.push(
    ctx.tools.register(
      {
        name: 'kb_read_source',
        description:
          '按锚点读取知识库里的连续原文（extracted 文本层）。kb_search 的片段被截断、需要完整前后文、或要核对条款/表格/公式原文时用它。支持按行号窗口、按页码窗口、按文档内关键词定位三种方式，返回带上下翻页游标的原文。',
        parameters: {
          type: 'object',
          properties: {
            doc_id: { type: 'string', description: '文档 id（kb_search / kb_overview 返回的 doc_id）' },
            kb_id: { type: 'string', description: '文档所在知识库（可选，默认在已挂载的库里查找）' },
            line_start: { type: 'integer', description: '起始行号（1 起，可选）' },
            line_end: { type: 'integer', description: '结束行号（含，可选；缺省时读 line_start 之后 200 行）' },
            page_start: { type: 'integer', description: '起始页码（PDF/PPT 有效，可选；给了它就按页读）' },
            page_end: { type: 'integer', description: '结束页码（可选）' },
            keyword: { type: 'string', description: '在文档内定位这个关键词，读取它附近的原文（可选）' },
            occurrence: { type: 'integer', description: '关键词模式下的第几处命中（0 起，默认第 1 处）' },
            context: { type: 'integer', description: '关键词模式下的上下文行数，默认 40' },
            max_chars: { type: 'integer', description: '返回上限，默认 8000 字符' },
          },
          required: ['doc_id'],
        },
        output: TEXT_OUTPUT,
        async execute(args, exec) {
          const docId = String(args?.doc_id ?? '')
          if (!isDocId(docId)) throw new Error(`doc_id 非法：${docId}`)
          const maxChars = clamp(Number(args?.max_chars) || 8000, 500, 40000)
          const kbs = await mountedKbs(exec, args?.kb_id)
          const found = findDoc(kbs, docId)
          if (found === null) throw new Error(`已挂载的知识库里没有 doc_id=${docId}`)

          // A batch import defers the knowledge layer on purpose. The agent's
          // first real read is the best possible signal that this document
          // matters, so it starts the summary in the background here. The read
          // itself is not delayed, and the flag is cleared before enqueueing so
          // two parallel reads cannot queue the same work twice.
          let lazyNote = ''
          // The deferral covers both model stages: the agent's first real read is
          // the signal that this document matters, and the vision stage is the
          // more expensive of the two.
          if (
            (found.doc.summaryPending === true || found.doc.visionPending === true) &&
            pipeline !== undefined &&
            (wiki.enabled || vision?.enabled === true)
          ) {
            await store.updateDoc(found.kb.id, docId, { summaryPending: false, visionPending: false })
            pipeline.enqueue(found.kb.id, docId, { reason: 'summary' })
            lazyNote =
              '（批量上传时摘要/识图被延后；本次精读已在后台触发，不影响当前检索与原文阅读。）'
            logger?.info?.(`dsh-kb-layers: ${found.doc.name} 首次精读，触发延后的摘要与识图`)
          }

          const markdown = await loadExtracted(store, found.kb.id, docId)
          if (markdown === '') {
            return {
              text: `<kb_read_source doc_id="${docId}" status="${found.doc.status}">\n还没有可读的抽取文本（当前状态：${found.doc.status}${found.doc.error ? `，原因：${found.doc.error}` : ''}）。\n</kb_read_source>`,
            }
          }
          const lines = splitLines(markdown)
          const pageStart = Number(args?.page_start) || 0
          const pageEnd = Number(args?.page_end) || 0
          const keyword = typeof args?.keyword === 'string' ? args.keyword.trim() : ''

          let window
          let mode
          if (pageStart > 0) {
            const range = findPageRange(lines, pageStart, pageEnd || pageStart)
            if (range.found === false) {
              return {
                text: `<kb_read_source doc_id="${docId}" error="page-out-of-range">\n该文档只有 ${range.maxPage} 页（或没有页码标记）。改用 line_start 或 keyword 定位。\n</kb_read_source>`,
              }
            }
            window = sliceLines(lines, range.fromLine, range.toLine)
            mode = `page ${pageStart}${pageEnd ? `-${pageEnd}` : ''}`
          } else if (keyword !== '') {
            const hit = findKeywordWindow(
              lines,
              keyword,
              clamp(Number(args?.context) || 40, 5, 400),
              Number(args?.occurrence) || 0,
            )
            if (hit === null) {
              return {
                text: `<kb_read_source doc_id="${docId}" error="keyword-not-found">\n「${keyword}」在《${found.doc.name}》里没有命中。换用原文中更短的词，或先用 kb_search。\n</kb_read_source>`,
              }
            }
            window = sliceLines(lines, hit.lineStart, hit.lineEnd)
            mode = `keyword ${keyword}（第 ${hit.occurrence + 1}/${hit.hits.length} 处，命中行：${hit.hits.join(', ')}）`
          } else {
            const from = clamp(Number(args?.line_start) || 1, 1, Math.max(1, lines.length))
            const to = clamp(Number(args?.line_end) || from + 199, from, Math.max(from, lines.length))
            window = sliceLines(lines, from, to)
            mode = `line ${window.lineStart}-${window.lineEnd}`
          }

          let body = window.text
          let truncated = false
          let nextLine = Math.min(window.totalLines, window.lineEnd + 1)
          if (body.length > maxChars) {
            const kept = body.slice(0, maxChars)
            // Where the cut actually landed, not where the requested window
            // ended. Pointing the cursor at `window.lineEnd + 1` made the agent
            // skip everything between the cut and the end of the window — for a
            // 25-page range that is most of the answer.
            const shown = kept.split('\n').length
            nextLine =
              shown <= 1
                ? window.lineStart
                : Math.min(window.totalLines, window.lineStart + shown - 1)
            truncated = true
            body = `${kept}\n…（本次返回在此截断${
              shown <= 1 ? '：单行超过 max_chars，请调大 max_chars' : ''
            }，继续读请把 line_start 设为 ${nextLine}）`
          }

          // A picture leaves no words behind, so the text alone reads as if the
          // page were blank prose. Naming the pages is what makes the render
          // tool discoverable instead of a tool the agent never knows to call.
          // Only the part actually shown is scanned: announcing a diagram on a
          // page beyond the truncation point would point at text the agent has
          // not received yet.
          const shownEnd = truncated ? nextLine : window.lineEnd
          const figurePages = figurePagesAround(lines, window.lineStart, shownEnd)
          if (figurePages.length > 0) {
            const shown = figurePages.slice(0, 12).map((page) => `P${page}`).join('、')
            body += `\n\n> 本段有 ${figurePages.length} 页含图/框图/公式图形（${shown}${
              figurePages.length > 12 ? ' 等' : ''
            }）。抽取文本只有文字层，图中的刻度、上下标、编号看不到；涉及图形或公式细节时，用 kb_inspect_raw（doc_id=${docId}，page=<页码>）渲染该页，再 read_image 看原图核对。`
          }

          const total = window.totalLines
          const prev = Math.max(1, window.lineStart - 150)
          const next = nextLine
          const head = [
            `<kb_read_source doc="${found.doc.name}" kb="${found.kb.name}" mode="${mode}">`,
            `锚点：${anchor({ docName: found.doc.name, lineStart: window.lineStart, lineEnd: window.lineEnd })}`,
            `游标：total_lines=${total}　上一段 line_start=${prev}　下一段 line_start=${next}${truncated ? '（本次已截断，下一段指向截断处）' : ''}`,
            ...(lazyNote === '' ? [] : [lazyNote]),
            '--- 原文 ---',
          ]
          const tail = ['--- 原文结束 ---', '</kb_read_source>']
          return { text: [...head, body, ...tail].join('\n') }
        },
      },
      { when },
    ),
  )

  // --------------------------------------------------------- L4 inspect raw ---

  disposers.push(
    ctx.tools.register(
      {
        name: 'kb_inspect_raw',
        description:
          '读取原始文件本体。PDF/PPT/PPTX 指定页会整页渲染成 PNG 并返回本机绝对路径（随后用 read_image 打开看原图，核对扫描件、架构图、曲线图、公式与小字）；PPT 不传 page 时返回含图页清单与导出的散图路径；Excel 会按工作表导出原始表格数据；Word 返回导出的内嵌图片路径。抽取文本失真、命中视觉笔记、或图表细节缺失时用它兜底。',
        parameters: {
          type: 'object',
          properties: {
            doc_id: { type: 'string', description: '文档 id' },
            kb_id: { type: 'string', description: '文档所在知识库（可选）' },
            page: { type: 'integer', description: '页码/幻灯片号（1 起；PDF 与 PPT 有效。PPT 不传时返回含图页与散图清单）' },
            sheet: { type: 'string', description: 'Excel 工作表名（可选，默认导出全部）' },
          },
          required: ['doc_id'],
        },
        output: TEXT_OUTPUT,
        async execute(args, exec) {
          const docId = String(args?.doc_id ?? '')
          if (!isDocId(docId)) throw new Error(`doc_id 非法：${docId}`)
          const kbs = await mountedKbs(exec, args?.kb_id)
          const found = findDoc(kbs, docId)
          if (found === null) throw new Error(`已挂载的知识库里没有 doc_id=${docId}`)
          const rawPath = store.rawFile(found.kb.id, found.doc)
          const page = clamp(Number(args?.page) || 1, 1, 5000)

          if (found.doc.ext === 'pdf') {
            const out = join(store.paths.cache(found.kb.id), `${docId}-p${page}.png`)
            let meta = {}
            try {
              meta = await python.run('pdf-page', rawPath, out, String(page), { timeoutMs: 120_000 })
            } catch (error) {
              return {
                text: `<kb_inspect_raw doc="${found.doc.name}" error="render-failed">\n渲染 PDF 第 ${page} 页失败：${String(error?.message ?? error)}\n原始文件路径：${rawPath}\n</kb_inspect_raw>`,
              }
            }
            return {
              text: [
                `<kb_inspect_raw doc="${found.doc.name}" kind="image">`,
                `已把第 ${meta.page ?? page} 页（共 ${meta.pages ?? found.doc.pages ?? '?'} 页）渲染为 PNG。`,
                `image_path: ${out}`,
                `原文件: ${rawPath}`,
                '下一步：调用 read_image 并把上面的 image_path 作为参数，直接看这一页的原图。',
                '</kb_inspect_raw>',
              ].join('\n'),
            }
          }

          if (found.doc.ext === 'xlsx' || found.doc.ext === 'xlsm') {
            const sheet = typeof args?.sheet === 'string' ? args.sheet.trim() : ''
            const out = join(store.paths.cache(found.kb.id), `${docId}-sheet.md`)
            try {
              const meta = await python.run('xlsx-sheet', rawPath, out, sheet, { timeoutMs: 120_000 })
              const table = await readFile(out, 'utf8')
              const body = table.length > 12000 ? `${table.slice(0, 12000)}\n…（表格已截断）` : table
              return {
                text: [
                  `<kb_inspect_raw doc="${found.doc.name}" kind="table" sheet="${meta.sheet ?? sheet}">`,
                  body,
                  '</kb_inspect_raw>',
                ].join('\n'),
              }
            } catch (error) {
              return {
                text: `<kb_inspect_raw doc="${found.doc.name}" error="sheet-failed">\n读取工作表失败：${String(error?.message ?? error)}\n原文件：${rawPath}\n</kb_inspect_raw>`,
              }
            }
          }

          if (found.doc.ext === 'pptx' || found.doc.ext === 'ppt') {
            // A slide is a page, so a PPT gets the same "render this page and
            // look" affordance a PDF has. Whole-page rendering is the only way
            // to see what the deck actually says: the important part of a
            // reporting slide is the base picture with arrows and red boxes
            // drawn on top, and the exported pictures are only its fragments.
            const cacheDir = store.paths.cache(found.kb.id)
            const pageArg = Number(args?.page) || 0
            const text = await loadExtracted(store, found.kb.id, docId)
            const figures = [
              ...(Array.isArray(found.doc.figurePages) ? found.doc.figurePages : []),
              ...(Array.isArray(found.doc.vectorPages) ? found.doc.vectorPages : []),
            ]
              .map(Number)
              .filter((page, index, all) => page > 0 && all.indexOf(page) === index)
              .sort((a, b) => a - b)
            const imagesByPage = new Map()
            let cursor = 0
            for (const line of text.split(/\r?\n/)) {
              const pageMark = PAGE_MARK.exec(line)
              if (pageMark !== null) {
                cursor = Number(pageMark[1])
                continue
              }
              const imageMark = IMAGE_MARK.exec(line)
              if (imageMark === null || cursor === 0) continue
              const list = imagesByPage.get(cursor) ?? []
              list.push(imageMark[1])
              imagesByPage.set(cursor, list)
            }

            if (pageArg > 0) {
              const pdf = await ensureRenderPdf({ filePath: rawPath, ext: found.doc.ext, cacheDir, docId })
              const note =
                vision === undefined
                  ? ''
                  : await vision.readNote(found.kb.id, docId, `p${String(pageArg).padStart(3, '0')}`)
              if (pdf.path !== undefined) {
                const out = join(cacheDir, `${docId}-p${pageArg}.png`)
                let meta = {}
                try {
                  meta = await python.run('pdf-page', pdf.path, out, String(pageArg), { timeoutMs: 120_000 })
                } catch (error) {
                  return {
                    text: `<kb_inspect_raw doc="${found.doc.name}" error="render-failed">\n渲染第 ${pageArg} 页失败：${String(error?.message ?? error)}\n原始文件：${rawPath}\n</kb_inspect_raw>`,
                  }
                }
                const lines = [
                  `<kb_inspect_raw doc="${found.doc.name}" kind="image">`,
                  `已把第 ${meta.page ?? pageArg} 页（共 ${meta.pages ?? found.doc.pages ?? '?'} 页）整页渲染为 PNG。`,
                  `image_path: ${out}`,
                  `渲染源：${pdf.path}（${pdf.via}）`,
                  `原文件: ${rawPath}`,
                  '下一步：调用 read_image 并把上面的 image_path 作为参数，直接看这一页的原图。',
                ]
                if (note !== '') lines.push('', '本页已有的视觉笔记（供定位，数值仍以原图为准）：', note)
                lines.push('</kb_inspect_raw>')
                return { text: lines.join('\n') }
              }
              // No renderer on this machine: the scattered export is still
              // better than nothing, and its page number is in the filename.
              const scattered = imagesByPage.get(pageArg) ?? []
              const why =
                pdf.reason === 'busy'
                  ? 'PowerPoint/WPS 正开着，不能在不碰用户窗口的前提下导出整页 PDF'
                  : pdf.reason === 'timeout'
                    ? '整页导出超时'
                    : pdf.reason === 'failed'
                      ? '整页导出失败'
                      : '本机没有可用的 PowerPoint/WPS/LibreOffice'
              return {
                text: [
                  `<kb_inspect_raw doc="${found.doc.name}" kind="file">`,
                  `${why}，无法整页渲染第 ${pageArg} 页。`,
                  scattered.length === 0
                    ? '这一页也没有导出散图（可能是纯文字页，或图形是矢量形状）。'
                    : `这一页导出的散图（图片本身不含叠加的箭头/红框）：\n${scattered
                        .map((name) => `- ${join(cacheDir, name)}`)
                        .join('\n')}`,
                  `原始文件：${rawPath}`,
                  '</kb_inspect_raw>',
                ].join('\n'),
              }
            }

            const listed = [...imagesByPage.keys()].sort((a, b) => a - b)
            const body = []
            if (figures.length > 0) {
              body.push(`含图页：${figures.slice(0, 120).join('、')}${figures.length > 120 ? ' 等' : ''}`)
              body.push('要看清某一页，调用 kb_inspect_raw（doc_id 同上, page=<上面的页码>），再用 read_image 打开返回的 image_path。')
            } else {
              body.push('抽取时没有发现有效图片/图示页（母版 Logo 与小图标已按重复次数和尺寸过滤）。')
            }
            if (listed.length > 0) {
              body.push('', '已导出的散图（按页）：')
              for (const page of listed.slice(0, 60)) {
                body.push(`P${page}: ${(imagesByPage.get(page) ?? []).map((name) => join(cacheDir, name)).join('、')}`)
              }
              if (listed.length > 60) body.push(`…（还有 ${listed.length - 60} 页的散图未列出）`)
            }
            return {
              text: [
                `<kb_inspect_raw doc="${found.doc.name}" kind="slides" pages="${found.doc.pages ?? '?'}" figures="${figures.length}">`,
                ...body,
                `原始文件：${rawPath}`,
                '</kb_inspect_raw>',
              ].join('\n'),
            }
          }

          if (found.doc.ext === 'docx' || found.doc.ext === 'doc') {
            // Word and PowerPoint keep their diagrams inside the container, so
            // extraction had to copy them out; without this the agent can only
            // learn that a picture exists, not see it. A legacy .doc lands here
            // too once it has been converted to .docx for parsing.
            const text = await loadExtracted(store, found.kb.id, docId)
            const names = [...text.matchAll(/<!--\s*image:([^\s>]+)\s*-->/g)].map((match) => match[1])
            if (names.length === 0) {
              const pictures = Number(found.doc.pictures) || 0
              return {
                text: [
                  `<kb_inspect_raw doc="${found.doc.name}" kind="file">`,
                  pictures > 0
                    ? `这份 .doc 里有 ${pictures} 处图片，但这次没走成转换（本机没有可用的 Word/WPS/LibreOffice，或 Word 正开着），图片没有导出。把原件另存为 .docx 重新上传就能看图。`
                    : `这份文档没有内嵌图片（抽取时未发现图片引用）。`,
                  `原始文件：${rawPath}`,
                  '</kb_inspect_raw>',
                ].join('\n'),
              }
            }
            const dir = store.paths.cache(found.kb.id)
            const list = names
              .slice(0, 20)
              .map((name, index) => `${index + 1}. ${join(dir, name)}`)
              .join('\n')
            return {
              text: [
                `<kb_inspect_raw doc="${found.doc.name}" kind="images" count="${names.length}">`,
                `已导出 ${names.length} 张内嵌图片${names.length > 20 ? `（下面列出前 20 张）` : ''}：`,
                list,
                '',
                '下一步：用 read_image 打开需要的那个路径，直接看原图。',
                `原始文件：${rawPath}`,
                '</kb_inspect_raw>',
              ].join('\n'),
            }
          }

          return {
            text: [
              `<kb_inspect_raw doc="${found.doc.name}" kind="file">`,
              `原始文件：${rawPath}`,
              '该类型没有额外的结构化视图；需要读内容请用 kb_read_source 或 kb_search。',
              '</kb_inspect_raw>',
            ].join('\n'),
          }
        },
      },
      { when },
    ),
  )

  return {
    disposers,
    dispose() {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* already disposed */
        }
      }
    },
  }
}
