/**
 * 兼容层：会话活动状态 store 已**下沉到 `@dasep-ai/component`**（2026-11-01）。
 *
 * 原因：数字员工侧栏（员工 / 群聊头像行）也要显示「正在回复中 / 未查看消息」，判定口径必须与
 * 主程序左侧会话行一模一样（水位、当前会话豁免、后台轮询）。两端各写一份必然漂移，所以真源
 * 放在组件库里，壳这边只保留这个转发文件——壳内既有 import（`hooks/useSidebarSessions`、
 * `components/workspace/WorkspaceExplorer`、`App`）路径全部不变。
 *
 * 语义变化（对外可感知的一处）：`setActiveSession(id, owner)` 多了 owner 槽位——壳传默认
 * `'shell'`，数字员工工作台传 `'employee'`，两边互不覆盖（壳把 session 置空时不会再把员工页
 * 正在看的那条标成未读）。
 */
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
} from "@dasep-ai/component/src/chat-view/store/sessionActivityStore.ts";
export type {
  ActivitySnapshot,
  SessionRowState,
} from "@dasep-ai/component/src/chat-view/store/sessionActivityStore.ts";
