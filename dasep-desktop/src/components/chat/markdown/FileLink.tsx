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

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

/** 文本预览截断：最多多少字符 / 多少行。 */
const TEXT_PREVIEW_MAX_CHARS = 2000;
const TEXT_PREVIEW_MAX_LINES = 40;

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

type PreviewKind = "image" | "md" | "other";
type LoadState = "idle" | "loading" | "ready" | "error" | "tooLarge";

/**
 * 本地文件链接：模型回复 / 用户消息 markdown 里的本地路径 → 折叠卡片。
 * - 仅「图片」与「.md」可预览（默认折叠，点击标题展开）；
 * - 图片：展开后直接显示图片，点击图片即用系统应用打开（无蒙层 / lightbox）；
 * - md：展开后直接显示文件内容（无折叠/展开/打开文件按钮，仅内容）；
 * - 其他类型（pdf/zip/xlsx/pptx/...）：不可预览，仅图标 + 名称 + 打开/打开目录；
 * - 读取失败 / 超限时卡片内展示状态，不污染正文。
 */
function FileLink({ href }: { href: string }) {
  const { currentPath } = useWorkspace();
  const [collapsed, setCollapsed] = useState(true);
  const [file, setFile] = useState<ReadLocalFileResult | null>(null);
  const [state, setState] = useState<LoadState>("idle");
  const [revealed, setRevealed] = useState(false);
  const parsed = useMemo(() => parseLine(href), [href]);
  const abs = useMemo(() => resolvePath(currentPath, parsed.path), [currentPath, parsed.path]);
  const name = basename(parsed.path);
  const ext = useMemo(() => extOf(name), [name]);
  const kind: PreviewKind = useMemo(() => {
    if (IMAGE_EXTS.has(ext)) return "image";
    if (ext === "md" || ext === "markdown") return "md";
    return "other";
  }, [ext]);
  const canPreview = kind === "image" || kind === "md";

  // 仅可预览类型需要拉取内容；其他类型只展示静态卡片，不发 RPC。
  useEffect(() => {
    if (!canPreview) return;
    let alive = true;
    setState("loading");
    setFile(null);
    readLocalCached(abs).then((res) => {
      if (!alive) return;
      setFile(res);
      if (!res.ok) { setState("error"); return; }
      if (res.tooLarge) { setState("tooLarge"); return; }
      setState("ready");
    });
    return () => { alive = false; };
  }, [abs, canPreview]);

  const onReveal = async () => {
    setRevealed(true);
    try {
      await client().revealPath(abs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error("打开所在目录失败", { op: "reveal", where: "chat/markdown/FileLink.tsx#onReveal", fields: { path: abs, error: msg } });
    } finally {
      setRevealed(false);
    }
  };

  /** 系统默认应用打开（不传 line → 后端跳过 VS Code 优先，直接 start）。 */
  const onOpenDefault = async () => {
    try {
      await client().openFileAtLine(abs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error("默认应用打开文件失败", { op: "open-default", where: "chat/markdown/FileLink.tsx#onOpenDefault", fields: { path: abs, error: msg } });
    }
  };

  /** 文本类型：优先尝试带行号打开（VS Code --goto）。 */
  const onOpenText = async () => {
    try {
      await client().openFileAtLine(abs, parsed.line);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error("打开本地文件链接失败", { op: "open", where: "chat/markdown/FileLink.tsx#onOpenText", fields: { path: abs, error: msg } });
    }
  };

  // 派生预览内容
  const imageSrc = kind === "image" && state === "ready" && file?.base64
    ? `data:${file.mime || "image/png"};base64,${file.base64}`
    : null;
  const textPreview = useMemo(() => {
    if (kind !== "md" || state !== "ready" || !file?.base64) return null;
    try {
      return clipText(b64ToUtf8(file.base64));
    } catch {
      return null;
    }
  }, [kind, state, file]);

  // md 展开后只显示内容，不再渲染头部（折叠/展开/打开文件都去掉）。
  const showHeader = !(kind === "md" && !collapsed);
  const showImageBody = kind === "image" && !collapsed;
  const showMdBody = kind === "md" && !collapsed;

  const frontIcon =
    kind === "image" ? <IconImage />
    : kind === "md" ? <IconDoc />
    : <FileTypeIcon name={name} size={16} />;

  return (
    <span className={md.imageFileCard} data-loading={state === "loading" || undefined}>
      {showHeader && (
        <span className={md.ifcTop}>
          {canPreview ? (
            <button
              type="button"
              className={md.ifcTitleBtn}
              onClick={() => setCollapsed((v) => !v)}
              aria-expanded={!collapsed}
              title={name}
            >
              {frontIcon}
              <span className={md.ifcName} title={abs}>{name}</span>
              <Chevron expanded={!collapsed} />
            </button>
          ) : (
            <span className={md.ifcTitleStatic} title={name}>
              {frontIcon}
              <span className={md.ifcName} title={abs}>{name}</span>
            </span>
          )}
          {/* 打开文件（图标），紧挨「打开所在目录」左侧 */}
          <button
            type="button"
            className={md.ifcOpenBtn}
            onClick={() => void (kind === "md" ? onOpenText() : onOpenDefault())}
            disabled={state === "loading"}
            title={kind === "md" ? "打开文件" : "打开文件"}
            aria-label="打开文件"
          >
            <IconOpen />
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
      )}

      {showImageBody && (
        <span className={md.ifcBody}>
          {state === "loading" && <span className={md.ifcStatus}>加载中…</span>}
          {state === "error" && (
            <span className={md.ifcStatus} title={file?.error ?? ""}>
              读取失败{file?.error ? `（${file.error.slice(0, 60)}）` : ""}
            </span>
          )}
          {state === "tooLarge" && <span className={md.ifcStatus}>文件过大，请点击「打开文件」</span>}
          {state === "ready" && imageSrc && (
            <img
              className={md.ifcImg}
              src={imageSrc}
              alt={name}
              loading="lazy"
              decoding="async"
              onClick={(e) => { e.stopPropagation(); void onOpenDefault(); }}
            />
          )}
          {state === "ready" && !imageSrc && (
            <span className={md.ifcStatus}>暂无可预览内容</span>
          )}
        </span>
      )}

      {showMdBody && (
        <span className={md.ifcBody}>
          {state === "loading" && <span className={md.ifcStatus}>加载中…</span>}
          {state === "error" && (
            <span className={md.ifcStatus} title={file?.error ?? ""}>
              读取失败{file?.error ? `（${file.error.slice(0, 60)}）` : ""}
            </span>
          )}
          {state === "tooLarge" && <span className={md.ifcStatus}>文件过大，请点击「打开文件」</span>}
          {state === "ready" && textPreview && (
            <div className={md.ifcTextWrap}>
              <pre className={md.ifcText}>
                {textPreview.text}
                {textPreview.truncated ? "\n…" : ""}
              </pre>
            </div>
          )}
          {state === "ready" && !textPreview && (
            <span className={md.ifcStatus}>暂无可预览内容</span>
          )}
        </span>
      )}
    </span>
  );
}

/** 图片专用图标。 */
function IconImage({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <rect x="3" y="5" width="18" height="14" rx="2.5" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="8.5" cy="10" r="1.7" fill="currentColor" />
      <path d="M4 17l4.5-4.5a1.5 1.5 0 0 1 2.1 0L15 16l1.9-1.9a1.5 1.5 0 0 1 2.1 0L21 16.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** 文档 / .md 专用图标。 */
function IconDoc({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M13 3v5h5" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M8.5 12.5h7M8.5 15.5h7M8.5 9h2.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/** 打开文件（外部启动）图标。 */
function IconOpen({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M14 4h6v6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M20 4l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** 标题行折叠箭头。 */
function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg
      className={md.ifcChevron}
      data-expanded={expanded || undefined}
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      aria-hidden
    >
      <path d="M3 1.5L7 5L3 8.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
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
