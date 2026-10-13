import { memo } from "react";
import { useEffect, useMemo, useState } from "react";
import md from "./markdown.module.scss";
import { FileTypeIcon } from "./FileTypeIcon";
import { useWorkspace } from "../../../hooks/useWorkspace";
import { createRpcClient } from "../../../dsh/client.ts";
import { uiLogger } from "../../../dsh/log.ts";
import type { ReadLocalFileResult } from "dasep-common";

const log = uiLogger("dasep-ui.chat-file-link");

let clientSingleton: ReturnType<typeof createRpcClient> | null = null;
function client(): ReturnType<typeof createRpcClient> {
  if (!clientSingleton) clientSingleton = createRpcClient();
  return clientSingleton;
}

/** 模块级缓存：同一路径不重复发 RPC（缩略图 / 文本 base64 可能较大）。 */
const readCache = new Map<string, ReadLocalFileResult>();
const READ_INFLIGHT = new Map<string, Promise<ReadLocalFileResult>>();

async function readLocalCached(abs: string): Promise<ReadLocalFileResult> {
  const hit = readCache.get(abs);
  if (hit) return hit;
  const inflight = READ_INFLIGHT.get(abs);
  if (inflight) return inflight;
  const p = client()
    .readLocalFile(abs)
    .then((res) => {
      // 错误结果不缓存（路径可能刚被创建）；成功/超限结果缓存。
      if (res.ok) readCache.set(abs, res);
      return res;
    })
    .catch((e) => {
      log.warn("读取本地文件失败", {
        op: "read",
        where: "chat/markdown/FileLink.tsx#readLocalCached",
        fields: { path: abs, error: e instanceof Error ? e.message : String(e) },
      });
      return { ok: false, path: abs, name: "", size: 0, mtimeMs: 0, mime: "", error: String(e) };
    })
    .finally(() => READ_INFLIGHT.delete(abs));
  READ_INFLIGHT.set(abs, p);
  return p;
}

/** base64 → UTF-8 文本（文本预览用）。 */
function b64ToUtf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

/** 把（可能相对 cwd 的）链接 resolve 为绝对路径（Windows/POSIX 通吃）。 */
export function resolvePath(cwd: string | null, p: string): string {
  p = p.trim();
  if (!p) return p;
  // 已是绝对路径：Windows 盘符 / UNC / POSIX 根
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\")) return p;
  if (!cwd) return p;
  const base = cwd.replace(/[\\/]+$/, "");
  const sep = base.includes("\\") ? "\\" : "/";
  const segs = (base + sep + p).split(/[\\/]+/);
  const out: string[] = [];
  for (const s of segs) {
    if (s === "." || s === "") continue;
    if (s === "..") { out.pop(); continue; }
    out.push(s);
  }
  return out.join(sep);
}

function basename(p: string): string {
  const t = p.replace(/[\\/]+$/, "");
  const i = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  return i >= 0 ? t.slice(i + 1) : t;
}

/** 解析本地链接的 GitHub 风格行片段：`file#L24` / `file#L24-L30` → {path, line}。 */
function parseLine(href: string): { path: string; line?: number } {
  const hash = href.indexOf("#");
  const path = hash < 0 ? href : href.slice(0, hash);
  if (hash < 0) return { path };
  const m = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(href.slice(hash + 1));
  if (!m) return { path };
  return { path, line: Number(m[1]) };
}

/** 图片扩展名（与后端 IMAGE_EXTS / FileTypeIcon img 类对齐）。 */
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg"]);
/** 文本 / 代码扩展名（与后端 TEXT_EXTS 对齐；md/txt/ts/json 等可作文本预览）。 */
const TEXT_EXTS = new Set([
  "md", "markdown", "txt", "log", "ini", "conf", "xml",
  "json", "jsonc", "ts", "tsx", "js", "jsx", "mjs", "cjs",
  "py", "go", "rs", "java", "c", "cpp", "h", "hpp",
  "css", "scss", "less", "html", "htm",
  "yaml", "yml", "toml", "sql", "sh",
]);

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

/** 文本预览截断：最多多少字符 / 多少行。 */
const TEXT_PREVIEW_MAX_CHARS = 800;
const TEXT_PREVIEW_MAX_LINES = 15;

function clipText(full: string): { text: string; truncated: boolean } {
  // 先按行截
  const lines = full.split("\n");
  let cut = lines.length > TEXT_PREVIEW_MAX_LINES;
  let body = cut ? lines.slice(0, TEXT_PREVIEW_MAX_LINES).join("\n") : full;
  // 再按字符截（防止单行过长）
  if (body.length > TEXT_PREVIEW_MAX_CHARS) {
    body = body.slice(0, TEXT_PREVIEW_MAX_CHARS);
    cut = true;
  }
  return { text: body, truncated: cut };
}

type PreviewKind = "image" | "text" | null;
type LoadState = "idle" | "loading" | "ready" | "error" | "tooLarge";

/**
 * 本地文件链接：模型回复 / 用户消息 markdown 里的本地路径 → 卡片预览。
 * - 图片（png/jpg/gif/webp/svg...）：base64 → 缩略图卡片，点击图 lightbox 放大
 * - 文本/代码（md/txt/ts/json...）：base64 → 前 15 行 / 800 字文本预览
 * - 其他（pdf/zip/xlsx...）：保持 pill 按钮
 * 角落"打开"按钮走原 openFileAtLine（VS Code --goto 优先）；失败/超限 → 退化为 pill 按钮。
 *
 * 相对路径按当前工作空间 cwd resolve；`#L24` 行片段 → 优先 VS Code 定位到行，fallback 默认应用。
 */
function FileLink({ href }: { href: string }) {
  const { currentPath } = useWorkspace();
  const [opening, setOpening] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [textCollapsed, setTextCollapsed] = useState(true);
  const [file, setFile] = useState<ReadLocalFileResult | null>(null);
  const [state, setState] = useState<LoadState>("idle");
  const parsed = useMemo(() => parseLine(href), [href]);
  const abs = useMemo(() => resolvePath(currentPath, parsed.path), [currentPath, parsed.path]);
  const name = basename(parsed.path);
  const ext = useMemo(() => extOf(name), [name]);
  const kind: PreviewKind = useMemo(() => {
    if (IMAGE_EXTS.has(ext)) return "image";
    if (TEXT_EXTS.has(ext)) return "text";
    return null;
  }, [ext]);

  useEffect(() => {
    if (!kind) return;
    let alive = true;
    setState("loading");
    setFile(null);
    readLocalCached(abs).then((res) => {
      if (!alive) return;
      setFile(res);
      if (!res.ok) { setState("error"); return; }
      if (res.tooLarge) { setState("tooLarge"); return; }
      if (!res.base64) { setState("error"); return; }
      setState("ready");
    });
    return () => { alive = false; };
  }, [abs, kind]);

  const onOpen = async () => {
    setOpening(true);
    try {
      const res = await client().openFileAtLine(abs, parsed.line);
      log.info("打开本地文件链接", {
        op: "open", where: "chat/markdown/FileLink.tsx#onOpen",
        fields: { path: abs, line: parsed.line, ok: res.opened === true, viaEditor: res.viaEditor === true, error: res.error },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error("打开本地文件链接失败", { op: "open", where: "chat/markdown/FileLink.tsx#onOpen", fields: { path: abs, error: msg } });
    } finally {
      setOpening(false);
    }
  };

  const onReveal = async () => {
    setRevealed(true);
    try {
      const res = await client().revealPath(abs);
      log.info("打开所在目录", {
        op: "reveal", where: "chat/markdown/FileLink.tsx#onReveal",
        fields: { path: abs, ok: res.ok },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error("打开所在目录失败", { op: "reveal", where: "chat/markdown/FileLink.tsx#onReveal", fields: { path: abs, error: msg } });
    } finally {
      setRevealed(false);
    }
  };

  /** 蒙层点击：系统默认应用打开（不传 line → 后端跳过 VS Code 优先，直接 start）。 */
  const onOpenDefault = async () => {
    try {
      const res = await client().openFileAtLine(abs);
      log.info("默认应用打开文件", {
        op: "open-default", where: "chat/markdown/FileLink.tsx#onOpenDefault",
        fields: { path: abs, ok: res.opened === true, viaEditor: res.viaEditor === true, error: res.error },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error("默认应用打开文件失败", { op: "open-default", where: "chat/markdown/FileLink.tsx#onOpenDefault", fields: { path: abs, error: msg } });
    }
  };

  // 派生预览内容
  const imageSrc = kind === "image" && state === "ready" && file?.base64
    ? `data:${file.mime || "image/png"};base64,${file.base64}`
    : null;
  const textPreview = useMemo(() => {
    if (kind !== "text" || state !== "ready" || !file?.base64) return null;
    try {
      return clipText(b64ToUtf8(file.base64));
    } catch {
      return null;
    }
  }, [kind, state, file]);

  // 只有"成功拿到 base64"才渲染卡片。
  const showCard = (kind === "image" && imageSrc) || (kind === "text" && textPreview);
  // 想预览但没成功（路径不存在 / RPC 失败 / 超限）→ 纯文本，不插按钮。
  const wantPreview = kind !== null;

  if (showCard) {
    return (
      <>
        <span className={md.imageFileCard} data-loading={state === "loading" || undefined}>
          <span className={md.ifcTop}>
            <button
              type="button"
              className={md.ifcTitleBtn}
              onClick={() => kind === "text" && setTextCollapsed((v) => !v)}
              aria-expanded={!textCollapsed}
              title={kind === "text" ? (textCollapsed ? "展开预览" : "折叠预览") : name}
            >
              <FileTypeIcon name={name} size={16} />
              <span className={md.ifcName} title={abs}>{name}</span>
              {kind === "text" && (
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden>
                  <path d="M3 1.5L7 5L3 8.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
            </button>
            <button
              type="button"
              className={md.ifcDir}
              onClick={() => void onReveal()}
              disabled={revealed}
              title={`打开所在目录：${abs}`}
              aria-label="打开所在目录"
            >
              <FolderIcon />
            </button>
          </span>
          {!(kind === "text" && textCollapsed) && (
          <span className={md.ifcBody}>
            {kind === "image" && imageSrc && (
              <img
                className={md.ifcImg}
                src={imageSrc}
                alt={name}
                loading="lazy"
                decoding="async"
                onClick={(e) => { e.stopPropagation(); setZoom(true); }}
              />
            )}
            {kind === "text" && textPreview && (
              <div className={md.ifcTextWrap}>
                <pre className={`${md.ifcText} ${textCollapsed ? md.ifcTextCollapsed : ""}`}>
                  {textPreview.text}
                  {textPreview.truncated ? "\n…" : ""}
                </pre>
                {textPreview.text.split("\n").length > 3 && (
                  <button
                    type="button"
                    className={md.ifcTextToggle}
                    onClick={() => setTextCollapsed((v) => !v)}
                  >
                    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden>
                      <path d="M3 1.5L7 5L3 8.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    {textCollapsed ? "展开" : "折叠"}
                  </button>
                )}
              </div>
            )}
            <button
              type="button"
              className={md.ifcOverlay}
              onClick={() => void onOpenDefault()}
              aria-label="打开文件"
              tabIndex={-1}
            >
              <span className={md.ifcOverlayContent}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden>
                  <path d="M14 3h6v6M21 3l-9.5 9.5M14 21H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                <span className={md.ifcOverlayText}>点击打开</span>
              </span>
            </button>
          </span>
          )}
        </span>
        {zoom && imageSrc && (
          <div className={md.lightbox} onClick={() => setZoom(false)} role="presentation">
            <img className={md.lightboxImg} src={imageSrc} alt={name} />
            <button className={md.lbClose} aria-label="关闭" onClick={() => setZoom(false)}>×</button>
          </div>
        )}
      </>
    );
  }

  // 想预览但文件找不到 / 读失败：显示原始文字（纯文本，不要按钮/图标/"打开"）
  if (wantPreview) {
    return (
      <span className={md.plainLinkText} title={abs}>
        {name}
      </span>
    );
  }

  // 非图片/文本类型（pdf/zip/xlsx...）：保持 pill 按钮（这些本来就不预览）
  return (
    <button type="button" className={md.fileLink} onClick={() => void onOpen()} data-tip={`打开文件：${abs}${parsed.line ? `:${parsed.line}` : ""}`}>
      <span className={md.fileLinkIcon}><FileTypeIcon name={name} size={16} /></span>
      <span className={md.fileLinkName}>{name}</span>
      <span className={md.fileLinkAction}>{opening ? "打开中…" : parsed.line ? `跳转 L${parsed.line}` : "打开"}</span>
    </button>
  );
}

/** 用于渲染"本地文件链接"无交互时的纯标识（仅图标+名，供不需要点击的场合）。 */
function FileLinkLabel({ name }: { name: string }) {
  return (
    <span className={`${md.fileLink} ${md.fileLinkPlain}`}>
      <span className={md.fileLinkIcon}><FileTypeIcon name={name} size={16} /></span>
      <span className={md.fileLinkName}>{name}</span>
    </span>
  );
}

function FolderIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" fill="currentColor" opacity="0.9" />
    </svg>
  );
}


const FileLinkMemo = memo(FileLink);
export { FileLinkMemo as FileLink };

const FileLinkLabelMemo = memo(FileLinkLabel);
export { FileLinkLabelMemo as FileLinkLabel };