/**
 * 工作空间宿主单例的**转发层**。
 *
 * 单例本体（registerWorkspaceHost / getWorkspaceHost + 全部类型 + 纯函数）已上移到
 * dasep-common 浏览器子集（dist/ui 经壳 vite alias 收敛为单一 URL），使壳与各功能模块
 * 前端共享**同一份 host 单例** —— 避免模块独立打包时各自引用的 dasep-component 实例
 * 造成 getWorkspaceHost() 落到空数据兜底（工作空间列表读不到）。
 *
 * 本文件仅做精确 re-export，保持 dasep-component 既有 import 面（../hooks/workspaceHost.ts）
 * 不变；壳 registerWorkspaceHost() / 模块 getWorkspaceHost() 最终都落到 common 的同一单例。
 */
export {
  registerWorkspaceHost,
  getWorkspaceHost,
  workspacePathKey,
  errorFields,
} from '@dasep-ai/common'
export type {
  WorkspaceHost,
  WorkspaceRpc,
  WorkspaceView,
  DirectoryEntry,
  DirectoryListing,
  CurrentWorkspace,
} from '@dasep-ai/common'
