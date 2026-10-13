/**
 * 共享「会话列表」数据源 —— 左侧侧栏（AiSidebarWorkspaces）与工作空间浮层
 * （WorkspaceExplorer）订阅同一份数据，归档 / 置顶 / 改名后两边一起刷新，避免
 * 「侧栏拉一次就不动、浮层每次打开重新拉」导致的两处列表不一致（没有同步）。
 *
 * 实现：模块级单例 + 订阅（与 toastStore / modelStore 一致）。
 *  - 持有原始数据：DSH 会话摘要（`session/list`）+ dasep_session_meta 行 + DSH 归档集合。
 *  - 组件只负责**派生**：归档过滤、自定义标题、置顶集合；不要各自再拉一次。
 *  - 删除会话 = DSH 原生 `workspace/archiveSession`；归档集合由 `workspace/follow` 流推送，
 *    重启后也以它为准过滤，不再在 dasep_session_meta 里维护软删墓碑。
 */
import { useEffect, useSyncExternalStore } from "react";
import { createRpcClient } from "../dsh/client.ts";
import { createDshStreamClient } from "../dsh/stream.ts";
import type { SessionListItem } from "../dsh/types.ts";

/** dasep_session_meta 一行的前端视图（后端 SQLite 列：session_id/pinned/user_title/updated_at/version）。 */
export interface SessionMetaRow {
  session_id: string;
  pinned?: number;
  user_title?: string | null;
  updated_at?: number;
  version?: number;
}

/** workspace/follow 帧（baseline / archived / pinned）。只取归档集合。 */
interface WorkspaceFollowFrame {
  type?: string;
  value?: { archivedSessionIds?: unknown };
  archivedSessionIds?: unknown;
}

interface SessionListState {
  /** DSH `session/list` 的原始会话摘要（未过滤归档）。 */
  sessions: readonly SessionListItem[];
  /** dasep_session_meta 的全部行（置顶/改名；不含软删）。 */
  metaRows: SessionMetaRow[];
  /** DSH registry 的归档会话 id 集合（authoritative）。 */
  archivedIds: readonly string[];
}

let state: SessionListState = { sessions: [], metaRows: [], archivedIds: [] };
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;
let started = false;
let workspaceStreamStarted = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/** 订阅会话列表变更（供 useSessionList）。 */
export function subscribeSessionList(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前会话列表快照（引用随变更刷新，供 useSyncExternalStore）。 */
export function getSessionListSnapshot(): SessionListState {
  return state;
}

async function fetchAll(): Promise<void> {
  const rpc = createRpcClient();
  const [sessions, metaRows] = await Promise.all([
    rpc.listSessions().catch(() => [] as SessionListItem[]),
    rpc.listSessionMeta().catch(() => [] as SessionMetaRow[]),
  ]);
  state = { ...state, sessions, metaRows };
  emit();
}

/** 订阅 `workspace/follow`：首帧 baseline 带归档全集，之后 `archived` 帧替换全集。 */
function startWorkspaceFollow(): void {
  if (workspaceStreamStarted) return;
  workspaceStreamStarted = true;
  try {
    const streams = createDshStreamClient();
    streams.open({
      endpoint: "workspace/follow",
      payload: { args: {} },
      onItem: (raw: unknown) => {
        const frame = raw as WorkspaceFollowFrame;
        const rawIds =
          frame.type === "baseline"
            ? frame.value?.archivedSessionIds
            : frame.type === "archived"
              ? frame.archivedSessionIds
              : undefined;
        if (Array.isArray(rawIds) && rawIds.every((x) => typeof x === "string")) {
          state = { ...state, archivedIds: rawIds as string[] };
          emit();
        }
      },
      onError: () => {
        // 归档流断开不致命；下一次 refresh 时会话仍由 session/list 决定，
        // 已归档的暂时会重现，重连后 baseline 会纠正。
      },
    });
  } catch {
    // 流不可用则仅靠本地标记，不阻塞列表。
  }
}

/** 重新拉取会话列表与元数据（并发去重：同时多处调用只发一次请求）。 */
export function refreshSessionList(): Promise<void> {
  if (!inflight) {
    inflight = fetchAll().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/** 本地归档一条会话：从列表移除并登记进归档集合（确认删除后立即生效，无需等回包）。 */
export function markSessionLocallyDeleted(id: string): void {
  state = {
    sessions: state.sessions.filter((s) => s.sessionId !== id),
    archivedIds: state.archivedIds.includes(id)
      ? state.archivedIds
      : [...state.archivedIds, id],
    metaRows: state.metaRows,
  };
  emit();
}

/**
 * 本地恢复一条归档会话：从归档集合移除（撤销归档后立即生效，无需等回包）。
 * 与 `markSessionLocallyDeleted` 对称；用于撤销归档时不依赖 workspace/follow 帧。
 */
export function markSessionLocallyRestored(id: string): void {
  if (!state.archivedIds.includes(id)) return;
  state = { ...state, archivedIds: state.archivedIds.filter((x) => x !== id) };
  emit();
}

/**
 * 本地切换置顶（乐观更新；失败由调用方回滚）。
 *
 * ⚠️ 必须 upsert：会话在 dasep_session_meta 里**可能还没有行**（从没置顶/改过名/打过标签），
 * 此时 `map` 会静默失配 → 界面上「点了没反应」，直到窗口重新获得焦点触发 refreshSessionList 才生效。
 */
export function setSessionLocallyPinned(id: string, pinned: boolean): void {
  const exists = state.metaRows.some((m) => m.session_id === id);
  state = {
    ...state,
    metaRows: exists
      ? state.metaRows.map((m) => (m.session_id === id ? { ...m, pinned: pinned ? 1 : 0 } : m))
      : [...state.metaRows, { session_id: id, pinned: pinned ? 1 : 0 }],
  };
  emit();
}

/** 本地改名（乐观更新；失败由调用方回滚或重新拉取）。同样必须 upsert，理由见上。 */
export function setSessionLocallyTitle(id: string, title: string): void {
  const exists = state.metaRows.some((m) => m.session_id === id);
  state = {
    ...state,
    metaRows: exists
      ? state.metaRows.map((m) => (m.session_id === id ? { ...m, user_title: title } : m))
      : [...state.metaRows, { session_id: id, user_title: title }],
  };
  emit();
}

/**
 * Hook：订阅共享会话列表。首次挂载自动拉取一次 + 订阅 workspace/follow，
 * 并在窗口重新获得焦点 / 页面重新可见时再拉一次（新建会话在别处发生后回到窗口即同步）。
 */
export function useSessionList(): SessionListState {
  const snap = useSyncExternalStore(subscribeSessionList, getSessionListSnapshot);
  useEffect(() => {
    startWorkspaceFollow();
    if (!started) {
      started = true;
      void refreshSessionList();
    }
    const onVisible = () => {
      if (typeof document === "undefined" || !document.hidden) void refreshSessionList();
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return snap;
}
