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
 * 2. **三个能力下拉框的可选池**（{@link buildPools}）—— 内置 catalog ∪ 上面的已配置条目。
 *    下拉框是「你可以选什么」，所以内置模型要在；列表是「你配了什么」，所以不在。
 *
 * 之所以独立成文件：映射规则要能脱离浏览器直接跑（见
 * `.workbuddy/verify-configured-models.mjs`，用真机数据断言），
 * `hooks/useConfiguredModels.ts` 只负责取数、写入与 React 状态。
 */

import { SETTINGS_NS } from '../../dsh/types.ts'
import type { DasepModelEntry, ModelProviderGroup, SettingsDescribeValue } from '../../dsh/types.ts'
import type { ModelCapability, ModelKind, SettingModel, SettingProvider } from './modelCatalog'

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

/** llm-pi-ai 的 provider 档案（这里只取展示与增删模型用到的字段）。 */
export interface LlmRouteProfile {
  displayName?: string
  baseURL?: string
  api?: string
  apiKeyEnv?: string
  models?: { id: string; name?: string; description?: string }[]
}

/** `dasep-models` 条目的稳定 id（编辑 / 删除定位与下拉框取值共用）。 */
export function dasepModelId(entry: DasepModelEntry): string {
  return `dasep:${entry.kind}:${entry.provider ?? 'custom'}:${entry.model ?? entry.name}`
}

/** LLM 模型在 UI 上的 id：`<route>:<modelId>`。 */
export function llmModelId(route: string, modelId: string): string {
  return `${route}:${modelId}`
}

/** 由 provider id 派生凭证引用名（与 DSH 官方页约定一致：`<ROUTE>_API_KEY`）。 */
export function derivedApiKeyEnv(providerId: string): string {
  return `${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

function joinNote(parts: (string | number | undefined)[]): string {
  return parts.filter((p): p is string | number => p !== undefined && p !== '').join(' · ')
}

/** 一条已声明的 pi-ai route → 设置页卡片。`group` 用于补齐未显式列出模型的 route。 */
function providerFromRoute(route: string, profile: LlmRouteProfile, group?: ModelProviderGroup): SettingProvider {
  const declared = profile.models !== undefined && profile.models.length > 0 ? profile.models : (group?.models ?? [])
  const baseURL = typeof profile.baseURL === 'string' && profile.baseURL !== '' ? profile.baseURL : undefined
  const local = baseURL !== undefined
  const name = profile.displayName?.trim() || group?.name || route
  const kind: ModelKind = local ? 'local' : 'cloud'
  return {
    id: route,
    name,
    initial: initialFor(name),
    color: colorFor(route),
    kind,
    status: local ? baseURL : '已配置',
    ...(baseURL !== undefined ? { endpoint: baseURL } : {}),
    models: declared.map((m) => ({
      id: llmModelId(route, m.id),
      name: m.name?.trim() || m.id,
      note: joinNote([m.id, m.description]),
      kind,
      cap: 'llm',
    })),
  }
}

/** `session/modelCatalog` 里的内置 / 账号 provider：只进「可选模型池」，不进「已配置」列表。 */
function providerFromCatalogGroup(group: ModelProviderGroup): SettingProvider {
  return {
    id: group.id,
    name: group.name || group.id,
    initial: initialFor(group.name || group.id),
    color: colorFor(group.id),
    kind: 'cloud',
    status: '内置',
    locked: true,
    models: group.models.map((m) => ({
      id: llmModelId(group.id, m.id),
      name: m.name?.trim() || m.id,
      note: joinNote([m.id, m.description]),
      kind: 'cloud',
      cap: 'llm',
    })),
  }
}

/** `dasep-models` 的登记条目 → 设置页卡片（按 provider 归组）。 */
function providersFromDasepEntries(entries: readonly DasepModelEntry[]): SettingProvider[] {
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
    return {
      id: `dasep:${providerName}`,
      name: providerName,
      initial: initialFor(providerName),
      color: colorFor(providerName),
      kind,
      ...(endpoint !== undefined ? { status: endpoint, endpoint } : { status: '已配置' }),
      models: list.map((e) => ({
        id: dasepModelId(e),
        name: e.name,
        note: joinNote([e.model, e.baseURL, e.dimensions !== undefined ? `${String(e.dimensions)} 维` : undefined]),
        kind,
        cap: e.kind,
      })),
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
 * @param describe - `settings/describe` 的结果。
 * @param catalog - `session/modelCatalog`（可选，仅用于补全已声明路由的展示信息）。
 * @returns 仅含用户自己配置的 provider 分组。
 */
export function buildProviders(
  describe: SettingsDescribeValue,
  catalog?: { groups: readonly ModelProviderGroup[] } | null,
): SettingProvider[] {
  const out: SettingProvider[] = []

  const llmNs = describe.namespaces.find((n) => n.ns === SETTINGS_NS.llm)
  const declared = (llmNs?.value.providers ?? {}) as Record<string, LlmRouteProfile>
  const groupById = new Map((catalog?.groups ?? []).map((g) => [g.id, g]))
  for (const [route, profile] of Object.entries(declared)) {
    out.push(providerFromRoute(route, profile, groupById.get(route)))
  }

  const dasepNs = describe.namespaces.find((n) => n.ns === SETTINGS_NS.dasepModels)
  out.push(...providersFromDasepEntries((dasepNs?.value.models ?? []) as DasepModelEntry[]))

  return out
}

/** DSH 内置 / 账号 provider（`session/modelCatalog` 的 groups）：只作为下拉框的可选项。 */
export function catalogProviders(catalog: { groups: readonly ModelProviderGroup[] } | null): SettingProvider[] {
  return (catalog?.groups ?? []).map(providerFromCatalogGroup)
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
 * 三个下拉框的可选池 = DSH 内置 catalog（完整）∪ 已配置条目。
 *
 * 内置模型也要出现在这里：用户为「主模型」挑覆盖项时，得能选到 DeepSeek 自带的模型。
 * 同一模型既在 catalog 又在配置里时按 id 去重（catalog 在前，保留其规范名）。
 */
export function buildPools(
  describe: SettingsDescribeValue,
  catalog: { groups: readonly ModelProviderGroup[] } | null,
): Record<ModelCapability, SettingModel[]> {
  const groups = [...catalogProviders(catalog), ...buildProviders(describe, catalog)]
  return {
    llm: poolFor(groups, 'llm'),
    embedding: poolFor(groups, 'embedding'),
    rerank: poolFor(groups, 'rerank'),
  }
}
