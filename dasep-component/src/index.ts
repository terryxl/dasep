/**
 * dasep-component —— 壳与插件共享的纯前端 UI 包统一出口。
 *
 * 壳（dasep-desktop）与各模块/插件通过 `import { ... } from 'dasep-component'`
 * （或其包子路径）引用以下共享资源：图标库、通用弹层（Overlay / ConfirmDialog）、
 * 锚点弹出层 hook、以及工作空间状态 hook 与宿主注入接口（见 hooks/workspaceHost.ts）。
 */

// ── 图标库（全部导出：ICONS 映射 + 每个 Icon* 组件 + Svg 封装） ──
export * from './components/icons.tsx'

// ── 通用弹层 ──
export { default as ConfirmDialog } from './components/ConfirmDialog.tsx'
export { default as Overlay, OVERLAY_Z } from './components/Overlay.tsx'

// ── 通用悬浮菜单 / 三点菜单 ──
export { default as MoreMenu } from './components/MoreMenu.tsx'
export type { MoreMenuItem } from './components/MoreMenu.tsx'

// ── 滚动条随滚动出现的通用 hook ──
export { useAutoScrollbar } from './hooks/useAutoScrollbar.ts'

// ── 锚点弹出层 hook ──
export { useAnchoredPopup } from './components/automation/useAnchoredPopup.ts'
export type { PopupDir, PopupAlign } from './components/automation/useAnchoredPopup.ts'

// ── 工作空间状态 hook ──
export {
  useWorkspace,
  syncWorkspaceToSession,
  applyDefaultWorkspace,
} from './hooks/useWorkspace.ts'
export type { BrowseMode, WorkspaceScope } from './hooks/useWorkspace.ts'

// ── 工作空间宿主注入接口（壳启动时 registerWorkspaceHost 注入真实实现） ──
export {
  registerWorkspaceHost,
  getWorkspaceHost,
  workspacePathKey,
  errorFields,
} from './hooks/workspaceHost.ts'
export type {
  WorkspaceHost,
  WorkspaceRpc,
  WorkspaceView,
  DirectoryEntry,
  DirectoryListing,
  CurrentWorkspace,
} from './hooks/workspaceHost.ts'
