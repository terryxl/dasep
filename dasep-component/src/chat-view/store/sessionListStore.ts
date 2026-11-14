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
import { createDshStreamClient } from "../services/stream.ts";
import { getDefaultLogger } from "@dasep-ai/common";
import { errorFields } from "../services/log.ts";
import type { SessionListItem } from "../services/types.ts";
import {
  nextUnchangedStreak,
  reuseWindowMs,
  sessionListFingerprint,
  shouldSkipRefresh,
} from "./sessionListThrottle.ts";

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
let inflight: Promise<void> | null = null;
let started = false;
let workspaceStreamStarted = false;

// ── §4.1 重复搬运抑制（2026-11-14） ────────────────────────────────────────
// 抓包实测：122 秒内 session/list 被拉 9 次、198 KB/次、内容全同。策略见
// sessionListThrottle.ts：连续未变 → 递增复用窗口；内容一变 → 立即归零。
/** 上次 `session/list` 成功拉取完成时刻（0 = 尚无基线）。 */
let lastSuccessfulAt = 0;
/** 上次结果的指纹（只含前端消费字段，不含 projections）。 */
let lastFingerprint = "";
/** 连续「拉回来和上次一样」的次数。 */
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

/**
 * 距上次 `session/list` 成功拉取的毫秒数（无基线 = Infinity）。
 *
 * 供 `sessionActivityStore` 的 3s running 轮询判断「本次 tick 能不能合并掉」：
 * 若距上次拉取 < 一个轮询周期（focus / visibilitychange / 切会话刚触发过刷新），
 * 那份刷新已带回最新 running 状态，轮询就跳过这一拍，不重复拉全量 198KB。
 * 后台会话静默期没有外部刷新时仍每 `POLL_MS` 真拉一次，running 检测灵敏度不变。
 */
export function sessionListPullAgeMs(): number {
  return lastSuccessfulAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - lastSuccessfulAt;
}

/**
 * 拉取会话列表 +（可选）元数据/墓碑。
 *
 * ★ **aux 段真门禁（2026-11-14，文档 §4.1 R1）**：`sessionMeta/list` + `listDeleted` 这两份
 *   数据只在「用户改标题/置顶/工作空间标签、真删除」时才会变。旧实现写的是
 *   `if (includeAux || now - lastAuxAt > AUX_TTL_MS)`，而事件驱动路径默认 `aux=true`，
 *   **无条件短路掉 5 分钟 TTL** ⇒ 每次 focus / mount / setActiveSession 都白拉 19.7 KB 元数据
 *   + 墓碑（抓包 122 秒内 9 次、9 次全同）。现在只有「TTL 到期」或「写操作 force」才拉：
 *   - 首次挂载 `lastAuxAt=0` ⇒ 必拉，侧栏首屏不受影响；
 *   - 改名 / 置顶失败回滚 / autoTitle / setSessionWorkspace 后的刷新传 `force:true` ⇒ 立即拉真值；
 *   - 其余事件路径只拉 `session/list`，aux 由 5 分钟 TTL 兜底防长期陈旧。
 *
 * ★ `aux:false` 的高频路径（3s running 轮询、回合结束补刷、员工页切换）同样受 TTL 兜底，
 *   但**不受 §4.1 的复用窗口约束** —— 它们本来就是为了刷新 running 状态，不能合并掉。
 */
const AUX_TTL_MS = 5 * 60 * 1000;
let lastAuxAt = 0;

async function fetchAll(includeAux: boolean, forceAux: boolean): Promise<void> {
  const rpc = createRpcClient();
  const now = Date.now();
  // aux 段：只在 TTL 到期或写操作强制时拉，事件驱动路径不再无条件陪跑。
  if (forceAux || now - lastAuxAt > AUX_TTL_MS) {
    const [metaRows, deletedIds] = await Promise.all([
      rpc.listSessionMeta().then(
        (v) => v,
        (err) => {
          log.warn("加载会话元数据失败（跳过元数据段）", {
            op: "read",
            where: "store/sessionListStore.ts#fetchAll",
            fields: errorFields(err),
          });
          return [] as SessionMetaRow[];
        },
      ),
      // host 侧全局墓碑（落盘，跨 origin 共享）。取不到（接口缺失 / 请求失败）返回 null ⇒
      // **不清空**内存里那份、也不参与本轮 prune，避免「一次网络抖动 = 僵尸全回来」。
      rpc.listDeletedSessions().then(
        (v) => v,
        (err) => {
          log.warn("加载全局删除墓碑失败（不参与本轮清理）", {
            op: "read",
            where: "store/sessionListStore.ts#fetchAll",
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
    state = { ...state, metaRows };
    lastAuxAt = now;
    emit();
  }
  // 会话拉取失败（catch → null）时**不**做墓碑过滤/清理：空结果 ≠ 服务端真没有，
  // 误清墓碑会让僵尸在下次成功拉取时重新冒出来。
  const sessionsResult = await rpc.listSessions().then(
    (v) => v,
    (err) => {
      log.warn("加载会话列表失败（保持上一次结果）", {
        op: "read",
        where: "store/sessionListStore.ts#fetchAll",
        fields: errorFields(err, { includeAux, forceAux }),
      });
      return null;
    },
  );
  if (sessionsResult === null) return;
  // §4.1 R2/R4：记录本次结果指纹与「连续未变」计数，供 refreshSessionList 决定能否复用。
  // 失败路径上面已 return ⇒ 不推进 lastSuccessfulAt，下一次刷新仍会真拉。
  const fingerprint = sessionListFingerprint(sessionsResult);
  unchangedStreak = nextUnchangedStreak(unchangedStreak, lastFingerprint, fingerprint);
  lastFingerprint = fingerprint;
  lastSuccessfulAt = Date.now();
  // 墓碑过滤：真删除过的会话，即便 DSH 在重启前仍把僵尸记录返回来，也不进任何界面。
  // 两份墓碑（localStorage + host 全局）取并集 —— 侧栏与工作空间搜索浮层都吃这一份结果。
  const noTombstone = deletedTombstones.size === 0 && serverTombstones.size === 0;
  const visible = noTombstone ? sessionsResult : sessionsResult.filter((s) => !isTombstoned(s.sessionId));
  // ⚠️ 传**未过滤的服务端原始结果**，不能传 `visible`：僵尸仍在服务端返回 ⇒ 必然不在
  // `visible` 里 ⇒ 会被误判「已过期」当场清掉，墓碑等于没记（下一次 refresh 就复活）。
  // 「过期」的判据是「服务端不再返回」，不是「界面不显示」。
  pruneTombstones(sessionsResult);
  state = { ...state, sessions: visible };
  log.info("会话列表已刷新", {
    op: "read",
    where: "store/sessionListStore.ts#fetchAll",
    fields: {
      served: sessionsResult.length,
      visible: visible.length,
      aux: includeAux,
      forceAux,
      unchangedStreak,
      reuseWindowMs: reuseWindowMs(unchangedStreak),
    },
  });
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

/**
 * 重新拉取会话列表与元数据（并发去重：同时多处调用只发一次请求）。
 *
 * @param opts.aux 是否一并拉取元数据/墓碑。高频轮询（只为刷新 running 状态）传 `false`；
 *   省略 = `true`。**两种取值现在都受 `AUX_TTL_MS` 真门禁约束**，只有 `force` 能绕过。
 * @param opts.force 写操作后的刷新（新建/fork、autoTitle、撤销归档、改名失败回滚、
 *   setSessionWorkspace）必须传 `true`：立即真拉 `session/list`、并强制补拉 aux（拿真值回滚）。
 *   不传时，若距上次成功拉取在「内容感知复用窗口」内且数据一直没变，直接复用现有 state，
 *   不发网络请求 —— 见 `sessionListThrottle.ts` 与文档 §4.1。
 *
 * 注意 `aux:false` 的高频轮询不受复用窗口约束（它们有自己的 3s/回合结束节流语义，
 * 且目的就是刷新 running 状态，合并掉会让转圈不更新）。
 */
/** 当前 in-flight 刷新是否由 force 发起（决定 force 调用能否直接复用它）。 */
let inflightForce = false;

export function refreshSessionList(opts?: { aux?: boolean; force?: boolean }): Promise<void> {
  const force = opts?.force ?? false;
  // 并发重叠优先单飞：4 个 useSessionList 消费者同一 tick 的调用仍只发一次。
  // 例外：force（写操作后要拿 aux 真值回滚）不能复用一次非强制刷新，否则 aux 段会被跳过；
  // 等它在途结束后再强制拉一次，同时保留「多个并发 force 只发一次」的单飞语义。
  if (inflight) {
    if (!force || inflightForce) return inflight;
    return inflight.then(() => refreshSessionList(opts));
  }
  const includeAux = opts?.aux ?? true;
  const highFrequency = opts?.aux === false;
  const elapsedMs = lastSuccessfulAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - lastSuccessfulAt;
  if (shouldSkipRefresh({ force, highFrequency, unchangedStreak, elapsedMs })) {
    return Promise.resolve();
  }
  inflightForce = force;
  inflight = fetchAll(includeAux, force).finally(() => {
    inflight = null;
    inflightForce = false;
  });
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
 * Hook：订阅共享会话列表。首次挂载自动拉取一次 + 订阅 workspace/follow，
 * 并在窗口重新获得焦点 / 页面重新可见时再拉一次（新建会话在别处发生后回到窗口即同步）。
 * focus 路径不再带 aux、且受 §4.1 复用窗口保护：数据一直没变时调用会被合并掉。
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
