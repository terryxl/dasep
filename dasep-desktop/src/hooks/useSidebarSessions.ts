import {  useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createRpcClient,
  useSessionList,
  markSessionDeleted,
  markSessionLocallyDeleted,
  markSessionLocallyRestored,
  setSessionLocallyPinned,
  setSessionLocallyTitle,
  refreshSessionList,
  useWorkspace,
  toast,
} from "@dasep-ai/component";
import { forkSessionWithTitle } from "@dasep-ai/component/src/chat-view/services/forkSession.ts";
import type { SessionListItem } from "@dasep-ai/component/src/chat-view/services/types.ts";
import type { SessionRowItem } from "../components/SessionRow";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger, createDshRpc } from "@dasep-ai/common"
import { describeRpcError } from "@dasep-ai/component/src/chat-view/services/rpcMessages.ts";
import { sessionDisplayTitle } from "@dasep-ai/component/src/chat-view/store/sessionTitle.ts";
import { resolveSessionRowState, useSessionActivity } from "../store/sessionActivityStore";

/**
 * 侧栏会话（聊天窗口）的**数据 + 动作**共享层。
 *
 * 为什么要抽出来：侧栏有两张卡片都要画会话行并支持「置顶 / 改名 / 归档 / 删除 /
 * 新会话中继续」——
 *  - `AiSidebarPinned`（置顶任务卡片，2026-10-16 从工作空间卡片里挪出来）；
 *  - `AiSidebarWorkspaces`（工作空间卡片，各工作空间下的会话行）。
 * 两张卡片各持一份数据与回调实现会互相漂移（改一处忘一处），故收敛到这里。
 *
 * ⚠️ 数据源仍是共享 store（`sessionListStore` / `sessionActivityStore`），本 hook 不持有列表状态：
 * 侧栏两卡片、工作空间浮层、聊天页看到的永远是同一份会话列表。
 * ⚠️ 二次确认弹窗的**状态**在 hook 里（`deleteTargetId`），弹窗 DOM 由调用方渲染
 * （各卡片的确认框位置/文案一致，见 `ConfirmDialog`）。
 */

const log = getDefaultLogger("dasep-ui.sidebar-sessions");

/** 会话行 + 归属工作空间路径（侧栏按 cwd 分组、切工作空间要用）。 */
export type SidebarSessionRow = SessionRowItem & { cwd?: string };

/** Windows/POSIX 路径统一（尾斜杠、大小写）后比较，对齐 DSH 的 canonical(cwd) 判定。 */
export function canonicalPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * 数字员工 / 团队工作空间的 cwd 特征：`<资源目录>/workspaces/employee-<uuid>`、
 * `<资源目录>/workspaces/team-<slug>[/tasks/...|/shared]`（目录口径见模块后端
 * `workspace-defaults.ts`；资源目录默认 `~/.dasep`，可在设置页「数字员工 · 资源目录」改）。
 *
 * **为什么除映射表之外还要按 cwd 判**：`dasep_employee_session` 的唯一键是
 * `(employee_id, chat_kind, session_key)`，而 `record()` 是**覆盖式 UPSERT** —— 单聊点一次
 * 「新建」就把该槽位的 session_id 换成新的，旧会话在映射表里**不留任何痕迹**，可它的 DSH
 * 会话文件还躺在磁盘上。只按映射表过滤时，这些被顶掉的会话必然漏进主程序侧栏（历史孤儿同理，
 * 刷新多少次都自愈不了）。cwd 是结构性不变量（员工/团队会话永远建在上述工作空间下），
 * 按它剔除能一次性收掉「历史孤儿」+「新建瞬间的跨进程写竞争」，且不依赖映射表的完整性。
 * 默认只认 `/.dasep/workspaces/` 这一段，避免误伤用户自己建的 `workspaces/team-xxx` 目录。
 *
 * ⚠️ 2026-11-01 起用户可以把资源目录改到任意盘（设置页「资源目录」）。改完之后 cwd 里就没有
 * `.dasep` 这一段了，只看硬编码正则会把员工会话全漏进主程序侧栏。所以这里额外维护一份
 * **自定义资源根的 `<root>/workspaces` 前缀表**，从 config.yml 读（与模块后端同一个配置项）。
 * 读是异步的，故「先按默认判、拿到配置后再补」；设置页改完会派发
 * `dasep:employee-resource-root` 事件，这里监听后立即重读（不用等重启）。
 */
const EMP_WORKSPACE_CWD_RE = /[/\\]\.dasep[/\\]workspaces[/\\](?:employee-|team-)/i;

/** 自定义资源根下的 `<root>/workspaces` 前缀（canonical：正斜杠 + 小写），空 = 用默认根。 */
let customWorkspacePrefixes: string[] = [];

/** 从 config.yml 的 `employeeModule.storage.resourceRoot` 重读自定义根（失败静默，保持原值）。 */
async function primeEmployeeResourceRoot(): Promise<void> {
  try {
    const cfg = (await createRpcClient().getDesktopConfig()) as Record<string, unknown>;
    const mod = cfg.employeeModule;
    const storage = mod !== null && typeof mod === "object" ? (mod as Record<string, unknown>).storage : undefined;
    const raw = storage !== null && typeof storage === "object" ? (storage as Record<string, unknown>).resourceRoot : undefined;
    const root = typeof raw === "string" ? canonicalPath(raw.trim()) : "";
    // 默认根（空配置）不需要进表：EMP_WORKSPACE_CWD_RE 已经覆盖 `.dasep`（含带用户名的绝对路径）。
    customWorkspacePrefixes = root === "" || root.endsWith("/.dasep") ? [] : [`${root}/workspaces`];
  } catch {
    // 桥不可用（宿主未加载 / 浏览器 dev）：保持默认规则。
  }
}

void primeEmployeeResourceRoot();
if (typeof window !== "undefined") {
  window.addEventListener("dasep:employee-resource-root", () => {
    void primeEmployeeResourceRoot();
  });
}

export function isEmployeeWorkspaceCwd(cwd: string | undefined | null): boolean {
  if (typeof cwd !== "string" || cwd === "") return false;
  if (EMP_WORKSPACE_CWD_RE.test(cwd)) return true;
  if (customWorkspacePrefixes.length === 0) return false;
  const n = canonicalPath(cwd);
  return customWorkspacePrefixes.some((pre) => n.startsWith(`${pre}/employee-`) || n.startsWith(`${pre}/team-`));
}

/** 解析 dasep_session_meta.workspace（JSON 字符串）为路径；空/脏值返回 null。 */
function metaWorkspacePath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { path?: unknown };
    return typeof v?.path === "string" && v.path ? v.path : null;
  } catch {
    return null;
  }
}

/**
 * 会话在侧栏的归组路径（未 canonical）：
 * **对话级工作空间标签（聊天框下手动选的）优先于真实 cwd** —— 否则选中工作空间后会话
 * 仍按旧 cwd 分组、不挪窝。无标签才回落 cwd；都没有返回空串。
 */
export function sessionGroupPath(s: { cwd?: string }, metaRaw?: string | null): string {
  return metaWorkspacePath(metaRaw) ?? s.cwd ?? "";
}

/** 距 updatedAt 的友好相对时间。 */
export function relativeTime(updatedAt: number): string {
  const min = Math.floor((Date.now() - updatedAt) / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  return `${day} 天前`;
}

/**
 * 数字员工会话隔离：从 dasep.db 拉「员工↔DSH会话」映射的全部 sessionId，供「新建任务」侧栏
 * 与工作空间浮层把数字员工单聊/任务会话剔除，避免与首页左侧新建任务的历史混在一起。
 *
 * 数字员工聊天实际仍跑在 DSH 会话（main.db）上（模型推理需要上下文），但其归属权归 dasep.db
 * 的 `dasep_employee_session`；这里只按该映射在展示层做**可见性剔除**，不碰 main.db 的新建任务数据。
 *
 * 模块级缓存（10s TTL）：多个消费者（侧栏卡片 / 浮层）共享，避免每次列表刷新都打一次 RPC。
 * 取不到（员工模块未就绪等）→ 返回上一拍缓存或空集，降级为「不过滤」（员工会话暂现，可接受）。
 */
const EMP_SESSION_ID_TTL_MS = 10_000
let _empSessionIdsCache: { ids: ReadonlySet<string>; at: number } | null = null
/** §4.1 R3：并发单飞。只有时间戳缓存时，两个侧栏消费者同一 tick 各读一次会穿透成 2 个 RPC。 */
let _empSessionIdsInflight: Promise<ReadonlySet<string>> | null = null
export function fetchEmployeeSessionIds(): Promise<ReadonlySet<string>> {
  const now = Date.now();
  if (_empSessionIdsCache !== null && now - _empSessionIdsCache.at < EMP_SESSION_ID_TTL_MS) {
    return Promise.resolve(_empSessionIdsCache.ids);
  }
  // 已有在途请求：复用同一个 Promise，并发入口再多也不会放大。
  if (_empSessionIdsInflight !== null) return _empSessionIdsInflight;
  const request = (async () => {
    try {
      const ids = await createDshRpc().call<string[]>("dasep-employee/employee/sessionIds", { args: {} });
      const set = new Set<string>(Array.isArray(ids) ? ids : []);
      _empSessionIdsCache = { ids: set, at: Date.now() };
      return set as ReadonlySet<string>;
    } catch {
      // 降级：取不到（员工模块未就绪等）→ 上一拍缓存或空集，不过滤员工会话，可接受。
      return _empSessionIdsCache?.ids ?? new Set<string>();
    }
  })().finally(() => {
    if (_empSessionIdsInflight === request) _empSessionIdsInflight = null;
  });
  _empSessionIdsInflight = request;
  return request;
}

/**
 * 把一条 DSH 会话摘要映射为会话行。DSH 列表不含标题：空白会话显示「新会话」，
 * 其余用占位「会话 <id 短片段>」；若该会话有**自定义标题**（dasep_session_meta.user_title，
 * 侧栏改名写入），优先显示自定义标题。
 */
export function rowOf(s: SessionListItem, userTitle: string | null): SidebarSessionRow {
  return {
    id: s.sessionId,
    cwd: s.cwd,
    title: sessionDisplayTitle(s.sessionId, { userTitle, blank: s.blank }),
    time: relativeTime(s.updatedAt),
    updatedAt: s.updatedAt,
    // 右侧状态位（运行中转圈 / 未读绿点 / 正常时间）：由活动状态 store 统一裁决。
    state: resolveSessionRowState(s.sessionId, s.updatedAt, s.running),
  };
}

/** 删除/归档失败文案：已知错误码转稳定中文，其余透出（含后端 message 便于排查）。 */
function archiveFriendlyError(e: unknown): string {
  if (typeof e === "object" && e !== null && "code" in e) {
    const code = (e as { code?: string }).code;
    if (code === "workspace/session-active") return "该会话正在运行，无法删除（请先停止后再试）";
    if (code === "session/not-found") return "删除失败：会话不存在或已被删除";
    if (code === "INVALID_SESSION_ID") return "删除失败：会话标识非法";
    if (code === "DASEP_SESSION_DELETE_ERROR") return "删除失败：会话未能完整清理";
    // 并发/多进程冲突类（session/writer-held 等）——转可读中文，别把底层码透给用户。
    const known = describeRpcError(e);
    if (known !== null) return `删除失败：${known}`;
  }
  const raw = e instanceof Error ? e.message : String(e);
  return raw.startsWith("dsh rpc") ? `删除失败：${raw}` : raw;
}

export function useSidebarSessions({
  where,
  currentSessionId,
  onOpenChat,
  onOpenHome,
  onOpenNewSession,
}: {
  /** 日志定位前缀（调用方文件路径，如 `components/AiSidebarPinned.tsx`）。 */
  where: string;
  /** 当前打开的会话 id（删除后是否跳首页 / 归档后是否跳新建会话页都看它）。 */
  currentSessionId: string | null;
  onOpenChat: (sessionId?: string) => void;
  /** 跳回首页（App.openHome）：删除当前会话后不再新建会话，直接回首页。 */
  onOpenHome: () => void;
  /** 跳转到新建会话页（App.openChat() 无参），归档当前会话后使用。 */
  onOpenNewSession: () => void;
}) {
  const rpc = createRpcClient();
  const { workspaces, default: defaultWs } = useWorkspace();
  // 会话列表来自共享 store（侧栏 / 浮层同一份数据，删除/置顶/改名后两边一起刷新）。
  const { sessions: rawSessions, metaRows, archivedIds } = useSessionList();
  // 会话活动状态（谁在跑 / 谁跑完没看）：revision 变化时重算每行的状态位。
  const activity = useSessionActivity();
  const metaBy = useMemo(() => new Map(metaRows.map((m) => [m.session_id, m])), [metaRows]);
  // 过滤 DSH 已归档会话（删除 = 归档，重启后以 workspace/follow 的归档集合为准，不重现）。
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds]);
  // 数字员工会话隔离：拉 dasep.db 的「员工↔DSH会话」sessionId 集合，剔除新建任务列表里的员工会话。
  // 依赖 rawSessions 的内容指纹：DSH 列表新增/移除会话时重拉，确保新开的员工会话立即被过滤。
  const [employeeSessionIds, setEmployeeSessionIds] = useState<ReadonlySet<string>>(new Set());
  const rawSessionIdKey = useMemo(() => rawSessions.map((s) => s.sessionId).join(" "), [rawSessions]);
  // 拉取 + 容错：封装成可重复调用的动作，供「立刻重拉」与「延迟兜底重拉」共用。
  const refreshEmployeeSessionIds = useCallback(() => {
    let alive = true;
    void fetchEmployeeSessionIds()
      .then((ids) => { if (alive) setEmployeeSessionIds(ids); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    // ① 立刻重拉：rawSessions 变动（数字员工「新建」后新会话进入 DSH 列表）立即剔除。
    const cancel = refreshEmployeeSessionIds();
    // ② 延迟兜底重拉：employee 后端收到 chatOpen 后才把新会话 record 进 dasep_employee_session
    //    （与 DSH 会话落库是同一 RPC 内的两次顺序写，但 DSH 列表事件经独立通道比 dasep.db 查询
    //    更早抵达前端）。若立刻重拉时 record 尚未提交，会漏掉这条新会话、且 rawSessions 此后不再
    //    变化 → 不再触发重拉 → 新会话永久泄漏到主程序工作空间。延迟一拍兜底补齐。
    const t = setTimeout(() => refreshEmployeeSessionIds(), 800);
    return () => { cancel(); clearTimeout(t); };
  }, [rawSessionIdKey, refreshEmployeeSessionIds]);
  const sessions = useMemo(() => {
    // activity.revision 只是「重算触发器」：已读水位 / 当前会话变化时，每行状态位要跟着重算。
    void activity.revision;
    return rawSessions
      .filter((s) => !archivedSet.has(s.sessionId))
      // 数字员工单聊 / 任务会话：归属 dasep.db，不在首页「新建任务」列表展示。
      .filter((s) => !employeeSessionIds.has(s.sessionId))
      // 兜底（2026-11-01）：cwd 落在员工/团队工作空间下的一律剔除。
      // 映射表并不完整 —— 「新建」用的覆盖式 UPSERT 会把旧 session_id 顶掉且不留痕，
      // 这些孤儿在 dasep_employee_session 里查不到，只能靠 cwd 结构判定收掉。
      .filter((s) => !isEmployeeWorkspaceCwd(s.cwd))
      .map((s) => rowOf(s, metaBy.get(s.sessionId)?.user_title ?? null));
  }, [rawSessions, archivedSet, metaBy, activity.revision, employeeSessionIds]);

  /** 已置顶会话 id（顺序 = 元数据行顺序，即置顶先后）。 */
  const pinned = useMemo(
    () => metaRows.filter((m) => m.pinned === 1).map((m) => m.session_id),
    [metaRows],
  );
  const byId = useMemo(() => {
    const map = new Map<string, SidebarSessionRow>();
    for (const s of sessions) map.set(s.id, s);
    return map;
  }, [sessions]);
  /** 每会话的归组 canonical key（meta 工作空间标签优先，否则 cwd）；供分组与"未分配"兜底共用。
   *  ⚠️ 刷新会话列表时（打开会话 follow / setWorkspace 后），rawSessions/metaRows 可能短暂为空，
   *  此时算出来的 key 会丢、会话临时掉进「未分配」再跳回原组——视觉上闪一下。
   *  用 ref 缓存已知 key：新一拍算不出时沿用上一次归属，直到有新值覆盖。 */
  const groupCache = useRef<Map<string, string>>(new Map());
  const groupKeyById = useMemo(() => {
    const map = new Map<string, string>();
    // 已登记工作空间的 canonical key 集合：会话 cwd/meta 算出来的 key 不在里面时，
    // （QQ bot 拉起来的会话 cwd 可能是 DSH 进程目录，不是任何已登记工作空间）
    // 重映射到默认工作空间——否则这类会话全掉进"未分配"。
    const regKeys = new Set(workspaces.map((w) => canonicalPath(w.path)));
    const defaultKey = defaultWs ? canonicalPath(defaultWs.path) : undefined;
    for (const s of sessions) {
      const raw = metaBy.get(s.id)?.workspace;
      let p = sessionGroupPath(s, raw);
      let key = p ? canonicalPath(p) : undefined;
      // 算出来的 key 匹配不上任何已登记工作空间 → 归到默认工作空间。
      if (key !== undefined && defaultKey && !regKeys.has(key)) {
        key = defaultKey;
      }
      // 连 key 都没有（无 cwd、无 meta、无默认工作空间）→ 沿用上一次归属。
      if (key !== undefined) {
        map.set(s.id, key);
        groupCache.current.set(s.id, key);
      } else if (groupCache.current.has(s.id)) {
        map.set(s.id, groupCache.current.get(s.id)!);
      }
    }
    return map;
  }, [sessions, metaBy, workspaces, defaultWs?.path]);
  /** 按归组路径（meta 工作空间优先，否则 canonical(cwd)）分组的会话行。 */
  const byWorkspace = useMemo(() => {
    const map = new Map<string, SidebarSessionRow[]>();
    for (const s of sessions) {
      const key = groupKeyById.get(s.id);
      if (!key) continue;
      const list = map.get(key);
      if (list) list.push(s);
      else map.set(key, [s]);
    }
    return map;
  }, [sessions, groupKeyById]);
  /** 置顶且**仍在列表里**的会话行（置顶了但会话已被归档/删除的不显示）。 */
  const pinnedSessions = useMemo(
    () => pinned.map((id) => byId.get(id)).filter((s): s is SidebarSessionRow => s !== undefined),
    [pinned, byId],
  );

  // 待确认删除的会话 id：非空时弹删除确认框（真删除，不可恢复）。
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);

  const togglePin = useCallback(
    (id: string) => {
      const next = !pinned.includes(id);
      log.debug(next ? "置顶会话" : "取消置顶会话", {
        op: "update",
        where: `${where}#togglePin`,
        fields: { sessionId: id },
      });
      // 乐观更新共享 store（侧栏/浮层同时生效），持久化到 dasep_session_meta；失败回滚。
      setSessionLocallyPinned(id, next);
      rpc.setSessionPinned(id, next).catch((err: unknown) => {
        log.error("置顶持久化失败，回滚本地状态", {
          op: "update",
          where: `${where}#togglePin`,
          fields: errorFields(err, { sessionId: id }),
        });
        setSessionLocallyPinned(id, !next);
      });
    },
    [pinned, rpc, where],
  );

  const renameSession = useCallback(
    (id: string, title: string) => {
      log.debug("重命名会话", {
        op: "update",
        where: `${where}#renameSession`,
        fields: { sessionId: id, title },
      });
      // 乐观更新显示名，持久化到 dasep_session_meta.user_title；失败重新拉取。
      setSessionLocallyTitle(id, title);
      rpc.setSessionTitle(id, title).catch((err: unknown) => {
        log.error("重命名持久化失败，重新拉取", {
          op: "update",
          where: `${where}#renameSession`,
          fields: errorFields(err, { sessionId: id }),
        });
        void refreshSessionList({ force: true });
      });
    },
    [rpc, where],
  );

  /** 归档会话：先 workspace/archiveSession 成功（stopActivity 停止其运行工作）→ 再本地移除；
   *  失败时列表不动 + 带错误码提示，绝不「假成功」（否则重启后会话复活）。 */
  const archiveSession = useCallback(
    (id: string) => {
      void (async () => {
        const target = sessions.find((s) => s.id === id);
        log.debug("归档会话", {
          op: "archive",
          where: `${where}#archiveSession`,
          fields: { sessionId: id, cwd: target?.cwd ?? null, stopActivity: true },
        });
        try {
          // stopActivity: true = 归档即停止其运行工作（对齐官方「停止并归档」语义），
          // 运行中的会话不再被 workspace/session-active 拒绝。
          await rpc.archiveSession(id, { stopActivity: true });
          // 后端已 durable 落盘，本地再从共享 store 移除并登记进归档集合（侧栏/浮层同时消失）。
          markSessionLocallyDeleted(id);
          // 归档的是当前打开的会话 → 跳回新建会话页（App 把 session 置 null，聊天页据此新建）。
          if (id === currentSessionId) onOpenNewSession();
          toast("已归档，你可以撤销", {
            kind: "success",
            action: {
              label: "撤销",
              onClick: () => {
                rpc
                  .unarchiveSession(id)
                  .then(() => {
                    // 本地先从归档集合移除（对称于 markSessionLocallyDeleted），
                    // 不依赖 workspace/follow 帧；再刷新列表兜底。
                    markSessionLocallyRestored(id);
                    void refreshSessionList({ force: true });
                  })
                  .catch((err: unknown) => {
                    log.warn("撤销归档失败", {
                      op: "unarchive",
                      where,
                      fields: errorFields(err, { sessionId: id }),
                    });
                    toast("撤销归档失败", { kind: "error" });
                  });
              },
            },
          });
        } catch (err: unknown) {
          log.warn("归档会话失败", {
            op: "archive",
            where: `${where}#archiveSession`,
            fields: errorFields(err, { sessionId: id }),
          });
          toast(archiveFriendlyError(err), { kind: "error" });
        }
      })();
    },
    [sessions, rpc, currentSessionId, onOpenNewSession, where],
  );

  /** 请求删除（真删除，不可恢复）：只开二次确认框，实际删除在 `confirmDelete` 里。 */
  const requestDelete = useCallback(
    (id: string) => {
      setDeleteTargetId(id);
      log.info("请求删除会话（待二次确认）", {
        op: "delete",
        where: `${where}#requestDelete`,
        fields: { sessionId: id, title: byId.get(id)?.title ?? null },
      });
    },
    [byId, where],
  );

  const cancelDelete = useCallback(() => setDeleteTargetId(null), []);

  /** 真删除会话：host/dasep-session-delete 桥编排（DSH 停止并归档 → 删磁盘文件 → 清缓存 → 清元数据）；
   *  成功 → 本地移除（登记进归档集合，与 DSH 归档集合一致，重启不重现）；失败 → 列表不动 + 带错误码提示。 */
  const confirmDelete = useCallback(() => {
    const id = deleteTargetId;
    setDeleteTargetId(null);
    if (!id) return;
    void (async () => {
      const target = sessions.find((s) => s.id === id);
      const startedAt = Date.now();
      log.info("删除会话：开始（已二次确认，走宿主编排桥）", {
        op: "delete",
        where: `${where}#confirmDelete`,
        fields: {
          sessionId: id,
          cwd: target?.cwd ?? null,
          isCurrent: id === currentSessionId,
          channel: "dasep-session/delete",
        },
      });
      try {
        // 宿主编排：stopActivity 停止运行工作 + 归档 + 删文件 + 清缓存 + 清元数据（幂等）。
        await rpc.deleteSession(id);
        log.info("删除会话：宿主桥返回成功", {
          op: "delete",
          where: `${where}#confirmDelete`,
          fields: { sessionId: id, elapsedMs: Date.now() - startedAt },
        });
        // 后端已 durable 落盘，本地再从共享 store 移除并记墓碑（侧栏/浮层同时消失；
        // 墓碑防 DSH 重启前的僵尸记录经 refresh 复活 —— 见 sessionListStore.markSessionDeleted）。
        markSessionDeleted(id);
        // 删除的是当前打开的会话 → 跳回首页（不再自动新建会话）。
        if (id === currentSessionId) onOpenHome();
        log.info("删除会话：完成（本地列表已移除）", {
          op: "delete",
          where: `${where}#confirmDelete`,
          fields: { sessionId: id, jumpedHome: id === currentSessionId, elapsedMs: Date.now() - startedAt },
        });
        toast("已删除对话", { kind: "success" });
      } catch (err: unknown) {
        log.warn("删除会话失败", {
          op: "delete",
          where: `${where}#confirmDelete`,
          fields: errorFields(err, { sessionId: id, elapsedMs: Date.now() - startedAt }),
        });
        toast(archiveFriendlyError(err), { kind: "error" });
      }
    })();
  }, [deleteTargetId, sessions, rpc, currentSessionId, onOpenHome, where]);

  /**
   * 会话级「新会话中继续」：把整个会话 fork 到新会话并打开。
   *
   * 与聊天窗消息级入口共用 fork 领域模块（`forkSessionWithTitle`），
   * 这里不传 atSeq → 继承源会话最近完成回合前缀（整个会话语义）；
   * 新会话继承源 cwd（同一工作空间、列表排最前），标题按「原标题（分支）」派生。
   */
  const continueSession = useCallback(
    (id: string) => {
      void (async () => {
        const target = sessions.find((s) => s.id === id);
        log.debug("新会话中继续（会话级）", {
          op: "fork",
          where: `${where}#continueSession`,
          fields: { sessionId: id, cwd: target?.cwd ?? null },
        });
        try {
          const childId = await forkSessionWithTitle(rpc, id);
          void refreshSessionList({ force: true });
          onOpenChat(childId);
          toast("已在新会话中继续", { kind: "success" });
        } catch (e) {
          log.warn("新会话中继续失败（会话级）", {
            op: "fork",
            where: `${where}#continueSession`,
            fields: errorFields(e, { sessionId: id }),
          });
          toast("新会话中继续失败，请重试", { kind: "error" });
        }
      })();
    },
    [sessions, rpc, onOpenChat, where],
  );

  /**
   * 打开会话对应的聊天：跳聊天页由 useChatSession follow 加载历史。
   *
   * ⚠️ 这里**不要**调 selectPath()：selectPath 会经 persistSessionWorkspace 把当前指针写进
   * boundSessionId 的 dasep_session_meta.workspace——而此刻聊天页还没切到新会话，boundSessionId
   * 还是上一个会话的 id，会把新会话的 cwd 错写进上一个会话的 meta，导致上一个会话被挪错组。
   * 聊天页自己的 useWorkspace(sessionId) effect 会读该会话 meta 并正确设置 current 指针。
   */
  const openChatIn = useCallback(
    (sid?: string) => {
      log.debug("打开会话", {
        op: "open",
        where: `${where}#openChatIn`,
        fields: { sessionId: sid },
      });
      onOpenChat(sid);
      return sid ? byId.get(sid) : undefined;
    },
    [byId, onOpenChat, where],
  );

  return {
    /** 过滤归档后的全部会话行（渲染用）。 */
    sessions,
    byId,
    byWorkspace,
    /** 每会话的归组 canonical key（meta 工作空间标签优先，否则 cwd）；"未分配"兜底组按它判定。 */
    groupKeyById,
    /** 已置顶会话 id。 */
    pinned,
    /** 置顶且仍在列表里的行（置顶任务卡片直接渲染它）。 */
    pinnedSessions,
    /** 侧栏工作空间注册表（各工作空间下的会话行从这里取）。 */
    workspaces,
    togglePin,
    renameSession,
    archiveSession,
    continueSession,
    openChatIn,
    requestDelete,
    cancelDelete,
    confirmDelete,
    /** 待确认删除的行（弹确认框用）；null = 不弹。 */
    deleteTargetId,
    deleteTarget: deleteTargetId ? byId.get(deleteTargetId) : undefined,
  };
}
