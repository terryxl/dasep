/**
 * dasep-component —— 壳与插件共享的纯前端 UI 包统一出口。
 *
 * 壳（dasep-desktop）与各模块/插件通过 `import { ... } from '@dasep-ai/component'`
 * （或其包子路径）引用以下共享资源：图标库、通用弹层（Overlay / ConfirmDialog）、
 * 锚点弹出层 hook、以及工作空间状态 hook 与宿主注入接口（见 hooks/workspaceHost.ts）。
 */

// ── 图标库（全部导出：ICONS 映射 + 每个 Icon* 组件 + Svg 封装） ──
export * from './components/icons.tsx'
// 聊天页右侧分屏预览的专题线条图标（2026-11-08 从壳 pages/Chat.tsx 收归本包；
// 16 视口 / 14px 固定尺寸，与上面的通用 24 视口图标是两套口径，命名带 ChatPane 前缀防撞）。
export * from './components/chatPaneIcons.tsx'

// ── 通用弹层 ──
export { default as ConfirmDialog } from './components/ConfirmDialog.tsx'

// ── 通用询问确认弹层（模型任务中途提问）：主程序 Chat / 数字员工群聊·单聊共用 ──
// UI 与数据源分离：QuestionOverlay 只认 AskRequest，真链路（DSH ask_user_question →
// host answerer → RPC 轮询）与本地 requestAsk() 都在 store/userQuestionStore.ts。
export { default as QuestionOverlay } from './components/QuestionOverlay.tsx'
// 通用接入层：三处页面只声明 scopes，轮询 / 挑选 / 提交 / 跳过都收归这里（不再各写一份样板）。
export { default as UserQuestionLayer } from './components/UserQuestionLayer.tsx'
export type { UserQuestionLayerProps } from './components/UserQuestionLayer.tsx'
export type {
  AskOption, AskQuestion, AskAnswerItem, AskAnswer, AskRequest, AskRespondResult,
  QuestionOverlayProps,
} from './components/QuestionOverlay.tsx'
export {
  useUserQuestions, pickUserQuestion, submitUserQuestion, skipUserQuestion,
  requestAsk, setUserQuestionRpc, subscribeUserQuestions, getUserQuestionsSnapshot,
  setUserQuestionWorking,
} from './store/userQuestionStore.ts'
export type { AskRequestInput } from './store/userQuestionStore.ts'
export { default as Overlay, OVERLAY_Z } from './components/Overlay.tsx'

export { default as SessionTitleBar } from './chat-view/components/chat/SessionTitleBar.tsx'

// ── 通用悬浮菜单 / 三点菜单 ──
export { default as MoreMenu } from './components/MoreMenu.tsx'
export type { MoreMenuItem } from './components/MoreMenu.tsx'

// 粘贴长文本折叠（2026-11-05 v5 内联版）：主程序聊天 / 数字员工单聊 / 群聊三处输入框共用。
// 气泡由调用方镜像层在占位串处画出（scanMarkers → span.pasteMark + .pasteBubble）。
export {
  shouldFoldPaste,
  useFoldedPastes,
  scanMarkers,
  markerOfSlot,
  slotOfMarker,
  PasteMirrorContent,
  PasteDelButton,
  hitPasteSlotAt,
  syncPasteCaret,
  PASTE_BUBBLE_INSET,
  PASTE_FOLD_MAX_LINES,
  PASTE_FOLD_MAX_CHARS,
  MARKER_MIN_LEN,
  MARKER_SLOTS,
} from './components/PasteFold.tsx'
export type { FoldedPasteItem, FoldedPastesApi } from './components/PasteFold.tsx'

// ── 通用多选下拉框（向导/表单多选字段压缩为一行）──
export { default as MultiSelectDropdown } from './components/multi-select/MultiSelectDropdown.tsx'
export type { MultiSelectOption, MultiSelectDropdownProps } from './components/multi-select/MultiSelectDropdown.tsx'

// ── 滚动条随滚动出现的通用 hook ──
export { useAutoScrollbar } from './hooks/useAutoScrollbar.ts'

// ── 聊天输入框随内容自适应高度（最多 12 行，超出才出滚动条；三处输入盒共用）──
export { useAutoResizeTextarea, COMPOSER_MAX_LINES } from './hooks/useAutoResizeTextarea.ts'
export type { AutoResizeOptions } from './hooks/useAutoResizeTextarea.ts'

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
// ⚠️ 样式映射**不能**写成 `export { default as X } from './*.module.scss'`：rolldown 的
// CSS Modules 插件会把该默认导出折成内部 const（实测 model-settings 那条折叠成 `styles`，
// 产物导出表里只剩 `as styles`，`settingsStyles` 整个消失）——壳经 vendor-shim 的
// import map 取符号时模块侧就报 `does not provide an export named 'settingsStyles'`，
// 数字员工设置页直接加载失败。先落成真实具名 const 再导出，导出名才稳。
import shellStylesMap from './styles/layout.module.scss'
import settingsStylesMap from './styles/model-settings.module.scss'

export const shell = shellStylesMap
export const settingsStyles = settingsStylesMap

// ── chat-view（壳 Chat 页共用下沉：聊天组件 / 会话 store / 编辑器部件；消费方经包根引用）──
export { default as Composer } from './chat-view/components/chat/Composer.tsx'
export { default as ChatHistory } from './chat-view/components/chat/ChatHistory.tsx'
export { CompactionDivider } from './chat-view/components/chat/CompactionDivider.tsx'
// ⚠️ ChainLog 所在文件不许被任何消费方 `lazy(() => import(...))`（壳 Chat 页曾这么干过）：
// rolldown 会为动态导入建 {default} 模块 facade 并把 facade 泄漏进这里的具名导出
// （vendor-shim 实测 ChainLog 导出 {default:LA} 而非函数）→ 模块侧渲染 React #130 整树崩。
export { default as ChainLog } from './chat-view/components/chat/ChainLog.tsx'
// 会话事件 → 完整调用链条目（7 类）；群聊「推理链路」直接回放 DSH 事件用（2026-11-04）。
export { buildChainFromRecords } from './chat-view/components/chat/chain/chainEntries.ts'
export type { ChainEntry, CtxItem, ChainToolInfo } from './chat-view/components/chat/chain/chainEntries.ts'
export { ChatDropZone } from './chat-view/components/chat/ChatDropZone.tsx'
export { ComposerAttachments } from './chat-view/components/chat/ComposerAttachments.tsx'
export { useChatSession } from './chat-view/components/chat/useChatSession.ts'
// 会话状态实例：**只导出类型**。`SessionScope` 被 ChatSessionOptions / Composer props 引用，
// 纯类型导出不产生运行时符号，模块前端只传 'dm' 这类字面量，无需动 vendor-shim / keepExports。
export type { SessionScope, SessionState } from './chat-view/store/sessionStateStore.ts'
// 消息行类型（2026-11-12）：数字员工单聊要把「零模型本地回执」按 ChatMessage 形状插进消息流，
// 需要这份公共类型（群聊/任务对话同源，避免各模块自己抄一份结构）。
export type { ChatMessage } from './chat-view/components/chat/useChatSession.ts'
export { composeFileRefs } from './chat-view/components/chat/at-menu.model.ts'
export { registerPromptRefs } from './chat-view/components/chat/prompt-ref.model.ts'
export { useMessageSelection } from './chat-view/components/chat/message-selection/useMessageSelection.ts'
export type { SelectionMode } from './chat-view/components/chat/message-selection/useMessageSelection.ts'
export { default as MessageSelectionBar } from './chat-view/components/chat/message-selection/MessageSelectionBar.tsx'
export { default as PermissionAskBar } from './chat-view/components/chat/PermissionAskBar.tsx'
// 通用接入层：数字员工单聊 / 群聊只传 scopes（+ 管家代批开关），不各写一份轮询与 rpc 注入。
export { default as ApprovalAskLayer } from './components/ApprovalAskLayer.tsx'
export type { ApprovalAskLayerProps } from './components/ApprovalAskLayer.tsx'
export { useModelChainEnabled } from './chat-view/store/modelChainStore.ts'
export { refreshSessionList } from './chat-view/store/sessionListStore.ts'
export { setApprovalRpc } from './chat-view/store/approvalPendingStore.ts'
export { consumeRerun, useRerunRequest } from './chat-view/store/taskRerun.ts'
export { consumePromptUse, usePromptUseRequest } from './chat-view/store/promptUse.ts'
export {
  addDraftAttachments,
  moveDraft,
  setDraftQuotes,
  setDraftText,
  updateDraftQuotes,
  useComposerDraft,
} from './chat-view/store/composerDraft.ts'
// 执行中追加草稿（分桶存储 + 订阅；类型/纯逻辑在 @dasep-ai/common#chat/followupDraft）。
export { useFollowupDrafts, dispatchFollowupDraft } from './chat-view/store/followupDraftStore.ts'
// ── 右侧分屏（壳 Chat 页与数字员工单聊 / 群聊共用同一份实现：布局 + 横条 + 正文 + 状态 hook）──
// 宿主接入：`useSplitWorkspace()` + `<SplitLayout workspace={ws}>` + 标题栏一个 `ws.toggle` 开关。
export { SplitLayout, SplitPane, SplitPaneBar, useSplitWorkspace, splitCss } from './chat-view/split/index.ts'
export { registerSplitBridge, installSplitScopeTracking, isSplitScopeAllowed, SPLIT_SCOPE_ATTR } from './chat-view/split/index.ts'
export type { SplitBridge } from './chat-view/split/index.ts'
export type { SplitWorkspaceApi } from './chat-view/split/index.ts'
export type { SplitTab, SplitTarget } from './chat-view/split/index.ts'
export { ensureFormRefs } from './chat-view/hooks/useBusinessForms.ts'
export { useChatAttachments } from './chat-view/hooks/useChatAttachments.ts'
// 技能目录（与聊天 `/` 弹出层同源、同过滤）：数字员工向导等外部消费面复用，
// 两端共用同一份 fetchCatalog 与模块级缓存，避免「员工向导技能比聊天少」的数据源漂移。
export {
  useSlashSkills,
  invalidateSlashCatalog,
} from './chat-view/hooks/useSlashCommands.ts'
export type {
  SlashSkillItem,
  UseSlashSkills,
  SlashStatus,
} from './chat-view/hooks/useSlashCommands.ts'
export { createRpcClient } from './chat-view/services/client.ts'
// 数字员工模块自研聊天渲染（EmployeeChatMessages）复用富文本渲染，避免把共享 ChatHistory 改出分支。
export { MarkdownText } from './chat-view/components/chat/markdown/MarkdownText'
// 任务内链回调（dasep-task://）：群聊播报里的任务标题跳任务详情页（不挂 Provider = 退纯文字）。
export { MarkdownTaskLinkContext } from './chat-view/components/chat/markdown/MarkdownText'
// 分屏文件预览复用：shiki 高亮 + 行号/换行/复制 + scrollToLine 定位（2026-11-05）。
export { CodeBlock } from './chat-view/components/chat/markdown/CodeBlock'
// 壳消费面扩展（Chat 页下沉后壳改走包根）：modelChain / sessionList / taskRerun /
// promptUse 全量 + client 类型。
export { initModelChain, setModelChainEnabled } from './chat-view/store/modelChainStore.ts'
export {
  useSessionList,
  sessionPushState,
  markSessionDeleted,
  markSessionLocallyDeleted,
  markSessionLocallyRestored,
  setSessionLocallyPinned,
  setSessionLocallyTitle,
  subscribeSessionList,
  getSessionListSnapshot,
} from './chat-view/store/sessionListStore.ts'
// 会话行「正在回复中 / 未查看消息」判定（2026-11-01 下沉）：主程序左侧会话行与数字员工
// 侧栏头像行共用同一套水位与轮询逻辑，壳与模块前端都从这里取，别再各写一份。
export {
  useSessionActivity,
  subscribeSessionActivity,
  getSessionActivitySnapshot,
  setActiveSession,
  clearActiveSession,
  sessionRowRunning,
  sessionRowUnread,
  resolveSessionRowState,
  sessionUpdatedAt,
  sessionRunning,
} from './chat-view/store/sessionActivityStore.ts'
export type { ActivitySnapshot, SessionRowState } from './chat-view/store/sessionActivityStore.ts'
export { buildRerunText, requestRerun } from './chat-view/store/taskRerun.ts'
export type { RerunSource } from './chat-view/store/taskRerun.ts'
export { requestPromptUse } from './chat-view/store/promptUse.ts'
export type {
  RpcClient,
  LlmConfigurableProvider,
  MainMemoryListResult,
  MainMemoryLockView,
  MainMemoryEntry,
} from './chat-view/services/client.ts'

// ── MCP UI 渲染（任务对话页 / 数字员工单聊·群聊复用同一套）──
export { McpUiRenderer, getMockUiForTool } from './chat-view/components/mcp-ui'
export type { MockUiDefinition } from './chat-view/components/mcp-ui'
// 任务列表卡片模板（数字员工 chat 内嵌「本轮拆分结果」，2026-10-31）
export { buildTaskPlanHtml, TASK_PLAN_TOOL_NAME } from './chat-view/components/mcp-ui'
export type { TaskPlanCardData, TaskPlanCardTask, TaskPlanCardStatus } from './chat-view/components/mcp-ui'
// ── 会话事件投影（过程分组 / 轮次）：单聊复用 task 页同款投影，给每条 AI 消息挂 MCP-UI ──
export { groupTurn } from './chat-view/components/chat/projection/processGroups'
export { useChatProjection } from './chat-view/components/chat/projection/useChatProjection'
export type {
  TurnProjection,
  ChatProjection,
  ProjectionEvent,
  CompactionSummary,
} from './chat-view/components/chat/projection/chatProjection'
export type {
  ProcessGroup,
  ProcessMember,
} from './chat-view/components/chat/projection/processGroups'
