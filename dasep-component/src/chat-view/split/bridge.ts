/**
 * 分屏入口的多宿主桥接（壳 Chat 页 + 数字员工单聊/群聊可同时存在）。
 *
 * 为什么要有这一层：`FileLink` / `MarkdownText` / `FileTarget` / `desktop-behaviors`
 * 都只认 window 上两个固定键（`__dasepOpenInSplit` / `__dasepOpenFileInSplit`）。
 * 多个聊天页各自往 window 上直接赋值会互相覆盖 —— 谁最后挂载谁赢，先挂载那页的
 * 「应用内打开」就静默失效。这里改成**注册表 + 后进先出**：按键只装一次，
 * 分发时从最新注册的宿主开始问，谁返回 true 谁接管。
 */

/** 一个宿主上报的「应用内打开」能力。 */
export interface SplitBridge {
  /** 打开网址；返回 true = 已由本宿主的分屏接管。 */
  openUrl(url: string): boolean
  /** 打开本地文件；返回 true = 已由本宿主的分屏接管。 */
  openFile(req: { path: string; line?: number }): boolean
}

const bridges: SplitBridge[] = []

/** 只在第一次注册时装 window 钩子（多宿主共存不会再装第二个）。 */
function ensureWindowHooks(): void {
  const w = window as unknown as Record<string, unknown>
  if (typeof w.__dasepOpenInSplit === 'function') return
  w.__dasepOpenInSplit = (url: string): boolean => {
    for (let i = bridges.length - 1; i >= 0; i -= 1) {
      if (bridges[i].openUrl(url)) return true
    }
    return false
  }
  w.__dasepOpenFileInSplit = (req: { path: string; line?: number }): boolean => {
    if (req === null || typeof req.path !== 'string' || req.path === '') return false
    for (let i = bridges.length - 1; i >= 0; i -= 1) {
      if (bridges[i].openFile(req)) return true
    }
    return false
  }
}

/**
 * 注册一个宿主的分屏能力，返回注销函数（页面卸载时必须调用）。
 *
 * 注销只移除自己的条目：window 钩子保留（空注册表时自然全部返回 false，
 * 调用方照旧回落到系统浏览器 / 默认程序，不会「点了没反应」）。
 */
export function registerSplitBridge(bridge: SplitBridge): () => void {
  ensureWindowHooks()
  bridges.push(bridge)
  return () => {
    const i = bridges.indexOf(bridge)
    if (i >= 0) bridges.splice(i, 1)
  }
}
