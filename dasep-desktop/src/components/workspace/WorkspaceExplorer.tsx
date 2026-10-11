import { useEffect, useMemo, useRef, useState } from "react";
import { createRpcClient } from "../../dsh/client.ts";
import { useWorkspace } from "../../hooks/useWorkspace";
import { useAutoScrollbar } from "../../hooks/useAutoScrollbar";
import { ICONS } from "../icons";
import { errorFields, uiLogger } from "../../dsh/log.ts";
import SessionRow, { type SessionRowItem } from "../SessionRow";
import ConfirmDialog from "../ConfirmDialog";
import styles from "../../styles/workspace-explorer.module.scss";

const log = uiLogger("dasep-ui.workspace-explorer");

/** Windows/POSIX 路径统一后比较，对齐 DSH 的 canonical(cwd) 判定。 */
function canonical(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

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
 * 结构对齐「资料库」左栏：头部卡片 → 搜索 → 工作空间（可展开，展开列出下级任务会话）。
 * 任务行复用侧栏会话行 `SessionRow`：悬浮显操作、单击进聊天、行内改名/删除/置顶与本侧一致。
 * 工作空间行悬浮显示「在该工作空间创建会话」图标。
 * 搜索框输入即时过滤：命中工作空间名或下级任务名的工作空间才会列出，命中项自动展开。
 * 仅点头部右侧关闭图标才关闭。
 */
export default function WorkspaceExplorer({
  onOpenChat,
  onClose,
}: {
  onOpenChat: (sessionId?: string) => void;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { workspaces, selectPath } = useWorkspace();
  const rpc = createRpcClient();
  const sbRef = useAutoScrollbar<HTMLDivElement>();

  const [realTasks, setRealTasks] = useState<Task[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [pinned, setPinned] = useState<string[]>([]);
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());
  const [confirmRemoveTask, setConfirmRemoveTask] = useState<{ id: string; title: string } | null>(null);
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  // 高度不超出右侧工作区域：把浮层顶边对齐到顶栏下沿（工作区顶边）。
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const header = document.querySelector("header");
    if (header) el.style.top = `${header.getBoundingClientRect().bottom}px`;
  }, []);

  // 拉取真实会话（任务）：工作空间拿 DSH 注册表，任务按 cwd 归属到工作空间。
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const [list, metaRows] = await Promise.all([rpc.listSessions(), rpc.listSessionMeta()]);
        if (!alive) return;
        // 过滤已软删除的会话（删除后重启不重现）。
        const deletedIds = new Set(metaRows.filter((m) => m.deleted === 1).map((m) => m.session_id));
        setRealTasks(
          list
            .filter((s) => !deletedIds.has(s.sessionId))
            .map((s) => ({
              id: s.sessionId,
              cwd: s.cwd ?? "",
              title: s.blank ? "新会话" : `会话 ${s.sessionId.slice(0, 8)}`,
              time: relativeTime(s.updatedAt),
              hot: s.running,
            })),
        );
      } catch (err: unknown) {
        log.warn("会话列表拉取失败（工作空间照常显示）", {
          op: "read",
          where: "components/workspace/WorkspaceExplorer.tsx#useEffect",
          fields: errorFields(err),
        });
      }
    };
    void load();
    return () => {
      alive = false;
    };
  }, []);

  // 真实会话到达后作为任务列表的初始数据（后续本地改名/删除在 tasks 上生效）。
  useEffect(() => {
    setTasks(realTasks);
  }, [realTasks]);

  const nodes = useMemo<WsNode[]>(() => {
    return workspaces.map((w) => ({
      id: w.workspaceId,
      name: w.title || baseName(w.path),
      path: w.path,
      tasks: tasks.filter(
        (t) => t.cwd && canonical(t.cwd) === canonical(w.path) && !removed.has(t.id),
      ),
    }));
  }, [workspaces, tasks, removed]);

  const kw = search.trim().toLowerCase();

  // 搜索过滤：命中工作空间名（列出其全部任务）或命中下级任务名。
  const rows = useMemo(() => {
    return nodes
      .map((w) => {
        const nameHit = kw !== "" && w.name.toLowerCase().includes(kw);
        const list =
          kw === "" || nameHit ? w.tasks : w.tasks.filter((t) => t.title.toLowerCase().includes(kw));
        const hit = kw === "" || nameHit || list.length > 0;
        return { ...w, tasks: list, hit };
      })
      .filter((r) => r.hit);
  }, [nodes, kw]);

  // 输入变化时全部展开（让命中结果直接可见）。
  useEffect(() => {
    setCollapsed({});
  }, [kw]);

  const togglePin = (id: string) => {
    const next = !pinned.includes(id);
    setPinned((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
    log.info(next ? "置顶会话（浮层）" : "取消置顶会话（浮层）", {
      op: "update",
      where: "components/workspace/WorkspaceExplorer.tsx#togglePin",
      fields: { sessionId: id },
    });
  };

  const renameTask = (id: string, title: string) => {
    setTasks((list) => list.map((t) => (t.id === id ? { ...t, title } : t)));
    log.info("重命名会话（浮层）", {
      op: "update",
      where: "components/workspace/WorkspaceExplorer.tsx#renameTask",
      fields: { sessionId: id, title },
    });
  };

  const removeTask = (id: string) => {
    const target = realTasks.find((t) => t.id === id);
    // 先弹确认框，确认后才真正删除（与侧栏一致）。
    setConfirmRemoveTask({ id, title: target?.title ?? id });
  };

  /** 真正删除会话（浮层）：归档（workspace/archiveSession，从列表消失）+ 清空会话/消息元数据 + 本地移除。 */
  const doRemoveTask = async (id: string) => {
    const target = realTasks.find((t) => t.id === id);
    log.info("删除会话（浮层）", {
      op: "remove",
      where: "components/workspace/WorkspaceExplorer.tsx#doRemoveTask",
      fields: { sessionId: id, cwd: target?.cwd ?? null },
    });
    // 本地先移除（立即生效）。
    setRemoved((r) => new Set(r).add(id));
    setPinned((p) => p.filter((x) => x !== id));
    try {
      await rpc.archiveSession(id);
      await rpc.deleteSessionMeta(id);
      log.info("删除会话完成（浮层，已归档 + 清理会话/消息元数据）", {
        op: "remove",
        where: "components/workspace/WorkspaceExplorer.tsx#doRemoveTask",
        fields: { sessionId: id },
      });
    } catch (err: unknown) {
      log.warn("删除会话后端清理失败（浮层，已从列表移除，重启可能重新出现）", {
        op: "remove",
        where: "components/workspace/WorkspaceExplorer.tsx#doRemoveTask",
        fields: errorFields(err, { sessionId: id }),
      });
    }
  };

  /** 在该工作空间新建会话：设为当前工作空间并打开聊天窗口（浮层随之收起）。 */
  const startSession = (path: string) => {
    selectPath(path);
    onOpenChat();
    log.info("新建会话（浮层，切换工作空间）", {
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
                          onOpenChat={onOpenChat}
                          onTogglePin={() => togglePin(t.id)}
                          onRename={(title) => renameTask(t.id, title)}
                          onDelete={() => removeTask(t.id)}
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

      {confirmRemoveTask && (
        <ConfirmDialog
          title="删除会话"
          description={
            <>
              确定要删除会话「
              <strong>{confirmRemoveTask.title}</strong>
              」吗？会话及其消息元数据（标签 / 收藏 / 模型上下文）将一并删除。
            </>
          }
          confirmText="删除"
          danger
          onConfirm={() => {
            void doRemoveTask(confirmRemoveTask.id);
            setConfirmRemoveTask(null);
          }}
          onCancel={() => setConfirmRemoveTask(null)}
        />
      )}
    </div>
  );
}
