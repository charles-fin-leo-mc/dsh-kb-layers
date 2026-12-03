/**
 * Reading windows out of the anchor text layer.
 *
 * Both the HTTP preview and `kb_read_source` go through here so the agent and
 * the human see byte-identical text for the same coordinates.
 */
import { readFile } from 'node:fs/promises'
import { outlineOf } from './chunk.js'

const PAGE_MARK = /^\s*<!--\s*page:(\d+)\s*-->\s*$/
const SLIDE_MARK = /^\s*<!--\s*slide:(\d+)\s*-->\s*$/

export async function loadExtracted(store, kbId, docId) {
  try {
    return await readFile(store.extractedFile(kbId, docId), 'utf8')
  } catch {
    return ''
  }
}

export function splitLines(text) {
  return String(text ?? '').split(/\r?\n/)
}

/** Line range is 1-based and inclusive; the result is clamped, never throws. */
export function sliceLines(lines, start, end) {
  const total = lines.length
  const from = Math.max(1, Math.min(Number(start) || 1, Math.max(1, total)))
  const to = Math.max(from, Math.min(Number(end) || from, total))
  return {
    text: lines.slice(from - 1, to).join('\n'),
    lineStart: from,
    lineEnd: to,
    totalLines: total,
  }
}

/** Locate the line span covered by a page (or slide) range. */
export function findPageRange(lines, pageStart, pageEnd) {
  const want = Math.max(1, Number(pageStart) || 1)
  const wantEnd = Math.max(want, Number(pageEnd) || want)
  let start = -1
  let end = -1
  let lastPage = 0
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(PAGE_MARK) ?? lines[index].match(SLIDE_MARK)
    if (match === null) continue
    const page = Number(match[1])
    lastPage = Math.max(lastPage, page)
    if (page >= want && start === -1) start = index
    if (page <= wantEnd && start !== -1) end = index
  }
  if (start === -1) {
    return { found: false, maxPage: lastPage }
  }
  // The window runs from this page's marker to the next page's marker.
  let stop = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const match = lines[index].match(PAGE_MARK) ?? lines[index].match(SLIDE_MARK)
    if (match === null) continue
    if (Number(match[1]) > wantEnd) {
      stop = index
      break
    }
  }
  return { found: true, fromLine: start + 1, toLine: stop, maxPage: lastPage }
}

/** First window around a literal keyword hit, for "locate then read" requests. */
export function findKeywordWindow(lines, keyword, context = 40, occurrence = 0) {
  const needle = String(keyword ?? '').trim().toLowerCase()
  if (needle === '') return null
  const hits = []
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].toLowerCase().includes(needle)) hits.push(index + 1)
    if (hits.length >= 50) break
  }
  if (hits.length === 0) return null
  // `occurrence` lets a caller walk the hits instead of guessing line numbers:
  // the same term usually appears several times in a long document.
  const at = Math.min(hits.length - 1, Math.max(0, Number(occurrence) || 0))
  const first = hits[at]
  const from = Math.max(1, first - context)
  const to = Math.min(lines.length, first + context)
  return { lineStart: from, lineEnd: to, hits, occurrence: at }
}

export function outlineOfDocument(text) {
  return outlineOf(text)
}
