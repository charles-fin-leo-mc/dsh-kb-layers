/**
 * Durable library state.
 *
 * `registry.json` lists the libraries; each library's own `meta.json` is the
 * source of truth for its name, description and document records. Document
 * records live in JSON rather than SQLite so that a corrupt or deleted index
 * never loses the file inventory — the index is a derived artifact.
 *
 * Every mutation goes through one queue per file: read-modify-write on a JSON
 * file is not atomic on its own, and two uploads landing together would
 * otherwise drop one of them.
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ensureDir,
  isDocId,
  isKbId,
  newId,
  readJson,
  removeTree,
  safeFileName,
  writeJsonAtomic,
} from './util.js'

function serial() {
  let tail = Promise.resolve()
  return (task) => {
    const run = tail.then(task, task)
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

/**
 * `searchable` is the moment the document becomes usable: text extracted and
 * indexed. `enriching` is the knowledge layer still running behind it. A user
 * must be able to ask questions about an 800-page manual in seconds, not after
 * the model has finished writing forty chapter cards.
 */
const DOC_STATUSES = new Set([
  'queued',
  'parsing',
  'indexing',
  'searchable',
  'enriching',
  'summarizing',
  'ready',
  'failed',
])

export function createStore(root, options = {}) {
  const registryPath = join(root, 'registry.json')
  const mountsPath = join(root, 'mounts.json')
  const lockRegistry = serial()
  const lockMounts = serial()
  const metaLocks = new Map()
  // Libraries a brand-new conversation starts with. An explicit empty mount list
  // is stored as `[]` (an opt-out), so the fallback only applies to sessions
  // that were never configured at all.
  const defaultMounts = [...new Set((Array.isArray(options.defaultMounts) ? options.defaultMounts : []).filter((id) => isKbId(id)))]

  const metaLock = (kbId) => {
    let lock = metaLocks.get(kbId)
    if (lock === undefined) {
      lock = serial()
      metaLocks.set(kbId, lock)
    }
    return lock
  }

  const paths = {
    root,
    kb: (kbId) => join(root, kbId),
    meta: (kbId) => join(root, kbId, 'meta.json'),
    raw: (kbId) => join(root, kbId, 'raw'),
    extracted: (kbId) => join(root, kbId, 'extracted'),
    wiki: (kbId) => join(root, kbId, 'wiki'),
    cache: (kbId) => join(root, kbId, '.cache'),
    index: (kbId) => join(root, kbId, 'index.sqlite'),
  }

  let registryState = null
  let mountsState = null
  let knownIds = new Set()
  const metaCache = new Map()

  async function loadRegistry() {
    if (registryState !== null) return registryState
    const data = await readJson(registryPath, { version: 1, kbs: [] })
    const kbs = Array.isArray(data?.kbs) ? data.kbs.filter((entry) => isKbId(entry?.id)) : []
    registryState = { version: 1, kbs }
    knownIds = new Set(kbs.map((entry) => entry.id))
    return registryState
  }

  async function loadMounts() {
    if (mountsState !== null) return mountsState
    const data = await readJson(mountsPath, { version: 1, sessions: {} })
    const sessions = data?.sessions !== null && typeof data?.sessions === 'object' ? data.sessions : {}
    mountsState = { version: 1, sessions }
    return mountsState
  }

  async function saveMounts(next) {
    mountsState = next
    await writeJsonAtomic(mountsPath, next)
  }

  /**
   * Drop mount records that point at libraries which no longer exist.
   *
   * `mounts.json` is append-only while sessions come and go: without this, a
   * long-lived install accumulates an entry per conversation forever. Empty
   * arrays are deliberately kept — they record "this session unmounted
   * everything", which is what keeps the default-mount fallback from
   * re-attaching a library the user explicitly removed.
   */
  async function pruneMounts() {
    const mounts = await loadMounts()
    await lockMounts(async () => {
      const next = {}
      let changed = false
      for (const [sessionId, ids] of Object.entries(mounts.sessions)) {
        if (!Array.isArray(ids)) {
          changed = true
          continue
        }
        const kept = ids.filter((id) => knownIds.has(id))
        if (kept.length !== ids.length) changed = true
        next[sessionId] = kept
      }
      if (changed) {
        mounts.sessions = next
        await saveMounts(mounts)
      }
    })
  }

  /** Synchronous view for prompt assembly, which cannot await. */
  function mountsOfSync(sessionId) {
    if (mountsState === null || typeof sessionId !== 'string' || sessionId === '') return []
    const stored = mountsState.sessions[sessionId]
    const ids = Array.isArray(stored) ? stored : defaultMounts
    return ids.filter((id) => knownIds.size === 0 || knownIds.has(id))
  }

  async function loadMeta(kbId) {
    if (!isKbId(kbId)) return null
    const meta = await readJson(paths.meta(kbId), null)
    if (meta === null || typeof meta !== 'object') {
      metaCache.delete(kbId)
      return null
    }
    const docs = Array.isArray(meta.docs) ? meta.docs.filter((doc) => isDocId(doc?.docId)) : []
    const value = {
      id: kbId,
      name: String(meta.name ?? kbId),
      description: String(meta.description ?? ''),
      createdAt: Number(meta.createdAt ?? 0),
      updatedAt: Number(meta.updatedAt ?? 0),
      docs,
    }
    metaCache.set(kbId, value)
    return value
  }

  async function saveMeta(meta) {
    const next = {
      id: meta.id,
      name: meta.name,
      description: meta.description,
      createdAt: meta.createdAt,
      updatedAt: Date.now(),
      docs: meta.docs,
    }
    metaCache.set(meta.id, { ...next, docs: next.docs })
    await writeJsonAtomic(paths.meta(meta.id), next)
  }

  const api = {
    root,
    paths,

    /** Configured libraries a never-configured session starts with. */
    get defaultMounts() {
      return [...defaultMounts]
    },

    async init() {
      await ensureDir(root)
      await ensureDir(join(root, '.runtime'))
    },

    /** Load registry, mounts and every library's metadata into memory once. */
    async warm() {
      const registry = await loadRegistry()
      await loadMounts()
      await pruneMounts()
      for (const entry of registry.kbs) await loadMeta(entry.id)
    },

    /** Cached metadata for synchronous callers such as prompt assembly. */
    peekKb(kbId) {
      return metaCache.get(kbId) ?? null
    },

    async listKbs() {
      const registry = await loadRegistry()
      const out = []
      for (const entry of registry.kbs) {
        const meta = await loadMeta(entry.id)
        if (meta === null) continue
        out.push(meta)
      }
      out.sort((a, b) => a.createdAt - b.createdAt)
      return out
    },

    async getKb(kbId) {
      return loadMeta(kbId)
    },

    async createKb({ name, description }) {
      const id = newId('kb')
      const meta = {
        id,
        name: String(name ?? '').trim() || '未命名知识库',
        description: String(description ?? '').trim(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        docs: [],
      }
      await ensureDir(paths.raw(id))
      await ensureDir(paths.extracted(id))
      await ensureDir(paths.wiki(id))
      await ensureDir(paths.cache(id))
      await saveMeta(meta)
      await lockRegistry(async () => {
        const registry = await loadRegistry()
        registry.kbs.push({ id, createdAt: meta.createdAt })
        knownIds.add(id)
        await writeJsonAtomic(registryPath, registry)
      })
      return meta
    },

    async updateKb(kbId, patch) {
      return metaLock(kbId)(async () => {
        const meta = await loadMeta(kbId)
        if (meta === null) return null
        if (typeof patch?.name === 'string' && patch.name.trim() !== '') meta.name = patch.name.trim()
        if (typeof patch?.description === 'string') meta.description = patch.description.trim()
        await saveMeta(meta)
        return meta
      })
    },

    async deleteKb(kbId) {
      if (!isKbId(kbId)) return false
      await removeTree(paths.kb(kbId))
      await lockRegistry(async () => {
        const registry = await loadRegistry()
        registry.kbs = registry.kbs.filter((entry) => entry.id !== kbId)
        knownIds.delete(kbId)
        await writeJsonAtomic(registryPath, registry)
      })
      await lockMounts(async () => {
        const mounts = await loadMounts()
        let changed = false
        for (const [sessionId, ids] of Object.entries(mounts.sessions)) {
          const next = (Array.isArray(ids) ? ids : []).filter((id) => id !== kbId)
          if (next.length !== (Array.isArray(ids) ? ids.length : 0)) {
            mounts.sessions[sessionId] = next
            changed = true
          }
        }
        if (changed) await saveMounts(mounts)
      })
      return true
    },

    async mutateKb(kbId, mutate) {
      return metaLock(kbId)(async () => {
        const meta = await loadMeta(kbId)
        if (meta === null) return null
        const next = await mutate(meta)
        await saveMeta(next ?? meta)
        return next ?? meta
      })
    },

    async addDoc(kbId, doc) {
      return api.mutateKb(kbId, (meta) => {
        meta.docs = meta.docs.filter((entry) => entry.docId !== doc.docId)
        meta.docs.push(doc)
        return meta
      })
    },

    async updateDoc(kbId, docId, patch) {
      return api.mutateKb(kbId, (meta) => {
        const doc = meta.docs.find((entry) => entry.docId === docId)
        if (doc === undefined) return meta
        Object.assign(doc, patch, { updatedAt: Date.now() })
        return meta
      })
    },

    async removeDoc(kbId, docId) {
      const result = await api.mutateKb(kbId, (meta) => {
        meta.docs = meta.docs.filter((entry) => entry.docId !== docId)
        return meta
      })
      return result !== null
    },

    async getDoc(kbId, docId) {
      const meta = await loadMeta(kbId)
      if (meta === null) return null
      const doc = meta.docs.find((entry) => entry.docId === docId)
      return doc === undefined ? null : { kb: meta, doc }
    },

    /** Every document in one library that still needs work, for restart recovery. */
    async pendingDocs(kbId) {
      const meta = await loadMeta(kbId)
      if (meta === null) return []
      return meta.docs.filter(
        (doc) =>
          DOC_STATUSES.has(doc.status) &&
          doc.status !== 'ready' &&
          doc.status !== 'failed' &&
          // A deliberately deferred summary is not interrupted work: re-queueing
          // it at startup would turn "import fifty files cheaply" into a full
          // nightly model bill after the first restart.
          doc.summaryPending !== true &&
          doc.visionPending !== true,
      )
    },

    async findDocBySha(kbId, sha) {
      const meta = await loadMeta(kbId)
      if (meta === null) return null
      return meta.docs.find((doc) => doc.sha256 === sha) ?? null
    },

    rawFile(kbId, doc) {
      const stored = typeof doc?.storedName === 'string' && doc.storedName !== '' ? doc.storedName : `${doc.docId}__${safeFileName(doc.name)}`
      return join(paths.raw(kbId), stored)
    },

    extractedFile(kbId, docId) {
      return join(paths.extracted(kbId), `${docId}.md`)
    },

    summaryFile(kbId, docId) {
      return join(paths.wiki(kbId), `${docId}.summary.md`)
    },

    /** The per-document chapter tree directory (`tree.json` + `sections/`). */
    docWikiDir(kbId, docId) {
      return join(paths.wiki(kbId), docId)
    },

    /** The SQLite retrieval database for one library. */
    sqliteFile(kbId) {
      return join(paths.wiki(kbId), '..', 'index.sqlite')
    },

    /** The generated `INDEX.md` knowledge map. Never a database path. */
    wikiIndexFile(kbId) {
      return join(paths.wiki(kbId), 'INDEX.md')
    },

    async mountsOf(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return []
      await loadMounts()
      await loadRegistry()
      return mountsOfSync(sessionId)
    },

    /** Non-awaiting view, for prompt assembly which must answer synchronously. */
    mountsOfSync(sessionId) {
      return mountsOfSync(sessionId)
    },

    async setMounts(sessionId, kbIds) {
      if (typeof sessionId !== 'string' || sessionId === '') return []
      await loadRegistry()
      const next = [...new Set((Array.isArray(kbIds) ? kbIds : []).filter((id) => knownIds.has(id)))]
      await lockMounts(async () => {
        const mounts = await loadMounts()
        // An empty array is an explicit choice, not a missing record: it is what
        // stops `defaultMounts` from re-attaching the library on the next read.
        mounts.sessions[sessionId] = next
        await saveMounts(mounts)
      })
      return next
    },

    /** Remove one library from every session that had it mounted. */
    async detachKb(kbId) {
      await lockMounts(async () => {
        const mounts = await loadMounts()
        let changed = false
        for (const [sessionId, ids] of Object.entries(mounts.sessions)) {
          const list = Array.isArray(ids) ? ids : []
          const next = list.filter((id) => id !== kbId)
          if (next.length !== list.length) {
            mounts.sessions[sessionId] = next
            changed = true
          }
        }
        if (changed) await saveMounts(mounts)
      })
    },

    async listDir(dir) {
      try {
        return await readdir(dir, { withFileTypes: true })
      } catch {
        return []
      }
    },
  }

  return api
}
