import {  useEffect, useMemo, useRef, useState } from "react";
import {
  createRpcClient,
  useSessionList,
  markSessionDeleted,
  markSessionLocallyDeleted,
  setSessionLocallyPinned,
  setSessionLocallyTitle,
  refreshSessionList,
  useWorkspace,
  useAutoScrollbar,
  ICONS,
  ConfirmDialog,
  toast,
} from "@dasep-ai/component";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import {  getDefaultLogger } from "@dasep-ai/common"
import SessionRow, { type SessionRowItem } from "../SessionRow";
// 归组口径与侧栏共享（hooks/useSidebarSessions.ts）：canonical 比较 + meta 工作空间标签优先，
// 避免两处各写一份慢慢漂移（浮层曾只按 cwd 严格分组，cwd 匹配不上注册表的会话全掉「未分配」）。
import { canonicalPath, sessionGroupPath, fetchEmployeeSessionIds, isEmployeeWorkspaceCwd } from "../../hooks/useSidebarSessions.ts";
import styles from "../../styles/workspace-explorer.module.scss";
import { sessionDisplayTitle } from "@dasep-ai/component/src/chat-view/store/sessionTitle.ts";
import { resolveSessionRowState, useSessionActivity } from "../../store/sessionActivityStore";

const log = getDefaultLogger("dasep-ui.workspace-explorer");

/** 取路径最后一段作为展示名。 */
function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || path;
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

/** 一个任务（会话）行；多带 cwd 用于归属工作空间。 */
type Task = SessionRowItem & { cwd: string };

/** 一个工作空间节点。 */
interface WsNode {
  id: string;
  name: string;
  path: string;
  tasks: Task[];
}

/**
 * 工作空间浏览浮层（**独立于聊天窗口**，点侧栏「工作空间」右侧箭头时按需挂载）。
 *
 * 结构对齐「知识库」左栏：头部卡片 → 搜索 → 工作空间（可展开，展开列出下级任务会话）。
 * 任务行复用侧栏会话行 `SessionRow`：悬浮显操作、单击进聊天、行内改名/删除/置顶与本侧一致。
 * 工作空间行悬浮显示「在该工作空间创建会话」图标。
 * 搜索框输入即时过滤：命中工作空间名或下级任务名的工作空间才会列出，命中项自动展开。
 * 仅点头部右侧关闭图标才关闭。
 */
export default function WorkspaceExplorer({
  onOpenChat,
  onClose,
  onOpenHome,
  currentSessionId,
  onOpenNewSession,
}: {
  onOpenChat: (sessionId?: string) => void;
  onClose: () => void;
  /** 跳回首页（App.openHome）：删除当前会话后不再新建会话，直接回首页。 */
  onOpenHome: () => void;
  /** 当前打开的会话 id（删除当前会话后跳回首页）。 */
  currentSessionId: string | null;
  /** 跳转到新建会话页（归档当前会话后使用）。 */
  onOpenNewSession: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { workspaces, selectPath, default: defaultWs } = useWorkspace();
  const rpc = createRpcClient();
  const sbRef = useAutoScrollbar<HTMLDivElement>();

  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  // 待确认删除的任务（会话）id：非空时弹出删除确认框（真删除，不可恢复）。
  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<string | null>(null);

  // 高度不超出右侧工作区域：把浮层顶边对齐到顶栏下沿（工作区顶边）。
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const header = document.querySelector("header");
    if (header) el.style.top = `${header.getBoundingClientRect().bottom}px`;
  }, []);

  // 会话列表来自共享 store（与侧栏同一份数据，删除/置顶/改名后两边一起刷新）。
  // 工作空间搜索浮层显示全部会话（含已归档）；侧栏才过滤归档。
  const { sessions: rawSessions, metaRows, archivedIds } = useSessionList();
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds]);
  // 数字员工会话隔离：拉 dasep.db 的「员工↔DSH会话」sessionId 集合，剔除浮层里的员工会话，
  // 与首页左侧「新建任务」列表保持同一套可见性（员工会话归属数字员工模块，不在此展示）。
  const [employeeSessionIds, setEmployeeSessionIds] = useState<ReadonlySet<string>>(new Set());
  const rawSessionIdKey = useMemo(() => rawSessions.map((s) => s.sessionId).join(" "), [rawSessions]);
  useEffect(() => {
    let alive = true;
    void fetchEmployeeSessionIds()
      .then((ids) => { if (alive) setEmployeeSessionIds(ids); })
      .catch(() => {});
    return () => { alive = false; };
  }, [rawSessionIdKey]);
  // 会话活动状态（谁在跑 / 谁跑完没看）：revision 变化时重算每行的状态位。
  const activity = useSessionActivity();
  const metaBy = useMemo(() => new Map(metaRows.map((m) => [m.session_id, m])), [metaRows]);
  const tasks = useMemo<Task[]>(
    () => {
      // activity.revision 只是「重算触发器」：已读水位 / 当前会话变化时重算每行状态位。
      void activity.revision;
      return rawSessions
        .filter((s) => !employeeSessionIds.has(s.sessionId))
        // 兜底：cwd 落在员工/团队工作空间下的一律剔除（映射表收不全被「新建」顶掉的历史孤儿）。
        .filter((s) => !isEmployeeWorkspaceCwd(s.cwd))
        .map((s) => ({
          id: s.sessionId,
          cwd: s.cwd ?? "",
          title: sessionDisplayTitle(s.sessionId, {
            userTitle: metaBy.get(s.sessionId)?.user_title,
            blank: s.blank,
          }),
          time: relativeTime(s.updatedAt),
          updatedAt: s.updatedAt,
          state: resolveSessionRowState(s.sessionId, s.updatedAt, s.running),
        }));
    },
    [rawSessions, metaBy, activity.revision, employeeSessionIds],
  );
  const pinned = useMemo(() => metaRows.filter((m) => m.pinned === 1).map((m) => m.session_id), [metaRows]);

  const groupKeyByTaskId = useMemo(() => {
    // 归组口径与侧栏（useSidebarSessions.groupKeyById）一致：
    // meta 对话级工作空间标签优先，否则 cwd；匹配不上任何已登记工作空间的 key
    // （如 QQ bot 拉起的会话 cwd 是 DSH 进程目录）重映射到默认工作空间，
    // 否则这类会话在浮层里掉进「未分配」、侧栏却在默认工作空间 —— 两边对不上。
    const regKeys = new Set(workspaces.map((w) => canonicalPath(w.path)));
    const defaultKey = defaultWs ? canonicalPath(defaultWs.path) : undefined;
    const map = new Map<string, string>();
    for (const t of tasks) {
      const raw = metaBy.get(t.id)?.workspace;
      const p = sessionGroupPath({ cwd: t.cwd }, raw);
      let key = p ? canonicalPath(p) : undefined;
      if (key !== undefined && defaultKey && !regKeys.has(key)) key = defaultKey;
      if (key !== undefined) map.set(t.id, key);
    }
    return map;
  }, [tasks, metaBy, workspaces, defaultWs?.path]);

  const nodes = useMemo<WsNode[]>(() => {
    return workspaces.map((w) => {
      const key = canonicalPath(w.path);
      return {
        id: w.workspaceId,
        name: w.title || baseName(w.path),
        path: w.path,
        tasks: tasks.filter((t) => groupKeyByTaskId.get(t.id) === key),
      };
    });
  }, [workspaces, tasks, groupKeyByTaskId]);

  const kw = search.trim().toLowerCase();

  /**
   * 兜底任务：归组 key 都算不出来的会话（无 cwd、无 meta 标签；或没有默认工作空间可承接
   * 重映射）。注册表为空（如清空 .dasep 重建）时，落在默认工作空间下的会话已由上面的
   * 重映射归入默认组，不会再整体涌进这里 —— 只有真正无处归属的会话才收进「未分配工作空间」。
   * 搜索时按标题过滤。
   */
  const orphanTasks = useMemo<Task[]>(() => {
    const matched = tasks.filter((t) => !groupKeyByTaskId.has(t.id));
    if (kw === "") return matched;
    return matched.filter((t) => t.title.toLowerCase().includes(kw));
  }, [tasks, groupKeyByTaskId, kw]);

  // 搜索过滤：命中工作空间名（列出其全部任务）或命中下级任务名。
  const rows = useMemo(() => {
    const base = nodes
      .map((w) => {
        const nameHit = kw !== "" && w.name.toLowerCase().includes(kw);
        const list =
          kw === "" || nameHit ? w.tasks : w.tasks.filter((t) => t.title.toLowerCase().includes(kw));
        const hit = kw === "" || nameHit || list.length > 0;
        return { ...w, tasks: list, hit };
      })
      .filter((r) => r.hit);
    // 兜底节点「未分配工作空间」：始终参与列表（命中搜索时按其命中结果）；无兜底任务则不显示。
    const orphanNode: WsNode = { id: "__orphan__", name: "未分配工作空间", path: "", tasks: orphanTasks };
    return [...base, { ...orphanNode, hit: orphanTasks.length > 0 }].filter((r) => r.hit);
  }, [nodes, kw, orphanTasks]);

  // 输入变化时全部展开（让命中结果直接可见）。
  useEffect(() => {
    setCollapsed({});
  }, [kw]);

  const togglePin = (id: string) => {
    const next = !pinned.includes(id);
    log.debug(next ? "置顶会话（浮层）" : "取消置顶会话（浮层）", {
      op: "update",
      where: "components/workspace/WorkspaceExplorer.tsx#togglePin",
      fields: { sessionId: id },
    });
    // 乐观更新共享 store（侧栏/浮层同时生效），持久化到 dasep_session_meta；失败回滚。
    setSessionLocallyPinned(id, next);
    rpc
      .setSessionPinned(id, next)
      .catch((err: unknown) => {
        log.error("置顶持久化失败（浮层），回滚", { op: "update", where: "components/workspace/WorkspaceExplorer.tsx#togglePin", fields: errorFields(err, { sessionId: id }) });
        setSessionLocallyPinned(id, !next);
      });
  };

  const renameTask = (id: string, title: string) => {
    log.debug("重命名会话（浮层）", {
      op: "update",
      where: "components/workspace/WorkspaceExplorer.tsx#renameTask",
      fields: { sessionId: id, title },
    });
    // 乐观更新显示名，持久化到 dasep_session_meta.user_title；失败重新拉取。
    setSessionLocallyTitle(id, title);
    rpc
      .setSessionTitle(id, title)
      .catch((err: unknown) => {
        log.error("重命名持久化失败（浮层），重新拉取", { op: "update", where: "components/workspace/WorkspaceExplorer.tsx#renameTask", fields: errorFields(err, { sessionId: id }) });
        void refreshSessionList({ force: true });
      });
  };

  /** 归档任务（浮层）：去掉二次确认，直接归档并弹「可撤销」提示。 */
  const archiveTask = (id: string) => {
    void doArchiveTask(id);
  };

  /** 归档会话（浮层）：本地先移除 → workspace/archiveSession → 成功 toast（带撤销）/ 失败 toast。 */
  const doArchiveTask = async (id: string) => {
    const target = tasks.find((t) => t.id === id);
    log.debug("归档会话（浮层）", {
      op: "archive",
      where: "components/workspace/WorkspaceExplorer.tsx#doArchiveTask",
      fields: { sessionId: id, cwd: target?.cwd ?? null },
    });
    // 本地先从共享 store 移除并登记进归档集合（立即生效，侧栏/浮层同时消失）。
    markSessionLocallyDeleted(id);
    try {
      await rpc.archiveSession(id);
      // 归档的是当前打开的会话 → 跳回新建会话页（App 把 session 置 null，聊天页据此新建）。
      if (id === currentSessionId) onOpenNewSession();
      toast("已归档，你可以撤销", {
        kind: "success",
        action: {
          label: "撤销",
          onClick: () => {
            rpc.unarchiveSession(id)
              .then(() => { void refreshSessionList({ force: true }); })
              .catch((err: unknown) => {
                log.warn("撤销归档失败（浮层）", { op: "unarchive", where: "components/workspace/WorkspaceExplorer.tsx", fields: errorFields(err, { sessionId: id }) });
                toast("撤销归档失败", { kind: "error" });
              });
          },
        },
      });
    } catch (err: unknown) {
      log.warn("归档会话失败（浮层）", {
        op: "archive",
        where: "components/workspace/WorkspaceExplorer.tsx#doArchiveTask",
        fields: errorFields(err, { sessionId: id }),
      });
      toast("归档失败", { kind: "error" });
    }
  };

  /** 删除任务（浮层）：二次确认后真删（不可恢复）。 */
  const removeTask = (id: string) => {
    setConfirmDeleteTaskId(id);
  };

  /** 真删除会话（浮层）：host/dasep-session-delete 桥编排；成功 → 本地移除，失败 → 列表不动。 */
  const doRemoveTask = async (id: string) => {
    const target = tasks.find((t) => t.id === id);
    log.debug("删除会话（浮层）", {
      op: "delete",
      where: "components/workspace/WorkspaceExplorer.tsx#doRemoveTask",
      fields: { sessionId: id, cwd: target?.cwd ?? null },
    });
    try {
      // 宿主编排：stopActivity 停止运行工作 + 归档 + 删文件 + 清缓存 + 清元数据（幂等）。
      await rpc.deleteSession(id);
      // 后端已 durable 落盘，本地再从共享 store 移除并记墓碑（侧栏/浮层同时消失；
      // 墓碑防 DSH 重启前的僵尸记录经 refresh 复活 —— 见 sessionListStore.markSessionDeleted）。
      markSessionDeleted(id);
      // 删除的是当前打开的会话 → 跳回首页（不再自动新建会话）。
      if (id === currentSessionId) onOpenHome();
      toast("已删除对话", { kind: "success" });
    } catch (err: unknown) {
      log.warn("删除会话失败（浮层）", {
        op: "delete",
        where: "components/workspace/WorkspaceExplorer.tsx#doRemoveTask",
        fields: errorFields(err, { sessionId: id }),
      });
      toast("删除失败", { kind: "error" });
    }
  };

  /** 撤销归档（浮层）：调 workspace/unarchiveSession，会话重新出现在侧栏。 */
  const unarchiveTask = async (id: string) => {
    log.debug("撤销归档会话（浮层）", {
      op: "unarchive",
      where: "components/workspace/WorkspaceExplorer.tsx#unarchiveTask",
      fields: { sessionId: id },
    });
    try {
      await rpc.unarchiveSession(id);
      void refreshSessionList({ force: true });
      toast("已撤销归档", { kind: "success" });
    } catch (err: unknown) {
      log.warn("撤销归档失败（浮层）", {
        op: "unarchive",
        where: "components/workspace/WorkspaceExplorer.tsx#unarchiveTask",
        fields: errorFields(err, { sessionId: id }),
      });
      toast("撤销归档失败", { kind: "error" });
    }
  };

  /** 在该工作空间新建会话：设为当前工作空间并打开聊天窗口（浮层随之收起）。 */
  const startSession = (path: string) => {
    selectPath(path);
    onOpenChat();
    log.debug("新建会话（浮层，切换工作空间）", {
      op: "create",
      where: "components/workspace/WorkspaceExplorer.tsx#startSession",
      fields: { cwd: path },
    });
  };

  return (
    <div className={styles.overlay} ref={rootRef} role="dialog" aria-label="工作空间">
      <aside className={styles.side}>
        <div className={styles.sideTop}>
          {/* 头部卡片 */}
          <div className={styles.hero}>
            <span className={styles.heroIc}>{ICONS["layers"]}</span>
            <span className={styles.heroMain}>
              <span className={styles.heroTitle}>工作空间</span>
              <span className={styles.heroSub}>
                {nodes.length} 个工作空间 · {tasks.length} 个任务
              </span>
            </span>
            <button
              type="button"
              className={styles.heroClose}
              title="关闭"
              aria-label="关闭"
              onClick={onClose}
            >
              {ICONS["x"]}
            </button>
          </div>

          {/* 搜索 */}
          <label className={styles.search}>
            {ICONS["search"]}
            <input
              value={search}
              placeholder="搜索工作空间 / 任务"
              onChange={(e) => setSearch(e.target.value)}
            />
            {search !== "" && (
              <button
                type="button"
                className={styles.searchClear}
                aria-label="清空"
                onClick={() => setSearch("")}
              >
                {ICONS["x"]}
              </button>
            )}
          </label>
        </div>

        {/* 工作空间 → 任务 树 */}
        <div className={styles.tree} ref={sbRef}>
          {rows.map((w) => {
            const col = collapsed[w.id] ?? false;
            return (
              <div key={w.id} className={styles.group}>
                <div className={[styles.row, col ? styles.col : ""].filter(Boolean).join(" ")}>
                  <button
                    type="button"
                    className={styles.rowSel}
                    onClick={() => setCollapsed((c) => ({ ...c, [w.id]: !c[w.id] }))}
                  >
                    <span className={styles.rowIc}>{ICONS["folder"]}</span>
                    <span className={styles.rowName} title={w.name}>
                      {w.name}
                    </span>
                  </button>
                  <button
                    type="button"
                    className={styles.rowNew}
                    title="在该工作空间创建会话"
                    aria-label="在该工作空间创建会话"
                    onClick={() => startSession(w.path)}
                  >
                    {ICONS["chat"]}
                  </button>
                  <button
                    type="button"
                    className={styles.caretBtn}
                    aria-label={col ? "展开" : "折叠"}
                    onClick={() => setCollapsed((c) => ({ ...c, [w.id]: !c[w.id] }))}
                  >
                    <span className={styles.caret}>{ICONS["down"]}</span>
                  </button>
                </div>
                {!col && (
                  <div className={styles.body}>
                    {w.tasks.length === 0 ? (
                      <div className={styles.empty}>{kw ? "无匹配任务" : "暂无任务"}</div>
                    ) : (
                      w.tasks.map((t) => (
                        <SessionRow
                          key={t.id}
                          session={t}
                          pinned={pinned.includes(t.id)}
                          archived={archivedSet.has(t.id)}
                          active={currentSessionId === t.id}
                          onOpenChat={onOpenChat}
                          onTogglePin={() => togglePin(t.id)}
                          onRename={(title) => renameTask(t.id, title)}
                          onArchive={() => archiveTask(t.id)}
                          onDelete={() => removeTask(t.id)}
                          onUnarchive={() => void unarchiveTask(t.id)}
                        />
                      ))
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {rows.length === 0 && <div className={styles.empty}>没有匹配的工作空间</div>}
        </div>
      </aside>

      {confirmDeleteTaskId && (
        <ConfirmDialog
          title="删除"
          description={
            <>
              确定要删除「
              <strong>{tasks.find((t) => t.id === confirmDeleteTaskId)?.title ?? ""}</strong>
              」吗？删除后该任务的本地记录将不可恢复。
            </>
          }
          confirmText="删除"
          danger
          onConfirm={() => {
            const id = confirmDeleteTaskId;
            setConfirmDeleteTaskId(null);
            void doRemoveTask(id);
          }}
          onCancel={() => setConfirmDeleteTaskId(null)}
        />
      )}
    </div>
  );
}
