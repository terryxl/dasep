/**
 * dasep-telemetry —— 会话链路遥测（装配入口）。
 *
 * 按插件源码组织规范（§3.1.1）：根目录只保留 index.ts，具体实现归入 `sections/` 与
 * `service/`。本文件只保留四段：**import → name → config（契约类型导出）→ apply**，
 * 不写任何业务实现。
 * - `service/collector.ts`：ConversationCollector 纯逻辑（事件聚合）。
 * - `sections/config.ts`：TelemetryConfig 契约。
 * - `sections/sink.ts`：SessionTelemetrySink 装配（上报 / 卸载；内部自建采集器并按开关决定是否装配）。
 */
import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { installTelemetrySink } from './sections/sink.ts'
import type { TelemetryConfig } from './sections/config.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-telemetry'

/** 重新导出契约类型（cordis / 外部消费方保持兼容）。 */
export type { TelemetryConfig } from './sections/config.ts'

/**
 * 装配入口：只做骨架（§3.1.1），业务逻辑全部在 `sections/` 与 `service/`。
 * 采集器构造与 `enabled` 开关判断下沉到 `sections/sink.ts` 的 installTelemetrySink。
 */
export function apply(ctx: DasepContext, config: TelemetryConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  let dispose: (() => void) | undefined

  onStart(ctx, () => {
    dispose = installTelemetrySink(ctx, config)?.dispose
  })

  onStop(ctx, () => {
    dispose?.()
    dispose = undefined
  })
}
