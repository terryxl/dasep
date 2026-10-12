/**
 * ComposerAttachments —— 聊天输入框上方的「待发送附件」栏（纯展示组件）。
 *
 * 不持有任何状态：items 来自 useChatAttachments，移除回调由聊天页透传。
 * 与 DSH 自带 UI 的附件 rail 对应，但仅渲染「发送前」的暂存项。
 */

import type { StagedAttachment } from "../../hooks/useChatAttachments";
import { FileTypeIcon } from "./markdown/FileTypeIcon";
import chat from "../../styles/chat.module.scss";

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function ComposerAttachments({
  items,
  onRemove,
}: {
  items: readonly StagedAttachment[];
  onRemove: (id: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className={chat.attachRail}>
      {items.map((it) => (
        <div key={it.id} className={chat.attachCard} data-error={it.status === "error" || undefined}>
          {it.previewUrl ? (
            <img className={chat.attachThumb} src={it.previewUrl} alt={it.name} />
          ) : (
            <span className={chat.attachIc}>
              <FileTypeIcon name={it.name} size={20} />
            </span>
          )}
          <span className={chat.attachInfo}>
            <span className={chat.attachName} title={it.name}>
              {it.name}
            </span>
            <span className={chat.attachSize}>{it.status === "error" ? (it.error ?? "上传失败") : fmtSize(it.size)}</span>
          </span>
          <button
            type="button"
            className={chat.attachRm}
            aria-label="移除附件"
            title="移除附件"
            onClick={() => onRemove(it.id)}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
