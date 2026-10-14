/**
 * dasep-models —— DASEP 三类模型中 Embedding / Rerank 的 DSH settings 命名空间。
 *
 * 为什么需要这个插件：
 * DSH 原生只认「LLM」一种模型概念（`llm-pi-ai.providers`），Embedding / Rerank 无落点。
 * DASEP 要求三类模型共用同一个配置面、同一份存储。采用**同存储、不同命名空间**：
 *   - LLM                 → `llm-pi-ai.providers`（DSH 原生；聊天窗模型选择器同源；热生效）
 *   - Embedding / Rerank  → 本命名空间 `dasep-models`（与前者同落 settings.yaml）
 * 之所以不用「三类都塞进 llm-pi-ai.providers 再按 kind 过滤」：llm-pi-ai 会把 providers 里
 * 每一条都注册成**可路由的 LLM 路由**（它不认识 kind），embedding 条目会带着 chat 协议
 * 出现在 `session/modelCatalog` 与聊天窗选择器里；且 DSH 规定「catalog 里没有的路由必须声明
 * api」否则报错。所以那是污染，不是配置。
 *
 * 命名空间从哪来（决定本文件的形态）：
 * `ctx.settings.describe()` 的命名空间 = config-editor 里一个**插件条目**的 id，schema 取
 * `entry.fiber.runtime.Config`；`volatileForm(schema)` 只保留标了 `.volatile()` 的字段，
 * 写通道也只放行 volatile 路径（见 packages/settings/settings/src/{index,schema}.ts）。
 * 因此：**命名空间 = 一个导出 schemastery `Config` 的插件条目**。
 *
 * 约定例外说明：
 * 常规 dasep 插件**不导出**运行时 `Config`（避免 cordis 当 schema 改写配置，默认值放
 * defaultConfig）。本插件**有意**导出真 schemastery `Config` —— settings 服务正是靠它
 * 建立可编辑表单，这是 settings 命名空间的唯一建立方式。
 *
 * 加载方式（零重启）：
 * 由 profile patch 的 insert 块挂载（见 scripts/dev-all.js 的 buildCordisPatch）；改动该
 * patch 后经 `node scripts/dev-all.js --ensure-dsh-env` 重写，DSH 的 `@deepseek-ai/dsh-hmr`
 * 监听 profile patch 并热重载条目 —— 无需重启进程。
 * 依赖 `@deepseek-ai/schemastery`：经仓库根 `node_modules/@deepseek-ai/` 的软链可达。
 */

import z from '@deepseek-ai/schemastery'
import { getDefaultLogger, logCatch } from '../../dasep-common/dist/index.js'

const NAME = 'dasep-models'

export const name = NAME

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-models.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用：顶层解析会缓存住 console 兜底，且 DSH 侧无 ctx.dasepLogger）。 */
const log = () => getDefaultLogger(NAME)

/* ────────────────────────────────────────────────────────────────────────────
 * 模型发现适配器需要的 DSH 服务面（只声明用到的部分，避免 import DSH 包）。
 * ──────────────────────────────────────────────────────────────────────────── */

/** `llm/discoverModels` 的请求（vendor `LlmModelDiscoveryRequest` 的最小子集）。 */
interface DiscoveryRequest {
  provider?: string
  baseURL?: string
  api?: string
  apiKey?: string
}

/** 端点自报的一个模型（vendor `LlmDiscoveredModel` 的最小子集）。 */
interface DiscoveredModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
}

/** 清单里一条记录的可选容量字段（对齐 vendor llm-pi-ai/src/discovery.ts 的 `ListingEntry`）。 */
interface ListingEntry {
  id?: unknown
  name?: unknown
  display_name?: unknown
  displayName?: unknown
  contextWindow?: unknown
  context_window?: unknown
  context_length?: unknown
  max_input_tokens?: unknown
  maxOutputTokens?: unknown
  max_tokens?: unknown
  max_output_tokens?: unknown
  maxTokens?: unknown
  limit?: { context?: unknown; output?: unknown } | null
  top_provider?: { max_completion_tokens?: unknown } | null
}

/** 正整数容量字段，取第一个可用者。 */
function capacity(...candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) return candidate
  }
  return undefined
}

/** 非空字符串字段，取第一个可用者。 */
function label(...candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return undefined
}

/**
 * 读一份模型清单，语义与 vendor `llm-pi-ai/src/discovery.ts` 的 `readListing` 一致：
 * `data` 数组优先；否则 `models` **对象**（键即对外的模型 id，嵌套 `id` 仅作空键兜底）；
 * 两者都没有则明确拒绝而不是猜。没有可用 id 的记录跳过（不让一行坏数据废掉整份清单）。
 * @param body - 解析后的响应体。
 * @param url - 清单地址（错误信息用）。
 * @returns 规范化后的模型列表。
 */
function readListing(body: unknown, url: string): DiscoveredModel[] {
  const listing = body as { data?: unknown; models?: unknown } | null
  let listed: { key?: string; raw: unknown }[]
  if (Array.isArray(listing?.data)) {
    listed = (listing.data as readonly unknown[]).map((raw) => ({ raw }))
  } else {
    const models = listing?.models
    if (models === null || typeof models !== 'object' || Array.isArray(models)) {
      throw new Error(
        `${url} 的模型清单既不是 "data" 数组也不是 "models" 对象；请手工录入该提供方的模型`,
      )
    }
    listed = Object.entries(models as Record<string, unknown>)
      .filter(([, raw]) => raw !== null && typeof raw === 'object' && !Array.isArray(raw))
      .map(([key, raw]) => ({ key, raw }))
  }
  const out: DiscoveredModel[] = []
  const seen = new Set<string>()
  for (const { key, raw } of listed) {
    const entry = raw as ListingEntry | null
    const id = label(key, entry?.id)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const name = label(entry?.name, entry?.display_name, entry?.displayName) ?? id
    const contextWindow = capacity(entry?.contextWindow, entry?.context_window, entry?.context_length, entry?.max_input_tokens, entry?.limit?.context)
    const maxTokens = capacity(entry?.maxOutputTokens, entry?.max_output_tokens, entry?.maxTokens, entry?.max_tokens, entry?.limit?.output, entry?.top_provider?.max_completion_tokens)
    out.push({
      id,
      name,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxTokens === undefined ? {} : { maxTokens },
    })
  }
  return out
}

/**
 * 造一个 `dasep-models` 的模型发现适配器：`GET <baseURL>/models`。
 *
 * 探测内容与 pi-ai 适配器对手写网关做的是同一件事（vendor llm-pi-ai/src/discovery.ts 也是
 * 请求 `<baseURL>/models`），所以「测试连接」在三个模型类型上口径一致：**能列出清单
 * = 端点可达 + 凭据被接受**。返回的 id 同时可作为「拉取候选」的来源。
 *
 * 错误口径也刻意与 pi-ai 逐字对齐（网络层 `could not reach <url>`、非 2xx `<url> answered <status>`
 * 且 401/403 加 `; check the API key`、非 JSON `<url> did not answer with JSON`）——
 * 同一句提示要能在三类模型之间互相解释，不能 LLM 报「连不上」而 Embedding 报裸 `fetch failed`。
 * @param ctx - 插件上下文（用于回读设置与凭证）。
 * @returns 发现函数。
 */
function createDiscovery(
  ctx: unknown,
): (request: DiscoveryRequest, signal?: AbortSignal) => Promise<readonly DiscoveredModel[]> {
  return async (request, signal) => {
    const baseURL = normalizeBaseURL(request.baseURL)
    if (baseURL === undefined) {
      throw new Error(`${NAME}: 该条目没有服务地址，模型发现无从下手；请填写 baseURL，或改为手工录入模型`)
    }
    const url = `${baseURL}/models`
    const typed = typeof request.apiKey === 'string' ? request.apiKey.trim() : ''
    const apiKey = typed.length > 0 ? typed : await storedKeyFor(ctx, baseURL)
    const headers = new Headers({ accept: 'application/json' })
    if (apiKey !== undefined) headers.set('authorization', `Bearer ${apiKey}`)
    let response: Response
    try {
      response = await fetch(url, {
        method: 'GET',
        headers,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error: unknown) {
      // 网络层失败（DNS / 拒绝连接 / 超时 / 中止）：落 error 级 + 调用栈。
      // ⚠️ 只记凭据**来源**不记明文 key；aborted 单独标出，便于与真故障区分。
      logCatch(log(), { ...WHERE, fn: 'createDiscovery.fetch' }, error, {
        url,
        baseURL,
        provider: request.provider ?? '',
        api: request.api ?? '',
        hasApiKey: apiKey !== undefined,
        apiKeySource: typed.length > 0 ? 'request' : 'settings',
        aborted: signal?.aborted === true,
      })
      if (signal?.aborted === true) throw new Error('model discovery aborted by caller')
      throw new Error(`could not reach ${url}`)
    }
    if (!response.ok) {
      const hint = response.status === 401 || response.status === 403 ? '; check the API key' : ''
      throw new Error(`${url} answered ${String(response.status)}${hint}`)
    }
    let body: unknown
    try {
      body = await response.json()
    } catch (error) {
      // 端点回了 2xx 但不是 JSON（常见于网关返回 HTML 登录页）：带上状态码与 content-type 便于判定。
      logCatch(log(), { ...WHERE, fn: 'createDiscovery.parseJson' }, error, {
        url,
        status: response.status,
        contentType: response.headers.get('content-type') ?? '',
      })
      throw new Error(`${url} did not answer with JSON`)
    }
    return readListing(body, url)
  }
}

/** DSH `llm` 服务的发现注册面。 */
interface LlmLike {
  registerModelDiscovery(
    settingsNs: string,
    discover: (request: DiscoveryRequest, signal?: AbortSignal) => Promise<readonly DiscoveredModel[]>,
  ): () => void
}

/** DSH `settings` 服务的读取面。 */
interface SettingsLike {
  describe(options?: { redactSecrets?: boolean }): readonly { ns: string; value?: unknown }[]
}

/** DSH `credentials` 服务的解析面。 */
interface CredentialsLike {
  resolve(ref: string): Promise<{ value?: string } | undefined>
}

/** 取一个 DSH 服务；未挂载时返回 `undefined`（不抛、不告警）。 */
function dshService<T>(ctx: unknown, service: string): T | undefined {
  const get = (ctx as { get?: (name: string) => unknown } | undefined)?.get
  return typeof get === 'function' ? (get.call(ctx, service) as T | undefined) : undefined
}

/** 去掉尾部斜杠的 baseURL；空/非字符串 → `undefined`。 */
function normalizeBaseURL(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().replace(/\/+$/, '')
  return trimmed === '' ? undefined : trimmed
}

/**
 * 插件 Config —— 同时就是 `dasep-models` settings 命名空间的表单定义。
 * `models`/`defaultWorkspace` 标 `.volatile()`：settings 的写通道只放行 volatile 路径，
 * 不加则整体只读/不可写。
 */
export const Config = z.object({
  /**
   * 登记条目。Embedding 与 Rerank 用同一个数组、按 `kind` 区分 ——
   * 对齐「三类模型同一套结构 + 一个类型字段」的约定（LLM 那一路由 llm-pi-ai 承载）。
   */
  models: z.array(z.object({
    /** 能力类型。本命名空间只承载这两类；LLM 走 llm-pi-ai.providers。 */
    kind: z.union([z.const('embedding'), z.const('rerank')]).required(),
    /**
     * 来源：`cloud` = 企业统管（云端下发，配置面只读）、`local` = 用户自配（可改可删）。
     *
     * 默认 `local` —— 已有数据（本字段引入前写入的）全部是用户自配，不能因加字段被改判成企业统管。
     * LLM 那一路不需要这个字段：它的凭据引用名自带 `DASEP_CLOUD_LLM_` 前缀，
     * `isCloudManagedRef()` 零改动就能判别来源。
     */
    source: z.union([z.const('cloud'), z.const('local')]).default('local'),
    /** 展示名（设置页下拉框与已配置列表显示用）。 */
    name: z.string().required(),
    /** 供应商标识（如 openai / custom），用于分组与展示。 */
    provider: z.string(),
    /** 模型 id（如 text-embedding-3-large）。 */
    model: z.string(),
    /** 服务地址（自建或代理网关用；留空走供应商默认）。 */
    baseURL: z.string(),
    /** 凭证引用名（对应 DSH 凭证库中的键；明文 key 不落这里）。 */
    apiKeyEnv: z.string(),
    /** 向量维度（仅 embedding 有意义，rerank 留空）。 */
    dimensions: z.number(),
  })).default([]).volatile(),
  /**
   * 设置·通用 → 默认工作空间（与聊天窗共用同一个「当前工作空间」指针）。
   *
   * 放这里与 `models` 同落 settings.yaml（DSH 存储，写即生效、无需重启）；
   * navigator 侧 localStorage 只作读取兜底 / 写入镜像，见 src/data/workspaceStore.ts。
   * 工作空间**本体**仍由 `workspace/create` 在 DSH 侧登记，这里只持久化「当前选谁」。
   */
  defaultWorkspace: z.object({
    /** 目录绝对路径（= workspace/create 登记过的同一个 path）。 */
    path: z.string().default(''),
    /** 项目名（创建项目时用户填的；仅展示用，不参与 DSH 工作空间归属判定）。 */
    name: z.string().default(''),
    /** `workspace/create` 返回的 id（仅经我们创建/登记过时才有）。 */
    workspaceId: z.string().default(''),
  }).default({}).volatile(),
})

/** 请求里带的一次性凭据优先，其次回落到设置里该条目登记的引用。 */
async function storedKeyFor(ctx: unknown, baseURL: string): Promise<string | undefined> {
  const settings = dshService<SettingsLike>(ctx, 'settings')
  if (settings === undefined) return undefined
  const view = settings.describe({ redactSecrets: true }).find((ns) => ns.ns === NAME)
  const models = (view?.value as { models?: unknown } | undefined)?.models
  if (!Array.isArray(models)) return undefined
  const entry = models.find((row) => {
    const url = (row as { baseURL?: unknown }).baseURL
    return typeof url === 'string' && normalizeBaseURL(url) === baseURL
  }) as { apiKeyEnv?: unknown } | undefined
  const ref = entry?.apiKeyEnv
  if (typeof ref !== 'string' || ref.length === 0) return undefined
  const credentials = dshService<CredentialsLike>(ctx, 'credentials')
  if (credentials === undefined) return undefined
  const resolved = await credentials.resolve(ref)
  return typeof resolved?.value === 'string' && resolved.value.length > 0 ? resolved.value : undefined
}

/** 本插件 `apply` 收到的 cordis 上下文（只声明用到的面，避免 import cordis 类型）。 */
interface PluginContext {
  /** `ctx.get(name, strict?)` —— 无 inject 要求地读服务；`strict: false` 连隔离域也穿透。 */
  get?: (name: string, strict?: boolean) => unknown
  /** 根上下文（`ctx.root`），兜住「服务挂在别的隔离域」的情况。 */
  root?: PluginContext
  /** `ctx.llm` —— 仅在作用域上下文声明过 `inject: ['llm']` 后可用（对齐 llm-pi-ai）。 */
  llm?: unknown
  /** `ctx.inject(deps, cb)` —— 注册一个「依赖就绪才跑」的子插件，**不**影响父插件激活。 */
  inject?: (deps: readonly string[], callback: (scoped: PluginContext) => void) => unknown
}

/**
 * 取 `llm` 服务。按宽松程度递进，任一命中即用：
 * 1. `ctx.get('llm')` —— 常规路径（服务已 provided 且同隔离域）；
 * 2. `ctx.get('llm', false)` —— 穿透隔离域（cordis 的 `strict: false`）；
 * 3. `ctx.root.get('llm')` —— 从根上下文取；
 * 4. `ctx.llm` —— 已声明 `inject: ['llm']` 的作用域下直取。
 * 全部落空才返回 `undefined`（不是抛错：本插件是可选的探测适配器，不该拖垮命名空间）。
 * @param ctx - 插件（或 scoped inject 子插件）上下文。
 * @returns `llm` 服务，或 `undefined`。
 */
function llmService(ctx: PluginContext): LlmLike | undefined {
  const reads: (() => unknown)[] = [
    () => ctx.get?.('llm'),
    () => ctx.get?.('llm', false),
    () => ctx.root?.get?.('llm'),
    () => ctx.llm,
  ]
  for (const [index, read] of reads.entries()) {
    try {
      const value = read()
      if (value !== undefined && value !== null) return value as LlmLike
    } catch (error) {
      // 该策略不可用（未 inject / 跨隔离域）—— 四条递进策略里的**预期失败**，不是故障：
      // 记 debug 级（带定位 + 错误 + 调用栈），按「普通输出用 debug」不刷 error 日志；试下一个。
      log().debug(`取 llm 服务的第 ${index + 1}/${reads.length} 条策略不可用`, {
        where: `${WHERE.file}#llmService()[${index}]`,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      })
    }
  }
  return undefined
}

/**
 * 把发现适配器注册进 `llm` 服务（`ctx.llm.registerModelDiscovery`）。
 *
 * 与激活分离的原因：DSH 的原始实现 `llm-pi-ai` 是在模块上写 `export const inject = ['llm']`
 * 再 `apply(ctx)` 里 `ctx.llm.xxx` —— inject 会让**整个插件**等 `llm` 就绪才激活。
 * 我们**不能**照抄这一层：`dasep-models` 的全部价值就是它是 settings 的一个命名空间，
 * 而命名空间取的是 `entry.fiber.runtime.Config` —— 插件一旦卡在「等 inject」状态，
 * `runtime` 就是 undefined，命名空间连带丢失，Embedding / Rerank 的存储面直接消失。
 * 所以本插件自身零依赖照常激活，只把发现适配器放进 scoped `ctx.inject(['llm'], …)`：
 * 依赖就绪即注册；万一 `llm` 永不到来，也只是「测试连接」不可用（存储不受影响）。
 * @param ctx - 插件上下文（或 scoped inject 子插件上下文）。
 * @returns 是否注册成功（供 `apply` 决定要不要退到 inject 等待）。
 */
function registerDiscovery(ctx: PluginContext): boolean {
  const llm = llmService(ctx)
  if (llm === undefined || typeof llm.registerModelDiscovery !== 'function') return false
  try {
    llm.registerModelDiscovery(NAME, createDiscovery(ctx))
    log().debug('模型发现适配器已注册（Embedding / Rerank 的「测试连接」可用）')
    return true
  } catch (error) {
    // 注册失败（多为同名重复注册 / 服务面变更）：落 error 级 + 调用栈。
    logCatch(log(), { ...WHERE, fn: 'registerDiscovery' }, error, {
      settingsNs: NAME,
      method: 'registerModelDiscovery',
    })
    return true
  }
}

/**
 * 本插件不注入也不操作任何服务（命名空间完全由 settings 服务从「条目 + schema」派生），
 * 只**追加**一项能力：把 `dasep-models` 的模型发现适配器注册进 DSH 的 llm 服务。
 *
 * 为什么注册而不是另开 RPC：DSH 的「测试连接 / 拉取模型清单」就是
 * `llm/discoverModels(settingsNs, request)`，按 `settingsNs` 派发给已注册的适配器
 * （vendor llm/src/index.ts 的 `discoveries` 表）。pi-ai 只为自己（`llm-pi-ai`）注册了
 * 一个，Embedding / Rerank 没有落点；我们补上同一个机制的 `dasep-models` 条目，
 * 于是前端**一条 RPC 覆盖三类模型**，不必自造通道。
 *
 * 时序：`llm` 由 base bundle 提供，与本插件谁先挂载取决于 profile patch 的 insert 顺序。
 * 先当场试一次（快路径，多数情况就绪），没成再退到 `ctx.inject(['llm'], …)` 等它就绪 ——
 * **不能**只试一次，否则 llm 未就绪的启动顺序下会静默漏注册（本插件照常激活、不报错，
 * 只在用户点「测试连接」时报 `no model discovery is registered for "dasep-models"`）。
 * 失败容忍：始终拿不到 llm 服务也只记一条日志 —— 命名空间的存储能力不该因为一个可选的
 * 探测适配器而消失。
 * @param ctx - 插件上下文（cordis 会传入）。
 */
export function apply(ctx?: PluginContext): void {
  if (ctx === undefined) return
  if (registerDiscovery(ctx)) return
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['llm'], (scoped) => { registerDiscovery(scoped) })
      log().debug('llm 服务尚未就绪，已排入 inject 等待（Embedding / Rerank 的「测试连接」在就绪后可用）')
      return
    } catch (error) {
      // 排不进等待队列 = 「测试连接」将永久不可用：落 error 级 + 调用栈。
      logCatch(log(), { ...WHERE, fn: 'apply.inject' }, error, { deps: ['llm'], settingsNs: NAME })
    }
  }
  // 降级结论（非异常，但功能确实缺失）→ warn 级，默认阈值下可见。
  log().warn('llm 服务不可用，Embedding / Rerank 的「测试连接」不可用（存储不受影响）', {
    where: `${WHERE.file}#apply()`,
    settingsNs: NAME,
  })
}
