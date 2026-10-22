/**
 * useChatAttachments —— 聊天「发送前」的附件暂存与序列化（动作层；**状态在 store/composerDraft**）。
 *
 * 同一根横条（ComposerAttachments）里有两类条目，样式一致（都是「文件名 chip」）：
 * - **本地文件**（拖拽 / `+` 选择 / 粘贴进来）：只「暂存」本地预览（图片生成 blob URL），
 *   **不上传**；真正的上传发生在发送时（serialize），此时会话必然已创建，可拿到合法 sessionId。
 * - **工作区文件引用**（输入框 `@` 选中的文件）：宿主机上本来就有这个文件，**不上传**
 *   （用 `hostPath` 标记）；发送时由聊天页把它的**路径原样**作为 `@路径` 写进提示词，
 *   模型自己用 read 工具去读（官方 FILE_REFERENCE_PROMPT 的口径）。
 *
 * ## 为什么状态不在这个 hook 里
 *
 * 附件要跟着**聊天窗口**走（切会话各看各的、切页面回来还在），而组件会被卸载
 * （`App.tsx` 三元渲染）。所以条目与原始 `File` 都存进 `store/composerDraft`（按窗口分桶），
 * 本 hook 只负责「造条目 / 造预览 URL / 上传 / 标错」这些动作。
 *
 * 同一路径只留一枚（重复 `@` 同一个文件不该长出两张卡片）；任一上传失败会标记该附件 error
 * 并抛出，阻止本次发送，由用户手动移除重试。
 */

import { useCallback, useRef } from "react";
import type { DshPromptContentPart } from "dasep-common";
import { uploadFile } from "../services/fileUpload.ts";
import { getDefaultLogger } from "dasep-common"
import {
  addDraftAttachments,
  attachmentFileOf,
  clearDraftAttachments,
  draftOf,
  patchDraftAttachment,
  removeDraftAttachment,
  useDraftAttachments,
  type StagedAttachment,
} from "../store/composerDraft.ts";

const log = getDefaultLogger("dasep-ui.chat-attachments");

export type { StagedAttachment };

/**
 * @param sessionKey - 草稿桶键（= 当前聊天窗口身份，见 `pages/Chat.tsx#useDraftKey`）。
 */
export function useChatAttachments(sessionKey: string) {
  const items = useDraftAttachments(sessionKey);
  // 回调里要读「此刻的窗口」而不是闭包创建时的窗口（useChatSession 里两个回调也是每帧刷新的）
  const keyRef = useRef(sessionKey);
  keyRef.current = sessionKey;
  /**
   * 最近一次 serialize 用的桶：发送成功后清的是**它**，不是当前渲染的 key。
   *
   * 新会话在 submit 途中才拿到真实 id → key 会从 `""` 翻成真 id；按当前 key 清会漏掉 `""` 桶，
   * 于是切回「新建会话」窗口时那几个附件又冒出来（且没有 File，发送时静默丢）。
   */
  const sentKeyRef = useRef<string | null>(null);

  /** 拖拽/选择进来：生成本地预览（图片），暂存。 */
  const addFiles = useCallback((files: File[]) => {
    const key = keyRef.current;
    const fileMap = new Map<string, File>();
    const next: StagedAttachment[] = files.map((f) => {
      const id = crypto.randomUUID();
      fileMap.set(id, f);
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
    addDraftAttachments(key, next, fileMap);
  }, []);

  /**
   * 加一枚「工作区文件引用」（输入框 `@` 选中的文件）。
   *
   * 不上传、无预览、无大小：横条里它就是一枚文件名 chip（样式见 chat.module.scss
   * .attachCard），完整路径挂在 title 上、并在发送时原样写进提示词。
   * 同一路径重复加入只保留一枚（用户来回 `@` 同一个文件是常态）。
   *
   * @param path - 宿主机绝对路径（取不到工作区根时可能是相对路径，同样原样发出）。
   * @param name - 展示名（路径末段）。
   */
  const addPathRef = useCallback((path: string, name: string) => {
    const key = keyRef.current;
    const before = draftOf(key).attachments.length;
    addDraftAttachments(key, [
      {
        id: crypto.randomUUID(),
        name,
        size: 0,
        mediaType: "",
        status: "staged" as const,
        hostPath: path,
      },
    ]);
    if (draftOf(key).attachments.length !== before) {
      log.debug("引用工作区文件", {
        op: "add",
        where: "useChatAttachments.ts#addPathRef",
        fields: { path },
      });
    }
  }, []);

  /** 移除一枚（顺带 revoke 其预览 URL）。 */
  const remove = useCallback((id: string) => {
    const gone = removeDraftAttachment(keyRef.current, id);
    if (gone?.previewUrl !== undefined) URL.revokeObjectURL(gone.previewUrl);
  }, []);

  /** 清空（发送成功后由 useChatSession 调）。 */
  const clear = useCallback(() => {
    // 清「刚发出去的那一桶」：见 sentKeyRef 的注释（submit 期间 key 可能已经翻成真 id）
    const key = sentKeyRef.current ?? keyRef.current;
    sentKeyRef.current = null;
    for (const it of clearDraftAttachments(key)) {
      if (it.previewUrl !== undefined) URL.revokeObjectURL(it.previewUrl);
    }
  }, []);

  /**
   * 发送时调用：逐文件上传拿 receiptId，转成 DSH prompt content part。
   * 空列表直接返回 []；任一上传失败会标记 error 并抛出。
   *
   * 「工作区文件引用」条目在这里**自然被跳过**（它没有对应的 File，见 addPathRef）：
   * 它的贡献是提示词里的 `@路径`，由聊天页 {@link fileRefs} 拼进去，不走上传。
   */
  const serialize = useCallback(async (sessionId: string): Promise<readonly DshPromptContentPart[]> => {
    const key = keyRef.current;
    const current = draftOf(key).attachments;
    if (current.length === 0) return [];
    sentKeyRef.current = key;
    const parts: DshPromptContentPart[] = [];
    for (const it of current) {
      const file = attachmentFileOf(key, it.id);
      if (!file) continue;
      try {
        const up = await uploadFile(sessionId, file);
        parts.push({ type: "file", receiptId: up.receiptId });
      } catch (e) {
        patchDraftAttachment(key, it.id, {
          status: "error",
          error: e instanceof Error ? e.message : "上传失败",
        });
        log.error("附件上传失败", {
          op: "upload",
          where: "useChatAttachments.ts#serialize",
          fields: { sessionId, name: it.name, error: e instanceof Error ? e.message : String(e) },
        });
        throw e;
      }
    }
    return parts;
  }, []);

  /** 已引用的工作区文件路径（按加入顺序）：聊天页把它们作为 `@路径` 拼进提示词。 */
  const fileRefs = useCallback((): readonly string[] => {
    return draftOf(keyRef.current).attachments
      .filter((x) => x.hostPath !== undefined)
      .map((x) => x.hostPath as string);
  }, []);

  return { items, addFiles, addPathRef, fileRefs, remove, clear, serialize };
}
