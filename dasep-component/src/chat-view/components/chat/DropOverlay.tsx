/**
 * DropOverlay —— 文件拖拽悬停在聊天窗口上时的整窗提示遮罩（纯展示，无任何逻辑）。
 *
 * 由 ChatDropZone 在 dragging 时挂载：铺满整个聊天页的 50% 蒙层，正中一枚
 * 「添加附件」图标，下方一行说明文字。pointer-events: none，不拦截 drop，
 * 具体落盘交给 ChatDropZone 的根节点监听。
 */

import chat from "../../styles/chat.module.scss";

export function DropOverlay() {
  return (
    <div className={chat.dropOverlay}>
      <div className={chat.dropCard}>
        <div className={chat.dropIconWrap}>
          {/* 回形针 = 经典「添加附件」语义 */}
          <svg className={chat.dropIcon} viewBox="0 0 24 24" fill="none" aria-hidden>
            <path
              d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l9.2-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
        <div className={chat.dropText}>松开鼠标，将文件添加为附件</div>
      </div>
    </div>
  );
}
