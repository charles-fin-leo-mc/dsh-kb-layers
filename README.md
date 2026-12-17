# dsh-kb-layers

本地四层知识库插件：**原文层 + 锚点文本层 + 检索索引层 + 章节知识树**。
上传秒进检索，知识层在后台按章消化；检索不够就按章节卡钻取，再不够翻原文。

> A local four-layer knowledge base for DeepSeek Harness: raw files, anchored text, an FTS5 index
> and a chapter knowledge tree — no Docker, no external vector store, zero token cost when unmounted.

## 安装

在 DSH 的插件安装对话框里填下面任一 spec：

| 方式 | spec | 说明 |
|---|---|---|
| npm | `dsh-kb-layers` | 大陆网络更稳，插件页能查新版、一键升级 |
| GitHub | `github:charles-fin-leo-mc/dsh-kb-layers` | 直连 GitHub，装的是仓库当前状态 |
| 本地包 | `npm pack` 出的 `.tgz`，或仓库绝对路径 | 自己改代码时用 |

装完重启 DSH；改过 `client.js` 还要刷新浏览器页面。

**PDF / Office 需要额外依赖**，纯文本 / Markdown / 代码不需要：

```bash
pip install pymupdf python-docx python-pptx openpyxl
pip install pillow   # 可选：过滤母版小图标、把 .emf/.wmf 转 PNG；缺了只降级不报错
```

没装 Python 时插件照常工作，只是这几种格式解析不了，管理页的健康状态会显示「文档解析 不可用」。

兼容性：DSH `>=0.2.0-rc.1 <0.3.0-0`（区间含 rc 预发布），Node `>=22.5`（依赖内置 `node:sqlite` 的 FTS5）。

**从 0.1.x 升上来**：代码热更后刷新一次浏览器页面即可。已有的 PPT 文档要**重建一次**才有
`figurePages`（视觉识图的选页依据）；不重建不影响检索，只是那些文档不会被识图。

**从 0.2.1 及更早升上来**：视觉识图层原先固定 1200 token、不降思考档，推理模型会把预算烧在思考上，
留下空正文或半句笔记。现在识图默认取模型最低思考档，预算从 4096 起、被截断（`finish=max-tokens`，
不管有没有半截正文）就翻倍重试到模型上限，仍截断则记失败而不再写 `done`。旧版 `vision.json` 的
`done` 没有记录 `finish`/`complete`，无法判断是否曾被截断，所以升级后第一次「重建摘要」会把旧的
识图单元重做一次；之后正常续跑只补失败页。

## 截图

![管理页：左侧知识库列表，右侧文档表与各文档的处理状态](assets/panel.png)

左侧是知识库列表，右侧是当前库的文档表：每个文件带页数 / 行数 / 片段数 / 章节数，以及章节树、原文预览、重建摘要等入口。
截图里的库名与文件名是脱敏后的通用示例，不对应任何真实资料。

## 它解决什么

纯向量 RAG 在 Agent 场景有两个固定短板：切块过碎丢上下文，精确查条款/数字/表格容易漏。
这里把「原文」「带页码行号的文本」「全文索引」「章节知识树」四层同时留着，每一层都绑定同一套坐标，
所以任何一句检索结果都能精确回到原文的那一页那一行。

超大手册（几百到上千页）**不压成一篇摘要**。一章一张知识卡落盘，卡片串成树，
再只用它们汇总成一页导读卡：`kb_overview(doc_id)` 看树 → `kb_overview(doc_id, section_id)`
读那一章 → `kb_read_source` 翻原文。

## 图怎么处理：先给「哪里有图」，再给「这一页大概是什么图」

只说「哪里有图」不够：一份汇报 PPT 的关键结论常常只画在图上，正文只有六个字，检索永远够不到它。
但把图当原文也是错的——模型写出的图注一定会漏刻度、上下标、端子编号，照抄进答案就是事故。

所以这里分两层，边界很硬：

| 层 | 做什么 | 边界 |
|---|---|---|
| 信号层（零模型成本） | 标出「这一页有有效图」「这张图导出在哪」，并把整页原图交给 `kb_inspect_raw` | 不进索引、不描述内容 |
| 视觉识图层（可选，后台跑） | 把含图且正文很少的页整页渲染，交给多模态模型写一段**检索用**的视觉笔记 | 笔记只解决「搜得到、知道该翻哪一页」；引用数值/编号/小字前必须回原页 |

信号层写在这三个标记里（**不进索引**，`chunk.js` 会跳过，只在 `kb_read_source` / `kb_overview` 的返回里透出）：

| 信号 | 写在哪 | 含义 |
|---|---|---|
| `<!-- figures:N -->` | `extracted/*.md` 的页标记后面 | 这一页有**有效**图/框图。母版 Logo、页眉条、跨半篇文档重复出现的底图和小图标已按「出现频次 + 像素尺寸」过滤，表格也不算 |
| `<!-- image:<文件名> -->` | Word/PPT 正文原位 | 这里原本嵌着一张图，已导出到 `<kb>/.cache/` |
| `<!-- scanned-page:N -->` | 整页没有文字层 | 扫描页，文字检索完全覆盖不到 |

拿到信号之后：

- PDF / PPT / PPTX → `kb_inspect_raw(doc_id, page=364)` 把整页渲染成 PNG，再 `read_image` 看原图。
  PPT 优先静默导出一份 `<kb>/.cache/<docId>.pdf`（PowerPoint/WPS 的 COM，或 LibreOffice），没有 Office 时退回归档散图
- Word → `kb_inspect_raw(doc_id)` 列出 `<kb>/.cache/` 里导出的图片路径，再 `read_image`（图旁的文字就是图题）
- Excel → `kb_inspect_raw(doc_id, sheet=...)` 导出原始表格

代价：578 页的 PDF 多花约 1.7 秒做图检测，零模型调用、零 token。

### 视觉识图层：不绑本地 OCR，纯 LLM

`visionMode` 默认 `sparse`：只处理「有有效图，且去掉标记后的正文少于 `visionSparseThreshold`（默认 120 字；
横版页面自动放宽到 180 字，因为一页 PPT 光标题、页脚和图内标签就有 60-120 字）」的页。扫描页 0 字，自然包含在内。
`all` 处理所有含图页（适合图里有结论的汇报稿），`off` 关闭。

两种单元，一套代码（`lib/vision.js`）：

- **按页**（PDF / PPT / PPTX）：从缓存的整页 PDF 渲染成最长边 1600px 的 JPEG，再交给模型。
- **按图**（DOCX / 已转换的 DOC）：直接读抽取时已经导出的散图，并把 `<!-- image:... -->` 前后各 4 行
  （通常正好是「图 3-2 某系统的部署拓扑示意图」和上下文）一起送进去——模型对齐术语的准确率明显更高。
  `.emf/.wmf` 会先尝试用 Pillow 转 PNG，转不了就标注跳过，不会让整份文档抽取失败。

每页/每张图固定输出四段：页面类型、画面结构与结论、图中文字与关键参数、核对提示。落在
`wiki/<docId>/vision/p001.md`，状态记在 `wiki/<docId>/vision.json`，崩溃或重跑只补没做完的那一页。
每条 `done` 都记 `complete/finish/budget`：只有正常结束（非 `max-tokens`）且有正文的调用才算完成。

笔记正文只有 150–350 字，但推理模型的**思考与正文共用同一份输出预算**。识图调用与章节卡采用同一套策略：
`visionReasoningEffort` 留空时自动取模型声明的最低思考档；初始输出预算 4096 token（`visionMaxTokens=0`
自动，模型声明更小则从声明值起）。只要 `finish=max-tokens`（空正文或半句正文都算）就把预算翻倍重试，
直到模型声明的输出上限（自动最多 32768；手工把 `visionMaxTokens` 设得更大则最高 65536）；到顶仍截断或
空正文就记为失败并写明原因，半句笔记不落盘、不进索引。网络瞬断（`ECONNRESET` 等）在同一预算下最多重试两次。
笔记写进 `cards_fts`（`kind=vision`），因此 `kb_search` 能命中它，并明确标：

```
⚠ 这条是视觉笔记（对图面的文字描述），不是原文：引用数值/编号/小字前，请用 kb_inspect_raw 看原页核对。
```

生成章节卡时也会把对应页的视觉笔记拼进该页的输入，所以纯图页不再是「第 5–20 页无正文」。

三条降级线（都不会让可检索的文档变成失败）：

- 模型没声明图片输入能力 → **一次调用都不发**，直接把文档标成「识图不可用」并给出改法；
- 真的拒了图 → 立刻熔断本文档剩余页，进程内记住这个路由不再试；
- 本机没有 PowerPoint/WPS/LibreOffice → 跳过整页渲染，提示改用散图。

要离线 OCR 的话，只需在视觉阶段加一个 provider，主链路不用改。

**没有做 2×2 拼图合批**：合成 JPEG 需要一个图形库或额外依赖，与本插件「零额外硬依赖」的原则冲突；
当前省 token 的手段是「只挑少字富图的页」+「单页自适应缩放」。

## PDF 表格：把被文字层压扁的参数表还原成 Markdown

`page.get_text("text")` 会把一张四列表格摊成每行一个单元格，行列关系全丢。抽取时对**看起来像表格**的页
（画了 ≥8 条直线，或 ≥6 行有明显列对齐）调用 PyMuPDF 的 `page.find_tables()`，把识别结果作为
`**表 N（结构化还原）**` 追加在该页正文之后，并用 `<!-- tables:N -->` 标记（不进索引）。

- 原文照留、结构化表追加，不替换：表前后的说明文字和表题仍在。
- 每页最多 3 张、每张最多 60 行 × 16 列；超出部分靠 `kb_inspect_raw` 看原始表格。
- 只在疑似表格页付出检测成本，纯文字页不受影响。
- 结构化表与原文可能重复，这是有意的：原文保证可检索，结构化表保证行列能对上。

## 用法

1. 左侧栏 → **知识库** → 新建库 → 拖文件进去。
2. 打开会话，输入框左下角点 **📚 知识库** → 勾选要挂载的库。
3. 直接提问。挂载后模型获得四个工具：`kb_overview` → `kb_search` → `kb_read_source` → `kb_inspect_raw`。
   PPT 的页码就是幻灯片号，`kb_inspect_raw(doc_id, page=7)` 直接看第 7 页整页图。
4. 建完库想先验证召回，用管理页的 **「检索测试」** 标签：输入一个你真会问的问题，结果与 Agent 的
   `kb_search` 同源（同样的分档、同文档上限和章节卡检索），不用先开会话。
5. 摘要粒度、并发、切片大小这些要调，点管理页右上角 **「设置」**（或到插件管理器里打开 dsh-kb-layers 的页面）：表单写回 profile 配置，保存后插件重载一次。

没挂载任何库的会话，这四个工具对模型完全不可见，不占 token，也不会误触发。

文档状态分两段：**可检索**（解析+索引完成，立刻能搜）和**可用**（知识树也建完了）。
几百页的手册通常在十几秒内到达「可检索」，章节卡在后台继续写。一次导入超过 `summaryLazyThreshold`
篇时，文档停在「可检索 + 摘要延后」，等首次精读或「补全摘要」再生成。

## 目录结构

```
$DSH_HOME/kb/
├── registry.json                库清单
├── mounts.json                  sessionId → kbId[] 挂载映射
└── <kb-id>/
    ├── meta.json                库信息 + 文档清单 + 构建状态
    ├── raw/                     原始文件（只读留存）
    ├── extracted/               带 #/## 标题、<!-- page:N --> 与行号的 Markdown
     ├── wiki/
     │   ├── INDEX.md             知识地图（确定性生成）
     │   ├── <docId>.summary.md   导读卡（L0）
     │   └── <docId>/
     │       ├── tree.json        章节计划 + 每章状态（断点续传的锚点）
     │       ├── sections/s001.md 每章知识卡（L1）
     │       ├── vision.json      识图状态（每页 done/failed + complete/finish/budget + 模型名，断点续传）
     │       └── vision/p001.md   每页/每张图的视觉笔记（kind=vision 的来源）
    └── index.sqlite             FTS5 全文索引（原文 chunks_fts + 章节卡/视觉笔记 cards_fts）
```

## 依赖

- **Node ≥ 22.5**（`node:sqlite` + FTS5）。Harness 自带运行时满足。
- **Python 3** + `pymupdf`（PDF/PPT 整页渲染）、`python-docx`、`python-pptx`、`openpyxl`（Office）。
  `Pillow` 可选：用来过滤小图标、把 `.emf/.wmf` 转 PNG，缺了只降级不报错。纯文本 / Markdown / 代码不需要 Python。
- **Office 可选**：旧版 `.doc/.ppt` 的转换、PPT 整页导出 PDF 优先用本机 PowerPoint/WPS 的 COM
  （仅 Windows），其次 LibreOffice（Windows / macOS / Linux 通用），都没有就退回自带解析与散图。
  绝不主动关掉用户正在编辑的窗口。
- **视觉识图不需要额外依赖**：走 Harness 自己的 `llm` + `attachments` 服务，没有本地 OCR、没有 API Key。
- **`@deepseek-ai/schemastery`**（`~3.18.4`）：只用于声明 `Config`，是普通 `dependencies`。
  npm / GitHub 安装时 pnpm 会自动装；只有把本仓库 `link:` 进 profile 做开发时才需要自己先装依赖。
- 摘要走 Harness 自己的 `llm` 服务，默认跟随当前默认模型，也可以在管理页标题栏固定成某个模型，
  不需要额外 API Key。

健康状态可以直接看管理页标题行，或 `GET /kb/health`。

## 配置

这 23 个键做成了表单——摘要开关、章节卡长度、输入上限、并发、懒摘要阈值、识图模式与识图模型、
识图输出上限与识图思考强度、
切片长度与重叠、构建并发、上传上限、解析超时、Python 路径、是否注入使用规则。两个入口，同一份表单、同一条写入通道：

- **插件管理器 → `dsh-kb-layers` 的页面**：和「人设卡」等插件同一处（`plugins.bundle.config` 槽位，按包名匹配），
  插件自己的配置页就长在 bundle 页面上。
- **管理页右上角「设置」**：就地改，改完点「返回上一级」回到刚才那个标签页。

保存即写回 profile 的 `cordis.patch.yml`，插件随后重载一次（正在跑的解析/摘要会中断，表单上会提示）。

没做进表单的三项：

- `root`、`defaultMountKbIds`：改动要迁移数据或跟会话绑定，留在 YAML 里；
- `summaryProvider` / `summaryModel`：标题栏的下拉框直接改，效果与手改 YAML 相同。

> 说明：DSH 的「设置 → 插件」那一页是只读清单，不会为插件的 `Config` 自动生成表单；插件配置页由插件自己注册。
> 字段清单、取值范围和校验都在 `lib/settings.js`，客户端只负责渲染服务端给的清单。

所有键都有默认值。常用项：

| 键 | 作用 |
|---|---|
| `root` | 知识库根目录，留空用 `$DSH_HOME/kb` |
| `summaryEnabled` | 关掉后只保留原文层与检索层，功能仍完整 |
| `summaryInputChars` | 硬上限：一节最多喂给模型的原文长度。默认 `0` = 按模型上下文窗口自动取值（约 1/10，上限 20 万字符） |
| `summarySectionChars` | 一张卡的目标原文长度，默认 `24000`（2-20 万）。**这是细节与调用次数的旋钮**：24000 约 10:1 压缩，能留住列位/参数/限值；调到 10 万，一章只出一张两三千字的卡，细节会被压掉。`0` = 跟随 `summaryInputChars` |
| `summaryMaxTokens` | 单张章节卡输出 token 上限。默认 `0` = 按模型声明的输出上限自动取值（上限 32768）；被截断时自动翻倍重试到模型上限 |
| `summaryMaxSegments` | 最多生成多少张章节卡，默认 40（2-200）。只为控制调用次数：超了会合并相邻小章，但**不会**把一章撑过 `summaryInputChars` |
| `summaryConcurrency` | 章节摘要并发，默认 3（1-8）。被限流就降到 1-2 |
| `summaryProvider` / `summaryModel` | 摘要模型，默认**留空 = 跟随当前默认模型**。想钉死成固定模型就在这里填 provider 与模型 id（管理页标题栏的「摘要模型」下拉框改的就是这两个键）；钉死后不跟随聊天模型，聊天换到欠费或格式不兼容的 provider 时，后台摘要不会跟着一起挂 |
| `summaryReasoningEffort` | 摘要模型的思考强度，默认 `''` = **自动取该模型声明的最低档**。整理要点是机械活，跟着服务商的默认高档位会让每张卡多等十几秒，还会把输出预算烧在思考上；填 `default` 表示不指定，填 `low`/`minimal` 等则原样透传 |
| `summaryLazyThreshold` | 单次上传超过多少篇时**延后摘要**，默认 `50`。解析和索引照跑，文档立刻可检索；摘要等 Agent 首次 `kb_read_source` 精读或面板点「生成摘要」时触发。面板的「补全摘要」会一次排队所有延后/失败/未完成的文档。`0` = 从不延后 |
| `visionMode` | 识图开关，默认 `sparse`：只处理「有有效图且正文很少」的页；`all` 处理所有含图页；`off` 关闭（只保留信号层）。识图与摘要共用 `summaryLazyThreshold` 的延后规则 |
| `visionProvider` / `visionModel` | 识图模型，默认留空 = **回落摘要模型，再回落默认模型**。钉死到便宜快的多模态模型（Flash/VL 系列）就在这里填；钉死后不跟随聊天模型，聊天换到纯文本模型也不会把识图带崩 |
| `visionSparseThreshold` | 少字页阈值（字符），默认 `120`。横版页面自动放宽到 180：一页 PPT 光标题、页脚和图内标签就吃掉 60-120 字，按手册的 40 字标准会漏掉几乎所有真正的架构图 |
| `visionMaxPages` | 单篇最多识图单元数，默认 `80`。防止有人拖进几百页扫描件把额度一次刷爆 |
| `visionMaxTokens` | 识图笔记的初始输出 token 上限。默认 `0` = 自动：从 4096 起，被截断时翻倍重试到模型声明的输出上限（自动最多 32768）；手工设值则从该值起，最高 65536。可见正文只有 150–350 字，但推理模型的思考也占这份预算 |
| `visionReasoningEffort` | 识图模型的思考强度，默认 `''` = **自动取该模型声明的最低档**；填 `default` 表示不指定，填 `low`/`minimal` 等则原样透传。读图写检索笔记不需要深度推理，跟着服务商默认高档位会把输出预算烧在思考上 |
| `visionConcurrency` | 识图并发，默认 `2`（1-4）。图片请求比纯文本更容易被限流 |
| `defaultMountKbIds` | 新会话默认挂载的库 id 列表，默认 `[]`。会话里点过「全部卸载」会记成显式空列表，不会被默认值重新挂上 |
| `buildConcurrency` | 同时构建几篇，默认 1 |
| `chunkSize` / `chunkOverlap` | 切片长度与重叠 |
| `pythonPath` | 指定 Python 解释器，留空自动探测 |
| `guidance` | 是否注入「先查再答、查不到翻原文」的规则段落 |

## 排查

| 现象 | 原因 |
|---|---|
| 管理页报「读取失败」 | `GET /kb/health` 先看；404 说明路由没挂上，重启一次 Harness |
| 「FTS5 索引 不可用」 | 运行时 Node < 22.5，或 `node:sqlite` 未编译进该 Electron |
| 「文档解析 不可用」 | 没找到 Python，或缺 `pymupdf`；装完在管理页刷新 |
| 摘要全是「确定性摘要」 | 模型把 token 全花在推理上；调大 `summaryMaxTokens`，或换非推理模型 |
| 文档卡在「生成章节」 | 正常，章节卡在后台写；刷新页面看进度条，或看 `GET /kb/health` 的 `queue` |
| 一次拖了 50+ 篇，文档都可检索但没有摘要 | 批量导入默认延后摘要（`summaryLazyThreshold`）。点面板「补全摘要」一次性排队，或等 Agent 首次精读某篇时自动补那一篇 |
| 章节树是「第 1 段/第 2 段」 | 这份文档没有可用标题（PDF 无书签且字号识别失败）；**重建**一次即可按页切 |
| 章节卡报 `未覆盖 P…` | 那一章连续两次调用失败；点「重建摘要」只会补这些章，已完成的不重跑 |
| 扫描版 PDF 抽不出文字 | 没有文本层。文档行会显示「⚠ N 页图片」，用 `kb_inspect_raw` 渲染原图看 |
| 问「那张框图里 XXX」答不上来 | 图本身没有文字层。先 `kb_search` 找到页码（正文里通常有「如图 X 所示」），对该页 `kb_inspect_raw` 后 `read_image`；`kb_read_source` 会在含图页提示 |
| 文档行显示「识图不可用」 | 当前模型没声明图片输入能力（或直接拒了图）。到设置里把 `visionProvider`/`visionModel` 指到多模态模型；文档其余功能不受影响 |
| 识图失败提示 `finish=max-tokens` / `模型输出被截断` | 模型把输出预算花在思考上了。新版默认最低思考档并从 4096 起翻倍重试；仍出现就把 `visionMaxTokens` 调到 8192 以上，确认 `visionReasoningEffort` 留空或设 `low`/`minimal`，或换一个非深度思考的多模态模型 |
| 升级后第一次「重建摘要」把已识图的页又跑了一遍 | 旧版 `vision.json` 的 `done` 没有记录调用是否干净结束，可能藏着被截断的半句笔记；新版把缺少 `complete` 的旧笔记当作未完成重做一次。之后只补失败页，已完整的不会重跑 |
| 文档行显示「本机无法整页渲染」 | 没装 PowerPoint/WPS/LibreOffice。装一个，或改用散图（Word 走散图，本来就不需要渲染） |
| 识图很慢/很贵 | 降 `visionMaxPages`、把 `visionMode` 调回 `sparse`、或把 `visionProvider` 指到便宜的多模态模型。识图与摘要分开计费 |
| PPT/Word 里的截图看不了 | `kb_inspect_raw(doc_id, page=N)` 看 PPT 整页；Word 用 `kb_inspect_raw(doc_id)` 列出 `.cache/` 里导出的图片路径，再 `read_image` |
| 旧版 `.doc` 抽出来没有页码 | Word 二进制里没有版面，只有正文流；按行号引用（`kb_read_source` 的 `line_start`）。要页码就在 Word 里另存 `.docx` 重新上传 |
| 旧版 `.doc` 报「已加密」 | 文件设了打开密码。先在 Word 里取消密码再传，插件不猜密码 |
| 旧版 `.doc` 的图片没导出 | 没走成转换（只在本机没装 Word/WPS/LibreOffice，或 Word/WPS 正开着时才会这样），退回直读就只报图片数量。关掉 Word/WPS 重新上传即可 |
| 勾了库但工具没出现 | 挂载在**下一轮**对话生效；还不行就刷新页面 |

## 已知边界

- 中文检索用重叠二元词，单字母/单数字（`A组`、`B档`、`N-1`、`0类`）也保留；`AND` 命中不到会自动降级成
  `OR` 再按 BM25 排序，最后才用 `LIKE`。降级时 `kb_search` 会标 `match="OR"` 并明确提示，可能带回
  部分不相关片段；精确条款/型号优先看片段里的字面匹配。
- 多库/多文档合并先按命中层级（AND > OR > 章节卡/视觉笔记 > LIKE）分档，再在档内做 RRF；未指定 `doc_id`
  时每篇文档默认最多占 3 条（`max_per_doc` 可调），避免一本大手册挤掉同库的短文档或补充通知。
- 章节卡也有独立索引 `cards_fts`：口语化问题（原文术语里没这个说法）可以命中某一章，结果标
  `kind=chapter-card` 并给出 `section_id`。卡片只是指路段，引用前仍要读卡或原文。
- 章节树来自 PDF 书签（`get_toc`），没有书签才用字号+编号正则重建。书签本身乱序时，
  章节标题的先后可能不按编号走。
- 只开信号层时，图的**内容**不进索引；开了视觉识图（默认开），进索引的是**模型对图的文字描述**
  （`kind=vision`），不是图本身。这类命中一律带「引用数值前看原页」的提示——视觉笔记可能读错刻度，
  把它当原文引用就是事故，确认必须回 `kb_inspect_raw`。
- `figures` 是启发式：栅格图或曲线判为图，表格（直线+填充）不会误报，但一张纯直线绘制的示意图
  可能只落在 `vectorPages` 里。母版 Logo 与跨页重复底图按「出现频次 ≥50% 页 + 像素 < 64×64」过滤；
  极端版式（每页一张各不相同的大背景图）仍会被当成有效图，表现为识图页数偏多。
- 公式抽取（PyMuPDF 的文字层）可能静默丢上下标，看起来通顺却不对；`figures` 标记出现过
  的页，涉及公式细节时务必渲染原图核对。
- Excel 单表最多抽 400 行 × 30 列，超出会在正文里写 `<!-- truncated: ... -->` 标记，
  完整数据用 `kb_inspect_raw`。
- 旧版 `.doc` 是三级策略：**先转 `.docx` 再解析**——本机装了 Word 或 WPS（WPS 会冒充
  `Word.Application`，实测可用）就走 COM 另存，标题样式和图片一并保住，图片照常导出到
  `.cache/` 给 `kb_inspect_raw`；**Word 或 WPS 正在运行时不碰它**（两个进程都检测），直接走
  下一级，绝不会把用户正在编辑的文档 `Quit()` 掉；没有 Word 就试 LibreOffice
  `--convert-to docx`；都不可用才用自带的 OLE2 解析（正文、表格、按编号识别的标题都在，
  但**没有分页**、**图片只报数量**）。转换失败一律回落到直读，不会让上传失败。挂在 `.doc`
  名下的 RTF / HTML / 改名 `.docx` 直接按内容识别，不绕 Word。
- 不想让插件调 Office（WPS 弹广告、公司策略锁 COM）就设环境变量 `DSH_KB_NO_OFFICE=1`，
  从此只用自带解析器，正文表格照读，图片只报数量。
- 旧版 `.ppt` 走同一条三级策略：PowerPoint/WPS 的 COM 另存为 `.pptx` → LibreOffice `--convert-to pptx`
  → 都不行就明确报「请另存为 .pptx 后重传」。只是把 `.pptx` 改名成 `.ppt` 的文件按文件头识别，不绕 Office。
  PPT 的页码就是幻灯片号，`<!-- slide:N -->` 与 `<!-- page:N -->` 在所有读取路径里等价。
- `.doc` 里没有可靠分页（Word 二进制不存版面），引用用行号。想彻底按页引用就另存 `.docx`。
- 想用章节树必须让抽取带上标题：改版前建的老文档要**重建**一次才有 `#` 标题。


## 开发

```bash
npm test                                            # 一次跑下面 9 个离线用例
```

这 9 个用例都在系统临时目录（`os.tmpdir()`）里新建知识库，跑完自动删除：**不读 `$DSH_HOME/kb`，
不依赖任何真实文档**，夹具是仓库里写死的合成样本（《运维手册》《参数规范》这类软件/运维语境的小文档，
字面量就在 `test/*.mjs` 里）。所以任何人在任何机器上跑，结果只取决于代码。

```bash
node test/selftest.mjs                              # 存储 / 切片 / 检索 / 锚点 / 章节单元规划 / 默认挂载
node test/visiontest.mjs                            # 识图选页规则、思考预算翻倍重试、截断判定、旧 done 重做、熔断降级、断点续传、视觉笔记与章节卡互不覆盖
node test/tooltest.mjs                              # 四个工具的返回形状（section_id、含图提示、max_per_doc、懒摘要）
node test/routetest.mjs                             # 面板接口：知识地图、检索测试、删文档清章节树、补全摘要
node test/pipelinetest.mjs                          # 构建状态机：懒摘要不误标 ready、摘要失败不降级可检索文档
node test/panelrender.mjs                           # 管理页真的渲染出章节树与检索测试，并点得开
node test/doctest.mjs                               # 旧版 .doc：RTF 字体字符集 / \uc1 / 表格 / 错误分支
node test/clientguard.mjs                           # 客户端面板在缺 locale 时不崩
node test/wikitest.mjs                              # 章节单元规划与断点续跑的边界
```

两个需要额外环境、不进 `npm test` 的（**这两个会接触你自己的东西**）：

```bash
node test/extracttest.mjs <file.pdf> <file.docx> <x.doc>   # 读你指定的文件，只写临时目录
node test/ssetest.mjs <kbId> <docId> <http://127.0.0.1:PORT/kb>  # 连你正在跑的 DSH，会重建指定的库/文档
```

`test/docfix.py` 用来生成一个标题/表格/页脚字段齐全的 `.docx`；本机装了 Word 的话，
用 Word 另存为 `.doc` 就能得到一个真正 97-2003 二进制样本（`test/doctest.mjs` 里的 RTF/HTML
样本不需要 Office，手工构造即可）。

改了代码必须 `remove_bundle` → `install_bundle`；改了 `client.js` 还要刷新浏览器页面。
