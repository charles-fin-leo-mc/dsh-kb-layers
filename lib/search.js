/**
 * Cross-library retrieval merge, shared by `kb_search` and the panel's search
 * tester.
 *
 * Two things a plain per-library rank merge gets wrong:
 *
 *   - A library that only produced a loose `OR`/`LIKE` hit is not as good as one
 *     that matched the query strictly, yet rank-only fusion scores both Top-1
 *     hits identically. Results are therefore bucketed by match tier first, and
 *     RRF only orders results *inside* a tier.
 *   - One 500-page manual easily fills every slot with its own chunks. A per-
 *     document cap (default 3 when no `doc_id` was requested) leaves room for a
 *     short regulation or a supplementary notice in the same library.
 *
 * Chapter cards are merged as their own tier: they are generated summaries, so
 * they rank below literal text matches but above a LIKE scan that matched only
 * because the tokenizer gave up.
 */

export const MODE_LABEL = { and: 'AND', or: 'OR', like: 'LIKE', card: 'CARD', vision: 'VISION' }

const TEXT_TIER = { and: 0, or: 1, like: 3 }
const CARD_TIER = 2
const CARD_WEIGHT = 0.85

/** Flatten and window one chunk around the query, for a single-line preview. */
export function snippet(text, query, size = 300) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= size) return flat
  const lower = flat.toLowerCase()
  const needle = String(query ?? '').trim().toLowerCase()
  let at = needle === '' ? -1 : lower.indexOf(needle)
  if (at < 0) {
    for (const token of needle.split(/\s+/)) {
      if (token.length < 1) continue
      at = lower.indexOf(token)
      if (at >= 0) break
    }
  }
  if (at < 0) {
    const runs = needle.match(/[\u4e00-\u9fff]{2,}/g) ?? []
    outer: for (const run of runs) {
      for (let index = 0; index + 1 < run.length; index += 1) {
        at = lower.indexOf(run.slice(index, index + 2))
        if (at >= 0) break outer
      }
    }
  }
  if (at < 0) return `${flat.slice(0, size)}…`
  const half = Math.floor(size / 2)
  const from = Math.max(0, at - half)
  const to = Math.min(flat.length, from + size)
  return `${from > 0 ? '…' : ''}${flat.slice(from, to)}${to < flat.length ? '…' : ''}`
}

/**
 * Search every mounted library and merge the results.
 *
 * @returns {{hits: object[], modes: Set<string>, degraded: boolean}}
 */
export function mergeHits({ kbs, engine, store, logger, query, docId, limit, maxPerDoc }) {
  const merged = []
  for (const kb of kbs) {
    let rows = []
    let cards = []
    try {
      rows = engine.search(kb.id, store.sqliteFile(kb.id), query, {
        docId: docId === '' ? undefined : docId,
        limit: limit * 2,
      })
    } catch (error) {
      logger?.warn?.(`dsh-kb-layers: 检索 ${kb.id} 失败：${String(error?.message ?? error)}`)
    }
    try {
      cards = engine.searchCards(kb.id, store.sqliteFile(kb.id), query, {
        docId: docId === '' ? undefined : docId,
        limit,
      })
    } catch {
      /* an older index may not have the cards table yet */
    }
    rows.forEach((row, index) => {
      merged.push({
        ...row,
        kb,
        tier: TEXT_TIER[row.matchMode] ?? TEXT_TIER.like,
        // Reciprocal rank fusion: each library contributes by rank, so one large
        // library cannot drown out a small one by raw score alone.
        rrf: 1 / (60 + index + 1),
      })
    })
    cards.forEach((row, index) => {
      merged.push({
        ...row,
        // Cards and visual notes are their own tier and their own label. Keeping
        // the internal FTS mode would make a card-only result report
        // `match="AND"` even though no source text matched, which reads like a
        // stronger answer than it is. A visual note is labelled separately: it
        // describes pixels, so the agent must check the page before citing it.
        matchMode: row.kind === 'vision' ? 'vision' : 'card',
        kb,
        tier: CARD_TIER,
        rrf: CARD_WEIGHT / (60 + index + 1),
      })
    })
  }

  merged.sort((a, b) => a.tier - b.tier || b.rrf - a.rrf)

  const cap = docId === '' ? Math.max(1, Number(maxPerDoc) || 3) : 0
  const perDoc = new Map()
  const hits = []
  for (const hit of merged) {
    if (cap > 0) {
      const used = perDoc.get(hit.docId) ?? 0
      if (used >= cap) continue
      perDoc.set(hit.docId, used + 1)
    }
    hits.push(hit)
    if (hits.length >= limit) break
  }

  const modes = new Set(hits.map((hit) => hit.matchMode))
  // A hit set with no strict AND result was degraded somewhere; the agent needs
  // to know before it trusts a weak snippet over a keyword it has not tried.
  // Card-only results are excluded: their own match was strict, and calling a
  // chapter card "OR/LIKE fallback" would mislabel the best hit it has.
  const degraded =
    hits.length > 0 &&
    !modes.has('and') &&
    hits.some((hit) => hit.matchMode === 'or' || hit.matchMode === 'like')
  return { hits, modes, degraded }
}

/**
 * Resolve the chapter id (`s001`, …) that owns one search hit.
 *
 * Shared by `kb_search` and the panel's retrieval tester so non-paginated
 * documents (Word, Markdown, code) get the same line-based fallback in both.
 */
export function sectionForHit(tree, hit) {
  // A visual note is anchored to the page or picture it describes, not to a
  // chapter, so its own id is the best pointer available.
  if (hit?.kind === 'card' || hit?.kind === 'vision') return hit.sectionId ?? ''
  if (tree === null || !Array.isArray(tree?.units)) return ''
  if (Number(hit?.pageStart) > 0) {
    let best = ''
    let bestSpan = Number.POSITIVE_INFINITY
    for (const unit of tree.units) {
      const range = /^P(\d+)(?:-P?(\d+))?$/.exec(String(unit?.anchor ?? ''))
      if (range === null) continue
      const from = Number(range[1])
      const to = Number(range[2] ?? range[1])
      if (hit.pageStart < from || hit.pageStart > to) continue
      const span = to - from
      if (span < bestSpan) {
        best = String(unit.id ?? '')
        bestSpan = span
      }
    }
    if (best !== '') return best
  }
  if (Number(hit?.lineStart) > 0) {
    let best = ''
    let bestLine = 0
    for (const unit of tree.units) {
      const line = Number(unit?.lineStart) || 0
      if (line > 0 && line <= hit.lineStart && line >= bestLine) {
        best = String(unit.id ?? '')
        bestLine = line
      }
    }
    return best
  }
  return ''
}
