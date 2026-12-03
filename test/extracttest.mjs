/**
 * Extraction smoke test: drives the Python bridge against real documents and
 * checks the anchored Markdown it produces. Run with `node test/extracttest.mjs <file>...`
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chunkMarkdown, outlineOf } from '../lib/chunk.js'
import { createEngine } from '../lib/engine.js'
import { extractDocument, extractionKind } from '../lib/extract.js'
import { createPythonBridge } from '../lib/python.js'

const files = process.argv.slice(2)
if (files.length === 0) {
  console.error('usage: node test/extracttest.mjs <file> [file...]')
  process.exitCode = 2
  process.exit()
}

const root = await mkdtemp(join(tmpdir(), 'dsh-kb-layers-extract-'))
const python = createPythonBridge({ runtimeDir: join(root, 'runtime') })
const status = await python.status()
console.log('python:', JSON.stringify(status))

const engine = createEngine()
let failures = 0
let index = 0

for (const file of files) {
  index += 1
  const name = file.split(/[\\/]/).pop()
  const ext = name.split('.').pop().toLowerCase()
  const kind = extractionKind(ext)
  console.log(`\n== ${name} [${ext}] kind=${kind}`)
  if (kind === 'unsupported' || kind === 'legacy') {
    console.log('   skipped (unsupported)')
    continue
  }
  const out = join(root, `out-${index}.md`)
  const started = Date.now()
  try {
    const info = await stat(file)
    const result = await extractDocument({
      filePath: file,
      ext,
      name,
      outPath: out,
      python,
      timeoutMs: 180000,
    })
    const chunks = chunkMarkdown(result.markdown, { chunkSize: 900, overlap: 150 })
    const outline = outlineOf(result.markdown)
    const kbId = `kb-${String(index).padStart(10, '0').slice(0, 10)}`
    const indexFile = join(root, `${index}.sqlite`)
    engine.indexDoc(kbId, indexFile, 'doc-0123456789', chunks)
    const probe = chunks.length > 0 ? chunks[0].text.slice(0, 12) : ''
    const hits = engine.search(kbId, indexFile, probe, { limit: 3 })
    console.log(
      `   ${(info.size / 1024).toFixed(0)} KB -> ${result.chars} chars, ${result.lines} lines, ` +
        `${result.pages} pages, ${chunks.length} chunks, ${outline.length} headings, ${Date.now() - started} ms`,
    )
    console.log(`   head: ${JSON.stringify(result.markdown.slice(0, 120))}`)
    if (result.markdown.trim().length < 20) {
      failures += 1
      console.log('   FAIL: empty extraction')
    }
    if (ext === 'pdf' && !result.markdown.includes('<!-- page:')) {
      failures += 1
      console.log('   FAIL: pdf without page markers')
    }
    if (hits.length === 0) {
      failures += 1
      console.log('   FAIL: indexed text not searchable')
    } else {
      console.log(`   search ok: ${JSON.stringify(hits[0].text.slice(0, 60))}`)
    }
    if (ext === 'pdf') {
      const png = join(root, `page-${index}.png`)
      const meta = await python.run('pdf-page', file, png, '1', { timeoutMs: 120000 })
      const pngInfo = await stat(png)
      console.log(`   page render: ${JSON.stringify(meta)} -> ${(pngInfo.size / 1024).toFixed(0)} KB`)
      if (pngInfo.size < 5000) {
        failures += 1
        console.log('   FAIL: rendered page too small')
      }
    }
  } catch (error) {
    failures += 1
    console.log(`   FAIL: ${String(error?.message ?? error)}`)
  }
}

engine.closeAll()
await rm(root, { recursive: true, force: true }).catch(() => {})
console.log(failures === 0 ? '\nall extractions passed' : `\n${failures} failure(s)`)
process.exitCode = failures === 0 ? 0 : 1
