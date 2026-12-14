/**
 * The knowledge layer: a chapter tree, not one flattened summary.
 *
 * Flattening a 500-page manual into a 3,000-character abstract is a 100:1 lossy
 * compression, and it throws away the per-window notes that cost most of the
 * tokens. So the unit of work is the *chapter*: every chapter keeps its own
 * card on disk, the cards form a tree, and only a single small overview card is
 * derived from them.
 *
 * Two properties matter more than any prompt wording here:
 *
 *   - A card is written to disk the moment it is produced, and the plan is
 *     stored in `tree.json`. A crash, a restart or one failed section therefore
 *     costs that section, not the whole run.
 *   - Units come from the document's own headings, so a window boundary is a
 *     chapter boundary instead of an arbitrary character offset in the middle
 *     of a table.
 *
 * When the model is unavailable the layer degrades to a deterministic outline
 * and the document still becomes searchable: the knowledge tree is an
 * accelerator, never a prerequisite for retrieval.
 */
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { outlineOf } from './chunk.js'
import { PLUGIN_ID } from './identity.js'
import { configEntry } from './settings.js'
import { clamp, ensureDir, oneLine, readJson, writeJsonAtomic, writeTextAtomic } from './util.js'

const SYSTEM = [
  '你是一个文档结构化整理助手。',
  '只依据给出的原文与目录整理，不要补充原文没有出现的事实、数字或结论。',
  '输出 Markdown，不要代码围栏，不要客套话。',
].join('\n')

/** Below this a unit is not worth its own model call; merge it into a neighbour. */
const MIN_UNIT_CHARS = 1200
/** One card is one screenful; a card nobody can scan is not an index either. */
const MAX_CARD_CHARS = 1600
/** A page of contents is not a chapter: it only restates the tree it came from. */
const SKIP_TITLES = /^(?:目\s*录|contents|table\s+of\s+contents)$/i
// `slide:N` is what the PowerPoint extractor writes; it is the same coordinate
// as `page:N` and must produce the same `P…` anchors, or a PPT's chapter tree
// loses every page reference and its cards cannot be located.
const PAGE_MARK = /^\s*<!--\s*(?:page|slide):(\d+)\s*-->\s*$/
const ANY_PAGE_MARK = /<!--\s*(?:page|slide):(\d+)\s*-->/g
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const FENCE = /^\s*(?:```|~~~)/

/**
 * Head + middle + tail sample for a document too long for one call.
 *
 * Only used by the single-unit fallback, where the alternative is sending the
 * head alone and silently dropping every appendix.
 */
function sampleDocument(markdown, budget) {
  if (markdown.length <= budget) return markdown
  const head = Math.floor(budget * 0.5)
  const mid = Math.floor(budget * 0.25)
  const tail = budget - head - mid
  const midStart = Math.max(head, Math.floor(markdown.length / 2 - mid / 2))
  return [
    markdown.slice(0, head),
    '\n\n…（中段节选）…\n\n',
    markdown.slice(midStart, midStart + mid),
    '\n\n…（尾段节选）…\n\n',
    markdown.slice(markdown.length - tail),
  ].join('')
}

function outlineText(outline, limit = 200) {
  if (outline.length === 0) return '（该文档没有明显标题层级）'
  return outline
    .slice(0, limit)
    .map((item) => `${'  '.repeat(Math.max(0, item.level - 1))}- ${item.title}（P${item.page} · L${item.line}）`)
    .join('\n')
}

function buildPrompt({ name, ext, pages, outline, body, sampled }) {
  return [
    `文档名：${name}`,
    `类型：${ext || '未知'}　页数：${pages || 1}`,
    '',
    '【章节目录】',
    outlineText(outline),
    '',
    sampled ? '【原文节选（头 / 中 / 尾三段，中间有省略）】' : '【原文节选】',
    body,
    '',
    '请输出以下结构（每节都要有内容；定位信息用 [P页码] 或 [L行号] 标注）：',
    '## 一句话概述',
    '## 适用范围与前提',
    '## 核心内容',
    '## 关键实体与数值',
    '## 容易被追问的细节',
  ].join('\n')
}

/**
 * Split one oversized chapter at page boundaries so every call stays in budget.
 * Line-level splitting is the fallback for text without page markers.
 */
function splitAtPages(text, budget) {
  const parts = text.split(/(?=<!--\s*(?:page|slide):\d+\s*-->)/).filter((part) => part !== '')
  if (parts.length > 1) {
    const out = []
    let current = null
    for (const part of parts) {
      const match = /^<!--\s*(?:page|slide):(\d+)\s*-->/.exec(part)
      const page = match === null ? 0 : Number(match[1])
      if (current !== null && current.text.length + part.length > budget) {
        out.push(current)
        current = null
      }
      if (current === null) current = { text: '', from: page, to: page }
      current.text += part
      if (page > 0) current.to = page
    }
    if (current !== null) out.push(current)
    return out
  }
  const out = []
  let current = null
  for (const line of text.split('\n')) {
    if (current !== null && current.text.length + line.length + 1 > budget) {
      out.push(current)
      current = null
    }
    if (current === null) current = { text: '', from: 0, to: 0 }
    current.text += `${line}\n`
  }
  if (current !== null) out.push(current)
  return out
}

/**
 * Splice the visual notes into the page text they describe.
 *
 * A deck whose page 5 is a single-line diagram and 8 words of text produces a
 * chapter card that says nothing about page 5, because there is nothing to
 * summarize. The note *is* that page's content, so it goes into the same window
 * the card is written from — page markers and line numbers stay untouched, and
 * the page keeps its `P5` anchor.
 *
 * The label is deliberately not a heading: a `###` line would start a new
 * section and scatter one deck into a section per picture.
 */
export function mergeVisionNotes(markdown, notes) {
  if (!Array.isArray(notes) || notes.length === 0) return String(markdown ?? '')
  const byPage = new Map()
  const floating = []
  for (const note of notes) {
    const text = String(note?.text ?? '').trim()
    if (text === '') continue
    const page = Number(note?.page)
    if (page > 0) byPage.set(page, text)
    else floating.push({ id: String(note?.id ?? ''), text })
  }
  if (byPage.size === 0 && floating.length === 0) return String(markdown ?? '')
  const out = []
  for (const raw of String(markdown ?? '').split(/\r?\n/)) {
    out.push(raw)
    const mark = PAGE_MARK.exec(raw)
    if (mark === null) continue
    const note = byPage.get(Number(mark[1]))
    if (note === undefined) continue
    out.push('', `> **视觉笔记（本页图面）**：${note}`, '')
    byPage.delete(Number(mark[1]))
  }
  // Word pictures have no page marker to sit under, so they go at the end: the
  // last window still carries them, which is what keeps a picture-heavy .docx
  // from producing a knowledge map with no mention of its figures.
  for (const note of [...byPage.values(), ...floating.map((entry) => entry.text)]) {
    out.push('', `> **视觉笔记（插图）**：${note}`)
  }
  return out.join('\n')
}

/**
 * Raw heading-delimited sections, in document order.
 *
 * Page markers stay inside the section text: they are what lets the model cite
 * `[P123]` and what keeps an anchor honest after a chapter is split.
 */
function rawSections(markdown) {
  const lines = String(markdown ?? '').split('\n')
  const sections = []
  let current = null
  let page = 0
  let inFence = false

  const push = () => {
    if (current === null) return
    const text = current.lines.join('\n').trim()
    if (text !== '') {
      const marks = [...text.matchAll(ANY_PAGE_MARK)]
      const from = current.page || (marks.length > 0 ? Number(marks[0][1]) : 0)
      const to = marks.length > 0 ? Number(marks[marks.length - 1][1]) : from
      sections.push({ title: current.title, level: current.level, from, to, lineStart: current.lineStart, text })
    }
    current = null
  }

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const pageMatch = PAGE_MARK.exec(raw)
    if (pageMatch !== null) page = Number(pageMatch[1])
    if (FENCE.test(raw)) inFence = !inFence
    const heading = inFence ? null : HEADING.exec(raw)
    if (heading !== null) {
      push()
      current = { title: heading[2].trim(), level: heading[1].length, page, lineStart: index + 1, lines: [raw] }
      continue
    }
    if (current === null) {
      current = { title: '', level: 0, page, lineStart: index + 1, lines: [] }
    }
    current.lines.push(raw)
  }
  push()
  return sections
}

function combine(a, b) {
  // Keep the name of the larger half. Folding a chapter's two-line intro into
  // its first subsection must not leave the card titled "第三章" when 99% of it
  // is "1 变更操作流程".
  const main = b.text.length > a.text.length ? b : a
  const other = main === a ? b : a
  return {
    title: main.title !== '' ? main.title : other.title,
    level: main.title !== '' ? main.level : other.level,
    from: a.from || b.from,
    to: b.to || a.to,
    lineStart: a.lineStart,
    text: `${a.text}\n${b.text}`,
  }
}

/**
 * Turn a document into chapter units that each fit one model call.
 *
 * Three rules, in order: split what is too big, merge what is too small, and
 * only then enforce a call ceiling — and never by inflating a unit past the
 * input budget, which is what turned a 16-way cap into 90k-character requests
 * that the transport refused anyway.
 */
/**
 * Group sections under their nearest heading at or above `level`.
 *
 * This is what makes a card boundary a chapter boundary: choosing level 2 on a
 * manual grouped as 第X章 / X.Y turns every X.Y into one unit instead of cutting
 * the file every 12,000 characters.
 */
function groupByLevel(sections, level) {
  const groups = []
  let current = null
  for (const section of sections) {
    if (current === null || (section.level > 0 && section.level <= level)) {
      if (current !== null) groups.push(current)
      current = {
        title: section.title,
        level: section.level,
        from: section.from,
        to: section.to,
        lineStart: section.lineStart,
        text: section.text,
      }
      continue
    }
    current.text += `\n${section.text}`
    if (Number(section.to) > Number(current.to)) current.to = section.to
  }
  if (current !== null) groups.push(current)
  return groups
}

/** Split any group that still exceeds one call's input budget, keeping its name. */
function expandGroups(groups, limit) {
  const out = []
  for (const group of groups) {
    if (group.text.length <= limit) {
      out.push(group)
      continue
    }
    const parts = splitAtPages(group.text, limit)
    parts.forEach((part, index) => {
      out.push({
        ...group,
        title: parts.length > 1 ? `${group.title || '正文'}（${index + 1}/${parts.length}）` : group.title,
        from: part.from || group.from,
        to: part.to || group.to,
        text: part.text,
      })
    })
  }
  return out
}

/**
 * Coarsen the heading tree until its units fit the call budget.
 *
 * Finest level first, because a card per subsection answers more questions than
 * a card per chapter — but stop at the first level that fits the ceiling. A
 * document whose tree is too granular gets its subsections folded into their
 * parent chapter, which is the lossless choice; the reverse (splitting a
 * mid-table offset) is what loses content.
 */
function unitsFromTree(sections, cap, limit) {
  const levels = [...new Set(sections.map((section) => section.level).filter((level) => level > 0))].sort(
    (a, b) => a - b,
  )
  if (levels.length === 0) return []
  // Allow a level to overshoot the cap before rejecting it: the merge pass below
  // then folds the small units back down, keeping the *names* of the level that
  // fit. Rejecting at 1.0x would drop from named subsections to a single
  // "第三章（1/18）" series, which is far less navigable.
  const ceiling = Math.max(2, cap * 2)
  let picked = null
  let fallback = null
  for (let index = levels.length - 1; index >= 0; index -= 1) {
    const groups = expandGroups(groupByLevel(sections, levels[index]), limit)
    fallback = groups
    if (groups.length <= ceiling) {
      picked = groups
      break
    }
  }
  return picked ?? fallback ?? []
}

export function planUnits(markdown, budget, maxUnits = 40, mergeLimit = 0) {
  const text = String(markdown ?? '')
  if (text.trim() === '') return []
  const cap = clamp(Number(maxUnits) || 40, 2, 200)
  const limit = Math.max(4000, Number(budget) || 60000)
  // Merging two units is how the call ceiling is met, but a merged unit must
  // still fit one request. `mergeLimit` is the model's hard input budget; when
  // the caller does not pass it, 2x the target is the best guess.
  const mergeCeiling = Math.max(limit, Number(mergeLimit) || limit * 2)

  const sections = rawSections(text).filter((section) => !SKIP_TITLES.test(section.title))
  // A heading tree that puts most of the file in one section is decoration, not
  // structure — a cover heading followed by 500 unlabelled pages. Page windows
  // beat a single 400k-character "chapter".
  const covered = sections.reduce((total, section) => total + section.text.length, 0)
  const biggest = sections.reduce((max, section) => Math.max(max, section.text.length), 0)
  const usableTree = sections.length > 0 && !(biggest > covered * 0.6 && covered > limit * 2)

  let units = usableTree ? unitsFromTree(sections, cap, limit) : []
  if (units.length === 0) {
    units = splitAtPages(text, limit).map((part, index) => ({
      title: `第 ${index + 1} 段`,
      level: 1,
      from: part.from,
      to: part.to,
      lineStart: 0,
      text: part.text,
    }))
  }

  // A one-paragraph section is not a chapter; folding it into its neighbour
  // costs nothing and removes a pointless model call.
  for (let changed = true; changed && units.length > 1; ) {
    changed = false
    for (let index = 0; index < units.length; index += 1) {
      if (units[index].text.length >= MIN_UNIT_CHARS) continue
      const other = index + 1 < units.length ? index + 1 : index - 1
      if (other < 0) continue
      const at = Math.min(index, other)
      if (units[at].text.length + units[at + 1].text.length > limit * 1.15) continue
      units.splice(at, 2, combine(units[at], units[at + 1]))
      changed = true
      break
    }
  }

  // Call ceiling last, and only merges that still fit the budget are allowed:
  // exceeding the ceiling is slower, exceeding the budget is a failed call.
  // Two small units folded together stay near the 10:1 ratio, so the allowance
  // is 2x; beyond that a card would start dropping what it reads.
  while (units.length > cap) {
    let at = -1
    let smallest = Number.POSITIVE_INFINITY
    for (let index = 0; index + 1 < units.length; index += 1) {
      const size = units[index].text.length + units[index + 1].text.length
      if (size <= mergeCeiling && size < smallest) {
        smallest = size
        at = index
      }
    }
    if (at < 0) break
    units.splice(at, 2, combine(units[at], units[at + 1]))
  }

  const width = Math.max(2, String(units.length).length)
  return units.map((unit, index) => ({
    id: `s${String(index + 1).padStart(width, '0')}`,
    index: index + 1,
    total: units.length,
    title: unit.title === '' ? '（正文）' : unit.title,
    level: unit.level,
    from: unit.from,
    to: unit.to,
    lineStart: unit.lineStart,
    chars: unit.text.length,
    anchor: unit.from > 0 ? (unit.to > unit.from ? `P${unit.from}-P${unit.to}` : `P${unit.from}`) : `L${unit.lineStart}`,
    text: unit.text,
  }))
}

/** One chapter, asked for bullets only — small enough to never truncate. */
function buildSectionPrompt({ name, pages, unit }) {
  return [
    `文档名：${name}　总页数：${pages || 1}`,
    `本章节：${unit.title}（${unit.anchor}）`,
    `全文共 ${unit.total} 个章节，这是第 ${unit.index} 个。`,
    '',
    '【本章节原文】',
    unit.text,
    '',
    '只整理这一章，按下面的要求输出：',
    '- 3-10 条要点，每条一句话，以 `- ` 开头',
    '- 保留关键参数、型号、编号、单位、数值与限制条件，句末标注出处，如 [P123]',
    '- 本章节里出现的表格、清单、步骤，压成能照着做的要点，不要写"见原文"',
    '- 不要写总述、不要重复文档名、不要加标题、不要替别的章节总结',
    '- 原文没出现的内容一律不写',
  ].join('\n')
}

/** L0: the single overview card, built only from the chapter cards. */
function buildOverviewPrompt({ name, ext, pages, units, cards }) {
  return [
    `文档名：${name}`,
    `类型：${ext || '未知'}　页数：${pages || 1}`,
    `全文共 ${units.length} 个章节单元，下面是按页序排列的每一章的要点（已覆盖全文）。`,
    '',
    ...cards,
    '',
    '请据此输出整份文档的导读卡，结构固定：',
    '## 一句话定位',
    '## 适用对象与前提',
    '## 章节地图（每个一级章节一行：标题 + 页码范围 + 该章解决什么问题）',
    '## 核心概念与术语',
    '## 使用时的坑（限制条件、易混参数、版本差异、图示缺页）',
    '',
    '要求：只依据上面的章节要点，不要补充没有出现的内容；总长 800-1500 字；定位用 [P页码]。',
  ].join('\n')
}

export function createWiki({ ctx, config, store, logger }) {
  const enabled = config?.summaryEnabled !== false
  // 0 means "ask the model what it can take". A fixed default is how a summary
  // ends up truncated on a 500-page manual while the model was nowhere near its
  // limit: the context window and the per-call output cap are different numbers,
  // and neither is knowable without asking the adapter.
  const inputCharsOverride = Math.max(0, Number(config?.summaryInputChars) || 0)
  const maxTokensOverride = Math.max(0, Number(config?.summaryMaxTokens) || 0)
  // How much原文 one card should read. This is *not* the model's capacity — a
  // 1M-token model can read a 72,000-character chapter in one call and would
  // then answer with a 2KB card, a 36:1 squeeze that loses exactly the detail
  // the card exists to keep. Target ~10:1 instead and let the chapter split.
  const cardCharsOverride = Math.max(0, Number(config?.summarySectionChars) || 0)
  const CARD_TARGET_CHARS = cardCharsOverride > 0 ? cardCharsOverride : 24_000
  // '' = pick the cheapest effort the model declares; 'default' = do not send an
  // effort at all; anything else is passed through verbatim.
  const effortOverride = String(config?.summaryReasoningEffort ?? '').trim()
  // Ceiling on chapter cards, not on coverage: a window that no longer fits the
  // input budget is worse than one extra call.
  const MAX_UNITS = clamp(Number(config?.summaryMaxSegments) || 40, 2, 200)
  const CONCURRENCY = clamp(Number(config?.summaryConcurrency) || 3, 1, 8)
  // A batch import of a whole regulation library is mostly reference material:
  // spending a model call per chapter on fifty of them is slow and expensive.
  // Above this many files in one drop, the document stays searchable and the
  // summary waits for a real read. 0 disables the deferral.
  const lazyThreshold = Math.max(0, Number(config?.summaryLazyThreshold ?? 50) || 0)

  /**
   * What the model itself declares, or zeroes when it cannot be asked.
   *
   * `context.contextWindow` is the input+output budget for the whole call;
   * `defaultMaxTokens` is the output cap for one call. Only the second one
   * truncates a card. `efforts` matters for speed, not size: a summarizer that
   * inherits a provider's high thinking level spends most of its wall clock and
   * most of its output tokens before writing a single bullet.
   */
  async function modelLimits(route) {
    try {
      const llm = ctx.get('llm')
      if (llm === undefined || typeof llm.resolveModelInfo !== 'function') {
        return { contextWindow: 0, maxTokens: 0, efforts: [] }
      }
      const info = await llm.resolveModelInfo(route.provider, route.model)
      const efforts = Array.isArray(info?.reasoning?.efforts)
        ? info.reasoning.efforts.map((entry) => String(entry?.id ?? '')).filter((id) => id !== '')
        : []
      return {
        contextWindow: Math.max(0, Number(info?.context?.contextWindow) || 0),
        maxTokens: Math.max(0, Number(info?.defaultMaxTokens) || 0),
        efforts,
      }
    } catch {
      return { contextWindow: 0, maxTokens: 0, efforts: [] }
    }
  }

  /** Lowest first: the ladder every adapter in the wild names its levels after. */
  const EFFORT_LADDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

  /**
   * The thinking level to ask for when turning a chapter into bullets.
   *
   * Summarizing is mechanical — read, extract, normalize — so the cheapest
   * available level is the right default. Passing no effort at all means the
   * provider's own default applies, and that default is tuned for hard
   * reasoning, not for this.
   *
   * Returns undefined (let the adapter decide) when the model declares no
   * efforts or names none we recognize: an unsupported explicit effort is
   * rejected before the request is even sent.
   */
  function pickEffort(limits, override) {
    if (override === 'default') return undefined
    if (override !== '') return override
    let best
    let rank = Number.POSITIVE_INFINITY
    for (const id of limits.efforts) {
      const at = EFFORT_LADDER.indexOf(String(id).toLowerCase())
      if (at >= 0 && at < rank) {
        rank = at
        best = id
      }
    }
    return best
  }

  /**
   * Turn model limits into this plugin's two budgets.
   *
   * Input: about a tenth of the context window, so a 1M-token model reads a
   * whole chapter instead of an 8000-character head. Output: whatever the model
   * allows, capped so one card cannot become a runaway bill.
   */
  async function resolveBudgets(route) {
    const limits = await modelLimits(route)
    const inputChars =
      inputCharsOverride > 0
        ? inputCharsOverride
        : limits.contextWindow > 0
          ? Math.min(200_000, Math.max(20_000, Math.round(limits.contextWindow * 0.1)))
          : 60_000
    const maxTokens =
      maxTokensOverride > 0 ? maxTokensOverride : limits.maxTokens > 0 ? Math.min(32_768, limits.maxTokens) : 16_000
    const cap = Math.max(maxTokens, limits.maxTokens > 0 ? Math.min(65_536, limits.maxTokens) : 32_768)
    return {
      inputChars,
      maxTokens,
      cap,
      contextWindow: limits.contextWindow,
      modelMaxTokens: limits.maxTokens,
      reasoningEffort: pickEffort(limits, effortOverride),
    }
  }

  /** Provider routes that currently have an adapter, or null when llm is absent. */
  function providerIds() {
    try {
      const llm = ctx.get('llm')
      if (llm === undefined || typeof llm.listProviders !== 'function') return null
      return llm
        .listProviders()
        .map((entry) => String(entry?.id ?? ''))
        .filter((id) => id !== '')
    } catch {
      return null
    }
  }

  /**
   * Which model turns chapters into cards.
   *
   * A pinned route wins, and it is pinned on purpose: background work must not
   * follow the chat model. Switching the conversation to a provider that is out
   * of balance (or refuses the request shape) would otherwise kill a build that
   * was already half finished, with no visible cause.
   *
   * A pinned route that no longer exists falls back to the default model instead
   * of failing every call: a stale config must not silently disable the
   * knowledge layer.
   */
  function resolveModel() {
    const provider = String(config?.summaryProvider ?? '').trim()
    const model = String(config?.summaryModel ?? '').trim()
    if (provider !== '' && model !== '') {
      const known = providerIds()
      if (known === null || known.includes(provider)) return { provider, model, source: 'pinned' }
      pinnedMissing = provider
    }
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
      if (selection?.provider && selection?.model) {
        return { provider: String(selection.provider), model: String(selection.model), source: 'default' }
      }
    } catch {
      /* fall through to "no model" */
    }
    return null
  }

  // The configured provider vanished. Remembered so the panel can say why the
  // pinned choice is not the one being used.
  let pinnedMissing = ''

  function describeModel() {
    const model = resolveModel()
    return model === null ? null : `${model.provider}/${model.model}`
  }

  function describeChoice() {
    const model = resolveModel()
    return {
      provider: model?.provider ?? '',
      model: model?.model ?? '',
      source: model?.source ?? 'none',
      pinnedMissing,
      configured: {
        provider: String(config?.summaryProvider ?? '').trim(),
        model: String(config?.summaryModel ?? '').trim(),
      },
    }
  }

  /** Every provider and model an adapter currently advertises, for the picker. */
  async function listRoutes() {
    const llm = ctx.get('llm')
    if (llm === undefined || typeof llm.listProviders !== 'function') return []
    const out = []
    for (const entry of llm.listProviders()) {
      const provider = String(entry?.id ?? '')
      if (provider === '') continue
      let models = []
      try {
        models = (await llm.listModels(provider)).map((item) => ({
          id: String(item?.id ?? ''),
          name: String(item?.name ?? item?.id ?? ''),
        }))
      } catch {
        models = []
      }
      out.push({ provider, name: String(entry?.name ?? provider), models: models.filter((m) => m.id !== '') })
    }
    return out
  }

  /**
   * Pin the summary route, persistently.
   *
   * Written through the config editor so the choice is the plugin's real config —
   * visible in Settings, applied by the Loader, and identical after a restart.
   * There is deliberately no second store: two sources of truth for "which model"
   * is how a pin silently stops pinning.
   */
  async function saveRoute(provider, model) {
    const entry = configEntry(ctx)
    if (entry === undefined) throw new Error(`找不到 ${PLUGIN_ID} 的配置行，或当前版本不支持保存，无法固定摘要模型`)
    const editor = ctx.get('configEditor')
    await editor.edit(entry, (current) => ({ ...current, summaryProvider: provider, summaryModel: model }))
    return { provider, model }
  }

  async function readStream(route, prompt, signal, budget, effort, sessionId) {
    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('llm 服务不可用')
    const parts = []
    let failure = ''
    let finish = 'stop'
    // `llm.stream` rather than `prepareCall`: preparation pins one adapter
    // registration and then rejects the dispatch unless the options equal the
    // resolved config field for field — a pairing meant for the agent loop's
    // logging, not for a one-shot side call.
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      system: SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: budget,
      temperature: 0.2,
      // Omitting this is not neutral: the adapter then applies the provider's
      // default, which is tuned for hard reasoning. See pickEffort.
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      // Some gateways route per session and answer a call that carries no
      // session id with `400 MissingSessionID`. A summarizer has no
      // conversation, so it uses a stable id derived from the document: every
      // retry of the same chapter lands on the same route and prompt cache.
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

  async function callModel(route, prompt, signal, startBudget, cap, effort, sessionId) {
    let budget = startBudget
    let lastFinish = ''
    // A long chapter needs more room than a two-page notice, and a reasoning
    // model spends part of any budget thinking before it writes. Escalate on
    // truncation — not only on empty output, which is the case that leaves a
    // half sentence on disk and reads like the model gave up.
    let best = ''
    let lastError = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let text = ''
      try {
        const result = await readStream(route, prompt, signal, budget, effort, sessionId)
        text = result.text
        lastFinish = result.finish
      } catch (error) {
        // A provider may reject an over-large maxTokens outright. Keep whatever
        // a smaller budget already produced instead of losing the whole call.
        lastError = error
        break
      }
      if (text !== '' && lastFinish !== 'max-tokens') return { text }
      if (text.length > best.length) best = text
      if (budget >= cap) break
      budget = Math.min(cap, budget * 2)
    }
    if (best !== '') {
      // Say so rather than ship a sentence that stops mid-clause.
      return {
        text: `${best}\n\n> 本段触达 token 上限被截断（已尝试到 ${budget} token），可调大 summaryMaxTokens。`,
        note: `章节卡片被截断：finish=${lastFinish || 'max-tokens'}，budget=${budget}`,
      }
    }
    if (lastError !== null) throw lastError
    throw new Error(`模型返回空内容（finish=${lastFinish}，budget=${budget}）`)
  }

  /** Deterministic fallback so a knowledge map exists even with no model. */
  function fallbackSummary({ name, ext, pages, outline, markdown }) {
    // Page markers are structural, not prose; strip them rather than dropping
    // the paragraph they prefix, or a marker-only first line empties the head.
    const cleaned = String(markdown ?? '')
      .replace(/^\s*<!--[^>]*-->\s*$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    const head = cleaned
      .split(/\n{2,}/)
      .filter((block) => block.trim() !== '')
      .slice(0, 6)
      .join('\n\n')
      .slice(0, 1200)
    return [
      '## 一句话概述',
      oneLine(`${name}（${ext}，${pages || 1} 页）`, 120),
      '',
      '## 章节目录',
      outlineText(outline, 120),
      '',
      '## 开头内容',
      head || '（未能抽取到正文）',
      '',
      '> 以上为自动整理的确定性摘要（未使用模型）。',
    ].join('\n')
  }

  // ------------------------------------------------------------- tree files ---

  const treeDir = (kbId, docId) => join(store.paths.wiki(kbId), docId)
  const treeFile = (kbId, docId) => join(treeDir(kbId, docId), 'tree.json')
  const sectionFile = (kbId, docId, sectionId) =>
    join(treeDir(kbId, docId), 'sections', `${String(sectionId).replace(/[^0-9a-z.]/gi, '')}.md`)

  async function readTree(kbId, docId) {
    const tree = await readJson(treeFile(kbId, docId), null)
    if (tree === null || !Array.isArray(tree?.units)) return null
    return tree
  }

  async function readSection(kbId, docId, sectionId) {
    try {
      return await readFile(sectionFile(kbId, docId, sectionId), 'utf8')
    } catch {
      return ''
    }
  }

  /**
   * One writer per document, and the JSON is serialized when the write runs.
   *
   * Chapter cards complete three at a time, so several `writeTree` calls are in
   * flight at once. Each one renamed its own temp file onto the same path, and
   * the last rename to land won — which is not the newest state: a slower write
   * started earlier would overwrite a tree that already recorded later
   * chapters. The symptom was 19 card files on disk with only 12 marked done,
   * which makes the resume point wrong in the expensive direction.
   */
  const treeLocks = new Map()
  function persistQueue(kbId, docId) {
    const key = `${kbId}/${docId}`
    let lock = treeLocks.get(key)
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
      treeLocks.set(key, lock)
    }
    return lock
  }

  async function writeTree(kbId, docId, tree) {
    // `tree` is mutated in place, so serializing inside the queued task means
    // the last write always reflects the newest state rather than the state at
    // the moment the call was made.
    return persistQueue(kbId, docId)(() => writeJsonAtomic(treeFile(kbId, docId), tree))
  }

  /** Run `task` over `items` with at most `limit` in flight. */
  async function mapPool(items, limit, task) {
    const size = Math.max(1, Math.min(limit, items.length))
    let next = 0
    const workers = []
    for (let slot = 0; slot < size; slot += 1) {
      workers.push(
        (async () => {
          for (;;) {
            const index = next
            next += 1
            if (index >= items.length) return
            await task(items[index], index)
          }
        })(),
      )
    }
    await Promise.all(workers)
  }

  /**
   * Reuse the previous plan when it still describes this document.
   *
   * Resuming is the point: a 40-chapter build interrupted at chapter 37 must
   * continue at 37, not spend the same money again. A changed plan (new
   * extraction, new budget) invalidates every card, because the ids no longer
   * mean the same pages.
   */
  async function resumable(kbId, docId, units) {
    const tree = await readTree(kbId, docId)
    if (tree === null || tree.units.length !== units.length) return null
    for (let index = 0; index < units.length; index += 1) {
      const old = tree.units[index]
      if (old?.id !== units[index].id || Number(old?.chars) !== units[index].chars) return null
    }
    return tree
  }

  /**
   * Which chapters already have a card on disk.
   *
   * The file is the resume point, not the status field: a card that was written
   * but whose tree entry got lost to a race still cost real money, and rewriting
   * it is pure waste. A chapter is done when its card exists and is not empty —
   * an empty file is a failure marker, not a card.
   */
  async function completedCards(kbId, docId, units) {
    const done = new Set()
    for (const unit of units) {
      const card = await readSection(kbId, docId, unit.id)
      if (card.trim() !== '') done.add(unit.id)
    }
    return done
  }

  // -------------------------------------------------------------- summarize ---

  async function summarize({ kbId, doc, markdown, onProgress, force = false, visionNotes = [] }) {
    // Picture pages have no prose of their own; the visual note is their text.
    // Splicing it in here means the planner, the cards and the overview all see
    // the same document, including the pages the text layer could not describe.
    const body = mergeVisionNotes(markdown, visionNotes)
    const outline = outlineOf(body)
    const fallback = () => ({
      text: fallbackSummary({ name: doc.name, ext: doc.ext, pages: doc.pages, outline, markdown }),
      model: null,
      segments: 0,
    })
    if (!enabled) return fallback()
    const route = resolveModel()
    if (route === null) return { ...fallback(), note: '没有可用的默认模型' }

    const budgets = await resolveBudgets(route)
    // Plan against the *card* target, never against the raw context window:
    // every unit must still fit the hard input ceiling, and target <= ceiling.
    const planBudget = Math.max(4000, Math.min(budgets.inputChars, CARD_TARGET_CHARS))
    const units = planUnits(body, planBudget, MAX_UNITS, budgets.inputChars)
    if (units.length === 0) return { ...fallback(), note: '抽取文本为空' }

    const modelName = `${route.provider}/${route.model}`
    // Same value for every call about this document, and distinct from any
    // conversation: a gateway that routes per session then keeps one document's
    // work on one route instead of scattering it (or refusing it outright).
    const channel = `kb-${doc.docId}`
    const total = units.length + 1
    const controller = new AbortController()
    // Wall clock follows the number of calls and how many run at once: one
    // fixed timer sized for the single-call case aborts a real manual mid-way.
    const waves = Math.ceil(units.length / CONCURRENCY) + 1
    const timer = setTimeout(() => controller.abort(), Math.min(3_600_000, 150_000 + waves * 90_000))
    timer.unref?.()

    // A card is ~1.5K characters, but a reasoning model spends output tokens
    // thinking before it writes any: an 8K cap can be consumed entirely by
    // that, which returns an empty card with finish=max-tokens.
    const sectionBudget = Math.min(4096, budgets.cap)
    const sectionCap = Math.min(32768, budgets.cap)
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    try {
      // A document that fits in one call does not need a tree: the card and the
      // overview would be two calls producing the same text.
      if (units.length === 1 && units[0].text.length <= budgets.inputChars) {
        const prompt = buildPrompt({
          name: doc.name,
          ext: doc.ext,
          pages: doc.pages,
          outline,
          body: units[0].text,
          sampled: false,
        })
        const result = await callModel(route, prompt, controller.signal, budgets.maxTokens, budgets.cap, budgets.reasoningEffort, channel)
        const card = result.text.slice(0, MAX_CARD_CHARS * 4)
        await ensureDir(join(treeDir(kbId, doc.docId), 'sections'))
        await writeTextAtomic(sectionFile(kbId, doc.docId, units[0].id), `${card}\n`)
        await writeTree(kbId, doc.docId, {
          version: 2,
          docId: doc.docId,
          model: modelName,
          builtAt: Date.now(),
          chunks: units.length,
          units: [
            {
              id: units[0].id,
              title: units[0].title,
              level: 1,
              anchor: units[0].anchor,
              lineStart: units[0].lineStart,
              chars: units[0].chars,
              status: 'done',
            },
          ],
        })
        onProgress?.(total, total)
        return { text: result.text, model: modelName, note: result.note ?? '', segments: 1 }
      }

      const previous = force ? null : await resumable(kbId, doc.docId, units)
      const done = new Set()
      if (previous === null) {
        // A different plan means the old cards describe different page ranges;
        // keeping them would leave `s31.md` from a 30-unit run lying next to a
        // 27-unit tree. Starting clean is the only honest state.
        await rm(join(treeDir(kbId, doc.docId), 'sections'), { recursive: true, force: true })
      } else {
        // Trust the files, not just the status field: a card written by an
        // interrupted run is already paid for, whatever the tree says.
        for (const id of await completedCards(kbId, doc.docId, units)) done.add(id)
        if (done.size > 0) logger?.info?.(`dsh-kb-layers: ${doc.name} 续跑摘要，跳过已完成 ${done.size}/${units.length} 章`)
      }

      const records = units.map((unit) => ({
        id: unit.id,
        title: unit.title,
        level: unit.level,
        anchor: unit.anchor,
        lineStart: unit.lineStart,
        chars: unit.chars,
        status: done.has(unit.id) ? 'done' : 'pending',
      }))
      const tree = { version: 2, docId: doc.docId, model: modelName, builtAt: Date.now(), chunks: units.length, units: records }
      await ensureDir(join(treeDir(kbId, doc.docId), 'sections'))
      await writeTree(kbId, doc.docId, tree)

      let finished = done.size
      if (finished > 0) onProgress?.(finished, total)
      const failed = []
      const cards = new Array(units.length).fill('')

      // Read the cards already on disk so the overview can be built from them
      // without re-reading them one at a time afterwards.
      for (let index = 0; index < units.length; index += 1) {
        if (done.has(units[index].id)) cards[index] = await readSection(kbId, doc.docId, units[index].id)
      }

  /**
   * Errors a retry cannot possibly fix.
   *
   * An expired key or an empty balance answers the same way every time. Retrying
   * it burns a call, a backoff and a bisection to learn what the first response
   * already said, so these fail immediately and stop the run.
   */
  function isFatal(error) {
    const text = String(error?.message ?? error ?? '')
    return (
      /Insufficient Balance|Unauthorized|invalid[_ ]api[_ ]key|MissingSessionID|quota|余额|欠费/i.test(text) ||
      /\b(?:400|401|402|403|404)\b/.test(text)
    )
  }

  /** One chapter, retried once and then bisected rather than dropped. */
  const cardFor = async (unit, depth = 0) => {
    let lastError = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await callModel(
          route,
          buildSectionPrompt({ name: doc.name, pages: doc.pages, unit }),
          controller.signal,
          sectionBudget,
          sectionCap,
          budgets.reasoningEffort,
          channel,
        )
        return { text: result.text, note: result.note ?? '' }
      } catch (error) {
        lastError = error
        if (controller.signal.aborted) throw error
        // A route that rejects the request will reject a smaller one too.
        if (isFatal(error)) throw error
        await sleep(800 * (attempt + 1))
      }
    }
    // Halve a chapter the transport keeps refusing. 24K characters is the
    // planning target, but a provider can still choke on it, and half a
    // chapter summarized is worth more than the whole chapter missing.
    if (depth < 2 && unit.text.length > 8000) {
      const halves = splitAtPages(unit.text, Math.ceil(unit.text.length / 2))
      if (halves.length > 1) {
        const parts = []
        for (let index = 0; index < halves.length; index += 1) {
          const half = halves[index]
          const result = await cardFor(
            {
              ...unit,
              title: `${unit.title}（${index + 1}/${halves.length}）`,
              anchor: half.from > 0 ? `P${half.from}-P${half.to}` : unit.anchor,
              text: half.text,
            },
            depth + 1,
          )
          parts.push(result.text)
        }
        return { text: parts.join('\n'), note: '' }
      }
    }
        throw lastError ?? new Error('章节摘要失败')
      }

      // A dead model route must not be retried forty times. The first few
      // failures tell the whole story — an expired key, an exhausted balance, a
      // gateway that rejects every request — and each retry costs a call, a
      // retry backoff and a bisection attempt. Three identical errors in a row
      // with nothing to show for them means stop and say why.
      let lastFailure = ''
      let streak = 0
      const stopReason = { message: '' }

      await mapPool(units, CONCURRENCY, async (unit, index) => {
        if (done.has(unit.id)) return
        if (stopReason.message !== '') return
        try {
          const result = await cardFor(unit)
          // Land each card immediately: this file is the resume point, and it is
          // also what kb_overview(section_id) will read later.
          await writeTextAtomic(sectionFile(kbId, doc.docId, unit.id), `${result.text.trim()}\n`)
          cards[index] = result.text.trim()
          records[index].status = 'done'
          records[index].note = result.note ?? ''
          streak = 0
          await writeTree(kbId, doc.docId, tree)
        } catch (error) {
          // A chapter that never succeeds leaves a hole, not a dead document:
          // the rest of the manual is still worth digesting, and the hole is
          // named so a later rebuild only has to finish it.
          if (controller.signal.aborted) throw error
          const message = oneLine(String(error?.message ?? error), 200)
          records[index].status = 'failed'
          records[index].note = message
          failed.push(unit.anchor)
          await writeTree(kbId, doc.docId, tree)
          logger?.warn?.(`dsh-kb-layers: ${doc.name} 的 ${unit.anchor}「${unit.title}」摘要失败：${message}`)
          streak = message === lastFailure ? streak + 1 : 1
          lastFailure = message
          if (streak >= 3 && done.size === 0 && cards.every((card) => card === '')) {
            stopReason.message = message
            logger?.warn?.(`dsh-kb-layers: ${doc.name} 连续 ${streak} 章失败，停止本次摘要：${message}`)
          }
        }
        finished += 1
        onProgress?.(finished, total)
      })

      if (stopReason.message !== '') {
        // Naming the route matters: the fix is almost always "pick another model
        // in 设置 → 插件 → dsh-kb-layers", not "wait for it to recover".
        throw new Error(`模型 ${modelName} 连续失败 ${streak} 次，已停止以省下剩余调用：${stopReason.message}`)
      }
      if (cards.every((card) => card === '')) throw new Error(`所有章节都失败（${failed.join('、')}）`)

      // L0: one small card over the chapter cards. This is the only text that
      // reaches INDEX.md, so it names the chapters instead of restating them.
      const packed = units
        .map((unit, index) => ({
          unit,
          card: (cards[index] ?? '').trim().slice(0, MAX_CARD_CHARS),
        }))
        .filter((entry) => entry.card !== '')
        .map((entry) => `### ${entry.unit.title}（${entry.unit.anchor}）\n${entry.card}`)
      const merged = await callModel(
        route,
        buildOverviewPrompt({ name: doc.name, ext: doc.ext, pages: doc.pages, units, cards: packed }),
        controller.signal,
        budgets.maxTokens,
        budgets.cap,
        budgets.reasoningEffort,
        channel,
      )
      onProgress?.(total, total)
      tree.overview = merged.text.slice(0, 8000)
      tree.builtAt = Date.now()
      await writeTree(kbId, doc.docId, tree)

      const note = [
        merged.note ?? '',
        failed.length === 0 ? '' : `未覆盖 ${failed.join('、')}（该章调用失败，可再次「重建摘要」只补这些章）`,
      ]
        .filter(Boolean)
        .join('；')
      return {
        text: merged.text,
        model: modelName,
        note,
        segments: units.length - failed.length,
        // Partial coverage must not overwrite a complete older overview.
        failed: failed.length > 0,
      }
    } catch (error) {
      logger?.warn?.(`dsh-kb-layers: 摘要生成失败（${doc.name}）：${String(error?.message ?? error)}`)
      return {
        text: fallbackSummary({ name: doc.name, ext: doc.ext, pages: doc.pages, outline, markdown }),
        model: null,
        note: String(error?.message ?? error),
        // Callers must not overwrite a good summary with this fallback: the
        // failure may be one transport hiccup, and the previous file is better.
        failed: true,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async function readSummary(kbId, docId) {
    try {
      return await readFile(store.summaryFile(kbId, docId), 'utf8')
    } catch {
      return ''
    }
  }

  /**
   * Every finished chapter card, shaped for the card index.
   *
   * The index exists so a colloquial question can reach a chapter even when the
   * manual never uses that word. Reading the files rather than `tree.json`'s
   * status is deliberate: the file is the resume point, and a card written by an
   * interrupted run is worth searching even if the status still says pending.
   */
  async function readCards(kbId, docId) {
    const tree = await readTree(kbId, docId)
    if (tree === null) return []
    const out = []
    for (const unit of tree.units) {
      if (unit?.status === 'failed') continue
      const text = (await readSection(kbId, docId, unit.id)).trim()
      if (text === '') continue
      const range = /^P(\d+)(?:-P?(\d+))?$/.exec(String(unit.anchor ?? ''))
      const pageStart = range === null ? 0 : Number(range[1])
      const pageEnd = range === null ? 0 : Number(range[2] ?? range[1])
      out.push({
        sectionId: String(unit.id ?? ''),
        title: String(unit.title ?? ''),
        text,
        pageStart,
        pageEnd,
        lineStart: Number(unit.lineStart) || 0,
      })
    }
    return out
  }

  /**
   * Rebuild INDEX.md from what is already on disk. Deliberately deterministic:
   * the map should be identical for identical inputs, and regenerating it must
   * not cost a model call every time a document finishes.
   */
  async function rebuildIndex(kbId) {
    const kb = await store.getKb(kbId)
    if (kb === null) return ''
    const lines = [
      `# ${kb.name}`,
      '',
      kb.description === '' ? '' : `> ${kb.description}`,
      '',
      `文档数：${kb.docs.length}　生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      '',
      '## 文档索引',
      '',
      '| 文档 | 类型 | 页数 | 行数 | 状态 | docId |',
      '| --- | --- | --- | --- | --- | --- |',
    ]
    for (const doc of kb.docs) {
      lines.push(
        `| ${doc.name.replace(/\|/g, '\\|')} | ${doc.ext || '-'} | ${doc.pages ?? '-'} | ${doc.lines ?? '-'} | ${doc.status} | ${doc.docId} |`,
      )
    }
    lines.push('', '## 各文档要点', '')
    for (const doc of kb.docs) {
      lines.push(`### ${doc.name}`, '')
      // The chapter titles are the map: an agent that only reads INDEX.md still
      // learns what each part of the manual is about.
      const tree = await readTree(kbId, doc.docId)
      if (tree !== null && tree.units.length > 0) {
        const top = tree.units.filter((unit) => Number(unit.level) <= 2 || tree.units.length <= 12)
        const shown = (top.length > 0 ? top : tree.units).slice(0, 20)
        lines.push(
          `章节：${shown.map((unit) => `${unit.title}（${unit.anchor}）`).join(' / ')}${
            shown.length < tree.units.length ? ` 等 ${tree.units.length} 章` : ''
          }`,
          '',
        )
      }
      const summary = await readSummary(kbId, doc.docId)
      if (summary !== '') {
        // Demote the summary's own headings so the map keeps one hierarchy.
        const embedded = summary
          .trim()
          .replace(/^(#{1,4})\s/gm, (match, hashes) => `${'#'.repeat(Math.min(6, hashes.length + 3))} `)
          .slice(0, 6000)
        lines.push(embedded)
      } else {
        lines.push(`（暂无摘要，状态：${doc.status}${doc.error ? `，原因：${oneLine(doc.error, 120)}` : ''}）`)
      }
      lines.push('')
    }
    const text = lines.join('\n')
    await writeTextAtomic(store.wikiIndexFile(kbId), text)
    return text
  }

  /** Resolved capability of the summary model, for the health payload. */
  async function describeBudgets() {
    const route = resolveModel()
    if (route === null) {
      return { model: null, contextWindow: 0, inputChars: 0, maxTokens: 0, cap: 0, maxUnits: MAX_UNITS, concurrency: CONCURRENCY }
    }
    const budgets = await resolveBudgets(route)
    return {
      model: `${route.provider}/${route.model}`,
      ...budgets,
      maxUnits: MAX_UNITS,
      concurrency: CONCURRENCY,
    }
  }

  return {
    summarize,
    readSummary,
    readCards,
    readTree,
    readSection,
    rebuildIndex,
    describeModel,
    describeBudgets,
    describeChoice,
    listRoutes,
    saveRoute,
    enabled,
    lazyThreshold,
  }
}

// Exported for the self-test: the unit planner is pure and is where "one
// chapter, one call" is either true or a lie.
export { planUnits as planDocumentUnits }
