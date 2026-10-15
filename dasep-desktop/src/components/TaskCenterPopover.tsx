/**
 * TaskCenterPopover —— 顶栏「任务中心」按钮的弹出面板（由 components/Topbar.tsx 挂载）。
 *
 * 入口唯一：2026-10-15 起侧栏那张折叠卡片（`AiSidebarTasks.tsx`）已删除，任务中心只有
 * 顶栏这一处入口 —— ① 移动端抽屉（`Drawer.tsx`）从来就没挂过任务中心卡片，顶栏按钮是
 * 小屏唯一入口；② 顶栏点击的预期是「立刻看到列表」，而不是「先展开侧栏再去找卡片」。
 *
 * 面板本体复用 `TaskCenterPanel`（懒加载 —— 点开才拉这个 chunk，不进首屏 bundle）；
 * 定位与关闭复用 `components/automation/useAnchoredPopup`（fixed + 点外部 / Esc 关闭，
 * 与 library/LibrarySidebar 同一套）。计数徽标在按钮上（Topbar），这里只管面板。
 */

import { Suspense, lazy, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useAnchoredPopup } from "./automation/useAnchoredPopup";
import styles from "../styles/taskCenter.module.scss";

/** 面板按需加载（点开顶栏按钮才拉）。 */
const TaskCenterPanel = lazy(() => import("./TaskCenterPanel.tsx"));

export default function TaskCenterPopover({
  anchorRef,
  onClose,
  onOpenChat,
}: {
  /** 锚点按钮（顶栏那颗）—— 弹层向下展开、右缘贴按钮右缘。 */
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** 点会话名跳会话：**先关弹层再切**，否则面板会悬在切过去的页面上。 */
  onOpenChat: (sessionId: string) => void;
}) {
  const { popupRef, popupStyle } = useAnchoredPopup(true, anchorRef, onClose, {
    dir: "down",
    align: "right",
  });

  return createPortal(
    <div
      ref={popupRef}
      className={styles.pop}
      style={{ ...popupStyle, zIndex: 300 }}
      role="dialog"
      aria-label="任务中心"
    >
      <Suspense fallback={<div className={styles.popLoading}>加载中…</div>}>
        <TaskCenterPanel
          onOpenChat={(sid) => {
            onClose();
            onOpenChat(sid);
          }}
        />
      </Suspense>
    </div>,
    document.body,
  );
}
