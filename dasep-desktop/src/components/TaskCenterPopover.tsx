/**
 * TaskCenterPopover —— 顶栏「任务中心」按钮的**悬停速览**弹层（由 components/Topbar.tsx 挂载）。
 *
 * ★ 2026-11-20 交互改造（用户要求「鼠标放上可以那么显示，但点击应该用页面打开」）：
 *   本弹层从「点击展开」改为「悬停速览」—— 鼠标移到按钮上即出，移开（且未移入弹层）即收；
 *   **点击按钮不再是切换弹层**，而是打开独立的「审批中心」页面（`page === 'approvals'`）。
 *   这样速览仍然一眼可见（运行中任务 / 待审单数），要真正裁决则进页面，动作更重、也更明确。
 *   为了让鼠标从按钮滑到弹层里不会被关掉，本组件把 pointerenter/pointerleave 交给上层统一排期
 *   （上层用一个 ~200ms 的关闭定时器，进入任一侧都取消）。
 *
 * 面板本体复用 `TaskCenterPanel`（懒加载 —— 悬停才拉这个 chunk，不进首屏 bundle）；
 * 定位与关闭复用 `components/automation/useAnchoredPopup`（fixed + 点外部 / Esc 关闭）。
 */

import { Suspense, lazy, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useAnchoredPopup } from "@dasep-ai/component"
import styles from "../styles/taskCenter.module.scss";

/** 面板按需加载（悬停顶栏按钮才拉）。 */
const TaskCenterPanel = lazy(() => import("./TaskCenterPanel.tsx"));

export default function TaskCenterPopover({
  anchorRef,
  onClose,
  onOpenChat,
  onOpenApprovals,
  onPointerEnter,
  onPointerLeave,
}: {
  /** 锚点按钮（顶栏那颗）—— 弹层向下展开、右缘贴按钮右缘。 */
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** 点会话名跳会话：**先关弹层再切**，否则面板会悬在切过去的页面上。 */
  onOpenChat: (sessionId: string) => void;
  /** 底部「打开审批中心」= 进独立页面（顶栏点击的同一动作）。 */
  onOpenApprovals: () => void;
  /** 鼠标移入弹层：取消上层的关闭排期（否则从按钮滑进来会被关掉）。 */
  onPointerEnter?: () => void;
  /** 鼠标移出弹层：让上层重新开始关闭排期。 */
  onPointerLeave?: () => void;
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
      aria-label="任务中心速览"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <Suspense fallback={<div className={styles.popLoading}>加载中…</div>}>
        <TaskCenterPanel
          onOpenChat={(sid) => {
            onClose();
            onOpenChat(sid);
          }}
        />
      </Suspense>
      {/* 速览 → 页面的桥：悬停只看不改；要逐单看详情、批/驳，进页面。 */}
      <button
        type="button"
        className={styles.popOpenPage}
        onClick={() => {
          onClose();
          onOpenApprovals();
        }}
      >
        打开审批中心（完整页面） ›
      </button>
    </div>,
    document.body,
  );
}
