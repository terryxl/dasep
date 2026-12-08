/**
 * 本地路径操作（浏览器 / 桌面壳统一入口）—— 产物页「打开」「打开所在目录」的能力层。
 *
 * ## 两条通路（第二条是 2026-11-01 补的兜底）
 *  1. **桌面壳桥**：壳启动时把 `__dasepRevealPath` / `__dasepOpenPath` 挂到 window 上
 *     （Rust `reveal_path` / `open_path`）。模块前端拿不到 `@tauri-apps/api`，只能这么用。
 *  2. **DSH 宿主桥**：`dasep/fs/revealPath` / `dasep/fs/openFileAtLine`（dasep-core 实现，
 *     用 `cmd /c start` 起 Explorer / 编辑器）。
 *
 * 为什么要两条：壳桥只存在于**桌面壳窗口**里；一旦壳的 Rust 命令缺失（旧版 exe）、
 * 或者命令本身报错（路径含空格时 Explorer 的 `/select,` 解析、前台锁定等），
 * 单靠壳桥就是「点了没反应」。宿主桥由 DSH 进程执行，与壳版本无关，能自愈这条链路。
 *
 * 浏览器环境（无壳、无 DSH）两个操作都做不了，返回 `'unavailable'`，调用方给提示，
 * **绝不静默失败**（「点了没反应」是最难查的故障）。
 */
import { createDshRpc } from '@dasep-ai/common'

type PathBridge = (path: string) => Promise<boolean>

function revealBridge(): PathBridge | null {
  const fn = (window as unknown as Record<string, unknown>).__dasepRevealPath
  return typeof fn === 'function' ? (fn as PathBridge) : null
}

function openBridge(): PathBridge | null {
  const fn = (window as unknown as Record<string, unknown>).__dasepOpenPath
  return typeof fn === 'function' ? (fn as PathBridge) : null
}

/** 是否具备「定位/打开本地路径」能力（桌面壳或 DSH 宿主在，浏览器预览为 false）。 */
export function hasLocalPathBridge(): boolean {
  return revealBridge() !== null || openBridge() !== null
}

export type LocalPathResult = 'opened' | 'failed' | 'unavailable'

/** 宿主桥返回体（与 dasep-common 的 RevealPathResult / OpenFileAtLineResult 同形）。 */
interface HostToolResult {
  ok?: boolean
  opened?: boolean
  error?: string
}

/** 宿主桥调用失败的原因（给调用方拼提示用；空串 = 没拿到原因）。 */
let lastHostError = ''

/** 上一次宿主桥的失败原因（`failed` 时调用方可展示）。 */
export function lastLocalPathError(): string {
  return lastHostError
}

/** 走 DSH 宿主桥：`dasep/fs/revealPath` = 资源管理器中定位；`dasep/fs/openFileAtLine` = 打开文件。 */
async function viaHost(kind: 'reveal' | 'open', path: string): Promise<LocalPathResult> {
  lastHostError = ''
  try {
    const rpc = createDshRpc()
    const res = kind === 'reveal'
      ? await rpc.call<HostToolResult>('dasep/fs/revealPath', { args: { path } })
      : await rpc.call<HostToolResult>('dasep/fs/openFileAtLine', { args: { path } })
    if (res.opened === true || res.ok === true) return 'opened'
    lastHostError = res.error ?? ''
    return 'failed'
  } catch (err) {
    // 浏览器预览（没有 DSH 同源后端）会在这里抛网络错 —— 语义就是「这个环境做不到」。
    const msg = err instanceof Error ? err.message : String(err)
    lastHostError = msg
    return 'unavailable'
  }
}

/** 在资源管理器中定位：文件 → 所在目录中选中；目录 → 进入该目录。 */
export async function revealLocalPath(path: string): Promise<LocalPathResult> {
  const shell = revealBridge()
  if (shell !== null) {
    try {
      if (await shell(path)) return 'opened'
    } catch {
      // 掉到宿主桥
    }
  }
  return viaHost('reveal', path)
}

/** 用系统默认程序打开本地文件（双击语义）。 */
export async function openLocalPath(path: string): Promise<LocalPathResult> {
  const shell = openBridge()
  if (shell !== null) {
    try {
      if (await shell(path)) return 'opened'
    } catch {
      // 掉到宿主桥
    }
  }
  return viaHost('open', path)
}

/** 绝对路径拼接（扫描根 + 相对路径）：分隔符随扫描根（Windows 根 → `\`，POSIX 根 → `/`）。 */
export function joinArtifactPath(root: string, rel: string): string {
  const cleanRoot = root.replace(/[\\/]+$/, '')
  const sep = /^([a-zA-Z]:|\\\\)/.test(cleanRoot) || cleanRoot.includes('\\') ? '\\' : '/'
  return `${cleanRoot}${sep}${rel.replace(/\//g, sep)}`
}

/**
 * 列一个本地目录的**直接子项**（目录 + 文件，只一层，不递归）。
 *
 * 走 DSH 宿主桥 `dasep/fs/listLocalDir`（`dasep-desktop/host/dasep-tools.ts` 的
 * LOCAL_METHODS，与 revealPath / openFileAtLine 挂在同一个 `/api/dasep/*` 前缀路由）。
 * 分屏「工作目录」视图用的就是这个能力；历史产物页复用来显示**真实目录**（含空目录，
 * 递归扫文件做不到），2026-12-07。
 *
 * 与 `revealLocalPath` 的区别：这里只读目录、不改系统状态，且**必须显式降级**——
 * 浏览器预览 / 老版本壳没这个本地方法时会抛，返回 ok:false 让调用方回退到
 * 「用 workspaceArtifacts 全量文件在前端聚合目录树」，绝不白屏。
 */
export interface ArtifactDirEntry {
  name: string
  /** 绝对路径。 */
  path: string
  isDir: boolean
  hidden: boolean
  /** 直接子文件数（不含隐藏项；-1 = 目录不可读/未知）。只给 isDir 行填。 */
  childFileCount?: number
  /** 直接子文件夹数（不含隐藏项；-1 = 目录不可读/未知）。只给 isDir 行填。 */
  childDirCount?: number
}

export interface ArtifactDirListing {
  ok: boolean
  path: string
  entries: ArtifactDirEntry[]
  error?: string
}

/** `dasep/fs/listLocalDir` 完整 method（channel `dasep` + 裸方法名）。 */
const LIST_LOCAL_DIR_METHOD = 'dasep/fs/listLocalDir'

export async function listArtifactDir(absDir: string): Promise<ArtifactDirListing> {
  try {
    const rpc = createDshRpc()
    const res = await rpc.call<ArtifactDirListing>(LIST_LOCAL_DIR_METHOD, { args: { path: absDir } })
    if (typeof res?.ok !== 'boolean' || !Array.isArray(res.entries)) {
      return { ok: false, path: absDir, entries: [], error: '宿主返回的目录数据格式不正确' }
    }
    return res
  } catch (err) {
    // 浏览器预览（无 DSH 同源后端）/ 老壳未注册该本地方法 → 降级信号，由调用方兜底。
    return { ok: false, path: absDir, entries: [], error: err instanceof Error ? err.message : String(err) }
  }
}
