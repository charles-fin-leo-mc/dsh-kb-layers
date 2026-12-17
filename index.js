/**
 * dsh-kb-layers — local three-layer knowledge bases for DeepSeek Harness.
 *
 * Host half: storage, extraction, indexing, the four agent tools, the prompt
 * wiring, and the HTTP routes the Web half reads. Client half lives in
 * `client.js` and shares no code with this file beyond the route contract.
 */
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { createEngine } from './lib/engine.js'
import { createHub } from './lib/events.js'
import { PLUGIN_ID } from './lib/identity.js'
import { createPipeline } from './lib/pipeline.js'
import { registerPrompt } from './lib/prompt.js'
import { createPythonBridge } from './lib/python.js'
import { createRoutes } from './lib/routes.js'
import { createStore } from './lib/store.js'
import { registerTools } from './lib/tools.js'
import { createVision } from './lib/vision.js'
import { createWiki } from './lib/wiki.js'

export const name = PLUGIN_ID

/**
 * Declaring Config does two things: the row's YAML is validated against these
 * defaults at activation, and the same fields become editable in Settings
 * instead of only in `cordis.patch.yml`.
 */
export const Config = z.object({
  root: z.string().default('').description('知识库根目录，留空用 $DSH_HOME/kb'),
  summaryEnabled: z.boolean().default(true).description('是否用模型生成单篇摘要'),
  summaryProvider: z
    .string()
    .default('')
    .description('摘要模型 provider。留空跟随默认模型；填固定值则不跟随聊天模型切换'),
  summaryModel: z.string().default('').description('摘要模型 id；留空跟随默认模型'),
  summaryInputChars: z.number().default(0).description('一节最多喂入的原文长度（字符），0 表示按模型上下文自动取值'),
  summarySectionChars: z.number().default(24000).description('一张章节卡的目标原文长度（字符）；越小细节越全但调用越多，0 表示跟随 summaryInputChars'),
  summaryMaxTokens: z.number().default(0).description('单张章节卡输出 token 上限，0 表示按模型输出上限自动取值'),
  summaryMaxSegments: z.number().default(40).description('最多生成多少张章节卡（2-200）；只为控制调用次数，不会把一章撑爆预算'),
  summaryConcurrency: z.number().default(3).description('章节摘要并发数（1-8）'),
  summaryReasoningEffort: z.string().default('').description('摘要模型的思考强度，留空=自动取该模型最低档；填 default=不指定；也可填具体档位名'),
  summaryLazyThreshold: z
    .number()
    .default(50)
    .description('单次上传超过多少篇时延后生成摘要（解析/索引照跑，首次精读或手动点「生成摘要」时触发）；0 表示从不延后'),
  visionMode: z
    .string()
    .default('sparse')
    .description('视觉识图：off=关闭，sparse=只处理含图且正文很少的页（默认），all=所有含图页'),
  visionProvider: z
    .string()
    .default('')
    .description('识图模型 provider。留空回落摘要模型，再回落默认模型；填固定值则不跟随聊天模型切换'),
  visionModel: z.string().default('').description('识图模型 id；留空跟随摘要模型'),
  visionSparseThreshold: z
    .number()
    .default(120)
    .description('少字页阈值（字符）：正文少于它的含图页才识图；横版 PPT 页自动放宽到 180'),
  visionMaxPages: z.number().default(80).description('单篇最多识图单元数，防止几百页扫描件意外刷爆额度'),
  visionConcurrency: z.number().default(2).description('识图并发数（1-4）'),
  visionMaxTokens: z
    .number()
    .default(0)
    .description('识图笔记初始输出 token 上限；默认 0 = 自动（从 4096 起，被截断时翻倍重试到模型上限，最高 32768）'),
  visionReasoningEffort: z
    .string()
    .default('')
    .description('识图模型的思考强度；留空=自动取该模型声明的最低档；填 default=不指定；也可填具体档位名'),
  defaultMountKbIds: z.array(z.string()).default([]).description('新会话默认挂载的知识库 id 列表；留空则不自动挂载'),
  buildConcurrency: z.number().default(1).description('同时构建的文档数（1-4）'),
  chunkSize: z.number().default(900).description('切片目标长度（字符）'),
  chunkOverlap: z.number().default(150).description('切片重叠长度（字符）'),
  maxUploadMb: z.number().default(200).description('单文件上传上限（MB）'),
  pythonPath: z.string().default('').description('Python 解释器，留空自动探测'),
  extractTimeoutSec: z.number().default(300).description('单次解析超时（秒）'),
  guidance: z.boolean().default(true).description('是否注入知识库使用规则段落'),
})

/**
 * `tools` and `systemPrompt` are hard requirements: without them the plugin has
 * nothing to contribute. `webServer` is not — a headless composition has no
 * panel to serve, and the tools must still activate there.
 */
export const inject = ['tools', 'systemPrompt']

const ROUTE_PREFIX = '/kb'

function resolveRoot(config) {
  const configured = String(config?.root ?? '').trim()
  if (configured !== '') return isAbsolute(configured) ? configured : join(homedir(), configured)
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'kb')
}

export function apply(ctx, config = {}) {
  const root = resolveRoot(config)
  const logger = ctx.logger

  const store = createStore(root, { defaultMounts: config?.defaultMountKbIds })
  const hub = createHub(logger)
  const engine = createEngine()
  const python = createPythonBridge({
    runtimeDir: join(root, '.runtime'),
    configuredPath: String(config?.pythonPath ?? ''),
  })
  const wiki = createWiki({ ctx, config, store, logger })
  const vision = createVision({ ctx, config, store, logger, python })
  const pipeline = createPipeline({ store, engine, wiki, hub, python, config, logger, vision })

  const tools = registerTools({ ctx, store, engine, wiki, pipeline, python, logger, vision })
  const prompt = registerPrompt({ ctx, store, config })

  // Loading the registry synchronously would block activation; the panel asks
  // over HTTP and the prompt provider falls back to "metadata not loaded yet"
  // for the one or two steps before this settles.
  store
    .warm()
    .then(async () => {
      const kbs = await store.listKbs()
      await pipeline.recover(kbs.map((kb) => kb.id))
    })
    .catch((error) => logger?.warn?.(`dsh-kb-layers: 初始化失败：${String(error?.message ?? error)}`))

  const routes = createRoutes({ store, engine, wiki, hub, pipeline, python, config, logger, ctx, vision })

  /**
   * Mount the route on whichever context owns the Web server.
   *
   * At a cold boot the Web runtime can activate after the profile bundles, and a
   * one-shot `ctx.get('webServer')` then quietly mounts nothing — the panel
   * reports a read failure while the tools look healthy. `ctx.inject` covers
   * both the boot order and a hot reload.
   */
  const installRoute = (host) => {
    const target = host !== undefined && typeof host?.effect === 'function' ? host : ctx
    const server = target.webServer ?? target.get?.('webServer')
    if (server === undefined) {
      logger?.warn?.('dsh-kb-layers: 没有 webServer，管理页面的数据接口无法挂载')
      return
    }
    try {
      target.effect(() =>
        server.register({
          kind: 'prefix',
          path: ROUTE_PREFIX,
          handler: (req, res) => {
            Promise.resolve(routes(req, res)).catch((error) => {
              logger?.warn?.(`dsh-kb-layers: 路由异常：${String(error?.message ?? error)}`)
              try {
                res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
                res.end(JSON.stringify({ ok: false, error: 'internal error' }))
              } catch {
                /* the response may already be committed */
              }
            })
          },
        }),
      )
      logger?.info?.('dsh-kb-layers: 知识库接口挂载在 %s（根目录 %s）', ROUTE_PREFIX, root)
    } catch (error) {
      logger?.warn?.(`dsh-kb-layers: 路由挂载失败：${String(error?.message ?? error)}`)
    }
  }

  let deferred = false
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (host) => installRoute(host))
      deferred = true
    } catch (error) {
      logger?.warn?.(`dsh-kb-layers: webServer 注入不可用：${String(error?.message ?? error)}`)
    }
  }
  if (!deferred && ctx.get('webServer') !== undefined) installRoute(ctx)

  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => () => {
        hub.closeAll()
        engine.closeAll()
        tools.dispose()
        prompt.dispose()
      },
      'dsh-kb-layers:teardown',
    )
  }
}
