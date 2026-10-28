/**
 * 主题（外观）切换 —— 全局皮肤开关。
 *
 * 浅色/深色本身不在这里画：所有颜色都收口在 src/styles/variables.scss 的语义令牌里，
 * 切换动作只是给 <html> 挂上 `data-theme="light"`（或 `data-theme="dark"`）并同步
 * `color-scheme`。CSS 变量在文档根上整体重算，界面即时换肤。
 *
 * 持久化：localStorage `dasep.theme`，取值为 `dark` | `light` | `system`，默认 `dark`
 * （产品当前以深色为主卖相，首次启动不抢系统偏好）。
 *
 * 跟随系统：`system` 模式下监听 `prefers-color-scheme` 实时切换；用户显式切到
 * 「深色/浅色」时只用用户选择，不再跟随系统。
 *
 * 日志：localStorage 读/写失败分别落 debug / warn（scope `dasep-ui.theme`）。
 */

import { errorFields } from '@dasep-ai/component/src/chat-view/services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"

export type ThemeChoice = "dark" | "light" | "system"

/** 实际生效的色系（`system` 时 = 跟随系统解析出的结果）。 */
export type ResolvedTheme = "dark" | "light"

const log = getDefaultLogger('dasep-ui.theme')
const WHERE = 'store/themeStore.ts'

const THEME_KEY = "dasep.theme"
const DEFAULT_THEME: ThemeChoice = "dark"

const listeners = new Set<() => void>()
let choice: ThemeChoice = DEFAULT_THEME
let resolved: ResolvedTheme = "dark"
const media =
  typeof window !== "undefined"
    ? window.matchMedia("(prefers-color-scheme: light)")
    : null

function read(): ThemeChoice {
  try {
    const raw = globalThis.localStorage?.getItem(THEME_KEY)
    return raw === "dark" || raw === "light" || raw === "system"
      ? raw
      : DEFAULT_THEME
  } catch (err) {
    log.debug('读取主题偏好失败，回退默认', {
      op: 'read',
      where: `${WHERE}#read`,
      fields: errorFields(err),
    })
    return DEFAULT_THEME
  }
}

function apply(next: ThemeChoice): void {
  choice = next
  resolved = next === "system" ? (media?.matches ? "light" : "dark") : next
  const root = globalThis.document?.documentElement
  if (root) {
    root.dataset.theme = resolved
    root.style.colorScheme = resolved
  }
}

function emit(): void {
  listeners.forEach((l) => l())
}

let inited = false
/** 启动时调用一次：读持久化选择并开始跟随系统色系。 */
export function initTheme(): void {
  if (inited) return
  inited = true
  apply(read())
  media?.addEventListener("change", () => {
    if (choice === "system") {
      apply(choice)
      emit()
    }
  })
}

/** 订阅主题变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeTheme(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
  }
}

/** 用户选择（稳定快照）：`dark` | `light` | `system`。 */
export function getThemeChoice(): ThemeChoice {
  return choice
}

/** 实际生效色系（稳定快照）：`dark` | `light`。 */
export function getResolvedTheme(): ResolvedTheme {
  return resolved
}

/** 切换主题并持久化。 */
export function setThemeChoice(next: ThemeChoice): void {
  log.debug('切换主题', { op: 'config', where: `${WHERE}#setThemeChoice`, fields: { theme: next } })
  apply(next)
  try {
    globalThis.localStorage?.setItem(THEME_KEY, next)
  } catch (err) {
    // 隐私模式/配额限制：静默降级（主题本次生效但不持久化）
    log.warn('保存主题偏好失败（本次生效，重启不保留）', {
      op: 'config',
      where: `${WHERE}#setThemeChoice`,
      fields: errorFields(err, { theme: next }),
    })
  }
  emit()
}
