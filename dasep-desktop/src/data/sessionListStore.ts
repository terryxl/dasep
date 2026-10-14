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

/**
 * 「真删除」会话的本地墓碑。
 *
 * DSH 原生没有删除会话的 API（归档 ≠ 删除，文件保留）；dasep 的删除桥绕过 DSH 直接删
 * 磁盘文件，但 DSH 内存里的 live 会话对象并未驱逐 —— `session/list` 在 **DSH 进程重启前**
 * 仍会把它返回来（corpus 对 live 会话无条件收录），导致刷新后浮层「删了又出现」、点击还会
 * 把它复活。墓碑持续把这类僵尸从 `fetchAll` 结果里过滤掉；DSH 重启后服务端不再返回，
 * `fetchAll` 会顺手把过期的墓碑清掉（见 `pruneTombstones`）。
 *
 * 持久化到 localStorage（key 见 `TOMBSTONE_KEY`）：模块级 Set 只活在本页面生命周期，
 * 刷新页面就丢了；而僵尸在 DSH 重启前一直存在，所以墓碑必须跨页面刷新存活。
 */
const TOMBSTONE_KEY = "dasep.sessionList.deletedTombstones";
const deletedTombstones = new Set<string>(loadTombstones());

function loadTombstones(): string[] {
  try {
    const raw = window.localStorage.getItem(TOMBSTONE_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveTombstones(): void {
  try {
    window.localStorage.setItem(TOMBSTONE_KEY, JSON.stringify([...deletedTombstones]));
  } catch {
    // 存储不可用（隐私模式等）：墓碑退化为页面生命周期内有效，可接受。
  }
}

/** 从墓碑集合里清掉「服务端已不再返回」的 id（DSH 重启后僵尸消失，墓碑过期）。 */
function pruneTombstones(sessions: readonly SessionListItem[]): void {
  if (deletedTombstones.size === 0) return;
  const live = new Set(sessions.map((s) => s.sessionId));
  let changed = false;
  for (const id of deletedTombstones) {
    if (!live.has(id)) {
      deletedTombstones.delete(id);
      changed = true;
    }
  }
  if (changed) saveTombstones();
}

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
  // 会话拉取失败（catch → null）时**不**做墓碑过滤/清理：空结果 ≠ 服务端真没有，
  // 误清墓碑会让僵尸在下次成功拉取时重新冒出来。
  const [sessionsResult, metaRows] = await Promise.all([
    rpc.listSessions().then(
      (v) => v,
      () => null,
    ),
    rpc.listSessionMeta().catch(() => [] as SessionMetaRow[]),
  ]);
  if (sessionsResult === null) {
    state = { ...state, metaRows };
    emit();
    return;
  }
  // 墓碑过滤：真删除过的会话，即便 DSH 在重启前仍把僵尸记录返回来，也不进任何界面。
  const visible =
    deletedTombstones.size === 0 ? sessionsResult : sessionsResult.filter((s) => !deletedTombstones.has(s.sessionId));
  // ⚠️ 传**未过滤的服务端原始结果**，不能传 `visible`：僵尸仍在服务端返回 ⇒ 必然不在
  // `visible` 里 ⇒ 会被误判「已过期」当场清掉，墓碑等于没记（下一次 refresh 就复活）。
  // 「过期」的判据是「服务端不再返回」，不是「界面不显示」。
  pruneTombstones(sessionsResult);
  state = { ...state, sessions: visible, metaRows };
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
 * 真删除一条会话（不可恢复）：在归档处理之上**额外记墓碑**。
 *
 * 只有真删除走这里；归档（可撤销）走 `markSessionLocallyDeleted`，否则归档的会话
 * 会被墓碑永久过滤、浮层里「已归档」的行和撤销归档都会失效。
 */
export function markSessionDeleted(id: string): void {
  deletedTombstones.add(id);
  saveTombstones();
  markSessionLocallyDeleted(id);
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
