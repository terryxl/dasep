/**
 * 会话「活动状态」全局 store —— 左侧会话行的三种显示状态由它统一裁决：
 *
 *   running → **不在当前会话**时显示绿色转圈（相对时间整块隐藏）；
 *   unread  → 后台跑完、用户还没看，显示绿色圆点（**替代**相对时间）；
 *   idle    → 正常显示相对时间（「刚刚 / N 分钟前」）。
 *
 * 数据来源与职责划分（模块级单例 + 订阅，与 sessionListStore / toastStore 一致）：
 *  - `running`：直接取自 sessionListStore 里 DSH `session/list` 的 `running` 字段，**无需新接口**。
 *  - `activeId`：当前打开的会话（App 的 `session` 上报；Chat 内部 fork / 新建后经 onSessionChange 同步）。
 *  - `lastReadAt`：会话「最后一次被看到时的 updatedAt」，**localStorage 持久化**（不入库，跨重启保留）。
 *  - 轮询：**仅在「存在非当前会话正在运行」期间**开启，定时 refreshSessionList()，
 *    让后台跑完的会话及时从「转圈」变「绿点」；全部空闲（或只剩当前会话在跑）立即停表。
 *    本地 SQLite 查询，毫秒级、开销可忽略。
 *  - 切换会话时刷新一次列表：切走那一刻才能拿到对方最新的 running，
 *    否则会漏掉「切走之后才跑起来」的情形（同窗口内切会话不会触发 focus 刷新）。
 *
 * 已读水位（lastReadAt）的语义 = 「我上次见到这条会话时它的更新时间」：
 *  - 首次见到的会话（包括刚新建 / 刚出现在列表里的）以**当时的 updatedAt** 作为初始水位
 *    → 避免第一次上线满屏绿点；
 *  - 当前会话（activeId）的水位持续跟进它的 updatedAt
 *    → 正在看的会话永远不算未读；
 *  - 其余会话运行结束、updatedAt 超过水位 → 未读（绿点）。
 */
import {  useEffect, useSyncExternalStore } from "react";
import {
  getSessionListSnapshot,
  refreshSessionList,
  subscribeSessionList,
} from "@dasep-ai/component";
import type { SessionListItem } from "@dasep-ai/component/src/chat-view/services/types.ts";

/** localStorage 键：会话 id → 已读水位（updatedAt）。 */
const LS_KEY = "dasep.session-last-read";
/** 轮询间隔：仅在有**后台会话**运行时开启。 */
const POLL_MS = 3000;

type LastReadMap = Record<string, number>;

/** 会话行右侧状态位（与时间三选一，互斥）。 */
export type SessionRowState = "running" | "unread";

function loadLastRead(): LastReadMap {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: LastReadMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

let activeId: string | null = null;
let lastReadAt: LastReadMap = loadLastRead();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let listUnsub: (() => void) | null = null;
let revision = 0;

/** 对外快照（引用稳定，供 useSyncExternalStore）。 */
export interface ActivitySnapshot {
  activeId: string | null;
  revision: number;
}

/** 内容变化时重建（useSyncExternalStore 比较引用是否变化）。 */
let snapshot: ActivitySnapshot = { activeId, revision };
const listeners = new Set<() => void>();

function emit(): void {
  revision += 1;
  snapshot = { activeId, revision };
  listeners.forEach((l) => l());
}

function persist(): void {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(lastReadAt));
  } catch {
    // 存储不可用（隐私模式 / 配额满）：降级为「本次进程内有效」，不阻塞界面。
  }
}

/** 把某会话的已读水位推到 `updatedAt`（只前进不后退）。返回是否有变化。 */
function advanceRead(id: string, updatedAt: number): boolean {
  const cur = lastReadAt[id];
  if (cur !== undefined && cur >= updatedAt) return false;
  lastReadAt = { ...lastReadAt, [id]: updatedAt };
  persist();
  return true;
}

/** 是否需要轮询：存在**非当前会话**正在运行。 */
function needsPolling(sessions: readonly SessionListItem[]): boolean {
  return sessions.some((s) => s.running && s.sessionId !== activeId);
}

function syncPolling(sessions: readonly SessionListItem[]): void {
  const need = needsPolling(sessions);
  if (need && pollTimer === null) {
    pollTimer = setInterval(() => {
      // ★ 这一轮只为刷新 running 状态 ⇒ 只拉 session/list，不陪跑元数据/墓碑
      //   （sessionListStore 内部有 AUX_TTL_MS 兜底，不会长期陈旧）。
      void refreshSessionList({ aux: false });
    }, POLL_MS);
  } else if (!need && pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** 会话列表变化：补新会话水位 → 推进当前会话水位 → 调整轮询。 */
function onSessions(sessions: readonly SessionListItem[]): void {
  let changed = false;

  // ① 新见到的会话：以当前 updatedAt 作为初始已读水位（避免「第一次上线满屏绿点」）。
  let fresh: LastReadMap | null = null;
  for (const s of sessions) {
    if (lastReadAt[s.sessionId] === undefined) {
      fresh = fresh ?? { ...lastReadAt };
      fresh[s.sessionId] = s.updatedAt;
    }
  }
  if (fresh) {
    lastReadAt = fresh;
    persist();
    changed = true;
  }

  // ② 当前会话：正在看 = 已读，水位持续跟进（跑着也跟进，切走后才可能变未读）。
  if (activeId) {
    const cur = sessions.find((s) => s.sessionId === activeId);
    if (cur && advanceRead(activeId, cur.updatedAt)) changed = true;
  }

  syncPolling(sessions);
  if (changed) emit();
}

/** 接管会话列表订阅（模块级单例，只做一次；随进程常驻，不随组件卸载取消）。 */
function ensureListSubscribed(): void {
  if (listUnsub) return;
  listUnsub = subscribeSessionList(() => {
    onSessions(getSessionListSnapshot().sessions);
  });
  // 立即用当前快照同步一次（hook 挂载时列表可能已经拉回来了）。
  onSessions(getSessionListSnapshot().sessions);
}

/** 订阅活动状态变更。 */
export function subscribeSessionActivity(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前活动状态快照（引用随变更刷新，供 useSyncExternalStore）。 */
export function getSessionActivitySnapshot(): { activeId: string | null; revision: number } {
  return snapshot;
}

/**
 * 设置当前打开的会话（App 的 `session`；null = 新建会话窗口）。
 * 切过去即视为已读（水位推到最新）→ 侧栏绿点立刻消失；并刷新一次列表拿到最新 running。
 */
export function setActiveSession(id: string | null): void {
  ensureListSubscribed();
  const sessions = getSessionListSnapshot().sessions;
  let changed = activeId !== id;
  activeId = id;
  if (id) {
    const cur = sessions.find((s) => s.sessionId === id);
    // 会话还没进列表（刚新建）时用当前时间当水位，避免它自己随后被判成未读。
    if (advanceRead(id, cur?.updatedAt ?? Date.now())) changed = true;
  }
  if (!changed) return;
  syncPolling(sessions);
  void refreshSessionList();
  emit();
}

/** 该行是否显示「运行中」转圈：在跑且**不是当前会话**（正在看的会话无需提示）。 */
export function sessionRowRunning(id: string, running: boolean): boolean {
  return running && id !== activeId;
}

/** 该行是否显示「未读」绿点：已跑完、不是当前会话、且已读水位落后于它的更新时间。 */
export function sessionRowUnread(id: string, updatedAt: number, running: boolean): boolean {
  if (running) return false;
  if (id === activeId) return false;
  const seen = lastReadAt[id];
  return seen === undefined ? true : updatedAt > seen;
}

/** 组合判定：给出该行的状态位（无状态 → undefined，正常显示时间）。 */
export function resolveSessionRowState(
  id: string,
  updatedAt: number,
  running: boolean,
): SessionRowState | undefined {
  if (sessionRowRunning(id, running)) return "running";
  if (sessionRowUnread(id, updatedAt, running)) return "unread";
  return undefined;
}

/** Hook：订阅活动状态（revision 变化即重渲染，用于重算每行的状态位）。 */
export function useSessionActivity(): { activeId: string | null; revision: number } {
  const snap = useSyncExternalStore(subscribeSessionActivity, getSessionActivitySnapshot);
  useEffect(() => {
    ensureListSubscribed();
  }, []);
  return snap;
}
