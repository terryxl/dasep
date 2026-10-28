/**
 * 「用户已配置的 LLM」投影 —— 数字员工向导 / 运行设置弹窗的模型下拉真源。
 *
 * 口径：与「设置 → 模型与智能 → 已配置的模型」**完全一致** —— 只投影
 * `settings/describe` 里 `llm-pi-ai.providers` **真实声明过**的 route 及其 models。
 *
 * 为什么不能拿 `session/modelCatalog` 当数据源：那个目录包含 DSH 内置适配器自带的
 * provider（典型就是 `deepseek-official` 那两条 DeepSeek），它们写在代码里
 * （vendor `DEFAULT_MODELS`），用户既没配过、也删不掉。拿它当下拉池就会出现
 * 「员工模型下拉里躺着两个我从没创建过的 DSH 默认模型」—— 那是噪音，不是可选项。
 *
 * `modelCatalog` 仍要读，但只作**补全**：给「配置里声明了 route、却没显式列 models」
 * 的那一类补模型清单与显示名。它**绝不新增** route，否则又回到上面的问题。
 *
 * 选型 id 空间：`${route}:${modelId}`，与 `session/modelCatalog` 的
 * `${groupId}:${modelId}` **同一个空间**（catalog 的 group.id 就是 route），
 * 因此员工已保存的 model 值不会因换数据源而失效。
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

/** 一条 LLM 选项。 */
export interface ConfiguredLlmOption {
  /** 选型值：`${route}:${modelId}`。 */
  readonly key: string
  /** 展示名：`模型名（供应商名）`。 */
  readonly label: string
  /** 供应商（route）展示名，便于调用方分组或标注。 */
  readonly provider: string
}

/** route 档案（vendor `PiAiProviderProfile` 的展示子集）。 */
interface LlmRouteProfile {
  displayName?: string
  models?: readonly { id: string; name?: string }[]
}

/**
 * 把 `settings/describe` + `session/modelCatalog` 投影成「已配置的 LLM」选项。
 *
 * @param describe - `settings/describe` 的结果（真源）。
 * @param catalog - `session/modelCatalog`（可选；仅用于补全已声明 route 的清单 / 显示名）。
 */
export function buildConfiguredLlmOptions(
  describe: SettingsDescribeWire,
  catalog?: ModelCatalogGroupsWire | null,
): ConfiguredLlmOption[] {
  const llmNs = describe.namespaces.find((n) => n.ns === SETTINGS_NS_LLM)
  const declared = (llmNs?.value.providers ?? {}) as Record<string, LlmRouteProfile>
  const groupById = new Map((catalog?.groups ?? []).map((g) => [g.id, g]))

  const out: ConfiguredLlmOption[] = []
  const seen = new Set<string>()
  for (const [route, profile] of Object.entries(declared)) {
    const group = groupById.get(route)
    const name = profile.displayName?.trim() || group?.name || route
    // route 自己点名了模型清单就以配置为准；没点名才用 catalog 同 id 分组兜底
    const models =
      profile.models !== undefined && profile.models.length > 0 ? profile.models : (group?.models ?? [])
    for (const m of models) {
      const key = `${route}:${m.id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ key, label: `${m.name?.trim() || m.id}（${name}）`, provider: name })
    }
  }
  return out
}
