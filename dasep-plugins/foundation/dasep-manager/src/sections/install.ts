/**
 * dasep-manager 业务：hook-router 装配（§3.1.1：业务逻辑与装配入口分离）。
 *
 * hook-router：订阅 DSH 内核原生事件 → 翻译 → 扇出 dasep 钩子（PLUGIN §4 第 1 项 ③）。
 * skill-guard 等订阅方在各自 apply 里 ctx.on('before_invoke_skill'|...) 挂载，扇出天然命中。
 */
import type { DasepContext } from '@dasep-ai/common'
import { createHookRouter } from '../service/hook-router.ts'
import type { ManagerConfig } from './config.ts'

/**
 * 按配置装配 hook-router。`enable_hook_router === false` 时返回 undefined（不挂载）；
 * 否则创建路由并 mount，返回注销函数（卸载时注销 DSH 事件订阅，不得残留副作用）。
 */
export function installHookRouter(
  ctx: DasepContext,
  config: ManagerConfig,
): (() => void) | undefined {
  if (config.enable_hook_router === false) return undefined
  const router = createHookRouter(ctx)
  return router.mount()
}
