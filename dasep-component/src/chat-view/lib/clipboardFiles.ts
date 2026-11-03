/**
 * clipboardFiles —— 从「粘贴（Ctrl+V）」的剪贴板里提取文件（截图 / 复制的图片 / 复制的文件）。
 *
 * 纯函数、无 React、无副作用（仅按需重建 `File` 以换成可读文件名）→ 便于复用与单测。
 * 与 `lib/nativeFilePicker.ts` 同层：都只负责「把外部来源变成 `File`」，不碰附件状态 ——
 * 附件状态由 `hooks/useChatAttachments` 持有，粘贴事件的挂载由 `hooks/useComposerPaste` 负责。
 *
 * 能拿到的三种形态（按优先级）：
 *  ① `items[].kind === "file"` —— 截图 / 网页「复制图片」走这里（Chromium 把剪贴板图片暴露成 file 条目）；
 *  ② `files[]` —— 某些来源只在 files 里给（items 为空）；
 *  ③ `text/uri-list` 里的 `file://` 路径 —— 只拿到路径、读不了字节，交调用方用壳命令读（浏览器环境忽略）。
 */

import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'

const log = getDefaultLogger('dasep-ui.clipboard-files')

/** 提取结果：能直接进附件管线的文件 + 只有路径的本地文件（需壳命令读字节）。 */
export interface ClipboardFiles {
  /** 已带名字与 MIME 的 `File`，可直接交给 `useChatAttachments.addFiles`。 */
  readonly files: File[];
  /** 剪贴板以 `file://` URI 给出的本地绝对路径（浏览器环境读不了，仅桌面壳可用）。 */
  readonly filePaths: string[];
}

const NONE: ClipboardFiles = { files: [], filePaths: [] };

/**
 * File 去重指纹：`name + size + type`。
 * **刻意不含 `lastModified`** —— 同一次粘贴里 `items` / `files` 两侧的时间戳会有毫秒级抖动
 * （实测同一张图 362 vs 360），带上就会把一张图判成两个。
 */
function fileFingerprint(f: File): string {
  return `${f.name}\u0000${f.size}\u0000${f.type}`;
}

/** 从粘贴事件的剪贴板数据里提取文件；一个文件都没有时返回空结果（调用方据此放行普通文本粘贴）。 */
export function extractClipboardFiles(dt: DataTransfer | null): ClipboardFiles {
  if (dt === null) return NONE;
  const files: File[] = [];
  // 去重不能按 File 对象身份、也不能带 `lastModified`：同一张剪贴板图片常被暴露成
  // **两个不同的 File 对象**，且两侧的时间戳会差几毫秒（实测 362 vs 360），
  // 用 `name+size+type` 做指纹最稳（真不同文件在大小或类型上必然不同）。
  const seen = new Set<string>();
  const push = (f: File | null) => {
    if (f === null) return;
    const sig = fileFingerprint(f);
    if (seen.has(sig)) return;
    seen.add(sig);
    files.push(f);
  };

  // ① items：截图 /「复制图片」的主路径。
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind !== "file") continue;
    push(item.getAsFile());
  }
  // ② files：兜底（部分来源在 items 里不给，只在 files 里给）。
  for (const f of Array.from(dt.files ?? [])) {
    push(f);
  }
  if (files.length > 0) {
    const named = nameFiles(files);
    log.info('从剪贴板提取到文件', {
      op: 'paste',
      where: 'lib/clipboardFiles.ts#extractClipboardFiles',
      fields: { fileCount: named.length, names: sanitizeValue(named.map((f) => f.name)) },
    });
    return { files: named, filePaths: [] };
  }
  // ③ uri-list：只有路径（非 file: 协议一律忽略，避免把普通链接当文件）。
  const paths = readUriList(dt);
  if (paths.length > 0) {
    log.info('从剪贴板提取到本地文件路径', {
      op: 'paste',
      where: 'lib/clipboardFiles.ts#extractClipboardFiles',
      fields: { pathCount: paths.length, paths: sanitizeValue(paths) },
    });
    return { files: [], filePaths: paths };
  }
  return NONE;
}

/** MIME → 扩展名（仅用于给「匿名文件」起名；未命中回退文件自带后缀或 bin）。 */
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
  "application/zip": "zip",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "video/mp4": "mp4",
};

/**
 * 剪贴板里的图片在 Chromium 里统一叫 `image.png`（重名、无信息量，粘贴多张更分不清）。
 * 这里只给**匿名**文件换成带时间戳的可读名（图片 `screenshot-*`、其余 `pasted-file-*`），
 * 真实文件名（从资源管理器复制）一律原样保留。
 */
function nameFiles(files: readonly File[]): File[] {
  const stamp = timestamp();
  return files.map((f, i) => {
    if (!isAnonymousName(f.name)) return f;
    const ext = EXT_BY_MIME[f.type] ?? extOf(f.name) ?? (f.type.startsWith("image/") ? "png" : "bin");
    const kind = f.type.startsWith("image/") ? "screenshot" : "pasted-file";
    return new File([f], `${kind}-${stamp}-${i + 1}.${ext}`, {
      type: f.type,
      lastModified: f.lastModified,
    });
  });
}

/** 是否是「没有信息量」的名字（空 / image.png / blob URL）。 */
function isAnonymousName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === "" || n === "image.png" || n === "image.jpg" || n === "blob" || n.startsWith("blob:");
}

/** `20261014-210830`：粘贴时间戳（同一次粘贴多张时靠序号区分，不用毫秒）。 */
function timestamp(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  );
}

/** 取文件名的后缀（无后缀返回 undefined）。 */
function extOf(name: string): string | undefined {
  const i = name.lastIndexOf(".");
  return i > 0 && i < name.length - 1 ? name.slice(i + 1).toLowerCase() : undefined;
}

/**
 * 读 `text/uri-list`（RFC 2483：每行一个 URI，`#` 起注释）并筛出**本地文件路径**。
 * 资源管理器「复制」在部分 WebView 里只把文件给成 `file://` URI；能否读字节由调用方决定。
 */
function readUriList(dt: DataTransfer): string[] {
  let raw = "";
  try {
    raw = dt.getData("text/uri-list");
  } catch {
    return []; // 某些浏览器在无权限时抛错，按「没有」处理
  }
  if (raw === "") return [];
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const uri = line.trim();
    if (uri === "" || uri.startsWith("#")) continue;
    const path = localPathFromUri(uri);
    if (path !== null) out.push(path);
  }
  return out;
}

/**
 * `file:///C:/a/b.txt` / `file:///home/u/b.txt` / `file://server/share/x` → 本地路径；
 * 非 `file:` 协议返回 `null`。
 */
export function localPathFromUri(uri: string): string | null {
  if (!/^file:\/\//i.test(uri)) return null;
  const rest = uri.slice("file://".length);
  const slash = rest.indexOf("/");
  if (slash === -1) return null;
  const host = rest.slice(0, slash);
  const decoded = safeDecode(rest.slice(slash));
  // UNC：file://server/share/x → \\server\share\x
  if (host !== "" && host.toLowerCase() !== "localhost") {
    return `\\\\${host}${decoded.replace(/\//g, "\\")}`;
  }
  // Windows 盘符：/C:/... → C:/...（保留正斜杠，Node / 壳命令都认）
  return /^\/[a-zA-Z]:/.test(decoded) ? decoded.slice(1) : decoded;
}

/** decodeURIComponent 的容错版（路径含 `%` 之类非法转义时原样返回）。 */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
