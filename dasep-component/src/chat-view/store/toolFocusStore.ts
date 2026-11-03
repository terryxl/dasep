/**
 * toolFocusStore —— 「点任务中心『等待中』行 → 定位到对应 ToolCard」的跨组件一次性焦点请求。
 *
 * ## 背景（T13 / business-approval.zh.md §4.6）
 *
 * 任务中心『等待中』桶每一行是一次挂起审批（`ApprovalAskView`，已带 `callId`，见 B0）。
 * 点该行应：① 切到对应会话；② 在该会话里把**对应 ToolCard** 滚动进视口并高亮，方便用户
 * 立刻在卡片内审批（而非退而求其次用输入框上方的兜底条）。
 *
 * ## 为什么用「全局一次性请求 + 订阅」
 *
 * 目标卡片此刻可能还没挂载（跨路由：任务中心 → 会话；且聊天可能刚切、虚拟列表未渲染该卡片）。
 * 因此请求方只 `set` 一个 pending callId，目标 `ToolCard` 挂载后订阅到匹配即**消费**
 * （滚动 + 高亮 2.5s 后清除）。不引入任何状态库（项目未用 zustand），用最小 pub/sub +
 * `useSyncExternalStore` 实现，避免每个 ToolCard 都轮询。
 *
 * ## 生命周期
 *
 * - `requestFocusTool(callId)`：写入 pending，并起 6s 自动清除（脏 pending 不干扰后续导航）。
 * - 目标 `ToolCard` 命中 → `scrollIntoView` + `setFocused(true)` → 2.5s 后 `setFocused(false)`
 *   + `clearFocusTool()`（消费掉，避免重复触发）。
 * - 若 6s 内无任何卡片消费（如卡片被虚拟列表卸载），自动清除。
 */
import { useSyncExternalStore } from "react"
import { getDefaultLogger } from "@dasep-ai/common"

const log = getDefaultLogger("dasep-ui.tool-focus")

type Listener = () => void

/** 当前待消费的焦点 callId；null=无。 */
let pendingFocusCallId: string | null = null
const listeners = new Set<Listener>()
let autoClearTimer: ReturnType<typeof setTimeout> | null = null

/** 通知所有订阅者（订阅回调异常不影响其他订阅者）。 */
function emit(): void {
  for (const l of listeners) {
    try {
      l()
    } catch {
      /* 订阅者抛错不扩散 */
    }
  }
}

/**
 * 请求把某个 callId 对应的 ToolCard 滚动进视口并高亮（一次性）。
 * @param callId - 目标工具调用 id；空值直接忽略（调用方应已校验）。
 */
export function requestFocusTool(callId: string): void {
  if (!callId) return
  pendingFocusCallId = callId
  log.info("请求定位到工具卡片", {
    op: "focus",
    where: "store/toolFocusStore.ts#requestFocusTool",
    fields: { callId },
  })
  if (autoClearTimer !== null) clearTimeout(autoClearTimer)
  autoClearTimer = setTimeout(() => clearFocusTool(), 6000)
  emit()
}

/** 清除未消费的焦点请求（已消费 / 导航取消 / 超时）。 */
export function clearFocusTool(): void {
  if (autoClearTimer !== null) {
    clearTimeout(autoClearTimer)
    autoClearTimer = null
  }
  if (pendingFocusCallId === null) return
  pendingFocusCallId = null
  log.debug("清除工具卡片定位请求", {
    op: "clear",
    where: "store/toolFocusStore.ts#clearFocusTool",
    fields: {},
  })
  emit()
}

/** 读取当前 pending 焦点 callId（不消费）。 */
export function getPendingFocusCallId(): string | null {
  return pendingFocusCallId
}

/** 订阅焦点请求变化，返回取消订阅函数。 */
export function subscribeFocusTool(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * React 订阅钩子：返回当前 pending 焦点 callId。
 * 目标 ToolCard 拿到匹配值即消费（滚动 + 高亮），不匹配时恒为 null。
 */
export function usePendingFocusCallId(): string | null {
  return useSyncExternalStore(subscribeFocusTool, getPendingFocusCallId, getPendingFocusCallId)
}
