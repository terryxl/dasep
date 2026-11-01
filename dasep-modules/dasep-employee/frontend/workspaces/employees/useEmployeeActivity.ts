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
 * 会话列表快照本身（updatedAt / running）由共享 store 的后台轮询刷新；这里额外每 5s 拉一次
 * `refreshSessionList({ aux: false })`，因为员工页的「当前会话」不是壳的 session，
 * 不刷新就拿不到别人刚跑完的 updatedAt。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { refreshSessionList, resolveSessionRowState, sessionRunning, sessionUpdatedAt, setActiveSession, useSessionActivity, type SessionRowState } from '@dasep-ai/component'
import type { useEmployeeRpc, EmployeeChatSessionWire } from './services/employee.rpc'

type Rpc = ReturnType<typeof useEmployeeRpc>

/** 行的稳定键：员工 / 群聊共用一套（与侧栏 menuFor 的 `emp:` / `team:` 前缀一致）。 */
export type ActivityKey = `emp:${string}` | `team:${string}`

export interface EmployeeActivity {
  /** 直接查某行的状态位（undefined = 不显示任何标志）。 */
  stateOf: (key: ActivityKey) => SessionRowState | undefined
  /** 打开某行（单聊 / 群聊）→ 记为当前会话（已读 + 不显示转圈）。 */
  markActive: (key: ActivityKey) => void
  /** 离开某行 / 关闭页面 → 撤销当前会话。 */
  clearActive: () => void
}

/** 会话刷新间隔：员工页自己的「当前会话」不在壳的轮询里，靠这一拍把 updatedAt 追上来。 */
const POLL_MS = 5000

export function useEmployeeActivity(rpc: Rpc, enabled = true): EmployeeActivity {
  const activity = useSessionActivity()
  const [sessions, setSessions] = useState<readonly EmployeeChatSessionWire[]>([])
  const [activeKey, setActiveKey] = useState<ActivityKey | null>(null)
  const alive = useRef(true)

  const load = useCallback(async (): Promise<void> => {
    try {
      const rows = await rpc.chatSessions()
      if (!alive.current) return
      setSessions(rows)
      // 顺手让共享 store 的会话快照跟上（running / updatedAt 的唯一来源）。
      void refreshSessionList({ aux: false })
    } catch {
      // 后端未装配 / 桥不可用 → 保持上一次快照（不把标志闪没）
    }
  }, [rpc])

  useEffect(() => {
    alive.current = true
    if (!enabled) return () => {
      alive.current = false
    }
    void load()
    const timer = setInterval(() => {
      if (!document.hidden) void load()
    }, POLL_MS)
    return () => {
      alive.current = false
      clearInterval(timer)
    }
  }, [enabled, load])

  /** 员工单聊会话（chat/test 都算：试聊也是这个员工的会话）。 */
  const byEmployee = useMemo(() => {
    const map = new Map<string, EmployeeChatSessionWire>()
    for (const s of sessions) {
      if (s.chatKind !== 'chat' && s.chatKind !== 'test') continue
      const prev = map.get(s.employeeId)
      // 同一员工可能既有 chat 又有 test：取最近活跃那条（与侧栏排序口径一致）。
      if (prev === undefined || s.lastActiveAt > prev.lastActiveAt) map.set(s.employeeId, s)
    }
    return map
  }, [sessions])

  /** 群聊会话（sessionKey = teamId）。 */
  const byTeam = useMemo(() => {
    const map = new Map<string, EmployeeChatSessionWire>()
    for (const s of sessions) {
      if (s.chatKind !== 'team') continue
      const prev = map.get(s.sessionKey)
      if (prev === undefined || s.lastActiveAt > prev.lastActiveAt) map.set(s.sessionKey, s)
    }
    return map
  }, [sessions])

  const sessionOf = useCallback(
    (key: ActivityKey): EmployeeChatSessionWire | undefined =>
      key.startsWith('emp:') ? byEmployee.get(key.slice(4)) : byTeam.get(key.slice(5)),
    [byEmployee, byTeam],
  )

  /**
   * 切行即「已读」：把该行的 sessionId 报给共享 store。
   *
   * 会话还没建出来（第一次点开、chatOpen 还没返回）时先记下 activeKey；
   * `sessions` 更新后下面的 effect 会补报一次 —— 否则新会话第一轮回复永远算未读。
   */
  const markActive = useCallback(
    (key: ActivityKey): void => {
      setActiveKey(key)
      const hit = sessionOf(key)
      if (hit !== undefined) setActiveSession(hit.sessionId, 'employee')
      void refreshSessionList({ aux: false })
    },
    [sessionOf],
  )

  const clearActive = useCallback((): void => {
    setActiveKey(null)
    setActiveSession(null, 'employee')
  }, [])

  // 当前行拿到 sessionId 之后补报（打开时可能还没有会话行）。
  useEffect(() => {
    if (activeKey === null) return
    const hit = sessionOf(activeKey)
    if (hit !== undefined) setActiveSession(hit.sessionId, 'employee')
  }, [activeKey, sessionOf])

  const stateOf = useCallback(
    (key: ActivityKey): SessionRowState | undefined => {
      const hit = sessionOf(key)
      if (hit === undefined) return undefined
      // revision 是重算触发器（running / 水位都在共享 store 里变），引用它是为了让 React 重算。
      void activity.revision
      return resolveSessionRowState(hit.sessionId, sessionUpdatedAt(hit.sessionId, hit.lastActiveAt), sessionRunning(hit.sessionId))
    },
    [activity.revision, sessionOf],
  )

  return { stateOf, markActive, clearActive }
}
