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
import { type LocatedView, registerFormRefs, registry, getDefaultLogger } from '@dasep-ai/common'
import { errorFields } from '../services/log.ts'

const log = getDefaultLogger('dasep-ui.business-forms')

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
    loader = loadSources()
    // 失败不留残骸：否则「重试」拿到的还是那个 rejected promise
    loader.catch(() => {
      loader = null
    })
  }
  return loader
}

/** 从所有注入的 `#` 候选源加载并**合并**（多插件同 `#` 按注入顺序拼接）。 */
async function loadSources(): Promise<Search> {
  // `#` 候选源全部由模块装配注入（如 dasep-business 注册 dasep.business.reflect）；
  // 无注入源时列表为空（全域数映已随模块归位，桌面不再内置数据）。
  const loaded = await Promise.all(registry.refSources().map((s) => s.load()))
  // 把所有源的「表单标题 → 引用元数据」登记进内存表：输入框要把 `#表单名` 画成标签、
  // 发送时要把同一串编码成 `<mcp>` 块 —— 两处都按标题查这张表（纯内存，不多加载任何东西）。
  registerFormRefs(loaded.flatMap((m) => m.formRefs()))
  // 检索 = 各源过滤结果的顺序拼接；绑定在这里而不在调用方：数据源由注入决定，免得各处各绑一份
  return (keyword: string): readonly LocatedView[] => loaded.flatMap((m) => m.search(keyword))
}

/**
 * 确保「表单标题 → 引用元数据」登记表已就绪（不关心检索函数本身）。
 *
 * 给**不经过 `#` 弹层**的入口用：从「全域数映」左树点「引用提问」跳进聊天页时，输入框里
 * 直接被写进 `#表单名`，但登记表是随弹层首次拉候选才灌的 —— 不预热的话，标签画不出来
 * （`findFormRefSpans` 查不到就当普通文本），发送时也不会编码成 `<mcp>`。
 *
 * 与 `useBusinessForms` 共用同一个模块级 `loader`：已经加载过就直接命中（一个 microtask），
 * 失败时清缓存，下次（重试 / 再点一次引用提问）会重新 import。
 */
export function ensureFormRefs(): Promise<void> {
  return loadSearch().then(() => undefined)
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
        log.debug("「#」表单候选已加载", {
          op: "read",
          where: "hooks/useBusinessForms.ts#loadSearch",
          fields: {},
        })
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
