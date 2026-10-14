import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { createRpcClient } from "../dsh/client.ts";
import { forkSessionWithTitle } from "../dsh/forkSession.ts";
import type { SessionListItem } from "../dsh/types.ts";
import { useAutoScrollbar } from "../hooks/useAutoScrollbar";
import { useWorkspace } from "../hooks/useWorkspace";
import { ICONS, IconCaret, IconDots, IconPin } from "./icons";
import shell from "../styles/layout.module.scss";
import SessionRow, { type SessionRowItem } from "./SessionRow";
import MoreMenu from "./MoreMenu";
import ConfirmDialog from "./ConfirmDialog";
import { errorFields, uiLogger } from "../dsh/log.ts";
import {
  useSessionList,
  markSessionLocallyDeleted,
  markSessionLocallyRestored,
  setSessionLocallyPinned,
  setSessionLocallyTitle,
  refreshSessionList,
} from "../data/sessionListStore";
import { sessionDisplayTitle } from "../data/sessionTitle";
import { resolveSessionRowState, useSessionActivity } from "../data/sessionActivityStore";
import { toast } from "../data/toastStore";

/**
 * 左侧菜单第三卡片：工作空间模块（「置顶任务」+ 真实工作空间列表）。
 *
 * 工作空间来自 DSH 注册表（`useWorkspace().workspaces` → `dasep-workspaces/list`）；
 * 每个工作空间下是该目录的真实会话（`session/list` 按 `canonical(cwd) === path` 归属）；
 * 工作空间按**旗下最新会话的更新时间倒序**排列（最近聊过的排最前），首个默认展开、其余默认折叠。
 * 会话行悬浮可置顶 / 改名 / 删除：置顶与改名**持久化到 dasep_session_meta**（dasep-meta 桥，
 * 显示名优先自定义标题，置顶的会话进「置顶任务」组），删除 = **真删除**（host/dasep-session-delete
 * 桥：DSH 停止并归档 → 删会话磁盘文件 → 清投影缓存 → 清元数据，二次确认后不可恢复）；
 * 工作空间行悬浮显示「创建会话」与「…」：创建会话 = 设为当前并跳转聊天页；
 * 「…」= 打开所在文件夹（桌面壳走 Tauri `reveal_path`、浏览器回退 `dasep/fs/revealPath`；见 revealWorkspace 注释）/ 移除空间（`workspace/delete`）。
 */

/** Windows/POSIX 路径统一（尾斜杠、大小写）后比较，对齐 DSH 的 canonical(cwd) 判定。 */
function canonicalPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** 距 updatedAt 的友好相对时间。 */
function relativeTime(updatedAt: number): string {
  const min = Math.floor((Date.now() - updatedAt) / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  return `${day} 天前`;
}

/**
 * 把一条 DSH 会话摘要映射为会话行。DSH 列表不含标题：空白会话显示「新会话」，
 * 其余用占位「会话 <id 短片段>」；若该会话有**自定义标题**（dasep_session_meta.user_title，
 * 侧栏改名写入），优先显示自定义标题。
 */
function rowOf(
  s: SessionListItem,
  userTitle: string | null,
): SessionRowItem & { cwd?: string } {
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

const log = uiLogger("dasep-ui.workspace-sidebar");

/** 删除/归档失败文案：已知错误码转稳定中文，其余透出（含后端 message 便于排查）。 */
function archiveFriendlyError(e: unknown): string {
  if (typeof e === "object" && e !== null && "code" in e) {
    const code = (e as { code?: string }).code;
    if (code === "workspace/session-active") return "该会话正在运行，无法删除（请先停止后再试）";
    if (code === "session/not-found") return "删除失败：会话不存在或已被删除";
    if (code === "INVALID_SESSION_ID") return "删除失败：会话标识非法";
    if (code === "DASEP_SESSION_DELETE_ERROR") return "删除失败：会话未能完整清理";
  }
  const raw = e instanceof Error ? e.message : String(e);
  return raw.startsWith("dsh rpc") ? `删除失败：${raw}` : raw;
}

export default function AiSidebarWorkspaces({
  onOpenChat,
  onOpenExplorer,
  onOpenHome,
  currentSessionId,
  onOpenNewSession,
}: {
  onOpenChat: (sessionId?: string) => void;
  onOpenExplorer: () => void;
  /** 跳回首页（App.openHome）：删除当前会话后不再新建会话，直接回首页。 */
  onOpenHome: () => void;
  /** 当前打开的会话 id（App 的 session 状态；用于删除当前会话后跳回首页）。 */
  currentSessionId: string | null;
  /** 跳转到新建会话页（App.openChat() 无参），归档当前会话后使用。 */
  onOpenNewSession: () => void;
}) {
  const wsWrapRef = useAutoScrollbar<HTMLDivElement>();
  const { workspaces, selectPath, default: defaultWs } = useWorkspace();
  const rpc = createRpcClient();

  // 会话列表来自共享 store（侧栏 / 浮层同一份数据，删除/置顶/改名后两边一起刷新）。
  const { sessions: rawSessions, metaRows, archivedIds } = useSessionList();
  // 会话活动状态（谁在跑 / 谁跑完没看）：revision 变化时重算每行的状态位。
  const activity = useSessionActivity();
  const metaBy = useMemo(() => new Map(metaRows.map((m) => [m.session_id, m])), [metaRows]);
  // 过滤 DSH 已归档会话（删除 = 归档，重启后以 workspace/follow 的归档集合为准，不重现）。
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds]);
  const sessions = useMemo(
    () => {
      // activity.revision 只是「重算触发器」：已读水位 / 当前会话变化时，每行状态位要跟着重算。
      void activity.revision;
      return rawSessions
        .filter((s) => !archivedSet.has(s.sessionId))
        .map((s) => rowOf(s, metaBy.get(s.sessionId)?.user_title ?? null));
    },
    [rawSessions, archivedSet, metaBy, activity.revision],
  );
  const pinned = useMemo(() => metaRows.filter((m) => m.pinned === 1).map((m) => m.session_id), [metaRows]);

  // 「置顶任务」组恒在最上面，默认**折叠**（展开与否是用户自己的选择）。
  const [pinnedCollapsed, setPinnedCollapsed] = useState(true);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [menuFor, setMenuFor] = useState<string | null>(null);
  // 「…」浮层的定位锚点（被点的那个按钮）：侧栏是 overflow 滚动容器，
  // 菜单必须用 fixed 贴着按钮画，否则靠底部的行点开会看不到菜单。
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  // 已移除的工作空间：点击「移除空间」后立即从侧栏隐藏，再尽力在后端真删。
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  // 待确认移除的工作空间 id：非空时弹出确认框。
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // 待确认删除的会话 id：非空时弹出删除确认框（真删除，不可恢复）。
  const [confirmDeleteSessionId, setConfirmDeleteSessionId] = useState<string | null>(null);
  // 工作空间默认全部折叠，只展开排序第一的（即最近有会话的那个）；仅首次到达时初始化一次，
  // 之后顺序变化不复位（不打断用户当前的展开状态）。
  const collapsedSeeded = useRef(false);

  const byWorkspace = useMemo(() => {
    const map = new Map<string, (SessionRowItem & { cwd?: string })[]>();
    for (const s of sessions) {
      if (!s.cwd) continue;
      const key = canonicalPath(s.cwd);
      const list = map.get(key);
      if (list) list.push(s);
      else map.set(key, [s]);
    }
    return map;
  }, [sessions]);

  const byId = useMemo(() => {
    const map = new Map<string, SessionRowItem & { cwd?: string }>();
    for (const s of sessions) map.set(s.id, s);
    return map;
  }, [sessions]);

  /** 侧栏实际展示的工作空间（排除本次已移除的）。 */
  const visibleWorkspaces = useMemo(
    () => workspaces.filter((w) => !removed.has(w.workspaceId)),
    [workspaces, removed],
  );

  /** 默认工作空间（设置·通用指定）的路径键。 */
  const defaultKey = defaultWs ? canonicalPath(defaultWs.path) : null;

  /**
   * 工作空间排序：按其下**最新会话的更新时间**倒序 —— 最近聊过的排最前。
   *
   * 不再把默认工作空间固定在第一（旧逻辑 = 默认空间恒定排最前）；只有两条工作空间的
   * 最新会话时间**完全相同**时，才用「默认工作空间优先」兜底，其余保持注册表顺序
   * （Array.sort 稳定，同刻元素相对次序不变）。
   */
  const orderedWorkspaces = useMemo(() => {
    /** 该工作空间下最新一条会话的时间（没有会话 → 0，会被排到最后；侧栏本就不展示空空间）。 */
    const latestAt = (ws: { path: string }): number => {
      const rows = byWorkspace.get(canonicalPath(ws.path));
      if (!rows || rows.length === 0) return 0;
      return rows.reduce((max, r) => Math.max(max, r.updatedAt ?? 0), 0);
    };
    return [...visibleWorkspaces].sort((a, b) => {
      const byTime = latestAt(b) - latestAt(a);
      if (byTime !== 0) return byTime;
      if (defaultKey === null) return 0;
      const aDef = canonicalPath(a.path) === defaultKey ? 0 : 1;
      const bDef = canonicalPath(b.path) === defaultKey ? 0 : 1;
      return aDef - bDef;
    });
  }, [visibleWorkspaces, byWorkspace, defaultKey]);

  /** 侧栏只展示**下面有会话**的工作空间；全部工作空间在「工作空间」箭头入口（WorkspaceExplorer）里查。 */
  const workspaceWithSessions = useMemo(
    () => orderedWorkspaces.filter((w) => byWorkspace.get(canonicalPath(w.path))?.length),
    [orderedWorkspaces, byWorkspace],
  );

  // 默认折叠所有工作空间，只展开排序第一的（按其下最新会话倒序后的第一个）；
  // 仅在列表首次到达时初始化一次。
  useEffect(() => {
    if (collapsedSeeded.current || workspaceWithSessions.length === 0) return;
    collapsedSeeded.current = true;
    setCollapsed(
      Object.fromEntries(workspaceWithSessions.map((w, i) => [w.workspaceId, i !== 0])),
    );
  }, [workspaceWithSessions]);

  const pinnedSessions = pinned
    .map((id) => byId.get(id))
    .filter((s): s is SessionRowItem & { cwd?: string } => s !== undefined);

  // 会话搜索（P2-6）：空串 = 正常分组视图；非空 = 平铺「搜索结果」（按显示名过滤，含自定义标题）。
  const [query, setQuery] = useState("");
  const searching = query.trim().length > 0;
  const searchResults = useMemo(() => {
    if (!searching) return [];
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => s.title.toLowerCase().includes(q));
  }, [sessions, query, searching]);

  const findWorkspace = (workspaceId: string) =>
    workspaces.find((w) => w.workspaceId === workspaceId);

  /** 该工作空间是否为默认工作空间（默认项固定第一、且不可移除）。 */
  const isDefaultWorkspace = (ws: { path: string }) =>
    defaultKey !== null && canonicalPath(ws.path) === defaultKey;

  /** 该工作空间下面是否还有会话/消息任务（有则不可移除）。 */
  const hasSessions = (ws: { path: string }) =>
    (byWorkspace.get(canonicalPath(ws.path))?.length ?? 0) > 0;

  const togglePin = (id: string) => {
    const next = !pinned.includes(id);
    log.debug(next ? "置顶会话" : "取消置顶会话", {
      op: "update",
      where: "components/AiSidebarWorkspaces.tsx#togglePin",
      fields: { sessionId: id },
    });
    // 乐观更新共享 store（侧栏/浮层同时生效），持久化到 dasep_session_meta；失败回滚。
    setSessionLocallyPinned(id, next);
    rpc
      .setSessionPinned(id, next)
      .catch((err: unknown) => {
        log.error("置顶持久化失败，回滚本地状态", { op: "update", where: "components/AiSidebarWorkspaces.tsx#togglePin", fields: errorFields(err, { sessionId: id }) });
        setSessionLocallyPinned(id, !next);
      });
  };

  const renameSession = (id: string, title: string) => {
    log.debug("重命名会话", {
      op: "update",
      where: "components/AiSidebarWorkspaces.tsx#renameSession",
      fields: { sessionId: id, title },
    });
    // 乐观更新显示名，持久化到 dasep_session_meta.user_title；失败重新拉取。
    setSessionLocallyTitle(id, title);
    rpc
      .setSessionTitle(id, title)
      .catch((err: unknown) => {
        log.error("重命名持久化失败，重新拉取", { op: "update", where: "components/AiSidebarWorkspaces.tsx#renameSession", fields: errorFields(err, { sessionId: id }) });
        void refreshSessionList();
      });
  };

  /**
   * 打开会话对应的聊天：先把它所在的工作空间设为当前（selectPath，仅内存指针），
   * 并展开侧栏该工作空间组，再打开聊天页由 useChatSession follow 加载历史。
   */
  const openChatIn = (sid?: string) => {
    if (sid) {
      const s = byId.get(sid);
      if (s?.cwd) {
        selectPath(s.cwd);
        const ws = workspaces.find((w) => canonicalPath(w.path) === canonicalPath(s.cwd!));
        if (ws) setCollapsed((c) => ({ ...c, [ws.workspaceId]: false }));
        log.debug("打开会话（切换工作空间）", {
          op: "open",
          where: "components/AiSidebarWorkspaces.tsx#openChatIn",
          fields: { sessionId: sid, cwd: s.cwd },
        });
      }
    }
    onOpenChat(sid);
  };

  /** 删除会话（侧栏）：二次确认后真删（不可恢复）。 */
  /** 归档会话（侧栏）：去掉二次确认，直接归档并弹「可撤销」提示（撤销归档保留）。 */
  const archiveSession = (id: string) => {
    setMenuFor(null);
    void doArchiveSession(id);
  };

  /** 删除会话（侧栏）：二次确认后真删（不可恢复）。 */
  const removeSession = (id: string) => {
    setMenuFor(null);
    setConfirmDeleteSessionId(id);
  };

  /**
   * 会话级「新会话中继续」：把整个会话 fork 到新会话并打开。
   *
   * 与聊天窗消息级入口共用 fork 领域模块（`forkSessionWithTitle`），
   * 这里不传 atSeq → 继承源会话最近完成回合前缀（整个会话语义）；
   * 新会话继承源 cwd（同一工作空间、列表排最前），标题按「原标题（分支）」派生。
   */
  const continueSession = (id: string) => {
    setMenuFor(null);
    void doContinueSession(id);
  };

  const doContinueSession = async (id: string) => {
    const target = sessions.find((s) => s.id === id);
    log.debug("新会话中继续（会话级）", {
      op: "fork",
      where: "components/AiSidebarWorkspaces.tsx#doContinueSession",
      fields: { sessionId: id, cwd: target?.cwd ?? null },
    });
    try {
      const childId = await forkSessionWithTitle(rpc, id);
      void refreshSessionList();
      onOpenChat(childId);
      toast("已在新会话中继续", { kind: "success" });
    } catch (e) {
      log.warn("新会话中继续失败（会话级）", {
        op: "fork",
        where: "components/AiSidebarWorkspaces.tsx#doContinueSession",
        fields: errorFields(e, { sessionId: id }),
      });
      toast("新会话中继续失败，请重试", { kind: "error" });
    }
  };

  /** 归档会话：先 workspace/archiveSession 成功（stopActivity 停止其运行工作）→ 再本地移除；
   *  失败时列表不动 + 带错误码提示，绝不「假成功」（否则重启后会话复活）。 */
  const doArchiveSession = async (id: string) => {
    const target = sessions.find((s) => s.id === id);
    log.debug("归档会话", {
      op: "archive",
      where: "components/AiSidebarWorkspaces.tsx#doArchiveSession",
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
            rpc.unarchiveSession(id)
              .then(() => {
                // 本地先从归档集合移除（对称于 markSessionLocallyDeleted），
                // 不依赖 workspace/follow 帧；再刷新列表兜底。
                markSessionLocallyRestored(id);
                void refreshSessionList();
              })
              .catch((err: unknown) => {
                log.warn("撤销归档失败", { op: "unarchive", where: "components/AiSidebarWorkspaces.tsx", fields: errorFields(err, { sessionId: id }) });
                toast("撤销归档失败", { kind: "error" });
              });
          },
        },
      });
    } catch (err: unknown) {
      log.warn("归档会话失败", {
        op: "archive",
        where: "components/AiSidebarWorkspaces.tsx#doArchiveSession",
        fields: errorFields(err, { sessionId: id }),
      });
      toast(archiveFriendlyError(err), { kind: "error" });
    }
  };

  /** 真删除会话：host/dasep-session-delete 桥编排（DSH 停止并归档 → 删磁盘文件 → 清缓存 → 清元数据）；
   *  成功 → 本地移除（登记进归档集合，与 DSH 归档集合一致，重启不重现）；失败 → 列表不动 + 带错误码提示。 */
  const doRemoveSession = async (id: string) => {
    const target = sessions.find((s) => s.id === id);
    log.debug("删除会话", {
      op: "delete",
      where: "components/AiSidebarWorkspaces.tsx#doRemoveSession",
      fields: { sessionId: id, cwd: target?.cwd ?? null },
    });
    try {
      // 宿主编排：stopActivity 停止运行工作 + 归档 + 删文件 + 清缓存 + 清元数据（幂等）。
      await rpc.deleteSession(id);
      // 后端已 durable 落盘，本地再从共享 store 移除并登记进归档集合（侧栏/浮层同时消失）。
      markSessionLocallyDeleted(id);
      // 删除的是当前打开的会话 → 跳回首页（不再自动新建会话）。
      if (id === currentSessionId) onOpenHome();
      toast("已删除对话", { kind: "success" });
    } catch (err: unknown) {
      log.warn("删除会话失败", {
        op: "delete",
        where: "components/AiSidebarWorkspaces.tsx#doRemoveSession",
        fields: errorFields(err, { sessionId: id }),
      });
      toast(archiveFriendlyError(err), { kind: "error" });
    }
  };

  /** 移除工作空间：先从侧栏移除（立即生效），再调 `workspace/delete` 在 DSH 注册表真删；
   *  后端失败只打印原因（下次启动会重新出现），不阻塞界面。 */
  const removeWorkspace = (workspaceId: string) => {
    setMenuFor(null);
    const ws = findWorkspace(workspaceId);
    if (!ws) return;
    // 默认工作空间受保护：不可移除；下面有会话/任务的工作空间也不可移除（需先清空）。
    if (isDefaultWorkspace(ws) || hasSessions(ws)) return;
    setRemoved((r) => new Set(r).add(workspaceId));
    setCollapsed((c) => {
      const next = { ...c };
      delete next[workspaceId];
      return next;
    });
    rpc.deleteWorkspace(workspaceId)
      .then(() => {
        log.debug("移除工作空间", {
          op: "remove",
          where: "components/AiSidebarWorkspaces.tsx#removeWorkspace",
          fields: { workspaceId, path: ws.path },
        });
      })
      .catch((err: unknown) => {
        log.error("移除工作空间失败（仅从侧栏本地移除）", { op: "remove", where: "components/AiSidebarWorkspaces.tsx#removeWorkspace", fields: errorFields(err, { path: ws.path }) });
      });
  };

  /**
   * 打开所在文件夹：**桌面壳环境优先走 Tauri 命令 `reveal_path`**，浏览器环境回退到
   * `dasep/fs/revealPath` 工具桥。
   *
   * 为什么要分两条路：
   *  - **前置只有桌面壳做得到**。Windows 有前台锁定（Foreground Lock）：由无窗口的后台进程
   *    （DSH node 宿主）发起的 GUI 子进程不能抢前台，Explorer 窗口只会停在后面/闪任务栏。
   *    桌面壳自己有前台窗口，它调 `SetForegroundWindow` 才生效（见 src-tauri/src/desktop/reveal.rs）。
   *  - DSH 官方 `session/openWorkspacePath` 不能用：其 Windows 实现把原生进程以
   *    `windowsHide: true`（`SW_HIDE`）拉起 —— 进程起来了、还回 `{opened:true}`，
   *    屏幕上却什么都没有（「点了没反应」）。
   *
   * 语义：**目录 → 进入该目录**；文件 → 在所在目录中选中。
   */
  const revealWorkspace = (workspaceId: string) => {
    setMenuFor(null);
    const ws = findWorkspace(workspaceId);
    if (!ws) return;
    // 回退链：DSH 工具桥（能开窗；浏览器环境下也走这条）
    const viaBridge = () =>
      rpc
        .revealPath(ws.path)
        .then((result) => {
          if (!result.ok) log.error("打开所在文件夹失败", { op: "open", where: "components/AiSidebarWorkspaces.tsx#revealWorkspace", fields: { path: ws.path, error: result.error ?? "未知原因" } });
        })
        .catch((err: unknown) => {
          log.error("打开所在文件夹失败（桥不可达）", { op: "open", where: "components/AiSidebarWorkspaces.tsx#revealWorkspace", fields: errorFields(err, { path: ws.path }) });
        });
    const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (inTauri) {
      // 桌面壳：能把 Explorer 窗口提到最前；命令未注册（旧壳）时回退到桥。
      invoke<string>("reveal_path", { path: ws.path }).catch((err: unknown) => {
        log.warn("Tauri reveal_path 不可用，回退 DSH 桥", { op: "open", where: "components/AiSidebarWorkspaces.tsx#revealWorkspace", fields: errorFields(err) });
        return viaBridge();
      });
      return;
    }
    void viaBridge();
  };

  /** 在该工作空间下新建会话：设为当前工作空间并跳转聊天页。 */
  const startSessionIn = (workspaceId: string) => {
    setMenuFor(null);
    const ws = findWorkspace(workspaceId);
    if (!ws) return;
    log.debug("新建会话（切换工作空间）", {
      op: "add",
      where: "components/AiSidebarWorkspaces.tsx#startSessionIn",
      fields: { workspaceId, path: ws.path },
    });
    selectPath(ws.path);
    onOpenChat();
  };

  // 点击行外关闭「…」弹层。
  useEffect(() => {
    if (!menuFor) return;
    const onDoc = () => setMenuFor(null);
    document.addEventListener("click", onDoc);
    return () => document.removeEventListener("click", onDoc);
  }, [menuFor]);

  return (
    <>
      <div className={shell.navItem + " " + shell.wsRoot}>
        {ICONS["folder"]}
        <span>工作空间</span>
        <button
          type="button"
          className={shell.wsRootArrow}
          title="打开工作空间"
          aria-label="打开工作空间"
          data-ws-trigger
          onClick={() => onOpenExplorer()}
        >
          {ICONS["arrow"]}
        </button>
      </div>
      {/* 会话搜索（P2-6）：按显示名（含自定义标题）过滤；有查询时改平铺「搜索结果」，不再分组。 */}
      <div className={shell.wsSearch}>
        <span className={shell.wsSearchIc}>{ICONS["search"]}</span>
        <input
          className={shell.wsSearchInput}
          type="search"
          value={query}
          placeholder="搜索会话"
          aria-label="搜索会话"
          onChange={(e) => setQuery(e.target.value)}
        />
        {query !== "" && (
          <button
            type="button"
            className={shell.wsSearchClear}
            title="清除搜索"
            aria-label="清除搜索"
            onClick={() => setQuery("")}
          >
            {ICONS["close"]}
          </button>
        )}
      </div>
      <div ref={wsWrapRef} className={shell.wsWrap}>
        {searching ? (
          <div className={shell.wsGroup}>
            <div className={shell.wsHeadStatic}>
              <span className={shell.wsIc}>{ICONS["search"]}</span>
              <span className={shell.wsN}>搜索结果</span>
              <span className={shell.wsCount}>{searchResults.length}</span>
            </div>
            <div className={shell.wsBody}>
              {searchResults.length === 0 ? (
                <div className={shell.wsEmpty}>没有匹配的会话</div>
              ) : (
                searchResults.map((s) => (
                  <SessionRow
                    key={s.id}
                    session={s}
                    pinned={pinned.includes(s.id)}
                    active={currentSessionId === s.id}
                    onOpenChat={openChatIn}
                    onTogglePin={() => togglePin(s.id)}
                    onRename={(t) => renameSession(s.id, t)}
                    onArchive={() => archiveSession(s.id)}
                    onDelete={() => removeSession(s.id)}
                    onContinue={() => continueSession(s.id)}
                  />
                ))
              )}
            </div>
          </div>
        ) : (
        <>
        <div className={shell.wsGroup}>
          <div
            className={pinnedCollapsed ? `${shell.wsHead} ${shell.collapsed}` : shell.wsHead}
            onClick={() => setPinnedCollapsed((v) => !v)}
          >
            <span className={shell.wsIc}>
              <IconPin />
            </span>
            <span className={shell.wsN}>置顶任务</span>
            <IconCaret />
          </div>
          {!pinnedCollapsed && (
            <div className={shell.wsBody}>
              {pinnedSessions.length === 0 ? (
                <div className={shell.wsEmpty}>暂无置顶任务</div>
              ) : (
                pinnedSessions.map((s) => (
                  <SessionRow
                    key={s.id}
                    session={s}
                    pinned
                    active={currentSessionId === s.id}
                    onOpenChat={openChatIn}
                    onTogglePin={() => togglePin(s.id)}
                    onRename={(t) => renameSession(s.id, t)}
                    onArchive={() => archiveSession(s.id)}
                    onDelete={() => removeSession(s.id)}
                    onContinue={() => continueSession(s.id)}
                  />
                ))
              )}
            </div>
          )}
        </div>

        {workspaceWithSessions.map((ws) => (
          <div className={shell.wsGroup} key={ws.workspaceId}>
            <div
              className={collapsed[ws.workspaceId] ? `${shell.wsHead} ${shell.collapsed}` : shell.wsHead}
              onClick={() => setCollapsed((c) => ({ ...c, [ws.workspaceId]: !c[ws.workspaceId] }))}
            >
              <span className={shell.wsIc}>{ICONS["window"]}</span>
              <span className={shell.wsN}>{ws.title}</span>
              <div className={shell.wsActions} data-ws-actions>
                <button
                  className={shell.sessBtn}
                  title="在该工作空间创建会话"
                  aria-label="在该工作空间创建会话"
                  onClick={(e) => {
                    e.stopPropagation();
                    startSessionIn(ws.workspaceId);
                  }}
                >
                  {ICONS["chat"]}
                </button>
                <button
                  className={shell.sessBtn}
                  title="更多操作"
                  aria-label="更多操作"
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenuAnchor(e.currentTarget);
                    setMenuFor(menuFor === ws.workspaceId ? null : ws.workspaceId);
                  }}
                >
                  <IconDots />
                </button>
              </div>
              {menuFor === ws.workspaceId && (
                <MoreMenu
                  anchor={menuAnchor}
                  items={[
                    {
                      key: "open",
                      label: "打开工作目录",
                      icon: ICONS["folder"],
                      onClick: () => revealWorkspace(ws.workspaceId),
                    },
                    {
                      key: "remove",
                      label: "移除空间",
                      icon: ICONS["trash"],
                      danger: true,
                      disabled: isDefaultWorkspace(ws) || hasSessions(ws),
                      tip: isDefaultWorkspace(ws)
                        ? "默认工作空间不可移除"
                        : hasSessions(ws)
                          ? "该工作空间下有会话/任务，请先清空再移除"
                          : undefined,
                      onClick: () => {
                        setMenuFor(null);
                        setConfirmRemove(ws.workspaceId);
                      },
                    },
                  ]}
                />
              )}
              <IconCaret />
            </div>
            {!collapsed[ws.workspaceId] && (
              <div className={shell.wsBody}>
                {(byWorkspace.get(canonicalPath(ws.path)) ?? []).map((s) => (
                  <SessionRow
                    key={s.id}
                    session={s}
                    pinned={pinned.includes(s.id)}
                    active={currentSessionId === s.id}
                    onOpenChat={openChatIn}
                    onTogglePin={() => togglePin(s.id)}
                    onRename={(t) => renameSession(s.id, t)}
                    onArchive={() => archiveSession(s.id)}
                    onDelete={() => removeSession(s.id)}
                    onContinue={() => continueSession(s.id)}
                  />
                ))}
              </div>
            )}
          </div>
        ))}
        </>
        )}
      </div>

      {confirmRemove && (
        <ConfirmDialog
          title="移除工作空间"
          description={
            <>
              确定要移除工作空间「
              <strong>{findWorkspace(confirmRemove)?.title ?? ""}</strong>
              」吗？仅移除工作空间本身，其下的任务与会话不会被删除。
            </>
          }
          confirmText="移除"
          danger
          onConfirm={() => {
            removeWorkspace(confirmRemove);
            setConfirmRemove(null);
          }}
          onCancel={() => setConfirmRemove(null)}
        />
      )}

      {confirmDeleteSessionId && (
        <ConfirmDialog
          title="删除对话"
          description={
            <>
              确定要删除对话「
              <strong>{byId.get(confirmDeleteSessionId)?.title ?? ""}</strong>
              」吗？删除后该对话的本地记录将不可恢复。
            </>
          }
          confirmText="删除"
          danger
          onConfirm={() => {
            const id = confirmDeleteSessionId;
            setConfirmDeleteSessionId(null);
            void doRemoveSession(id);
          }}
          onCancel={() => setConfirmDeleteSessionId(null)}
        />
      )}
    </>
  );
}