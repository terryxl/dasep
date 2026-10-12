/**
 * DropOverlay —— 文件拖拽悬停在输入框上方时的全区域提示遮罩（纯展示）。
 * 由 ChatDropZone 在 dragging 时挂载。
 */

import chat from "../../styles/chat.module.scss";

export function DropOverlay() {
  return (
    <div className={chat.dropOverlay}>
      <div className={chat.dropHint}>
        <svg className={chat.dropIcon} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M12 16V4m0 0L8 8m4-4 4 4M5 16v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span>松开以添加附件</span>
      </div>
    </div>
  );
}
