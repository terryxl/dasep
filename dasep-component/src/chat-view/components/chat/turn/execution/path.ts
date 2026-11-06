/**
 * 执行块「工具目标路径」规范化（纯函数，零依赖）。
 *
 * 对齐 DSH `workspace-path/src/index.ts#resolveWorkspacePath` 的语义：绝对路径原样保留，
 * 相对路径交给调用方按会话 cwd 解析；dasep 前端拿不到 cwd，所以这里只负责**识别 +
 * 清洗 + 行号剥离**，把完整绝对路径交给 `__dasepOpenFileInSplit` → `readLocalFile`。
 *
 * 真机反馈里 `D:\...` 这类 Windows 盘符绝对路径来自命令输出 / 工具参数，之前有两处问题：
 *  1. 摘要显示把反斜杠全换成正斜杠，跟实际路径不一致，且超长会把行宽撑破；
 *  2. 带 `:12` / `#L12` 行号、被引号包住的路径直接送去分屏 → `readLocalFile` 报「文件不存在」。
 * 这里统一清洗，显示另给一个短版本；打开分屏永远用完整原始绝对路径。
 */
export interface PathTarget {
  /** 清洗后的完整路径（Windows 盘符 / UNC 保留原生反斜杠）。 */
  readonly path: string;
  /** 从 `#L12` / `:12:3` 剥出来的 1-based 行号。 */
  readonly line: number | null;
}

/** `D:\` / `E:/` 这类 Windows 盘符绝对路径。 */
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

export function isWindowsAbsolute(path: string): boolean {
  return WINDOWS_DRIVE.test(path) || path.startsWith("\\\\");
}

/** 剥掉行号后缀：`foo.ts:12`、`foo.ts:12:3`、`foo.ts#L24`。 */
function splitLineSuffix(raw: string): PathTarget {
  const m = /(?:#L|:)(\d+)(?::\d+)?\s*$/i.exec(raw);
  if (m === null || m[1] === undefined) return { path: raw, line: null };
  const n = Number(m[1]);
  return {
    path: raw.slice(0, m.index),
    line: Number.isFinite(n) && n > 0 ? Math.floor(n) : null,
  };
}

/**
 * 清洗工具参数里的路径字段。返回 null = 不是本地文件（链接 / data URI / 空）。
 * 盘符绝对路径与 UNC 只统一分隔符，不做相对化、不改盘符大小写。
 */
export function normalizeToolPath(rawValue: string): PathTarget | null {
  let raw = rawValue.trim().replace(/^["'`]+/g, "").replace(/["'`]+$/g, "").trim();
  if (raw === "" || /^(?:https?:|data:|file:\/\/)/i.test(raw)) return null;
  const split = splitLineSuffix(raw);
  raw = split.path.trim();
  if (raw === "" || /^(?:https?:|data:|file:\/\/)/i.test(raw)) return null;
  if (isWindowsAbsolute(raw)) raw = raw.replace(/\//g, "\\");
  return { path: raw, line: split.line };
}

/**
 * 折叠摘要里的短路径：`C:\Users\<user>\...` → `~\...`；
 * 其它盘符绝对路径层级太深时压成 `D:\…\父目录\文件名`，避免撑破行宽。
 * 只影响显示，打开分屏仍用 `normalizeToolPath` 的完整路径。
 */
export function shortDisplayPath(path: string): string {
  const flat = path.replace(/\\/g, "/");
  const home = /^(?:[A-Za-z]:\/Users\/[^/]+|\/home\/[^/]+|~)(?=\/|$)/.exec(flat);
  if (home !== null) return `~${flat.slice(home[0].length)}`;
  if (WINDOWS_DRIVE.test(path)) {
    const parts = path.split(/[\\/]/).filter((p) => p !== "");
    if (parts.length > 4 && parts[0] !== undefined) {
      return `${parts[0]}\\…\\${parts.slice(-2).join("\\")}`;
    }
    return path;
  }
  return path;
}
