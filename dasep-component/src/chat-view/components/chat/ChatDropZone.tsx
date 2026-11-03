/**
 * ChatDropZone —— 把「文件拖拽到聊天窗口」的交互收敛到本组件（逻辑全在此，聊天页不感知）。
 *
 * 用法：作为聊天页的根容器，包住整页内容并透传页面根类名（className）。
 * 拖拽进入本区域任意位置 → 显示整窗 DropOverlay；松开 → 把 Files 交给 onAddFiles。
 *
 * ⚠️ 说明：桌面端（Tauri/WebView2）必须在 src-tauri/tauri.conf.json 里把窗口设为
 * `"dragDropEnabled": false`，否则 WebView 的原生文件拖放会接管，HTML5 的
 * dragenter/dragover/drop 根本不触发（表现为「拖进去毫无反应」）。
 *
 * 与 DSH 自带 UI 一致，监听挂在容器根节点，用进入/离开计数消除子元素冒泡造成的闪烁。
 */

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { DropOverlay } from "./DropOverlay";
import chat from "../../styles/chat.module.scss";
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'
const log = getDefaultLogger("dasep-ui.chat-drop-zone")

function dragHasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

export function ChatDropZone({
  className,
  style,
  dataAttach,
  onAddFiles,
  children,
}: {
  /** 透传给根节点的类名（通常为聊天页根的 page 类），保证布局不受包裹层影响。 */
  className?: string;
  /** 透传到根节点的内联样式（聊天页用它下发 --attach-rail-h 等布局变量）。 */
  style?: CSSProperties;
  /** 是否已有待发送附件：供 CSS 做条件样式（如「附件横条与输入框连体」）。 */
  dataAttach?: boolean;
  onAddFiles: (files: File[]) => void;
  children: ReactNode;
}) {
  const [dragging, setDragging] = useState(false);
  // 进入/离开计数：子元素之间移动也会冒泡 dragenter/leave，用计数避免遮罩闪烁。
  const counter = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;

    const onDragEnter = (e: DragEvent) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      counter.current += 1;
      setDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (e: DragEvent) => {
      if (!dragHasFiles(e)) return;
      counter.current -= 1;
      if (counter.current <= 0) {
        counter.current = 0;
        setDragging(false);
      }
    };
    const onDrop = (e: DragEvent) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      counter.current = 0;
      setDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length > 0) {
        log.info("拖拽文件放入聊天窗口", { op: "drop-files", where: "components/chat/ChatDropZone.tsx#onDrop", fields: { count: files.length, names: sanitizeValue(files.map((f) => f.name)) } });
        onAddFiles(files);
      }
    };
    // 兜底：拖拽在窗口外结束（未触发 drop）时也复位遮罩。
    const onDragEnd = () => {
      counter.current = 0;
      setDragging(false);
    };

    el.addEventListener("dragenter", onDragEnter);
    el.addEventListener("dragover", onDragOver);
    el.addEventListener("dragleave", onDragLeave);
    el.addEventListener("drop", onDrop);
    window.addEventListener("dragend", onDragEnd);
    window.addEventListener("blur", onDragEnd);
    return () => {
      el.removeEventListener("dragenter", onDragEnter);
      el.removeEventListener("dragover", onDragOver);
      el.removeEventListener("dragleave", onDragLeave);
      el.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", onDragEnd);
      window.removeEventListener("blur", onDragEnd);
    };
  }, [onAddFiles]);

  return (
    <div
      ref={rootRef}
      className={className ? `${className} ${chat.dropZone}` : chat.dropZone}
      style={style}
      data-attach={dataAttach ? "" : undefined}
    >
      {children}
      {dragging && <DropOverlay />}
    </div>
  );
}
