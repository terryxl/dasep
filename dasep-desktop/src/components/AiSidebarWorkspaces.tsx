import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { createRpcClient } from "../dsh/client.ts";
import type { SessionListItem } from "../dsh/types.ts";
import { useAutoScrollbar } from "../hooks/useAutoScrollbar";
import { useWorkspace } from "../hooks/useWorkspace";
import { ICONS, IconCaret, IconDots, IconPin } from "./icons";
import shell from "../styles/layout.module.scss";
import SessionRow, { type SessionRowItem } from "./SessionRow";
import MoreMenu from "./MoreMenu";
import ConfirmDialog from "./ConfirmDialog";
import { errorFields, uiLogger } from "../dsh/log.ts";

/**
 * 左侧菜单第三卡片：工作空间模块（「置顶任务」+ 真实工作空间列表）。
 *
 * 工作空间来自 DSH 注册表（`useWorkspace().workspaces` → `dasep-workspaces/list`）；
 * 每个工作空间下是该目录的真实会话（`session/list` 按 `canonical(cwd) === path` 归属）。
 * 会话行悬浮可置顶 / 改名 / 删除：置顶与改名**持久化到 dasep_session_meta**（dasep-meta 桥，
 * 显示名优先自定义标题，置顶的会话进「置顶任务」组），删除仅从本侧栏移除；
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
    title: userTitle ?? (s.blank ? "新会话" : `会话 ${s.sessionId.slice(0, 8)}`),
    time: relativeTime(s.updatedAt),
    hot: s.running,
  };
}

const log = uiLogger("dasep-ui.workspace-sidebar");

export default function AiSidebarWorkspaces({
  onOpenChat,
  onOpenExplorer,
}: {
  onOpenChat: (sessionId?: string) => void;
  onOpenExplorer: () => void;
}) {
  const wsWrapRef = useAutoScrollbar<HTMLDivElement>();
  const { workspaces, selectPath, default: defaultWs } = useWorkspace();
  const rpc = createRpcClient();

  // 真实会话列表（本地可改：重命名/删除只影响本侧栏展示）。
  const [sessions, setSessions] = useState<(SessionRowItem & { cwd?: string })[]>([]);
  const [pinned, setPinned] = useState<string[]>([]);
  const [pinnedCollapsed, setPinnedCollapsed] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [menuFor, setMenuFor] = useState<string | null>(null);
  // 「…」浮层的定位锚点（被点的那个按钮）：侧栏是 overflow 滚动容器，
  // 菜单必须用 fixed 贴着按钮画，否则靠底部的行点开会看不到菜单。
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  // 已移除的工作空间：点击「移除空间」后立即从侧栏隐藏，再尽力在后端真删。
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  // 待确认移除的工作空间 id：非空时弹出确认框。
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // 待确认删除的会话：非空时弹出确认框。
  const [confirmRemoveSession, setConfirmRemoveSession] = useState<{ id: string; title: string } | null>(null);
  // 默认折叠所有工作空间，只展开第一个（置顶恒展开）；仅在列表首次到达时初始化一次。
  const collapsedSeeded = useRef(false);

  // 会话列表加载：并行拉 DSH 会话摘要 + dasep_session_meta（user_title/pinned），
  // 合并出显示名（有自定义标题优先）与置顶集合；置顶/改名持久化到 meta（见 togglePin/renameSession）。
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const [list, metaRows] = await Promise.all([rpc.listSessions(), rpc.listSessionMeta()]);
        if (!alive) return;
        const metaBy = new Map(metaRows.map((m) => [m.session_id, m]));
        // 过滤已软删除的会话（删除后重启不重现）。
        const deletedIds = new Set(metaRows.filter((m) => m.deleted === 1).map((m) => m.session_id));
        setSessions(list.filter((s) => !deletedIds.has(s.sessionId)).map((s) => rowOf(s, metaBy.get(s.sessionId)?.user_title ?? null)));
        setPinned(metaRows.filter((m) => m.pinned === 1).map((m) => m.session_id));
      } catch (err: unknown) {
        // 会话列表拉取失败：工作空间照样显示，会话区留空，不打扰用户。
        log.warn("会话列表拉取失败（工作空间照常显示）", { op: "read", where: "components/AiSidebarWorkspaces.tsx#useEffect", fields: errorFields(err) });
      }
    };
    void load();
    return () => {
      alive = false;
    };
  }, []);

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

  /** 排序：默认工作空间固定排第一（即「置顶任务」下面），其余保持注册表顺序。 */
  const orderedWorkspaces = useMemo(() => {
    if (defaultKey === null) return visibleWorkspaces;
    return [...visibleWorkspaces].sort((a, b) => {
      const aDef = canonicalPath(a.path) === defaultKey ? 0 : 1;
      const bDef = canonicalPath(b.path) === defaultKey ? 0 : 1;
      return aDef - bDef;
    });
  }, [visibleWorkspaces, defaultKey]);

  /** 侧栏只展示**下面有会话**的工作空间；全部工作空间在「工作空间」箭头入口（WorkspaceExplorer）里查。 */
  const workspaceWithSessions = useMemo(
    () => orderedWorkspaces.filter((w) => byWorkspace.get(canonicalPath(w.path))?.length),
    [orderedWorkspaces, byWorkspace],
  );

  // 默认折叠所有工作空间，只展开第一个（默认工作空间在前、置顶恒展开）；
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
    log.info(next ? "置顶会话" : "取消置顶会话", {
      op: "update",
      where: "components/AiSidebarWorkspaces.tsx#togglePin",
      fields: { sessionId: id },
    });
    // 乐观更新置顶组，持久化到 dasep_session_meta；失败回滚本地。
    setPinned((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
    rpc
      .setSessionPinned(id, next)
      .catch((err: unknown) => {
        log.error("置顶持久化失败，回滚本地状态", { op: "update", where: "components/AiSidebarWorkspaces.tsx#togglePin", fields: errorFields(err, { sessionId: id }) });
        setPinned((p) => (next ? p.filter((x) => x !== id) : [...p, id]));
      });
  };

  const renameSession = (id: string, title: string) => {
    const prev = sessions.find((s) => s.id === id)?.title;
    log.info("重命名会话", {
      op: "update",
      where: "components/AiSidebarWorkspaces.tsx#renameSession",
      fields: { sessionId: id, title },
    });
    // 乐观更新显示名，持久化到 dasep_session_meta.user_title；失败回滚本地。
    setSessions((list) => list.map((s) => (s.id === id ? { ...s, title } : s)));
    rpc
      .setSessionTitle(id, title)
      .catch((err: unknown) => {
        log.error("重命名持久化失败，回滚本地状态", { op: "update", where: "components/AiSidebarWorkspaces.tsx#renameSession", fields: errorFields(err, { sessionId: id }) });
        setSessions((list) => list.map((s) => (s.id === id ? { ...s, title: prev ?? s.title } : s)));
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
        log.info("打开会话（切换工作空间）", {
          op: "open",
          where: "components/AiSidebarWorkspaces.tsx#openChatIn",
          fields: { sessionId: sid, cwd: s.cwd },
        });
      }
    }
    onOpenChat(sid);
  };

  const removeSession = (id: string) => {
    const target = sessions.find((s) => s.id === id);
    setMenuFor(null);
    // 先弹确认框，确认后才真正删除。
    setConfirmRemoveSession({ id, title: target?.title ?? id });
  };

  /** 真正删除会话：归档（workspace/archiveSession，从分组列表消失）+ 清空会话/消息元数据 + 本地移除。 */
  const doRemoveSession = async (id: string) => {
    const target = sessions.find((s) => s.id === id);
    log.info("删除会话", {
      op: "remove",
      where: "components/AiSidebarWorkspaces.tsx#doRemoveSession",
      fields: { sessionId: id, cwd: target?.cwd ?? null },
    });
    // 本地先移除（立即生效）
    setSessions((list) => list.filter((s) => s.id !== id));
    setPinned((p) => p.filter((x) => x !== id));
    try {
      await rpc.archiveSession(id);
      await rpc.deleteSessionMeta(id);
      log.info("删除会话完成（已归档 + 清理会话/消息元数据）", {
        op: "remove",
        where: "components/AiSidebarWorkspaces.tsx#doRemoveSession",
        fields: { sessionId: id },
      });
    } catch (err: unknown) {
      log.warn("删除会话后端清理失败（已从列表移除，重启可能重新出现）", {
        op: "remove",
        where: "components/AiSidebarWorkspaces.tsx#doRemoveSession",
        fields: errorFields(err, { sessionId: id }),
      });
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
    const own = new Set(byWorkspace.get(canonicalPath(ws.path))?.map((s) => s.id) ?? []);
    setRemoved((r) => new Set(r).add(workspaceId));
    setSessions((list) => list.filter((s) => !own.has(s.id)));
    setPinned((p) => p.filter((x) => !own.has(x)));
    setCollapsed((c) => {
      const next = { ...c };
      delete next[workspaceId];
      return next;
    });
    rpc.deleteWorkspace(workspaceId)
      .then(() => {
        log.info("移除工作空间", {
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
    log.info("新建会话（切换工作空间）", {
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
      <div ref={wsWrapRef} className={shell.wsWrap}>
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
                    onOpenChat={openChatIn}
                    onTogglePin={() => togglePin(s.id)}
                    onRename={(t) => renameSession(s.id, t)}
                    onDelete={() => removeSession(s.id)}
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
                      label: "打开所在文件夹",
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
                    onOpenChat={openChatIn}
                    onTogglePin={() => togglePin(s.id)}
                    onRename={(t) => renameSession(s.id, t)}
                    onDelete={() => removeSession(s.id)}
                  />
                ))}
              </div>
            )}
          </div>
        ))}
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

      {confirmRemoveSession && (
        <ConfirmDialog
          title="删除会话"
          description={
            <>
              确定要删除会话「
              <strong>{confirmRemoveSession.title}</strong>
              」吗？会话及其消息元数据（标签 / 收藏 / 模型上下文）将一并删除。
            </>
          }
          confirmText="删除"
          danger
          onConfirm={() => {
            void doRemoveSession(confirmRemoveSession.id);
            setConfirmRemoveSession(null);
          }}
          onCancel={() => setConfirmRemoveSession(null)}
        />
      )}
    </>
  );
}