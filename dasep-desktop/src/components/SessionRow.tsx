import { useEffect, useRef, useState } from "react";
import { isPlaceholderTitle } from "@dasep-ai/component/src/chat-view/store/sessionTitle.ts";
import { warmSessionHistory } from "@dasep-ai/component/src/chat-view/services/sessionWarmup.ts";
import {
  IconPencil,
  IconArchive,
  IconUnarchive,
  ICONS,
  MoreMenu,
  type MoreMenuItem,
  shell,
} from '@dasep-ai/component';
import SessionActions from "./SessionActions";

/**
 * 会话行展示所需的最小字段。侧栏会话数据来自 DSH 会话列表
 * （`session/list` 的 SessionListItem 不含标题），标题由侧栏按行生成。
 */
export interface SessionRowItem {
  id: string;
  title: string;
  time: string;
  /**
   * 右侧状态位（三选一，与 `time` 互斥）：
   *  - `running`：会话正在执行且**不是当前会话** → 绿色转圈（时间整块隐藏）；
   *  - `unread`：后台跑完但用户还没看 → 绿色圆点（替代时间）；
   *  - 缺省：正常显示相对时间。
   * 由 `store/sessionActivityStore` 统一裁决，行组件只负责画。
   */
  state?: "running" | "unread";
  /** 原始更新时间戳（ms）；仅用于排序（侧栏按「旗下最新会话」给工作空间排序），展示仍用 time。 */
  updatedAt?: number;
}

/** 会话行：标题 + 时间（悬浮显示 .sess-actions）、「…」弹出菜单、行内改名输入 */
export default function SessionRow({
  session,
  pinned,
  archived = false,
  onOpenChat,
  onTogglePin,
  onRename,
  onArchive,
  onDelete,
  onUnarchive,
  onContinue,
  active = false,
}: {
  session: SessionRowItem;
  pinned: boolean;
  /** 是否已被 DSH 归档：已归档行的「…」菜单显示「撤销归档」（仅搜索浮层需要）。 */
  archived?: boolean;
  onOpenChat: (sessionId?: string) => void;
  onTogglePin: () => void;
  onRename: (title: string) => void;
  /** 归档（可撤销；有值才显示「归档」菜单项）。 */
  onArchive?: () => void;
  /** 删除（真删除，二次确认；始终显示）。 */
  onDelete: () => void;
  onUnarchive?: () => void;
  /** 会话级「新会话中继续」：整个会话 fork 到新会话（由宿主编排，本组件不持有逻辑）。 */
  onContinue?: () => void;
  /** 当前打开的会话：高亮背景 + 加粗（让用户一眼认出正在聊哪条）。 */
  active?: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  // 「…」浮层的定位锚点（被点的按钮）：会话行同样在 overflow 滚动容器里，必须 fixed 定位。
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.title);
  const rowRef = useRef<HTMLDivElement>(null);

  // 悬停预热（2026-11-14）：老会话首次打开 vendor 冷加载要 ~2s（与快照体积无关），
  // 热过一次后 ~370ms。悬停 150ms 即后台发一次同窗口 session/page 预热，点击时秒开。
  // 快速扫过侧栏（<150ms/行）不会触发；预热并发上限在 sessionWarmup 内部控制。
  const hoverTimerRef = useRef<number | null>(null);
  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };
  const armHoverWarm = () => {
    clearHoverTimer();
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      warmSessionHistory(session.id);
    }, 150);
  };
  useEffect(() => clearHoverTimer, []);

  // 点击行外关闭弹出层（点击其它行的操作按钮时同样会走到这里，自动收起上一个菜单）
  // 菜单 Portal 到 body，不在 rowRef 子树里，需按 [data-more-menu] 标记单独判。
  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rowRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest("[data-more-menu]")) return;
      setMenuOpen(false);
    };
    document.addEventListener("click", onDoc);
    return () => document.removeEventListener("click", onDoc);
  }, [menuOpen]);

  // 行点击跳转聊天；但操作区（data-sess-actions）的点击不跳转，且让它继续冒泡以关闭其它行菜单
  const onRowClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = e.target as Element;
    if (el.closest("[data-sess-actions]")) return;
    onOpenChat(session.id);
  };

  const commitRename = () => {
    const v = draft.trim();
    // 占位显示名（未命名会话的「会话 <id 短片段>」/「新会话」）**不得落库**：
    // 草稿是拿显示名预填的，而显示名可能在编辑期间被自动标题改写 → 只比对「当前显示名」
    // 会把预填的占位名当成新名字写进 user_title，此后该会话的自动标题永久失效
    // （host autoTitle 判定「已有标题」→ cached=true）。见 store/sessionTitle.ts#isPlaceholderTitle。
    if (v && v !== session.title && !isPlaceholderTitle(session.id, v)) onRename(v);
    setEditing(false);
  };

  // 改名态：整行变为输入框（点击不触发跳转）
  if (editing) {
    return (
      <div className={shell.sess} onClick={(e) => e.stopPropagation()}>
        <div className={shell.sessEdit}>
          <input
            autoFocus
            value={draft}
            aria-label="重命名任务"
            placeholder="输入新名称…"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitRename();
              } else if (e.key === "Escape") {
                setDraft(session.title);
                setEditing(false);
              }
            }}
            onBlur={commitRename}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      className={active ? `${shell.sess} ${shell.active}` : shell.sess}
      ref={rowRef}
      onClick={onRowClick}
      onMouseEnter={armHoverWarm}
      onMouseLeave={clearHoverTimer}
    >
      <span className={shell.t}>{session.title}</span>
      {session.state === "running" ? (
        <span className={shell.tmSpin} role="img" aria-label="正在执行" title="正在执行" />
      ) : session.state === "unread" ? (
        <span className={shell.tmDot} role="img" aria-label="有新回复" title="有新回复" />
      ) : (
        <span className={shell.tm}>{session.time}</span>
      )}
      <div className={shell.sessActions} data-sess-actions>
        <SessionActions
          pinned={pinned}
          onTogglePin={onTogglePin}
          onOpenMenu={(anchor) => {
            setMenuAnchor(anchor);
            setMenuOpen((v) => !v);
          }}
        />
      </div>
      {menuOpen && (
        <MoreMenu
          anchor={menuAnchor}
          items={
            [
              {
                key: "rename",
                label: "重命名",
                icon: <IconPencil />,
                onClick: () => {
                  setMenuOpen(false);
                  // 打开改名态时重置草稿为「当前标题」，避免上次输入的残留文本被当成新名字。
                  setDraft(session.title);
                  setEditing(true);
                },
              },
              ...(onContinue
                ? [
                    {
                      key: "continue",
                      label: "新会话中继续",
                      icon: ICONS["chat"],
                      onClick: () => {
                        setMenuOpen(false);
                        onContinue();
                      },
                    },
                  ]
                : []),
              ...(archived
                ? [
                    {
                      key: "unarchive",
                      label: "撤销归档",
                      icon: <IconUnarchive />,
                      onClick: () => {
                        setMenuOpen(false);
                        onUnarchive?.();
                      },
                    },
                  ]
                : onArchive
                  ? [
                      {
                        key: "archive",
                        label: "归档",
                        icon: <IconArchive />,
                        onClick: () => {
                          setMenuOpen(false);
                          onArchive();
                        },
                      },
                    ]
                  : []),
              {
                key: "delete",
                label: "删除",
                icon: ICONS["trash"],
                danger: true,
                onClick: () => {
                  setMenuOpen(false);
                  onDelete();
                },
              },
            ] satisfies MoreMenuItem[]
          }
        />
      )}
    </div>
  );
}