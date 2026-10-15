/**
 * useChatAttachments —— 聊天「发送前」的附件暂存与序列化（唯一状态来源）。
 *
 * 设计原则（与聊天窗口解耦）：
 * - 本 hook 持有全部附件状态与上传逻辑；聊天窗口 Composer 只接收 items / onRemove，不持状态。
 * - 拖拽进来只「暂存」本地预览（图片生成 blob URL），**不上传**；
 *   真正的上传发生在发送时（serialize），此时会话必然已创建，可拿到合法 sessionId。
 * - 任一上传失败会标记该附件 error 并抛出，阻止本次发送，由用户手动移除重试。
 */

import { useCallback, useRef, useState } from "react";
import type { DshPromptContentPart } from "dasep-common";
import { uploadFile } from "../services/fileUpload.ts";
import { uiLogger } from "../services/log.ts";

const log = uiLogger("dasep-ui.chat-attachments");

/** 聊天输入框里一枚待发送附件（暂存在浏览器侧，发送时才上传拿 receiptId）。 */
export interface StagedAttachment {
  id: string;
  name: string;
  size: number;
  mediaType: string;
  /** 图片附件的本地预览 URL（blob），非图片为 undefined；卸载时 revoke。 */
  previewUrl?: string;
  status: "staged" | "error";
  error?: string;
}

export function useChatAttachments() {
  const [items, setItems] = useState<StagedAttachment[]>([]);
  // 原始 File 引用（上传要用），与 items 同步，不入渲染状态。
  const filesRef = useRef<Map<string, File>>(new Map());
  const itemsRef = useRef<StagedAttachment[]>([]);

  const sync = useCallback((next: StagedAttachment[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  /** 拖拽/选择进来：生成本地预览（图片），暂存。 */
  const addFiles = useCallback(
    (files: File[]) => {
      const next: StagedAttachment[] = files.map((f) => {
        const id = crypto.randomUUID();
        filesRef.current.set(id, f);
        const previewUrl = f.type.startsWith("image/") ? URL.createObjectURL(f) : undefined;
        return {
          id,
          name: f.name,
          size: f.size,
          mediaType: f.type,
          previewUrl,
          status: "staged" as const,
        };
      });
      sync([...itemsRef.current, ...next]);
    },
    [sync],
  );

  /** 移除一枚（顺带 revoke 其预览 URL）。 */
  const remove = useCallback(
    (id: string) => {
      const url = itemsRef.current.find((x) => x.id === id)?.previewUrl;
      if (url) URL.revokeObjectURL(url);
      filesRef.current.delete(id);
      sync(itemsRef.current.filter((x) => x.id !== id));
    },
    [sync],
  );

  /** 清空（发送成功或切换会话时调用）。 */
  const clear = useCallback(() => {
    itemsRef.current.forEach((x) => x.previewUrl && URL.revokeObjectURL(x.previewUrl));
    filesRef.current.clear();
    sync([]);
  }, [sync]);

  /**
   * 发送时调用：逐文件上传拿 receiptId，转成 DSH prompt content part。
   * 空列表直接返回 []；任一上传失败会标记 error 并抛出。
   */
  const serialize = useCallback(
    async (sessionId: string): Promise<readonly DshPromptContentPart[]> => {
      const current = itemsRef.current;
      if (current.length === 0) return [];
      const parts: DshPromptContentPart[] = [];
      for (const it of current) {
        const file = filesRef.current.get(it.id);
        if (!file) continue;
        try {
          const up = await uploadFile(sessionId, file);
          parts.push({ type: "file", receiptId: up.receiptId });
        } catch (e) {
          sync(
            itemsRef.current.map((x) =>
              x.id === it.id ? { ...x, status: "error", error: e instanceof Error ? e.message : "上传失败" } : x,
            ),
          );
          log.error("附件上传失败", {
            op: "upload",
            where: "useChatAttachments.ts#serialize",
            fields: { sessionId, name: it.name, error: e instanceof Error ? e.message : String(e) },
          });
          throw e;
        }
      }
      return parts;
    },
    [sync],
  );

  return { items, addFiles, remove, clear, serialize };
}
