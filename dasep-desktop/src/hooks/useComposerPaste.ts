/**
 * useComposerPaste —— 「在聊天窗口里粘贴图片/文件 → 变成待发送附件」的全部逻辑（聊天页与 Composer 都不感知）。
 *
 * 职责边界：
 * - 只把粘贴出的 `File` 交给 `onAddFiles`（= `useChatAttachments.addFiles`）；不持附件状态、
 *   不做上传（上传仍在发送时由 `useChatAttachments.serialize` 统一处理）⇒ 与拖拽、`+` 选择三条路
 *   最终汇入同一份状态。
 * - 监听挂在 `document` 上而非 textarea：paste 只在**焦点所在元素**触发，焦点常在输入框，但也可能在
 *   「+ / 工作空间 / 权限」等工具条上；统一收一次更省心。代价是多一道「该不该接管」的判断（见下）。
 * - 只有「剪贴板里真有文件」且「焦点属于本输入框」时才 `preventDefault` 接管；否则一律放行 ——
 *   绝不抢搜索框、改名弹窗、设置页的粘贴（那是纯文本粘贴）。
 */

import { useEffect, useRef, type RefObject } from "react";
import { extractClipboardFiles } from "../lib/clipboardFiles.ts";
import { canReadLocalFiles, filesFromPaths } from "../lib/nativeFilePicker.ts";
import { errorFields } from "../services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"
import { toast } from "@dasep-ai/component";

const log = getDefaultLogger("dasep-ui.composer-paste");

/** 焦点是否落在「可输入」元素上（输入框 / textarea / 富文本）。 */
function isEditableTarget(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
}

export function useComposerPaste({
  root,
  onAddFiles,
  enabled = true,
}: {
  /** 输入框容器（`.composer`）：用来判断焦点是否属于本输入框。 */
  root: RefObject<HTMLElement | null>;
  /** 粘贴出文件后的回调；缺省（如首页输入框尚未接管附件）→ 本 hook 整体不生效。 */
  onAddFiles?: (files: File[]) => void;
  enabled?: boolean;
}): void {
  // 回调放 ref：粘贴是原生监听，避免回调每次变化都重挂监听。
  const addRef = useRef(onAddFiles);
  addRef.current = onAddFiles;

  useEffect(() => {
    if (!enabled) return;

    const onPaste = (e: ClipboardEvent) => {
      const add = addRef.current;
      if (add === undefined) return;

      const target = e.target instanceof Element ? e.target : null;
      const inRoot = root.current !== null && target !== null && root.current.contains(target);
      // 焦点不在任何可输入元素上（点了页面空白、刚打开还没聚焦）也算本次输入框的粘贴；
      // 焦点落在**别的**输入框（搜索、改名、设置项）则一律不抢。
      if (!inRoot && isEditableTarget(target)) return;

      const { files, filePaths } = extractClipboardFiles(e.clipboardData);
      // 只有路径（file://）时，仅桌面壳能读字节；浏览器环境读不了 → 放行走普通文本粘贴。
      const readPaths = filePaths.length > 0 && canReadLocalFiles();
      if (files.length === 0 && !readPaths) return;

      // 真有文件 → 接管：阻止浏览器把二进制/文件名塞进 textarea。
      e.preventDefault();

      if (files.length > 0) add(files);

      if (readPaths) {
        log.info("粘贴本地文件（按路径读取字节）", {
          op: "paste",
          where: "hooks/useComposerPaste.ts#onPaste",
          fields: { count: filePaths.length, files: filePaths.length, inline: files.length },
        });
        void filesFromPaths(filePaths).then(
          (picked) => {
            if (picked.length > 0) add(picked.map((p) => p.file));
          },
          (err) => {
            log.warn("粘贴的文件读取失败", {
              op: "paste",
              where: "hooks/useComposerPaste.ts#onPaste",
              fields: errorFields(err, { count: filePaths.length }),
            });
            toast("粘贴的文件读取失败，请改用「+」或拖拽", { kind: "error" });
          },
        );
      }
    };

    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [enabled, root]);
}
