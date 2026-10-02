/**
 * dasep-manager —— 系统门面与事件总线（装配入口）。
 *
 * 本文件只保留三件事：插件 id（`name`）、配置形态（`ManagerConfig`，契约在
 * `sections/config.ts`）、装配入口（`apply`）。hook-router 装配在 `sections/install.ts`
 * （`installHookRouter`）。
 */
import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { installHookRouter } from './sections/install.ts'
import type { ManagerConfig } from './sections/config.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-manager'

/** 重新导出契约类型（cordis / 外部消费方保持兼容）。 */
export type { ManagerConfig } from './sections/config.ts'

export function apply(ctx: DasepContext, config: ManagerConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  let disposeHookRouter: (() => void) | undefined

  onStart(ctx, () => {
    disposeHookRouter = installHookRouter(ctx, config)
  })

  onStop(ctx, () => {
    // 卸载时注销 hook-router 的 DSH 事件订阅，不得残留副作用（C-6 / R1）
    disposeHookRouter?.()
    disposeHookRouter = undefined
  })
}
