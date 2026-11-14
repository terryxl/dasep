/**
 * 运行时导出保全模块 —— 唯一目的：给 `./vendor-shim` 的每个具名导出制造一个
 * **跨 chunk 的真实具名 import 消费者**，阻止 Rollup 把它们 tree-shake 掉。
 *
 * ## 为什么必须有这个文件
 *
 * `vendor-shim.ts` 的真实消费者是**运行时 import map**：动态加载的模块 bundle 经
 * `<script type="importmap">` 把 `"react"` / `"@dasep-ai/component"` 解析到 `/vendor-shim.js`，
 * 再 `import { useState } from "react"` 取符号 —— 这个消费者**在构建期完全不可见**。
 *
 * Rollup 于是判定「这些导出没人按名字 import」，把 `export const useState` 降级成内部局部变量、
 * **export 绑定本身被删掉** ⇒ 生产下模块 bundle 报
 * `does not provide an export named 'useState'`（dev 不受影响，Vite 会重写裸说明符）。
 *
 * 以下写法**全部实测无效**（都只保住「值」、丢掉「导出名」）：
 *  - `export const { useState } = React`（解构简写，被折叠成 `React.useState` 内联值）；
 *  - `export const useState = React.useState.bind(null)`；
 *  - 在 vendor-shim 内部把它们塞进对象挂 globalThis（registry）；
 *  - main.tsx 里 `import * as ns` 持命名空间 —— Rollup 能证明每个单属性都没被读取。
 *
 * **唯一可靠的办法**就是本文件：真实地按名字 import 并使用它们。只要存在一个跨越 chunk 边界的
 * 具名 import，Rollup 就**必须**把该符号列进 vendor-shim chunk 的 `export{...}`。
 *
 * ## 🔥 两条硬约束
 *
 *  1. **本文件必须落在与 vendor-shim 不同的 chunk**。同名 chunk 内部的互相引用会被 Rollup 当成
 *     普通内部调用，**照样不导出**。这也是文件名刻意叫 `keepExportsAtRuntime`、不含 `vendor-shim`
 *     的原因 —— 否则 `vite.config` 的 manualChunks 规则 `id.includes("vendor-shim")`
 *     会把它一起归拢进 vendor-shim chunk，前功尽弃。
 *  2. **import 进来的符号必须被真实使用**，否则会被当成 unused import 丢弃、`export{...}` 里照样没有。
 *     所以下面统一挂到 globalThis（顺带也方便浏览器控制台排障）。
 *
 * ## 维护铁律
 * 在 `vendor-shim.ts` 新增任何具名导出，**必须同步在这里补一行**（否则生产缺件）。构建后验证：
 * `node -e "const s=require('fs').readFileSync('dist/vendor-shim.js','utf8');console.log(/ as useState[,}]/.test(s))"`
 */
import {
  React,
  JsxRuntime,
  ReactDOM,
  ReactDOMClient,
  Children,
  Component,
  Fragment,
  Profiler,
  StrictMode,
  Suspense,
  cloneElement,
  createContext,
  createElement,
  createRef,
  forwardRef,
  isValidElement,
  lazy,
  memo,
  startTransition,
  useCallback,
  useContext,
  useDebugValue,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  jsx,
  jsxs,
  createPortal,
  flushSync,
  createRoot,
  hydrateRoot,
} from "./vendor-shim";

/**
 * dasep-common 的运行时值导出保全 —— 模块前端（dasep-modules 下各模块的 frontend 目录）经运行时
 * import map 从 `/vendor-shim.js` 取 `@dasep-ai/common` 的符号，但壳自身代码**不消费**
 * 下面这批（只有模块用）⇒ 不补这里就会被 Rollup tree-shake，生产报
 * `does not provide an export named 'xxx'`，**整个模块加载失败（已隔离）**，模块工作区全空。
 *
 * 历史案例：`defineBundle`（2026-10-29，全部 5 个模块入口用它声明 bundle，员工聊天窗口
 * 卡「加载中」）；`buildConfiguredLlmOptions`（数字员工向导模型下拉，曾在 ui/index.ts
 * 注释里记录过同类事故）。
 *
 * 清单 = 全部模块前端从 `@dasep-ai/common` import 的**运行时值**（type-only 不需要）。
 * 已在 vendor-shim 里的（壳也用的 createDshRpc / getDefaultLogger 等）重复列出无害，防回归。
 * **新增模块前端 common 值导入时必须同步这里补一行。**
 */
import {
  defineBundle,
  createDshRpc,
  getDefaultLogger,
  // business 反射视图纯函数
  buildDetailView,
  buildFormView,
  buildListView,
  compose,
  deriveFromOpenApiDocument,
  buildReflectTree,
  countTree,
  evalAssets,
  locateView,
  viewAccess,
  // 全域数映 `#` 候选源检索（dasep-business 的 reflect chunk 按名取，2026-11-13 产物比对补齐）
  searchViews,
  // 数字员工向导「已配置 LLM」投影 —— 2026-10-29 起**不在 common**（员工模块私有领域层，
  // 模块前端经 @domain alias 自取并打进自己的 bundle），故此处不再需要保全。
  // 资料库相对时间
  formatRelativeTime,
  // 引用编解码器（员工聊天消息体：EmployeeChatMessages/TeamChat 显示 splitQuotes、
  // ChatComposer 发送 encodeQuotes）—— 2026-10-30 splitQuotes 实测被 tree-shake 掉，
  // 员工聊天模块整体加载失败（窗口只剩骨架屏）。
  splitQuotes,
  encodeQuotes,
  // 数字员工「复制元数据」模型请求摘要（2026-11-08）：单聊从 chat.events 按 seq 建索引
  modelRequestIndexBySeq,
  // 数字员工意图分类（2026-11-09）：模块 domain/intent.ts 的 isAcknowledgement/classifyIntent
  // 从裸名 '@dasep-ai/common' 取 normalizeForMatch（问候类零模型直回链路）。
  normalizeForMatch,
  // 统一异常日志（2026-11-13）：ChatPanel / useTeamChat / useDmJobTurns 都按名取 logCatch。
  // 之前只 import 了 getDefaultLogger 没补这一行，实测生产 dist/vendor-shim.js 的
  // export{...} 里根本没有 logCatch —— 模块 chunk 一旦加载就会报
  // `does not provide an export named 'logCatch'`。必须在这里造一个真实消费者。
  logCatch,
  // 群聊消息状态标记解析（TeamPanel）—— 2026-11-13 产物核对时发现同批被摇掉。
  parseAgentStatus,
} from "./vendor-shim";

/**
 * dasep-component 的运行时值导出保全（2026-10-30 补齐）—— 模块前端从 `@dasep-ai/component`
 * import 的运行时值，壳自身不消费（或仅在 dev 消费）的会被 Rollup tree-shake，
 * 生产报 `does not provide an export named 'xxx'`（模块加载整体失败）。
 * 清单 = 全部模块前端从 `@dasep-ai/component` import 的**运行时值**（type-only 不需要）。
 * 2026-10-30 任务板用 ViewPager 时实测量到 19 个缺失（含全域数映 data-view 一族），
 * 一并补齐。**新增模块前端 component 值导入时必须同步这里补一行。**
 */
import {
  // data-view 列表页一族（全域数映 / 任务板翻页共用）
  DataListView,
  ViewActions,
  ViewPager,
  SchemaDetail,
  SchemaForm,
  resolveActionIntent,
  consumeReflectLocate,
  requestQuoteAsk,
  // 全域数映列表页（dasep-business）：2026-11-13 全模块产物逐名比对发现这 3 个
  // 被 Rollup 从 vendor-shim 的 export{...} 摇掉，business chunk 一加载就报缺导出。
  useTableDataVersion,
  useReflectLocateRequest,
  getBusinessHost,
  // 聊天 / 通用 UI
  MarkdownText,
  // 模型调用链面板（数字员工群聊「推理链路」tab 复用，2026-11-04）
  ChainLog,
  buildChainFromRecords,
  MultiSelectDropdown,
  openChatWithAttachment,
  systemIcon,
  // 员工向导斜杠技能目录（EmployeeWizard）
  useSlashSkills,
  // MCP UI 渲染 + 会话投影（数字员工单聊/群聊集成复用，2026-10-30 补）
  McpUiRenderer,
  getMockUiForTool,
  buildTaskPlanHtml,
  TASK_PLAN_TOOL_NAME,
  groupTurn,
  useChatProjection,
  // 设置页控件样式 + RPC 客户端（数字员工模块设置页 2026-10-30：settingsStyles 行控件、
  // createRpcClient 走 dasep-config 桥读写 employeeModule；壳自身设置页在别的 chunk 消费，
  // 但模块经 import map 取的必须是 vendor-shim 的导出名，缺一个就整体加载失败）
  settingsStyles,
  createRpcClient,
  // 数字员工设置页 / 团队编辑页（2026-10-31）：顶部 toast 与按钮图标。
  // ⚠️ 模块前端新增 component 值导入必须在这里补一行，否则 Rollup 摇掉该导出，
  // 生产报 `does not provide an export named 'toast'`，整个模块加载失败。
  toast,
  ICONS,
  // 删除确认弹层（dasep-business「系统接入」页删系统用，2026-11-13）
  ConfirmDialog,
  // 通用蒙层底座（dasep-business「系统接入」页 编辑/凭据/契约详情 弹出框用，2026-11-13）
  Overlay,
  // 数字员工侧栏头像行的「正在回复中 / 未查看消息」（2026-11-01）：判定逻辑与主程序会话行
  // 共用同一份 store（component/chat-view/store/sessionActivityStore.ts），模块前端按名取用。
  useSessionActivity,
  setActiveSession,
  resolveSessionRowState,
  sessionRunning,
  sessionUpdatedAt,
  refreshSessionList,
  // 粘贴长文本折叠 chip（2026-11-05）：数字员工单聊/群聊/会议输入框（ChatComposer）从
  // barrel 按名取用，与主程序聊天共用同一实现。
  useFoldedPastes,
  scanMarkers,
  PasteMirrorContent,
  PasteDelButton,
  hitPasteSlotAt,
  syncPasteCaret,
  PASTE_BUBBLE_INSET,
  // 输入框随内容自适应高度（2026-11-13）：数字员工单聊/群聊/会议室的 ChatComposer
  // 从 barrel 按名取用，与主程序 Chat 页共用同一实现（最多 12 行）。
  useAutoResizeTextarea,
  // 模型任务中途询问确认弹层（主程序 Chat / 数字员工群聊·单聊共用，2026-11-10）
  QuestionOverlay,
  // 2026-11-11：通用接入层（三处页面只传 scopes），必须随 vendor-shim 一起保留导出。
  UserQuestionLayer,
  ApprovalAskLayer,
  useUserQuestions,
  pickUserQuestion,
  submitUserQuestion,
  skipUserQuestion,
  // 2026-11-14：问询轮询门禁（页面回报「回合在跑」，ChatPanel/TeamChat 模块前端按名取用）。
  setUserQuestionWorking,
  // 2026-11-13 产物级核对：下列 4 个是模块前端按名取的运行时值，壳自身不消费，
  // 之前全部被 Rollup 从 vendor-shim 的 export{...} 里摇掉（打开对应页面即整块加载失败）。
  // 清单来自 dist/modules/dasep-employee/*.js 的裸说明符 import 与 dist/vendor-shim.js 导出逐一比对。
  CompactionDivider,
  getWorkspaceHost,
  IconRobot,
  MarkdownTaskLinkContext,
} from "./vendor-shim";

/**
 * 真实使用这批符号（否则 import 会被判为未使用而丢弃）。
 * 挂 globalThis 只是最省事的使用方式，顺带让浏览器控制台能直接 inspect。
 */
(globalThis as Record<string, unknown>).__dasepVendorShim = {
  React,
  JsxRuntime,
  ReactDOM,
  ReactDOMClient,
  Children,
  Component,
  Fragment,
  Profiler,
  StrictMode,
  Suspense,
  cloneElement,
  createContext,
  createElement,
  createRef,
  forwardRef,
  isValidElement,
  lazy,
  memo,
  startTransition,
  useCallback,
  useContext,
  useDebugValue,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  jsx,
  jsxs,
  createPortal,
  flushSync,
  createRoot,
  hydrateRoot,
  // dasep-common 运行时值（模块前端经 import map 消费，见上方 import 处的注释）
  defineBundle,
  createDshRpc,
  getDefaultLogger,
  buildDetailView,
  buildFormView,
  buildListView,
  compose,
  deriveFromOpenApiDocument,
  buildReflectTree,
  countTree,
  evalAssets,
  locateView,
  viewAccess,
  formatRelativeTime,
  splitQuotes,
  encodeQuotes,
  modelRequestIndexBySeq,
  normalizeForMatch,
  // 统一异常日志（2026-11-13，缺它整个数字员工模块加载失败）
  logCatch,
  // 群聊消息状态标记解析
  parseAgentStatus,
  // 2026-11-13 产物级核对补齐的 4 个 component 运行时值
  CompactionDivider,
  getWorkspaceHost,
  IconRobot,
  MarkdownTaskLinkContext,
  // dasep-component 运行时值（模块前端经 import map 消费，见上方 import 处的注释）
  DataListView,
  ViewActions,
  ViewPager,
  SchemaDetail,
  SchemaForm,
  resolveActionIntent,
  consumeReflectLocate,
  requestQuoteAsk,
  MarkdownText,
  ChainLog,
  buildChainFromRecords,
  MultiSelectDropdown,
  openChatWithAttachment,
  systemIcon,
  useSlashSkills,
  // MCP UI 渲染 + 会话投影（数字员工单聊/群聊集成复用，2026-10-30 补）
  McpUiRenderer,
  getMockUiForTool,
  buildTaskPlanHtml,
  TASK_PLAN_TOOL_NAME,
  groupTurn,
  useChatProjection,
  // 设置页控件样式 + RPC 客户端（数字员工模块设置页，2026-10-30）
  settingsStyles,
  createRpcClient,
  // 顶部 toast + 图标（数字员工设置页 / 团队编辑页，2026-10-31）
  toast,
  ICONS,
  // 删除确认弹层（dasep-business「系统接入」页删系统用，2026-11-13）
  ConfirmDialog,
  // 通用蒙层底座（dasep-business「系统接入」页 编辑/凭据/契约详情 弹出框用，2026-11-13）
  Overlay,
  // 数字员工侧栏活动标志（2026-11-01，与主程序会话行共用判定）
  useSessionActivity,
  setActiveSession,
  resolveSessionRowState,
  sessionRunning,
  sessionUpdatedAt,
  refreshSessionList,
  // 粘贴长文本折叠 chip（2026-11-05，数字员工三处输入框共用）
  useFoldedPastes,
  scanMarkers,
  PasteMirrorContent,
  PasteDelButton,
  hitPasteSlotAt,
  syncPasteCaret,
  PASTE_BUBBLE_INSET,
  // 输入框随内容自适应高度（2026-11-13，三处输入框共用）
  useAutoResizeTextarea,
  // 模型任务中途询问确认弹层（2026-11-10）
  QuestionOverlay,
  // 2026-11-11：通用接入层（三处页面只传 scopes），必须随 vendor-shim 一起保留导出。
  UserQuestionLayer,
  ApprovalAskLayer,
  useUserQuestions,
  pickUserQuestion,
  submitUserQuestion,
  skipUserQuestion,
  // 2026-11-14：问询轮询门禁（页面回报「回合在跑」，ChatPanel/TeamChat 模块前端按名取用）。
  setUserQuestionWorking,
  // 2026-11-13 全模块产物逐名比对补齐（dasep-business 全域数映 / `#` 候选源）
  searchViews,
  useTableDataVersion,
  useReflectLocateRequest,
  getBusinessHost,
};
