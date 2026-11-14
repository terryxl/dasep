/**
 * 会话「活动状态」全局 store —— 会话行的三种显示状态由它统一裁决：
 *
 *   running → **不在当前会话**时显示「正在回复中」（转圈）；
 *   unread  → 后台跑完、用户还没看，显示「未查看消息」（圆点）；
 *   idle    → 什么都不显示（正常行）。
 *
 * ## 为什么在 component 而不是壳里（2026-11-01 下沉）
 *
 * 主程序左侧「工作空间 → 对话」与数字员工侧栏（员工 / 群聊头像行）需要**同一套判定**：
 * 「哪条会话在跑」「我看到了哪一条」。两边各写一份必然漂移（阈值、水位、当前会话豁免全都会
 * 慢慢长出差异），所以真源放这里，壳与模块前端都从这里取。
 *
 * 数据来源与职责划分（模块级单例 + 订阅，与 sessionListStore / toastStore 一致）：
 *  - `running`：直接取自 sessionListStore 里 DSH `session/list` 的 `running` 字段，**无需新接口**。
 *  - `activeId`：当前打开的会话（壳的 App / 数字员工的当前单聊或群聊上报）；
 *    **可以注册多个**（两个界面可能同时各开一条），任一命中即视为「正在看」。
 *  - `lastReadAt`：会话「最后一次被看到时的 updatedAt」，**localStorage 持久化**（不入库，跨重启保留）。
 *  - 轮询：**仅在「存在非当前会话正在运行」期间**开启，定时 refreshSessionList()，
 *    让后台跑完的会话及时从「转圈」变「圆点」；全部空闲（或只剩当前会话在跑）立即停表。
 *
 * 已读水位（lastReadAt）的语义 = 「我上次见到这条会话时它的更新时间」：
 *  - 首次见到的会话（包括刚新建 / 刚出现在列表里的）以**当时的 updatedAt** 作为初始水位
 *    → 避免第一次上线满屏圆点；
 *  - 当前会话的水位持续跟进它的 updatedAt → 正在看的会话永远不算未读；
 *  - 其余会话运行结束、updatedAt 超过水位 → 未读。
 */
import { useEffect, useSyncExternalStore } from 'react'
import { getDefaultLogger } from '@dasep-ai/common'
import { errorFields } from '../services/log.ts'
import { getSessionListSnapshot, refreshSessionList, sessionListPullAgeMs, subscribeSessionList } from './sessionListStore.ts'
import type { SessionListItem } from '../services/types.ts'

const log = getDefaultLogger('dasep-ui.session-activity')

/** localStorage 键：会话 id → 已读水位（updatedAt）。 */
const LS_KEY = 'dasep.session-last-read'
/** 轮询间隔：仅在有**后台会话**运行时开启。 */
const POLL_MS = 3000

type LastReadMap = Record<string, number>

/** 会话行状态位（与相对时间三选一，互斥）。 */
export type SessionRowState = 'running' | 'unread'

function loadLastRead(): LastReadMap {
  try {
    const raw = localStorage.getItem(LS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const out: LastReadMap = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
    return out
  } catch (err) {
    log.debug("读取会话已读水位失败（降级为空）", {
      op: "read",
      where: "store/sessionActivityStore.ts#loadLastRead",
      fields: errorFields(err),
    })
    return {}
  }
}

/**
 * activeId 是**按来源分槽**的（owner → sessionId）：壳的工作空间侧栏与数字员工工作台会同时存在
 * 各自的「当前打开」，单值/单集合都会互相覆盖（一方关掉就把另一方正在看的那条清成未读）。
 * 判定口径：**任一方正在看**即视为「已读」，不显示圆点。
 */
const activeByOwner = new Map<string, string>()
let lastReadAt: LastReadMap = loadLastRead()
let pollTimer: ReturnType<typeof setInterval> | null = null
let listUnsub: (() => void) | null = null
let revision = 0

/** 对外快照（引用稳定，供 useSyncExternalStore）。 */
export interface ActivitySnapshot {
  activeId: string | null
  revision: number
}

/** 内容变化时重建（useSyncExternalStore 比较引用是否变化）。 */
let snapshot: ActivitySnapshot = { activeId: null, revision }
const listeners = new Set<() => void>()

function emit(): void {
  revision += 1
  snapshot = { activeId: firstActive(), revision }
  listeners.forEach((l) => l())
}

function activeIds(): Set<string> {
  return new Set(activeByOwner.values())
}

/** 主「当前会话」（只用于展示 / 单值语义兼容；判定请用 isActive）。 */
function firstActive(): string | null {
  const first = activeIds().values().next()
  return first.done === true ? null : first.value
}

function isActive(id: string): boolean {
  for (const v of activeByOwner.values()) if (v === id) return true
  return false
}

function persist(): void {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(lastReadAt))
  } catch (err) {
    // 存储不可用（隐私模式 / 配额满）：降级为「本次进程内有效」，不阻塞界面。
    log.debug("持久化会话已读水位失败（降级为本次进程内有效）", {
      op: "write",
      where: "store/sessionActivityStore.ts#persist",
      fields: errorFields(err),
    })
  }
}

/** 把某会话的已读水位推到 `updatedAt`（只前进不后退）。返回是否有变化。 */
function advanceRead(id: string, updatedAt: number): boolean {
  const cur = lastReadAt[id]
  if (cur !== undefined && cur >= updatedAt) return false
  lastReadAt = { ...lastReadAt, [id]: updatedAt }
  persist()
  return true
}

/** 是否需要轮询：存在**非当前会话**正在运行。 */
function needsPolling(sessions: readonly SessionListItem[]): boolean {
  return sessions.some((s) => s.running && !isActive(s.sessionId))
}

function syncPolling(sessions: readonly SessionListItem[]): void {
  const need = needsPolling(sessions)
  if (need && pollTimer === null) {
    pollTimer = setInterval(() => {
      // ★ 这一轮只为刷新 running 状态 ⇒ 只拉 session/list，不陪跑元数据/墓碑
      //   （sessionListStore 内部有 AUX_TTL_MS 兜底，不会长期陈旧）。
      // ★ 合并外部刷新：距上次列表拉取 < 一个轮询周期（focus / visibilitychange /
      //   切会话刚触发过刷新）时跳过这一拍 —— 那份刷新已带回最新 running，无需再拉全量 198KB。
      //   后台会话静默期没有外部刷新，仍每 POLL_MS 真拉一次，running 检测灵敏度不变。
      if (sessionListPullAgeMs() < POLL_MS) return
      void refreshSessionList({ aux: false })
    }, POLL_MS)
  } else if (!need && pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

/** 会话列表变化：补新会话水位 → 推进当前会话水位 → 调整轮询。 */
function onSessions(sessions: readonly SessionListItem[]): void {
  let changed = false

  // ① 新见到的会话：以当前 updatedAt 作为初始已读水位（避免「第一次上线满屏圆点」）。
  let fresh: LastReadMap | null = null
  for (const s of sessions) {
    if (lastReadAt[s.sessionId] === undefined) {
      fresh = fresh ?? { ...lastReadAt }
      fresh[s.sessionId] = s.updatedAt
    }
  }
  if (fresh) {
    lastReadAt = fresh
    persist()
    changed = true
  }

  // ② 当前会话：正在看 = 已读，水位持续跟进（跑着也跟进，切走后才可能变未读）。
  for (const id of activeIds()) {
    const cur = sessions.find((s) => s.sessionId === id)
    if (cur && advanceRead(id, cur.updatedAt)) changed = true
  }

  syncPolling(sessions)
  if (changed) emit()
}

/** 接管会话列表订阅（模块级单例，只做一次；随进程常驻，不随组件卸载取消）。 */
function ensureListSubscribed(): void {
  if (listUnsub) return
  listUnsub = subscribeSessionList(() => {
    onSessions(getSessionListSnapshot().sessions)
  })
  // 立即用当前快照同步一次（hook 挂载时列表可能已经拉回来了）。
  onSessions(getSessionListSnapshot().sessions)
}

/** 订阅活动状态变更。 */
export function subscribeSessionActivity(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
  }
}

/** 当前活动状态快照（引用随变更刷新，供 useSyncExternalStore）。 */
export function getSessionActivitySnapshot(): ActivitySnapshot {
  return snapshot
}

/**
 * 设置 / 清除某个来源的「当前打开的会话」（壳 App 的 `session`、数字员工工作台的当前单聊/群聊）。
 *
 * @param id    会话 id；`null` = 该来源当前没在看任何会话
 * @param owner 来源槽位（`'shell'` / `'employee'` …）。同一来源只有一条「当前」，
 *              不同来源互不干扰 —— 否则一方关掉就把另一方正在看的会话标成未读。
 * 切过去即视为已读（水位推到最新）→ 圆点立刻消失；并刷新一次列表拿到最新 running。
 */
export function setActiveSession(id: string | null, owner = 'shell'): void {
  ensureListSubscribed()
  const sessions = getSessionListSnapshot().sessions
  const before = firstActive()
  let changed = false
  const prev = activeByOwner.get(owner)
  if (id === null) {
    if (prev !== undefined) {
      activeByOwner.delete(owner)
      changed = true
    }
  } else if (prev !== id) {
    activeByOwner.set(owner, id)
    changed = true
  }
  if (id !== null) {
    const cur = sessions.find((s) => s.sessionId === id)
    // 会话还没进列表（刚新建）时用当前时间当水位，避免它自己随后被判成未读。
    if (advanceRead(id, cur?.updatedAt ?? Date.now())) changed = true
  }
  if (!changed && before === firstActive()) return
  syncPolling(sessions)
  void refreshSessionList()
  log.debug("设置当前会话归属", {
    op: "set",
    where: "store/sessionActivityStore.ts#setActiveSession",
    fields: { owner, id, changed },
  })
  emit()
}

/** 只退掉指定的一条「当前会话」（任何来源持有它都退掉；不存在时无副作用）。 */
export function clearActiveSession(id: string): void {
  let changed = false
  for (const [owner, sid] of [...activeByOwner.entries()]) {
    if (sid !== id) continue
    activeByOwner.delete(owner)
    changed = true
  }
  if (!changed) return
  syncPolling(getSessionListSnapshot().sessions)
  log.debug("清除当前会话归属", {
    op: "clear",
    where: "store/sessionActivityStore.ts#clearActiveSession",
    fields: { id },
  })
  emit()
}

/** 该行是否显示「运行中」转圈：在跑且**不是当前会话**（正在看的会话无需提示）。 */
export function sessionRowRunning(id: string, running: boolean): boolean {
  return running && !isActive(id)
}

/** 该行是否显示「未读」圆点：已跑完、不是当前会话、且已读水位落后于它的更新时间。 */
export function sessionRowUnread(id: string, updatedAt: number, running: boolean): boolean {
  if (running) return false
  if (isActive(id)) return false
  const seen = lastReadAt[id]
  return seen === undefined ? true : updatedAt > seen
}

/** 组合判定：给出该行的状态位（无状态 → undefined，正常显示时间）。 */
export function resolveSessionRowState(
  id: string,
  updatedAt: number,
  running: boolean,
): SessionRowState | undefined {
  if (sessionRowRunning(id, running)) return 'running'
  if (sessionRowUnread(id, updatedAt, running)) return 'unread'
  return undefined
}

/** 该会话的最新 updatedAt（取自会话列表快照；列表里没有 → 调用方给的兜底值）。 */
export function sessionUpdatedAt(id: string, fallback = 0): number {
  const hit = getSessionListSnapshot().sessions.find((s) => s.sessionId === id)
  return hit === undefined ? fallback : hit.updatedAt
}

/** 该会话当前是否在跑（取自会话列表快照；列表里没有 → false）。 */
export function sessionRunning(id: string): boolean {
  const hit = getSessionListSnapshot().sessions.find((s) => s.sessionId === id)
  return hit === undefined ? false : hit.running
}

/** Hook：订阅活动状态（revision 变化即重渲染，用于重算每行的状态位）。 */
export function useSessionActivity(): { activeId: string | null; revision: number } {
  const snap = useSyncExternalStore(subscribeSessionActivity, getSessionActivitySnapshot)
  useEffect(() => {
    ensureListSubscribed()
  }, [])
  return snap
}
