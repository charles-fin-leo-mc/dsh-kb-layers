/**
 * The retrieval layer: one SQLite database per library, FTS5 for ranking.
 *
 * Chinese has no word delimiters, so the text is not handed to SQLite raw.
 * Every chunk is stored twice: the original text in `chunks` (for display and
 * line-accurate citations) and a token stream in `chunks_fts`. CJK runs become
 * overlapping bigrams, Latin/digit runs become lowercase words. Queries are
 * tokenized the same way, so a two-character Chinese query matches — the
 * `trigram` tokenizer would reject anything shorter than three characters.
 */
import { ensureDir } from './util.js'

let DatabaseSync = null
let sqliteFailure = ''

try {
  const mod = await import('node:sqlite')
  DatabaseSync = mod.DatabaseSync ?? null
  if (DatabaseSync === null) sqliteFailure = 'node:sqlite exposes no DatabaseSync'
} catch (error) {
  sqliteFailure = String(error?.message ?? error)
}

export function sqliteStatus() {
  return { available: DatabaseSync !== null, error: sqliteFailure }
}

const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g
const WORD_RUN = /[a-z0-9][a-z0-9_+#.-]*/g

/** Token stream for one piece of text. Duplicates are kept: term frequency matters. */
export function tokenize(text) {
  const value = String(text ?? '').toLowerCase()
  const tokens = []
  for (const match of value.matchAll(WORD_RUN)) {
    const word = match[0].replace(/[.+-]+$/, '')
    // Single letters and digits are real terms in engineering documents
    // (`A组`, `B档`, `N-1`, `0类`). Dropping them made exactly those identifiers
    // unsearchable, and the LIKE fallback only fires when the whole query misses.
    if (word.length >= 1) tokens.push(word)
  }
  for (const match of value.matchAll(CJK_RUN)) {
    const run = match[0]
    if (run.length === 1) {
      tokens.push(run)
      continue
    }
    for (let i = 0; i + 1 < run.length; i += 1) tokens.push(run.slice(i, i + 2))
  }
  return tokens
}

function uniqueTokens(text) {
  return [...new Set(tokenize(text))]
}

function quote(term) {
  return `"${term.replace(/"/g, '""')}"`
}

/**
 * Build the two FTS5 MATCH expressions for one query.
 *
 * Chinese runs become overlapping bigrams, so a six-character phrase is already
 * five tokens: a single "how many tokens" threshold cannot separate a tight
 * phrase from a long question. Instead both forms are produced and the caller
 * tries the strict one first, falling back to the loose one when it returns
 * nothing — `接口鉴权规则` still finds `接口鉴权规范` because the shared
 * bigrams survive the fallback.
 */
export function matchExpressions(query) {
  const tokens = uniqueTokens(query).slice(0, 24)
  if (tokens.length === 0) return null
  const quoted = tokens.map(quote)
  return { and: quoted.join(' AND '), or: quoted.join(' OR ') }
}

/** The strict form, kept as its own export for callers that only want one. */
export function matchExpression(query) {
  return matchExpressions(query)?.and ?? null
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  doc_id TEXT NOT NULL,
  ord INTEGER NOT NULL,
  section TEXT NOT NULL DEFAULT '',
  page_start INTEGER NOT NULL DEFAULT 0,
  page_end INTEGER NOT NULL DEFAULT 0,
  line_start INTEGER NOT NULL DEFAULT 0,
  line_end INTEGER NOT NULL DEFAULT 0,
  chars INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_by_doc ON chunks(doc_id);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(tokens, tokenize='unicode61 remove_diacritics 2');
-- Chapter cards are generated prose, so they answer the *colloquial* question a
-- manual's own terminology never matches. They live in a second, much smaller
-- index: a card hit is a pointer to the chapter, never a substitute for reading it.
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY,
  doc_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  title TEXT NOT NULL,
  page_start INTEGER NOT NULL DEFAULT 0,
  page_end INTEGER NOT NULL DEFAULT 0,
  line_start INTEGER NOT NULL DEFAULT 0,
  chars INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'card',
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cards_by_doc ON cards(doc_id);
CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(tokens, tokenize='unicode61 remove_diacritics 2');
`

export function createEngine() {
  const open = new Map()

  function db(kbId, indexFile) {
    const cached = open.get(kbId)
    if (cached !== undefined) return cached
    if (DatabaseSync === null) {
      throw new Error(`本地索引不可用：node:sqlite 未加载（${sqliteFailure}）`)
    }
    const handle = new DatabaseSync(indexFile)
    handle.exec('PRAGMA journal_mode = WAL')
    handle.exec('PRAGMA synchronous = NORMAL')
    handle.exec(SCHEMA)
    // An index built before the visual layer existed has no `kind` column, and
    // `CREATE TABLE IF NOT EXISTS` never adds one. Without this migration every
    // existing library would answer a vision query with SQL errors instead of
    // just having no visual notes yet.
    migrate(handle)
    open.set(kbId, handle)
    return handle
  }

  function migrate(handle) {
    try {
      const columns = handle.prepare('PRAGMA table_info(cards)').all()
      if (!columns.some((column) => String(column?.name ?? '') === 'kind')) {
        handle.exec("ALTER TABLE cards ADD COLUMN kind TEXT NOT NULL DEFAULT 'card'")
      }
    } catch {
      /* a fresh database already carries the column; a locked one is retried on the next open */
    }
  }

  function close(kbId) {
    const handle = open.get(kbId)
    if (handle === undefined) return
    open.delete(kbId)
    try {
      handle.close()
    } catch {
      /* a closed handle is not an error here */
    }
  }

  function closeAll() {
    for (const kbId of [...open.keys()]) close(kbId)
  }

  /**
   * Drop one document's rows of one `kind`.
   *
   * Chapter cards and visual notes share the table but are produced by different
   * stages, and each stage re-indexes only what it owns. Deleting by document
   * alone meant a summary rerun silently deleted every visual note.
   */
  function dropCards(handle, docId, kind = 'card') {
    const rows = handle.prepare('SELECT id FROM cards WHERE doc_id = ? AND kind = ?').all(docId, kind)
    if (rows.length > 0) {
      const delFts = handle.prepare('DELETE FROM cards_fts WHERE rowid = ?')
      for (const row of rows) delFts.run(row.id)
    }
    handle.prepare('DELETE FROM cards WHERE doc_id = ? AND kind = ?').run(docId, kind)
  }

  function dropDoc(handle, docId) {
    const rows = handle.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(docId)
    if (rows.length > 0) {
      const delFts = handle.prepare('DELETE FROM chunks_fts WHERE rowid = ?')
      for (const row of rows) delFts.run(row.id)
    }
    handle.prepare('DELETE FROM chunks WHERE doc_id = ?').run(docId)
    dropCards(handle, docId, 'card')
    dropCards(handle, docId, 'vision')
  }

  /**
   * Replace one document's chunks. Runs inside a transaction: a half-written
   * document would otherwise be searchable in a state its own status denies.
   */
  function indexDoc(kbId, indexFile, docId, chunks) {
    const handle = db(kbId, indexFile)
    handle.exec('BEGIN IMMEDIATE')
    try {
      dropDoc(handle, docId)
      const insertChunk = handle.prepare(
        `INSERT INTO chunks (doc_id, ord, section, page_start, page_end, line_start, line_end, chars, text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertFts = handle.prepare('INSERT INTO chunks_fts (rowid, tokens) VALUES (?, ?)')
      chunks.forEach((chunk, index) => {
        const info = insertChunk.run(
          docId,
          index,
          chunk.section ?? '',
          chunk.pageStart ?? 0,
          chunk.pageEnd ?? 0,
          chunk.lineStart ?? 0,
          chunk.lineEnd ?? 0,
          chunk.text.length,
          chunk.text,
        )
        // The heading is indexed with every chunk it covers, twice: a section
        // that spans five chunks must be findable by its own name from any of
        // them, and the repeat lifts heading hits without drowning body terms.
        const section = String(chunk.section ?? '')
        const searchable = section === '' ? chunk.text : `${section}\n${section}\n${chunk.text}`
        insertFts.run(Number(info.lastInsertRowid), tokenize(searchable).join(' '))
      })
      handle.exec('COMMIT')
      // Fold the WAL back into the database file so a library copied or backed
      // up without its `-wal` sibling is still complete.
      try {
        handle.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        /* a checkpoint is an optimisation, not a correctness requirement */
      }
    } catch (error) {
      try {
        handle.exec('ROLLBACK')
      } catch {
        /* the transaction may already be gone */
      }
      throw error
    }
    return chunks.length
  }

  /**
   * Replace one document's chapter cards. Kept separate from `indexDoc` so a
   * knowledge-layer rerun never has to touch the text index.
   */
  function indexCards(kbId, indexFile, docId, cards, kind = 'card') {
    const handle = db(kbId, indexFile)
    handle.exec('BEGIN IMMEDIATE')
    try {
      dropCards(handle, docId, kind)
      const insert = handle.prepare(
        `INSERT INTO cards (doc_id, section_id, title, page_start, page_end, line_start, chars, kind, text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertFts = handle.prepare('INSERT INTO cards_fts (rowid, tokens) VALUES (?, ?)')
      let written = 0
      for (const card of cards) {
        const text = String(card.text ?? '').trim()
        if (text === '') continue
        const title = String(card.title ?? '')
        const info = insert.run(
          docId,
          String(card.sectionId ?? ''),
          title,
          Number(card.pageStart) || 0,
          Number(card.pageEnd) || 0,
          Number(card.lineStart) || 0,
          text.length,
          kind,
          text,
        )
        insertFts.run(Number(info.lastInsertRowid), tokenize(`${title}\n${title}\n${text}`).join(' '))
        written += 1
      }
      handle.exec('COMMIT')
      try {
        handle.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        /* checkpoint is optional */
      }
      return written
    } catch (error) {
      try {
        handle.exec('ROLLBACK')
      } catch {
        /* the transaction may already be gone */
      }
      throw error
    }
  }

  /**
   * Index one document's visual notes as `kind='vision'` cards.
   *
   * A visual note is the same shape as a chapter card — a page-anchored pointer
   * written in the model's own words — so it reuses the table instead of adding
   * a third index that would need its own schema, migration and merge tier.
   */
  function indexVision(kbId, indexFile, docId, notes) {
    return indexCards(
      kbId,
      indexFile,
      docId,
      notes.map((note) => ({
        // The id is supplied by the vision layer so a page unit (`v005`) and a
        // Word picture unit (`i03`) stay distinguishable in a search hit.
        sectionId: String(
          note.sectionId ?? (Number(note.page) > 0 ? `v${String(note.page).padStart(3, '0')}` : String(note.id ?? '')),
        ),
        title: String(note.title ?? (Number(note.page) > 0 ? `P${note.page} 视觉笔记` : `${note.id ?? ''} 视觉笔记`)),
        text: String(note.text ?? ''),
        pageStart: Number(note.page) || 0,
        pageEnd: Number(note.page) || 0,
        lineStart: Number(note.line) || 0,
      })),
      'vision',
    )
  }

  function cardCount(kbId, indexFile, docId, kind = 'card') {
    const handle = db(kbId, indexFile)
    const row = handle.prepare('SELECT COUNT(*) AS n FROM cards WHERE doc_id = ? AND kind = ?').get(docId, kind)
    return Number(row?.n ?? 0)
  }

  function removeDoc(kbId, indexFile, docId) {
    const handle = db(kbId, indexFile)
    dropDoc(handle, docId)
  }

  function stats(kbId, indexFile) {
    const handle = db(kbId, indexFile)
    const row = handle.prepare('SELECT COUNT(*) AS chunks, COUNT(DISTINCT doc_id) AS docs FROM chunks').get()
    return { chunks: Number(row?.chunks ?? 0), docs: Number(row?.docs ?? 0) }
  }

  function runMatch(handle, expression, docId, limit) {
    const filter = docId === undefined ? '' : ' AND c.doc_id = ?'
    const sql = `
      SELECT c.id AS id, c.doc_id AS doc_id, c.section AS section,
             c.page_start AS page_start, c.page_end AS page_end,
             c.line_start AS line_start, c.line_end AS line_end,
             c.text AS text, bm25(chunks_fts) AS score
      FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
      WHERE chunks_fts MATCH ?${filter}
      ORDER BY score
      LIMIT ?`
    const stmt = handle.prepare(sql)
    const args = docId === undefined ? [expression, limit] : [expression, docId, limit]
    return stmt.all(...args)
  }

  function runLike(handle, query, docId, limit) {
    const filter = docId === undefined ? '' : ' AND doc_id = ?'
    const sql = `SELECT id, doc_id, section, page_start, page_end, line_start, line_end, text, 0 AS score
                 FROM chunks WHERE text LIKE ?${filter} LIMIT ?`
    const stmt = handle.prepare(sql)
    const needle = `%${String(query).trim()}%`
    const args = docId === undefined ? [needle, limit] : [needle, docId, limit]
    return stmt.all(...args)
  }

  function runCardMatch(handle, expression, docId, limit) {
    const filter = docId === undefined ? '' : ' AND c.doc_id = ?'
    const sql = `
      SELECT c.id AS id, c.doc_id AS doc_id, c.section_id AS section_id, c.title AS title, c.kind AS kind,
             c.page_start AS page_start, c.page_end AS page_end, c.line_start AS line_start,
             c.chars AS chars, c.text AS text, bm25(cards_fts) AS score
      FROM cards_fts JOIN cards c ON c.id = cards_fts.rowid
      WHERE cards_fts MATCH ?${filter}
      ORDER BY score
      LIMIT ?`
    const stmt = handle.prepare(sql)
    const args = docId === undefined ? [expression, limit] : [expression, docId, limit]
    return stmt.all(...args)
  }

  /**
   * Search one library. Strict AND first, then OR, then a LIKE scan.
   *
   * Three tiers because each covers the previous one's blind spot: AND is
   * precise but dies on a single differing character; OR recovers partial
   * overlap with BM25 ranking; LIKE catches what the tokenizer drops entirely
   * (punctuation-only input, single characters).
   *
   * `matchMode` travels with every row: merging several libraries by rank alone
   * made a library that only produced a loose OR hit tie with one that matched
   * the query strictly, and the caller needs to know when it is reading noise.
   */
  function search(kbId, indexFile, query, { docId, limit = 8 } = {}) {
    const handle = db(kbId, indexFile)
    const trimmed = String(query ?? '').trim()
    if (trimmed === '') return []
    let rows = []
    let matchMode = 'like'
    const expressions = matchExpressions(trimmed)
    if (expressions !== null) {
      for (const [mode, expression] of [
        ['and', expressions.and],
        ['or', expressions.or],
      ]) {
        try {
          rows = runMatch(handle, expression, docId, limit)
        } catch {
          rows = []
        }
        if (rows.length > 0) {
          matchMode = mode
          break
        }
      }
    }
    if (rows.length === 0) {
      try {
        rows = runLike(handle, trimmed, docId, limit)
        matchMode = 'like'
      } catch {
        rows = []
      }
    }
    return rows.map((row) => ({
      kind: 'text',
      matchMode,
      chunkId: Number(row.id),
      docId: String(row.doc_id),
      section: String(row.section ?? ''),
      pageStart: Number(row.page_start ?? 0),
      pageEnd: Number(row.page_end ?? 0),
      lineStart: Number(row.line_start ?? 0),
      lineEnd: Number(row.line_end ?? 0),
      text: String(row.text ?? ''),
      score: Number(row.score ?? 0),
    }))
  }

  /**
   * Search the generated chapter cards.
   *
   * A card says "this chapter is about X" in the user's own vocabulary, so it
   * recovers the colloquial question that the manual's terminology never
   * contains. It is a pointer, not an answer: the caller still reads the card or
   * the source before citing.
   */
  function searchCards(kbId, indexFile, query, { docId, limit = 8 } = {}) {
    const handle = db(kbId, indexFile)
    const trimmed = String(query ?? '').trim()
    if (trimmed === '') return []
    const expressions = matchExpressions(trimmed)
    if (expressions === null) return []
    let rows = []
    let matchMode = 'or'
    for (const [mode, expression] of [
      ['and', expressions.and],
      ['or', expressions.or],
    ]) {
      try {
        rows = runCardMatch(handle, expression, docId, limit)
      } catch {
        rows = []
      }
      if (rows.length > 0) {
        matchMode = mode
        break
      }
    }
    return rows.map((row) => ({
      // `kind` travels with the row: the caller must be able to say "this is a
      // description of a picture, read the page before citing it".
      kind: String(row.kind ?? 'card') === 'vision' ? 'vision' : 'card',
      matchMode,
      sectionId: String(row.section_id ?? ''),
      docId: String(row.doc_id),
      title: String(row.title ?? ''),
      pageStart: Number(row.page_start ?? 0),
      pageEnd: Number(row.page_end ?? 0),
      lineStart: Number(row.line_start ?? 0),
      lineEnd: Number(row.line_start ?? 0),
      text: String(row.text ?? ''),
      score: Number(row.score ?? 0),
    }))
  }

  /** Section outline for one document, from the chunk metadata (no extra file read). */
  function outline(kbId, indexFile, docId) {
    const handle = db(kbId, indexFile)
    const rows = handle
      .prepare(
        `SELECT section, MIN(line_start) AS first_line, MIN(page_start) AS first_page
         FROM chunks WHERE doc_id = ? GROUP BY section ORDER BY first_line`,
      )
      .all(docId)
    return rows.map((row) => ({
      section: String(row.section ?? ''),
      line: Number(row.first_line ?? 0),
      page: Number(row.first_page ?? 0),
    }))
  }

  return {
    db,
    close,
    closeAll,
    indexDoc,
    indexCards,
    indexVision,
    cardCount,
    removeDoc,
    stats,
    search,
    searchCards,
    outline,
  }
}

export async function prepareIndexDir(dir) {
  await ensureDir(dir)
}
