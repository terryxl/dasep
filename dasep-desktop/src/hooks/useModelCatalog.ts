/**
 * DSH 模型目录 —— 对话页「选择模型」弹层的唯一数据源。
 *
 * 数据来自 DSH 真实注册表（`session/modelCatalog`）：它的实现是
 * `buildModelCatalog(ctx)` → `ctx.llm.listProviders()` 逐个 `listModels()`
 * （vendor api/session-controller/src/catalog.ts），也就是
 * **用户在 DSH 里配好 provider 凭据后真正能跑的那些模型**，
 * 不是我们前端写死的清单。返回体自带三块：
 * - `groups`：可用的 provider → 模型（含 reasoning 档位）；
 * - `default`：DSH 持久化的全局默认选择（`agentDefaultModel`）；
 * - `failures`：配了 provider 但取不到模型的（如缺 API Key）。
 *
 * 缓存策略：模块级缓存 + 单飞（同一时刻只发一次请求），新鲜期 {@link FRESH_MS}。
 * 多个组件同时挂载时共享同一份数据。
 *
 * 端点与类型都已在 `src/dsh/client.ts` / `types.ts` 收口，本文件不新增 RPC。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRpcClient, type RpcClient } from '../dsh/client.ts'
import type { ModelCatalog, ModelSelection, ModelProviderGroup } from '../dsh/types.ts'
import { getModelSelection, setModelSelection } from '../data/modelStore.ts'

const client: RpcClient = createRpcClient()

/** 目录新鲜期：打开弹层时若缓存在此之内就直接用，不再打后端。 */
const FRESH_MS = 60_000

/** 加载生命周期。 */
export type ModelCatalogStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 目录里的一条模型（拍平成「provider + 模型」的一行，供列表直接渲染）。 */
export interface CatalogModelRow {
  readonly provider: string
  readonly providerName: string
  readonly model: ModelProviderGroup['models'][number]
}

// —— 模块级缓存（跨组件共享） ——
let cache: { value: ModelCatalog; at: number } | null = null
let inflight: Promise<ModelCatalog> | null = null

function loadCatalog(force: boolean): Promise<ModelCatalog> {
  if (!force && cache !== null && Date.now() - cache.at < FRESH_MS) {
    return Promise.resolve(cache.value)
  }
  if (inflight !== null) return inflight
  const request = client
    .modelCatalog()
    .then((value) => {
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
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? `${code}：${message}` : message
}

/** 目录里的模型是否仍然存在（用户可能刚在 DSH 里删了 provider）。 */
function inCatalog(catalog: ModelCatalog | null, selection: ModelSelection): boolean {
  if (catalog === null) return true
  return catalog.groups.some(
    (group) => group.id === selection.provider && group.models.some((model) => model.id === selection.model),
  )
}

export interface UseModelCatalog {
  /** DSH 返回的原始目录；未加载成功时为 null。 */
  readonly catalog: ModelCatalog | null
  readonly status: ModelCatalogStatus
  /** 加载错误（有旧数据时也会带上，UI 可选择静默）。 */
  readonly error: string | null
  /** 强制重新拉取（忽略缓存）。 */
  readonly reload: () => void
  /** 可用的 provider 分组（目录里 `groups` 的原样透出）。 */
  readonly groups: readonly ModelProviderGroup[]
  /** 拍平的行（需要做搜索/定位时用）。 */
  readonly rows: readonly CatalogModelRow[]
  /** 当前生效的选择：本地指针（若仍可用）→ 回落 DSH 全局默认。 */
  readonly current: ModelSelection | null
  /** 当前选择对应的目录条目（用来显示模型显示名；找不到则 null）。 */
  readonly currentRow: CatalogModelRow | null
  /** 切换模型。 */
  readonly select: (selection: ModelSelection, sessionId?: string) => Promise<void>
  /** 正在把选择同步给 DSH（仅在有 sessionId 时发生）。 */
  readonly applying: boolean
  /** 同步给 DSH 失败的原因。 */
  readonly applyError: string | null
}

/**
 * 订阅 DSH 模型目录。
 * @param active - 是否正在使用（弹层打开时传 true 才会触发加载）。
 */
export function useModelCatalog(active = true): UseModelCatalog {
  const [catalog, setCatalog] = useState<ModelCatalog | null>(cache?.value ?? null)
  const [status, setStatus] = useState<ModelCatalogStatus>(cache === null ? 'idle' : 'ready')
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<ModelSelection | null>(() => getModelSelection())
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
      setCatalog(cached.value)
      setStatus('ready')
      setError(null)
      return
    }
    // 已有旧数据时刷新不打 loading，避免列表闪一下变空
    if (cached === null) setStatus('loading')
    try {
      const value = await loadCatalog(force)
      if (!alive.current) return
      setCatalog(value)
      setStatus('ready')
      setError(null)
    } catch (e: unknown) {
      if (!alive.current) return
      setError(errorText(e))
      // 有旧数据就继续用旧数据，只在从未加载成功时才进入 error 态
      setStatus(cache === null ? 'error' : 'ready')
    }
  }, [])

  // 首次使用（弹层打开 / active 变 true）时确保有一份数据
  useEffect(() => {
    if (!active) return
    void refresh(false)
  }, [active, refresh])

  const reload = useCallback(() => {
    void refresh(true)
  }, [refresh])

  const rows = useMemo<CatalogModelRow[]>(() => {
    if (catalog === null) return []
    return catalog.groups.flatMap((group) =>
      group.models.map((model) => ({ provider: group.id, providerName: group.name, model })),
    )
  }, [catalog])

  const current = useMemo<ModelSelection | null>(() => {
    if (picked !== null && inCatalog(catalog, picked)) return picked
    return catalog?.default ?? picked
  }, [picked, catalog])

  const currentRow = useMemo<CatalogModelRow | null>(
    () =>
      current === null
        ? null
        : (rows.find((row) => row.provider === current.provider && row.model.id === current.model) ?? null),
    [rows, current],
  )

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
    } catch (e: unknown) {
      if (alive.current) setApplyError(errorText(e))
    } finally {
      if (alive.current) setApplying(false)
    }
  }, [])

  return {
    catalog,
    status,
    error,
    reload,
    groups: catalog?.groups ?? [],
    rows,
    current,
    currentRow,
    select,
    applying,
    applyError,
  }
}
