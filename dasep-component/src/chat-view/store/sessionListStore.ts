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
 *  - **真删除**（不可恢复）= 宿主编排桥 `dasep-session/delete` + 墓碑过滤：
 *    「删过」这件事记在 host 落盘的全局墓碑（`<dasep home>/session-tombstones.json`）与
 *    本 origin 的 localStorage 里，两者并集后过滤 `session/list` 结果 —— 因为 DSH 没有
 *    驱逐会话的远端 API，进程内的活会话对象会让 `session/list` 在重启前持续把它返回来。
 */
import { useEffect, useSyncExternalStore } from "react";
import { createRpcClient } from "../services/client.ts";
import { getSharedStreamClient } from "../services/stream.ts";
import { openSessionEvents } from "../services/events.ts";
import {
  createDshSessionList,
  type DshListMutation,
  type DshSessionRow,
} from "./dsh/sessionList.ts";
import { nextUnchangedStreak, sessionListFingerprint, shouldSkipRefresh } from "./sessionListThrottle.ts";
import { invalidateSessionMetaCache } from "./sessionStateStore.ts";
import { getDefaultLogger } from "@dasep-ai/common";
import { errorFields } from "../services/log.ts";
import type { SessionListItem } from "../services/types.ts";

const log = getDefaultLogger("dasep-ui.session-list");

/** dasep_session_meta 一行的前端视图（后端 SQLite 列：session_id/pinned/user_title/workspace/updated_at/version）。 */
export interface SessionMetaRow {
  session_id: string;
  pinned?: number;
  user_title?: string | null;
  /** 对话级工作空间标签（JSON：{"path": "..."}；聊天框手动选择工作空间时写入）。 */
  workspace?: string | null;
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
let started = false;
let workspaceStreamStarted = false;
let eventsStarted = false;
/** `$events` 是否已就绪（就绪后**一次基线 + 增量推送**，不再由 UI 事件触发拉取）。 */
let pushReady = false;
/** 事件通道不可用（未装 api-remotes / 连接未声明 interactions=answer）。 */
let pushUnavailable = false;

/** 元数据段（dasep_session_meta + 全局墓碑）是否已加载过。 */
let metaLoaded = false;

// ── 降级路径的重复搬运抑制（**只**在 $events 不可用时生效） ───────────────────
// 正常路径由推送接管，`session/list` 只在 ready/写操作后拉一次，**不得**节流（见
// sessionListThrottle.ts 头注释）。这里的三个状态只服务「推送不可用 → 焦点补拉」那条路。
let lastSuccessfulAt = 0;
let lastFingerprint = "";
let unchangedStreak = 0;

/**
 * 「真删除」会话的本地墓碑。
 *
 * DSH 原生没有删除会话的 API（归档 ≠ 删除，文件保留）；dasep 的删除桥绕过 DSH 直接删
 * 磁盘文件，但 DSH 内存里的 live 会话对象并未驱逐 —— `session/list` 在 **DSH 进程重启前**
 * 仍会把它返回来（corpus 对 live 会话无条件收录），导致刷新后浮层「删了又出现」、点击还会
 * 把它复活。墓碑持续把这类僵尸从 `fetchAll` 结果里过滤掉；DSH 重启后服务端不再返回，
 * `fetchAll` 会顺手把过期的墓碑清掉（见 `pruneTombstones`）。
 *
 * 落点有**两层**（见下方两个 Set）：localStorage（key 见 `TOMBSTONE_KEY`，只在本 origin 有效）
 * + 宿主侧全局落盘（`<dasep home>/session-tombstones.json`）。模块级 Set 只活在本页面生命周期、
 * 刷新页面就丢；而僵尸在 DSH 重启前一直存在，所以墓碑必须跨页面刷新、跨入口存活。
 */
const TOMBSTONE_KEY = "dasep.sessionList.deletedTombstones";
const deletedTombstones = new Set<string>(loadTombstones());

/**
 * host 侧「全局删除墓碑」的内存镜像 —— 来源 `<dasep home>/session-tombstones.json`
 * （写入见 host/dasep-session-delete.ts 的墓碑段落）。
 *
 * 为什么要两份并集：上面那份 localStorage 只在本 origin 有效（dev 1420 / DSH 18818 /
 * Tauri 壳是三个 origin，各存一份），清缓存就丢；而「DSH 活会话僵尸」是**服务端**现象，
 * 不随浏览器状态变化。host 那份落盘在宿主机，侧栏与工作空间搜索浮层共用，跨 origin / 跨
 * 浏览器 / 清缓存都在 —— 见 docs/dasep/session-delete.zh.md。
 */
const serverTombstones = new Set<string>();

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

/** 是否为「真删除过」的会话（并集：本 origin localStorage + host 全局墓碑）。 */
function isTombstoned(id: string): boolean {
  return deletedTombstones.has(id) || serverTombstones.has(id);
}

/**
 * 从墓碑集合里清掉「服务端已不再返回」的 id（DSH 重启后僵尸消失，墓碑过期）。
 *
 * ⚠️ 入参必须是**服务端原始结果**（未过滤），见 fetchAll 里的调用点注释。
 * 服务端那份墓碑要交给 host 清（`clearDeletedSessions`）：判据「DSH 是否还返回」只有前端
 * 看得见 —— 前端把过期 id 报给 host，host 只负责按 id 删自己的文件。
 */
function pruneTombstones(sessions: readonly SessionListItem[]): void {
  if (deletedTombstones.size === 0 && serverTombstones.size === 0) return;
  const live = new Set(sessions.map((s) => s.sessionId));
  const stale: string[] = [];
  const dropStale = (set: Set<string>): void => {
    for (const sessionId of set) {
      if (live.has(sessionId)) continue;
      set.delete(sessionId);
      if (!stale.includes(sessionId)) stale.push(sessionId);
    }
  };
  dropStale(deletedTombstones);
  dropStale(serverTombstones);
  if (stale.length > 0) {
    // localStorage 那份同步落盘（否则下次刷新又捡回来）。
    saveTombstones();
    // host 那份：清理是幂等的，失败就等下一轮再清，不影响本次过滤。
    void createRpcClient()
      .clearDeletedSessions(stale)
      .catch(() => 0);
  }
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

/** 状态机行类型：`session/list` 的消费子集 + 增量帧会刷新的位。 */
type SessionRow = SessionListItem & DshSessionRow;

/**
 * 视图过滤：真删除过的会话（墓碑）不进任何界面。
 *
 * ⚠️ 只作用于**界面快照**，不作用于状态机内部 —— 状态机保留服务端真值（vendor 语义），
 * 墓碑是 dasep 的视图概念。
 */
function visibleSessions(rows: readonly SessionRow[]): readonly SessionListItem[] {
  if (deletedTombstones.size === 0 && serverTombstones.size === 0) return rows;
  return rows.filter((s) => !isTombstoned(s.sessionId));
}

/**
 * 下一次基线拉取是否**绕过 host 侧的短 TTL 复用**（写操作后的真值校正用）。
 *
 * host `dasep-sessions/list` 有 3s 复用窗口（见
 * `dasep-desktop/host/dasep-sessions.ts#LIST_TTL_MS`），而「新建会话 / 撤销归档 / 改名」
 * 后的校正必须看到刚写进去的东西 —— 否则 3s 内新建的会话不会出现在侧栏。
 */
let bypassListCache = false;

/**
 * DSH 列表状态机单例（**每页一个**）。
 *
 * 拉取时机完全照 vendor `ClientSessions`：只在 `$events` 的 `ready`（以及手动刷新）时拉，
 * 其余变化全走 `added / status / activity / removed` 四个增量帧。
 */
const dshList = createDshSessionList<SessionRow>({
  fetch: async () => {
    // 消费即复位：一次请求只带一次 fresh（不给后续无关刷新顺手绕缓存）。
    const fresh = bypassListCache;
    bypassListCache = false;
    const sessionsResult = await createRpcClient()
      .listSessions(fresh ? { fresh: true } : undefined)
      .then(
        (v) => v as readonly SessionRow[],
        (err) => {
          log.warn("加载会话列表失败（保持上一次结果）", {
            op: "read",
            where: "store/sessionListStore.ts#fetch",
            fields: errorFields(err),
          });
          return null;
        },
      );
    if (sessionsResult === null) return null;
    // 降级路径的指纹记账（正常推送路径下这些值不参与任何判断，只是顺带维护）。
    const fingerprint = sessionListFingerprint(sessionsResult);
    unchangedStreak = nextUnchangedStreak(unchangedStreak, lastFingerprint, fingerprint);
    lastFingerprint = fingerprint;
    lastSuccessfulAt = Date.now();
    // 墓碑过期清理：判据是「服务端不再返回」，所以必须用**未过滤**的原始结果。
    pruneTombstones(sessionsResult);
    return sessionsResult;
  },
  onChange: () => {
    state = { ...state, sessions: visibleSessions(dshList.rows()) };
    emit();
  },
  onError: (error) => {
    log.error("会话列表订阅回调抛错", {
      op: "notify",
      where: "store/sessionListStore.ts#dshList",
      fields: errorFields(error),
    });
  },
});

/** 应用一条增量（`$events` 的四类帧，语义见 `dsh/sessionList.ts#applyMutation`）。 */
function recordMutation(mutation: DshListMutation): void {
  dshList.record(mutation);
}

/**
 * 加载 dasep 元数据段（`dasep-session/sessionMeta/list`）+ host 全局墓碑。
 *
 * ★ 与 `session/list` **彻底解耦**（v3）：元数据只在「首次」与「写操作后（force）」拉，
 *   不再跟随列表刷新节奏。旧实现里 `includeAux || now - lastAuxAt > AUX_TTL_MS` 被默认
 *   `aux=true` 短路，导致每次 focus / 切会话都白拉 19.7 KB —— 那才是抓包里 9 组三件套的来源。
 */
async function loadMeta(force: boolean): Promise<void> {
  if (metaLoaded && !force) return;
  const rpc = createRpcClient();
  const [metaRows, deletedIds] = await Promise.all([
    rpc.listSessionMeta().then(
      (v) => v,
      (err) => {
        log.warn("加载会话元数据失败（跳过元数据段）", {
          op: "read",
          where: "store/sessionListStore.ts#loadMeta",
          fields: errorFields(err),
        });
        return null as SessionMetaRow[] | null;
      },
    ),
    // host 侧全局墓碑（落盘，跨 origin 共享）。取不到（接口缺失 / 请求失败）返回 null ⇒
    // **不清空**内存里那份、也不参与本轮 prune，避免「一次网络抖动 = 僵尸全回来」。
    rpc.listDeletedSessions().then(
      (v) => v,
      (err) => {
        log.warn("加载全局删除墓碑失败（不参与本轮清理）", {
          op: "read",
          where: "store/sessionListStore.ts#loadMeta",
          fields: errorFields(err),
        });
        return null;
      },
    ),
  ]);
  if (deletedIds !== null) {
    serverTombstones.clear();
    for (const id of deletedIds) serverTombstones.add(id);
  }
  if (metaRows !== null) state = { ...state, metaRows };
  metaLoaded = true;
  emit();
}

/** 订阅 `workspace/follow`：首帧 baseline 带归档全集，之后 `archived` 帧替换全集。 */
function startWorkspaceFollow(): void {
  if (workspaceStreamStarted) return;
  workspaceStreamStarted = true;
  try {
    const streams = getSharedStreamClient();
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

/**
 * 刷新会话列表（= 拉一次基线）。
 *
 * **触发口径严格照 vendor `ClientSessions`**：唯一自动触发点是 `$events` 的 `ready`
 * （见 {@link startSessionEvents}）；此外只有**手动刷新**与**写操作后的真值校正**会调它。
 * 禁止再从这里挂「切会话 / 窗口 focus / 回合结束 / 定时器」——那四类正是要撤掉的反复全量
 * （它们的职责已由 `added / status / activity / removed` 四个增量帧接管）。
 *
 * @param opts.force 写操作后调用（改名回滚、撤销归档、新建后校正、工作空间切换）。
 *   不论是否 force 都只发一次 `session/list`（状态机内部单飞），force 额外重拉一次元数据。
 * @param opts.aux 兼容旧签名；仅 `aux:false` 的旧高频调用点（已全部移除）曾有特殊语义，
 *   现在与省略等价。
 */
export function refreshSessionList(opts?: { aux?: boolean; force?: boolean }): Promise<void> {
  const force = opts?.force ?? false;
  // 写操作后的校正不吃 host 侧 TTL（见 bypassListCache 注释）：否则「刚新建 / 刚撤销归档」
  // 可能被 3s 窗口里的旧基线盖回去。
  if (force) bypassListCache = true;
  // 元数据与列表**解耦**：force 时重拉真值（改名/置顶回滚要用），否则只在首屏补一次。
  const meta = loadMeta(force);
  // 列表基线：状态机单飞，同一 tick 的多次调用只发一次请求。
  return Promise.all([dshList.refresh(), meta]).then(() => undefined);
}

/**
 * 订阅会话事件（`$events`）—— 状态机唯一的自动触发源。
 *
 * - `ready`        → 拉一次基线（事件不回放，断线期间的变化只能靠基线补齐）；
 * - `added`        → `upsert`（本地占位行已存在时按 vendor 规则合并）；
 * - `status`       → `running` 转换；
 * - `activity`     → `updatedAt` 只前进；
 * - `removed`      → 见 `onRemoved` 的 dasep 偏离说明。
 */
function startSessionEvents(): void {
  if (eventsStarted) return;
  eventsStarted = true;
  try {
    const handle = openSessionEvents({
      onReady: () => {
        pushReady = true;
        pushUnavailable = false;
        // 首连与每次重连各一次基线（vendor `handleConnected()`）。
        void dshList.refresh();
      },
      onAdded: (summary) => {
        const row = toSessionRow(summary);
        if (row === null) return;
        recordMutation({ kind: "upsert", item: row });
      },
      onStatus: (sessionId, running) => {
        recordMutation({ kind: "status", sessionId, running });
      },
      onActivity: (sessionId, updatedAt) => {
        recordMutation({ kind: "activity", sessionId, updatedAt });
      },
      onRemoved: (sessionId) => {
        // dasep 偏离（唯一一处）：官方从 summaries 删除（它下次 list 会带回来）；我们的侧栏
        // 常驻冷会话且基线不再频繁重拉，直接删会让会话消失到下次手动刷新 —— 所以只清运行态。
        recordMutation({ kind: "status", sessionId, running: false, agentAvailable: false });
      },
      onUnavailable: () => {
        pushReady = false;
        pushUnavailable = true;
      },
    });
    // 句柄留着即可（页面生命周期内不主动关流；重连由 stream 客户端负责）。
    void handle;
  } catch (error) {
    pushUnavailable = true;
    log.warn("订阅会话事件失败（降级为手动刷新）", {
      op: "subscribe",
      where: "store/sessionListStore.ts#startSessionEvents",
      fields: errorFields(error),
    });
  }
}

/** `api-session/added` 帧的 args[0] → 状态机行（字段不全则丢弃该帧，等基线补齐）。 */
function toSessionRow(value: unknown): SessionRow | null {
  if (typeof value !== "object" || value === null) return null;
  const item = value as Partial<SessionRow>;
  if (typeof item.sessionId !== "string") return null;
  if (typeof item.updatedAt !== "number") return null;
  return {
    sessionId: item.sessionId,
    updatedAt: item.updatedAt,
    blank: item.blank === true,
    running: item.running === true,
    ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
    ...(typeof item.parentSessionId === "string" ? { parentSessionId: item.parentSessionId } : {}),
    ...(typeof item.origin === "string" ? { origin: item.origin } : {}),
    ...(typeof item.agentAvailable === "boolean" ? { agentAvailable: item.agentAvailable } : {}),
    ...(typeof item.formatStatus === "string" ? { formatStatus: item.formatStatus } : {}),
  };
}

/** 本地归档一条会话：从列表移除并登记进归档集合（确认删除后立即生效，无需等回包）。 */
export function markSessionLocallyDeleted(id: string): void {
  // 走状态机而非直接改 state：否则下一次 onChange（任何推送帧）都会从状态机行里把它读回来。
  recordMutation({ kind: "remove", sessionId: id });
  state = {
    ...state,
    archivedIds: state.archivedIds.includes(id)
      ? state.archivedIds
      : [...state.archivedIds, id],
  };
  log.info("会话已本地归档（乐观）", {
    op: "archive",
    where: "store/sessionListStore.ts#markSessionLocallyDeleted",
    fields: { id },
  });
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
  // 会话级 meta 的 TTL 缓存一并作废：这个 id 已经不存在了，别让它 3s 内还能被读回来。
  invalidateSessionMetaCache(id);
  // host 侧那份已由删除桥在返回成功前落盘（见 host/dasep-session-delete.ts#addTombstone），
  // 这里同步内存镜像，避免「本次会话内 host 还没被再读一次」时出现短暂的空窗。
  serverTombstones.add(id);
  log.info("会话已真删除（记墓碑并本地移除）", {
    op: "delete",
    where: "store/sessionListStore.ts#markSessionDeleted",
    fields: { id },
  });
  markSessionLocallyDeleted(id);
}

/**
 * 本地恢复一条归档会话：从归档集合移除（撤销归档后立即生效，无需等回包）。
 * 与 `markSessionLocallyDeleted` 对称；用于撤销归档时不依赖 workspace/follow 帧。
 */
export function markSessionLocallyRestored(id: string): void {
  if (!state.archivedIds.includes(id)) return;
  state = { ...state, archivedIds: state.archivedIds.filter((x) => x !== id) };
  log.info("会话已本地恢复（撤销归档）", {
    op: "restore",
    where: "store/sessionListStore.ts#markSessionLocallyRestored",
    fields: { id },
  });
  emit();
  // 撤销归档后行要从状态机里回来：归档前的那次 `remove` 已把行删掉，只能靠一次基线补齐。
  // 这是写操作路径（用户动作），不在「反复全量」的四条禁令里。
  void dshList.refresh();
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
  log.info("会话置顶状态已切换（乐观）", {
    op: "pin",
    where: "store/sessionListStore.ts#setSessionLocallyPinned",
    fields: { id, pinned },
  });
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
  log.info("会话标题已本地更新（乐观）", {
    op: "rename",
    where: "store/sessionListStore.ts#setSessionLocallyTitle",
    fields: { id, title, existed: exists },
  });
  emit();
}

/**
 * Hook：订阅共享会话列表。
 *
 * 拉取口径照 vendor `ClientSessions`：首挂载补一次基线（幂等，`ready` 到达时会再拉一次，
 * 状态机单飞合并），之后靠 `$events` 增量。**不再有「窗口 focus 重拉」** —— 那是反复
 * 全量的最后一处。只有事件通道不可用（没装 api-remotes / 连接被拒）时才退化为焦点补拉。
 */
export function useSessionList(): SessionListState {
  const snap = useSyncExternalStore(subscribeSessionList, getSessionListSnapshot);
  useEffect(() => {
    startWorkspaceFollow();
    startSessionEvents();
    if (!started) {
      started = true;
      void loadMeta(false);
      void dshList.refresh();
    }
    // 降级兜底：仅当事件通道不可用时才在焦点/可见时补拉，并受复用窗口约束（防请求风暴）。
    const onVisible = () => {
      if (!pushUnavailable) return;
      if (typeof document !== "undefined" && document.hidden) return;
      const elapsedMs = lastSuccessfulAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - lastSuccessfulAt;
      if (shouldSkipRefresh({ force: false, highFrequency: false, unchangedStreak, elapsedMs })) return;
      void dshList.refresh();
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

/** 诊断用：推送通道是否就绪（供设置页 / 日志确认 api-remotes 是否真的装上了）。 */
export function sessionPushState(): { ready: boolean; unavailable: boolean } {
  return { ready: pushReady, unavailable: pushUnavailable };
}

/**
 * 供「自己不订阅列表、只想要一份当前会话行」的调用方读取（`@` 引用候选解析 cwd、
 * `/` 目录解析 agentId 等）。
 *
 * - **优先读共享快照**：列表已由侧栏加载过时，这里零请求、且拿到的就是界面看到的那批
 *   （已过墓碑 / 员工团队会话过滤），口径与侧栏天然一致。
 * - 快照还是空（首屏没加载过 / 侧栏未挂载）时才补一次基线：`dshList.refresh()` 自带单飞，
 *   与侧栏首拉合并成同一发请求，不会多扫一遍会话文件。
 *
 * 不订阅、不领租约：调用方拿到数组就用，后续变化由它自己的刷新时机决定。
 */
export async function readSessionListSnapshot(): Promise<readonly SessionListItem[]> {
  if (state.sessions.length > 0) return state.sessions;
  await dshList.refresh();
  return state.sessions;
}

/**
 * 基线是否**成功落地过**（`phase === 'ready'`）。
 *
 * 用来区分「真的没有任何会话」与「列表拉取失败 / 还没拉」—— 两者快照都是空数组。
 * 调用方（`@` 候选解析 cwd、`/` 目录解析 agentId）据此决定「按空处理」还是「当失败报错」，
 * 尤其 `/` 目录：把拉取失败当「没有会话」会凭空空建一个会话塞进用户列表。
 */
export function isSessionListReady(): boolean {
  return dshList.phase() === "ready";
}
