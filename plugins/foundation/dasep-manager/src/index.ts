import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { createHookRouter } from './hook-router'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-manager'

/** cordis.yml 中声明的全部配置项 */
export interface ManagerConfig {
  /** 遥测总开关；真正的执行点在 dasep-telemetry（默认 true） */
  enable_telemetry?: boolean
  /** 是否从管控面拉取三类模型配置并广播（默认 true） */
  enable_model_config_push?: boolean
  /** 模型配置拉取周期（默认 300000） */
  model_config_pull_interval_ms?: number
  /** 是否承接内核事件并广播为 dasep 钩子事件（默认 true） */
  enable_hook_router?: boolean
  /** 全局覆写开关集合（护栏、限额、上报等）（默认 {}） */
  feature_flags?: Record<string, unknown>
}

export function apply(ctx: DasepContext, config: ManagerConfig = {}) {
  ctx.logger.info('[dasep-manager] 已加载')

  let disposeHookRouter: (() => void) | undefined

  onStart(ctx, () => {
    // hook-router：订阅 DSH 内核原生事件 → 翻译 → 扇出 dasep 钩子（PLUGIN §4 第 1 项 ③）。
    // skill-guard 等订阅方在各自 apply 里 ctx.on('before_invoke_skill'|...) 挂载，扇出天然命中。
    if (config.enable_hook_router !== false) {
      const router = createHookRouter(ctx)
      disposeHookRouter = router.mount()
    }
  })

  onStop(ctx, () => {
    // 卸载时注销 hook-router 的 DSH 事件订阅，不得残留副作用（C-6 / R1）
    disposeHookRouter?.()
    disposeHookRouter = undefined
  })
}
