/**
 * Small shared helpers: ids, atomic JSON, filename hygiene, byte formatting.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

export function newId(prefix) {
  return `${prefix}-${randomBytes(5).toString('hex')}`
}

export const KB_ID = /^kb-[0-9a-f]{10}$/
export const DOC_ID = /^doc-[0-9a-f]{10}$/

export function isKbId(value) {
  return typeof value === 'string' && KB_ID.test(value)
}

export function isDocId(value) {
  return typeof value === 'string' && DOC_ID.test(value)
}

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
}

export async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

export async function readJson(file, fallback) {
  try {
    const text = await readFile(file, 'utf8')
    if (text.trim() === '') return fallback
    return JSON.parse(text)
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

/**
 * Replace `target` with `tmp`.
 *
 * Windows refuses a rename onto a file another process has open (the panel may
 * be reading INDEX.md while a document finishes), and antivirus scanners hold
 * short-lived handles too. Retry briefly, then fall back to an in-place write:
 * losing atomicity is better than losing the update.
 */
async function replaceFile(tmp, target) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await rename(tmp, target)
      return
    } catch (error) {
      const code = error?.code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'EEXIST') throw error
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
  const content = await readFile(tmp)
  await writeFile(target, content)
  await rm(tmp, { force: true })
}

/**
 * Write JSON through a temporary sibling and a rename, so a crash mid-write
 * cannot leave a half-parsed registry behind.
 */
export async function writeJsonAtomic(file, value) {
  await ensureDir(dirname(file))
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await replaceFile(tmp, file)
}

export async function writeTextAtomic(file, text) {
  await ensureDir(dirname(file))
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, text, 'utf8')
  await replaceFile(tmp, file)
}

export async function removeTree(target) {
  await rm(target, { recursive: true, force: true })
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function createSha256() {
  return createHash('sha256')
}

/** Strip path separators, control characters, and reserved Windows names. */
export function safeFileName(name, fallback = 'document') {
  const base = basename(String(name ?? '')).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  const cleaned = base.replace(/^\.+/, '').slice(0, 120)
  if (cleaned === '' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(cleaned)) {
    return fallback
  }
  return cleaned
}

export function extensionOf(name) {
  return extname(String(name ?? '')).toLowerCase().replace(/^\./, '')
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** Collapse whitespace for one-line log/preview text. */
export function oneLine(text, limit = 160) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

export function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, n))
}

export function joinPath(...parts) {
  return join(...parts)
}
