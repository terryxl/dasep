import {  useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { createRpcClient } from "@dasep-ai/component";
import { useAutoScrollbar, useWorkspace, ICONS, IconCaret, IconDots, MoreMenu, ConfirmDialog } from '@dasep-ai/component';
import { canonicalPath, useSidebarSessions } from "../hooks/useSidebarSessions";
import { shell } from "@dasep-ai/component"
import SessionRow from "./SessionRow";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

/**
 * 左侧菜单第三卡片：工作空间模块（真实工作空间列表 + 各空间下的会话行）。
 *
 * 工作空间来自 DSH 注册表（`useWorkspace().workspaces` → `dasep-workspaces/list`）；
 * 每个工作空间下是该目录的真实会话（`session/list` 按 `canonical(cwd) === path` 归属）；
 * 工作空间按**旗下最新会话的更新时间倒序**排列（最近聊过的排最前），首个默认展开、其余默认折叠。
 * 会话行悬浮可置顶 / 改名 / 删除：数据与动作统一来自 `useSidebarSessions`（与「置顶任务」
 * 卡片共用一份实现，见 hooks/useSidebarSessions.ts）；删除 = **真删除**（host/dasep-session-delete
 * 桥：DSH 停止并归档 → 删会话磁盘文件 → 清投影缓存 → 清元数据，二次确认后不可恢复）；
 * 工作空间行悬浮显示「创建会话」与「…」：创建会话 = 设为当前并跳转聊天页；
 * 「…」= 打开所在文件夹（桌面壳走 Tauri `reveal_path`、浏览器回退 `dasep/fs/revealPath`；见 revealWorkspace 注释）/ 移除空间（`workspace/delete`）。
 *
 * ⚠️ 「置顶任务」分组 2026-10-16 从本卡片挪到独立卡片（components/AiSidebarPinned.tsx）——
 * 它顶上的是原「业务审批」卡片的位置，本卡片只管工作空间与会话。
 */

const log = getDefaultLogger("dasep-ui.workspace-sidebar");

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

  // 会话列表 + 动作（置顶/改名/归档/删除/继续）统一来自共享 hook。
  const s = useSidebarSessions({
    where: "components/AiSidebarWorkspaces.tsx",
    currentSessionId,
    onOpenChat,
    onOpenHome,
    onOpenNewSession,
  });
  const { byWorkspace, pinned } = s;

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [menuFor, setMenuFor] = useState<string | null>(null);
  // 「…」浮层的定位锚点（被点的那个按钮）：侧栏是 overflow 滚动容器，
  // 菜单必须用 fixed 贴着按钮画，否则靠底部的行点开会看不到菜单。
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  // 已移除的工作空间：点击「移除空间」后立即从侧栏隐藏，再尽力在后端真删。
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  // 待确认移除的工作空间 id：非空时弹出确认框。
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // 工作空间默认全部折叠，只展开排序第一的（即最近有会话的那个）；仅首次到达时初始化一次，
  // 之后顺序变化不复位（不打断用户当前的展开状态）。
  const collapsedSeeded = useRef(false);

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

  /**
   * 兜底分组「未分配工作空间」：会话的 cwd 为空、或匹配不上任何已登记工作空间时，
   * 会话在上面的 registered 分组里无处归属（旧逻辑直接隐身）。清空 .dasep 重建后注册表为空、
   * 或会话落在未登记目录时都会触发 —— 这里把它们统一收进一个兜底组，保证**任何会话都不会看不见**。
   *
   * ⚠️ 工作空间注册表（useWorkspace.workspaces）在打开会话 / 切空间时会瞬时重拉，那一两拍
   * 数组为空 → regKeys 为空 → 所有会话都被判"未分配"闪一下。缓存上次的 regKeys，空时沿用。
   */
  const regKeysCache = useRef<Set<string>>(new Set());
  const orphanRows = useMemo(() => {
    let regKeys = new Set(orderedWorkspaces.map((w) => canonicalPath(w.path)));
    if (regKeys.size === 0 && regKeysCache.current.size > 0) {
      regKeys = regKeysCache.current;
    } else if (regKeys.size > 0) {
      regKeysCache.current = regKeys;
    }
    // 归组 key 与 byWorkspace 同源（对话级工作空间标签优先，否则 cwd）：被手动挪到某工作空间的
    // 会话不再因真实 cwd 不匹配而掉进"未分配"。
    return s.sessions.filter((r) => {
      const k = s.groupKeyById.get(r.id);
      return k === undefined || !regKeys.has(k);
    });
  }, [s.sessions, s.groupKeyById, orderedWorkspaces]);

  // 默认折叠所有工作空间，只展开排序第一的（按其下最新会话倒序后的第一个）；
  // 仅在列表首次到达时初始化一次。
  useEffect(() => {
    if (collapsedSeeded.current || workspaceWithSessions.length === 0) return;
    collapsedSeeded.current = true;
    setCollapsed(Object.fromEntries(workspaceWithSessions.map((w, i) => [w.workspaceId, i !== 0])));
  }, [workspaceWithSessions]);

  const findWorkspace = (workspaceId: string) =>
    workspaces.find((w) => w.workspaceId === workspaceId);

  /** 该工作空间是否为默认工作空间（默认项固定第一、且不可移除）。 */
  const isDefaultWorkspace = (ws: { path: string }) =>
    defaultKey !== null && canonicalPath(ws.path) === defaultKey;

  /** 该工作空间下面是否还有会话/消息任务（有则不可移除）。 */
  const hasSessions = (ws: { path: string }) =>
    (byWorkspace.get(canonicalPath(ws.path))?.length ?? 0) > 0;

  /** 打开会话：切工作空间 + 跳聊天页（hook），并**展开侧栏该工作空间组**。 */
  const openChatIn = (sid?: string) => {
    const row = s.openChatIn(sid);
    if (row?.cwd) {
      const ws = workspaces.find((w) => canonicalPath(w.path) === canonicalPath(row.cwd!));
      if (ws) setCollapsed((c) => ({ ...c, [ws.workspaceId]: false }));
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
      <div ref={wsWrapRef} className={shell.wsWrap}>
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
                {(byWorkspace.get(canonicalPath(ws.path)) ?? []).map((row) => (
                  <SessionRow
                    key={row.id}
                    session={row}
                    pinned={pinned.includes(row.id)}
                    active={currentSessionId === row.id}
                    onOpenChat={openChatIn}
                    onTogglePin={() => s.togglePin(row.id)}
                    onRename={(t) => s.renameSession(row.id, t)}
                    onArchive={() => s.archiveSession(row.id)}
                    onDelete={() => s.requestDelete(row.id)}
                    onContinue={() => s.continueSession(row.id)}
                  />
                ))}
              </div>
            )}
          </div>
        ))}

        {/* 兜底：未分配工作空间（cwd 为空或匹配不上任何已登记工作空间）。 */}
        {orphanRows.length > 0 && (
          <div className={shell.wsGroup}>
            <div
              className={collapsed["__orphan__"] ? `${shell.wsHead} ${shell.collapsed}` : shell.wsHead}
              onClick={() => setCollapsed((c) => ({ ...c, __orphan__: !c.__orphan__ }))}
            >
              <span className={shell.wsIc}>{ICONS["window"]}</span>
              <span className={shell.wsN}>未分配工作空间</span>
              <IconCaret />
            </div>
            {!collapsed["__orphan__"] && (
              <div className={shell.wsBody}>
                {orphanRows.map((row) => (
                  <SessionRow
                    key={row.id}
                    session={row}
                    pinned={pinned.includes(row.id)}
                    active={currentSessionId === row.id}
                    onOpenChat={openChatIn}
                    onTogglePin={() => s.togglePin(row.id)}
                    onRename={(t) => s.renameSession(row.id, t)}
                    onArchive={() => s.archiveSession(row.id)}
                    onDelete={() => s.requestDelete(row.id)}
                    onContinue={() => s.continueSession(row.id)}
                  />
                ))}
              </div>
            )}
          </div>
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

      {s.deleteTargetId !== null && (
        <ConfirmDialog
          title="删除对话"
          description={
            <>
              确定要删除对话「
              <strong>{s.deleteTarget?.title ?? ""}</strong>
              」吗？删除后该对话的本地记录将不可恢复。
            </>
          }
          confirmText="删除"
          danger
          onConfirm={s.confirmDelete}
          onCancel={s.cancelDelete}
        />
      )}
    </>
  );
}
