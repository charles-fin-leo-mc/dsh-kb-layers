/**
 * Anchor-preserving chunking.
 *
 * A chunk is only useful to the agent if it can say where it came from, so
 * every block carries its own line span and page span, and each chunk records
 * the span of the blocks it merged. Headings update a section path; the
 * `<!-- page:N -->` markers the extractor writes update the page cursor.
 */

const PAGE_MARK = /^\s*<!--\s*page:(\d+)\s*-->\s*$/
const SLIDE_MARK = /^\s*<!--\s*slide:(\d+)\s*-->\s*$/
const SHEET_MARK = /^\s*<!--\s*sheet:(.*?)\s*-->\s*$/
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const FENCE = /^\s*(?:```|~~~)/

/**
 * Split one oversized block (a long table, a wall of code) into pieces that
 * still respect line boundaries, so no single chunk can blow the context.
 */
function splitOversized(block, limit) {
  if (block.text.length <= limit * 2) return [block]
  const lines = block.text.split('\n')
  const pieces = []
  let current = []
  let size = 0
  for (const line of lines) {
    if (current.length > 0 && size + line.length + 1 > limit) {
      pieces.push(current.join('\n'))
      current = []
      size = 0
    }
    current.push(line)
    size += line.length + 1
  }
  if (current.length > 0) pieces.push(current.join('\n'))
  return pieces.map((text, index) => ({
    ...block,
    text,
    // The split is line-accurate: each piece owns a contiguous line range.
    lineStart: block.lineStart + countLines(pieces.slice(0, index).join('\n')),
    lineEnd: block.lineStart + countLines(pieces.slice(0, index + 1).join('\n')) - 1,
  }))
}

function countLines(text) {
  if (text === '') return 0
  let count = 1
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') count += 1
  return count
}

function blocksOf(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/)
  const blocks = []
  const headingPath = []
  let page = 0
  let slide = 0
  let sheet = ''
  let buffer = []
  let start = 0
  let pageStart = 0
  let pageEnd = 0
  let inFence = false

  const flush = (endLine) => {
    if (buffer.length === 0) return
    const text = buffer.join('\n').trim()
    if (text !== '') {
      blocks.push({
        text,
        lineStart: start,
        lineEnd: endLine,
        pageStart: pageStart || pageEnd || 0,
        pageEnd: pageEnd || pageStart || 0,
        section: headingPath.filter(Boolean).join(' / '),
      })
    }
    buffer = []
  }

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const lineNo = index + 1

    const pageMatch = raw.match(PAGE_MARK)
    if (pageMatch) {
      flush(lineNo - 1)
      page = Number(pageMatch[1])
      pageStart = page
      pageEnd = page
      continue
    }
    const slideMatch = raw.match(SLIDE_MARK)
    if (slideMatch) {
      flush(lineNo - 1)
      slide = Number(slideMatch[1])
      pageStart = slide
      pageEnd = slide
      continue
    }
    const sheetMatch = raw.match(SHEET_MARK)
    if (sheetMatch) {
      flush(lineNo - 1)
      sheet = sheetMatch[1]
      continue
    }

    // Structural markers, not prose. They stay in the extracted file — where
    // `kb_read_source` surfaces them as "this page has a diagram" — but they
    // must not enter the index or pad a chunk's word count.
    if (/^\s*<!--\s*(?:figures|image|scanned-page|tables)\s*:/.test(raw)) {
      flush(lineNo - 1)
      continue
    }

    // A `# comment` inside a fenced block is code, not a heading: tracking the
    // fence keeps Python/shell/YAML comments out of the section tree.
    if (FENCE.test(raw)) {
      inFence = !inFence
    } else if (!inFence) {
      const headingMatch = raw.match(HEADING)
      if (headingMatch) {
        flush(lineNo - 1)
        const level = headingMatch[1].length
        headingPath.length = Math.max(0, level - 1)
        headingPath[level - 1] = headingMatch[2].trim()
      }
    }

    if (raw.trim() === '') {
      flush(lineNo - 1)
      continue
    }

    if (buffer.length === 0) {
      start = lineNo
      pageStart = page || slide || 0
    }
    buffer.push(raw)
    pageEnd = page || slide || pageEnd
  }
  flush(lines.length)

  if (sheet !== '') {
    // A spreadsheet's block has no page cursor; its sheet name is the anchor.
    for (const block of blocks) {
      if (block.section === '') block.section = sheet
    }
  }
  return blocks
}

function makeChunk(blocks) {
  const first = blocks[0]
  const last = blocks[blocks.length - 1]
  return {
    text: blocks.map((block) => block.text).join('\n\n'),
    section: first.section,
    lineStart: first.lineStart,
    lineEnd: last.lineEnd,
    pageStart: first.pageStart,
    pageEnd: last.pageEnd,
  }
}

/**
 * Chunk extracted Markdown into anchor-carrying windows.
 * @param {string} markdown extracted text with page markers
 * @param {{chunkSize?: number, overlap?: number}} options
 */
export function chunkMarkdown(markdown, options = {}) {
  const chunkSize = Math.max(200, Number(options.chunkSize) || 900)
  const overlap = Math.max(0, Math.min(Number(options.overlap) || 150, Math.floor(chunkSize / 2)))
  const blocks = blocksOf(markdown).flatMap((block) => splitOversized(block, chunkSize))

  if (blocks.length === 0) return []

  const chunks = []
  let window = []
  let size = 0

  const measure = (list) =>
    list.reduce((total, block, index) => total + block.text.length + (index === 0 ? 0 : 2), 0)

  for (const block of blocks) {
    const addition = block.text.length + (window.length === 0 ? 0 : 2)
    if (window.length > 0 && size + addition > chunkSize) {
      chunks.push(makeChunk(window))
      // Carry the trailing blocks whose combined size fits the overlap budget.
      const carry = []
      let carrySize = 0
      for (let index = window.length - 1; index >= 0; index -= 1) {
        const blockSize = window[index].text.length + (carry.length === 0 ? 0 : 2)
        if (carrySize + blockSize > overlap) break
        carry.unshift(window[index])
        carrySize += blockSize
      }
      window = carry
      size = measure(window)
    }
    window.push(block)
    size = measure(window)
  }
  if (window.length > 0) chunks.push(makeChunk(window))

  // Drop slivers produced only by heading splits; keep at least one chunk.
  const kept = chunks.filter((chunk) => chunk.text.trim().length >= 30)
  return kept.length > 0 ? kept : chunks.slice(0, 1)
}

/** Heading outline of an extracted document, with the line each heading sits on. */
export function outlineOf(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/)
  const out = []
  const stack = []
  let page = 0
  let inFence = false
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    // PowerPoint carries `<!-- slide:N -->` instead of `<!-- page:N -->`. Both
    // are page coordinates to the caller: an outline entry that loses its page
    // cannot be turned into a `kb_read_source page_start=` read.
    const pageMatch = raw.match(PAGE_MARK) ?? raw.match(SLIDE_MARK)
    if (pageMatch) {
      page = Number(pageMatch[1])
      continue
    }
    if (FENCE.test(raw)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const headingMatch = raw.match(HEADING)
    if (!headingMatch) continue
    const level = headingMatch[1].length
    stack.length = Math.max(0, level - 1)
    stack[level - 1] = headingMatch[2].trim()
    out.push({
      level,
      title: headingMatch[2].trim(),
      path: stack.filter(Boolean).join(' / '),
      line: index + 1,
      page,
    })
  }
  return out
}

export const PAGE_MARKER = PAGE_MARK
