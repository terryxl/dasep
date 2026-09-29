import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-workflow'

/** cordis.yml 中声明的全部配置项 */
export interface WorkflowConfig {
  /** 最大并发运行数（默认 5） */
  max_concurrent_runs?: number
  /** 步骤级重试次数（默认 2） */
  step_retry?: number
  /** 单步骤超时（默认 300000） */
  step_timeout_ms?: number
  /** 是否启用检查点断点续跑（默认 true） */
  enable_checkpoint?: boolean
  /** 幂等键保留时长（默认 24） */
  idempotency_ttl_hours?: number
  /** 是否启用 cron 定时触发（默认 true） */
  enable_cron_trigger?: boolean
}

export function apply(ctx: DasepContext, config: WorkflowConfig = {}) {
  ctx.logger.info('[dasep-workflow] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 25 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
