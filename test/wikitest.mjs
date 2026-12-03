/**
 * Knowledge-layer harness: the chapter tree, run end to end against a fake model.
 *
 * Two invariants are worth a test of their own, because both fail silently and
 * both cost money when they break:
 *
 *   - Every chapter whose card is on disk must be recorded as done. Cards finish
 *     three at a time, and an unserialized tree write let an older snapshot land
 *     last, leaving 19 files with 12 marked done — the resume point then redoes
 *     chapters that were already paid for.
 *   - A resume must reuse the cards on disk and only call the model for what is
 *     missing. It must also send the cheapest reasoning effort the model
 *     declares: summarizing is mechanical, and inheriting a high thinking level
 *     burns wall clock and output tokens before writing a single bullet.
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createStore } from '../lib/store.js'
import { createWiki } from '../lib/wiki.js'

let failures = 0
function check(name, pass, detail = '') {
  if (pass) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const root = join(tmpdir(), `dsh-kb-layers-wiki-${Math.random().toString(16).slice(2, 8)}`)
const kbId = 'kb-0011223344'
const docId = 'doc-0011223344'

/** A model that answers instantly and records how it was called. */
function fakeLlm() {
  const calls = []
  return {
    calls,
    resolveModelInfo: async () => ({
      context: { contextWindow: 200_000 },
      defaultMaxTokens: 8192,
      reasoning: { efforts: [{ id: 'high' }, { id: 'low' }, { id: 'medium' }] },
    }),
    stream(options) {
      calls.push({ effort: options.reasoningEffort, maxTokens: options.maxTokens, prompt: options.messages[0].content[0].text })
      const text = options.messages[0].content[0].text
      const isOverview = text.includes('请据此输出整份文档的导读卡')
      const body = isOverview ? '## 一句话定位\n总览卡片。\n' : '- 要点一 [P1]\n- 要点二 [P2]\n'
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: body }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

const ctxFor = (llm) => ({ get: (name) => (name === 'llm' ? llm : undefined) })

try {
  await rm(root, { recursive: true, force: true })
  await mkdir(root, { recursive: true })
  const store = createStore(root)
  await store.init()
  await store.createKb({ name: '测试库' })
  const kb = (await store.listKbs())[0].id

  // Twelve chapters, each big enough that the planner keeps them separate.
  const chapters = Array.from({ length: 12 }, (_, index) => {
    const page = index * 5 + 1
    const body = Array.from({ length: 40 }, (_, line) => `第 ${index + 1} 章正文第 ${line + 1} 行，参数与限值说明。`).join('\n')
    return `<!-- page:${page} -->\n# 第 ${index + 1} 章 标题${index + 1}\n${body}`
  })
  const markdown = chapters.join('\n')
  const doc = { docId, name: '测试手册.pdf', ext: 'pdf', pages: 60 }

  const llm = fakeLlm()
  const wiki = createWiki({
    ctx: ctxFor(llm),
    config: {
      summaryProvider: 'test',
      summaryModel: 'fake',
      summarySectionChars: 3000,
      summaryMaxSegments: 40,
      summaryConcurrency: 3,
    },
    store,
    logger: { info() {}, warn() {} },
  })

  const first = await wiki.summarize({ kbId: kb, doc, markdown })
  const treePath = join(store.paths.wiki(kb), docId, 'tree.json')
  const tree = JSON.parse(await readFile(treePath, 'utf8'))
  const cards = await readdir(join(store.paths.wiki(kb), docId, 'sections'))

  check('a tree was written', tree.units.length > 1, `units=${tree.units.length}`)
  check('overview card is the model output', first.text.includes('总览卡片'), first.text.slice(0, 60))
  check(
    'every chapter with a card is marked done',
    tree.units.filter((unit) => unit.status === 'done').length === tree.units.length,
    JSON.stringify(tree.units.map((unit) => `${unit.id}:${unit.status}`)),
  )
  check('card files and tree entries agree', cards.length === tree.units.length, `files=${cards.length} units=${tree.units.length}`)
  check(
    'the cheapest declared effort is used',
    llm.calls.every((call) => call.effort === 'low'),
    JSON.stringify([...new Set(llm.calls.map((call) => call.effort))]),
  )

  // ---- resume: reuse the files, redo only what is missing ----
  const victim = tree.units[3].id
  await rm(join(store.paths.wiki(kb), docId, 'sections', `${victim}.md`), { force: true })
  const before = llm.calls.length
  const second = await wiki.summarize({ kbId: kb, doc, markdown })
  const recap = llm.calls.slice(before)
  const recapSections = recap.filter((call) => !call.prompt.includes('请据此输出整份文档的导读卡'))

  check('resume only asks for the missing chapter', recapSections.length === 1, `${recapSections.length} chapter calls`)
  check('resume still rebuilds the overview', second.text.includes('总览卡片'))
  const after = JSON.parse(await readFile(treePath, 'utf8'))
  check(
    'resume leaves every chapter done',
    after.units.every((unit) => unit.status === 'done'),
    JSON.stringify(after.units.filter((unit) => unit.status !== 'done').map((unit) => unit.id)),
  )

  // ---- the file is the resume point, not the status field ----
  // A card on disk already cost a model call. If the status says "failed" while
  // the card is there (an interrupted run, a lost tree update), redoing it is
  // pure waste — this is the state a 40-chapter manual was actually left in.
  const orphan = after.units[5]
  orphan.status = 'failed'
  orphan.note = 'Insufficient Balance'
  await writeFile(treePath, `${JSON.stringify(after, null, 2)}\n`, 'utf8')
  const beforeOrphan = llm.calls.length
  await wiki.summarize({ kbId: kb, doc, markdown })
  const orphanCalls = llm.calls.slice(beforeOrphan).filter((call) => !call.prompt.includes('请据此输出整份文档的导读卡'))
  check(
    'a chapter whose card exists is not paid for twice',
    orphanCalls.length === 0,
    `${orphanCalls.length} chapter calls`,
  )
  const repaired = JSON.parse(await readFile(treePath, 'utf8'))
  check(
    'the stale failure status is cleared',
    repaired.units[5].status === 'done',
    `${repaired.units[5].id}:${repaired.units[5].status}`,
  )

  // ---- a failed chapter must not erase a complete overview ----
  const failing = {
    calls: [],
    resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 8192 }),
    stream(options) {
      const text = options.messages[0].content[0].text
      const isOverview = text.includes('请据此输出整份文档的导读卡')
      return (async function* () {
        if (isOverview) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'Insufficient Balance', code: 'BALANCE' } } }
          return
        }
        yield { type: 'text-delta', index: 0, text: '- 新卡片\n' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const broken = createWiki({
    ctx: ctxFor(failing),
    config: { summaryProvider: 'test', summaryModel: 'fake', summarySectionChars: 3000 },
    store,
    logger: { info() {}, warn() {} },
  })
  const third = await broken.summarize({ kbId: kb, doc, markdown })
  check('a failed overview is reported as failed', third.failed === true, String(third.failed))
  check('a failed overview keeps its error text', String(third.note).includes('Insufficient Balance'), third.note)

  // ---- a dead route must not be retried once per chapter ----
  // A summarizer on an expired key fails every call. Without a stop, a 40-chapter
  // manual spends 40 requests (plus retries and bisections) to learn one fact.
  // Start from a clean slate: with every card already on disk the run would
  // legitimately skip to the overview and never exercise the stop path.
  await rm(join(store.paths.wiki(kb), docId), { recursive: true, force: true })
  const deadCalls = { count: 0 }
  const dead = {
    resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 8192 }),
    stream() {
      deadCalls.count += 1
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'Insufficient Balance', code: 'BALANCE' } } }
      })()
    },
  }
  const deadWiki = createWiki({
    ctx: ctxFor(dead),
    config: { summaryProvider: 'test', summaryModel: 'fake', summarySectionChars: 3000, summaryConcurrency: 3 },
    store,
    logger: { info() {}, warn() {} },
  })
  const deadResult = await deadWiki.summarize({ kbId: kb, doc, markdown })
  // Three workers each have one call in flight when the third failure lands, so
  // a couple of extra requests cannot be recalled. What matters is that a
  // 40-chapter manual costs a handful of calls, not forty.
  check('a dead route stops early instead of trying every chapter', deadCalls.count <= 6, `${deadCalls.count} calls for 12 chapters`)
  check('the stop names the model', String(deadResult.note).includes('test/fake'), deadResult.note)
  check('the stop explains why', String(deadResult.note).includes('Insufficient Balance'), deadResult.note)

  await store.deleteKb(kb)
} catch (error) {
  failures += 1
  console.error('UNCAUGHT', error)
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {})
}

console.log(failures === 0 ? '\nall wiki checks passed' : `\n${failures} wiki check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1

