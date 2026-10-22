import { useCallback, useMemo, useState } from "react";
import { createRpcClient } from "../services/client.ts";
import { forkSessionWithTitle } from "../services/forkSession.ts";
import type { SessionListItem } from "../services/types.ts";
import type { SessionRowItem } from "../components/SessionRow";
import { useWorkspace } from "dasep-component"
import { errorFields } from "../services/log.ts"
import { getDefaultLogger } from "dasep-common"
import { describeRpcError } from "../services/rpcMessages.ts";
import {
  useSessionList,
  markSessionDeleted,
  markSessionLocallyDeleted,
  markSessionLocallyRestored,
  setSessionLocallyPinned,
  setSessionLocallyTitle,
  refreshSessionList,
} from "../store/sessionListStore";
import { sessionDisplayTitle } from "../store/sessionTitle";
import { resolveSessionRowState, useSessionActivity } from "../store/sessionActivityStore";
import { toast } from "../store/toastStore";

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
  const { workspaces, selectPath } = useWorkspace();
  // 会话列表来自共享 store（侧栏 / 浮层同一份数据，删除/置顶/改名后两边一起刷新）。
  const { sessions: rawSessions, metaRows, archivedIds } = useSessionList();
  // 会话活动状态（谁在跑 / 谁跑完没看）：revision 变化时重算每行的状态位。
  const activity = useSessionActivity();
  const metaBy = useMemo(() => new Map(metaRows.map((m) => [m.session_id, m])), [metaRows]);
  // 过滤 DSH 已归档会话（删除 = 归档，重启后以 workspace/follow 的归档集合为准，不重现）。
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds]);
  const sessions = useMemo(() => {
    // activity.revision 只是「重算触发器」：已读水位 / 当前会话变化时，每行状态位要跟着重算。
    void activity.revision;
    return rawSessions
      .filter((s) => !archivedSet.has(s.sessionId))
      .map((s) => rowOf(s, metaBy.get(s.sessionId)?.user_title ?? null));
  }, [rawSessions, archivedSet, metaBy, activity.revision]);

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
  /** 按工作空间（canonical(cwd)）分组的会话行。 */
  const byWorkspace = useMemo(() => {
    const map = new Map<string, SidebarSessionRow[]>();
    for (const s of sessions) {
      if (!s.cwd) continue;
      const key = canonicalPath(s.cwd);
      const list = map.get(key);
      if (list) list.push(s);
      else map.set(key, [s]);
    }
    return map;
  }, [sessions]);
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
        void refreshSessionList();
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
                    void refreshSessionList();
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
          void refreshSessionList();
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
   * 打开会话对应的聊天：先把它所在的工作空间设为当前（selectPath，仅内存指针），
   * 再打开聊天页由 useChatSession follow 加载历史。返回该行 → 调用方可按 cwd 展开侧栏分组。
   */
  const openChatIn = useCallback(
    (sid?: string) => {
      const row = sid ? byId.get(sid) : undefined;
      if (row?.cwd) {
        selectPath(row.cwd);
        log.debug("打开会话（切换工作空间）", {
          op: "open",
          where: `${where}#openChatIn`,
          fields: { sessionId: sid, cwd: row.cwd },
        });
      }
      onOpenChat(sid);
      return row;
    },
    [byId, selectPath, onOpenChat, where],
  );

  return {
    /** 过滤归档后的全部会话行（渲染用）。 */
    sessions,
    byId,
    byWorkspace,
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
