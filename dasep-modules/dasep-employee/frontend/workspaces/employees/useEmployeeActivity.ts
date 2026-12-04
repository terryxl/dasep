/**
 * 员工 / 群聊头像行的活动标志（「正在回复中」「未查看消息」）。
 *
 * ## 为什么不在这里重写判定
 *
 * 主程序左侧「工作空间 → 对话」已经有一套成熟口径（见
 * `@dasep-ai/component` 的 `chat-view/store/sessionActivityStore.ts`）：running 取 DSH
 * `session/list` 的 `running`、未读取「已读水位 vs updatedAt」、当前会话豁免、后台轮询节奏。
 * 这套判定 2026-11-01 已下沉到组件库，本文件只做**适配**：
 *
 *  1. 问后端要「员工/群聊 → DSH sessionId」这张表（`employee/chatSessions`）；
 *  2. 把 sessionId 交给共享 store 判 running / unread；
 *  3. 打开某条单聊 / 群聊时把它的 sessionId 报给 store（owner = `employee`），
 *     这样「正在看的那条」永远不算未读，也不会因为壳把 session 置空而互相覆盖。
 *
 * 会话列表快照本身（updatedAt / running）由共享 store 维护：主程序的 `$events` 增量帧
 * （`api-session/status`、`api-session/activity`）写入后，这里只订阅即可。原先这里每 5s 补拉
 * 一次 `refreshSessionList({ aux: false })`（共 198KB/次），2026-11-14 已撤除。
 *
 * ## 为什么连这张映射表的 5s 轮询也撤了（2026-11-14）
 *
 * 之前每 5s 调一次 `employee/chatSessions` 只为两件事：
 *  1. 拿到员工/群聊 → sessionId 的**绑定关系**（只在「第一次点开某员工」时新增一条）；
 *  2. 拿 `lastActiveAt` 当 updatedAt 的**兜底**（真实的 `updatedAt` 已经由 `$events` 推上来，
 *     `sessionUpdatedAt(id, fallback)` 优先读共享快照，兜底值只在快照缺行时才用到）。
 *
 * 两件事都不需要定时器：绑定关系由**用户动作**产生（本文件的 `markActive` 在没命中映射时补拉一次），
 * 兜底值只影响「快照里没有该会话」这一瞬。所以现在改成事件驱动：
 *  - 挂载拉一次；
 *  - 窗口重新可见 / 获得焦点时补拉（≥2s 节流，防抖风暴）—— 覆盖"别处新建了员工会话"；
 *  - `markActive` 命中不到映射时补拉一次 —— 覆盖"第一次点开该员工、后端刚建出会话"。
 *
 * ## 2026-11-15：撤掉 5s 轮询后仍出现的「1.6s / 38 次」风暴
 *
 * 后端日志实测：点开群聊后 `employee/chatSessions` 以 20–30ms 间隔连续打 38 次，
 * 这是 **React effect 死循环**，跟定时器无关。闭环：
 *
 * ```
 * load() → setSessions(新数组，哪怕内容一模一样)
 *        → byEmployee/byTeam (useMemo) → sessionOf → markActive 引用全换
 *        → Employees.tsx 的上报 effect 依赖 markActive ⇒ 重跑
 *        → markActive('team:…') 未命中映射 ⇒ void load()   ← 回到起点
 * ```
 *
 * 只要后端暂时没有该行的绑定（群聊会话懒建、行被标 closed …），就会无限转下去。
 * 三处加固，任何一处都能掐断闭环：
 *  1. **`markActive` 不依赖 `sessions`**：改从 `sessionsRef` 读，函数引用只随稳定的 `rpc` 变，
 *     Employees.tsx 的 effect 就只由真正的用户动作（`chatFor` / `selectedTeamId`）驱动；
 *  2. **未命中补拉有配额**：同一行最多 2 次、间隔 ≥600ms，后端永远没有该行也不会反复请求；
 *  3. **`load` 单飞 + 内容比对**：在途请求复用同一 Promise；返回内容未变时保留旧 state 引用，
 *     避免下游 useMemo / useCallback 无谓换引用（顺带减少整页重渲染）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { resolveSessionRowState, sessionRunning, sessionUpdatedAt, setActiveSession, useSessionActivity, type SessionRowState } from '@dasep-ai/component'
import type { useEmployeeRpc, EmployeeChatSessionWire } from './services/employee.rpc'

type Rpc = ReturnType<typeof useEmployeeRpc>

type Rows = readonly EmployeeChatSessionWire[]

/** 行的稳定键：员工 / 群聊共用一套（与侧栏 menuFor 的 `emp:` / `team:` 前缀一致）。 */
export type ActivityKey = `emp:${string}` | `team:${string}`

export interface EmployeeActivity {
  /** 直接查某行的状态位（undefined = 不显示任何标志）。 */
  stateOf: (key: ActivityKey) => SessionRowState | undefined
  /**
   * 该行会话的「最后活动时间」（ms）：单聊取 chat/test 里最大，群聊取 team 会话的。
   *
   * 2026-11-25：侧栏排序要用"最新问答"而不是只靠一次性拉回来的 conversations ——
   * 这里的数据由 session activity 事件流 + focus/markActive 补拉驱动，比 conversations 新鲜。
   */
  lastActiveAtOf: (key: ActivityKey) => number | undefined
  /** 会话数据的变更计数：下游据此重算排序（值本身无意义，只当依赖项）。 */
  revision: number
  /** 打开某行（单聊 / 群聊）→ 记为当前会话（已读 + 不显示转圈）。 */
  markActive: (key: ActivityKey) => void
  /** 离开某行 / 关闭页面 → 撤销当前会话。 */
  clearActive: () => void
}

/**
 * 焦点补拉的最小间隔。
 * 只为挡住「连点窗口 / 切前后台来回抖」造成的风暴，不是轮询节奏 —— 稳态下完全不触发。
 */
const MIN_RELOAD_GAP_MS = 2000

/** 未命中补拉：同一行至少隔这么久才允许再来一次。 */
const MISS_RELOAD_GAP_MS = 600
/** 未命中补拉：同一行整个挂载期最多几次（覆盖「后端刚建会话」的一次竞态就够）。 */
const MISS_RELOAD_MAX = 2

/**
 * 内容比对：RPC 每次都返回**新数组**，但绝大多数时候内容一模一样。
 * 内容没变就保留旧 state 引用，否则下游 `useMemo` / `useCallback` 会整串换引用。
 */
function sameRows(a: Rows, b: Rows): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.employeeId !== y.employeeId ||
      x.chatKind !== y.chatKind ||
      x.sessionKey !== y.sessionKey ||
      x.sessionId !== y.sessionId ||
      x.lastActiveAt !== y.lastActiveAt ||
      (x.messageCount ?? 0) !== (y.messageCount ?? 0) ||
      (x.lastAutoAt ?? 0) !== (y.lastAutoAt ?? 0)
    ) return false
  }
  return true
}

/**
 * 从一份映射表里查某行（与原先 byEmployee / byTeam 两个 useMemo 完全同口径）：
 *  - `emp:` 取该员工 chat / test 里 lastActiveAt 最大的一条；
 *  - `team:` 取 chatKind='team' 且 sessionKey=teamId 里 lastActiveAt 最大的一条。
 *
 * 抽成纯函数是为了让 `markActive` 可以直接读 ref（`sessionsRef.current`），
 * 不必把 `sessionOf`（依赖 sessions state）挂进自己的依赖数组。
 */
function lookup(rows: Rows, key: ActivityKey): EmployeeChatSessionWire | undefined {
  if (key.startsWith('emp:')) {
    const employeeId = key.slice(4)
    /**
     * 2026-11-27 修：单聊行**优先取 chat 主线**，test（试聊）只在没有主线时才用。
     *
     * 原先两种 kind 混在一起按 lastActiveAt 取最大 —— 试聊会话比主线新的时候，状态位就挂到了
     * 试聊会话上，而点开员工看到的是 chat 主线：于是「左栏有绿点、点进去什么都没有」。
     * 行的状态位必须与点开的目标会话一致。
     */
    const pick = (kinds: EmployeeChatSessionWire['chatKind'][]): EmployeeChatSessionWire | undefined => {
      let best: EmployeeChatSessionWire | undefined
      for (const s of rows) {
        if (!kinds.includes(s.chatKind)) continue
        if (s.employeeId !== employeeId) continue
        if (best === undefined || s.lastActiveAt > best.lastActiveAt) best = s
      }
      return best
    }
    return pick(['chat']) ?? pick(['test'])
  }
  const teamId = key.slice(5)
  let best: EmployeeChatSessionWire | undefined
  for (const s of rows) {
    if (s.chatKind !== 'team' || s.sessionKey !== teamId) continue
    if (best === undefined || s.lastActiveAt > best.lastActiveAt) best = s
  }
  return best
}

export function useEmployeeActivity(rpc: Rpc, enabled = true): EmployeeActivity {
  const activity = useSessionActivity()
  const [sessions, setSessions] = useState<Rows>([])
  const [activeKey, setActiveKey] = useState<ActivityKey | null>(null)
  const alive = useRef(true)
  const lastLoadAt = useRef(0)

  /** 映射表的最新值（与 state 同步）。markActive 读它 ⇒ 不随 sessions 换引用。 */
  const sessionsRef = useRef<Rows>([])
  /** 在途的 load：focus 事件与 markActive 补拉叠加时合并成一次请求。 */
  const inflight = useRef<Promise<void> | null>(null)
  /** 未命中补拉的配额记录（按行）。 */
  const missReload = useRef<{ key: ActivityKey; at: number; count: number } | null>(null)

  const load = useCallback((): Promise<void> => {
    if (inflight.current !== null) return inflight.current
    lastLoadAt.current = Date.now()
    const request = (async () => {
      try {
        const rows = await rpc.chatSessions()
        if (!alive.current) return
        sessionsRef.current = rows
        // 内容未变 ⇒ 保持旧引用，下游 useMemo / useCallback 不换引用（掐断循环的第 3 环）。
        setSessions((prev) => (sameRows(prev, rows) ? prev : rows))
      } catch {
        // 后端未装配 / 桥不可用 → 保持上一次快照（不把标志闪没）
      }
    })()
    inflight.current = request
    void request.finally(() => {
      if (inflight.current === request) inflight.current = null
    })
    return request
  }, [rpc])

  useEffect(() => {
    alive.current = true
    if (!enabled) return () => {
      alive.current = false
    }
    void load()
    // 事件驱动补拉：窗口重新可见才拉，且 ≥2s 节流。没有 setInterval。
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.hidden) return
      if (Date.now() - lastLoadAt.current < MIN_RELOAD_GAP_MS) return
      void load()
    }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive.current = false
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [enabled, load])

  /** 渲染期用的查表（依赖 state，内容变了才换引用）。 */
  const sessionOf = useCallback(
    (key: ActivityKey): EmployeeChatSessionWire | undefined => lookup(sessions, key),
    [sessions],
  )

  /**
   * 切行即「已读」：把该行的 sessionId 报给共享 store。
   *
   * ⚠️ 这个函数必须保持**引用稳定**：Employees.tsx 的上报 effect 依赖它，
   * 一旦它随 sessions 变化，effect 就会在每次 load 后重跑，而未命中分支又要补拉 ⇒ 死循环。
   * 所以这里读 `sessionsRef` 而不是 `sessionOf`。
   *
   * 会话还没建出来（第一次点开、chatOpen 还没返回）时先记下 activeKey；
   * `sessions` 更新后下面的 effect 会补报一次 —— 否则新会话第一轮回复永远算未读。
   */
  const markActive = useCallback(
    (key: ActivityKey): void => {
      setActiveKey(key)
      const hit = lookup(sessionsRef.current, key)
      if (hit !== undefined) {
        setActiveSession(hit.sessionId, 'employee')
        return
      }
      // 没命中映射：可能是第一次点开该员工，后端刚建出会话。补拉一次把绑定拿回来，
      // 但**必须限流** —— 后端若始终没有这一行，不能让 effect 重跑把它变成 RPC 风暴。
      const now = Date.now()
      const rec = missReload.current
      const sameKey = rec !== null && rec.key === key
      const allowed = !sameKey || (rec!.count < MISS_RELOAD_MAX && now - rec!.at >= MISS_RELOAD_GAP_MS)
      if (!allowed) return
      missReload.current = { key, at: now, count: sameKey ? rec!.count + 1 : 1 }
      void load()
    },
    [load],
  )

  const clearActive = useCallback((): void => {
    setActiveKey(null)
    setActiveSession(null, 'employee')
    // 离开当前行后允许下次切回来重新补拉一次（配额按「一次打开」计算）。
    missReload.current = null
  }, [])

  // 当前行拿到 sessionId 之后补报（打开时可能还没有会话行）。
  // 依赖 sessions 而非 sessionOf 的函数身份：内容变化（含首次拿到绑定）才重跑。
  useEffect(() => {
    if (activeKey === null) return
    const hit = sessionOf(activeKey)
    if (hit !== undefined) {
      setActiveSession(hit.sessionId, 'employee')
      missReload.current = null
    }
  }, [activeKey, sessionOf])

  const stateOf = useCallback(
    (key: ActivityKey): SessionRowState | undefined => {
      const hit = sessionOf(key)
      if (hit === undefined) return undefined
      // revision 是重算触发器（running / 水位都在共享 store 里变），引用它是为了让 React 重算。
      void activity.revision
      /**
       * 2026-11-27 两条收敛（用户实报「第一次进来显示绿点，但里面没有信息」）：
       *  ① **空会话不算未读**：后端给了 messageCount，一条对话都没有的会话（chatOpen 刚建出来）
       *     不该亮绿点 —— 否则新员工的空会话永远是「未读」，点进去一片空白。
       *  ② **正在看的这条永远不显示状态位**：共享 store 的 isActive 豁免依赖 sessionId 精确命中，
       *     行→会话的映射一旦漂移（试聊/重开），豁免就会失效；这里用共享 activeId 再兜一道。
       */
      if ((hit.messageCount ?? 0) === 0) return undefined
      if (activity.activeId !== null && activity.activeId === hit.sessionId) return undefined
      const updatedAt = sessionUpdatedAt(hit.sessionId, hit.lastActiveAt)
      const running = sessionRunning(hit.sessionId)
      const state = resolveSessionRowState(hit.sessionId, updatedAt, running)
      /**
       * 2026-12-04：后台注入轮次（Lead 选择框回执 / 任务收口 / 会议提醒）会让模型自动回一轮，
       * 会话 updatedAt 被推进，但真人并没有新对话要看。最后一轮属于自动注入 ⇒ 不亮未读绿点；
       * 仍在跑的会话保留转圈（那是真实执行状态，不是未读）。
       */
      if (state === 'unread' && (hit.lastAutoAt ?? 0) > 0 && updatedAt <= hit.lastAutoAt!) return undefined
      return state
    },
    [activity.revision, activity.activeId, sessionOf],
  )

  const lastActiveAtOf = useCallback(
    (key: ActivityKey): number | undefined => {
      // 与 stateOf 同口径：会话行 lastActiveAt + 共享 store 的水位（取大者，
      // 因为 store 里可能已有更新的活动时间而库里还没回写）。
      const hit = sessionOf(key)
      if (hit === undefined) return undefined
      void activity.revision
      return Math.max(hit.lastActiveAt, sessionUpdatedAt(hit.sessionId, hit.lastActiveAt))
    },
    [activity.revision, sessionOf],
  )

  return { stateOf, lastActiveAtOf, revision: activity.revision, markActive, clearActive }
}
