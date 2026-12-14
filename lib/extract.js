/**
 * Extraction dispatch: plain text is read in-process, everything with a binary
 * container goes through the Python child process.
 */
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { writeTextAtomic } from './util.js'

const TEXT_EXTENSIONS = new Set([
  'md', 'markdown', 'mdx', 'txt', 'text', 'log', 'rst', 'tex',
  'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'xml', 'html', 'htm', 'svg',
  'py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue', 'svelte',
  'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'go', 'rs', 'rb', 'php', 'swift', 'm', 'scala',
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'css', 'scss', 'less', 'lua', 'pl', 'r',
])

const PYTHON_EXTENSIONS = new Map([
  ['pdf', 'pdf'],
  ['docx', 'docx'],
  // Legacy Word is parsed in Python too: OLE2 piece table, or the RTF/HTML
  // that sometimes hides behind a .doc name.
  ['doc', 'doc'],
  ['pptx', 'pptx'],
  ['xlsx', 'xlsx'],
  ['xlsm', 'xlsx'],
])

// Containers nothing here can read directly. `.doc` left this map when the
// Python side learned OLE2 piece tables; `.ppt` left it because the slide body
// lives in an OLE2 stream no reader here understands, so it is converted to
// .pptx first (see convertLegacyPpt) instead of being rejected.
const LEGACY = new Map([['xls', 'xlsx']])

const LEGACY_PPT = new Map([['ppt', 'pptx']])

const SOFFICE_TIMEOUT = 180000
const WORD_TIMEOUT = 60000
const PPT_TIMEOUT = 120000
// Escape hatch for machines whose Office automation misbehaves (WPS popups, a
// locked-down COM policy) and the only way to exercise the direct-read path on
// a machine that does have Office installed.
const NO_OFFICE = /^(?:1|true|yes)$/i.test(String(process.env.DSH_KB_NO_OFFICE ?? ''))
let sofficePath

function sofficeCandidates() {
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)
    if (process.env.LOCALAPPDATA) roots.push(join(process.env.LOCALAPPDATA, 'Programs'))
    return roots.map((root) => join(root, 'LibreOffice', 'program', 'soffice.exe'))
  }
  if (process.platform === 'darwin') return ['/Applications/LibreOffice.app/Contents/MacOS/soffice']
  return ['/usr/bin/soffice', '/usr/local/bin/soffice', '/usr/lib/libreoffice/program/soffice']
}

/** Probe once per process: the answer cannot change while the host is running. */
async function findSoffice() {
  if (sofficePath !== undefined) return sofficePath
  sofficePath = null
  for (const candidate of sofficeCandidates()) {
    try {
      await access(candidate, constants.X_OK)
      sofficePath = candidate
      break
    } catch {
      /* not installed here */
    }
  }
  return sofficePath
}

/** Resolve `{ code, timedOut }`; `code` is null when the process could not start. */
function runProcess(command, args, timeoutMs, env) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, {
        windowsHide: true,
        stdio: 'ignore',
        env: env ?? process.env,
      })
    } catch {
      resolve({ code: null, timedOut: false })
      return
    }
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      resolve({ code: null, timedOut: true })
    }, timeoutMs)
    child.on('error', () => {
      clearTimeout(timer)
      if (!timedOut) resolve({ code: null, timedOut: false })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (!timedOut) resolve({ code, timedOut: false })
    })
  })
}

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const ZIP_MAGIC = Buffer.from('PK')
let wordMissing = false
let pptMissing = false

/** First `length` bytes of a file, or null when it cannot be opened. */
async function readHead(filePath, length) {
  let handle
  try {
    handle = await open(filePath, 'r')
    const head = Buffer.alloc(length)
    const { bytesRead } = await handle.read(head, 0, length, 0)
    return head.subarray(0, bytesRead)
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * Only a real OLE2 container is worth handing to Word.
 *
 * A `.doc` that is actually RTF, HTML or a renamed .docx is already read
 * losslessly by the Python side; bouncing it through a Word start-up (seconds,
 * one automation process) buys nothing.
 */
async function isOle2(filePath) {
  const head = await readHead(filePath, OLE2_MAGIC.length)
  return head !== null && head.length === OLE2_MAGIC.length && head.equals(OLE2_MAGIC)
}

/**
 * A `PK` header means the "legacy" file is really a renamed OOXML package.
 *
 * Somebody renaming a .pptx to .ppt is common enough that paying for a
 * PowerPoint/LibreOffice round-trip to rediscover the same zip would be silly —
 * and on a machine without either it would turn a perfectly readable deck into
 * "conversion failed".
 */
async function isZip(filePath) {
  const head = await readHead(filePath, ZIP_MAGIC.length)
  return head !== null && head.equals(ZIP_MAGIC)
}

// One Word automation server per desktop: two uploads converting at the same
// time would open two documents in it and race on SaveAs. Queue them instead.
let convertChain = Promise.resolve()
function serializeConversion(task) {
  const next = convertChain.then(task, task)
  convertChain = next.then(
    () => {},
    () => {},
  )
  return next
}

// Word and PowerPoint each come in two flavours: the real Office process and the
// WPS stand-in, which registers the same ProgIDs. Both flavours must appear in
// every check — "is the user busy?", stray cleanup, and the exit wait.
const WORD_PROCESSES = 'WINWORD, wps'
const PPT_PROCESSES = 'POWERPNT, wpp'

/**
 * Kill only the Office processes that started after this conversion began.
 *
 * The COM guard skips conversion when Word/WPS is already running, so any
 * WINWORD or wps alive after a *timed out* attempt is ours and is sitting hidden
 * in the user's session forever — and, worse, its presence would disable every
 * later conversion. The start-time filter keeps an Office the user opened
 * meanwhile safe. (WPS is included because it shares `Word.Application`; a
 * WINWORD-only check left a stray wps.exe blocking every later .doc. PowerPoint
 * has the same shape: POWERPNT plus WPS Presentation's wpp.exe.)
 */
async function killStrayOffice(names, sinceMs) {
  const cutoff = new Date(sinceMs - 2000).toISOString()
  const script =
    `Get-Process -Name ${names} -ErrorAction SilentlyContinue | ` +
    // A process owned by someone else can refuse StartTime; treat that as
    // "not ours" rather than letting the pipeline die on an access error.
    `Where-Object { try { $_.StartTime.ToUniversalTime() -ge [datetime]'${cutoff}' } catch { $false } } | ` +
    'Stop-Process -Force'
  await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 20000)
}

function killStrayWord(sinceMs) {
  return killStrayOffice(WORD_PROCESSES, sinceMs)
}

function killStrayPpt(sinceMs) {
  return killStrayOffice(PPT_PROCESSES, sinceMs)
}

/**
 * Wait for our own Office server to disappear before letting the next file in.
 *
 * Real Office keeps WINWORD.EXE alive for a moment after Quit(). The next
 * conversion would then find a WINWORD in the process table, read it as "the
 * user has Word open", and silently drop to the direct reader — so a batch of
 * .doc uploads would get progressively worse quality for no visible reason.
 * PowerPoint leaves the same short-lived tail, so the wait is parameterised by
 * process name instead of duplicated.
 */
async function waitForOfficeExit(names, timeoutMs = 6000) {
  // One PowerShell start for the whole wait: polling from here would spawn a
  // process per 250 ms and cost more than the conversion itself.
  const script = [
    `$deadline = (Get-Date).AddMilliseconds(${timeoutMs})`,
    'while ((Get-Date) -lt $deadline) {',
    `  if (-not (Get-Process -Name ${names} -ErrorAction SilentlyContinue)) { exit 0 }`,
    '  Start-Sleep -Milliseconds 200',
    '}',
    'exit 1',
  ].join('\n')
  const result = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], timeoutMs + 15000)
  return result.code === 0
}

function waitForWordExit(timeoutMs = 6000) {
  return waitForOfficeExit(WORD_PROCESSES, timeoutMs)
}

function waitForPptExit(timeoutMs = 6000) {
  return waitForOfficeExit(PPT_PROCESSES, timeoutMs)
}

/**
 * Convert with the Word that is already installed, if any.
 *
 * This is the highest-fidelity route: Word writes a real .docx, so heading
 * styles that carry no numbering survive and the pictures are exported for
 * `kb_inspect_raw`. It is also the most delicate, because Word's COM server is
 * shared with whatever the user has open — see killStrayWord and the exit-42
 * guard inside the script.
 */
async function convertWithWord({ filePath, target, timeoutMs }) {
  if (process.platform !== 'win32' || wordMissing) return null
  let script
  try {
    script = await readFile(new URL('./word-convert.ps1', import.meta.url), 'utf8')
  } catch {
    wordMissing = true
    return null
  }
  const started = Date.now()
  const budget = Math.min(Number(timeoutMs) || WORD_TIMEOUT, WORD_TIMEOUT)
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], budget, {
    ...process.env,
    DSH_KB_DOC_IN: filePath,
    DSH_KB_DOC_OUT: target,
  })
  if (result.timedOut) {
    await killStrayWord(started)
    return null
  }
  if (result.code === 43) {
    // Not installed: remember it so every later .doc does not pay the probe.
    wordMissing = true
    return null
  }
  // 42 means the user has Word or WPS open right now — transient, so nothing is
  // cached and nothing is killed: that Office instance is not ours.
  if (result.code !== 0) {
    if (result.code !== 42) await killStrayWord(started)
    return null
  }
  try {
    await access(target)
  } catch {
    await killStrayWord(started)
    return null
  }
  await waitForWordExit()
  return target
}

/**
 * Convert `.doc` to `.docx` before reading it.
 *
 * The direct reader below always works and keeps the body text, but it cannot
 * recover heading styles that carry no numbering, nor export the pictures. A
 * conversion is a strict upgrade — and strictly optional: every failure mode
 * (not installed, Word busy, hung, produced nothing) returns null and the
 * caller falls back to reading the file directly.
 */
async function convertLegacyDoc({ filePath, outPath, cacheDir, python, timeoutMs }) {
  if (NO_OFFICE) return null
  return serializeConversion(async () => {
    const workDir = join(dirname(outPath), 'convert')
    const stem = basename(filePath).replace(/\.[^.]+$/, '')
    const produced = join(workDir, `${stem}.docx`)
    try {
      await mkdir(workDir, { recursive: true })
      const converted = await convertWithWord({ filePath, target: produced, timeoutMs })
      if (converted === null) {
        const soffice = await findSoffice()
        if (soffice === null) return null
        const done = await runProcess(
          soffice,
          ['--headless', '--norestore', '--nolockcheck', '--convert-to', 'docx', '--outdir', workDir, filePath],
          Math.min(Number(timeoutMs) || SOFFICE_TIMEOUT, SOFFICE_TIMEOUT),
        )
        if (done.code !== 0) return null
      }
      await access(produced)
      const meta = await python.run('docx', produced, outPath, cacheDir ?? '', { timeoutMs })
      return { ...meta, tocSource: 'docx', converter: converted === null ? 'soffice' : 'word' }
    } catch {
      return null
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  })
}

/**
 * Convert or export with the PowerPoint that is already installed, if any.
 *
 * Same contract as convertWithWord: `mode: 'convert'` writes a .pptx that the
 * Python reader can parse with full fidelity (speaker notes, embedded pictures),
 * `mode: 'pdf'` writes a whole-page PDF that can be rendered to PNG. Never
 * throwing is the point: every caller has a fallback.
 *
 * The failure *reason* is returned rather than swallowed, because "the user has
 * PowerPoint open right now" and "PowerPoint is not installed" need different
 * advice, and only this function can tell them apart.
 * @returns {Promise<{path: string} | {reason: 'busy'|'missing'|'failed'|'timeout'|'unsupported'}>}
 */
async function convertWithPowerPoint({ filePath, target, mode = 'convert', timeoutMs }) {
  if (process.platform !== 'win32') return { reason: 'unsupported' }
  if (pptMissing) return { reason: 'missing' }
  let script
  try {
    script = await readFile(new URL('./ppt-convert.ps1', import.meta.url), 'utf8')
  } catch {
    pptMissing = true
    return { reason: 'missing' }
  }
  const started = Date.now()
  const budget = Math.min(Number(timeoutMs) || PPT_TIMEOUT, PPT_TIMEOUT)
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], budget, {
    ...process.env,
    DSH_KB_PPT_IN: filePath,
    DSH_KB_PPT_OUT: target,
    DSH_KB_PPT_MODE: mode,
  })
  if (result.timedOut) {
    await killStrayPpt(started)
    return { reason: 'timeout' }
  }
  if (result.code === 43) {
    // Not installed: remember it so every later .ppt does not pay the COM probe.
    pptMissing = true
    return { reason: 'missing' }
  }
  // 42 means the user has PowerPoint or WPS Presentation open right now —
  // transient, so nothing is cached and nothing is killed: that instance holds
  // the user's own deck and is not ours to close.
  if (result.code !== 0) {
    if (result.code !== 42) await killStrayPpt(started)
    return { reason: result.code === 42 ? 'busy' : 'failed' }
  }
  try {
    await access(target)
  } catch {
    await killStrayPpt(started)
    return { reason: 'failed' }
  }
  await waitForPptExit()
  return { path: target }
}

/**
 * Convert `.ppt` to `.pptx` before reading it.
 *
 * The Python side has no OLE2 slide reader, so unlike `.doc` there is no direct
 * fallback: a failed conversion is a failed document. It still never throws —
 * the caller decides what to tell the user — and it stays inside
 * serializeConversion because one automation server cannot hold two decks at
 * once.
 *
 * A renamed `.pptx` is short-circuited before any converter is started: the
 * bytes are already readable, and on a machine with no PowerPoint at all this is
 * the difference between "parsed" and "cannot open".
 */
async function convertLegacyPpt({ filePath, outPath, cacheDir, python, timeoutMs }) {
  if (NO_OFFICE) return null
  return serializeConversion(async () => {
    const workDir = join(dirname(outPath), 'convert')
    const stem = basename(filePath).replace(/\.[^.]+$/, '')
    const produced = join(workDir, `${stem}.pptx`)
    try {
      if (await isZip(filePath)) {
        const meta = await python.run('pptx', filePath, outPath, cacheDir ?? '', { timeoutMs })
        return { ...meta, tocSource: 'pptx', converter: 'python' }
      }
      await mkdir(workDir, { recursive: true })
      const converted = await convertWithPowerPoint({ filePath, target: produced, mode: 'convert', timeoutMs })
      if (converted.path === undefined) {
        const soffice = await findSoffice()
        if (soffice === null) return null
        const done = await runProcess(
          soffice,
          ['--headless', '--norestore', '--nolockcheck', '--convert-to', 'pptx', '--outdir', workDir, filePath],
          Math.min(Number(timeoutMs) || SOFFICE_TIMEOUT, SOFFICE_TIMEOUT),
        )
        if (done.code !== 0) return null
      }
      await access(produced)
      const meta = await python.run('pptx', produced, outPath, cacheDir ?? '', { timeoutMs })
      return { ...meta, tocSource: 'pptx', converter: converted.path === undefined ? 'soffice' : 'powerpoint' }
    } catch {
      return null
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  })
}

const HTML_EXTENSIONS = new Set(['html', 'htm'])

/**
 * Only real source code gets a fence. Fencing a `.txt` meeting note or a `.csv`
 * export adds a fake heading and a wrapper that chunking then has to peel off,
 * and it makes the extracted text read worse than the original.
 */
const CODE_EXTENSIONS = new Set([
  'py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue', 'svelte',
  'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'go', 'rs', 'rb', 'php', 'swift', 'm', 'scala',
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'css', 'scss', 'less', 'lua', 'pl', 'r',
])

export function extractionKind(ext) {
  if (TEXT_EXTENSIONS.has(ext)) return 'text'
  if (PYTHON_EXTENSIONS.has(ext)) return 'python'
  // `.ppt` is not "unsupported" any more: it is convertible, so it gets its own
  // kind and a route that tries PowerPoint, then LibreOffice, then fails loudly.
  if (LEGACY.has(ext)) return 'legacy'
  if (LEGACY_PPT.has(ext)) return 'legacy-ppt'
  return 'unsupported'
}

/** The modern extension a rejected legacy file should be saved as. */
export function legacyTarget(ext) {
  return LEGACY.get(ext) ?? LEGACY_PPT.get(ext) ?? ''
}

export function supportedExtensions() {
  // `ppt` is supported through conversion, so the upload picker must offer it
  // even though nothing reads it in place.
  return [...TEXT_EXTENSIONS, ...PYTHON_EXTENSIONS.keys(), ...LEGACY_PPT.keys()]
}

function decodeText(buffer) {
  let text = buffer.toString('utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function looksBinary(buffer) {
  const window = buffer.subarray(0, Math.min(buffer.length, 4096))
  for (const byte of window) if (byte === 0) return true
  return false
}

function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|table|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function lineCount(text) {
  if (text === '') return 0
  return text.split('\n').length
}

const PPT_FAILED_MESSAGE =
  '旧版 .ppt 转换失败：本机没有可用的 PowerPoint/WPS/LibreOffice，或 PowerPoint 正开着。请另存为 .pptx 后重新上传，或关掉 PowerPoint 再试。'

/**
 * Produce the anchored Markdown for one document and write it to `outPath`.
 *
 * `cacheDir` is where embedded pictures land (Word/PPT). They are copied, never
 * described: a pre-generated caption loses the axis ticks and the branch ids,
 * while a path the agent can open with `read_image` keeps all of it.
 * @returns {Promise<{markdown: string, pages: number, lines: number, chars: number, via: string}>}
 */
export async function extractDocument({ filePath, ext, name, outPath, cacheDir, python, timeoutMs }) {
  const kind = extractionKind(ext)

  if (kind === 'legacy') {
    throw new Error(`不支持旧版 .${ext} 格式，请另存为 .${LEGACY.get(ext)} 后重新上传`)
  }
  if (kind === 'unsupported') {
    throw new Error(`不支持的文件类型 .${ext}`)
  }

  if (kind === 'text') {
    const buffer = await readFile(filePath)
    if (looksBinary(buffer)) throw new Error(`文件看起来是二进制内容，但扩展名 .${ext} 被当作文本处理`)
    let text = decodeText(buffer)
    if (HTML_EXTENSIONS.has(ext)) text = htmlToText(text)
    const markdown = CODE_EXTENSIONS.has(ext) ? fenceIfCode(text, ext) : text
    await writeTextAtomic(outPath, markdown)
    return { markdown, pages: 1, lines: lineCount(markdown), chars: markdown.length, via: 'text' }
  }

  let meta = null
  let via
  if (kind === 'legacy-ppt') {
    // .ppt must become .pptx before anything can read it; a renamed .pptx is
    // handled inside convertLegacyPpt without starting a converter at all.
    const upgraded = await convertLegacyPpt({ filePath, outPath, cacheDir, python, timeoutMs })
    if (upgraded === null) throw new Error(PPT_FAILED_MESSAGE)
    meta = upgraded
    via = `${upgraded.converter ?? 'soffice'}:pptx`
  } else {
    const pyKind = PYTHON_EXTENSIONS.get(ext)
    // Word and PowerPoint carry their pictures inside the container, so
    // extraction is the only chance to get them out as files the agent can open.
    const extra = (pyKind === 'docx' || pyKind === 'pptx') && cacheDir ? cacheDir : ''
    via = `python:${pyKind}`
    if (pyKind === 'doc' && (await isOle2(filePath))) {
      const upgraded = await convertLegacyDoc({ filePath, outPath, cacheDir, python, timeoutMs })
      if (upgraded !== null) {
        meta = upgraded
        via = `${upgraded.converter ?? 'soffice'}:docx`
      }
    }
    if (meta === null) meta = await python.run(pyKind, filePath, outPath, extra, { timeoutMs })
  }
  const markdown = await readFile(outPath, 'utf8')
  const pages = Number(meta?.pages ?? 0) || 1
  return {
    markdown,
    pages,
    lines: lineCount(markdown),
    chars: markdown.length,
    via,
    // Carried through so the document record can say "this PDF has 111 real
    // headings" or "P364 is a diagram, the text layer will not describe it".
    headings: Number(meta?.headings ?? 0) || 0,
    tocSource: String(meta?.tocSource ?? ''),
    scannedCount: Number(meta?.scannedCount ?? 0) || 0,
    thinCount: Array.isArray(meta?.thinPages) ? meta.thinPages.length : 0,
    figureCount: Number(meta?.figureCount ?? 0) || 0,
    // Page lists, not just counts: `kb_search` flags a hit that landed on a
    // diagram page or a scanned page without re-reading the extracted file.
    figurePages: Array.isArray(meta?.figurePages) ? meta.figurePages.map(Number).filter((n) => n > 0) : [],
    scannedList: Array.isArray(meta?.scannedPages) ? meta.scannedPages.map(Number).filter((n) => n > 0) : [],
    // Slides whose text layer is nearly empty (a full-bleed diagram, a screenshot)
    // and the speaker notes that were recovered: both come from the PPTX reader,
    // and both are what tells the agent "the text here is not the whole slide".
    sparsePages: Array.isArray(meta?.sparsePages) ? meta.sparsePages.map(Number).filter((n) => n > 0) : [],
    noteCount: Number(meta?.notes ?? 0) || 0,
    // A landscape document gets a wider "this page has no text" budget: a slide
    // carries a title, a footer and a dozen labels inside the drawing, so it
    // reads as 60-120 characters even when the drawing is the whole content.
    // Judging it against a portrait-manual budget drops the very pages the
    // visual layer exists for.
    landscape: meta?.landscape === true,
    // Pages a diagram was drawn on as vectors: no bitmap to count, but still a
    // page whose content is a picture.
    vectorPages: Array.isArray(meta?.vectorPages) ? meta.vectorPages.map(Number).filter((n) => n > 0) : [],
    // PDF parameter/limit tables restored as Markdown by PyMuPDF.
    tableCount: Number(meta?.tableCount ?? 0) || 0,
    imageCount: Number(meta?.images ?? 0) || 0,
    // Legacy .doc pictures live in an OLE store that is not read here: the
    // count is reported so the note can say "convert to .docx for pictures".
    pictureCount: Number(meta?.pictures ?? 0) || 0,
  }
}

/** Keep code files readable but visibly non-prose, so chunking does not merge them with prose. */
function fenceIfCode(text, ext) {
  if (text.trim() === '') return text
  const language = ext === 'htm' ? 'html' : ext
  return `# ${ext.toUpperCase()} 文本\n\n\`\`\`${language}\n${text.replace(/```/g, '``\u200b`')}\n\`\`\`\n`
}

/**
 * Turn a paged layout into a whole-page PDF that can be rendered to an image.
 *
 * Only pdf / pptx / ppt mean anything here: a PDF *is* the render source, and a
 * slide deck has to become one before a page can be looked at. Everything else
 * returns null so the caller can say "this type has no pages to show".
 *
 * Never throws. This backs a tool call, and a missing converter or a locked file
 * must degrade to "no render available", not fail the turn.
 *
 * A refusal carries the reason instead of a bare null: "close PowerPoint and
 * retry" and "install a converter" are different instructions, and the caller
 * cannot tell them apart from an empty result.
 * @returns {Promise<
 *   {path: string, via: 'native'|'cache'|'powerpoint'|'soffice'} |
 *   {reason: 'unsupported'|'busy'|'missing'|'failed'|'timeout'}
 * >}
 */
export async function ensureRenderPdf({ filePath, ext, cacheDir, docId, timeoutMs }) {
  // The original file already is the render source: copying it would only make
  // the cache and the library disagree about which bytes are current.
  if (ext === 'pdf') return { path: filePath, via: 'native' }
  if (ext !== 'pptx' && ext !== 'ppt') return { reason: 'unsupported' }
  if (!cacheDir || !docId) return { reason: 'unsupported' }

  const target = join(cacheDir, `${docId}.pdf`)
  try {
    await mkdir(cacheDir, { recursive: true })
    try {
      await access(target)
      return { path: target, via: 'cache' }
    } catch {
      /* not exported yet */
    }
    const outcome = await serializeConversion(async () => {
      // Re-check under the lock: two concurrent renders of the same deck would
      // otherwise both convert, and the second would overwrite the first.
      try {
        await access(target)
        return { via: 'cache' }
      } catch {
        /* still missing */
      }
      const byPowerPoint = NO_OFFICE
        ? { reason: 'unsupported' }
        : await convertWithPowerPoint({ filePath, target, mode: 'pdf', timeoutMs })
      if (byPowerPoint.path !== undefined) return { via: 'powerpoint' }
      const soffice = await findSoffice()
      // No converter at all: report *why* the COM route was unavailable, so the
      // caller can say "close PowerPoint and retry" instead of "install Office".
      if (soffice === null) return { reason: byPowerPoint.reason === 'busy' ? 'busy' : 'missing' }
      const done = await runProcess(
        soffice,
        ['--headless', '--norestore', '--nolockcheck', '--convert-to', 'pdf', '--outdir', cacheDir, filePath],
        Math.min(Number(timeoutMs) || SOFFICE_TIMEOUT, SOFFICE_TIMEOUT),
      )
      if (done.code !== 0) return { reason: 'failed' }
      // LibreOffice always writes `<source stem>.pdf`; the cache is keyed by doc
      // id, so the result has to be renamed (both names are built as full paths,
      // which keeps CJK and spaces in the source name working).
      const stem = basename(filePath).replace(/\.[^.]+$/, '')
      const produced = join(cacheDir, `${stem}.pdf`)
      if (produced !== target) {
        await rm(target, { force: true }).catch(() => {})
        await rename(produced, target)
      }
      await access(target)
      return { via: 'soffice' }
    })
    if (outcome?.via === undefined) return { reason: outcome?.reason ?? 'failed' }
    return { path: target, via: outcome.via }
  } catch {
    return { reason: 'failed' }
  }
}
