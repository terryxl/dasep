/**
 * dasep-doc-pipeline —— 摄取链：目录扫描 → 解析 → 切片 → 交接入库（装配入口）。
 *
 * 本文件只保留三件事：插件 id（`name`）、配置形态（`DocPipelineConfig`，契约在
 * `sections/config.ts`）、装配入口（`apply`）。配置读取 / 手动摄取 / 扫描调度装配
 * 全部在 `sections/service.ts`（`loadConfig` / `ingestFile` / `startPipeline`）。
 */
import {
    onStart,
    onStop,
    type DasepContext,
} from '@dasep-ai/common'
import { startPipeline } from './sections/service.ts'
import type { DocPipelineConfig } from './sections/config.ts'

/** 重新导出公共入口（CHECKLIST：`ingestFile` 为手动指定兜底入口，`loadConfig` 为配置读取，
 *  `setDocScanEnabled` 为用户（UI）动态启停扫描的唯一入口）。 */
export { loadConfig, ingestFile, setDocScanEnabled } from './sections/service.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-doc-pipeline'

/** 重新导出契约类型（cordis / 外部消费方保持兼容）。 */
export type { DocPipelineConfig } from './sections/config.ts'

export function apply(ctx: DasepContext, config: DocPipelineConfig = {}) {
    ctx.dasepLogger?.info('已加载')

    let cleanup: (() => void) | undefined

    onStart(ctx, async () => {
        cleanup = await startPipeline(ctx, config)
    })

    onStop(ctx, () => {
        // 关闭 watch / 清 cron setTimeout 链；everyInterval 由 context 自动清理（C-6 / R1）
        cleanup?.()
        cleanup = undefined
    })
}
