import { memo } from "react";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import md from "./markdown.module.scss";
// 文件类型图标与图片扩展名清单抽到了 fileIcons（输入框的附件 chip 同用一套，别再各画一份）；
// 「打开文件 / 打开所在文件夹」两枚动作图标也收在那里 —— 回复卡片与用户消息附件 chip 同源。
import { fileFrontIcon, IconFolderOpen, IconOpenFile, IMAGE_EXTS } from "./fileIcons";
// 「打开文件 / 打开所在目录」的实际动作（RPC + 日志）与用户消息侧附件 chip 共用同一份实现
import { chatRpc, openLocalFile, revealLocalPath } from "./fileActions";
import { useWorkspace } from "@dasep-ai/component"
import { getDefaultLogger, type ReadLocalFileResult } from '@dasep-ai/common'
// 桌面版本地方法契约（src 内；type-only）。statLocalFile 只属于桌面版，不进 dasep-common。
import type { StatLocalFileResult } from "../../../services/stat-local-file.ts";

const log = getDefaultLogger("dasep-ui.chat-file-link");

/** 模块级缓存：同一路径不重复发 RPC（缩略图 / 文本 base64 可能较大）。 */
const readCache = new Map<string, ReadLocalFileResult>();
const READ_INFLIGHT = new Map<string, Promise<ReadLocalFileResult>>();

/** stat 级复核的在途去重（同一挂载风暴只发一次）。 */
const STAT_INFLIGHT = new Map<string, Promise<StatLocalFileResult>>();

/**
 * stat 级存在性复核（stat 便宜、不读内容）。成功结果**不缓存**：文件随时可能被
 * 删 / 移动（本会话里模型删掉刚预览过的文件是常规操作），每次挂载都要重新探。
 */
function statLocalFresh(abs: string): Promise<StatLocalFileResult> {
  const inflight = STAT_INFLIGHT.get(abs);
  if (inflight) return inflight;
  const p = chatRpc()
    .statLocalFile(abs)
    .catch((e) => {
      log.warn("stat 本地文件失败", {
        op: "stat",
        where: "chat/markdown/FileLink.tsx#statLocalFresh",
        fields: { path: abs, error: e instanceof Error ? e.message : String(e) },
      });
      return { ok: false, path: abs, exists: false, size: 0, mtimeMs: 0, error: String(e) } satisfies StatLocalFileResult;
    })
    .finally(() => STAT_INFLIGHT.delete(abs));
  STAT_INFLIGHT.set(abs, p);
  return p;
}

async function readLocalCached(abs: string): Promise<ReadLocalFileResult> {
  const hit = readCache.get(abs);
  if (hit) {
    // ★ 缓存命中 ≠ 文件还在（2026-10-19 修）：文件可能在缓存有效期内被删 / 移动
    //   （典型：模型刚把用户预览过的文件删了，回复里再提同一路径 → 命中旧缓存出卡片）。
    //   挂载命中时用 stat 级 RPC 复核一次存在性，没了就淘汰缓存并按"读失败"处理，
    //   卡片照承诺回退纯文本 —— 「不存在的文件绝不出卡片」优先于缓存省的那点流量。
    const st = await statLocalFresh(abs);
    if (!st.ok || !st.exists) {
      readCache.delete(abs);
      return { ok: false, path: abs, name: "", size: 0, mtimeMs: 0, mime: "", error: st.error || "文件不存在" };
    }
    return hit;
  }
  const inflight = READ_INFLIGHT.get(abs);
  if (inflight) return inflight;
  const p = chatRpc()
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
 * - 仅「图片」与「.md」可预览（默认折叠，点击标题展开/收起）；
 * - 图片：展开后直接显示图片，点击图片即用系统应用打开（无蒙层 / lightbox）；
 * - md：展开后显示文本内容，标题仍可点击收起，保留「打开文件」与「打开所在目录」；
 * - 其他类型（pdf/zip/xlsx/pptx/...）：不可预览，仅图标 + 名称 + 打开/打开目录；
 * - ★ **先探存在再渲染**（所有类型）：读不到（不存在/不是文件）一律回退纯文本路径，
 *   不存在的文件绝不出卡片 —— 模型会幻觉出不存在的路径，卡片必须是「文件真在」的承诺；
 * - 读取失败 / 超限时卡片内展示状态，不污染正文。
 */
function FileLink({ href }: { href: string }) {
  const { currentPath } = useWorkspace();
  const [collapsed, setCollapsed] = useState(true);
  const [file, setFile] = useState<ReadLocalFileResult | null>(null);
  const [state, setState] = useState<LoadState>("idle");
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [zoom, setZoom] = useState(false);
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

  // ★ 所有类型都要先探一次文件（2026-10-17 修）：以前 other 类型（txt/pdf/zip/...）不发 RPC、
  //   直接渲染卡片 —— 模型提到一个不存在的路径也会变成可点击卡片，点「打开」必然失败。
  //   现在一律 readLocalFile：ok=false（不存在/不是文件/读失败）→ 整卡回退成纯文本路径；
  //   ok=true 才显示卡片（other 类型后端不回 base64，成本只是一次 stat 级 RPC + 结果缓存）。
  useEffect(() => {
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
  }, [abs]);

  /** 在文件管理器里打开所在目录（动作实现与用户消息侧附件 chip 共用，见 fileActions）。 */
  const onReveal = async () => {
    setRevealed(true);
    try {
      await revealLocalPath(abs, "chat/markdown/FileLink.tsx#onReveal");
    } finally {
      setRevealed(false);
    }
  };

  /**
   * 先问「宿主能不能在应用内分屏打开」（聊天页挂的钩子：`__dasepOpenFileInSplit`）。
   * 分屏接管 → 返回 true，调用方就不再走系统默认程序；
   * 没有钩子（模块前端 / 其它页面）或抛错 → false，退回原来的打开方式。
   */
  const tryOpenInSplit = (line: number | undefined): boolean => {
    const hook = (
      window as unknown as { __dasepOpenFileInSplit?: (r: { path: string; line?: number }) => boolean }
    ).__dasepOpenFileInSplit;
    if (typeof hook !== "function") return false;
    try {
      return hook({ path: abs, line }) === true;
    } catch {
      return false;
    }
  };

  /** 系统默认应用打开（不传 line → 后端跳过 VS Code 优先，直接 start）。 */
  const onOpenDefault = async () => {
    if (tryOpenInSplit(undefined)) return;
    await openLocalFile(abs, undefined, "chat/markdown/FileLink.tsx#onOpenDefault");
  };

  /** 文本类型：优先尝试带行号打开（VS Code --goto）。 */
  const onOpenText = async () => {
    if (tryOpenInSplit(parsed.line)) return;
    await openLocalFile(abs, parsed.line, "chat/markdown/FileLink.tsx#onOpenText");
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

  // 放大用：完整（不截断）文本。仅在 md 已就绪时计算。
  const fullText = useMemo(() => {
    if (kind !== "md" || state !== "ready" || !file?.base64) return "";
    try {
      return b64ToUtf8(file.base64);
    } catch {
      return "";
    }
  }, [kind, state, file]);

  const onCopy = async () => {
    const text = fullText || textPreview?.text || "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error("复制 md 内容失败", { op: "copy", where: "chat/markdown/FileLink.tsx#onCopy", fields: { path: abs, error: msg } });
    }
  };

  const frontIcon = fileFrontIcon(name);

  // 文件不存在 / 不是文件 / 读取失败：任何类型都直接回退为普通字符串，不显示卡片
  // （★ 不再限定 canPreview —— other 类型此前漏检，不存在的路径也会渲染成卡片）。
  if (state === "error") {
    return <span>{parsed.path}</span>;
  }

  return (
    <span className={md.imageFileCard} data-loading={state === "loading" || undefined}>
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

        {/* 打开文件（图标）与「打开所在目录」紧挨成一组 */}
        <span className={md.ifcActions}>
          <button
            type="button"
            className={md.ifcOpenBtn}
            onClick={() => void (kind === "md" ? onOpenText() : onOpenDefault())}
            disabled={state === "loading"}
            title="打开文件"
            aria-label="打开文件"
          >
            <IconOpenFile size={15} />
          </button>
          <button
            type="button"
            className={md.ifcDir}
            onClick={() => void onReveal()}
            disabled={revealed}
            title={`打开所在目录：${abs}`}
            aria-label="打开所在目录"
          >
            <IconFolderOpen size={15} />
          </button>
        </span>
      </span>

      {kind === "image" && !collapsed && (
        <span className={md.ifcBody}>
          {state === "loading" && <span className={md.ifcStatus}>加载中…</span>}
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

      {kind === "md" && !collapsed && (
        <span className={md.ifcBody}>
          {state === "loading" && <span className={md.ifcStatus}>加载中…</span>}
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
          {state === "ready" && fullText && (
            <span className={md.ifcMdBar}>
              <button
                type="button"
                className={md.ifcMdActionBtn}
                onClick={(e) => { e.stopPropagation(); void onCopy(); }}
                disabled={!fullText}
                title={copied ? "已复制" : "复制"}
                aria-label="复制"
              >
                <IconCopy />
              </button>
              <button
                type="button"
                className={md.ifcMdActionBtn}
                onClick={(e) => { e.stopPropagation(); setZoom(true); }}
                disabled={!fullText}
                title="放大"
                aria-label="放大"
              >
                <IconExpand />
              </button>
            </span>
          )}
        </span>
      )}

      {zoom && fullText && createPortal(
        <div
          className={md.ifcZoomMask}
          onClick={(e) => { e.stopPropagation(); setZoom(false); }}
        >
          <div className={md.ifcZoomPanel} onClick={(e) => e.stopPropagation()}>
            <div className={md.ifcZoomHead}>
              <span className={md.ifcZoomName} title={abs}>{name}</span>
              <span className={md.ifcZoomActions}>
                <button
                  type="button"
                  className={md.ifcZoomCopyBtn}
                  onClick={() => void onCopy()}
                  disabled={!fullText}
                  title={copied ? "已复制" : "复制"}
                  aria-label="复制"
                >
                  <IconCopy size={15} />
                </button>
                <button
                  type="button"
                  className={md.ifcZoomClose}
                  onClick={() => setZoom(false)}
                  aria-label="关闭"
                  title="关闭"
                >
                  ✕
                </button>
              </span>
            </div>
            <pre className={md.ifcZoomText}>{fullText}</pre>
          </div>
        </div>,
        document.body,
      )}
    </span>
  );
}

/** 复制图标。 */
function IconCopy({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <rect x="7" y="7" width="13" height="13" rx="2" stroke="currentColor" strokeWidth="1.8" />
      <path d="M17 4H4v13" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** 放大/全屏图标。 */
function IconExpand({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M15 3h6v6M21 3l-8 8M9 21H3v-6M3 21l8-8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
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

const FileLinkMemo = memo(FileLink);
export { FileLinkMemo as FileLink };
