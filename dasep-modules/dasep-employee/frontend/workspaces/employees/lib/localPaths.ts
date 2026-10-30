/**
 * 本地路径操作（浏览器 / 桌面壳统一入口）——产物页「打开」「打开所在目录」的能力层。
 *
 * 桥：壳在启动时把 `window.__dasepRevealPath(path)`（资源管理器定位，Rust reveal_path）
 * 与 `window.__dasepOpenPath(path)`（系统默认程序打开，Rust open_path）挂出来。
 * 模块前端拿不到 `@tauri-apps/api`（独立构建），与 `openExternal.ts` 同一条约定。
 *
 * 浏览器环境（无桥）：两个操作都做不了（网页没有权限碰本地文件管理器），返回
 * `'unavailable'`，调用方给按钮置灰或提示，**绝不静默失败**。
 */

type PathBridge = (path: string) => Promise<boolean>;

function revealBridge(): PathBridge | null {
  const fn = (window as unknown as Record<string, unknown>).__dasepRevealPath;
  return typeof fn === 'function' ? (fn as PathBridge) : null;
}

function openBridge(): PathBridge | null {
  const fn = (window as unknown as Record<string, unknown>).__dasepOpenPath;
  return typeof fn === 'function' ? (fn as PathBridge) : null;
}

/** 是否具备「定位/打开本地路径」能力（桌面壳里为 true；纯浏览器 false）。 */
export function hasLocalPathBridge(): boolean {
  return revealBridge() !== null || openBridge() !== null;
}

export type LocalPathResult = 'opened' | 'failed' | 'unavailable';

/** 在资源管理器中定位：文件 → 所在目录中选中；目录 → 进入该目录。 */
export async function revealLocalPath(path: string): Promise<LocalPathResult> {
  const viaShell = revealBridge();
  if (viaShell === null) return 'unavailable';
  try {
    return (await viaShell(path)) ? 'opened' : 'failed';
  } catch {
    return 'failed';
  }
}

/** 用系统默认程序打开本地文件（双击语义）。 */
export async function openLocalPath(path: string): Promise<LocalPathResult> {
  const viaShell = openBridge();
  if (viaShell === null) return 'unavailable';
  try {
    return (await viaShell(path)) ? 'opened' : 'failed';
  } catch {
    return 'failed';
  }
}

/** 绝对路径拼接（扫描根 + 相对路径）：分隔符随扫描根（Windows 根 → `\`，POSIX 根 → `/`）。 */
export function joinArtifactPath(root: string, rel: string): string {
  const cleanRoot = root.replace(/[\\/]+$/, '');
  const sep = /^([a-zA-Z]:|\\\\)/.test(cleanRoot) || cleanRoot.includes('\\') ? '\\' : '/';
  return `${cleanRoot}${sep}${rel.replace(/\//g, sep)}`;
}
