/**
 * 「这次点击算不算对话消息区」作用域判定（壳 Chat 页与数字员工单聊/群聊共用）。
 *
 * 为什么需要它：分屏钩子挂在 window 上、页面挂载期间全局有效，于是设置弹窗、市场页、
 * 插件配置页点外链，也会被塞进右侧分屏 —— 系统浏览器那条通道永远走不到，
 * 表现就是「点用浏览器打开没反应」。
 *
 * 判据用 DOM 标记而非全局状态：聊天页给消息区打 `data-dasep-chat-messages`，
 * 只有点击目标落在这个容器内才允许分屏。capture 阶段先写、组件 onClick（bubble）后读，
 * 同一次事件内必定一致；`stopPropagation` 也拦不住（window capture 早于 target）。
 */

/** 消息区标记属性名（宿主页面往「当前对话消息区」上打这个属性）。 */
export const SPLIT_SCOPE_ATTR = 'data-dasep-chat-messages'

/** 标记有效期：避免上一次点击残留让「程序主动调用」误开分屏。 */
const SPLIT_SCOPE_TTL = 1500

function inChatMessages(event: MouseEvent): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : []
  for (const node of path) {
    if (typeof Element !== 'undefined' && node instanceof Element) {
      if (node.closest(`[${SPLIT_SCOPE_ATTR}]`) !== null) return true
    }
  }
  const el = event.target as HTMLElement | null
  return (el?.closest?.(`[${SPLIT_SCOPE_ATTR}]`) ?? null) !== null
}

/**
 * 装一个 window capture 监听，把「本次点击是否在消息区」写到 `__dasepSplitScope`。
 *
 * 幂等：整个进程只装一次（window 上的哨兵位防重）。监听本身无副作用、常驻即可，
 * 所以返回的卸载函数是空操作 —— 页面反复挂载/卸载也不会把壳侧的标记能力卸掉。
 */
export function installSplitScopeTracking(): () => void {
  const w = window as unknown as Record<string, unknown>
  if (w.__dasepSplitScopeTracked === true) return () => undefined
  w.__dasepSplitScopeTracked = true
  const mark = (event: MouseEvent): void => {
    w.__dasepSplitScope = inChatMessages(event)
    w.__dasepSplitScopeAt = Date.now()
  }
  window.addEventListener('click', mark, { capture: true })
  window.addEventListener('auxclick', mark as unknown as EventListener, { capture: true })
  return () => undefined
}

/** 供分屏钩子读取：只有当前点击来自对话消息区才允许应用内分屏。 */
export function isSplitScopeAllowed(): boolean {
  const w = window as unknown as {
    __dasepSplitScope?: boolean
    __dasepSplitScopeAt?: number
  }
  if (w.__dasepSplitScope !== true) return false
  return Date.now() - (w.__dasepSplitScopeAt ?? 0) < SPLIT_SCOPE_TTL
}
