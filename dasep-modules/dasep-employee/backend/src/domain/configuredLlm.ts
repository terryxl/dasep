/**
 * 「可选 LLM」投影 —— 数字员工向导 / 运行设置弹窗的模型下拉真源。
 *
 * 口径与对话页「选择模型」弹层一致：**以 DSH 内核目录为准**。
 * `session/modelCatalog` 的实现是 `buildModelCatalog(ctx)` → 遍历
 * `ctx.llm.listProviders()` 逐个 `listModels()`，只剔掉列不出模型的分组；
 * DSH 原生选择器直接展示这份 groups。这里的 groups 就是当前真正能跑的
 * provider，group.id 即 route。
 *
 * 为什么不继续以 `llm-pi-ai.providers`（settings/describe）为白名单：
 * 插件用自有 JSON 存储、不接 settings seam，`ctx.llm.registerAdapter(...)`
 * 注册完就能列模型，却永远不会写进那份配置。旧口径会把它们整个筛掉 ——
 * 表现是「同一个插件在 DSH 里能选，在员工向导下拉里找不到」。
 *
 * 判据完全来自内核注册表，**不含任何插件名 / 模型名 / 厂商名**：以后新装、
 * 升级、卸载任何 provider 插件，或上游换模型，下拉自动跟随，无需改前端。
 * describe 仍保留两个作用：给已声明 route 补显示名 / 点名的模型清单，
 * 以及兜底「已声明但当前列不出模型」的 route（避免端点暂时不通时下拉空掉）。
 * 代价与 DSH 相同：基座自带、没配凭据的 provider 也会出现，选中会报
 * `MISSING_CREDENTIAL`。
 *
 * 选型 id 空间：`${route}:${modelId}`，与 `session/modelCatalog` 的
 * `${groupId}:${modelId}` 同一个空间，员工已保存的 model 值不会因换数据源失效。
 *
 * 本文件是纯逻辑（无 React、无浏览器 API、零 runtime 依赖），可脱离 UI 直接断言。
 */

/**
 * LLM provider 命名空间的 id。
 *
 * ⚠️ 与 `dasep-component/src/chat-view/services/types.ts` 的 `SETTINGS_NS.llm`
 * **同值** —— 那边是 component 自己的常量，本层（契约层）不能反向依赖 component，
 * 故在此另立真源。改这个值必须两处一起改。
 */
export const SETTINGS_NS_LLM = 'llm-pi-ai'

/** `settings/describe` 的线格式（最小子集：本模块只关心命名空间与生效值）。 */
export interface SettingsDescribeWire {
  readonly namespaces: readonly {
    readonly ns: string
    /** 当前生效值（已 redactSecrets）。 */
    readonly value: Record<string, unknown>
  }[]
}

/** `session/modelCatalog` 的线格式（最小子集：分组 id / 名 / 模型清单）。 */
export interface ModelCatalogGroupsWire {
  readonly groups: readonly {
    readonly id: string
    readonly name: string
    readonly models: readonly { readonly id: string; readonly name?: string }[]
  }[]
}

type CatalogGroup = ModelCatalogGroupsWire['groups'][number]

/** 一条 LLM 选项。 */
export interface ConfiguredLlmOption {
  /** 选型值：`${route}:${modelId}`。 */
  readonly key: string
  /** 模型展示名（不含供应商后缀；分组下拉里作为 option 文本）。 */
  readonly model: string
  /** 完整展示名：`模型名（供应商名）`（无分组上下文时用）。 */
  readonly label: string
  /** 供应商（route）展示名，便于调用方作 optgroup 抬头或标注。 */
  readonly provider: string
}

/** route 档案（vendor `PiAiProviderProfile` 的展示子集）。 */
interface LlmRouteProfile {
  displayName?: string
  models?: readonly { id: string; name?: string }[]
}

/**
 * 把 `session/modelCatalog` + `settings/describe` 投影成模型下拉选项。
 *
 * @param describe - `settings/describe` 的结果（补显示名 / 点名清单 / 兜底）。
 * @param catalog - `session/modelCatalog` 的结果（模型池真源；缺省时只剩已声明 route）。
 */
export function buildConfiguredLlmOptions(
  describe: SettingsDescribeWire,
  catalog?: ModelCatalogGroupsWire | null,
): ConfiguredLlmOption[] {
  const llmNs = describe.namespaces.find((n) => n.ns === SETTINGS_NS_LLM)
  const declared = (llmNs?.value.providers ?? {}) as Record<string, LlmRouteProfile>
  const groups = catalog?.groups ?? []
  const groupById = new Map(groups.map((g) => [g.id, g]))

  const out: ConfiguredLlmOption[] = []
  const seen = new Set<string>()
  const push = (route: string, profile: LlmRouteProfile | undefined, group?: CatalogGroup): void => {
    const name = profile?.displayName?.trim() || group?.name || route
    // route 自己点名了模型清单就以配置为准；没点名才用 catalog 同 id 分组兜底
    const models =
      profile?.models !== undefined && profile.models.length > 0 ? profile.models : (group?.models ?? [])
    for (const m of models) {
      const key = `${route}:${m.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const model = m.name?.trim() || m.id
      out.push({ key, model, label: `${model}（${name}）`, provider: name })
    }
  }

  // ① 内核目录：能列出模型的 provider 全量放行（含插件动态注册、未写 settings 的）。
  for (const group of groups) push(group.id, declared[group.id], group)
  // ② 已声明但目录里没有分组的 route：保留旧行为，用配置里点名的模型清单。
  for (const [route, profile] of Object.entries(declared)) {
    if (groupById.has(route)) continue
    push(route, profile)
  }
  return out
}
