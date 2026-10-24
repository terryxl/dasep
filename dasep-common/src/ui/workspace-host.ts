/**
 * WorkspaceHost —— 共享包与宿主之间的「工作空间能力」注入点（宿主注入模式）。
 *
 * 为什么需要：dasep-component 的 useWorkspace 需要访问 DSH RPC（工作空间 / 会话 / 目录）
 * 与宿主级能力（默认工作空间、原生目录选择器）。这些实现属于壳（dasep-desktop 的
 * services/client.ts、store/workspaceStore.ts、lib/nativeFolderPicker.ts），共享包不反向
 * import 壳源码，故由壳在启动时调用 registerWorkspaceHost() 注入真实实现（与日志的
 * initDefaultLogger() 注入 sink 同构）；未注入时 getWorkspaceHost() 返回空数据兜底
 * （不抛错、仅一次性告警），保证共享组件在非壳环境也能渲染不崩。
 *
 * 类型定义（WorkspaceView / DirectoryEntry / DirectoryListing / CurrentWorkspace）与壳
 * 保持一致（来源：dasep-desktop/src/services/client.ts 与 store/workspaceStore.ts），
 * 壳注入的实现必须满足同一形状。
 *
 * 为什么放在 dasep-common（而非 dasep-component）：
 * 壳（dasep-desktop）与各功能模块（dasep-modules/*）前端分别打包，各自引用的
 * dasep-component 可能是独立实例，模块级 host 单例不互通 —— 模块里 getWorkspaceHost()
 * 会落到空数据兜底（表现为「自动化创建弹窗里工作空间列表为空」）。
 * dasep-common 的浏览器子集 dist/ui 被壳 vite alias 到单一文件，壳与模块前端都解析到
 * **同一模块实例**，故把 host 单例放这里即可跨壳/模块共享：壳 registerWorkspaceHost()
 * 注册到这里，模块 getWorkspaceHost() 从这里读到同一个宿主。
 * 本文件为纯 TS（无 React / 无 node 依赖），属于浏览器安全子集。
 */

// ── 类型契约（与壳 client.ts / workspaceStore.ts 形状一致）──────────────────

export interface WorkspaceView {
  workspaceId: string
  path: string
  title: string
  sessionIds: readonly string[]
  createdAt: string
  updatedAt: string
}

/** 目录条目（vendor .../host/directory-picker/src/types.ts 的 DirectoryEntry）。 */
export interface DirectoryEntry {
  /** 行内展示名（文件系统根的那一档面包屑放完整路径）。 */
  name: string
  /** 绝对路径——客户端不要自己拼路径段。 */
  path: string
  /** 宿主平台的隐藏约定（POSIX 上以点开头）；是否展示由客户端决定。 */
  hidden: boolean
}

/** 一层目录列表 + 其祖先链（vendor .../host/directory-picker/src/types.ts 的 DirectoryListing）。 */
export interface DirectoryListing {
  /** 被列出的目录绝对路径。 */
  path: string
  /** 宿主机账户的家目录（面包屑的 Home 锚点）。 */
  home: string
  /** 从文件系统根到当前目录（含）的祖先链，每一档都是可跳转目标。 */
  crumbs: DirectoryEntry[]
  /** 直接子目录，按名称排序（含指向目录的符号链接）。 */
  entries: DirectoryEntry[]
  /** 后端在完整结果上限处截断了 entries（缺失的是名称排序的尾部）。 */
  truncated: boolean
}

/** 当前工作空间（来源：壳 store/workspaceStore.ts 的 CurrentWorkspace）。 */
export interface CurrentWorkspace {
  /** 目录绝对路径（判定工作空间归属用的就是 path）。 */
  readonly path: string
  /** `workspace/create` 返回的 id（仅经我们登记过时才有）。 */
  readonly workspaceId?: string
  /** 项目名（创建项目时用户填的；选中历史项时没有，界面回落到目录名）。 */
  readonly name?: string
}

// ── 纯函数（与壳实现保持一致，供共享组件自身使用）──────────────────────────

/** `@` 引用的工作空间路径键（与壳 services/client.ts 的 workspacePathKey 同实现）。 */
export function workspacePathKey(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 把任意抛出物展开成可序列化字段（含 stack，便于落盘后直接定位；与壳 log.ts 同实现）。 */
export function errorFields(error: unknown, extra?: Record<string, unknown>): Record<string, unknown> {
  const base: Record<string, unknown> =
    error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack }
      : { error: String(error) }
  return extra ? { ...base, ...extra } : base
}

// ── 注入接口 ────────────────────────────────────────────────────────────────

/** 共享组件所需的 DSH RPC 面（壳 client.ts 中同名方法的子集，签名按使用面收窄）。 */
export interface WorkspaceRpc {
  listWorkspaces(): Promise<readonly WorkspaceView[]>
  /** 只消费其中的 workspace 字段（壳返回的会话行是其超集）。 */
  getSessionMeta(sessionId: string): Promise<{ workspace?: string | null } | undefined>
  setSessionWorkspace(sessionId: string, workspace: string | null): Promise<unknown>
  createWorkspace(path: string, title?: string): Promise<WorkspaceView>
  listDirectory(path?: string): Promise<DirectoryListing>
  createDirectory(path: string, name: string): Promise<string>
}

/** 壳在启动时注入的宿主能力（rpc + 默认工作空间 + 原生目录选择）。 */
export interface WorkspaceHost {
  rpc: WorkspaceRpc
  getDefaultWorkspace(): Promise<CurrentWorkspace | null>
  setDefaultWorkspace(value: CurrentWorkspace): Promise<void>
  pickFolderNative(): Promise<string | null | undefined>
  /**
   * 原生多选文件（返回**绝对路径数组**，不读字节）。`undefined` = 环境不具备原生选择能力
   * （调用方应回退到 `<input type="file">`）；空数组 = 用户取消。知识库手动上传据此落盘。
   */
  pickFilesPaths?(): Promise<string[] | undefined>
}

let host: WorkspaceHost | null = null
let warned = false

/** 绑定宿主实现（幂等；壳在应用启动处调用一次，须早于任何组件渲染）。 */
export function registerWorkspaceHost(h: WorkspaceHost): void {
  host = h
}

/**
 * 取宿主实现；未注入时返回空数据兜底并一次性告警——保证共享组件可独立渲染，
 * 但工作空间数据为空（壳环境总会注册，不会走到兜底）。
 */
export function getWorkspaceHost(): WorkspaceHost {
  if (host !== null) return host
  if (!warned) {
    warned = true
    console.warn('[dasep-common] 未调用 registerWorkspaceHost()，工作空间功能使用空数据兜底（仅控制台，无 RPC）')
  }
  return fallbackHost
}

const fallbackHost: WorkspaceHost = {
  rpc: {
    listWorkspaces: async () => [],
    getSessionMeta: async () => undefined,
    setSessionWorkspace: async () => undefined,
    createWorkspace: async () => {
      throw new Error('[dasep-common] WorkspaceHost 未注入：createWorkspace 不可用')
    },
    listDirectory: async () => ({ path: '', home: '', crumbs: [], entries: [], truncated: false }),
    createDirectory: async () => {
      throw new Error('[dasep-common] WorkspaceHost 未注入：createDirectory 不可用')
    },
  },
  getDefaultWorkspace: async () => null,
  setDefaultWorkspace: async () => {},
  pickFolderNative: async () => undefined,
}
