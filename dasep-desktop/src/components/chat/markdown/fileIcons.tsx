/**
 * 文件类型的**线性图标** —— 与模型回复里本地文件卡片（FileLink）同一套：
 * 按扩展名挑最合适的一枚（图片 / 文档 / PDF / 表格 / 压缩包 / 代码 / 通用文件）。
 *
 * 为什么单独一个模块：聊天输入框的「待发送附件」chip（ComposerAttachments）也要用
 * 同一套图标 —— 用户指名要「markdown 那个地方」的图标，两处必须**同源**，别各画一份。
 * （注意与 `FileTypeIcon`（色块 + 短标签）是两套东西；回复区的 AttachmentCard 用的
 * 是色块版，这里抽的是 FileLink 用的线性版。）
 *
 * 颜色走 `currentColor`（随所在容器的文字色），线宽 1.5~1.8，默认 16px。
 *
 * @module components/chat/markdown/fileIcons
 */

/** 图片扩展名（与后端 IMAGE_EXTS 对齐；FileLink 的预览判定也用它）。 */
export const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg"]);

/** 按扩展名挑最合适的文件类型图标。 */
export function fileFrontIcon(name: string, size = 16) {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (IMAGE_EXTS.has(ext)) return <IconImage size={size} />;
  if (ext === "md" || ext === "markdown") return <IconDoc size={size} />;
  if (ext === "pdf") return <IconPdf size={size} />;
  if (["xls", "xlsx", "csv"].includes(ext)) return <IconSheet size={size} />;
  if (["zip", "rar", "7z", "tar", "gz", "bz2"].includes(ext)) return <IconZip size={size} />;
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc", "css", "scss", "sass", "less", "html", "htm", "py", "go", "rs", "java", "kt", "swift", "c", "cpp", "h", "hpp", "cs", "sh", "sql", "yml", "yaml", "toml"].includes(ext)) {
    return <IconCode size={size} />;
  }
  if (["doc", "docx", "txt", "rtf", "wps", "log", "ini", "conf", "xml"].includes(ext)) return <IconDoc size={size} />;
  // 其余类型（含无扩展名、`.url` 这类）统一用「文档」图标 —— 与 `.txt` 同一枚，
  // 比光秃秃的通用文件轮廓更好认（用户口径：那些之外的就用 txt 那个）。
  return <IconDoc size={size} />;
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

/** PDF 专用图标。 */
function IconPdf({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M13 3v5h5" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M8.5 13h2M8.5 16h3.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/** 表格（xlsx/csv）专用图标。 */
function IconSheet({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <rect x="4" y="4" width="16" height="16" rx="2" stroke="currentColor" strokeWidth="1.7" />
      <path d="M4 9.3h16M4 14.6h16M9.3 4v16M14.6 4v16" stroke="currentColor" strokeWidth="1.15" />
    </svg>
  );
}

/** 压缩包（zip/rar/7z...）专用图标。 */
function IconZip({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M4.5 7.5l7.5-3 7.5 3v9l-7.5 3-7.5-3V7.5Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M4.5 7.5l7.5 3 7.5-3M12 10.5V19.5" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

/** 代码 / 脚本（ts/js/py/json...）专用图标。 */
function IconCode({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M9 8l-4 4 4 4M15 8l4 4-4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/* ============ 文件动作图标（打开文件 / 打开所在文件夹） ============
   回复里的文件卡片（FileLink）与用户消息附件 chip 的悬停蒙层是同一套动作，
   图标也收在这里，两边同源。 */

/** 「打开文件」（交给系统默认应用）图标。 */
export function IconOpenFile({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M14 4h6v6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M20 4l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** 「打开所在文件夹」图标。 */
export function IconFolderOpen({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" fill="currentColor" opacity="0.9" />
    </svg>
  );
}
