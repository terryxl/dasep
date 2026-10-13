import { memo } from "react";
import { useEffect, useState } from "react";
import type { ReadAttachmentResult } from "dasep-common";
import type { MessageAttachment } from "../useChatSession";
import md from "./markdown.module.scss";
import { FileTypeIcon, fileKind } from "./FileTypeIcon";
import { createRpcClient } from "../../../dsh/client.ts";
import { uiLogger } from "../../../dsh/log.ts";

const log = uiLogger("dasep-ui.chat-attachment");

let clientSingleton: ReturnType<typeof createRpcClient> | null = null;
function client(): ReturnType<typeof createRpcClient> {
  if (!clientSingleton) clientSingleton = createRpcClient();
  return clientSingleton;
}

/** base64 → UTF-8 文本（文本/代码预览）。 */
function b64ToUtf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

/** 扩展名是否属"文本/代码"（可作文本预览）。 */
function isTextKind(name: string): boolean {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return ["json", "jsonc", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "kt", "swift",
    "c", "cpp", "h", "hpp", "css", "scss", "sass", "less", "html", "htm", "md", "markdown", "txt",
    "yaml", "yml", "toml", "sql", "sh", "log", "ini", "conf", "xml"].includes(ext);
}

const TEXT_PREVIEW_MAX = 4000;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 时间格式化：YYYY.MM.DD HH:mm */
function fmtDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 单个附件：加载 readAttachment → 分类型预览（图片 / 文本 / 图标占位）。 */
function AttachmentItem({ att }: { att: MessageAttachment }) {
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [data, setData] = useState<ReadAttachmentResult | null>(null);
  const [preview, setPreview] = useState<"image" | "text" | "icon">("icon");
  const [text, setText] = useState("");
  const [zoom, setZoom] = useState(false);
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    if (!att.attachmentId) {
      setState("error");
      return;
    }
    let alive = true;
    setState("loading");
    setPreview("icon");
    setText("");
    client()
      .readAttachment(att.attachmentId)
      .then((res) => {
        if (!alive) return;
        if (!res.ok) {
          setData(res);
          setState("error");
          log.warn("读取附件失败", { op: "read", where: "chat/markdown/AttachmentCard.tsx#AttachmentItem", fields: { attachmentId: att.attachmentId, error: res.error } });
          return;
        }
        setData(res);
        const mime = (att.mediaType || res.mime || "").toLowerCase();
        if (mime.startsWith("image/") || att.kind === "image") {
          if (res.base64) {
            setPreview("image");
            setState("ready");
          } else setState("ready");
        } else if (mime.startsWith("text/") || isTextKind(att.name)) {
          if (res.base64) {
            const full = b64ToUtf8(res.base64);
            setText(full.length > TEXT_PREVIEW_MAX ? `${full.slice(0, TEXT_PREVIEW_MAX)}…` : full);
            setPreview("text");
            setState("ready");
          } else setState("ready");
        } else {
          setState("ready");
        }
      })
      .catch((e) => {
        if (!alive) return;
        setState("error");
        log.error("读取附件异常", { op: "read", where: "chat/markdown/AttachmentCard.tsx#AttachmentItem", fields: { attachmentId: att.attachmentId, error: e instanceof Error ? e.message : String(e) } });
      });
    return () => {
      alive = false;
    };
  }, [att]);

  const kind = att.kind === "image" ? { kind: "img" as const, label: "图片" } : fileKind(att.name);
  const onReveal = async () => {
    if (!data?.path) return;
    setRevealed(true);
    try {
      const res = await client().revealPath(data.path);
      log.info("打开附件所在目录", { op: "reveal", where: "chat/markdown/AttachmentCard.tsx#AttachmentItem", fields: { path: data.path, ok: res.ok } });
    } catch (e) {
      log.error("打开附件所在目录失败", { op: "reveal", where: "chat/markdown/AttachmentCard.tsx#AttachmentItem", fields: { path: data.path, error: e instanceof Error ? e.message : String(e) } });
    } finally {
      setRevealed(false);
    }
  };

  const imageSrc = preview === "image" && data?.base64 ? `data:${data.mime || "image/png"};base64,${data.base64}` : null;

  return (
    <div className={md.attachmentCard} data-loading={state === "loading" || undefined}>
      {/* 上：名字 */}
      <div className={md.attTop}>
        <span className={md.attTitle}>
          <span className={md.attTitleIcon}><FileTypeIcon name={att.name} size={16} /></span>
          <span className={md.attTitleName} title={att.name}>{att.name}</span>
        </span>
      </div>
      {/* 中：预览 */}
      <div className={md.attPreview}>
        {state === "loading" && <span className={md.attStatus}>加载中…</span>}
        {state === "error" && (
          <span className={`${md.attStatus} ${md.attError}`}>
            附件不可读{data?.error ? `（${data.error.slice(0, 60)}）` : ""}
          </span>
        )}
        {state === "ready" && imageSrc && (
          <img
            className={md.attImage}
            src={imageSrc}
            alt={att.name}
            loading="lazy"
            onClick={() => setZoom(true)}
          />
        )}
        {state === "ready" && preview === "text" && (
          <pre className={md.attText}>{text}</pre>
        )}
        {state === "ready" && preview === "icon" && (
          <div className={md.attIconBig}>
            <FileTypeIcon name={att.name} size={44} />
            <span className={md.attIconLabel}>{kind.label} · {data?.size != null && data.size > 0 ? `${(data.size / 1024).toFixed(1)} KB` : ""}</span>
          </div>
        )}
      </div>
      {/* 下：时间左 + 目录图标右 */}
      <div className={md.attFoot}>
        <span className={md.attTime}>{data?.mtimeMs ? `创建时间：${fmtDateTime(data.mtimeMs)}` : "创建时间：—"}</span>
        <button
          type="button"
          className={md.attDir}
          title={data?.path ?? "打开所在目录"}
          data-tip={data?.path ?? "打开所在目录"}
          aria-label="打开所在目录"
          disabled={!data?.path || revealed}
          onClick={() => void onReveal()}
        >
          <FolderIcon />
        </button>
      </div>
      {zoom && imageSrc && (
        <div className={md.lightbox} onClick={() => setZoom(false)} role="presentation">
          <img className={md.lightboxImg} src={imageSrc} alt={att.name} />
          <button className={md.lbClose} aria-label="关闭" onClick={() => setZoom(false)}>×</button>
        </div>
      )}
    </div>
  );
}

function FolderIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" fill="currentColor" opacity="0.9" />
    </svg>
  );
}

/** 附件/产物卡片列表：渲染消息 content 的 file/image 块为完整预览卡片。
 * 组件独立；数据经 `dasep/fs/readAttachment` RPC 从后端 resolve 真实文件。 */
function AttachmentCard({ attachments }: { attachments: readonly MessageAttachment[] }) {
  if (!attachments || attachments.length === 0) return null;
  return (
    <div className={md.attachmentList}>
      {attachments.map((a, i) => (
        <AttachmentItem key={i} att={a} />
      ))}
    </div>
  );
}

/** 通用「附件」图标（回形针）——用户消息附件统一用它做前置标签。 */
function PaperclipIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l9.2-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  );
}

/** 用户消息里的附件：**不预览**，仅展示「回形针 + 文件名」（最多 120px，超出省略号隐藏）。
 * 完整预览卡片（AttachmentCard）只用于模型回复侧；用户侧只留名字 + 通用附件标签，避免气泡被撑大。 */
function UserAttachmentList({ attachments }: { attachments: readonly MessageAttachment[] }) {
  if (!attachments || attachments.length === 0) return null;
  return (
    <div className={md.userAttachmentList}>
      {attachments.map((a, i) => (
        <span key={i} className={md.userAttachmentItem} title={a.name}>
          <span className={md.userAttachmentIcon}><PaperclipIcon /></span>
          <span className={md.userAttachmentName}>{a.name}</span>
        </span>
      ))}
    </div>
  );
}


const AttachmentCardMemo = memo(AttachmentCard);
export { AttachmentCardMemo as AttachmentCard };

const UserAttachmentListMemo = memo(UserAttachmentList);
export { UserAttachmentListMemo as UserAttachmentList };