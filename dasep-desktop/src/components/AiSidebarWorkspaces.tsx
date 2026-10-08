import { useState } from "react";
import { workspaceCount, workspaces, type Session } from "../../data/home";
import { useAutoScrollbar } from "../hooks/useAutoScrollbar";
import { ICONS, IconCaret, IconPin } from "./icons";
import shell from "../styles/layout.module.scss";
import SessionRow from "./SessionRow";

/** 左侧菜单第三卡片：工作空间模块（一级折叠 + 每个工作空间二级折叠）
 *  首个分组为「置顶任务」；会话行悬浮可置顶 / 改名 / 删除，点击跳转聊天窗口。 */
export default function AiSidebarWorkspaces({
  onOpenChat,
}: {
  onOpenChat: (title?: string) => void;
}) {
  const [rootCollapsed, setRootCollapsed] = useState(false);
  const wsWrapRef = useAutoScrollbar<HTMLDivElement>();
  const [pinnedCollapsed, setPinnedCollapsed] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(workspaces.map((w) => [w.name, w.collapsed])),
  );
  const [groups, setGroups] = useState(workspaces);
  const [pinned, setPinned] = useState<string[]>([]);

  const findSession = (id: string): Session | undefined =>
    groups
      .flatMap((g) => g.sessions)
      .find((s) => s.id === id);

  const togglePin = (id: string) =>
    setPinned((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  const renameSession = (id: string, title: string) =>
    setGroups((gs) =>
      gs.map((g) => ({
        ...g,
        sessions: g.sessions.map((s) => (s.id === id ? { ...s, title } : s)),
      })),
    );

  const removeSession = (id: string) => {
    setGroups((gs) =>
      gs.map((g) => ({ ...g, sessions: g.sessions.filter((s) => s.id !== id) })),
    );
    setPinned((p) => p.filter((x) => x !== id));
  };

  const pinnedSessions = pinned
    .map((id) => findSession(id))
    .filter((s): s is Session => s !== undefined);

  return (
    <>
      <div
        className={
          rootCollapsed ? `${shell.navItem} ${shell.wsRoot} ${shell.collapsed}` : `${shell.navItem} ${shell.wsRoot}`
        }
        onClick={() => setRootCollapsed((v) => !v)}
      >
        {ICONS["folder"]}
        <span>工作空间</span>
        <span className={shell.navBadge}>{workspaceCount}</span>
        <IconCaret />
      </div>
      {!rootCollapsed && (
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
              <span className={shell.wsC}>{pinnedSessions.length}</span>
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
                      onOpenChat={onOpenChat}
                      onTogglePin={() => togglePin(s.id)}
                      onRename={(t) => renameSession(s.id, t)}
                      onDelete={() => removeSession(s.id)}
                    />
                  ))
                )}
              </div>
            )}
          </div>

          {groups.map((ws) => (
            <div className={shell.wsGroup} key={ws.name}>
              <div
                className={collapsed[ws.name] ? `${shell.wsHead} ${shell.collapsed}` : shell.wsHead}
                onClick={() => setCollapsed((s) => ({ ...s, [ws.name]: !s[ws.name] }))}
              >
                <span className={shell.wsIc}>{ICONS["window"]}</span>
                <span className={shell.wsN}>{ws.name}</span>
                <span className={shell.wsC}>{ws.count}</span>
                <IconCaret />
              </div>
              {!collapsed[ws.name] && (
                <div className={shell.wsBody}>
                  {ws.sessions.map((s) => (
                    <SessionRow
                      key={s.id}
                      session={s}
                      pinned={pinned.includes(s.id)}
                      onOpenChat={onOpenChat}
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
      )}
    </>
  );
}