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

export const name = 'dasep-models'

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

/**
 * 本插件不注入也不操作任何服务：命名空间完全由 settings 服务从「条目 + schema」派生。
 * apply 必须存在（cordis 插件契约），但无需任何副作用。
 */
export function apply(): void {}
