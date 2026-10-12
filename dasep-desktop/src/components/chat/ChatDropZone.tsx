/**
 * ChatDropZone —— 把「文件拖拽到聊天输入框」的交互收敛到本组件。
 *
 * 在自身根节点挂 drag 监听（dragenter/over/leave/drop），拖入时显示 DropOverlay，
 * 松开时把 Files 交给 onAddFiles。聊天窗口 Composer 完全不感知拖拽逻辑。
 *
 * 与 DSH 自带 UI 的差异：DSH 在 document 级别挂监听；这里把监听范围限定在输入框
 * 区域（.composerWrap），避免接管页面其它区域的文件拖放，行为更可控、也更符合
 * 「聊天窗口保持干净轻量」的约束。
 */

import { useEffect, useRef, useState, type ReactNode } from "react";
import { DropOverlay } from "./DropOverlay";
import chat from "../../styles/chat.module.scss";

function dragHasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

export function ChatDropZone({
  onAddFiles,
  children,
}: {
  onAddFiles: (files: File[]) => void;
  children: ReactNode;
}) {
  const [dragging, setDragging] = useState(false);
  // 进入/离开计数：子元素也会冒泡 dragenter/leave，用计数避免闪烁。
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
      if (files.length > 0) onAddFiles(files);
    };

    el.addEventListener("dragenter", onDragEnter);
    el.addEventListener("dragover", onDragOver);
    el.addEventListener("dragleave", onDragLeave);
    el.addEventListener("drop", onDrop);
    return () => {
      el.removeEventListener("dragenter", onDragEnter);
      el.removeEventListener("dragover", onDragOver);
      el.removeEventListener("dragleave", onDragLeave);
      el.removeEventListener("drop", onDrop);
    };
  }, [onAddFiles]);

  return (
    <div ref={rootRef} className={`${chat.composerWrap} ${chat.dz}`}>
      {children}
      {dragging && <DropOverlay />}
    </div>
  );
}
