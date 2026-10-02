/**
 * dasep-model-router —— 模型路由与密钥托管（装配入口）。
 *
 * 本文件只保留三件事：插件 id（`name`）、配置形态（`ModelRouterConfig`，契约在
 * `sections/config.ts`）、装配入口（`apply`）。内存凭据桥装配在 `sections/bridge.ts`
 * （`installModelBridge`）。
 */
import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { installModelBridge } from './sections/bridge.ts'
import type { ModelRouterConfig } from './sections/config.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-model-router'

/** 重新导出契约类型（cordis / 外部消费方保持兼容）。 */
export type { ModelRouterConfig } from './sections/config.ts'

export function apply(ctx: DasepContext, config: ModelRouterConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  let dispose: (() => void) | undefined

  onStart(ctx, () => {
    dispose = installModelBridge(ctx, config)
  })

  onStop(ctx, () => {
    dispose?.()
    dispose = undefined
  })
}
