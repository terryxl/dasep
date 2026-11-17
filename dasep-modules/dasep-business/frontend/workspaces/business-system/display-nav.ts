/**
 * 「显示设置」的跳转信号：系统接入列表 → 业务系统设置的显示设置页。
 *
 * ★ 为什么不用一个独立的设置 tab（2026-11-17 用户拍板）：显示口径是**系统级**的
 *   （一套系统一份契约），不该在设置里平铺成一级/二级菜单；入口就挂在「系统接入」
 *   这一行的「设置」上，点进去落在该系统。两个页面是兄弟页面、都懒加载，
 *   用极简的事件总线传 `systemId`，不把 state 硬塞进路由。
 */

export interface DisplayTarget {
  systemId: string
  systemName?: string
}

const listeners = new Set<(target: DisplayTarget) => void>()

/** 请求打开某系统的显示设置（由系统接入列表的行按钮调用）。 */
export function requestDisplaySettings(target: DisplayTarget): void {
  if (target.systemId === '') return
  for (const listener of listeners) listener(target)
}

/** 订阅跳转请求（业务系统设置页挂载时订阅）。返回取消订阅。 */
export function onDisplaySettingsRequest(listener: (target: DisplayTarget) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
