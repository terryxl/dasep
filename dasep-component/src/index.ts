/**
 * dasep-component —— 壳与插件共享的纯前端 UI 包统一出口。
 *
 * 壳（dasep-desktop）与各模块/插件通过 `import { ... } from '@dasep-ai/component'`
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

// ── Toast 全局提示层（store + hook + Toaster 挂载点）──
export { toast, dismissToast, subscribeToasts, getToastSnapshot } from './store/toastStore.ts'
export type { ToastKind, ToastAction, ToastItem, ToastOptions } from './store/toastStore.ts'
export { useToasts } from './hooks/useToasts.ts'
export { default as Toaster } from './components/Toaster.tsx'

// ── 跨页交接通道（全域数映 ⇄ 聊天 / 业务表数据版本信号）──
export {
  requestQuoteAsk,
  consumeQuoteAsk,
  quoteAskText,
  quoteAskLabel,
  useQuoteAskRequest,
  openChatWithQuote,
  openChatWithAttachment,
} from './hooks/quoteAsk.ts'
export type {
  QuoteAskSource,
  QuoteAskRefDataKind,
  QuoteAskRefData,
  QuoteAskRef,
  QuoteAskFormBody,
  QuoteAskRecordsBody,
  QuoteAskAttachmentBody,
  QuoteAskEnvelope,
  QuoteAskPayload,
} from './hooks/quoteAsk.ts'
export {
  locateRequestOf,
  requestReflectLocate,
  consumeReflectLocate,
  useReflectLocateRequest,
} from './hooks/reflectLocate.ts'
export type { ReflectLocateRequest } from './hooks/reflectLocate.ts'
export {
  bumpTableData,
  tableDataVersion,
  subscribeTableData,
  useTableDataVersion,
} from './hooks/tableData.ts'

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

// ── 工作空间选择套件（浮层 + 创建项目 + 目录浏览器）：设置·默认工作空间 / 聊天窗 /
//    自动化创建 三处共用同一控件（不再各写一套下拉） ──
export { default as WorkspaceFlow } from './workspace/WorkspaceFlow.tsx'
export type { WorkspacePickerPlacement } from './workspace/WorkspacePicker.tsx'

// ── 声明式视图渲染层（schema-form）：SchemaView / SchemaTable / SchemaDetail / SchemaForm + 类型 + 纯函数 ──
export * from './schema-form/index.ts'

// ── 数据列表视图（data-view）：DataListView 组合器 + 独立构件 + helpers ──
// 与 schema-form 共享的类型（CellRendererComponent / IntentHandler / ViewActionContext /
// ViewTextsProps）已在 schema-form 导出，此处不再重复，避免同名冲突。
export { default as DataListView } from './data-view/DataListView.tsx'
export { default as ViewQuery } from './data-view/ViewQuery.tsx'
export { default as ViewHeader } from './data-view/ViewHeader.tsx'
export { default as ViewActions } from './data-view/ViewActions.tsx'
export { default as ViewBatchBar } from './data-view/ViewBatchBar.tsx'
export { default as ViewTable } from './data-view/ViewTable.tsx'
export { default as ViewPager } from './data-view/ViewPager.tsx'
export type {
  DataListViewProps,
  ListPageModel,
  QueryPatch,
  ResolvedColumn,
  UiActionModel,
  ViewActionsProps,
  ViewBatchBarProps,
  ViewHeaderProps,
  ViewPagerProps,
  ViewQueryProps,
  ViewTableProps,
} from './data-view/types.ts'
export { actionClass, alignClass, columnStyle, filterValues, listIntent, pageCountOf, sortMark } from './data-view/helpers.ts'

// ── 业务能力宿主注入接口（壳启动时 registerBusinessHost 注入真实实现；模块经
//     getBusinessHost() 拿 openChat / currentSessionId / tableQuery，实现「模块 ↔ 聊天
//     输入框互动」等通用能力）──
export {
  registerBusinessHost,
  getBusinessHost,
} from './hooks/businessHost.ts'
export type {
  BusinessRpc,
  BusinessHost,
} from './hooks/businessHost.ts'

// ── 业务系统（三方产品线）图标：systemIcon(systemCode) + SYSTEM_ICONS 表 ──
export { systemIcon, SYSTEM_ICONS } from './components/systemIcons.tsx'

// ── 共享样式 module（消费者经 named import 引用）──
export { default as shell } from './styles/layout.module.scss'
export { default as settingsStyles } from './styles/model-settings.module.scss'

// ── 团队聊天室（S18）：TeamChat 组件 + useTeamChat hook + 消息/sender/transport 类型 ──
export { TeamChat } from './components/team-chat/TeamChat.tsx'
export { useTeamChat, TEAM_CHAT_PAGE } from './components/team-chat/useTeamChat.ts'
export type {
  TeamChatProps,
} from './components/team-chat/TeamChat.tsx'
export type {
  TeamChatMessage,
  TeamChatTransport,
  TeamChatSender,
} from './components/team-chat/useTeamChat.ts'

// ── 团队会议室（S20）：MeetingRoom 组件 + useMeetingRoom hook + 会议/发言/transport 类型 ──
export { MeetingRoom } from './components/meeting-room/MeetingRoom.tsx'
export { useMeetingRoom } from './components/meeting-room/useMeetingRoom.ts'
export type {
  MeetingRoomProps,
} from './components/meeting-room/MeetingRoom.tsx'
export type {
  MeetingRoomMeeting,
  MeetingRoomTranscript,
  MeetingRoomDetail,
  MeetingRoomTransport,
  MeetingRoomHuman,
} from './components/meeting-room/useMeetingRoom.ts'
