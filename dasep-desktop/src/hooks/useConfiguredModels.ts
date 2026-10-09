/**
 * useConfiguredModels —— 设置页「个人自定义模型」的数据源：三类模型直连 DSH 存储。
 *
 * 唯一读取入口是 `settings/describe`（DSH「设置 → 模型」官方页的同款通道），
 * 一次拿到模型的**真实存储值**：
 * - LLM（主模型）      ← 命名空间 `llm-pi-ai` 的 `providers`（DSH 原生 pi-ai provider 档案，
 *                         聊天窗模型选择器同源）；
 * - Embedding / Rerank ← 命名空间 `dasep-models` 的 `models`（dasep 自建，见
 *                         dasep-desktop/host/dasep-models.ts），按 `kind` 分流。
 *
 * 两个出口，口径不同，别混用：
 * - `providers`（「已配置的模型」列表）：**只含配置里真实存在的条目**。DSH 内置适配器自带的
 *   模型（如 `llm-deepseek` 的 `DEFAULT_MODELS`）写在代码里、用户删改不了，因此**不**进列表
 *   —— 见 `configuredModels.model.ts` 的 `buildProviders`。
 * - `pools`（三个能力下拉框）：内置 catalog ∪ 已配置，因为「可选」需要能选到内置模型。
 *
 * 投影规则在 `components/setting/configuredModels.model.ts`（纯逻辑，可脱机验证）；
 * 本文件只负责取数、写入与 React 状态。
 *
 * 写入：读—改—写整个列表后经 settings/update|replace 落库；settings 的写入是 live 的
 * （applies=live，落盘即时、不需要重启 DSH）。
 *
 * 端点与类型都收口在 `src/dsh/client.ts` / `types.ts`，本文件不新增 RPC。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createRpcClient, type RpcClient } from '../dsh/client.ts'
import { SETTINGS_NS, type DasepModelEntry, type SettingsDescribeValue, type SettingsJsonValue } from '../dsh/types.ts'
import {
  buildPools,
  buildProviders,
  dasepModelId,
  derivedApiKeyEnv,
  type LlmRouteProfile,
} from '../components/setting/configuredModels.model.ts'
import type { ModelCapability, SettingModel, SettingProvider } from '../components/setting/modelCatalog'
import type { CustomModelDraft } from '../components/setting/AddModelDialog'

const client: RpcClient = createRpcClient()

export interface ConfiguredModelsApi {
  /** 「已配置的模型」列表：只含配置里真实存在的条目，可编辑 / 可删除。 */
  providers: SettingProvider[]
  /** 三个能力下拉框的可选池（内置 ∪ 已配置）。 */
  pools: Record<ModelCapability, SettingModel[]>
  status: 'loading' | 'ready' | 'error'
  error: string | null
  /** 写操作进行中（用于禁用按钮）。 */
  busy: boolean
  reload: () => void
  /** 新增 / 编辑一条模型（editId 为 null 表示新增）。写入 DSH 存储后自动重载。 */
  saveModel: (draft: CustomModelDraft, editId: string | null) => Promise<void>
  /** 删除一条已配置模型。 */
  deleteModel: (modelId: string) => Promise<void>
}

const EMPTY_POOLS: Record<ModelCapability, SettingModel[]> = { llm: [], embedding: [], rerank: [] }

export function useConfiguredModels(): ConfiguredModelsApi {
  const [providers, setProviders] = useState<SettingProvider[]>([])
  const [pools, setPools] = useState<Record<ModelCapability, SettingModel[]>>(EMPTY_POOLS)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)

  const load = useCallback(async () => {
    setStatus('loading')
    setError(null)
    try {
      const [describe, catalog] = await Promise.all([
        client.describeSettings(),
        client.modelCatalog().catch(() => null),
      ])
      if (!alive.current) return
      setProviders(buildProviders(describe, catalog))
      setPools(buildPools(describe, catalog))
      setStatus('ready')
    } catch (reason) {
      if (!alive.current) return
      setError(reason instanceof Error ? reason.message : String(reason))
      setStatus('error')
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void load()
    return () => {
      alive.current = false
    }
  }, [load])

  const reload = useCallback(() => {
    void load()
  }, [load])

  const saveModel = useCallback(
    async (draft: CustomModelDraft, editId: string | null) => {
      setBusy(true)
      setError(null)
      try {
        const describe = await client.describeSettings()
        if (draft.cap === 'llm') await writeLlmModel(describe, draft, editId)
        else await writeDasepModel(describe, draft, editId)
        await load()
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason))
        throw reason
      } finally {
        setBusy(false)
      }
    },
    [load],
  )

  const deleteModel = useCallback(
    async (modelId: string) => {
      setBusy(true)
      setError(null)
      try {
        const describe = await client.describeSettings()
        if (modelId.startsWith('dasep:')) {
          const ns = describe.namespaces.find((n) => n.ns === SETTINGS_NS.dasepModels)
          const entries = [...((ns?.value.models ?? []) as DasepModelEntry[])]
          const kept = entries.filter((e) => dasepModelId(e) !== modelId)
          await client.replaceSettings(
            SETTINGS_NS.dasepModels,
            { models: kept } as unknown as Record<string, SettingsJsonValue>,
            ns?.revision,
          )
        } else {
          const ns = describe.namespaces.find((n) => n.ns === SETTINGS_NS.llm)
          const providersMap = { ...((ns?.value.providers ?? {}) as Record<string, LlmRouteProfile>) }
          const sep = modelId.indexOf(':')
          const route = modelId.slice(0, sep)
          const modelIdInRoute = modelId.slice(sep + 1)
          const current = providersMap[route]
          if (current !== undefined) {
            const kept = (current.models ?? []).filter((m) => m.id !== modelIdInRoute)
            // 模型删空后该 route 不再算「已配置」，一并移除（否则 llm-pi-ai 会留一个空路由）。
            if (kept.length === 0) delete providersMap[route]
            else providersMap[route] = { ...current, models: kept }
          }
          await client.replaceSettings(
            SETTINGS_NS.llm,
            { providers: providersMap } as unknown as Record<string, SettingsJsonValue>,
            ns?.revision,
          )
        }
        await load()
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason))
        throw reason
      } finally {
        setBusy(false)
      }
    },
    [load],
  )

  return { providers, pools, status, error, busy, reload, saveModel, deleteModel }
}

/** 写入 LLM：在 `llm-pi-ai.providers` 的目标 route 上加 / 改一条模型。 */
async function writeLlmModel(describe: SettingsDescribeValue, draft: CustomModelDraft, editId: string | null): Promise<void> {
  const ns = describe.namespaces.find((n) => n.ns === SETTINGS_NS.llm)
  const providersMap = { ...((ns?.value.providers ?? {}) as Record<string, LlmRouteProfile>) }
  const route = draft.providerId
  const current: LlmRouteProfile = providersMap[route] ?? {}
  const models = [...(current.models ?? [])]
  const nextModel = { id: draft.modelName, name: draft.modelName }

  if (editId !== null) {
    const sep = editId.indexOf(':')
    const oldId = editId.slice(sep + 1)
    const index = models.findIndex((m) => m.id === oldId)
    if (index >= 0) models[index] = { ...models[index], id: draft.modelName, name: draft.modelName }
    else models.push(nextModel)
  } else if (!models.some((m) => m.id === draft.modelName)) {
    models.push(nextModel)
  }

  // catalog 里没有的路由必须显式声明协议，否则 llm-pi-ai 的 assertServiceable 会拒收
  // （vendor llm-pi-ai/src/config.ts：只在 catalog 路由外做这一步，避免覆盖 catalog 自带协议）。
  const catalogRoutes = await client.listConfigurableProviders().catch(() => [])
  const known = new Set(catalogRoutes.map((p) => p.provider))
  const baseURL = draft.endpoint.trim()
  providersMap[route] = {
    ...current,
    displayName: current.displayName ?? draft.providerName,
    ...(current.baseURL === undefined && baseURL !== '' ? { baseURL } : {}),
    apiKeyEnv: current.apiKeyEnv ?? derivedApiKeyEnv(route),
    ...(current.api === undefined && !known.has(route) ? { api: 'openai-completions' } : {}),
    models,
  }

  await client.updateSettings(
    SETTINGS_NS.llm,
    { providers: providersMap } as unknown as Record<string, SettingsJsonValue>,
    ns?.revision,
  )
}

/** 写入 Embedding / Rerank：在 `dasep-models.models` 里加 / 改一条登记。 */
async function writeDasepModel(describe: SettingsDescribeValue, draft: CustomModelDraft, editId: string | null): Promise<void> {
  const ns = describe.namespaces.find((n) => n.ns === SETTINGS_NS.dasepModels)
  const entries = [...((ns?.value.models ?? []) as DasepModelEntry[])]
  const baseURL = draft.endpoint.trim()
  const next: DasepModelEntry = {
    kind: draft.cap === 'rerank' ? 'rerank' : 'embedding',
    name: draft.modelName,
    provider: draft.providerName.trim() || undefined,
    model: draft.modelName,
    ...(baseURL !== '' ? { baseURL } : {}),
  }
  const index = editId === null ? -1 : entries.findIndex((e) => dasepModelId(e) === editId)
  if (index >= 0) entries[index] = next
  else if (!entries.some((e) => dasepModelId(e) === dasepModelId(next))) entries.push(next)

  await client.replaceSettings(
    SETTINGS_NS.dasepModels,
    { models: entries } as unknown as Record<string, SettingsJsonValue>,
    ns?.revision,
  )
}
