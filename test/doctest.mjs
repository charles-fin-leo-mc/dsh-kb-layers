/**
 * Legacy .doc regression test.
 *
 * Fixtures are hand-written rather than generated: a real Word 97-2003 file
 * needs Word to produce, and the bugs this covers are all in the decoding, not
 * in the container walk. Each fixture pins one thing that has actually broken —
 * `\uc1` read as a Unicode escape, RTF bytes decoded with the document code page
 * instead of the *font's* charset, a table flattened into prose.
 *
 * Run: node test/doctest.mjs
 *
 * The OLE2 branch is covered separately: `python test/docfix.py sample.docx` builds a
 * document with headings, a table and a PAGE field, and Word's "save as .doc"
 * turns it into a real 97-2003 container for `node test/extracttest.mjs sample.doc`.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractDocument, extractionKind, legacyTarget, supportedExtensions } from '../lib/extract.js'
import { createPythonBridge } from '../lib/python.js'

let passed = 0
let failed = 0

function check(name, ok, detail = '') {
  if (ok) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.log(`  FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

// -- fixtures -------------------------------------------------------------
// GBK (font 3, \fcharset134): 第 = b5da, 章 = d5c2, 概 = b8c5, 述 = caf6,
// 序 = d0f2, 号 = bac5, 项 = cfee, 目 = c4bf.
// Shift-JIS (font 7, \fcharset128): 和 = 9861, 定 = 92e8. Decoding those with
// the document's cp936 produces 榓 and 掕, which is the bug this catches.
const RTF = [
  '{\\rtf1\\ansi\\ansicpg936\\deff0',
  '{\\fonttbl{\\f0\\fnil\\fcharset0 Calibri;}{\\f3\\fnil\\fcharset134 SimSun;}',
  '{\\f7\\fnil\\fcharset128 MS Gothic;}}',
  "\\pard \\f3 \\'b5\\'da1\\'d5\\'c2 \\'b8\\'c5\\'ca\\'f6 \\par",
  '\\pard \\f0 \\uc1 \\u26415 ?\\u35821 ?\\par',
  "\\pard \\f7 \\'98\\'61\\'92\\'e8 \\par",
  "\\trowd \\cellx2000 \\f3 \\'d0\\'f2\\'ba\\'c5 \\cell \\'cf\\'ee\\'c4\\'bf \\cell \\row",
  "\\pard \\f3 \\'bd\\'e1\\'ca\\'f8\\par",
  "{\\footer \\f3 \\'b5\\'da \\'d2\\'b3 \\par}",
  '}',
].join('\n')

const HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>x</title></head><body>
<h1>第2章 检验项目</h1>
<p>本表列出了检验项目。</p>
<table border=1>
<tr><td>序号</td><td>项目</td></tr>
<tr><td>1</td><td>绝缘电阻</td></tr>
</table>
<h2>2.1 检验周期</h2>
<h2>附录A 记录</h2>
</body></html>`

// A .docx renamed to .doc must be routed to the OOXML reader, not the OLE one.
const RENAMED = Buffer.from('PK\u0003\u0004 definitely not a real zip', 'latin1')

const root = await mkdtemp(join(tmpdir(), 'dsh-kb-layers-doc-'))
const python = createPythonBridge({ runtimeDir: join(root, 'runtime') })
const status = await python.status()
console.log('python:', JSON.stringify(status))

async function extract(name, bytes) {
  const filePath = join(root, name)
  await writeFile(filePath, bytes)
  return extractDocument({
    filePath,
    ext: 'doc',
    name,
    outPath: join(root, `${name}.md`),
    cacheDir: join(root, 'cache'),
    python,
    timeoutMs: 60000,
  })
}

try {
  console.log('\n== dispatch')
  check("extractionKind('doc') 走 python 解析", extractionKind('doc') === 'python', extractionKind('doc'))
  // Legacy PowerPoint is accepted now: it is converted to .pptx (COM, then
  // LibreOffice) and parsed with python-pptx, so it must not hit the "另存为
  // .pptx 后重传" rejection path that .xls still uses.
  check("extractionKind('ppt') 是 legacy-ppt（先转换再解析）", extractionKind('ppt') === 'legacy-ppt', extractionKind('ppt'))
  check("extractionKind('xls') 仍是 legacy", extractionKind('xls') === 'legacy', extractionKind('xls'))
  check('.ppt 支持上传', supportedExtensions().includes('ppt'))
  check("legacyTarget('ppt') === 'pptx'", legacyTarget('ppt') === 'pptx')
  check("legacyTarget('doc') 为空（.doc 已支持）", legacyTarget('doc') === '')

  console.log('\n== RTF 挂在 .doc 名下')
  const rtf = await extract('rtf.doc', Buffer.from(RTF, 'latin1'))
  check('via 是 python:doc', rtf.via === 'python:doc', rtf.via)
  check('tocSource 是 rtf', rtf.tocSource === 'rtf', rtf.tocSource)
  check('GBK 标题正确', rtf.markdown.includes('# 第1章 概述'), rtf.markdown.split('\n')[0])
  check('字体的 Shift-JIS 段按字体字符集解码', rtf.markdown.includes('和定'))
  check('没有被当成 cp936 解出 榓/掕', !rtf.markdown.includes('榓') && !rtf.markdown.includes('掕'))
  check('\\uN + \\uc1 回退字符没漏成正文', rtf.markdown.includes('术语') && !rtf.markdown.includes('术?'))
  check('\\uc1 没被当成 \\u 转义', !rtf.markdown.includes('c1 '))
  check(
    '\\cell 行变成 markdown 表格',
    rtf.markdown.includes('| 序号 | 项目 |') && rtf.markdown.includes('| --- | --- |'),
    rtf.markdown,
  )
  check('页脚没有混进正文', !rtf.markdown.includes('第 页'))

  console.log('\n== HTML 挂在 .doc 名下')
  const html = await extract('html.doc', Buffer.from(HTML, 'utf8'))
  check('tocSource 是 html', html.tocSource === 'html', html.tocSource)
  check('h1 变成一级标题', html.markdown.includes('# 第2章 检验项目'))
  check('编号 h2 变成二级标题', html.markdown.includes('## 2.1 检验周期'))
  // 附录 is a top-level chapter in Chinese manuals, so it is level 1 by design.
  check('附录A 识别为一级标题', html.markdown.includes('# 附录A 记录'))
  check(
    '单元格并成一行表格，不是每格一行',
    html.markdown.includes('| 序号 | 项目 |') && html.markdown.includes('| 1 | 绝缘电阻 |'),
    html.markdown,
  )

  console.log('\n== 改名的 .docx / 垃圾文件')
  let renamedNote = ''
  try {
    await extract('renamed.doc', RENAMED)
    renamedNote = '没有报错'
  } catch (error) {
    renamedNote = String(error?.message ?? error)
  }
  // A zip header sends it to the docx reader, which then fails on the truncated
  // archive — the point is that it does not fall through to the OLE reader.
  check('zip 头被转给 docx 读取（失败也在 docx 里失败）', /改名的 \.docx/.test(renamedNote), renamedNote)

  let garbage = ''
  try {
    await extract('garbage.doc', Buffer.from('just some text, not a word file', 'utf8'))
  } catch (error) {
    garbage = String(error?.message ?? error)
  }
  check('不认识的 .doc 给出可读错误', /不是 Word 97-2003 二进制/.test(garbage), garbage)
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
