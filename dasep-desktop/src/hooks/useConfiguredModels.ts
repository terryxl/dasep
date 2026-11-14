/**
 * useConfiguredModels —— 设置页「个人自定义模型」的数据源：三类模型直连 DSH 存储，
 * **写入路径与 DSH 原生「设置 → 模型」页逐条对齐**。
 *
 * ## 读取（与原生页同一批端点）
 * - `settings/describe`                 → 命名空间的**真实存储值**（含 `user` / `base` 两层）
 * - `session/modelCatalog`              → 仅用于给已声明路由补显示名 / 补模型清单（不新增 provider）
 * - `llm/listConfigurableProviders`     → pi-ai 目录里有哪些路由（决定 `api` / `baseURL` 要不要写）
 * - `credentials/describe`              → 批量查引用状态（**永不含明文**），用于「缺 Key」与占位提示
 *
 * 三类模型落点：
 * - LLM（主模型）      ← 命名空间 `llm-pi-ai` 的 `providers`（DSH 原生 pi-ai provider 档案，
 *                         聊天窗模型选择器同源）；
 * - Embedding / Rerank ← 命名空间 `dasep-models` 的 `models`（dasep 自建，见
 *                         dasep-desktop/host/dasep-models.ts），按 `kind` 分流。
 *
 * ## 写入（照搬原生页的存储语义，见 src/services/modelProfile.ts 的逐条对照）
 * 1. **一律走 `settings/mutate` 的 path ops**（原生页 `operations.writeSettings` 的唯一形态）：
 *    基准是**存储中的用户段**，只命名看得见的字段 —— 不是从一份部分可见的视图重建整段。
 * 2. **API Key 单独走 `credentials/set`**，引用名 `deriveKeyRef(route)` = `<ROUTE>_API_KEY`。
 *    Key 与档案分开存是 DSH 的既定分法：档案里只记引用名（`apiKeyEnv`），明文只进凭证库。
 * 3. **`apiKeyEnv` 只在「本来没有引用、且这次真的输入了 Key」时才写** —— 留空表示让 provider
 *    走它自带的认证链（原生 ProviderEditor / CustomProviderCard 同款判断）。
 * 4. **`models` 写了就是「替换该 route 的目录」**（vendor llm-pi-ai/src/config.ts），
 *    所以只写用户显式选中的行，绝不把整份目录抄进去。
 * 5. **catalog 里没有的 route 必须自报 `api`**，否则 `assertServiceable` 拒收；
 *    catalog 路由则不写 `api` / `baseURL`，交给目录自己供。
 * 6. **删除** = 先 `credentials/unset` 再 `settings/mutate` 的 `unset`（原生
 *    `removeProviderProfile` 的顺序：两步幂等，第二步失败时行还在、可重试），
 *    且回传 `undefined` revision（不设乐观锁围栏）。
 *
 * 投影规则在 `components/setting/configuredModels.model.ts`（纯逻辑，可脱机验证）；
 * 本文件只负责取数、写入与 React 状态。
 */

import {  useCallback, useEffect, useRef, useState } from 'react'
import { createRpcClient, type LlmConfigurableProvider, type RpcClient } from "@dasep-ai/component"
import { errorFields } from '@dasep-ai/component/src/chat-view/services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"
import {
  SETTINGS_NS,
  type CredentialInfo,
  type DasepModelEntry,
  type LlmDiscoveredModel,
  type SettingsDescribeValue,
  type SettingsNamespaceView,
} from '@dasep-ai/component/src/chat-view/services/types.ts'
import {
  DEFAULT_PROTOCOL,
  apiKeyFailure,
  asRecord,
  deriveDasepKeyRef,
  deriveKeyRef,
  getPath,
  isDasepManagedRef,
  managedCredentialRef,
  pathOps,
  profilePath,
  stringAt,
} from '@dasep-ai/component/src/chat-view/services/modelProfile.ts'
import {
  buildOrgModels,
  buildPools,
  buildProviders,
  dasepModelId,
  type LlmRouteProfile,
} from '../components/setting/configuredModels.model.ts'
import type { ModelCapability, OrgModels, SettingModel, SettingProvider } from '../components/setting/modelCatalog'
import type { CustomModelDraft } from '../components/setting/AddModelDialog'
import { invalidateModelCatalog } from '@dasep-ai/component/src/chat-view/hooks/useModelCatalog.ts'
import { describeSettingsCached, invalidateDescribeCache } from '@dasep-ai/component/src/chat-view/services/describeSettingsCache.ts'

const sharedClient: RpcClient = createRpcClient()

const log = getDefaultLogger('dasep-ui.configured-models')

/**
 * 一次「测试连接 / 拉取模型清单」的目标。
 * 与原生 `LlmModelDiscoveryRequest` 同形，外加能力类型（决定派发给哪个命名空间）。
 */
export interface ModelProbeTarget {
  /** 能力类型：`llm` → `llm-pi-ai`；其余 → `dasep-models`。 */
  cap: ModelCapability
  /** 正在编辑/测试的 route（编辑既有路由时给；适配器可据此直接作答、免网络往返）。 */
  route?: string
  /** 端点（表单当前显示的，允许是「已改未存」的值）。 */
  baseURL?: string
  /** 线协议。 */
  api?: string
  /** 仅用于这次探测的 Key（未存的草稿）；留空时由宿主按存储中的引用解析。 */
  apiKey?: string
}

/** 一次探测的结果。 */
export type ModelProbeResult =
  | { readonly kind: 'found'; readonly models: readonly LlmDiscoveredModel[] }
  | { readonly kind: 'refused'; readonly message: string }

export interface ConfiguredModelsApi {
  /** 「已配置的模型」列表：只含配置里真实存在的条目，可编辑 / 可删除。 */
  providers: SettingProvider[]
  /** 三个能力下拉框的可选池（与列表同口径：只含配置里真实存在的模型）。 */
  pools: Record<ModelCapability, SettingModel[]>
  /**
   * 「企业模型」tab 的当前企业统管模型（三类各一，无则 `null`）。
   * 与企业有没有下发同真同假 —— 不编造默认值。
   */
  orgModels: OrgModels
  /** pi-ai 目录里已有的 route id（catalog 路由）——决定要不要写 `api` / `baseURL`。 */
  catalogRoutes: readonly string[]
  /** 引用名 → 凭证状态（`credentials/describe` 的结果；供「缺 Key」与占位提示使用）。 */
  credentials: Record<string, CredentialInfo>
  status: 'loading' | 'ready' | 'error'
  error: string | null
  /** 写操作进行中（用于禁用按钮）。 */
  busy: boolean
  reload: () => void
  /** 新增 / 编辑一条模型（editId 为 null 表示新增）。写入 DSH 存储后自动重载。 */
  /**
   * 保存草稿（可多条：同一服务商多选模型时逐个落库，最后统一重载一次）。
   * `editId` 只作用在**第一条**上（弹窗里正在编辑的那条），其余按新增写入。
   */
  saveModel: (drafts: CustomModelDraft[], editId: string | null) => Promise<void>
  /**
   * 保存一条服务商的**模型清单**（列表里合并成一条之后的「编辑」）：勾选了什么就剩什么。
   */
  saveRoute: (drafts: CustomModelDraft[]) => Promise<void>
  /** 删除一条已配置模型。 */
  deleteModel: (modelId: string) => Promise<void>
  /** 测试连接 / 拉取模型清单（`llm/discoverModels`，宿主侧发起、不受浏览器同源限制）。 */
  testModel: (target: ModelProbeTarget) => Promise<ModelProbeResult>
}

const EMPTY_POOLS: Record<ModelCapability, SettingModel[]> = { llm: [], embedding: [], rerank: [] }
const EMPTY_ORG: OrgModels = { llm: null, embedding: null, rerank: null }

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/**
 * 给用户看的探测失败原因：剥掉 dsh RPC 客户端加的那层前缀。
 *
 * 客户端抛的是 `dsh rpc <endpoint>: <宿主原话>`（见 src/services/rpc.ts），直接展示会变成
 * 「dsh rpc llm/discoverModels: http://…/models answered 401; check the API key」——
 * 前缀对用户毫无意义，宿主那句话才是他要看的。
 */
function probeMessage(reason: unknown): string {
  const raw = messageOf(reason)
  const stripped = /^dsh rpc [^:]+: ([\s\S]*)$/.exec(raw)
  return stripped === null ? raw : stripped[1]
}

/** 一条 LLM 路由的档案路径。 */
function routePathOf(route: string): string[] {
  return profilePath(route)
}

/** 需要向 `credentials/describe` 查询的全部引用名（去重、去空）。 */
function refsToDescribe(describe: SettingsDescribeValue): string[] {
  const refs = new Set<string>()
  const llmNs = describe.namespaces.find((n) => n.ns === SETTINGS_NS.llm)
  for (const [route, profile] of Object.entries((llmNs?.value.providers ?? {}) as Record<string, LlmRouteProfile>)) {
    const named = stringAt(profile, ['apiKeyEnv'])
    refs.add(named ?? deriveKeyRef(route))
  }
  const dasepNs = describe.namespaces.find((n) => n.ns === SETTINGS_NS.dasepModels)
  const entries = (dasepNs?.value.models ?? []) as DasepModelEntry[]
  for (const entry of entries) {
    if (stringAt(entry, ['apiKeyEnv']) !== undefined) refs.add(entry.apiKeyEnv as string)
  }
  return [...refs]
}

export function useConfiguredModels(): ConfiguredModelsApi {
  const [providers, setProviders] = useState<SettingProvider[]>([])
  const [pools, setPools] = useState<Record<ModelCapability, SettingModel[]>>(EMPTY_POOLS)
  const [orgModels, setOrgModels] = useState<OrgModels>(EMPTY_ORG)
  const [catalogRoutes, setCatalogRoutes] = useState<readonly string[]>([])
  const [credentials, setCredentials] = useState<Record<string, CredentialInfo>>({})
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)

  const load = useCallback(async () => {
    setStatus('loading')
    setError(null)
    try {
      // 目录与可配置路由表是「补全展示 / 决定写什么」的旁证；取不到不该让整个页面失败。
      // describe 走全局缓存：本页与聊天窗模型目录共享同一份全量视图，60s 内只发一次。
      const [describe, catalog, configurable] = await Promise.all([
        describeSettingsCached(),
        sharedClient.modelCatalog().catch((e: unknown) => {
          log.warn('读取模型目录失败（降级为空）', { op: 'read', where: 'hooks/useConfiguredModels.ts#load', fields: errorFields(e) })
          return null
        }),
        sharedClient.listConfigurableProviders().catch((e: unknown): readonly LlmConfigurableProvider[] => {
          log.warn('读取可配置路由失败（降级为空）', { op: 'read', where: 'hooks/useConfiguredModels.ts#load', fields: errorFields(e) })
          return []
        }),
      ])
      // 凭证状态：一次批量 describe（原生页同样一次问完所有行引用的引用）。
      const refs = refsToDescribe(describe)
      const creds = refs.length === 0
        ? {}
        : await sharedClient.describeCredentials(refs).catch((): Record<string, CredentialInfo> => ({}))
      if (!alive.current) return
      setProviders(buildProviders(describe, catalog, creds))
      setPools(buildPools(describe, catalog, creds))
      setOrgModels(buildOrgModels(describe))
      setCatalogRoutes(configurable.map((p) => p.provider))
      setCredentials(creds)
      setStatus('ready')
    } catch (reason) {
      if (!alive.current) return
      setError(messageOf(reason))
      setStatus('error')
      log.warn('加载已配置模型失败', { op: 'read', where: 'hooks/useConfiguredModels.ts#load', fields: errorFields(reason) })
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
    async (drafts: CustomModelDraft[], editId: string | null) => {
      if (drafts.length === 0) return
      setBusy(true)
      setError(null)
      const failed: string[] = []
      try {
        for (const [index, draft] of drafts.entries()) {
          // `editId` 只作用于**第一条**（弹窗里正在编辑的那条，恒排第一）；
          // 其余是「顺手多勾的模型」，一律按新增写入，否则会反复覆盖同一个旧条目。
          const draftEditId = index === 0 ? editId : null
          // 每条都重取一次 describe（强制走网络）：上一条写完后 revision 变了，
          // 拿旧快照继续写会被宿主按「基线过期」拒绝（同一家服务商连加几个模型必踩）。
          // force=true 同时把最新视图写回全局缓存，循环结束后 load() 直接复用、不必再发。
          const describe = await describeSettingsCached(true)
          try {
            if (draft.cap === 'llm') await writeLlmModel(sharedClient, describe, draft, draftEditId, catalogRoutes)
            else await writeDasepModel(sharedClient, describe, draft, draftEditId)
          } catch (reason) {
            // 单条失败不中断其余：用户多选 5 个，不该因为最后一个重名就全丢
            failed.push(`${draft.modelName}（${messageOf(reason)}）`)
            log.error('保存模型失败', {
              op: draftEditId === null ? 'add' : 'update',
              where: 'hooks/useConfiguredModels.ts#saveModel',
              fields: { ...errorFields(reason), model: draft.modelName, route: draft.providerId },
            })
            continue
          }
          log.debug(draftEditId === null ? '添加模型' : '更新模型', {
            op: draftEditId === null ? 'add' : 'update',
            where: 'hooks/useConfiguredModels.ts#saveModel',
            fields: {
              providerId: draft.providerId,
              model: draft.modelName,
              cap: draft.cap,
              endpoint: draft.endpoint,
              apiKeyProvided: Boolean(draft.apiKey),
            },
          })
        }
        // 对话页弹层的列表是「已声明路由 ∩ 内核目录」，刚加/改的路由要立刻可见
        invalidateModelCatalog()
        invalidateDescribeCache()
        await load()
        if (failed.length > 0) throw new Error(`部分模型未保存：${failed.join('；')}`)
      } catch (reason) {
        setError(messageOf(reason))
        throw reason
      } finally {
        setBusy(false)
      }
    },
    [load, catalogRoutes],
  )

  /**
   * 保存**一条路由的模型清单**（设置页把同一服务商合并成一条之后的「编辑」）。
   *
   * 语义与 {@link saveModel} 不同：这里的 drafts 就是「要保留的全部模型」，
   * 没勾的不再存在于这条路由里 —— 增、删、改一次写完，不需要逐条重取 revision。
   */
  const saveRoute = useCallback(
    async (drafts: CustomModelDraft[]) => {
      const head = drafts[0]
      if (head === undefined) return
      setBusy(true)
      setError(null)
      try {
        // 强制走网络取最新 revision；写完后 again 强制重读，校对默认选择用的是写后真值。
        const describe = await describeSettingsCached(true)
        if (head.cap === 'llm') {
          await replaceLlmRouteModels(sharedClient, describe, head.providerId, drafts, catalogRoutes)
          // revision 已变，重新读一次再校对默认选择
          const afterWrite = await describeSettingsCached(true)
          await syncDefaultModel(
            sharedClient,
            afterWrite,
            head.providerId,
            drafts.map((draft) => draft.modelName),
          )
        } else {
          await replaceDasepRouteModels(sharedClient, describe, head.providerId, drafts)
        }
        log.debug('保存服务商模型清单', {
          op: 'update',
          where: 'hooks/useConfiguredModels.ts#saveRoute',
          fields: { route: head.providerId, cap: head.cap, count: drafts.length },
        })
        invalidateModelCatalog()
        invalidateDescribeCache()
        await load()
      } catch (reason) {
        setError(messageOf(reason))
        log.error('保存服务商模型清单失败', {
          op: 'update',
          where: 'hooks/useConfiguredModels.ts#saveRoute',
          fields: { ...errorFields(reason), route: head.providerId },
        })
        throw reason
      } finally {
        setBusy(false)
      }
    },
    [load, catalogRoutes],
  )

  const deleteModel = useCallback(
    async (modelId: string) => {
      setBusy(true)
      setError(null)
      try {
        // 强制走网络取最新 revision（删除也要带正确围栏，否则 settings/conflict）。
        const describe = await describeSettingsCached(true)
        const creds = await sharedClient.describeCredentials(refsToDescribe(describe)).catch((e: unknown): Record<string, CredentialInfo> => {
          log.warn('读取凭证状态失败（降级为空）', { op: 'read', where: 'hooks/useConfiguredModels.ts#deleteModel', fields: errorFields(e) })
          return {}
        })
        if (modelId.startsWith('dasep:')) await deleteDasepModel(sharedClient, describe, creds, modelId)
        else await deleteLlmModel(sharedClient, describe, creds, modelId)
        log.debug('删除模型', {
          op: 'remove',
          where: 'hooks/useConfiguredModels.ts#deleteModel',
          fields: { modelId },
        })
        invalidateModelCatalog()
        invalidateDescribeCache()
        await load()
      } catch (reason) {
        setError(messageOf(reason))
        log.error('删除模型失败', { op: 'remove', where: 'hooks/useConfiguredModels.ts#deleteModel', fields: errorFields(reason) })
        throw reason
      } finally {
        setBusy(false)
      }
    },
    [load],
  )

  const testModel = useCallback(async (target: ModelProbeTarget): Promise<ModelProbeResult> => {
    const ns = target.cap === 'llm' ? SETTINGS_NS.llm : SETTINGS_NS.dasepModels
    /**
     * 请求体 = 表单上真实看得见的东西 —— **不再对「目录路由」做削减**。
     *
     * 旧写法是「目录路由只报 `provider`，让适配器拿自带清单作答」（原生 ModelListEditor 对
     * catalogProvider 就是这么调的）。它默认了「目录里的路由一定有自带模型清单」——实测不成立：
     * `llm/listConfigurableProviders` 报出的 42 条里，相当一部分只有 provider 元数据、没有模型
     * 清单（`zhipu` / `openai` 之外的一大票，以及全部本地意向的路由），pi-ai 的发现实现会直接抛
     * `pi-ai ships no catalog for provider "zhipu", … set a baseURL`；而 baseURL 与用户刚输入的
     * Key 都被那条捷径丢掉了 → 用户看到的就是「测试连接永远失败，且看起来根本没拿 Key 去测」。
     *
     * 现在一律带上端点 / 协议 / 用户输入的 Key：
     * - 目录里**有**自带清单的路由仍会在 pi-ai 内部短路（不起网络请求，行为与原生页一致）；
     * - 目录里**没有**清单的路由这才真正发一次 `GET <baseURL>/models` —— 带 Key 或不带。
     * Key 只用于这一次探测，harness 不落库（落库走 `credentials/set`）。
     */
    const request = {
      ...(target.route === undefined ? {} : { provider: target.route }),
      ...(target.baseURL === undefined || target.baseURL === '' ? {} : { baseURL: target.baseURL }),
      // 自报协议的 route 必须带上协议，否则发现适配器不知道该怎么问端点。
      ...(target.cap === 'llm' ? { api: target.api ?? DEFAULT_PROTOCOL } : {}),
      ...(target.apiKey === undefined || target.apiKey === '' ? {} : { apiKey: target.apiKey }),
    }
    try {
      const models = await sharedClient.discoverModels(ns, request)
      log.debug('测试模型连接成功', {
        op: 'test',
        where: 'hooks/useConfiguredModels.ts#testModel',
        fields: { route: target.route ?? null, endpoint: target.baseURL ?? null, cap: target.cap, count: models.length },
      })
      return { kind: 'found', models }
    } catch (reason) {
      log.error('测试模型连接失败', { op: 'test', where: 'hooks/useConfiguredModels.ts#testModel', fields: errorFields(reason) })
      return { kind: 'refused', message: probeMessage(reason) }
    }
  }, [])

  return {
    providers, pools, orgModels, catalogRoutes, credentials,
    status, error, busy, reload, saveModel, saveRoute, deleteModel, testModel,
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * 写入
 * ──────────────────────────────────────────────────────────────────────────── */

/** 取命名空间视图；缺了就是 profile 没挂该插件，直接报出来而不是静默什么都不做。 */
function namespaceOf(describe: SettingsDescribeValue, ns: string): SettingsNamespaceView {
  const found = describe.namespaces.find((n) => n.ns === ns)
  if (found === undefined) {
    throw new Error(`DSH 未挂载 "${ns}" 命名空间（profile 缺少对应插件条目）`)
  }
  return found
}

/** 登录 Key 的字段级校验；不过就抛（与弹窗的按钮禁用同一套规则）。 */
function requireValidKey(draft: CustomModelDraft): string {
  const value = draft.apiKey?.trim() ?? ''
  if (value.length === 0) return ''
  const failure = apiKeyFailure(value)
  if (failure !== undefined) {
    throw new Error(failure === 'keyBlank' ? 'API Key 只有空白字符' : 'API Key 含非法字符（须为可打印 ASCII、不含空格）')
  }
  return value
}

/**
 * 校对 DSH 的全局默认模型：默认选择指着这条路由、但那个模型已经被删掉时，
 * 改成这条路由保留下来的第一个模型。
 *
 * 不做这一步的后果是具体的：`session/selectModel` 先过 `modelAvailable()`，
 * 默认/会话里的旧模型对不上当前清单就直接 `session/model-unavailable`
 * （"Select an available model before sending a message."），而且每进一次对话都会重试一次。
 * @param client - RPC 客户端。
 * @param describe - 写完之后重新读到的设置视图（revision 已经变了）。
 * @param providerId - 刚保存的路由 id。
 * @param modelNames - 这条路由现在保留下来的模型。
 * @returns 是否真的改了默认选择。
 */
export async function syncDefaultModel(
  client: RpcClient,
  describe: SettingsDescribeValue,
  providerId: string,
  modelNames: readonly string[],
): Promise<boolean> {
  const first = modelNames[0]
  if (first === undefined) return false
  const ns = namespaceOf(describe, SETTINGS_NS.defaultModel)
  const current = asRecord(ns.value)
  if (stringAt(current, ['provider']) !== providerId) return false
  const model = stringAt(current, ['model'])
  if (model !== undefined && modelNames.includes(model)) return false
  const next: Record<string, unknown> = { ...current, provider: providerId, model: first }
  const ops = pathOps([], asRecord(ns.user), next)
  if (ops.length > 0) await client.mutateSettings(SETTINGS_NS.defaultModel, ops, ns.revision)
  return true
}

/**
 * 按**路由级**写入 LLM：这条 route 的模型清单 = 草稿里勾选出来的那几个。
 *
 * 与 {@link writeLlmModel} 的差别只在「清单怎么定」：单条写入是 merge（加/改一条、其余不动），
 * 路由级写入是 **replace**（勾了什么就剩什么，取消勾选的模型从清单里删掉）——
 * 设置页把同一服务商的模型合并成一条之后，「编辑」就是编辑这份清单。
 * @param client - RPC 客户端。
 * @param describe - 当前设置视图。
 * @param route - 路由 id。
 * @param drafts - 选中并要保留的模型（顺序即落盘顺序）。
 * @param catalogRoutes - pi-ai 目录里已有的 route id。
 */
export async function replaceLlmRouteModels(
  client: RpcClient,
  describe: SettingsDescribeValue,
  route: string,
  drafts: readonly CustomModelDraft[],
  catalogRoutes: readonly string[],
): Promise<void> {
  if (drafts.length === 0) throw new Error('这条服务商至少要保留一个模型')
  const head = drafts[0]!
  const ns = namespaceOf(describe, SETTINGS_NS.llm)
  const path = routePathOf(route)
  const before = asRecord(getPath(ns.user, path))
  const effective = asRecord(getPath(ns.value, path))
  const next: Record<string, unknown> = { ...before }

  const displayName = head.providerName.trim()
  const existingName = stringAt(before, ['displayName']) ?? stringAt(effective, ['displayName'])
  if (displayName !== '' && displayName !== '自定义') next.displayName = displayName
  else if (existingName === undefined || existingName === '' || existingName === '自定义') next.displayName = route

  const declared = !catalogRoutes.includes(route)
  const baseURL = head.endpoint.trim()
  if (declared) {
    next.api = stringAt(before, ['api']) ?? stringAt(effective, ['api']) ?? DEFAULT_PROTOCOL
  }
  if (baseURL !== '') next.baseURL = baseURL

  // 清单 = 勾选的模型；已有条目原样保留它自己的字段（能力字段只按草稿里读到的覆盖）
  const existing = Array.isArray(before.models)
    ? (before.models as { id: string; name?: string }[])
    : []
  const byId = new Map(existing.map((m) => [m.id, m]))
  next.models = drafts.map((draft) => ({
    ...(byId.get(draft.modelName) ?? {}),
    id: draft.modelName,
    name: draft.modelName,
    ...draftCapabilities(draft),
  }))

  // route 级默认推理档位：与单条写入同一条铁律 —— 模型不支持推理就不写
  const supports = drafts.some((draft) => draftSupportsReasoning(draft))
  if (head.reasoning !== undefined && supports) next.reasoning = head.reasoning
  else if (!supports) delete next.reasoning

  const keyValue = requireValidKey(head)
  const keyRef = stringAt(effective, ['apiKeyEnv']) ?? stringAt(before, ['apiKeyEnv']) ?? deriveKeyRef(route)
  if (keyValue !== '' && stringAt(effective, ['apiKeyEnv']) === undefined) next.apiKeyEnv = keyRef

  const ops = pathOps(path, before, next)
  if (ops.length > 0) await client.mutateSettings(SETTINGS_NS.llm, ops, ns.revision)
  if (keyValue !== '') await client.setCredential(keyRef, keyValue)
}

/**
 * 按**分组**写入 Embedding / Rerank：该分组的条目 = 勾选出来的那几个（其余同组条目移除）。
 * @param client - RPC 客户端。
 * @param describe - 当前设置视图。
 * @param providerName - 分组展示名（`dasep:` 分组用的就是它）。
 * @param drafts - 选中并要保留的条目。
 */
export async function replaceDasepRouteModels(
  client: RpcClient,
  describe: SettingsDescribeValue,
  providerName: string,
  drafts: readonly CustomModelDraft[],
): Promise<void> {
  if (drafts.length === 0) throw new Error('这条服务商至少要保留一个模型')
  const ns = namespaceOf(describe, SETTINGS_NS.dasepModels)
  const before = asRecord(getPath(ns.user, []))
  const entries = Array.isArray(before.models) ? [...(before.models as DasepModelEntry[])] : []
  const head = drafts[0]!
  const kind = head.cap === 'rerank' ? 'rerank' : 'embedding'
  // 同组 = 同 kind 且 provider 展示名一致；这些旧条目一并替换掉
  const next = entries.filter(
    (entry) => !((entry.kind ?? 'embedding') === kind && (entry.provider ?? '') === providerName),
  )
  const keyRefs: { ref: string; value: string }[] = []
  for (const draft of drafts) {
    const baseURL = draft.endpoint.trim()
    const keyValue = requireValidKey(draft)
    const keyRef = deriveDasepKeyRef(kind, providerName)
    next.push({
      kind,
      source: 'local',
      name: draft.modelName,
      provider: draft.providerName.trim() || undefined,
      model: draft.modelName,
      ...(baseURL !== '' ? { baseURL } : {}),
      ...(keyValue !== '' ? { apiKeyEnv: keyRef } : {}),
    })
    if (keyValue !== '') keyRefs.push({ ref: keyRef, value: keyValue })
  }
  const after = { ...before, models: next }
  const ops = pathOps([], before, after)
  if (ops.length > 0) await client.mutateSettings(SETTINGS_NS.dasepModels, ops, ns.revision)
  for (const item of keyRefs) await client.setCredential(item.ref, item.value)
}

/**
 * 写入 LLM：在 `llm-pi-ai` 的 `providers.<route>` 档案上做最小的 path ops 编辑。
 *
 * 导出是为了能脱离浏览器直接跑真机断言（见 `.workbuddy/verify-model-storage-native.mjs`）——
 * 参数里的 `client` 就是页面用的那个组合客户端，页面里传模块级单例。
 * @param client - RPC 客户端。
 * @param describe - 当前设置视图。
 * @param draft - 表单草稿（route = `providerId`）。
 * @param editId - 编辑的模型 id（`<route>:<modelId>`），`null` 表示新增。
 * @param catalogRoutes - pi-ai 目录里已有的 route id。
 */
/**
 * 草稿里的能力字段 → 写进档案的那一份（**没有值就不写**）。
 *
 * 与 `configuredModels.model.ts#capabilityFields` 是同一口径的两端：那边是「读」，这边是「存」。
 * 铁律照旧：**读不到配置就是不支持**，不编默认值、不拿 `defaultEffort` 兜底。
 */
function draftCapabilities(draft: CustomModelDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (draft.contextWindow !== undefined) out.contextWindow = draft.contextWindow
  if (draft.maxTokens !== undefined) out.maxTokens = draft.maxTokens
  if (draft.input !== undefined) out.input = draft.input
  if (draft.reasoningEfforts !== undefined) out.reasoningEfforts = draft.reasoningEfforts
  return out
}

/**
 * 该草稿是否**真的**支持推理 —— 只有档位字典非空才算。
 * `false` / 空字典 / 缺席一律按不支持（没拿到支持证据 = 不支持）。
 */
export function draftSupportsReasoning(draft: CustomModelDraft): boolean {
  const efforts = draft.reasoningEfforts
  return efforts !== undefined && efforts !== false && Object.keys(efforts).length > 0
}

export async function writeLlmModel(
  client: RpcClient,
  describe: SettingsDescribeValue,
  draft: CustomModelDraft,
  editId: string | null,
  catalogRoutes: readonly string[],
): Promise<void> {
  const ns = namespaceOf(describe, SETTINGS_NS.llm)
  const route = draft.providerId
  const path = routePathOf(route)
  // 基准 = **用户层**的子档案（原生页 `committedOriginal`）。不是生效值：从一份含基座层的
  // 视图重建，会把用户没写过的字段一并写进用户层。
  const before = asRecord(getPath(ns.user, path))
  const effective = asRecord(getPath(ns.value, path))
  const next: Record<string, unknown> = { ...before }

  const displayName = draft.providerName.trim()
  const existingName = stringAt(before, ['displayName']) ?? stringAt(effective, ['displayName'])
  // 分组标题要能认出「是哪家提供商」：`自定义` 是弹窗里那张通用卡片的名字，不是 provider 名，
  // 写进档案只会让对话页的模型选择里出现两个一模一样的「自定义」分组（用户无法区分）。
  // 所以通用卡片一律落到 route id（它同时就是 DSH 里的真实 provider 名）；已有具体名的沿用。
  if (displayName !== '' && displayName !== '自定义') next.displayName = displayName
  else if (existingName === undefined || existingName === '' || existingName === '自定义') next.displayName = route

  // catalog 路由默认不写 api / baseURL：协议与端点由目录自己供（vendor config.ts 的
  // profile.api 注释：「省略则沿用该 route 已有的目录模型各自协议，这正是目录路由不需要
  // 协议的原因」）。目录里没有的 route 则**必须**自报，否则 llm-pi-ai 的 assertServiceable 拒收。
  // 草稿里的 endpoint 只在「用户动过输入框」或「非目录路由」时才有值（见 AddModelDialog）。
  const declared = !catalogRoutes.includes(route)
  const baseURL = draft.endpoint.trim()
  if (declared) {
    next.api = stringAt(before, ['api']) ?? stringAt(effective, ['api']) ?? DEFAULT_PROTOCOL
  }
  if (baseURL !== '') next.baseURL = baseURL

  // models 写了就是「替换该 route 的目录」——只写用户显式选中的行。
  const models = Array.isArray(before.models)
    ? [...(before.models as { id: string; name?: string }[])]
    : []
  // 能力字段随模型条目一起落盘（「添加时保存，用时直接读」）；草稿里没有值就一个都不写。
  const caps = draftCapabilities(draft)
  const nextModel = { id: draft.modelName, name: draft.modelName, ...caps }
  if (editId !== null) {
    const oldId = editId.slice(editId.indexOf(':') + 1)
    const index = models.findIndex((m) => m.id === oldId)
    if (index >= 0) models[index] = { ...models[index], id: draft.modelName, name: draft.modelName, ...caps }
    else if (!models.some((m) => m.id === draft.modelName)) models.push(nextModel)
  } else if (!models.some((m) => m.id === draft.modelName)) {
    models.push(nextModel)
  }
  next.models = models

  // route 级默认推理档位（目录里 `reasoning.defaultEffort` 的来源）：
  // **只有模型真的支持推理时才写** —— 否则它就是个模型不认的值，带出去会被 vendor
  // 硬抛 UNSUPPORTED_REASONING_EFFORT（llm/src/index.ts#resolveCallWithInfo），整轮失败。
  if (draft.reasoning !== undefined && draftSupportsReasoning(draft)) next.reasoning = draft.reasoning

  // Key：引用名沿用档案已有的，否则按约定派生。
  const keyValue = requireValidKey(draft)
  const keyRef = stringAt(effective, ['apiKeyEnv']) ?? stringAt(before, ['apiKeyEnv']) ?? deriveKeyRef(route)
  if (keyValue !== '' && stringAt(effective, ['apiKeyEnv']) === undefined) {
    next.apiKeyEnv = keyRef
  }

  const ops = pathOps(path, before, next)
  if (ops.length > 0) {
    await client.mutateSettings(SETTINGS_NS.llm, ops, ns.revision)
  }
  if (keyValue !== '') await client.setCredential(keyRef, keyValue)
}

/**
 * 写入 Embedding / Rerank：在 `dasep-models.models` 里加 / 改一条登记（导出理由同
 * {@link writeLlmModel}）。
 * @param client - RPC 客户端。
 * @param describe - 当前设置视图。
 * @param draft - 表单草稿。
 * @param editId - 编辑的条目 id（`dasepModelId`），`null` 表示新增。
 */
export async function writeDasepModel(
  client: RpcClient,
  describe: SettingsDescribeValue,
  draft: CustomModelDraft,
  editId: string | null,
): Promise<void> {
  const ns = namespaceOf(describe, SETTINGS_NS.dasepModels)
  const before = asRecord(getPath(ns.user, []))
  const entries = Array.isArray(before.models) ? [...(before.models as DasepModelEntry[])] : []
  const kind = draft.cap === 'rerank' ? 'rerank' : 'embedding'
  const baseURL = draft.endpoint.trim()
  const keyValue = requireValidKey(draft)
  const existing = editId === null ? undefined : entries.find((e) => dasepModelId(e) === editId)
  const keyRef = stringAt(existing, ['apiKeyEnv']) ?? deriveDasepKeyRef(kind, draft.providerId)

  const next: DasepModelEntry = {
    kind,
    // 显式写 local：设置页新增的都是用户自配，不能被当成企业统管（只读）。
    source: 'local',
    name: draft.modelName,
    provider: draft.providerName.trim() || undefined,
    model: draft.modelName,
    ...(baseURL !== '' ? { baseURL } : {}),
    // 与 LLM 同规则：只在这次真的输入了 Key 时才记引用名，否则保持 provider 自带认证。
    ...(keyValue !== '' || stringAt(existing, ['apiKeyEnv']) !== undefined ? { apiKeyEnv: keyRef } : {}),
  }
  const index = editId === null ? -1 : entries.findIndex((e) => dasepModelId(e) === editId)
  if (index >= 0) entries[index] = next
  else if (!entries.some((e) => dasepModelId(e) === dasepModelId(next))) entries.push(next)

  const after = { ...before, models: entries }
  const ops = pathOps([], before, after)
  if (ops.length > 0) {
    await client.mutateSettings(SETTINGS_NS.dasepModels, ops, ns.revision)
  }
  if (keyValue !== '') await client.setCredential(keyRef, keyValue)
}

/* ────────────────────────────────────────────────────────────────────────────
 * 删除（顺序照搬原生 removeProviderProfile：先凭据、后配置；两步都幂等）
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * 删一条 LLM 模型；该 route 的模型被删空时连档案一起删，并顺手清掉本页管理的凭据。
 * @param client - RPC 客户端。
 * @param describe - 当前设置视图。
 * @param creds - 引用名 → 凭证状态。
 * @param modelId - 模型 id（`<route>:<modelId>`）。
 */
export async function deleteLlmModel(
  client: RpcClient,
  describe: SettingsDescribeValue,
  creds: Record<string, CredentialInfo>,
  modelId: string,
): Promise<void> {
  const ns = namespaceOf(describe, SETTINGS_NS.llm)
  const sep = modelId.indexOf(':')
  const route = modelId.slice(0, sep)
  const modelInRoute = modelId.slice(sep + 1)
  const path = routePathOf(route)
  const before = asRecord(getPath(ns.user, path))
  const effective = asRecord(getPath(ns.value, path))
  const models = (Array.isArray(before.models) ? (before.models as { id: string }[]) : [])
    .filter((m) => m.id !== modelInRoute)

  if (models.length > 0) {
    const ops = pathOps(path, before, { ...before, models })
    if (ops.length > 0) await client.mutateSettings(SETTINGS_NS.llm, ops, ns.revision)
    return
  }

  // 模型删空 → 与原生页「移除 provider」一致：先卸凭据（引用名属于本页派生的那个才卸），
  // 再 unset 整段档案；unset 不回传 revision（原生传 undefined，不设围栏）。
  const named = stringAt(effective, ['apiKeyEnv'])
  const keyRef = managedCredentialRef(named, route, named === undefined ? undefined : creds[named])
  if (keyRef !== undefined) await client.unsetCredential(keyRef)
  await client.mutateSettings(
    SETTINGS_NS.llm,
    [{ op: 'unset', path }],
    undefined,
  )
}

/**
 * 删一条 Embedding / Rerank 登记；凭据只卸「本页派生」的那条。
 * @param client - RPC 客户端。
 * @param describe - 当前设置视图。
 * @param creds - 引用名 → 凭证状态。
 * @param modelId - 条目 id（`dasepModelId`）。
 */
export async function deleteDasepModel(
  client: RpcClient,
  describe: SettingsDescribeValue,
  creds: Record<string, CredentialInfo>,
  modelId: string,
): Promise<void> {
  const ns = namespaceOf(describe, SETTINGS_NS.dasepModels)
  const before = asRecord(getPath(ns.user, []))
  const all = Array.isArray(before.models) ? (before.models as DasepModelEntry[]) : []
  const removed = all.find((e) => dasepModelId(e) === modelId)
  const after = { ...before, models: all.filter((e) => dasepModelId(e) !== modelId) }
  const ref = removed === undefined ? undefined : stringAt(removed, ['apiKeyEnv'])
  if (isDasepManagedRef(ref) && creds[ref as string]?.configured === true && creds[ref as string]?.writable === true) {
    await client.unsetCredential(ref as string)
  }
  const ops = pathOps([], before, after)
  if (ops.length > 0) await client.mutateSettings(SETTINGS_NS.dasepModels, ops, ns.revision)
}
