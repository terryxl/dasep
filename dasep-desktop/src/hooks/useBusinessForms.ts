/**
 * `#` 表单检索候选 —— 聊天输入框打 `#` 时那个弹层的数据源。
 *
 * ★★ **数据来源与「全域数映」左树完全共用同一个方法**：`data/reflect.ts#searchViews()`。
 * 它检索的就是左树那棵树（= 授权的投影）⇒ **「检不到 = 没授权」**，
 * 范围与左树逐字一致，不会出现「左树有、这里搜不到」。
 *
 * ⚠️ **为什么不静态 import**：`data/reflect.ts` → `permission-catalog.ts` → mock openapi +
 * `deriveFromOpenApiDocument`（契约编译器）+ 两份 fixture。静态引进来，这些东西会跟着
 * 聊天主包一起加载。这里**首次打开弹层时才动态 import**（弹层本身就是 `lazy()` 的，
 * 语义一致），加载期间给 `loading` 态即可。
 *
 * @module hooks/useBusinessForms
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { LocatedView } from 'dasep-common/permission-approval'
import { errorFields, uiLogger } from '../services/log.ts'

const log = uiLogger('dasep-ui.business-forms')

export type FormRefStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 检索函数：**已把表单数据源绑好**的那一份（调用方不需要知道 `REFLECT_SYSTEMS`）。 */
type Search = (keyword: string) => readonly LocatedView[]

/**
 * 模块级缓存：这个 chunk 只需加载一次，之后所有输入框、所有次打开都直接命中。
 * 失败时**清空**，好让「重试」真的重新 import 一次。
 */
let loader: Promise<Search> | null = null

function loadSearch(): Promise<Search> {
  if (loader === null) {
    loader = import('../../data/reflect.ts').then((mod) => {
      const systems = mod.REFLECT_SYSTEMS
      // 绑定在这里而不在调用方：数据源只能有一个（左树那棵树），免得两处各绑一份
      return (keyword: string): readonly LocatedView[] => mod.searchViews(systems, keyword)
    })
    // 失败不留残骸：否则「重试」拿到的还是那个 rejected promise
    loader.catch(() => {
      loader = null
    })
  }
  return loader
}

export interface UseBusinessForms {
  /** 命中的表单（带完整归属：系统 / 模块 / 表单）—— 就是 `searchViews()` 的原样输出 */
  readonly items: readonly LocatedView[]
  readonly status: FormRefStatus
  readonly error: string | null
  /** 强制重来（清缓存 + 重新动态 import）。 */
  readonly reload: () => void
}

/**
 * 订阅 `#` 检索候选。
 * @param active - 弹层是否打开（false 时一切照旧不动，不加载 chunk）。
 * @param query - `#` 之后的检索词（空串 = 列全部可见表单）。
 */
export function useBusinessForms(active: boolean, query: string): UseBusinessForms {
  /** 检索函数到手 = 数据源就绪（放进 state 而不是 ref，为了触发重算）。 */
  const [search, setSearch] = useState<Search | null>(null)
  const [status, setStatus] = useState<FormRefStatus>('idle')
  const [error, setError] = useState<string | null>(null)

  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const start = useCallback(() => {
    setStatus((prev) => (prev === 'ready' ? prev : 'loading'))
    void loadSearch()
      .then((fn) => {
        if (!alive.current) return
        // ⚠️ 必须包一层函数：直接 `setSearch(fn)` 会被 React 当成 updater 调用
        setSearch(() => fn)
        setStatus('ready')
        setError(null)
      })
      .catch((e: unknown) => {
        if (!alive.current) return
        log.warn('加载 `#` 表单候选失败', {
          op: 'read',
          where: 'hooks/useBusinessForms.ts#loadSearch',
          fields: errorFields(e),
        })
        setError(e instanceof Error ? e.message : String(e))
        setStatus('error')
      })
  }, [])

  useEffect(() => {
    if (!active || search !== null) return
    start()
  }, [active, search, start])

  const reload = useCallback(() => {
    loader = null
    setSearch(null)
    setError(null)
    start()
  }, [start])

  const items = useMemo(() => (search === null ? [] : search(query)), [search, query])

  return { items, status, error, reload }
}
