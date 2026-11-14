/**
 * DSH 模型目录 —— 对话页「选择模型」弹层的唯一数据源。
 *
 * 数据来自 DSH 真实注册表（`session/modelCatalog`）：它的实现是
 * `buildModelCatalog(ctx)` → `ctx.llm.listProviders()` 逐个 `listModels()`
 * （vendor api/session-controller/src/catalog.ts），也就是**当前进程里所有
 * 能跑起来的 provider**，不是我们前端写死的清单。返回体自带三块：
 * - `groups`：可用的 provider → 模型（含 reasoning 档位）；
 * - `default`：DSH 持久化的全局默认选择（`agentDefaultModel`）；
 * - `failures`：配了 provider 但取不到模型的（如缺 API Key）。
 *
 * **但要过一道筛子**：`modelCatalog` 是内核视角，必然带上基座自带的
 * `deepseek-official` / `deepseek-account`（用户没配过、也删不掉，没配 Key 时
 * 一选就报错）。早期弹层用「`llm-pi-ai.providers` 的 key」当白名单，那会连带
 * 把**运行时动态注册**的 provider（插件挂到 `ctx.llm`、不接 settings seam）
 * 全挡掉 —— DSH 原生选择器没有这层白名单，所以同一个插件在 DSH 里看得见、
 * 在桌面壳里看不见。现在由 `visibleProviderRoutes()` 完全对齐 DSH 口径：
 * 内核已剔掉列不出模型的分组，前端不再二次过滤，任何插件自动可见。
 * 规则与理由见 `components/chat/catalogView.ts`。
 *
 * 同理 `default` 也要过筛子：profile 里的 `agent-default-model` 指着
 * `deepseek-official/deepseek-v4-pro`，被筛掉后不能当成"当前模型"显示。
 *
 * 缓存策略：模块级缓存 + 单飞（同一时刻只发一次请求），新鲜期 {@link FRESH_MS}。
 * 多个组件同时挂载时共享同一份数据。设置页增删模型后调用
 * {@link invalidateModelCatalog} 立刻作废缓存并叫醒在挂的消费方重取。
 *
 * 端点与类型都已在 `src/services/client.ts` / `types.ts` 收口，本文件不新增 RPC。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRpcClient, type RpcClient } from '../services/client.ts'
import type {
  ModelCatalog, ModelCatalogFailure, ModelProviderGroup, ModelSelection,
} from '../services/types.ts'
import { getModelSelection, setModelSelection, subscribeModelSelection } from '../store/modelStore.ts'
import { describeSettingsCached } from '../services/describeSettingsCache.ts'
import { errorFields } from '../services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"
import { describeRpcError } from '../services/rpcMessages.ts'
import { declaredLlmRoutes, visibleCatalogFailures, visibleModelGroups, visibleProviderRoutes, modelContextWindows } from '../components/chat/catalogView.ts'

const client: RpcClient = createRpcClient()
const log = getDefaultLogger('dasep-ui.model-catalog')

/** 目录新鲜期：打开弹层时若缓存在此之内就直接用，不再打后端。延长到 5 分钟——模型目录/路由不会频繁变，设置页改完已走 invalidateModelCatalog 清缓存。 */
const FRESH_MS = 300_000

/** 没有已声明路由时的共享空数组（避免每次渲染新造引用）。 */
const NO_ROUTES: readonly string[] = []

/** 目录未加载时 contextWindows 的共享空表（避免每次渲染新造 Map）。 */
const NO_CONTEXT_WINDOWS: ReadonlyMap<string, number> = new Map()

/** 加载生命周期。 */
export type ModelCatalogStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 目录里的一条模型（拍平成「provider + 模型」的一行，供列表直接渲染）。 */
export interface CatalogModelRow {
  readonly provider: string
  readonly providerName: string
  readonly model: ModelProviderGroup['models'][number]
}

/** 一次加载拿到的一整份视图：目录 / 声明路由 / 允许集合 / 上下文窗口必须同一次读到，否则会错位。 */
interface CatalogView {
  readonly catalog: ModelCatalog
  /** `llm-pi-ai.providers` 的 key —— 用户在设置页真实写过的档案（档案真值，供设置页与上下文窗口用）。 */
  readonly routes: readonly string[]
  /** 弹层允许出现的 provider —— 由 `visibleProviderRoutes()` 按通用规则算出（含动态注册的插件）。 */
  readonly allowedRoutes: readonly string[]
  /** 每条模型的上下文窗口（key = `route:modelId`，来自同一份 settings，见 modelContextWindows）。 */
  readonly contextWindows: ReadonlyMap<string, number>
}

// —— 模块级缓存（跨组件共享） ——
let cache: { value: CatalogView; at: number } | null = null
let inflight: Promise<CatalogView> | null = null
const listeners = new Set<() => void>()

/**
 * 作废缓存并叫醒所有在挂的消费方重新拉取。
 *
 * 由设置页在模型**增删成功后**调用（`hooks/useConfiguredModels.ts`）。
 * 不叫的话，5 分钟新鲜期内弹层会一直端出旧列表 —— 表现为「刚配好的模型
 * 在弹层里看不见 / 刚删的还在」，正是最难自己排查的那类不一致。
 */
export function invalidateModelCatalog(): void {
  cache = null
  for (const listener of [...listeners]) listener()
}

/** 订阅目录失效（返回退订函数）。 */
function subscribe(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
  }
}

/**
 * 取「内核目录 + 已声明路由」。
 *
 * 两者**必须一起取**：分开取会出现「目录是新的、配置是旧的」的中间态，
 * 把刚配好的路由或刚挂上的插件漏掉。所以合成一个 Promise 与一份缓存。
 * 任一失败即整体失败（`describe` 还供上下文窗口用，不能只拿半份）。
 * @param force - 忽略新鲜期，强制走网络。
 * @returns 目录视图。
 */
function loadView(force: boolean): Promise<CatalogView> {
  if (!force && cache !== null && Date.now() - cache.at < FRESH_MS) {
    return Promise.resolve(cache.value)
  }
  if (inflight !== null) return inflight
  const request = Promise.all([client.modelCatalog(), describeSettingsCached()])
    .then(([catalog, describe]) => {
      const value: CatalogView = {
        catalog,
        routes: declaredLlmRoutes(describe),
        // 完全对齐 DSH：允许集合只由内核目录决定，不按用户档案二次过滤，
        // 因此插件 / 宿主运行时注册的 provider 自动出现在选择器里。
        allowedRoutes: visibleProviderRoutes(catalog),
        contextWindows: modelContextWindows(describe),
      }
      cache = { value, at: Date.now() }
      return value
    })
    .finally(() => {
      if (inflight === request) inflight = null
    })
  inflight = request
  return request
}

/** 取出错误码（`DshRpcError` 才有）——用于把 `gateway/*` 这类码也显出来。 */
function errorText(error: unknown): string {
  // 已知并发/多进程冲突码优先转中文（session/writer-held 等，见 rpcMessages.ts）；
  // 否则保留 `code：message` 原文，便于排查未知码。
  const known = describeRpcError(error)
  if (known !== null) return known
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? `${code}：${message}` : message
}

/** 该选择是否落在可见行里（**过滤后**的列表才算数）。 */
function hasRow(rows: readonly CatalogModelRow[], selection: ModelSelection): boolean {
  return rows.some((row) => row.provider === selection.provider && row.model.id === selection.model)
}

export interface UseModelCatalog {
  /** DSH 返回的原始目录（**未过滤**，含基座自带 provider）；诊断 / 兜底用。 */
  readonly catalog: ModelCatalog | null
  readonly status: ModelCatalogStatus
  /** 加载错误（有旧数据时也会带上，UI 可选择静默）。 */
  readonly error: string | null
  /** 强制重新拉取（忽略缓存）。 */
  readonly reload: () => void
  /** 可用的 provider 分组（**已按通用允许集合过滤**，含插件动态注册的分组）。 */
  readonly groups: readonly ModelProviderGroup[]
  /** 允许集合内 provider 的加载失败（如某条配了但端点不通 / 插件列不出模型）。 */
  readonly failures: readonly ModelCatalogFailure[]
  /** 用户写过的 LLM 档案路由（= `llm-pi-ai.providers` 的 key，设置页与上下文窗口用）。 */
  readonly routes: readonly string[]
  /** 拍平的行（需要做搜索/定位时用）。 */
  readonly rows: readonly CatalogModelRow[]
  /** 当前生效的选择：本地指针（若在可见列表里）→ 回落 DSH 全局默认（同样要可见）。 */
  readonly current: ModelSelection | null
  /** 当前选择对应的目录条目（用来显示模型显示名；找不到则 null）。 */
  readonly currentRow: CatalogModelRow | null
  /** 当前选中模型的上下文窗口（token 数；档案未声明 / 模型未选中时 null —— ContextMeter 据此不渲染）。 */
  readonly contextWindow: number | null
  /** 每条模型的上下文窗口（key = `provider:modelId`，与 current 同格式）——弹层详情面板给悬停中的模型用。 */
  readonly contextWindows: ReadonlyMap<string, number>
  /** 切换模型。 */
  readonly select: (selection: ModelSelection, sessionId?: string) => Promise<void>
  /** 正在把选择同步给 DSH（仅在有 sessionId 时发生）。 */
  readonly applying: boolean
  /** 同步给 DSH 失败的原因。 */
  readonly applyError: string | null
}

/**
 * 订阅 DSH 模型目录（已按 `visibleProviderRoutes()` 的通用规则过滤）。
 * @param active - 是否正在使用（弹层打开时传 true 才会触发加载）。
 */
export function useModelCatalog(active = true): UseModelCatalog {
  const [view, setView] = useState<CatalogView | null>(cache?.value ?? null)
  const [status, setStatus] = useState<ModelCatalogStatus>(cache === null ? 'idle' : 'ready')
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<ModelSelection | null>(() => getModelSelection())
  // picked 是本实例自己的快照：同页其它实例（ModelPicker）切模型走 setModelSelection
  // 落 store，这里必须订阅广播重读，否则 ContextMeter 的 contextWindow 永远停在
  // 挂载时的模型上（2026-11-05「切换模型上下文长度不变」的根因）。
  useEffect(() => subscribeModelSelection(() => setPicked(getModelSelection())), [])
  const [applying, setApplying] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)

  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const refresh = useCallback(async (force: boolean) => {
    const cached = cache
    // 缓存新鲜：直接采用（可能刚被另一个实例填过）
    if (!force && cached !== null && Date.now() - cached.at < FRESH_MS) {
      setView(cached.value)
      setStatus('ready')
      setError(null)
      return
    }
    // 已有旧数据时刷新不打 loading，避免列表闪一下变空
    if (cached === null) setStatus('loading')
    try {
      const value = await loadView(force)
      if (!alive.current) return
      setView(value)
      setStatus('ready')
      setError(null)
    } catch (e: unknown) {
      if (!alive.current) return
      setError(errorText(e))
      log.warn('加载模型目录失败', { op: 'read', where: 'hooks/useModelCatalog.ts#refresh', fields: errorFields(e) })
      // 有旧数据就继续用旧数据，只在从未加载成功时才进入 error 态
      setStatus(cache === null ? 'error' : 'ready')
    }
  }, [])

  // 首次使用（弹层打开 / active 变 true）时确保有一份数据
  useEffect(() => {
    if (!active) return
    void refresh(false)
  }, [active, refresh])

  // 设置页增删模型后作废缓存 → 这里被叫醒，强制重取（缓存已被清空，force 只是提速）
  useEffect(() => subscribe(() => { void refresh(true) }), [refresh])

  const reload = useCallback(() => {
    void refresh(true)
  }, [refresh])

  const catalog = view?.catalog ?? null
  const routes = view?.routes ?? NO_ROUTES
  const allowedRoutes = view?.allowedRoutes ?? NO_ROUTES

  // 弹层里能出现的分组：通用允许集合 ∩ catalog 分组（见 components/chat/catalogView.ts）。
  // 允许集合含运行时动态注册的 provider（插件），不再只认 `llm-pi-ai` 档案。
  const groups = useMemo<readonly ModelProviderGroup[]>(
    () => visibleModelGroups(catalog?.groups ?? [], allowedRoutes),
    [catalog, allowedRoutes],
  )
  const failures = useMemo<readonly ModelCatalogFailure[]>(
    () => visibleCatalogFailures(catalog?.failures ?? [], allowedRoutes),
    [catalog, allowedRoutes],
  )

  const rows = useMemo<CatalogModelRow[]>(
    () =>
      groups.flatMap((group) =>
        group.models.map((model) => ({ provider: group.id, providerName: group.name, model })),
      ),
    [groups],
  )

  const current = useMemo<ModelSelection | null>(() => {
    // 2026-11-06 修：目录未加载（rows 为空）时不能因为「picked 不在列表里」就丢掉 picked——
    // 目录只在下拉打开时才加载，而进入会话页 useEffect 刚从 SQLite 读回会话模型、setPicked 后，
    // rows 还是空的。旧判据 hasRow(rows, picked)=false 会把 picked 当无效值丢弃，
    // 按钮直接退化成「选择模型」——用户实报「每次进聊天页面模型并没有设置」。
    // 现在：rows 为空（目录还没拉）时直接信任 picked；目录加载完再按可见列表校验。
    if (picked !== null) {
      if (rows.length === 0) return picked;
      if (hasRow(rows, picked)) return picked;
    }
    // 回落 DSH 全局默认 —— 但 profile 里那个默认指着 deepseek-official，
    // 被筛掉后不能显示成"当前模型"，否则弹层会出现一个列表里根本没有的名字
    if (rows.length > 0) {
      const fallback = catalog?.default ?? null;
      return fallback !== null && hasRow(rows, fallback) ? fallback : null;
    }
    // rows 空、picked 也空 → 目录未加载且无本地指针：等目录回来
    return null;
  }, [picked, rows, catalog]);

  const currentRow = useMemo<CatalogModelRow | null>(
    () =>
      current === null
        ? null
        : (rows.find((row) => row.provider === current.provider && row.model.id === current.model) ?? null),
    [rows, current],
  )

  // 当前模型的上下文窗口（模型档案随模型一起保存的 contextWindow；key 与 effortByModel 同格式）。
  const contextWindow = useMemo<number | null>(() => {
    if (current === null || view === undefined || view === null) return null
    return view.contextWindows.get(`${current.provider}:${current.model}`) ?? null
  }, [current, view])

  const select = useCallback(async (selection: ModelSelection, sessionId?: string) => {
    // 先落本地指针：没有会话时也能如实反映用户选了什么
    setPicked(selection)
    setModelSelection(selection)
    setApplyError(null)
    if (sessionId === undefined) return
    // 有会话时同步给 DSH：selectModel 会恢复该会话、把选择装到它上面，
    // 并在后台把这次选择持久化为新的全局默认（vendor api/session-controller/src/commands.ts）。
    setApplying(true)
    try {
      await client.selectModel({
        sessionId,
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      })
      // 对话级模型：把会话模型选择也落库 dasep_session_meta.model（只影响本会话，不写全局默认）。
      try {
        await client.setSessionModel(sessionId, JSON.stringify(selection))
      } catch (err: unknown) {
        log.warn('同步对话级模型到会话落库失败', {
          op: 'apply',
          where: 'hooks/useModelCatalog.ts#select',
          fields: errorFields(err, { sessionId, provider: selection.provider, model: selection.model }),
        })
      }
      log.info('已把模型选择应用到会话', {
        op: 'apply',
        where: 'hooks/useModelCatalog.ts#select',
        fields: { sessionId, provider: selection.provider, model: selection.model },
      })
    } catch (e: unknown) {
      if (alive.current) {
        const text = errorText(e)
        // 「这个会话里存的模型已经不在当前可用清单里」是最常见的一种失败：
        // 服务商那边改过模型清单（删了旧模型 / 换了新模型），会话仍然存着旧的那个。
        // 这时不做静默重试——把落库值清掉、把本地指针退回空，让用户重选一次；
        // 否则每进一次这个会话都会拿同一对 provider/model 撞同一次必然失败的校验。
        if (text.includes('model-unavailable')) {
          try {
            await client.setSessionModel(sessionId, null)
          } catch {
            /* 清库失败不影响本次提示，下一次进会话会再试一次 */
          }
          setPicked(null)
          setModelSelection(null)
          setApplyError(
            `这个对话之前用的模型 ${selection.provider} / ${selection.model} 已经不在服务商的可选清单里，请重新选一个模型`,
          )
          log.warn('会话保存的模型已不可用，已清除并等待重选', {
            op: 'apply',
            where: 'hooks/useModelCatalog.ts#select',
            fields: { sessionId, provider: selection.provider, model: selection.model },
          })
        } else {
          setApplyError(text)
          log.error('应用模型选择失败', {
            op: 'apply',
            where: 'hooks/useModelCatalog.ts#select',
            fields: { ...errorFields(e), sessionId, provider: selection.provider, model: selection.model },
          })
        }
      }
    } finally {
      if (alive.current) setApplying(false)
    }
  }, [])

  return {
    catalog,
    status,
    error,
    reload,
    groups,
    failures,
    routes,
    rows,
    current,
    currentRow,
    contextWindow,
    contextWindows: view?.contextWindows ?? NO_CONTEXT_WINDOWS,
    select,
    applying,
    applyError,
  }
}

/** 投影层记录的模型选择最小面（`TurnModel` 同形，避免循环依赖投影模块）。 */
interface TurnModelRef {
  readonly provider: string
  readonly model: string
}

/**
 * 把「provider + 模型 id」映射成目录里的**显示名**（如 `doubao:0` → 「豆包·快速」）。
 *
 * 为什么需要：执行块徽标（`TurnProjection.model`）来自 `request/header` 事件，
 * 只有裸 id（"0" / "doubao-seed-1-6" 这种），直接上屏用户看不懂（2026-11-13 用户实报
 * 「历史回复显示 0 不显示中文名字」）。目录（`session/modelCatalog`）里才有显示名。
 *
 * 找不到（目录未加载 / 模型已下架）时回退裸 id —— 宁可显示 "0" 也不显示空。
 */
export function useModelDisplayName(): (sel: TurnModelRef | null | undefined) => string | null {
  const { rows } = useModelCatalog(true)
  return useCallback((sel) => {
    if (!sel || sel.provider === '' || sel.model === '') return null
    const row = rows.find((r) => r.provider === sel.provider && r.model.id === sel.model)
    return row?.model.name ?? sel.model
  }, [rows])
}
