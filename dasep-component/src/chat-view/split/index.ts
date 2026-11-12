/**
 * 右侧分屏公共模块（壳 Chat 页与数字员工单聊/群聊共用同一份实现）。
 *
 * 宿主页面的接入三件套：
 *   1. `const ws = useSplitWorkspace()` —— tab / 宽度 / 全屏 / 复制 / 应用内打开钩子全在里面；
 *   2. `<SplitLayout workspace={ws}>原有内容</SplitLayout>` —— 左内容 + 可拖拽分屏；
 *   3. 标题栏放一个开关按钮：`onClick={ws.toggle}`，展开态加 `splitCss.toggleOn`。
 */
export { default as SplitLayout } from './SplitLayout.tsx'
export { default as SplitPane } from './SplitPane.tsx'
export { default as SplitPaneBar } from './SplitPaneBar.tsx'
export { useSplitWorkspace } from './useSplitWorkspace.ts'
export type { SplitWorkspaceApi } from './useSplitWorkspace.ts'
export { registerSplitBridge } from './bridge.ts'
export type { SplitBridge } from './bridge.ts'
export { SPLIT_SCOPE_ATTR, installSplitScopeTracking, isSplitScopeAllowed } from './scope.ts'
export {
  IMAGE_EXT,
  TEXT_EXT,
  baseNameOf,
  extOf,
  splitTabKeyOf,
  splitTabLabel,
  splitTabTitle,
} from './types.ts'
export type { SplitTab, SplitTarget } from './types.ts'
export { default as splitCss } from './split.module.scss'
