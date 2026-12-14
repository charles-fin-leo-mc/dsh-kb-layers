/**
 * Prompt wiring, split deliberately in two.
 *
 * `section()` is static: the usage rules never change per conversation, so they
 * stay inside the cached prefix. `context()` is the per-turn fact — which
 * libraries this conversation mounted and what is in them — and it is read
 * fresh on every assembly, which is exactly what a changing fact needs.
 */

const RULES = [
  '<knowledge_base_usage>',
  '当前会话可能挂载了本地知识库。挂载时你会看到 kb_overview / kb_search / kb_read_source / kb_inspect_raw 四个工具；没挂载时它们不可见。',
  '',
  '用法（先查再答）：',
  '1. 问题涉及库内主题时，先 kb_overview 定位到库和文档，再用 kb_search 检索具体片段。不要凭空回答库内内容。',
  '2. 命中片段被截断，或出现「如前所述 / 见下表 / 见第 X 条」这类指代，或用户追问具体参数、公式、代码细节、完整流程、边界条件、条款原文时，必须 kb_read_source 扩窗读原文，禁止用摘要或碎片推测。',
  '3. kb_search 召回不理想但 kb_overview 显示某篇文档大概率包含答案时，直接对该文档用 kb_read_source 的 keyword 参数做全文定位，再读章节。',
  '4. 抽取文本里图表、公式缺失或乱码（扫描件），用 kb_inspect_raw 把对应页渲染成 PNG，再用 read_image 看原图核实。PPT 同理：传 page 得到整页图。',
  '5. kb_search 命中 kind=vision 的条目是模型对图面的文字描述，不是原文：可据此定位到页，但引用刻度、编号、小字、数值前必须 kb_inspect_raw 看原页核对，不得直接引用视觉笔记里的数字。',
  '6. 回答里标注出处，例如 [《架构手册》§3.2 · P14]；页码和行号取自工具返回的锚点，不要自己编。',
  '7. 知识库里确实没有的内容，明确说「库里没有」，再考虑用其它工具或直接说明；不要把库外推测混进带引用的回答。',
  '</knowledge_base_usage>',
].join('\n')

function describeKb(kb) {
  const docs = kb.docs ?? []
  // `searchable` and `enriching` are usable states: extraction and the index are
  // done and only the knowledge layer is still catching up. Counting them as
  // "not ready" told the model a document it could already query was unavailable.
  const usable = docs.filter((doc) => ['ready', 'searchable', 'enriching'].includes(doc.status)).length
  const enriching = docs.filter((doc) => doc.status === 'enriching' || doc.status === 'summarizing').length
  const building = docs.filter((doc) => ['queued', 'parsing', 'indexing'].includes(doc.status)).length
  const failed = docs.filter((doc) => doc.status === 'failed').length
  const deferred = docs.filter((doc) => doc.summaryPending === true).length
  const visionDeferred = docs.filter((doc) => doc.visionPending === true).length
  const visionPages = docs.reduce((total, doc) => total + (Number(doc.visionPages) || 0), 0)
  const names = docs
    .slice(0, 18)
    .map((doc) => `${doc.name}${doc.ext ? `(${doc.ext}${doc.pages ? `,${doc.pages}页` : ''})` : ''}`)
    .join('、')
  const more = docs.length > 18 ? ` 等 ${docs.length} 篇` : ''
  const counts = [`${docs.length} 篇文档`]
  if (usable > 0) counts.push(`可用 ${usable}${enriching > 0 ? `（其中 ${enriching} 篇知识层生成中）` : ''}`)
  if (building > 0) counts.push(`构建中 ${building}`)
  if (deferred > 0) counts.push(`摘要延后 ${deferred}`)
  if (visionDeferred > 0) counts.push(`识图延后 ${visionDeferred}`)
  if (visionPages > 0) counts.push(`已知图 ${visionPages} 页`)
  if (failed > 0) counts.push(`失败 ${failed}`)
  return `- ${kb.name}（kb_id=${kb.id}）：${counts.join('，')}${docs.length > 0 ? `\n  文档：${names}${more}` : ''}`
}

export function registerPrompt({ ctx, store, config }) {
  const disposers = []

  // The rules paragraph is opt-out: a composition that already carries its own
  // retrieval policy can drop it without losing the tools or the mount map.
  if (config?.guidance !== false) {
    disposers.push(
      ctx.systemPrompt.section({
        name: 'kb-usage',
        order: 1.6,
        text: RULES,
      }),
    )
  }

  disposers.push(
    ctx.systemPrompt.context({
      name: 'kb-mounted',
      order: 60,
      text: (assembly) => {
        const sessionId = assembly?.agent?.id
        if (typeof sessionId !== 'string' || sessionId === '') return ''
        const ids = store.mountsOfSync(sessionId)
        if (ids.length === 0) return ''
        const lines = ['<knowledge_bases>', '本次会话已挂载以下知识库，kb_* 工具只能查询这些库：']
        for (const id of ids) {
          // The registry snapshot is synchronous by design; a library that has
          // not been loaded yet is skipped rather than awaited here.
          const kb = store.peekKb?.(id)
          if (kb === undefined || kb === null) {
            lines.push(`- ${id}（元数据尚未加载）`)
            continue
          }
          lines.push(describeKb(kb))
        }
        lines.push('检索顺序：kb_overview 定位 → kb_search 取片段 → kb_read_source 翻原文 → kb_inspect_raw 看原件。')
        lines.push('</knowledge_bases>')
        return lines.join('\n')
      },
    }),
  )

  return {
    dispose() {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* already disposed */
        }
      }
    },
  }
}
