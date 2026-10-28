/**
 * 设置页「个人自定义模型」的数据映射（纯逻辑，无 React、无浏览器 API）。
 *
 * 把 DSH 的 `settings/describe` + `session/modelCatalog` 投影成设置页需要的两块数据：
 *
 * 1. **「已配置的模型」列表**（{@link buildProviders}）—— 只投影**配置里真实存在**的条目：
 *    - LLM（主模型）      ← 命名空间 `llm-pi-ai` 的 `providers`（用户声明过的 pi-ai 路由）；
 *    - Embedding / Rerank ← 命名空间 `dasep-models` 的 `models`，按 `kind` 分流、按 provider 归组。
 *    **不**把 `session/modelCatalog` 里的内置 / 账号 provider 混进来：那些模型由 DSH 内置适配器
 *    （如 `llm-deepseek` 的 `DEFAULT_MODELS`）写在代码里，用户并不能删改，列进「已配置」名实不符。
 *
 * 2. **三个能力下拉框的可选池**（{@link buildPools}）—— 与列表**同一口径**，只含配置里真实存在的。
 *    DSH 内置 / 账号模型（`session/modelCatalog` 的 groups，如 `deepseek-official`）**两处都不进**：
 *    那是 DSH 应用自带的模型，既不是企业下发也不是用户自配，混进「个人自定义模型」就是噪音
 *    （用户没配过、也删不掉）。`catalog` 只用于给**已声明路由**补显示名 / 补模型清单。
 *
 * 3. **「企业模型」tab 的当前企业统管模型**（{@link buildOrgModels}）—— 只取**云端那一支**
 *    （LLM 看 `apiKeyEnv` 的云端标记串；Embedding / Rerank 看 `source === 'cloud'`）。
 *    企业没下发就是 `null`，由页面显示空态；**不编造默认值**。
 *
 * 之所以独立成文件：映射规则要能脱离浏览器直接跑（见
 * `.workbuddy/verify-configured-models.mjs`，用真机数据断言），
 * `hooks/useConfiguredModels.ts` 只负责取数、写入与 React 状态。
 */

import { SETTINGS_NS, isCloudManagedRef } from '@dasep-ai/component/src/chat-view/services/types.ts'
import type {
  CredentialInfo, DasepModelEntry, ModelProviderGroup, ModelSource,
  SettingsDescribeValue, SettingsNamespaceView,
} from '@dasep-ai/component/src/chat-view/services/types.ts'
import { getPath, hasPath } from '@dasep-ai/component/src/chat-view/services/modelProfile.ts'
import type {
  ModelCapability,
  ModelKind,
  OrgModelView,
  OrgModels,
  SettingModel,
  SettingProvider,
} from './modelCatalog'

/** provider 头像底色（按 id 稳定取色，避免每次渲染跳动）。 */
const PALETTE = ['#4d6bfe', '#10a37f', '#d97757', '#3b5bdb', '#0ea5e9', '#a78bfa', '#f59e0b', '#ec4899']

function colorFor(id: string): string {
  let hash = 0
  for (const ch of id) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0
  return PALETTE[hash % PALETTE.length]
}

function initialFor(name: string): string {
  const text = name.trim()
  return text === '' ? '?' : text.slice(0, 1).toUpperCase()
}

/**
 * llm-pi-ai 的 provider 档案（只取展示与增删模型用到的字段）。
 *
 * 字段名与 vendor `PiAiProviderProfile` 对齐：`models` 里的一条只保证有 `id`，其余可选
 * （原生 `PiAiModelProfile` 同上）。**`models` 一旦出现就是「替换该 route 的目录」**，
 * 见 vendor llm-pi-ai/src/config.ts 的注释 —— 所以写入时必须写完整清单，不能只写新增那一条。
 */
export interface LlmRouteProfile {
  displayName?: string
  baseURL?: string
  api?: string
  apiKeyEnv?: string
  /**
   * route 级默认推理档位 —— 目录派生的 `reasoning.defaultEffort` 就是它
   * （vendor `llm-pi-ai/src/adapter.ts`：`options.reasoningEffort ?? profile.reasoning`）。
   *
   * ⚠️ 只有在模型**真的声明了** `reasoningEfforts` 时它才是个合法值；模型没声明推理
   * 档位时读到的 defaultEffort 一律视为「不支持」，不拿来下发。
   */
  reasoning?: string
  models?: LlmModelProfile[]
}

/** 一条 pi-ai 模型档案（vendor `PiAiModelProfile` 的展示子集）。 */
export interface LlmModelProfile {
  id: string
  name?: string
  description?: string
  contextWindow?: number
  maxTokens?: number
  /**
   * 该模型接受的输入模态（`text` / `image`）。
   *
   * **未声明即 `undefined`** —— 读不到配置就是「不知道」，不替它编一个默认值
   * （vendor 对缺席的处理是沿用目录/route 默认，那是 vendor 的事，不是我们猜的）。
   */
  input?: string[]
  /**
   * 该模型支持的推理强度档位：档位名（`off/minimal/low/medium/high/xhigh/max`）
   * → 该档在线上的 wire 拼写。
   *
   * - `false` = **明确不支持**推理（pi-ai 用它把推理能力从目录模型上摘掉）；
   * - `undefined`（缺席）= **没读到配置 → 按不支持处理**，绝不当它支持、也绝不
   *   拿 `defaultEffort` 兜底（vendor `resolveCallWithInfo` 对「传了 effort 但模型
   *   不支持」是硬抛 `UNSUPPORTED_REASONING_EFFORT`，整轮直接失败）。
   */
  reasoningEfforts?: false | Record<string, string>
}

/** `dasep-models` 条目的稳定 id（编辑 / 删除定位与下拉框取值共用）。 */
export function dasepModelId(entry: DasepModelEntry): string {
  return `dasep:${entry.kind}:${entry.provider ?? 'custom'}:${entry.model ?? entry.name}`
}

/** LLM 模型在 UI 上的 id：`<route>:<modelId>`。 */
export function llmModelId(route: string, modelId: string): string {
  return `${route}:${modelId}`
}

/**
 * 从一条模型档案里取「能力字段」——**读不到就是 undefined，一个都不编**。
 *
 * 关键在 `defaultEffort`：它只在模型**真的声明了**推理档位时才带出去。
 * 模型没声明 `reasoningEfforts`（或显式 `false`）时，即便 route 级写了 `reasoning`，
 * 那也是个「模型不认的值」——带出去会被 vendor 硬抛 `UNSUPPORTED_REASONING_EFFORT`
 * （`llm/src/index.ts#resolveCallWithInfo`），整轮对话直接失败。
 *
 * 用户口径：**没有获取到支持，就认为不支持**；不拿 defaultEffort 兜底。
 * @param model - 模型档案条目；`undefined` 表示连模型都没读到。
 * @param routeReasoning - route 级默认档位（目录里 `reasoning.defaultEffort` 的来源）。
 * @returns 可直接展开进 `OrgModelView` 的能力字段。
 */
export function capabilityFields(
  model: LlmModelProfile | undefined,
  routeReasoning: string | undefined,
): Pick<OrgModelView, 'contextWindow' | 'maxTokens' | 'input' | 'reasoningEfforts' | 'defaultEffort'> {
  if (model === undefined) return {}
  const efforts = model.reasoningEfforts
  // 只有「档位字典非空」才算真的支持推理（false / 空字典 / 缺席一律按不支持）。
  const supportsReasoning =
    efforts !== undefined && efforts !== false && Object.keys(efforts).length > 0
  return {
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
    ...(model.input === undefined ? {} : { input: model.input }),
    ...(efforts === undefined ? {} : { reasoningEfforts: efforts }),
    ...(supportsReasoning && routeReasoning !== undefined ? { defaultEffort: routeReasoning } : {}),
  }
}

function joinNote(parts: (string | number | undefined)[]): string {
  return parts.filter((p): p is string | number => p !== undefined && p !== '').join(' · ')
}

/**
 * 一条已声明的 pi-ai route 的来源判定。
 *
 * LLM 不看 `dasep-models` 的 `source`（那边没有 LLM 条目），而是看 `apiKeyEnv`：
 * 云端统管的 route 写的是 `cloudKeyMarker()` 产出的标记串，用户自配的是
 * `<ROUTE>_API_KEY`（见 `deriveKeyRef`）。两者命名空间不相交，故判据可靠。
 */
function sourceOfRoute(profile: LlmRouteProfile): ModelSource {
  return isCloudManagedRef(profile.apiKeyEnv) ? 'cloud' : 'local'
}

/** 一条已声明的 pi-ai route → 设置页卡片。`group` 用于补齐未显式列出模型的 route。 */
function providerFromRoute(
  route: string,
  profile: LlmRouteProfile,
  llmNs: SettingsNamespaceView | undefined,
  group: ModelProviderGroup | undefined,
  credentials: Record<string, CredentialInfo>,
): SettingProvider {
  const declared = profile.models !== undefined && profile.models.length > 0 ? profile.models : (group?.models ?? [])
  const baseURL = typeof profile.baseURL === 'string' && profile.baseURL !== '' ? profile.baseURL : undefined
  const local = baseURL !== undefined
  const name = profile.displayName?.trim() || group?.name || route
  const kind: ModelKind = local ? 'local' : 'cloud'
  const source = sourceOfRoute(profile)
  // DSH 原生页的 removable：只有「用户层写了这个 route、基座层没写」才归本页管
  // （vendor client/ui-settings-models/src/client/store.ts 的 `removable`）。
  // 企业统管的 route 也不给删：删了下次下发还会回来，且不该由成员改。
  const removable = source !== 'cloud'
    && hasPath(llmNs?.user, ['providers', route])
    && !hasPath(llmNs?.base, ['providers', route])
  // 档案没点名的引用（provider 自带认证链）不欠 Key；点了名而凭证库里没有才提示「缺 Key」。
  const ref = typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv !== '' ? profile.apiKeyEnv : undefined
  const keyMissing = ref !== undefined && credentials[ref]?.configured !== true
  return {
    id: route,
    name,
    initial: initialFor(name),
    color: colorFor(route),
    kind,
    source,
    // 企业统管的 route 只读：删了下次拉取还会回来，且不该由成员改（企业模型 tab 是它的正位）。
    ...(source === 'cloud' ? { locked: true } : {}),
    status: local ? baseURL : source === 'cloud' ? '企业统管' : '已配置',
    ...(baseURL !== undefined ? { endpoint: baseURL } : {}),
    ...(ref !== undefined && credentials[ref]?.configured === true ? { keyConfigured: true } : {}),
    models: declared.map((m) => ({
      id: llmModelId(route, m.id),
      name: m.name?.trim() || m.id,
      note: joinNote([m.id, m.description]),
      kind,
      cap: 'llm',
      source,
      removable,
      keyMissing,
    })),
  }
}

/** `dasep-models` 的登记条目 → 设置页卡片（按 provider 归组）。 */
function providersFromDasepEntries(
  entries: readonly DasepModelEntry[],
  dasepNs: SettingsNamespaceView | undefined,
  credentials: Record<string, CredentialInfo>,
): SettingProvider[] {
  // 用户层实际写下的那些条目 id —— 与 DSH 的 removable 同义：写了才归本页管。
  const userEntries = getPath(dasepNs?.user, ['models'])
  const userOwned = new Set(
    (Array.isArray(userEntries) ? userEntries : []).map((e) => dasepModelId(e as DasepModelEntry)),
  )
  const grouped = new Map<string, DasepModelEntry[]>()
  for (const entry of entries) {
    const key = entry.provider?.trim() || '自定义'
    const list = grouped.get(key)
    if (list === undefined) grouped.set(key, [entry])
    else list.push(entry)
  }
  return [...grouped.entries()].map(([providerName, list]) => {
    const endpoint = list.map((e) => e.baseURL).find((u): u is string => typeof u === 'string' && u !== '')
    const kind: ModelKind = endpoint !== undefined ? 'local' : 'cloud'
    // 整组都是云端下发才算「企业统管」：混合组（同名 provider 下既有云又有自配）保持可编辑，
    // 免得用户改不了自己那条。逐条的来源看 model.source（buildOrgModels 用的是它）。
    const source: ModelSource = list.every((e) => e.source === 'cloud') ? 'cloud' : 'local'
    const anyKey = list.some((e) => {
      const ref = typeof e.apiKeyEnv === 'string' && e.apiKeyEnv !== '' ? e.apiKeyEnv : undefined
      return ref !== undefined && credentials[ref]?.configured === true
    })
    return {
      id: `dasep:${providerName}`,
      name: providerName,
      initial: initialFor(providerName),
      color: colorFor(providerName),
      kind,
      source,
      ...(source === 'cloud' ? { locked: true } : {}),
      ...(anyKey ? { keyConfigured: true } : {}),
      ...(endpoint !== undefined ? { status: endpoint, endpoint } : { status: source === 'cloud' ? '企业统管' : '已配置' }),
      models: list.map((e) => {
        const id = dasepModelId(e)
        const entrySource: ModelSource = e.source === 'cloud' ? 'cloud' : 'local'
        const ref = typeof e.apiKeyEnv === 'string' && e.apiKeyEnv !== '' ? e.apiKeyEnv : undefined
        return {
          id,
          name: e.name,
          note: joinNote([e.model, e.baseURL, e.dimensions !== undefined ? `${String(e.dimensions)} 维` : undefined]),
          kind,
          cap: e.kind,
          source: entrySource,
          removable: entrySource !== 'cloud' && userOwned.has(id),
          keyMissing: ref !== undefined && credentials[ref]?.configured !== true,
        }
      }),
    }
  })
}

/**
 * 「已配置的模型」列表：只含**配置里真实存在**的条目。
 *
 * `llm-pi-ai.providers` 里声明过的路由 + `dasep-models.models` 里登记过的模型；
 * `catalog` 只用来给已声明的路由补显示名 / 补它没显式列出的模型，**不新增** provider
 * —— 否则 DSH 内置适配器自带的模型（代码里的 `DEFAULT_MODELS`）会混进列表，
 * 而那些用户既没配过、也删不掉。
 *
 * `credentials` 是 `credentials/describe` 的结果：只用来标「缺 Key」（口径同原生页的
 * `providerUsable` —— 档案没点名引用的路由不欠 Key）。省略时不标。
 *
 * @param describe - `settings/describe` 的结果。
 * @param catalog - `session/modelCatalog`（可选，仅用于补全已声明路由的展示信息）。
 * @param credentials - `credentials/describe` 的结果（可选，用于「缺 Key」标记）。
 * @returns 仅含用户自己配置的 provider 分组。
 */
export function buildProviders(
  describe: SettingsDescribeValue,
  catalog?: { groups: readonly ModelProviderGroup[] } | null,
  credentials?: Record<string, CredentialInfo> | null,
): SettingProvider[] {
  const creds = credentials ?? {}
  const out: SettingProvider[] = []

  const llmNs = describe.namespaces.find((n) => n.ns === SETTINGS_NS.llm)
  const declared = (llmNs?.value.providers ?? {}) as Record<string, LlmRouteProfile>
  const groupById = new Map((catalog?.groups ?? []).map((g) => [g.id, g]))
  for (const [route, profile] of Object.entries(declared)) {
    out.push(providerFromRoute(route, profile, llmNs, groupById.get(route), creds))
  }

  const dasepNs = describe.namespaces.find((n) => n.ns === SETTINGS_NS.dasepModels)
  out.push(...providersFromDasepEntries((dasepNs?.value.models ?? []) as DasepModelEntry[], dasepNs, creds))

  return out
}

/** 某能力下可选的模型池（三个下拉框专用）。按模型 id 去重，先出现的优先。 */
export function poolFor(providers: readonly SettingProvider[], cap: ModelCapability): SettingModel[] {
  const seen = new Set<string>()
  const out: SettingModel[] = []
  for (const model of providers.flatMap((p) => p.models)) {
    if ((model.cap ?? 'llm') !== cap || seen.has(model.id)) continue
    seen.add(model.id)
    out.push(model)
  }
  return out
}

/**
 * 三个下拉框的可选池：与「已配置的模型」列表**同一口径**（只含配置里真实存在的）。
 *
 * 早先这里是「内置 catalog ∪ 已配置」，结果是没配任何模型时，主模型下拉里也会列出
 * DSH 自带的两条 DeepSeek（`deepseek-official`）—— 用户既没配过、也删不掉，纯噪音。
 * 现在只放配置条目：企业没下发、用户也没配时下拉框就是空的，页面如实显示
 * 「跟随公司模型（企业未下发）」+「该能力暂无模型…」，而不是拿别人的模型充数。
 *
 * `catalog` 仍要传下去：{@link buildProviders} 用它给**已声明路由**补显示名与模型清单
 * （路由在 catalog 里、但配置没显式列 models 时，靠它兜底）。
 */
export function buildPools(
  describe: SettingsDescribeValue,
  catalog: { groups: readonly ModelProviderGroup[] } | null,
  credentials?: Record<string, CredentialInfo> | null,
): Record<ModelCapability, SettingModel[]> {
  const groups = buildProviders(describe, catalog, credentials)
  return {
    llm: poolFor(groups, 'llm'),
    embedding: poolFor(groups, 'embedding'),
    rerank: poolFor(groups, 'rerank'),
  }
}

/**
 * 「企业模型」tab 的数据：三类能力各自当前生效的**企业统管**模型。
 *
 * 口径（与 `buildProviders` 一样是「配置里真实存在的」，但只取云端那一支）：
 *  - LLM：`llm-pi-ai.providers` 里 `apiKeyEnv` 命中云端标记串的 route（`isCloudManagedRef`）。
 *    这类 route 由云端下发写入，是**企业统管**；用户自配的 route 不带该前缀，不进来。
 *  - Embedding / Rerank：`dasep-models.models` 里 `source === 'cloud'` 的条目。
 *
 * 三类都没有 → 全 `null`，配置面显示空态。**不编造默认值**（早先这里读的是 mock 的
 * `orgDefaults`，无论企业有没有下发都显示一台机器上并不存在的模型）。
 */
export function buildOrgModels(describe: SettingsDescribeValue): OrgModels {
  const out: OrgModels = { llm: null, embedding: null, rerank: null }

  const llmNs = describe.namespaces.find((n) => n.ns === SETTINGS_NS.llm)
  const declared = (llmNs?.value.providers ?? {}) as Record<string, LlmRouteProfile>
  for (const [route, profile] of Object.entries(declared)) {
    if (!isCloudManagedRef(profile.apiKeyEnv)) continue
    const providerName = profile.displayName?.trim() || route
    // 云端 route 的档案一定显式列了模型（云端投影固定写 `models: [{ id: profile.model }]`，
    // 见 dasep-model-router/src/utils/project.ts），所以这里取首个即企业下发的那条。
    const model = profile.models?.[0]
    out.llm = {
      cap: 'llm',
      // 与下拉池同一 id 空间（`<route>:<modelId>`），否则 config.yml 里记的云端选择对不上池子。
      // 取不到模型清单时留空串，由调用方判「标识不明」而不是硬写一个假 id。
      id: model === undefined ? '' : llmModelId(route, model.id),
      name: model?.name?.trim() || model?.id || providerName,
      provider: providerName,
      initial: initialFor(providerName),
      color: colorFor(route),
      // 云端下发的模型同样带能力字段（读不到就不带，绝不编默认值）。
      ...capabilityFields(model, profile.reasoning),
    }
    break
  }

  const dasepNs = describe.namespaces.find((n) => n.ns === SETTINGS_NS.dasepModels)
  for (const entry of (dasepNs?.value.models ?? []) as DasepModelEntry[]) {
    if (entry.source !== 'cloud') continue
    const cap = entry.kind
    if (out[cap] !== null) continue
    const providerName = entry.provider?.trim() || '企业统管'
    out[cap] = {
      cap,
      // 与下拉池同一 id 空间（`dasepModelId`）。
      id: dasepModelId(entry),
      name: entry.name,
      provider: providerName,
      initial: initialFor(providerName),
      color: colorFor(providerName),
    }
  }

  return out
}
