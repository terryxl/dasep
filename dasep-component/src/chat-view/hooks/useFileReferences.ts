/**
 * `@` 引用候选 —— 聊天输入框打 `@` 时那个弹层的数据源。
 *
 * 数据来自 **DSH 官方**的 `fileReferences/list`（vendor `api/session-controller` 的
 * `SessionFileReferences` → `context/file-reference` 的 `ctx.fileReferences` seam，
 * 本地实现是 `@deepseek-ai/dsh-file-reference-local`）：
 * - 索引以**该会话的工作目录**（`agent.session.header.cwd`）为边界；
 * - 排除 `.git` / `node_modules` / `dist` 等目录（DSH 侧配置，前端不管）；
 * - 目录前缀查询（`src/`）列该目录实时内容，其余走工作区模糊索引；
 * - **返回已排序**、默认上限 20 条 —— 前端**不再过滤**（自己再写一套匹配只会漏项）。
 *
 * 除了候选，本 hook 还交出**工作区根**（{@link UseFileReferences.root}）：候选是相对路径，
 * 而我们希望**引用文件时写出去的是绝对路径**（模型才知道文件在宿主机哪个位置，见
 * `at-menu.model.ts` 的 `absolutePath`）。根必须与 provider 的边界**同源**（都取该会话的
 * cwd）——用别的根去拼，拼出来的就是「列的不是那个文件」的错路径。
 *
 * 会话 id 怎么来：该端点是 agent-scoped（wire 形参 `agentId`）。聊天页有真实会话时直接用；
 * 新会话（首条消息还没发出、DSH 侧尚未建会话）回退到**最近活跃会话** —— 两者通常落在
 * 同一个工作空间下，回退只为「新会话第一句话就想 @ 个文件」这个场景不至于不可用。
 * 一条会话都没有时不自动新建（凭空空建会话会往用户的会话列表里塞垃圾），报错让调用方提示。
 *
 * ★ 会话行（含 cwd）**一律读共享会话列表快照**（`store/sessionListStore.ts`），不再自己发
 * `session/list`：侧栏已经拉过的那份就是权威，读它零请求、口径一致（墓碑 / 员工团队会话
 * 已过滤）；只在快照还空时补一次基线（状态机单飞，与侧栏首拉合并）。
 *
 * 请求带**序号**丢弃过期响应（RPC 层没有 AbortSignal 透传）；查询做轻去抖，同 query 不重复打。
 *
 * @module hooks/useFileReferences
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createRpcClient, type RpcClient } from '../services/client.ts'
import { errorFields } from '../services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"
import type { AtCandidate } from '../components/chat/at-menu.model.ts'
import { isSessionListReady, readSessionListSnapshot } from '../store/sessionListStore.ts'

const client: RpcClient = createRpcClient()
const log = getDefaultLogger('dasep-ui.file-references')

/** 输入去抖：`@ab` 这种连续输入只打最后一次（首次打开立即打）。 */
const DEBOUNCE_MS = 120
/** 同一错误在这段时间内只记一次日志（连续敲 `@` 失败时别刷爆 app.log）。 */
const LOG_THROTTLE_MS = 30_000

export type FileRefStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 取出错误码（`DshRpcError` 才有）——把 `gateway/*` 这类码也显出来，便于判断是没装配还是查不到。 */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? `${code}：${message}` : message
}

/** 回退用的「最近活跃会话」：模块级缓存（同一次运行里不必反复取）。 */
let fallbackSessionId: string | null = null
let fallbackInflight: Promise<string | null> | null = null

function resolveFallbackSession(): Promise<string | null> {
  if (fallbackSessionId !== null) return Promise.resolve(fallbackSessionId)
  if (fallbackInflight !== null) return fallbackInflight
  const request = readSessionListSnapshot()
    .then((sessions) => {
      fallbackSessionId = sessions[0]?.sessionId ?? null
      // 空数组有两种含义：真的一条会话都没有（按空处理）／列表压根没读成功（要报错）。
      // 后者若混同成「没有可用会话」，用户看到的就是一句误导性的文案。
      if (fallbackSessionId === null && !isSessionListReady()) {
        throw new Error('会话列表加载失败，无法定位工作目录')
      }
      return fallbackSessionId
    })
    .finally(() => {
      if (fallbackInflight === request) fallbackInflight = null
    })
  fallbackInflight = request
  return request
}

/** 某个会话的工作目录（= provider 的索引边界）；取不到返回 `null`。 */
async function sessionCwdOf(sessionId: string): Promise<string | null> {
  try {
    const sessions = await readSessionListSnapshot()
    return sessions.find((s) => s.sessionId === sessionId)?.cwd ?? null
  } catch (e: unknown) {
    // cwd 只是「拼绝对路径」用的加分项：拿不到就退回相对路径，不该让候选一起失败
    log.warn('读取会话工作目录失败', {
      op: 'read',
      where: 'hooks/useFileReferences.ts#sessionCwdOf',
      fields: { sessionId, ...errorFields(e) },
    })
    return null
  }
}

/** 上一次记过日志的错误（限频用）。 */
let lastLogged: { text: string; at: number } | null = null

function logFailure(error: unknown, query: string): void {
  const text = errorText(error)
  const now = Date.now()
  if (lastLogged !== null && lastLogged.text === text && now - lastLogged.at < LOG_THROTTLE_MS) return
  lastLogged = { text, at: now }
  log.warn('加载 `@` 引用候选失败', {
    op: 'read',
    where: 'hooks/useFileReferences.ts#refresh',
    fields: { query, ...errorFields(error) },
  })
}

export interface UseFileReferences {
  readonly items: readonly AtCandidate[]
  /**
   * 该批候选所属的**工作区根绝对路径**（宿主机形态）；`null` = 未知（拼绝对路径时退回相对）。
   */
  readonly root: string | null
  readonly status: FileRefStatus
  readonly error: string | null
  /** 强制重拉（忽略去抖与同 query 判断）。 */
  readonly reload: () => void
}

/**
 * 订阅某个会话工作目录下的 `@` 引用候选。
 * @param active - 弹层是否打开（false 时一切照旧不动，不发请求）。
 * @param sessionId - 当前会话 id；为空时回退到最近活跃会话。
 * @param query - `@` 之后的路径文本（空串 = 列工作区根部）。
 */
export function useFileReferences(
  active: boolean,
  sessionId: string | null | undefined,
  query: string,
): UseFileReferences {
  const [items, setItems] = useState<readonly AtCandidate[]>([])
  const [root, setRoot] = useState<string | null>(null)
  const [status, setStatus] = useState<FileRefStatus>('idle')
  const [error, setError] = useState<string | null>(null)

  const alive = useRef(true)
  /** 请求序号：回调回来时序号变了说明是过期响应，直接丢弃。 */
  const seq = useRef(0)
  /** 上一次成功返回的 query —— 同 query 不重复打后端。 */
  const lastQuery = useRef<string | null>(null)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const refresh = useCallback(
    async (force: boolean) => {
      const mine = ++seq.current
      // 同 query 且上次成功过 → 复用现有候选（后端索引没变，省一次往返；reload 可强制）
      if (!force && lastQuery.current === query) return
      try {
        const target = sessionId ?? (await resolveFallbackSession())
        if (target === null) throw new Error('当前没有可用会话，无法定位工作目录')
        if (!alive.current || mine !== seq.current) return
        // 根在候选返回前取好：文件选定是「读 listState → 拼绝对路径」的同步动作，
        // 拿到 chip 时根必须已经在手里（否则第一个文件只能写相对路径）。
        const cwd = await sessionCwdOf(target)
        if (!alive.current || mine !== seq.current) return
        const value = await client.listFileReferences(target, query)
        if (!alive.current || mine !== seq.current) return
        lastQuery.current = query
        setItems(value)
        setRoot(cwd)
        setStatus('ready')
        setError(null)
        log.debug("「@」引用候选已加载", {
          op: "read",
          where: "hooks/useFileReferences.ts#refresh",
          fields: { count: value.length, sessionId: target ?? "", query },
        })
      } catch (e: unknown) {
        if (!alive.current || mine !== seq.current) return
        logFailure(e, query)
        setError(errorText(e))
        // 有旧候选就继续用（可能只是这一层查不到），只有从未成功过才进入 error 态
        setStatus(lastQuery.current === null ? 'error' : 'ready')
      }
    },
    [query, sessionId],
  )

  useEffect(() => {
    if (!active) return
    setStatus((prev) => (prev === 'ready' ? prev : 'loading'))
    const timer = window.setTimeout(() => void refresh(false), query === '' ? 0 : DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [active, refresh, query])

  const reload = useCallback(() => {
    lastQuery.current = null
    setStatus('loading')
    void refresh(true)
  }, [refresh])

  return { items, root, status, error, reload }
}
