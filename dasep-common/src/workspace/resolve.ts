/**
 * 工作目录四级链的纯解析（无 I/O，host 前端浏览器安全）。
 *
 * 优先级（用户约定，host 与所有模块共用）：
 *   ① 聊天窗口设置的工作空间（会话级）→ <工作空间>/<模块名>
 *   ② 设置·默认工作空间 → <默认>/<模块名>
 *   ③ plugin.manifest.yml 顶层 workplace（绝对路径，直接用；仅模块有）
 *   ④ 程序安装根 /<模块名>
 *
 * 纯字符串拼接、不依赖 node:*，可同时被 browser / node 入口导出；
 * host 前端传前端已有的 currentPath / defaultWorkspace / installRoot 即可，
 * 不需要读文件（读文件的能力在 node.ts）。
 */
export interface ResolveWorkDirValue {
  /** ① 会话级聊天工作空间。 */
  workDir?: string
  /** ② 默认工作空间路径（node 端读 config.yml；host 前端从 useWorkspace 拿）。 */
  defaultWorkspace?: string
  /** ③ manifest 顶层 workplace 绝对路径（仅模块）。 */
  manifestWorkplace?: string
  /** 模块名，用作子目录名；host / 非模块传空则不加子目录。 */
  moduleName?: string
  /** ④ 程序安装根。 */
  installRoot?: string
}

function joinRel(base: string | undefined, sub?: string): string {
  if (!base) return ''
  if (!sub) return base
  const sep = /\\/.test(base) ? '\\' : '/'
  return base.replace(/[\\/]+$/, '') + sep + sub
}

/** 纯解析：四级优先级，无 I/O。 */
export function resolveWorkDirValue(v: ResolveWorkDirValue): string {
  const { workDir, defaultWorkspace, manifestWorkplace, moduleName, installRoot } = v
  // ① 聊天工作空间 → <工作空间>/<模块名>
  if (workDir) return joinRel(workDir, moduleName)
  // ② 默认工作空间 → <默认>/<模块名>
  if (defaultWorkspace) return joinRel(defaultWorkspace, moduleName)
  // ③ manifest workplace（仅模块）
  if (manifestWorkplace) return manifestWorkplace
  // ④ 安装根 → <安装根>/<模块名>
  return joinRel(installRoot, moduleName)
}

/**
 * 「设置·默认工作空间」未配置（config 为空）时的跨平台兜底目录。
 *
 * - Windows：`E:\dasepWorkSpace`（用户约定的固定盘根）；
 * - macOS / Linux：`<home>/dasepWorkSpace`（家目录下，无固定盘符）。
 *
 * 纯函数：平台与家目录由调用方注入（browser 端拿不到 process.platform / os.homedir），
 * 保持本文件 browser/node 同构、零 runtime 依赖。
 *
 * @param platform `process.platform`（'win32' / 'darwin' / 'linux' …）
 * @param homeDir  用户家目录（Windows 上形如 C:\Users\x，POSIX 上 /home/x）
 */
export function defaultWorkspaceFallback(platform: string, homeDir: string): string {
  if (platform === 'win32') return 'E:\\dasepWorkSpace'
  const home = (homeDir || '').replace(/[\\/]+$/, '')
  return home ? `${home}/dasepWorkSpace` : '/dasepWorkSpace'
}
