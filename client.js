/**
 * Knowledge base — the Web half.
 *
 * Three registrations, all on `replaceRisk: 'none'` slots:
 *
 *   - `sidebar.panellist` supplies the rail icon; the shell owns the button.
 *   - `main` supplies the management page under the same id.
 *   - `conversation.input.left` supplies the per-conversation mount control,
 *     and `conversation.input.dock` the chip row / selector above the composer.
 *
 * The selector lives in the dock rather than a floating popover on purpose: the
 * docked composer clips `position: fixed` children, so a popover would need a
 * portal into `document.body`, and the dock already allocates the space.
 */

window.__ModuleLoader__.load({
  id: 'dsh-kb-layers',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const API = '/kb'
    const PANEL_ID = 'kb'
    const PLUGIN_ID = 'dsh-kb-layers'

    // ------------------------------------------------------------- locale ----

    const TEXT = {
      zh: {
        title: '知识库',
        subtitle: '本地四层知识库：原文 · 锚点文本 · 检索索引 · 章节知识树',
        newKb: '新建知识库',
        namePlaceholder: '库名，例如「产品文档」',
        create: '创建',
        cancel: '取消',
        rename: '重命名',
        remove: '删除',
        confirmRemove: (name) => `删除知识库「${name}」？raw / extracted / 索引会一起删除，不可恢复。`,
        confirmDeleteDoc: (name) => `删除文档「${name}」？抽取文本、章节卡和索引会一起删除，不可恢复。`,
        empty: '还没有知识库。先新建一个，再把文件拖进来。',
        docs: '文档',
        map: '知识地图',
        preview: '原文预览',
        chapters: '章节树',
        chaptersCount: (n) => `${n} 章`,
        noChapters: '在左侧某篇文档上点「章节」，看它被拆成了哪些章，以及每章存下来的要点。',
        chapterEmpty: '这一章还没有要点（可能仍在生成，或上次调用失败——可用「重建摘要」只补失败章）。',
        chapterFailed: '这一章生成失败',
        chapterOverview: '导读卡',
        chapterSource: '看这一章原文',
        back: '返回章节列表',
        chars: (n) => `${n} 字`,
        drop: '把文件拖到这里，或点击选择',
        dropHint: '支持 PDF / Word（含旧版 .doc）/ PowerPoint / Excel / Markdown / 纯文本 / 代码',
        uploading: (done, total) => `正在上传 ${done}/${total}…`,
        uploadFailed: (name, error) => `${name} 上传失败：${error}`,
        docCount: (n) => `${n} 篇`,
        chunks: (n) => `${n} 片`,
        segments: (n) => `全文 ${n} 段`,
        summaryModel: '摘要模型',
        summaryModelNone: '（无可用模型）',
        summaryModelPinned: '已固定，不跟随聊天模型切换',
        summaryModelSaved: (name) => `摘要模型已固定为 ${name}`,
        summaryModelStale: (provider) => `配置里的 ${provider} 已不存在，暂用默认模型`,
        summaryPending: '摘要已延后',
        makeSummary: '生成摘要',
        finishMissing: '补全摘要',
        finishQueued: (n) => `已排队 ${n} 篇`,
        finishNone: '没有需要补的文档',
        confirmSwitchModelBusy: (n) => `还有 ${n} 个解析/摘要任务在跑。切换摘要模型会让插件重载并中断它们，继续？`,
        uploadFolder: '上传文件夹',
        filterDocs: '筛选文档…',
        noMatchDocs: '没有符合筛选条件的文档。',
        allStatuses: '全部状态',
        searchTab: '检索测试',
        searchHint: '输入一个你真会问的问题，看看实际召回什么。结果与 Agent 的 kb_search 同源。',
        searchPlaceholder: '例如：接口超时重试怎么配置',
        searchRun: '检索',
        searching: '检索中…',
        searchEmpty: '没有命中。换用原文里更可能出现的词（型号、条款号、参数名）试试。',
        searchDegraded: '严格匹配未命中，下面是 OR/LIKE 降级结果，可能含弱相关片段。',
        building: (n) => `${n} 构建中`,
        failedCount: (n) => `${n} 失败`,
        save: '保存',
        noDocs: '这个库还没有文档。',
        refresh: '刷新',
        loading: '读取中…',
        loadFailed: '读取失败',
        retry: '重试',
        rebuild: '重建',
        rebuildSummary: '重建摘要',
        open: '打开原件',
        deleteDoc: '删除',
        status: {
          queued: '排队中',
          parsing: '解析中',
          indexing: '建索引',
          searchable: '可检索',
          enriching: '生成章节',
          summarizing: '生成摘要',
          ready: '可用',
          failed: '失败',
        },
        noMap: '还没有知识地图。上传文档后会自动生成。',
        noPreview: '在左侧选一篇文档查看抽取出的原文。',
        prev: '上一段',
        next: '下一段',
        lines: (a, b, total) => `L${a}-${b} / 共 ${total} 行`,
        mount: '知识库',
        mounted: (n) => `已挂载 ${n}`,
        mountTitle: '选择本会话挂载的知识库',
        mountEmpty: '还没有知识库，去管理页建一个。',
        manage: '管理知识库',
        clear: '全部卸载',
        searchKb: '搜索库名…',
        hint: '勾选后，本会话的下一轮对话即可使用 kb_overview / kb_search / kb_read_source / kb_inspect_raw。',
        settings: '设置',
        settingsTitle: '插件设置',
        settingsIntro: '改动会写回 profile 的 cordis.patch.yml；保存后插件重载一次。',
        settingsRestart: '重载会中断正在跑的解析与摘要任务',
        settingsRoot: '知识库根目录',
        settingsSave: '保存',
        settingsSaving: '保存中…',
        settingsBack: '返回',
        settingsExit: '返回上一级',
        settingsReload: '重新读取',
        settingsSaved: '已保存，插件正在重载；刷新页面后可看到新值',
        settingsNoChange: '没有改动',
        settingsUnavailable: '当前 profile 不允许写配置（没有 configEditor），请直接编辑 cordis.patch.yml',
        settingsAuto: '自动',
        settingsGroups: { summary: '摘要与知识层', vision: '视觉识图', build: '构建与切片', upload: '上传与解析', prompt: '提示词' },
        settingsFields: {
          summaryEnabled: { label: '用模型生成摘要', hint: '关掉后只保留原文层与检索层，四个工具照常可用' },
          summarySectionChars: { label: '单张章节卡目标长度', hint: '字符；0 = 跟随输入上限。调小细节更全，调用更多' },
          summaryInputChars: { label: '单节输入上限', hint: '字符；0 = 按模型上下文自动（约 1/10，上限 20 万）' },
          summaryMaxTokens: { label: '单卡输出上限', hint: 'token；0 = 按模型声明自动，被截断会翻倍重试' },
          summaryMaxSegments: { label: '章节卡数量上限', hint: '只为控制调用次数，超了会合并相邻小章' },
          summaryConcurrency: { label: '摘要并发', hint: '被服务商限流就降到 1-2' },
          summaryLazyThreshold: { label: '批量延后阈值', hint: '一次导入超过 N 篇时先只建索引；0 = 从不延后' },
          summaryReasoningEffort: { label: '思考强度', hint: '留空 = 自动取该模型最低档；整理要点不需要深度推理' },
          visionMode: { label: '识图模式', hint: 'sparse 只处理含图且正文很少的页；all 处理所有含图页；off 关闭' },
          visionProvider: { label: '视觉模型 provider', hint: '留空跟随摘要模型的 provider；识图调用单独计费' },
          visionModel: { label: '视觉模型 id', hint: '留空跟随摘要模型；必须支持图片输入，否则每页识图都会失败' },
          visionSparseThreshold: {
            label: '少字页阈值',
            hint: '字符；sparse 下正文少于这个字数的含图页才渲染。调大覆盖更多页，也更贵',
          },
          visionMaxPages: { label: '单篇识图页数上限', hint: '每篇最多渲染多少页；超出的页只留标记，不调模型' },
          visionMaxTokens: { label: '识图输出上限', hint: 'token；0 = 自动按模型声明（4096 起），被截断会翻倍重试到模型上限' },
          visionReasoningEffort: { label: '识图思考强度', hint: '留空 = 自动取该模型最低档；读图写笔记不需要深度推理，高档会把输出预算烧在思考上' },
          visionConcurrency: { label: '识图并发', hint: '同时请求几页；被视觉服务限流就降到 1' },
          buildConcurrency: { label: '构建并发', hint: '同时构建几篇；1-2 比较稳妥' },
          chunkSize: { label: '切片长度', hint: '字符；检索片段的目标大小' },
          chunkOverlap: { label: '切片重叠', hint: '字符；相邻片段的重叠，避免切断句子' },
          maxUploadMb: { label: '单文件上限', hint: 'MB' },
          extractTimeoutSec: { label: '解析超时', hint: '秒；单个文件解析的最长等待' },
          pythonPath: { label: 'Python 解释器', hint: '留空自动探测 python / python3 / py' },
          guidance: { label: '注入使用规则', hint: '往系统提示词里加「先查再答、查不到翻原文」那一段' },
        },
        health: {
          sqlite: 'FTS5 索引',
          python: '文档解析',
          model: '摘要模型',
          on: '可用',
          off: '不可用',
          none: '未配置',
        },
      },
      en: {
        title: 'Knowledge base',
        subtitle: 'Local four-layer bases: raw files, anchored text, search index, chapter tree',
        newKb: 'New knowledge base',
        namePlaceholder: 'Name, e.g. "Product docs"',
        create: 'Create',
        cancel: 'Cancel',
        rename: 'Rename',
        remove: 'Delete',
        confirmRemove: (name) => `Delete "${name}"? Raw files, extracted text and the index all go with it.`,
        confirmDeleteDoc: (name) => `Delete "${name}"? Its extracted text, chapter cards and index entries all go with it.`,
        empty: 'No knowledge base yet. Create one, then drop files in.',
        docs: 'Documents',
        map: 'Knowledge map',
        preview: 'Source text',
        chapters: 'Chapters',
        chaptersCount: (n) => `${n} chapter${n === 1 ? '' : 's'}`,
        noChapters: 'Pick a document and choose "Chapters" to see how it was split and what each chapter kept.',
        chapterEmpty: 'This chapter has no notes yet — still building, or its call failed. "Rebuild summary" fills only the failed chapters.',
        chapterFailed: 'chapter failed',
        chapterOverview: 'Overview card',
        chapterSource: 'Read this chapter',
        back: 'Back to chapters',
        chars: (n) => `${n} chars`,
        drop: 'Drop files here, or click to choose',
        dropHint: 'PDF / Word (incl. legacy .doc) / PowerPoint / Excel / Markdown / plain text / code',
        uploading: (done, total) => `Uploading ${done}/${total}…`,
        uploadFailed: (name, error) => `${name} failed: ${error}`,
        docCount: (n) => `${n} doc${n === 1 ? '' : 's'}`,
        chunks: (n) => `${n} chunk${n === 1 ? '' : 's'}`,
        segments: (n) => `${n} passes`,
        summaryModel: 'Summary model',
        summaryModelNone: '(no model available)',
        summaryModelPinned: 'Pinned — it does not follow the chat model',
        summaryModelSaved: (name) => `Summary model pinned to ${name}`,
        summaryModelStale: (provider) => `Configured ${provider} no longer exists; using the default model`,
        summaryPending: 'Summary deferred',
        makeSummary: 'Generate summary',
        finishMissing: 'Finish summaries',
        finishQueued: (n) => `${n} queued`,
        finishNone: 'Nothing to finish',
        confirmSwitchModelBusy: (n) => `${n} parse/summary job(s) are still running. Switching the summary model reloads the plugin and interrupts them. Continue?`,
        uploadFolder: 'Upload folder',
        filterDocs: 'Filter documents…',
        noMatchDocs: 'No document matches the filter.',
        allStatuses: 'All statuses',
        searchTab: 'Search test',
        searchHint: 'Type a question you would actually ask, and see what is recalled. Same merge as the agent\'s kb_search.',
        searchPlaceholder: 'e.g. how should request timeouts be configured',
        searchRun: 'Search',
        searching: 'Searching…',
        searchEmpty: 'No hits. Try wording the source is more likely to use (model number, clause number, parameter).',
        searchDegraded: 'No strict match; these are OR/LIKE fallback hits and may be loosely related.',
        building: (n) => `${n} building`,
        failedCount: (n) => `${n} failed`,
        save: 'Save',
        noDocs: 'No documents yet.',
        refresh: 'Refresh',
        loading: 'Loading…',
        loadFailed: 'Could not load',
        retry: 'Retry',
        rebuild: 'Rebuild',
        rebuildSummary: 'Rebuild summary',
        open: 'Open original',
        deleteDoc: 'Delete',
        status: {
          queued: 'queued',
          parsing: 'parsing',
          indexing: 'indexing',
          searchable: 'searchable',
          enriching: 'digesting',
          summarizing: 'summarizing',
          ready: 'ready',
          failed: 'failed',
        },
        noMap: 'No knowledge map yet. It appears once a document finishes building.',
        noPreview: 'Pick a document on the left to read its extracted text.',
        prev: 'Previous',
        next: 'Next',
        lines: (a, b, total) => `L${a}-${b} of ${total}`,
        mount: 'Knowledge base',
        mounted: (n) => `${n} mounted`,
        mountTitle: 'Mount knowledge bases to this conversation',
        mountEmpty: 'No knowledge base yet — create one in the management page.',
        manage: 'Manage',
        clear: 'Unmount all',
        searchKb: 'Search bases…',
        hint: 'Mounted bases become available to the agent on the next turn.',
        settings: 'Settings',
        settingsTitle: 'Plugin settings',
        settingsIntro: 'Changes are written to the profile\'s cordis.patch.yml; saving reloads the plugin once.',
        settingsRestart: 'The reload interrupts parse and summary jobs that are still running',
        settingsRoot: 'Knowledge base root',
        settingsSave: 'Save',
        settingsSaving: 'Saving…',
        settingsBack: 'Back',
        settingsExit: 'Back to the panel',
        settingsReload: 'Reload',
        settingsSaved: 'Saved. The plugin is reloading; refresh the page to see the new values',
        settingsNoChange: 'Nothing changed',
        settingsUnavailable: 'This profile does not allow config writes (no configEditor); edit cordis.patch.yml instead',
        settingsAuto: 'auto',
        settingsGroups: { summary: 'Summaries and cards', vision: 'Vision indexing', build: 'Build and chunks', upload: 'Upload and parsing', prompt: 'Prompt' },
        settingsFields: {
          summaryEnabled: { label: 'Model-generated summaries', hint: 'Off keeps the source text and the index; all four tools still work' },
          summarySectionChars: { label: 'Target size of one chapter card', hint: 'characters; 0 follows the input budget. Smaller keeps more detail and costs more calls' },
          summaryInputChars: { label: 'Input budget per section', hint: 'characters; 0 = derived from the context window (about 1/10, capped at 200k)' },
          summaryMaxTokens: { label: 'Output budget per card', hint: 'tokens; 0 = from the model declaration, retried with a doubled budget when truncated' },
          summaryMaxSegments: { label: 'Maximum chapter cards', hint: 'Only limits the number of calls; extra small chapters get merged' },
          summaryConcurrency: { label: 'Summary concurrency', hint: 'Drop to 1-2 when the provider rate-limits you' },
          summaryLazyThreshold: { label: 'Defer above N documents', hint: 'A batch larger than N indexes first and summarizes later; 0 = never defer' },
          summaryReasoningEffort: { label: 'Reasoning effort', hint: 'Empty = the lowest level the model declares; extracting points needs no deep reasoning' },
          visionMode: { label: 'Vision mode', hint: 'sparse renders only image pages with little text; all renders every page with images; off disables' },
          visionProvider: { label: 'Vision model provider', hint: 'Empty follows the summary model provider; vision calls are billed separately' },
          visionModel: { label: 'Vision model id', hint: 'Empty follows the summary model; it must accept images or every page fails' },
          visionSparseThreshold: {
            label: 'Sparse-page threshold',
            hint: 'characters; under sparse only image pages with less text than this are rendered. Higher covers more pages and costs more',
          },
          visionMaxPages: { label: 'Pages per document', hint: 'How many pages of one document get rendered; the rest keep only a marker and make no model call' },
          visionMaxTokens: { label: 'Vision output budget', hint: 'tokens; 0 = from the model declaration (starting at 4096), retried with a doubled budget when truncated' },
          visionReasoningEffort: { label: 'Vision reasoning effort', hint: 'Empty = the lowest level the model declares; reading a picture needs no deep reasoning, and a high level burns the output budget' },
          visionConcurrency: { label: 'Vision concurrency', hint: 'How many pages are requested at once; drop to 1 when the vision provider rate-limits you' },
          buildConcurrency: { label: 'Build concurrency', hint: 'How many documents build at once; 1-2 is comfortable' },
          chunkSize: { label: 'Chunk size', hint: 'characters; the target size of a snippet' },
          chunkOverlap: { label: 'Chunk overlap', hint: 'characters shared with the next chunk, so sentences are not cut' },
          maxUploadMb: { label: 'Upload limit', hint: 'MB per file' },
          extractTimeoutSec: { label: 'Parse timeout', hint: 'seconds to wait for one document' },
          pythonPath: { label: 'Python interpreter', hint: 'Empty auto-detects python / python3 / py' },
          guidance: { label: 'Inject usage rules', hint: 'Adds the "look it up before answering, read the source when unsure" section to the system prompt' },
        },
        health: {
          sqlite: 'FTS5 index',
          python: 'Document parsing',
          model: 'Summary model',
          on: 'ready',
          off: 'unavailable',
          none: 'not configured',
        },
      },
    }

    let preferChinese = null

    /**
     * Read a Client service without letting the context proxy throw.
     *
     * `ctx.<service>` raises `cannot get property "<service>" without inject`
     * unless the plugin declared that service, and a throw raised while a
     * component renders blanks the panel. `ctx.get(name, false)` resolves the
     * same implementation through the context registry instead of the property
     * trap, so it works without an inject declaration and yields `undefined`
     * when the service is absent. The property read stays as a fallback for
     * contexts that expose services but no `get`.
     */
    function service(name) {
      try {
        if (typeof clientContext.get === 'function') {
          const value = clientContext.get(name, false)
          if (value !== undefined && value !== null) return value
        }
      } catch {
        /* fall through to the property read */
      }
      try {
        return clientContext[name]
      } catch {
        return undefined
      }
    }

    function isChinese() {
      if (preferChinese !== null) return preferChinese
      let value = ''
      try {
        const snapshot = service('locale')?.getLocale?.()
        value = String(snapshot?.id ?? snapshot?.locale ?? snapshot?.lang ?? snapshot?.language ?? '')
      } catch {
        value = ''
      }
      if (value === '' && typeof navigator !== 'undefined') value = String(navigator.language ?? '')
      preferChinese = /^zh/i.test(value) || value === ''
      return preferChinese
    }

    function text() {
      return isChinese() ? TEXT.zh : TEXT.en
    }

    /**
     * Re-render when the shell locale changes. The label thunk handles the
     * sidebar; every rendered string needs this, or the panel keeps the
     * language it was first painted in.
     */
    function useLocaleTick() {
      const [, force] = useState(0)
      useEffect(() => {
        const locale = service('locale')
        if (locale === undefined || typeof locale.subscribe !== 'function') return undefined
        try {
          return locale.subscribe(() => {
            preferChinese = null
            force((n) => n + 1)
          })
        } catch {
          return undefined
        }
      }, [])
    }

    // --------------------------------------------------------------- data ----

    async function api(path, options = {}) {
      const response = await fetch(API + path, { cache: 'no-store', ...options })
      const body = await response.json().catch(() => null)
      if (!response.ok || body === null || body.ok === false) {
        throw new Error(body?.error ?? `HTTP ${response.status}`)
      }
      return body
    }

    function postJson(path, payload) {
      return api(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    }

    /**
     * Files from a drop, expanding a dropped folder.
     *
     * `dataTransfer.files` contains the folder itself on Chromium, which cannot
     * be uploaded; the entry API is the only way to walk it. When the browser
     * does not expose entries, the flat file list is all there is.
     */
    async function filesFromDrop(dataTransfer) {
      const items = [...(dataTransfer?.items ?? [])]
      const entries = []
      for (const item of items) {
        try {
          if (typeof item.webkitGetAsEntry === 'function') {
            const entry = item.webkitGetAsEntry()
            if (entry !== null) entries.push(entry)
          }
        } catch {
          /* fall back to the flat list */
        }
      }
      if (entries.length === 0) return [...(dataTransfer?.files ?? [])]
      const out = []
      const walk = async (entry) => {
        if (entry === null || entry === undefined) return
        if (entry.isFile) {
          try {
            out.push(await new Promise((resolve, reject) => entry.file(resolve, reject)))
          } catch {
            /* one unreadable file must not abort the folder */
          }
          return
        }
        if (!entry.isDirectory) return
        const reader = entry.createReader()
        for (;;) {
          const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])))
          if (!Array.isArray(batch) || batch.length === 0) break
          for (const child of batch) await walk(child)
        }
      }
      for (const entry of entries) await walk(entry)
      return out.length > 0 ? out : [...(dataTransfer?.files ?? [])]
    }

    /**
     * Send a caught failure to the Host.
     *
     * The Web half runs in a browser the Host cannot read, so a thrown render or
     * a rejected promise otherwise leaves no trace — the panel just goes blank.
     * Reporting must never throw or await, or it becomes the new failure.
     */
    function report(kind, error, extra = '') {
      try {
        const payload = {
          kind,
          message: String(error?.message ?? error ?? ''),
          stack: String(error?.stack ?? '').slice(0, 6000),
          url: `${extra} ${typeof location !== 'undefined' ? location.pathname : ''}`.trim(),
        }
        void fetch(`${API}/client-report`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => {})
      } catch {
        /* reporting must never throw */
      }
    }

    // One EventSource per window, opened on first subscriber.
    const subscribers = new Set()
    let source = null

    function ensureSource() {
      if (source !== null || typeof EventSource === 'undefined') return
      source = new EventSource(`${API}/events`)
      source.onmessage = (event) => {
        let payload
        try {
          payload = JSON.parse(event.data)
        } catch {
          return
        }
        for (const listener of [...subscribers]) {
          try {
            listener(payload)
          } catch {
            /* a broken listener must not stop the rest */
          }
        }
      }
      source.onerror = () => {
        // The browser reconnects on its own; nothing to do here.
      }
    }

    function subscribe(listener) {
      subscribers.add(listener)
      ensureSource()
      return () => {
        subscribers.delete(listener)
        if (subscribers.size === 0 && source !== null) {
          try {
            source.close()
          } catch {
            /* already closed */
          }
          source = null
        }
      }
    }

    // Shared open/closed state for the composer selector: the button lives in
    // `conversation.input.left`, the panel in `conversation.input.dock`, and
    // they are separate React trees.
    const mountUi = { open: false, listeners: new Set() }

    function setMountUi(next) {
      mountUi.open = next
      for (const listener of [...mountUi.listeners]) listener(next)
    }

    function useMountUi() {
      const [open, setOpen] = useState(mountUi.open)
      useEffect(() => {
        mountUi.listeners.add(setOpen)
        return () => mountUi.listeners.delete(setOpen)
      }, [])
      return [open, setMountUi]
    }

    // -------------------------------------------------------------- styles ----

    const CSS = `
.kb-root { display:flex; flex-direction:column; height:100%; min-height:0;
  background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font:inherit; }
.kb-head { display:flex; align-items:flex-start; gap:12px; padding:22px 24px 12px; }
.kb-head-main { flex:1; min-width:0; }
.kb-title { margin:0; font-size:16px; font-weight:600; line-height:24px; }
.kb-sub { margin:2px 0 0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.kb-btn { appearance:none; border:1px solid var(--dsw-alias-border-l1); background:transparent;
  color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; line-height:20px;
  padding:3px 10px; border-radius:6px; cursor:pointer; white-space:nowrap; }
.kb-btn:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-1);
  border-color:var(--dsw-alias-border-l2); }
.kb-btn:disabled { cursor:default; opacity:.55; }
.kb-btn-primary { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); }
.kb-btn-danger:hover { color:var(--dsw-alias-state-error-primary); border-color:var(--dsw-alias-state-error-primary); }
.kb-body { flex:1; min-height:0; display:flex; gap:0; padding:0 16px 20px; }
.kb-side { width:230px; flex:none; display:flex; flex-direction:column; gap:8px; min-height:0; }
.kb-new { display:flex; gap:6px; }
.kb-input { appearance:none; font:inherit; font-size:13px; line-height:20px; padding:6px 10px;
  color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-1);
  border:1px solid var(--dsw-alias-border-l1); border-radius:8px; outline:none; min-width:0; }
.kb-input::placeholder { color:var(--dsw-alias-label-secondary); }
.kb-input:focus { border-color:var(--dsw-alias-brand-primary); }
.kb-kblist { flex:1; min-height:0; overflow-y:auto; display:flex; flex-direction:column; gap:2px; }
.kb-kbrow { appearance:none; text-align:left; font:inherit; color:inherit; background:transparent;
  border:1px solid transparent; border-radius:8px; padding:8px 10px; cursor:pointer; width:100%; }
.kb-kbrow:hover { background:var(--dsw-alias-bg-layer-1); }
.kb-kbrow[data-active='true'] { background:var(--dsw-alias-bg-layer-1); border-color:var(--dsw-alias-border-l1); }
.kb-kbname { font-size:13px; font-weight:600; line-height:20px; white-space:nowrap; overflow:hidden;
  text-overflow:ellipsis; }
.kb-kbmeta { font-size:11.5px; line-height:16px; color:var(--dsw-alias-label-secondary); }
.kb-main { flex:1; min-width:0; display:flex; flex-direction:column; gap:10px; padding-left:16px; min-height:0; }
.kb-kbhead { display:flex; align-items:flex-start; gap:10px; }
.kb-kbhead-main { flex:1; min-width:0; }
.kb-kbhead-name { font-size:15px; font-weight:600; line-height:22px; }
.kb-kbhead-desc { font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.kb-tabs { display:flex; gap:4px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.kb-tab { appearance:none; background:transparent; border:none; border-bottom:2px solid transparent;
  color:var(--dsw-alias-label-secondary); font:inherit; font-size:12.5px; padding:6px 10px; cursor:pointer; }
.kb-tab[data-active='true'] { color:var(--dsw-alias-label-primary); border-bottom-color:var(--dsw-alias-brand-primary); }
.kb-content { flex:1; min-height:0; overflow-y:auto; display:flex; flex-direction:column; gap:10px; }
.kb-drop { border:1px dashed var(--dsw-alias-border-l2); border-radius:10px; padding:16px;
  text-align:center; font-size:12.5px; line-height:1.7; color:var(--dsw-alias-label-secondary); cursor:pointer; }
.kb-drop[data-over='true'] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-label-primary); }
.kb-drop b { color:var(--dsw-alias-label-primary); font-weight:600; }
.kb-doc { display:flex; align-items:center; gap:10px; padding:8px 10px; border:1px solid var(--dsw-alias-border-l1);
  border-radius:8px; }
.kb-doc-main { flex:1; min-width:0; }
.kb-doc-name { font-size:13px; line-height:20px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.kb-doc-meta { font-size:11.5px; line-height:16px; color:var(--dsw-alias-label-secondary); }
.kb-warn { color:#b7791f; }
.kb-badge { flex:none; font-size:11px; line-height:16px; padding:0 7px; border-radius:999px;
  border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.kb-badge[data-state='ready'] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); }
.kb-badge[data-state='searchable'] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); }
.kb-badge[data-state='enriching'] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); opacity:.75; }
.kb-badge[data-state='failed'] { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); }
.kb-treelist { display:flex; flex-direction:column; gap:2px; }
.kb-treerow { appearance:none; display:flex; align-items:baseline; gap:8px; width:100%; text-align:left;
  background:transparent; border:none; border-radius:6px; padding:5px 8px; cursor:pointer;
  color:var(--dsw-alias-label-primary); font:inherit; font-size:12.5px; line-height:1.5; }
.kb-treerow:hover { background:var(--dsw-alias-bg-layer-1); }
.kb-treerow[data-state='failed'] .kb-treetitle { color:var(--dsw-alias-state-error-primary); }
.kb-treeid { flex:none; font-size:11px; color:var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; }
.kb-treetitle { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.kb-treemeta { flex:none; font-size:11px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.kb-ov { padding-top:10px; border-top:1px solid var(--dsw-alias-border-l1); }
.kb-ovtitle { font-size:11.5px; line-height:16px; color:var(--dsw-alias-label-secondary); margin-bottom:4px; }
.kb-actions { display:flex; gap:6px; flex:none; }
.kb-model { display:flex; align-items:center; gap:6px; min-width:0; }
.kb-model-label { font-size:11.5px; line-height:16px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.kb-select { appearance:none; font:inherit; font-size:11.5px; line-height:18px; height:26px;
  max-width:210px; padding:0 24px 0 8px; border-radius:6px; cursor:pointer; outline:none;
  border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-primary);
  background-color:var(--dsw-alias-bg-layer-1);
  background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%);
  background-position:calc(100% - 13px) 11px,calc(100% - 9px) 11px;
  background-size:4px 4px,4px 4px; background-repeat:no-repeat; }
.kb-select:hover { border-color:var(--dsw-alias-border-l2); }
.kb-select:focus { border-color:var(--dsw-alias-brand-primary); }
.kb-select:disabled { cursor:default; opacity:.55; }
.kb-select option, .kb-select optgroup { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); }
.kb-warnline { display:block; margin-top:2px; font-size:11.5px; line-height:16px; color:#b7791f; }
.kb-toolbar { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.kb-toolbar .kb-input { flex:1; min-width:140px; }
.kb-toolbar .kb-select { max-width:none; font-size:12px; height:28px; }
.kb-hit { display:flex; flex-direction:column; gap:2px; padding:8px 10px; border:1px solid var(--dsw-alias-border-l1);
  border-radius:8px; }
.kb-hit-head { display:flex; align-items:baseline; gap:8px; font-size:12px; }
.kb-hit-doc { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.kb-hit-anchor { flex:none; font-size:11px; color:var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; }
.kb-hit-text { font-size:12px; line-height:1.6; color:var(--dsw-alias-label-secondary); white-space:pre-wrap; word-break:break-word; }
.kb-note { padding:20px 8px; text-align:center; font-size:12.5px; line-height:1.6; color:var(--dsw-alias-label-secondary); }
.kb-error { color:var(--dsw-alias-state-error-primary); }
.kb-pre { margin:0; white-space:pre-wrap; word-break:break-word; font-size:12.5px; line-height:1.65;
  font-family:inherit; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l1);
  border-radius:8px; padding:12px; }
.kb-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.kb-health { display:flex; gap:12px; flex-wrap:wrap; font-size:11.5px; color:var(--dsw-alias-label-secondary); }
.kb-health i { font-style:normal; color:var(--dsw-alias-label-primary); }
.kb-dock { display:flex; flex-direction:column; gap:6px; padding:0 2px 6px; font:inherit; }
.kb-chips { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.kb-chip { display:inline-flex; align-items:center; gap:4px; font-size:11.5px; line-height:18px;
  padding:1px 4px 1px 8px; border-radius:999px; border:1px solid var(--dsw-alias-border-l1);
  color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-1); }
.kb-chip-x { appearance:none; border:none; background:transparent; color:inherit; cursor:pointer;
  font:inherit; font-size:13px; line-height:16px; padding:0 2px; border-radius:999px; }
.kb-chip-x:hover { color:var(--dsw-alias-state-error-primary); }
.kb-selector { border:1px solid var(--dsw-alias-border-l1); border-radius:10px;
  background:var(--dsw-alias-bg-base); padding:10px; display:flex; flex-direction:column; gap:8px;
  max-height:320px; overflow-y:auto; box-shadow:0 8px 24px rgba(0,0,0,.10); }
.kb-selector-head { display:flex; align-items:center; gap:8px; }
.kb-selector-title { flex:1; font-size:12px; font-weight:600; }
.kb-option { display:flex; align-items:flex-start; gap:8px; padding:6px 8px; border-radius:8px; cursor:pointer; }
.kb-option:hover { background:var(--dsw-alias-bg-layer-1); }
.kb-option input { margin:3px 0 0; accent-color:var(--dsw-alias-brand-primary); }
.kb-option-main { flex:1; min-width:0; }
.kb-option-name { font-size:12.5px; line-height:18px; }
.kb-option-meta { font-size:11px; line-height:16px; color:var(--dsw-alias-label-secondary); }
.kb-composer-btn { appearance:none; border:1px solid var(--dsw-alias-border-l1); background:transparent;
  color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; line-height:20px;
  height:28px; padding:0 9px; border-radius:8px; cursor:pointer; display:inline-flex;
  align-items:center; gap:5px; white-space:nowrap; }
.kb-composer-btn:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-1); }
.kb-composer-btn[data-on='true'] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); }
.kb-form { display:flex; flex-direction:column; gap:16px; padding:4px 2px 20px; max-width:760px; }
.kb-form-head { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; }
.kb-form-head b { font-size:14px; }
.kb-form-note { font-size:11.5px; line-height:16px; color:var(--dsw-alias-label-secondary); }
.kb-group { display:flex; flex-direction:column; gap:8px; }
.kb-group-title { font-size:11.5px; font-weight:600; line-height:16px; color:var(--dsw-alias-label-secondary);
  border-bottom:1px solid var(--dsw-alias-border-l1); padding-bottom:4px; }
.kb-field { display:grid; grid-template-columns:minmax(150px,240px) 1fr; gap:10px; align-items:start; }
.kb-field-label { font-size:12.5px; line-height:18px; }
.kb-field-hint { display:block; font-size:11px; line-height:15px; color:var(--dsw-alias-label-secondary); }
.kb-field-control { display:flex; align-items:center; gap:8px; min-width:0; }
.kb-field-control .kb-input { width:150px; flex:none; }
.kb-field-control .kb-select { max-width:190px; }
.kb-field-control input[type='checkbox'] { width:16px; height:16px; margin:1px 0 0; }
.kb-field-unit { font-size:11px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.kb-form-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding-top:4px; }
`

    // ------------------------------------------------------------ rail icon ----

    function KbRailIcon(props) {
      const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 18
      const stroke = props?.active === true ? 'var(--dsw-alias-brand-primary)' : 'currentColor'
      const shared = { stroke, strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' }
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true, focusable: false, style: { display: 'block' } },
        h('path', { ...shared, d: 'M4.5 5.2c0-.8.7-1.4 1.5-1.4H11v16H6a1.5 1.5 0 0 1-1.5-1.5Z' }),
        h('path', { ...shared, d: 'M19.5 5.2c0-.8-.7-1.4-1.5-1.4H13v16h5a1.5 1.5 0 0 0 1.5-1.5Z' }),
        h('path', { ...shared, d: 'M6.6 7.6h2M6.6 10.4h2M15.4 7.6h2M15.4 10.4h2' }),
      )
    }

    // --------------------------------------------------------------- panel ----

    /**
     * Keeps a render failure inside this panel.
     *
     * Without it a throw in the panel unmounts the slot's subtree and the user
     * sees an empty column with nothing to report. The boundary shows the
     * message and sends the stack to the Host.
     */
    class KbBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
        this.reset = this.reset.bind(this)
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        report('render', error, String(info?.componentStack ?? '').slice(0, 400))
      }

      reset() {
        this.setState({ error: null })
      }

      render() {
        if (this.state.error !== null) {
          return h(
            'div',
            { className: 'kb-root' },
            h(
              'div',
              { className: 'kb-note kb-error', style: { textAlign: 'left', padding: '24px 28px' } },
              '知识库面板渲染失败：',
              h('br'),
              String(this.state.error?.message ?? this.state.error),
              h('br'),
              h('button', { className: 'kb-btn', type: 'button', style: { marginTop: 12 }, onClick: this.reset }, '重试'),
            ),
          )
        }
        return this.props?.children ?? null
      }
    }

    /**
     * The plugin settings form.
     *
     * DSH renders no form for a plugin's `Config`, so this is the only place a
     * user can change those knobs without opening YAML. The Host decides which
     * fields exist and what their bounds are (`GET /kb/config`); this component
     * only draws what it receives and posts back the changed keys.
     */
    function KbSettings({ onBack, onSaved, compact }) {
      useLocaleTick()
      const t = text()
      const [data, setData] = useState(null)
      const [draft, setDraft] = useState({})
      const [failure, setFailure] = useState('')
      const [busy, setBusy] = useState(false)
      const [savedNote, setSavedNote] = useState('')

      // Reading is deliberately explicit: both surfaces (the bundle's page and
      // this panel) hold their own draft, so "reload" has to be a user action
      // rather than something that happens behind a save.
      const load = useCallback(async () => {
        try {
          const body = await api('/config')
          setData(body)
          setDraft({ ...body.values })
          setSavedNote('')
          return body
        } catch (error) {
          setFailure(String(error?.message ?? error))
          setData({ fields: [], values: {}, writable: false, root: '' })
          return null
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      const setField = (key, value) => setDraft((current) => ({ ...current, [key]: value }))

      const save = async () => {
        if (data === null) return
        const patch = {}
        for (const field of data.fields) {
          const before = data.values[field.key]
          const after = draft[field.key]
          const changed =
            field.kind === 'number'
              ? Number(after) !== Number(before)
              : field.kind === 'boolean'
                ? after !== before
                : String(after) !== String(before)
          if (changed) patch[field.key] = after
        }
        if (Object.keys(patch).length === 0) {
          setFailure(t.settingsNoChange)
          return
        }
        const expected = {}
        for (const key of Object.keys(patch)) expected[key] = data.values[key]
        setBusy(true)
        setFailure('')
        try {
          await postJson('/config', { patch, expected })
          setData((current) => (current === null ? current : { ...current, values: { ...current.values, ...patch } }))
          setDraft((current) => ({ ...current, ...patch }))
          setSavedNote(t.settingsSaved)
          if (typeof onSaved === 'function') onSaved()
        } catch (error) {
          setFailure(String(error?.message ?? error))
          // A conflict means this draft is behind; re-read so the fields show
          // what the row actually holds instead of a stale copy.
          void load()
        } finally {
          setBusy(false)
        }
      }

      const renderField = (field) => {
        const meta = t.settingsFields[field.key] ?? { label: field.key, hint: '' }
        const value = draft[field.key]
        let control
        if (field.kind === 'boolean') {
          control = h('input', {
            type: 'checkbox',
            checked: value !== false,
            onChange: (event) => setField(field.key, event.target.checked),
          })
        } else if (field.kind === 'select') {
          control = h(
            'select',
            { className: 'kb-select', value: String(value ?? ''), onChange: (event) => setField(field.key, event.target.value) },
            field.options.map((option) =>
              h('option', { key: option === '' ? '__auto' : option, value: option }, option === '' ? t.settingsAuto : option),
            ),
          )
        } else if (field.kind === 'number') {
          control = h('input', {
            className: 'kb-input',
            type: 'number',
            min: field.min,
            max: field.max,
            step: field.step,
            value: value ?? 0,
            onChange: (event) => setField(field.key, event.target.value),
          })
        } else {
          control = h('input', {
            className: 'kb-input',
            type: 'text',
            value: value ?? '',
            placeholder: t.settingsAuto,
            onChange: (event) => setField(field.key, event.target.value),
          })
        }
        return h(
          'label',
          { key: field.key, className: 'kb-field' },
          h('span', { className: 'kb-field-label' }, meta.label, h('span', { className: 'kb-field-hint' }, meta.hint)),
          h(
            'span',
            { className: 'kb-field-control' },
            control,
            field.kind === 'number' && field.max >= 1000
              ? h('span', { className: 'kb-field-unit' }, `${field.min}–${field.max}`)
              : null,
          ),
        )
      }

      if (data === null) {
        if (failure === '') return h('div', { className: 'kb-note' }, t.loading)
        return h(
          'div',
          { className: 'kb-note kb-error' },
          `${t.loadFailed}：${failure}`,
          h('br'),
          onBack === undefined ? null : h('button', { className: 'kb-btn', type: 'button', style: { marginTop: 10 }, onClick: onBack }, t.settingsBack),
        )
      }

      const groups = ['summary', 'vision', 'build', 'upload', 'prompt']
      return h(
        'div',
        { className: 'kb-form' },
        h(
          'div',
          null,
          h('div', { className: 'kb-form-head' }, compact === true ? null : h('b', null, t.settingsTitle), h('span', { className: 'kb-form-note' }, t.settingsIntro)),
          h('div', { className: 'kb-form-note' }, `${t.settingsRoot}：${data.root}`),
          h('div', { className: 'kb-warnline' }, t.settingsRestart),
          data.writable === false ? h('div', { className: 'kb-form-note kb-error', style: { marginTop: 6 } }, t.settingsUnavailable) : null,
        ),
        ...groups.map((group) => {
          const fields = data.fields.filter((field) => field.group === group)
          if (fields.length === 0) return null
          return h(
            'div',
            { key: group, className: 'kb-group' },
            h('div', { className: 'kb-group-title' }, t.settingsGroups[group] ?? group),
            ...fields.map(renderField),
          )
        }),
        h(
          'div',
          { className: 'kb-form-actions' },
          h(
            'button',
            {
              className: 'kb-btn kb-btn-primary',
              type: 'button',
              disabled: busy || data.writable === false,
              onClick: () => void save(),
            },
            busy ? t.settingsSaving : t.settingsSave,
          ),
          h('button', { className: 'kb-btn', type: 'button', disabled: busy, onClick: () => void load() }, t.settingsReload),
          onBack === undefined ? null : h('button', { className: 'kb-btn', type: 'button', onClick: onBack }, t.settingsBack),
          savedNote !== '' ? h('span', { className: 'kb-form-note' }, savedNote) : null,
          failure !== '' ? h('span', { className: 'kb-form-note kb-error' }, failure) : null,
        ),
      )
    }

    function KbPanelBoundary() {
      return h(KbBoundary, null, h(KbPanel))
    }

    function statusLabel(t, status) {
      return t.status[status] ?? status
    }

    /** The current picker value: the pinned route, or whatever is really used. */
    function modelPickOf(models) {
      const choice = models?.choice
      if (choice === null || choice === undefined) return ''
      if (choice.provider !== '' && choice.model !== '') return `${choice.provider}/${choice.model}`
      return ''
    }

    function KbPanel() {
      useLocaleTick()
      const t = text()
      const [phase, setPhase] = useState('loading')
      const [failure, setFailure] = useState('')
      const [kbs, setKbs] = useState([])
      const [health, setHealth] = useState(null)
      const [activeId, setActiveId] = useState(null)
      const [docs, setDocs] = useState([])
      const [tab, setTab] = useState('docs')
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [wiki, setWiki] = useState({ index: '' })
      const [preview, setPreview] = useState(null)
      const [chapters, setChapters] = useState(null)
      const [models, setModels] = useState({ routes: [], choice: null })
      const [savingModel, setSavingModel] = useState(false)
      const [creating, setCreating] = useState(false)
      const [newName, setNewName] = useState('')
      const [renaming, setRenaming] = useState(false)
      const [renameValue, setRenameValue] = useState('')
      const [uploading, setUploading] = useState(null)
      const [notice, setNotice] = useState('')
      const [over, setOver] = useState(false)
      const [docFilter, setDocFilter] = useState('')
      const [statusFilter, setStatusFilter] = useState('')
      const [query, setQuery] = useState('')
      const [searchResult, setSearchResult] = useState(null)
      const [searching, setSearching] = useState(false)
      // The header picker lives outside the body IIFE, so its value is derived
      // here once per render rather than inside the branch that builds tabs.
      const modelPick = modelPickOf(models)
      const fileRef = useRef(null)
      const dirRef = useRef(null)
      const alive = useRef(true)
      const activeIdRef = useRef(null)
      const chaptersRef = useRef(null)
      const reloadTimers = useRef({})
      // Declared before the callbacks that use it: a dependency array is
      // evaluated at hook-call time, so a later `const` would be in its TDZ.
      const activeKb = useMemo(() => kbs.find((kb) => kb.id === activeId) ?? null, [kbs, activeId])

      useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const loadList = useCallback(async () => {
        try {
          const body = await api('/list')
          if (!alive.current) return
          setKbs(body.kbs ?? [])
          setPhase('ready')
          setFailure('')
          const current = activeIdRef.current
          if (current === null && (body.kbs ?? []).length > 0) {
            setActiveId(body.kbs[0].id)
            activeIdRef.current = body.kbs[0].id
          }
        } catch (error) {
          if (!alive.current) return
          setFailure(String(error?.message ?? error))
          setPhase('error')
        }
      }, [])

      const loadHealth = useCallback(async () => {
        try {
          const body = await api('/health')
          if (alive.current) setHealth(body)
        } catch {
          /* health is decoration */
        }
      }, [])

      /**
       * The summary route picker.
       *
       * Whatever is pinned wins over the chat model on purpose, so the value
       * shown must be the pinned one — not the model this conversation happens
       * to be using. A stale pin (the provider was removed) is surfaced instead
       * of silently showing the fallback as if it were the choice.
       */
      const loadModels = useCallback(async () => {
        try {
          const body = await api('/models')
          if (!alive.current) return
          setModels({ routes: body.routes ?? [], choice: body.choice ?? null })
        } catch {
          /* the picker is optional; the panel still works without it */
        }
      }, [])

      const chooseModel = useCallback(
        async (value) => {
          const at = value.indexOf('/')
          if (at <= 0) return
          const provider = value.slice(0, at)
          const model = value.slice(at + 1)
          // Saving the route rewrites plugin config, which reloads the plugin and
          // drops in-flight extraction/summary jobs. Check both health.queue and
          // live SSE-updated library building counts so a fresh upload is never missed.
          const busyCount = Math.max(
            Number(health?.queue) || 0,
            kbs.reduce((total, kb) => total + (Number(kb?.building) || 0), 0),
          )
          if (busyCount > 0 && !window.confirm(t.confirmSwitchModelBusy(busyCount))) return
          setSavingModel(true)
          try {
            const body = await postJson('/models', { provider, model })
            setModels((prev) => ({ routes: prev.routes, choice: body.choice ?? prev.choice }))
            setNotice(t.summaryModelSaved(`${provider}/${model}`))
            await loadHealth()
          } catch (error) {
            setNotice(String(error?.message ?? error))
          } finally {
            setSavingModel(false)
          }
        },
        [loadHealth, health, kbs, t],
      )

      const loadDocs = useCallback(async (kbId) => {
        if (kbId === null) {
          setDocs([])
          return
        }
        try {
          const body = await api(`/doc/list?kbId=${encodeURIComponent(kbId)}`)
          if (!alive.current) return
          setDocs(body.docs ?? [])
        } catch (error) {
          if (alive.current) setNotice(String(error?.message ?? error))
        }
      }, [])

      const loadWiki = useCallback(async (kbId) => {
        if (kbId === null) return
        try {
          const body = await api(`/wiki?kbId=${encodeURIComponent(kbId)}`)
          if (!alive.current) return
          setWiki({ index: body.index ?? '' })
        } catch (error) {
          if (alive.current) setNotice(String(error?.message ?? error))
        }
      }, [])

      useEffect(() => {
        loadList()
        loadHealth()
        loadModels()
      }, [loadList, loadHealth, loadModels])

      useEffect(() => {
        activeIdRef.current = activeId
        // A chapter tree belongs to one document in one library: keeping it
        // across a switch would show another library's chapters in this tab.
        setChapters(null)
        setPreview(null)
        setSearchResult(null)
        if (activeId === null) return
        loadDocs(activeId)
        loadWiki(activeId)
      }, [activeId, loadDocs, loadWiki])

      useEffect(() => {
        chaptersRef.current = chapters
      }, [chapters])

      /**
       * Coalesce the reloads a build storm triggers.
       *
       * One document moving through parsing → indexing → searchable → enriching
       * → ready emits an event per chapter on top of the status changes. Firing
       * `/doc/list` and `/list` on every one of them made a forty-chapter manual
       * hammer the Host for minutes; 300 ms of quiet is one reload instead.
       */
      const scheduleReload = useCallback((key, fn) => {
        const timers = reloadTimers.current
        if (timers[key] !== undefined) clearTimeout(timers[key])
        timers[key] = setTimeout(() => {
          delete timers[key]
          void fn()
        }, 300)
      }, [])

      useEffect(() => {
        return () => {
          for (const timer of Object.values(reloadTimers.current)) clearTimeout(timer)
          reloadTimers.current = {}
        }
      }, [])

      /** Refresh the open chapter tree in place, without leaving the tab. */
      const refreshChapters = useCallback(
        async (docId) => {
          if (activeKb === null) return
          try {
            const body = await api(
              `/doc/tree?kbId=${encodeURIComponent(activeKb.id)}&docId=${encodeURIComponent(docId)}`,
            )
            if (!alive.current) return
            const previous = chaptersRef.current
            if (previous === null || previous.docId !== docId) return
            let active = null
            let card = ''
            const activeId = previous.active?.id ?? ''
            if (activeId !== '') {
              try {
                const section = await api(
                  `/doc/tree?kbId=${encodeURIComponent(activeKb.id)}&docId=${encodeURIComponent(docId)}&section=${encodeURIComponent(activeId)}`,
                )
                active = section.section ?? null
                card = section.card ?? ''
              } catch {
                /* the chapter plan changed and that id is gone; drop the card view */
              }
            }
            if (!alive.current) return
            setChapters((prev) => (prev === null || prev.docId !== docId ? prev : { ...body, docId, active, card }))
          } catch {
            /* a transient failure is retried by the next event */
          }
        },
        [activeKb],
      )

      // Build progress arrives as events; reloading on the transitions that
      // actually change the page keeps the panel honest without polling.
      useEffect(() => {
        return subscribe((event) => {
          if (event.type === 'kb-list') {
            scheduleReload('list', loadList)
            return
          }
          if (event.type === 'kb') {
            scheduleReload('list', loadList)
            if (event.kbId === activeIdRef.current) scheduleReload('wiki', () => loadWiki(event.kbId))
            return
          }
          if (event.type === 'doc') {
            if (event.kbId === activeIdRef.current) {
              // Re-check at fire time: a 300 ms defer means the user may have
              // switched libraries before this runs, and a stale response would
              // repaint the new library with the old one's documents.
              scheduleReload('docs', () => {
                if (event.kbId === activeIdRef.current) return loadDocs(event.kbId)
                return undefined
              })
              if (event.status === 'ready' || event.status === 'failed' || event.status === 'searchable') {
                scheduleReload('wiki', () => {
                  if (event.kbId === activeIdRef.current) return loadWiki(event.kbId)
                  return undefined
                })
              }
              // Keep the chapter tab live while a document is being digested.
              if (chaptersRef.current?.docId === event.docId) {
                scheduleReload('chapters', () => {
                  if (chaptersRef.current?.docId === event.docId) return refreshChapters(event.docId)
                  return undefined
                })
              }
            }
            scheduleReload('list', loadList)
          }
        })
      }, [loadList, loadDocs, loadWiki, refreshChapters, scheduleReload])

      const create = useCallback(async () => {
        const name = newName.trim()
        if (name === '') return
        try {
          const body = await postJson('/create', { name })
          setNewName('')
          setCreating(false)
          setActiveId(body.kb.id)
          activeIdRef.current = body.kb.id
          await loadList()
        } catch (error) {
          setNotice(String(error?.message ?? error))
        }
      }, [newName, loadList])

      const rename = useCallback(async () => {
        if (activeKb === null) return
        const name = renameValue.trim()
        if (name === '') return
        try {
          await postJson('/update', { kbId: activeKb.id, name })
          setRenaming(false)
          await loadList()
        } catch (error) {
          setNotice(String(error?.message ?? error))
        }
      }, [activeKb, renameValue, loadList])

      const removeKb = useCallback(async () => {
        if (activeKb === null) return
        if (!window.confirm(t.confirmRemove(activeKb.name))) return
        try {
          await postJson('/delete', { kbId: activeKb.id })
          setActiveId(null)
          activeIdRef.current = null
          setDocs([])
          setWiki({ index: '' })
          setPreview(null)
          await loadList()
        } catch (error) {
          setNotice(String(error?.message ?? error))
        }
      }, [activeKb, loadList, t])

      const upload = useCallback(
        async (files) => {
          if (activeKb === null || files.length === 0) return
          let done = 0
          const problems = []
          setUploading(t.uploading(0, files.length))
          for (const file of files) {
            try {
              // `batch` lets the Host defer the model work for a large drop
              // without guessing how many files this upload actually contains.
              const response = await fetch(
                `${API}/doc/upload?kbId=${encodeURIComponent(activeKb.id)}&name=${encodeURIComponent(file.name)}&batch=${files.length}`,
                { method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' } },
              )
              const body = await response.json().catch(() => null)
              if (!response.ok || body === null || body.ok === false) {
                throw new Error(body?.error ?? `HTTP ${response.status}`)
              }
            } catch (error) {
              problems.push(t.uploadFailed(file.name, String(error?.message ?? error)))
            }
            done += 1
            setUploading(t.uploading(done, files.length))
          }
          setUploading(null)
          if (problems.length > 0) setNotice(problems.join('\n'))
          await loadDocs(activeKb.id)
          await loadList()
        },
        [activeKb, loadDocs, loadList, t],
      )

      const deleteDoc = useCallback(
        async (docId, name) => {
          if (activeKb === null) return
          // Deleting a 500-page manual throws away a parse and possibly hours of
          // chapter cards; the library delete already asks, this one must too.
          if (!window.confirm(t.confirmDeleteDoc(name))) return
          try {
            await postJson('/doc/delete', { kbId: activeKb.id, docId })
            if (preview?.docId === docId) setPreview(null)
            if (chapters?.docId === docId) setChapters(null)
            await loadDocs(activeKb.id)
            await loadWiki(activeKb.id)
          } catch (error) {
            setNotice(String(error?.message ?? error))
          }
        },
        [activeKb, preview, chapters, loadDocs, loadWiki, t],
      )

      const rebuildDoc = useCallback(
        async (docId) => {
          if (activeKb === null) return
          try {
            await postJson('/doc/rebuild', { kbId: activeKb.id, docId })
            await loadDocs(activeKb.id)
          } catch (error) {
            setNotice(String(error?.message ?? error))
          }
        },
        [activeKb, loadDocs],
      )

      const resummarizeDoc = useCallback(
        async (docId) => {
          if (activeKb === null) return
          try {
            await postJson('/doc/summarize', { kbId: activeKb.id, docId })
            await loadDocs(activeKb.id)
          } catch (error) {
            setNotice(String(error?.message ?? error))
          }
        },
        [activeKb, loadDocs],
      )

      /**
       * Queue every document that still needs the knowledge layer.
       *
       * "Still needs" is the Host's call: deferred batch summaries, failed
       * chapters and documents that never produced a card are all included, and
       * a document without extracted text is rebuilt instead of re-summarized.
       */
      const finishMissing = useCallback(async () => {
        if (activeKb === null) return
        try {
          const body = await postJson('/doc/finish', { kbId: activeKb.id })
          setNotice(body.queued > 0 ? t.finishQueued(body.queued) : t.finishNone)
          await loadDocs(activeKb.id)
          await loadList()
        } catch (error) {
          setNotice(String(error?.message ?? error))
        }
      }, [activeKb, loadDocs, loadList, t])

      const runSearch = useCallback(async () => {
        if (activeKb === null) return
        const needle = query.trim()
        if (needle === '') return
        setSearching(true)
        try {
          const body = await api(
            `/search?kbId=${encodeURIComponent(activeKb.id)}&q=${encodeURIComponent(needle)}&limit=12`,
          )
          if (!alive.current) return
          setSearchResult(body)
        } catch (error) {
          if (alive.current) setNotice(String(error?.message ?? error))
        } finally {
          if (alive.current) setSearching(false)
        }
      }, [activeKb, query])

      const openPreview = useCallback(
        async (docId, lineStart = 1) => {
          if (activeKb === null) return
          try {
            const body = await api(
              `/doc/source?kbId=${encodeURIComponent(activeKb.id)}&docId=${encodeURIComponent(docId)}&lineStart=${lineStart}&lineEnd=${lineStart + 399}`,
            )
            setPreview({ docId, ...body })
            setTab('preview')
          } catch (error) {
            setNotice(String(error?.message ?? error))
          }
        },
        [activeKb],
      )

      /** Open the source view at a page, for anchors that only carry `P…`. */
      const openPreviewPage = useCallback(
        async (docId, page) => {
          if (activeKb === null || !(Number(page) > 0)) return
          try {
            const body = await api(
              `/doc/source?kbId=${encodeURIComponent(activeKb.id)}&docId=${encodeURIComponent(docId)}&pageStart=${Number(page)}`,
            )
            setPreview({ docId, ...body })
            setTab('preview')
          } catch (error) {
            setNotice(String(error?.message ?? error))
          }
        },
        [activeKb],
      )

      const openChapters = useCallback(
        async (docId) => {
          if (activeKb === null) return
          try {
            const body = await api(
              `/doc/tree?kbId=${encodeURIComponent(activeKb.id)}&docId=${encodeURIComponent(docId)}`,
            )
            setChapters({ ...body, docId, active: null, card: '' })
            setTab('chapters')
          } catch (error) {
            setNotice(String(error?.message ?? error))
          }
        },
        [activeKb],
      )

      const openSection = useCallback(
        async (sectionId) => {
          if (activeKb === null || chapters === null) return
          try {
            const body = await api(
              `/doc/tree?kbId=${encodeURIComponent(activeKb.id)}&docId=${encodeURIComponent(chapters.docId)}&section=${encodeURIComponent(sectionId)}`,
            )
            setChapters((prev) => (prev === null ? prev : { ...prev, active: body.section, card: body.card ?? '' }))
          } catch (error) {
            setNotice(String(error?.message ?? error))
          }
        },
        [activeKb, chapters],
      )

      /** Jump from a chapter card to that chapter's page in the source view. */
      const openChapterSource = useCallback(async () => {
        if (activeKb === null || chapters === null || chapters.active === null) return
        const page = Number((/(\d+)/.exec(chapters.active.anchor ?? '') ?? [])[1] ?? 0)
        if (page <= 0) {
          await openPreview(chapters.docId)
          return
        }
        await openPreviewPage(chapters.docId, page)
      }, [activeKb, chapters, openPreview, openPreviewPage])

      const openRaw = useCallback(
        (docId) => {
          if (activeKb === null) return
          window.open(`${API}/doc/raw?kbId=${encodeURIComponent(activeKb.id)}&docId=${encodeURIComponent(docId)}`, '_blank')
        },
        [activeKb],
      )

      const body = (() => {
        if (settingsOpen) {
          return h(KbSettings, {
            onBack: () => setSettingsOpen(false),
            onSaved: () => {
              loadHealth()
              loadList()
            },
          })
        }
        if (phase === 'loading') return h('div', { className: 'kb-note' }, t.loading)
        if (phase === 'error') {
          return h(
            'div',
            { className: 'kb-note kb-error' },
            `${t.loadFailed}：${failure}`,
            h('br'),
            h('button', { className: 'kb-btn', type: 'button', style: { marginTop: 10 }, onClick: loadList }, t.retry),
          )
        }
        if (activeKb === null) return h('div', { className: 'kb-note' }, t.empty)

      const tabs = [
          ['docs', t.docs],
          ['chapters', t.chapters],
          ['map', t.map],
          ['preview', t.preview],
          ['search', t.searchTab],
        ]

        const content = (() => {
          if (tab === 'docs') {
            const needle = docFilter.trim().toLowerCase()
            const visible = docs.filter((doc) => {
              if (statusFilter !== '' && doc.status !== statusFilter) return false
              return needle === '' || doc.name.toLowerCase().includes(needle)
            })
            const statuses = Object.keys(t.status)
            return [
              h(
                'div',
                {
                  key: 'drop',
                  className: 'kb-drop',
                  'data-over': over ? 'true' : 'false',
                  onClick: () => fileRef.current?.click(),
                  onDragOver: (event) => {
                    event.preventDefault()
                    setOver(true)
                  },
                  onDragLeave: () => setOver(false),
                  onDrop: (event) => {
                    event.preventDefault()
                    setOver(false)
                    // A dropped folder needs the entry API; the flat file list
                    // only contains the folder itself.
                    void filesFromDrop(event.dataTransfer).then((files) => upload(files))
                  },
                },
                h('b', null, uploading ?? t.drop),
                h('br'),
                h('span', null, t.dropHint),
              ),
              h(
                'div',
                { key: 'tools', className: 'kb-toolbar' },
                h('input', {
                  className: 'kb-input',
                  type: 'search',
                  value: docFilter,
                  placeholder: t.filterDocs,
                  onChange: (event) => setDocFilter(event.target.value),
                }),
                h(
                  'select',
                  {
                    className: 'kb-select',
                    value: statusFilter,
                    onChange: (event) => setStatusFilter(event.target.value),
                  },
                  h('option', { value: '' }, t.allStatuses),
                  ...statuses.map((status) => h('option', { key: status, value: status }, statusLabel(t, status))),
                ),
                h('button', { className: 'kb-btn', type: 'button', onClick: () => dirRef.current?.click() }, t.uploadFolder),
                h('button', { className: 'kb-btn kb-btn-primary', type: 'button', onClick: () => void finishMissing() }, t.finishMissing),
              ),
              docs.length === 0
                ? h('div', { key: 'none', className: 'kb-note' }, t.noDocs)
                : visible.length === 0
                  ? h('div', { key: 'none', className: 'kb-note' }, t.noMatchDocs)
                  : h(
                      'div',
                      { key: 'docs', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                      ...visible.map((doc) =>
                        h(
                          'div',
                          { key: doc.docId, className: 'kb-doc' },
                          h(
                            'div',
                            { className: 'kb-doc-main' },
                            h('div', { className: 'kb-doc-name', title: doc.name }, doc.name),
                            h(
                              'div',
                              { className: 'kb-doc-meta' },
                              [
                                doc.ext,
                                doc.sizeText,
                                doc.pages ? `${doc.pages}P` : '',
                                doc.lines ? `${doc.lines}L` : '',
                                doc.chunks ? t.chunks(doc.chunks) : '',
                                doc.summarySegments > 1 ? t.segments(doc.summarySegments) : '',
                                doc.summaryStage ? `摘要 ${doc.summaryStage}` : '',
                                doc.scannedPages > 0 ? `⚠ ${doc.scannedPages} 页图片` : '',
                                doc.figures > 0 ? `${doc.figures} 页含图` : '',
                                doc.visionPages > 0 ? `${doc.visionPages} 页识图` : '',
                                doc.tables > 0 ? `${doc.tables} 表` : '',
                                doc.images > 0 ? `${doc.images} 内嵌图` : '',
                                doc.headings > 0 ? `${doc.headings} 标题` : '',
                              ]
                                .filter(Boolean)
                                .join(' · '),
                              doc.error ? ` · ${doc.error}` : '',
                            ),
                            doc.summaryPending
                              ? h('div', { className: 'kb-doc-meta kb-warn' }, t.summaryPending)
                              : null,
                            doc.summaryNote ? h('div', { className: 'kb-doc-meta kb-warn' }, `⚠ ${doc.summaryNote}`) : null,
                            doc.visionNote ? h('div', { className: 'kb-doc-meta kb-warn' }, `⚠ ${doc.visionNote}`) : null,
                          ),
                          h('span', { className: 'kb-badge', 'data-state': doc.status }, statusLabel(t, doc.status)),
                          h(
                            'div',
                            { className: 'kb-actions' },
                            h('button', { className: 'kb-btn', type: 'button', onClick: () => openChapters(doc.docId) }, t.chapters),
                            h('button', { className: 'kb-btn', type: 'button', onClick: () => openPreview(doc.docId) }, t.preview),
                            h('button', { className: 'kb-btn', type: 'button', onClick: () => openRaw(doc.docId) }, t.open),
                            doc.status === 'ready' || doc.status === 'searchable' || doc.status === 'enriching' || doc.summaryPending
                              ? h(
                                  'button',
                                  { className: 'kb-btn', type: 'button', onClick: () => resummarizeDoc(doc.docId) },
                                  doc.summaryPending ? t.makeSummary : t.rebuildSummary,
                                )
                              : null,
                            h('button', { className: 'kb-btn', type: 'button', onClick: () => rebuildDoc(doc.docId) }, t.rebuild),
                            h('button', { className: 'kb-btn kb-btn-danger', type: 'button', onClick: () => deleteDoc(doc.docId, doc.name) }, t.deleteDoc),
                          ),
                        ),
                      ),
                    ),
            ]
          }
          if (tab === 'search') {
            return [
              h(
                'div',
                { key: 'bar', className: 'kb-toolbar' },
                h('input', {
                  className: 'kb-input',
                  type: 'search',
                  value: query,
                  placeholder: t.searchPlaceholder,
                  onChange: (event) => setQuery(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') void runSearch()
                  },
                }),
                h(
                  'button',
                  { className: 'kb-btn kb-btn-primary', type: 'button', disabled: searching, onClick: () => void runSearch() },
                  searching ? t.searching : t.searchRun,
                ),
              ),
              h('div', { key: 'hint', className: 'kb-doc-meta' }, t.searchHint),
              searchResult === null
                ? null
                : [
                    searchResult.degraded
                      ? h('div', { key: 'degraded', className: 'kb-doc-meta kb-warn' }, t.searchDegraded)
                      : null,
                    searchResult.hits.length === 0
                      ? h('div', { key: 'empty', className: 'kb-note' }, t.searchEmpty)
                      : h(
                          'div',
                          { key: 'hits', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                          ...searchResult.hits.map((hit, index) =>
                            h(
                              'div',
                              {
                                key: `${hit.docId}-${index}`,
                                className: 'kb-hit',
                                style: { cursor: 'pointer' },
                                title: t.preview,
                                onClick: () => {
                                  if (hit.lineStart > 0) void openPreview(hit.docId, hit.lineStart)
                                  else if (hit.pageStart > 0) void openPreviewPage(hit.docId, hit.pageStart)
                                  else void openPreview(hit.docId)
                                },
                              },
                              h(
                                'div',
                                { className: 'kb-hit-head' },
                                h(
                                  'span',
                                  { className: 'kb-hit-doc' },
                                  `${hit.docName}${hit.section ? ` · §${hit.section}` : ''}${
                                    hit.kind === 'card' ? ' · 章节卡' : hit.kind === 'vision' ? ' · 视觉笔记' : ''
                                  }`,
                                ),
                                h(
                                  'span',
                                  { className: 'kb-hit-anchor' },
                                  [hit.pageStart ? `P${hit.pageStart}` : '', hit.lineStart ? `L${hit.lineStart}` : '']
                                    .filter(Boolean)
                                    .join(' '),
                                ),
                              ),
                              hit.figure ? h('div', { className: 'kb-doc-meta kb-warn' }, '⚠ 该页含图/框图，细节需 kb_inspect_raw 看原图') : null,
                              hit.kind === 'vision'
                                ? h(
                                    'div',
                                    { className: 'kb-doc-meta kb-warn' },
                                    '⚠ 视觉笔记是对图面的描述，不是原文：引用数值/编号前请 kb_inspect_raw 看原页',
                                  )
                                : null,
                              h('div', { className: 'kb-hit-text' }, hit.text),
                            ),
                          ),
                        ),
                  ],
            ]
          }
          if (tab === 'map') {
            if (wiki.index === '') return h('div', { className: 'kb-note' }, t.noMap)
            return h('pre', { className: 'kb-pre' }, wiki.index)
          }
          if (tab === 'chapters') {
            if (chapters === null) return h('div', { className: 'kb-note' }, t.noChapters)
            const docName = chapters.doc?.name ?? chapters.docId
            if (chapters.active !== null) {
              const active = chapters.active
              return [
                h(
                  'div',
                  { key: 'bar', className: 'kb-row' },
                  h('span', { className: 'kb-doc-meta' }, `${docName} · ${active.id} ${active.title}（${active.anchor}）`),
                  h(
                    'button',
                    {
                      className: 'kb-btn',
                      type: 'button',
                      onClick: () => setChapters((prev) => (prev === null ? prev : { ...prev, active: null, card: '' })),
                    },
                    t.back,
                  ),
                  h('button', { className: 'kb-btn', type: 'button', onClick: openChapterSource }, t.chapterSource),
                ),
                h('pre', { key: 'card', className: 'kb-pre' }, String(chapters.card ?? '').trim() === '' ? t.chapterEmpty : chapters.card),
              ]
            }
            return [
              h(
                'div',
                { key: 'head', className: 'kb-row' },
                h('span', { className: 'kb-doc-meta' }, `${docName} · ${t.chaptersCount(chapters.units.length)}`),
              ),
              chapters.units.length === 0
                ? h('div', { key: 'none', className: 'kb-note' }, t.chapterEmpty)
                : h(
                    'div',
                    { key: 'list', className: 'kb-treelist' },
                    ...chapters.units.map((unit) =>
                      h(
                        'button',
                        {
                          key: unit.id,
                          type: 'button',
                          className: 'kb-treerow',
                          'data-state': unit.status,
                          style: { paddingLeft: 8 + Math.max(0, Math.min(4, (Number(unit.level) || 1) - 1)) * 14 },
                          onClick: () => openSection(unit.id),
                        },
                        h('span', { className: 'kb-treeid' }, unit.id),
                        h('span', { className: 'kb-treetitle', title: unit.title }, unit.title),
                        h(
                          'span',
                          { className: 'kb-treemeta' },
                          `${unit.anchor} · ${t.chars(unit.chars)}${unit.status === 'failed' ? ` ⚠ ${t.chapterFailed}` : ''}`,
                        ),
                      ),
                    ),
                  ),
              String(chapters.overview ?? '').trim() === ''
                ? null
                : h(
                    'div',
                    { key: 'ov', className: 'kb-ov' },
                    h('div', { className: 'kb-ovtitle' }, t.chapterOverview),
                    h('pre', { className: 'kb-pre' }, chapters.overview),
                  ),
            ]
          }
          if (preview === null) return h('div', { className: 'kb-note' }, t.noPreview)
          return [
            h(
              'div',
              { key: 'bar', className: 'kb-row' },
              h('span', { className: 'kb-doc-meta' }, t.lines(preview.lineStart ?? 1, preview.lineEnd ?? 0, preview.totalLines ?? 0)),
              h(
                'button',
                {
                  className: 'kb-btn',
                  type: 'button',
                  disabled: (preview.lineStart ?? 1) <= 1,
                  onClick: () => openPreview(preview.docId, Math.max(1, (preview.lineStart ?? 1) - 400)),
                },
                t.prev,
              ),
              h(
                'button',
                {
                  className: 'kb-btn',
                  type: 'button',
                  disabled: (preview.lineEnd ?? 0) >= (preview.totalLines ?? 0),
                  onClick: () => openPreview(preview.docId, (preview.lineEnd ?? 0) + 1),
                },
                t.next,
              ),
            ),
            h('pre', { key: 'text', className: 'kb-pre' }, preview.text ?? ''),
          ]
        })()

        return [
          h(
            'div',
            { key: 'kbhead', className: 'kb-kbhead' },
            h(
              'div',
              { className: 'kb-kbhead-main' },
              renaming
                ? h(
                    'div',
                    { className: 'kb-row' },
                    h('input', {
                      className: 'kb-input',
                      value: renameValue,
                      autoFocus: true,
                      onChange: (event) => setRenameValue(event.target.value),
                      onKeyDown: (event) => {
                        if (event.key === 'Enter') void rename()
                        if (event.key === 'Escape') setRenaming(false)
                      },
                    }),
                    h('button', { className: 'kb-btn kb-btn-primary', type: 'button', onClick: rename }, t.save),
                    h('button', { className: 'kb-btn', type: 'button', onClick: () => setRenaming(false) }, t.cancel),
                  )
                : h('div', { className: 'kb-kbhead-name' }, activeKb.name),
              h(
                'div',
                { className: 'kb-kbhead-desc' },
                activeKb.description !== '' ? activeKb.description : t.docCount(activeKb.docCount ?? 0),
              ),
            ),
            h(
              'div',
              { className: 'kb-actions' },
              h(
                'button',
                {
                  className: 'kb-btn',
                  type: 'button',
                  onClick: () => {
                    setRenameValue(activeKb.name)
                    setRenaming(true)
                  },
                },
                t.rename,
              ),
              h('button', { className: 'kb-btn kb-btn-danger', type: 'button', onClick: removeKb }, t.remove),
            ),
          ),
          h(
            'div',
            { key: 'tabs', className: 'kb-tabs' },
            ...tabs.map(([key, label]) =>
              h(
                'button',
                {
                  key,
                  type: 'button',
                  className: 'kb-tab',
                  'data-active': tab === key ? 'true' : 'false',
                  onClick: () => setTab(key),
                },
                label,
              ),
            ),
          ),
          h('div', { key: 'content', className: 'kb-content' }, ...(Array.isArray(content) ? content : [content])),
        ]
      })()

      return h(
        'div',
        { className: 'kb-root' },
        h(
          'header',
          { className: 'kb-head', key: 'head' },
          h(
            'div',
            { className: 'kb-head-main' },
            h('h1', { className: 'kb-title' }, t.title),
            h(
              'p',
              { className: 'kb-sub' },
              t.subtitle,
              health === null
                ? ''
                : ` · ${t.health.sqlite}: ${health.sqlite?.available ? t.health.on : t.health.off} · ${t.health.python}: ${health.python?.available ? t.health.on : t.health.off} · ${t.health.model}: ${health.model ?? t.health.none}`,
            ),
            models.choice?.pinnedMissing
              ? h('span', { className: 'kb-warnline' }, t.summaryModelStale(models.choice.pinnedMissing))
              : null,
          ),
          h(
            'div',
            { className: 'kb-actions' },
            h(
              'label',
              { className: 'kb-model', title: t.summaryModelPinned },
              h('span', { className: 'kb-model-label' }, t.summaryModel),
              h(
                'select',
                {
                  className: 'kb-select',
                  value: modelPick,
                  disabled: models.routes.length === 0 || savingModel,
                  onChange: (event) => void chooseModel(event.target.value),
                },
                models.routes.length === 0
                  ? h('option', { value: '' }, t.summaryModelNone)
                  : models.routes.map((route) =>
                      h(
                        'optgroup',
                        { key: route.provider, label: route.name },
                        route.models.length === 0
                          ? h('option', { key: `${route.provider}/`, value: '' }, t.summaryModelNone)
                          : route.models.map((item) =>
                              h(
                                'option',
                                { key: `${route.provider}/${item.id}`, value: `${route.provider}/${item.id}` },
                                item.name === item.id ? item.id : `${item.name}（${item.id}）`,
                              ),
                            ),
                      ),
                    ),
              ),
            ),
            h(
              'button',
              {
                className: 'kb-btn',
                type: 'button',
                onClick: () => {
                  setCreating(true)
                  setNewName('')
                },
              },
              t.newKb,
            ),
            h('button', { className: 'kb-btn', type: 'button', onClick: () => { loadList(); loadHealth() } }, t.refresh),
            h(
              'button',
              {
                className: 'kb-btn',
                type: 'button',
                title: t.settingsTitle,
                'data-active': settingsOpen ? 'true' : 'false',
                onClick: () => setSettingsOpen((open) => !open),
              },
              settingsOpen ? t.settingsExit : t.settings,
            ),
          ),
        ),
        h(
          'div',
          { className: 'kb-body', key: 'body' },
          h(
            'div',
            { className: 'kb-side' },
            creating
              ? h(
                  'div',
                  { className: 'kb-new' },
                  h('input', {
                    className: 'kb-input',
                    style: { flex: 1 },
                    value: newName,
                    autoFocus: true,
                    placeholder: t.namePlaceholder,
                    onChange: (event) => setNewName(event.target.value),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter') void create()
                      if (event.key === 'Escape') setCreating(false)
                    },
                  }),
                  h('button', { className: 'kb-btn kb-btn-primary', type: 'button', onClick: create }, t.create),
                  h('button', { className: 'kb-btn', type: 'button', onClick: () => setCreating(false) }, t.cancel),
                )
              : null,
            h(
              'div',
              { className: 'kb-kblist' },
              ...(kbs.length === 0
                ? [h('div', { key: 'empty', className: 'kb-note' }, t.empty)]
                : kbs.map((kb) =>
                    h(
                      'button',
                      {
                        key: kb.id,
                        type: 'button',
                        className: 'kb-kbrow',
                        'data-active': kb.id === activeId ? 'true' : 'false',
                        onClick: () => setActiveId(kb.id),
                      },
                      h('div', { className: 'kb-kbname' }, kb.name),
                      h(
                        'div',
                        { className: 'kb-kbmeta' },
                        [
                          t.docCount(kb.docCount ?? 0),
                          kb.building > 0 ? t.building(kb.building) : '',
                          kb.failedCount > 0 ? t.failedCount(kb.failedCount) : '',
                        ]
                          .filter(Boolean)
                          .join(' · '),
                      ),
                    ),
                  )),
            ),
          ),
          h(
            'div',
            { className: 'kb-main' },
            ...(Array.isArray(body) ? body : [body]),
            notice === ''
              ? null
              : h(
                  'div',
                  { className: 'kb-note kb-error', style: { textAlign: 'left', padding: '4px 2px' } },
                  notice,
                  h(
                    'button',
                    { className: 'kb-btn', type: 'button', style: { marginLeft: 8 }, onClick: () => setNotice('') },
                    '×',
                  ),
                ),
          ),
        ),
        h('input', {
          key: 'file',
          ref: fileRef,
          type: 'file',
          multiple: true,
          style: { display: 'none' },
          onChange: (event) => {
            const files = [...(event.target.files ?? [])]
            event.target.value = ''
            void upload(files)
          },
        }),
        // A folder picker is the only way to import a nested standards tree in
        // one action; Chromium exposes it as `webkitdirectory`.
        h('input', {
          key: 'dir',
          ref: dirRef,
          type: 'file',
          multiple: true,
          webkitdirectory: '',
          directory: '',
          style: { display: 'none' },
          onChange: (event) => {
            const files = [...(event.target.files ?? [])]
            event.target.value = ''
            void upload(files)
          },
        }),
      )
    }

    // ------------------------------------------------------------ composer ----

    // One cache per conversation, shared by the composer button and the dock.
    // They mount together; without this they fire the same two requests twice
    // and can drift apart when only one of them refreshes.
    const mountStores = new Map()

    function mountStore(sessionId) {
      let entry = mountStores.get(sessionId)
      if (entry === undefined) {
        entry = { kbIds: [], kbs: [], listeners: new Set(), loaded: false, inflight: null }
        mountStores.set(sessionId, entry)
      }
      return entry
    }

    function publish(entry) {
      for (const listener of [...entry.listeners]) {
        try {
          listener()
        } catch {
          /* a broken listener must not stop the rest */
        }
      }
    }

    function loadMounts(sessionId, { force = false } = {}) {
      if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve()
      const entry = mountStore(sessionId)
      if (entry.inflight !== null) return entry.inflight
      if (entry.loaded && !force) return Promise.resolve()
      entry.inflight = (async () => {
        try {
          const [mounts, list] = await Promise.all([
            api(`/session/mounts?sessionId=${encodeURIComponent(sessionId)}`),
            api('/list'),
          ])
          entry.kbIds = mounts.kbIds ?? []
          entry.kbs = list.kbs ?? []
          entry.loaded = true
        } catch {
          /* the composer stays quiet when the Host half is not mounted */
        } finally {
          entry.inflight = null
          publish(entry)
        }
      })()
      return entry.inflight
    }

    function useMounts(sessionId) {
      const [, force] = useState(0)

      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        const entry = mountStore(sessionId)
        const listener = () => force((n) => n + 1)
        entry.listeners.add(listener)
        void loadMounts(sessionId)
        return () => {
          entry.listeners.delete(listener)
        }
      }, [sessionId])

      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        return subscribe((event) => {
          if (event.type === 'mounts' && event.sessionId === sessionId) {
            const entry = mountStore(sessionId)
            entry.kbIds = event.kbIds ?? []
            publish(entry)
          } else if (event.type === 'kb-list') {
            void loadMounts(sessionId, { force: true })
          }
        })
      }, [sessionId])

      const entry = typeof sessionId === 'string' && sessionId !== '' ? mountStore(sessionId) : null
      return {
        kbIds: entry?.kbIds ?? [],
        kbs: entry?.kbs ?? [],
        reload: () => loadMounts(sessionId, { force: true }),
      }
    }

    function KbComposerButton(props) {
      useLocaleTick()
      const t = text()
      const sessionId = props?.sessionId
      const { kbIds } = useMounts(sessionId)
      const [open, setOpen] = useMountUi()
      if (typeof sessionId !== 'string' || sessionId === '') return null
      return h(
        'button',
        {
          className: 'kb-composer-btn',
          type: 'button',
          'data-on': kbIds.length > 0 || open ? 'true' : 'false',
          title: t.mountTitle,
          onClick: () => setOpen(!open),
        },
        h('span', { 'aria-hidden': true }, '📚'),
        h('span', null, kbIds.length > 0 ? t.mounted(kbIds.length) : t.mount),
      )
    }

    function KbDock(props) {
      useLocaleTick()
      const t = text()
      const sessionId = props?.sessionId
      const [open, setOpen] = useMountUi()
      const { kbIds, kbs, reload } = useMounts(sessionId)
      const [search, setSearch] = useState('')
      const [busy, setBusy] = useState(false)

      // Switching conversations must not carry an open selector across: the
      // checkboxes in it belong to the session that opened it.
      useEffect(() => {
        setMountUi(false)
      }, [sessionId])

      const toggle = useCallback(
        async (kbId) => {
          if (typeof sessionId !== 'string' || sessionId === '') return
          const next = kbIds.includes(kbId) ? kbIds.filter((id) => id !== kbId) : [...kbIds, kbId]
          setBusy(true)
          try {
            const body = await postJson('/session/mounts', { sessionId, kbIds: next })
            setBusy(false)
            await reload()
            void body
          } catch {
            setBusy(false)
          }
        },
        [kbIds, sessionId, reload],
      )

      const clearAll = useCallback(async () => {
        if (typeof sessionId !== 'string' || sessionId === '') return
        setBusy(true)
        try {
          await postJson('/session/mounts', { sessionId, kbIds: [] })
          await reload()
        } catch {
          /* ignore */
        }
        setBusy(false)
      }, [sessionId, reload])

      if (typeof sessionId !== 'string' || sessionId === '') return null
      if (!open && kbIds.length === 0) return null

      const filtered = kbs.filter((kb) => {
        const needle = search.trim().toLowerCase()
        return needle === '' || kb.name.toLowerCase().includes(needle) || String(kb.description ?? '').toLowerCase().includes(needle)
      })
      const nameOf = (id) => kbs.find((kb) => kb.id === id)?.name ?? id

      return h(
        'div',
        { className: 'kb-dock' },
        kbIds.length === 0
          ? null
          : h(
              'div',
              { className: 'kb-chips', key: 'chips' },
              ...kbIds.map((id) =>
                h(
                  'span',
                  { key: id, className: 'kb-chip' },
                  `📚 ${nameOf(id)}`,
                  h(
                    'button',
                    {
                      className: 'kb-chip-x',
                      type: 'button',
                      title: t.clear,
                      disabled: busy,
                      onClick: () => void toggle(id),
                    },
                    '×',
                  ),
                ),
              ),
            ),
        open
          ? h(
              'div',
              { className: 'kb-selector', key: 'selector' },
              h(
                'div',
                { className: 'kb-selector-head' },
                h('span', { className: 'kb-selector-title' }, t.mountTitle),
                kbIds.length > 1
                  ? h(
                      'button',
                      { className: 'kb-btn', type: 'button', disabled: busy, onClick: () => void clearAll() },
                      t.clear,
                    )
                  : null,
                h(
                  'button',
                  {
                    className: 'kb-btn',
                    type: 'button',
                    onClick: () => {
                      setOpen(false)
                      try {
                        service('layout')?.selectPanel?.(PANEL_ID)
                      } catch {
                        /* the shell may not expose layout in every composition */
                      }
                    },
                  },
                  t.manage,
                ),
                h('button', { className: 'kb-btn', type: 'button', onClick: () => setOpen(false) }, '×'),
              ),
              h('input', {
                className: 'kb-input',
                type: 'search',
                value: search,
                placeholder: t.searchKb,
                onChange: (event) => setSearch(event.target.value),
              }),
              filtered.length === 0
                ? h('div', { className: 'kb-note' }, t.mountEmpty)
                : h(
                    'div',
                    null,
                    ...filtered.map((kb) =>
                      h(
                        'label',
                        { key: kb.id, className: 'kb-option' },
                        h('input', {
                          type: 'checkbox',
                          checked: kbIds.includes(kb.id),
                          disabled: busy,
                          onChange: () => void toggle(kb.id),
                        }),
                        h(
                          'div',
                          { className: 'kb-option-main' },
                          h('div', { className: 'kb-option-name' }, kb.name),
                          h(
                            'div',
                            { className: 'kb-option-meta' },
                            [
                              t.docCount(kb.docCount ?? 0),
                              kb.building > 0 ? t.building(kb.building) : '',
                              kb.failedCount > 0 ? t.failedCount(kb.failedCount) : '',
                            ]
                              .filter(Boolean)
                              .join(' · '),
                          ),
                        ),
                      ),
                    ),
                  ),
              h('div', { className: 'kb-option-meta' }, t.hint),
            )
          : null,
      )
    }

    // The plugin context is captured once so every component can reach locale
    // and layout without threading it through props.
    let clientContext = {}

    return {
      // Only `slots` is a hard dependency: the other two Client services are
      // read through `ctx.get`, which needs no inject declaration. Keeping the
      // required set minimal means a service that is absent in some composition
      // can never stop `apply` from running and leave the entry without a page.
      inject: ['slots'],
      apply(ctx) {
        clientContext = ctx
        isChinese()
        // Styles belong to the plugin run, not to a component: the composer
        // button renders before any panel or dock exists, and an unstyled
        // default button is the first thing the user sees.
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => {
            if (typeof document === 'undefined') return () => {}
            const style = document.createElement('style')
            style.setAttribute('data-dsh-kb-layers', 'styles')
            style.textContent = CSS
            document.head.appendChild(style)
            return () => {
              style.remove()
            }
          }, 'dsh-kb-layers:styles')
          // Anything that escapes React still reaches the Host's report file.
          ctx.effect(() => {
            if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
            const onError = (event) => report('window-error', event?.error ?? event?.message)
            const onRejection = (event) => report('rejection', event?.reason)
            window.addEventListener('error', onError)
            window.addEventListener('unhandledrejection', onRejection)
            return () => {
              window.removeEventListener('error', onError)
              window.removeEventListener('unhandledrejection', onRejection)
            }
          }, 'dsh-kb-layers:error-reporting')
        }
        try {
          ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 30,
              label: () => text().title,
            },
            KbRailIcon,
          ),
        )
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, KbPanelBoundary))
        // The bundle's own configuration page, keyed by the package name, so the
        // settings also live where every other plugin's settings live: the
        // bundle's page in the Plugin Manager.
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register({ name: 'plugins.bundle.config', key: PLUGIN_ID }, () => h(KbSettings, { compact: true })),
        )
        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register({ name: 'conversation.input.left', id: 'kb-mount', order: 40 }, KbComposerButton),
        )
        ctx.slots.inject('conversation.input.dock', () =>
          ctx.slots.register({ name: 'conversation.input.dock', id: 'kb-chips', order: 30 }, KbDock),
        )
        } catch (error) {
          // A throw here would leave the shell with a half-registered plugin and
          // no way to say why; report it and keep whatever registered already.
          report('apply', error)
        }
      },
    }
  },
})
