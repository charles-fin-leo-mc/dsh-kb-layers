/**
 * Extraction dispatch: plain text is read in-process, everything with a binary
 * container goes through the Python child process.
 */
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, open, readFile, rm } from 'node:fs/promises'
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

const LEGACY = new Map([
  ['ppt', 'pptx'],
  ['xls', 'xlsx'],
])

const SOFFICE_TIMEOUT = 180000
const WORD_TIMEOUT = 60000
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
let wordMissing = false

/**
 * Only a real OLE2 container is worth handing to Word.
 *
 * A `.doc` that is actually RTF, HTML or a renamed .docx is already read
 * losslessly by the Python side; bouncing it through a Word start-up (seconds,
 * one automation process) buys nothing.
 */
async function isOle2(filePath) {
  let handle
  try {
    handle = await open(filePath, 'r')
    const head = Buffer.alloc(8)
    const { bytesRead } = await handle.read(head, 0, 8, 0)
    return bytesRead === 8 && head.equals(OLE2_MAGIC)
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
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

/**
 * Kill only the Office processes that started after this conversion began.
 *
 * The COM guard skips conversion when Word/WPS is already running, so any
 * WINWORD or wps alive after a *timed out* attempt is ours and is sitting hidden
 * in the user's session forever — and, worse, its presence would disable every
 * later conversion. The start-time filter keeps an Office the user opened
 * meanwhile safe. (WPS is included because it shares `Word.Application`; a
 * WINWORD-only check left a stray wps.exe blocking every later .doc.)
 */
async function killStrayWord(sinceMs) {
  const cutoff = new Date(sinceMs - 2000).toISOString()
  const script =
    "Get-Process -Name WINWORD, wps -ErrorAction SilentlyContinue | " +
    // A process owned by someone else can refuse StartTime; treat that as
    // "not ours" rather than letting the pipeline die on an access error.
    `Where-Object { try { $_.StartTime.ToUniversalTime() -ge [datetime]'${cutoff}' } catch { $false } } | ` +
    'Stop-Process -Force'
  await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 20000)
}

/**
 * Wait for our own Word server to disappear before letting the next document in.
 *
 * Real Office keeps WINWORD.EXE alive for a moment after Quit(). The next
 * conversion would then find a WINWORD in the process table, read it as "the
 * user has Word open", and silently drop to the direct reader — so a batch of
 * .doc uploads would get progressively worse quality for no visible reason.
 */
async function waitForWordExit(timeoutMs = 6000) {
  // One PowerShell start for the whole wait: polling from here would spawn a
  // process per 250 ms and cost more than the conversion itself.
  const script = [
    `$deadline = (Get-Date).AddMilliseconds(${timeoutMs})`,
    'while ((Get-Date) -lt $deadline) {',
    '  if (-not (Get-Process -Name WINWORD, wps -ErrorAction SilentlyContinue)) { exit 0 }',
    '  Start-Sleep -Milliseconds 200',
    '}',
    'exit 1',
  ].join('\n')
  const result = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], timeoutMs + 15000)
  return result.code === 0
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
  if (LEGACY.has(ext)) return 'legacy'
  return 'unsupported'
}

/** The modern extension a rejected legacy file should be saved as. */
export function legacyTarget(ext) {
  return LEGACY.get(ext) ?? ''
}

export function supportedExtensions() {
  return [...TEXT_EXTENSIONS, ...PYTHON_EXTENSIONS.keys()]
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

  const pyKind = PYTHON_EXTENSIONS.get(ext)
  // Word and PowerPoint carry their pictures inside the container, so extraction
  // is the only chance to get them out as files the agent can open.
  const extra = (pyKind === 'docx' || pyKind === 'pptx') && cacheDir ? cacheDir : ''
  let meta = null
  let via = `python:${pyKind}`
  if (pyKind === 'doc' && (await isOle2(filePath))) {
    const upgraded = await convertLegacyDoc({ filePath, outPath, cacheDir, python, timeoutMs })
    if (upgraded !== null) {
      meta = upgraded
      via = `${upgraded.converter ?? 'soffice'}:docx`
    }
  }
  if (meta === null) meta = await python.run(pyKind, filePath, outPath, extra, { timeoutMs })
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
