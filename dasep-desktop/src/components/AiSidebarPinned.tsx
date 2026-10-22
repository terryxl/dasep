import { useState } from "react";
import { useAutoScrollbar } from "../hooks/useAutoScrollbar";
import { useSidebarSessions } from "../hooks/useSidebarSessions";
import { IconCaret, IconPin } from "dasep-component"
import shell from "dasep-component/src/styles/layout.module.scss"
import SessionRow from "./SessionRow";
import { ConfirmDialog } from "dasep-component"

/**
 * 左侧菜单第二卡片：置顶任务。
 *
 * 2026-10-16 从「工作空间」卡片里挪出来（原先它是工作空间列表最上面的一个分组），
 * 顶上原来「业务审批」卡片的位置 —— 审批待办走顶栏 / 首页审批中心，侧栏不再重复一份。
 *
 * 交互：**默认折叠**（展开与否是用户自己的选择）；展开后一行一条置顶会话，
 * 最多显示 5 条，超出在卡片内滚动（`.pin-wrap` 限高）。
 * 行内的置顶 / 改名 / 归档 / 删除 / 新会话中继续与工作空间卡片下的会话行完全一致
 * （数据与动作统一来自 `useSidebarSessions`，两处不会各写一份）。
 */
export default function AiSidebarPinned({
  onOpenChat,
  onOpenHome,
  currentSessionId,
  onOpenNewSession,
}: {
  onOpenChat: (sessionId?: string) => void;
  /** 跳回首页（删除当前会话后不再新建会话，直接回首页）。 */
  onOpenHome: () => void;
  /** 当前打开的会话 id（用于行高亮；删除当前会话后跳首页）。 */
  currentSessionId: string | null;
  /** 跳转到新建会话页（归档当前会话后使用）。 */
  onOpenNewSession: () => void;
}) {
  const wrapRef = useAutoScrollbar<HTMLDivElement>();
  // 默认折叠（与挪出前的工作空间卡片内行为一致）。
  const [collapsed, setCollapsed] = useState(true);
  const s = useSidebarSessions({
    where: "components/AiSidebarPinned.tsx",
    currentSessionId,
    onOpenChat,
    onOpenHome,
    onOpenNewSession,
  });

  return (
    <>
      <div
        className={`${shell.cardT1} ${shell.pinHead}${collapsed ? ` ${shell.collapsed}` : ""}`}
        onClick={() => setCollapsed((v) => !v)}
        role="button"
        aria-expanded={!collapsed}
        title={collapsed ? "展开置顶任务" : "折叠置顶任务"}
      >
        <IconPin />
        <span className={shell.cardT1Name}>置顶任务</span>
        {s.pinnedSessions.length > 0 && <span className={shell.navBadge}>{s.pinnedSessions.length}</span>}
        <IconCaret />
      </div>
      {!collapsed && (
        <div ref={wrapRef} className={shell.pinWrap}>
          {s.pinnedSessions.length === 0 ? (
            <div className={shell.wsEmpty}>暂无置顶任务</div>
          ) : (
            s.pinnedSessions.map((row) => (
              <SessionRow
                key={row.id}
                session={row}
                pinned
                active={currentSessionId === row.id}
                onOpenChat={s.openChatIn}
                onTogglePin={() => s.togglePin(row.id)}
                onRename={(t) => s.renameSession(row.id, t)}
                onArchive={() => s.archiveSession(row.id)}
                onDelete={() => s.requestDelete(row.id)}
                onContinue={() => s.continueSession(row.id)}
              />
            ))
          )}
        </div>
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
