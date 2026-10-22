import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { ReadAttachmentResult } from "dasep-common";
import type { MessageAttachment } from "../useChatSession";
import { baseNameOf } from "../at-menu.model";
import md from "./markdown.module.scss";
import { FileTypeIcon, fileKind } from "./FileTypeIcon";
// 类型图标与「打开文件 / 打开所在文件夹」两个动作图标都走 fileIcons（与 FileLink、输入框 chip 同源）
import { fileFrontIcon, IconFolderOpen, IconOpenFile } from "./fileIcons";
// 两个动作的 RPC + 日志与模型回复侧的 FileLink 卡片共用同一份实现（不要再各写一份）
import { chatRpc, openLocalFile, revealLocalPath } from "./fileActions";
import { getDefaultLogger } from "dasep-common"
// 「聊天历史文档展示模式」（设置 · 通用）：文本模式下附件卡片退成**纯文件名一行**，
// 且**不读附件**（不挂 AttachmentItem ⇒ 连 readAttachment RPC 都不发）。
// 与 MarkdownText 里正文路径退回原文是同一个档位、同一份语义，走 store 订阅而非透传 prop
// —— 卡片在聊天历史里实例很多，切换档位后要立刻整片重渲染。
import { useChatDocDisplay } from "../../../store/docPreviewStore";

const log = getDefaultLogger("dasep-ui.chat-attachment");

/** 用户消息附件 chip 的调用点标识（日志定位三件套的 where）。 */
const WHERE = "chat/markdown/AttachmentCard.tsx#UserAttachmentChip";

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
    chatRpc()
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
      await revealLocalPath(data.path, "chat/markdown/AttachmentCard.tsx#AttachmentItem");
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
            decoding="async"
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
          <IconFolderOpen />
        </button>
      </div>
      {zoom && imageSrc && (
        <div className={md.lightbox} onClick={() => setZoom(false)} role="presentation">
          <img className={md.lightboxImg} src={imageSrc} alt={att.name} loading="lazy" decoding="async" />
          <button className={md.lbClose} aria-label="关闭" onClick={() => setZoom(false)}>×</button>
        </div>
      )}
    </div>
  );
}

/** 附件/产物卡片列表：渲染消息 content 的 file/image 块为完整预览卡片。
 * 组件独立；数据经 `dasep/fs/readAttachment` RPC 从后端 resolve 真实文件。
 *
 * 「聊天历史文档展示模式 = 文本模式」时退成 {@link AttachmentTextList}（纯文件名一行）：
 * 附件卡片按 `attachmentId` 取文件，本身**没有**可直接退回的「原始路径文字」，
 * 所以退回的是它唯一的原始信息 —— 文件名；同时因为不挂 AttachmentItem，
 * 也就不会再去读附件（文本模式下不再有任何 readAttachment 请求）。 */
function AttachmentCard({ attachments }: { attachments: readonly MessageAttachment[] }) {
  const mode = useChatDocDisplay();
  if (!attachments || attachments.length === 0) return null;
  if (mode === "text") return <AttachmentTextList attachments={attachments} />;
  return (
    <div className={md.attachmentList}>
      {attachments.map((a, i) => (
        <AttachmentItem key={i} att={a} />
      ))}
    </div>
  );
}

/** 文本模式下的附件：每个附件一行纯文件名（挂完整名做 title），不预览、不读文件。
 * 样式刻意保持"原始文字"观感 —— 无边框、无底色、无图标，与正文里的路径原文一致。 */
function AttachmentTextList({ attachments }: { attachments: readonly MessageAttachment[] }) {
  return (
    <div className={md.attachmentTextList}>
      {attachments.map((a, i) => (
        <div key={i} className={md.attachmentTextRow} title={a.name}>
          {a.name}
        </div>
      ))}
    </div>
  );
}

/** 用户消息里的附件 chip：外观与输入框「待发送附件」的 chip 同款（描边 + 浅底 + 类型图标 + 文件名），
 * 只是**没有 ✕**；鼠标悬停盖一层蒙层，给出「打开文件 / 打开文件所在文件夹」两个图标按钮。
 *
 * 与模型回复侧的完整预览卡片（AttachmentCard）不同：用户侧**不预览、不读文件**，
 * 不把气泡撑大；`@` 引用条目自带绝对路径，上传附件只有 attachmentId ——
 * 真实路径要等用户**真点了按钮**才去 readAttachment resolve（悬停本身不出网）。
 */
function UserAttachmentChip({
  name,
  path,
  attachmentId,
}: {
  name: string;
  path?: string;
  attachmentId?: string | null;
}) {
  const [busy, setBusy] = useState(false);
  // resolve 过的路径缓存进 ref：同一枚 chip 反复点不再重复发 RPC。
  const pathRef = useRef<string | null>(path ?? null);
  const resolved = pathRef.current;

  const act = useCallback(
    async (what: "open" | "reveal", e: ReactMouseEvent) => {
      // 气泡外层可能挂着「多选 / 引用」等点击行为，点按钮不该顺带触发它们。
      e.stopPropagation();
      setBusy(true);
      try {
        // 上传附件只有 attachmentId：**真点了按钮**才去换真实路径（悬停本身不出网），换到即缓存。
        if (pathRef.current === null && attachmentId) {
          const res = await chatRpc().readAttachment(attachmentId);
          if (!res.ok || !res.path) throw new Error(res.error || "取不到文件路径");
          pathRef.current = res.path;
        }
        const target = pathRef.current;
        if (target === null) throw new Error("取不到文件路径");
        // 动作本身与模型回复侧（FileLink / 附件卡片）共用同一份实现，这里只管按钮态。
        if (what === "open") await openLocalFile(target, undefined, WHERE);
        else await revealLocalPath(target, WHERE);
      } catch (err) {
        log.error("取不到附件路径", {
          op: what,
          where: WHERE,
          fields: { name, path: pathRef.current, error: err instanceof Error ? err.message : String(err) },
        });
      } finally {
        setBusy(false);
      }
    },
    [attachmentId, name],
  );

  return (
    <span className={md.userAttachmentItem} title={resolved ?? name}>
      <span className={md.userAttachmentIcon}>{fileFrontIcon(name)}</span>
      <span className={md.userAttachmentName}>{name}</span>
      {/* 悬停蒙层（常态隐藏）：两个动作按钮居中 */}
      <span className={md.userAttachmentMask}>
        <button
          type="button"
          className={md.userAttachmentAct}
          title="打开文件"
          aria-label="打开文件"
          disabled={busy}
          onClick={(e) => void act("open", e)}
        >
          <IconOpenFile />
        </button>
        <button
          type="button"
          className={md.userAttachmentAct}
          title="打开文件所在文件夹"
          aria-label="打开文件所在文件夹"
          disabled={busy}
          onClick={(e) => void act("reveal", e)}
        >
          <IconFolderOpen />
        </button>
      </span>
    </span>
  );
}

/** 用户消息的附件排（正文下面那一排）：上传附件与正文 `@路径` 引用行（splitFileRefs 拆出来的）
 * **同排显示**。两者都只是「类型图标 + 文件名」的 chip，点了才去碰文件。 */
function UserAttachmentList({
  attachments,
  refs,
}: {
  attachments: readonly MessageAttachment[];
  refs?: readonly string[];
}) {
  const links = refs ?? [];
  if ((!attachments || attachments.length === 0) && links.length === 0) return null;
  return (
    <div className={md.userAttachmentList}>
      {attachments.map((a, i) => (
        <UserAttachmentChip key={`a${i}`} name={a.name} attachmentId={a.attachmentId} />
      ))}
      {links.map((p, i) => (
        <UserAttachmentChip key={`r${i}`} name={baseNameOf(p)} path={p} />
      ))}
    </div>
  );
}


const AttachmentCardMemo = memo(AttachmentCard);
export { AttachmentCardMemo as AttachmentCard };

const UserAttachmentListMemo = memo(UserAttachmentList);
export { UserAttachmentListMemo as UserAttachmentList };