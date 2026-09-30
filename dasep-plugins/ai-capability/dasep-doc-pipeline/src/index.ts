/**
 * dasep-doc-pipeline —— 摄取链：目录扫描 → 解析 → 切片 → 交接入库。
 *
 * 配置主源：`app.json` 的 `docPipeline` 段（`ctx.dasepConfig.read('docPipeline')`），
 * cordis 静态 config 作兜底。两套目录（personal/tenant）各自独立调度与权限口径见
 * `scheduler.ts`。解析/切片经 `dasep-common` 契约（`dasep-doc-engine` 已注册 node 实现）。
 */

import {
    onStart,
    onStop,
    type DasepContext,
    type ParsedDocument,
    type DocPipelineConfig as DocPipelineAppConfig,
} from 'dasep-common'
import { startScanning } from './scheduler.ts'
import { parseAndChunk } from './pipeline.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-doc-pipeline'

/**
 * cordis 静态配置（兜底默认；**主配置源是 app.json 的 `docPipeline` 段**，经
 * `loadConfig` 读取覆盖）。字段为不透明对象——具体结构由 `DocPipelineAppConfig`
 * （`dasep-common` 契约）定义，此处仅作 cordis.yml 声明的 TS 对映。
 */
export interface DocPipelineConfig {
    parser?: object
    chunker?: object
    personal?: object
    tenant?: object
}

export function apply(ctx: DasepContext, config: DocPipelineConfig = {}) {
    ctx.dasepLogger?.info('已加载')

    let cleanup: (() => void) | undefined

    onStart(ctx, async () => {
        const cfg = (await loadConfig(ctx)) ?? (config as unknown as DocPipelineAppConfig)
        cleanup = startScanning(ctx, cfg)
        ctx.dasepLogger?.info('doc-pipeline 扫描调度已启动')
    })

    onStop(ctx, () => {
        // 关闭 watch / 清 cron setTimeout 链；everyInterval 由 context 自动清理（C-6 / R1）
        cleanup?.()
        cleanup = undefined
    })
}

/** 读取 app.json `docPipeline` 段；未注入配置存储返回 undefined。 */
export async function loadConfig(ctx: DasepContext): Promise<DocPipelineAppConfig | undefined> {
    if (!ctx.dasepConfig) return undefined
    return await ctx.dasepConfig.read<DocPipelineAppConfig>('docPipeline')
}

/**
 * 手动指定（兜底）：手动摄取单个文件（解析 + 切片 + 入库）。
 * 供桌面/其他插件在用户主动选择文件/目录时调用。
 */
export async function ingestFile(ctx: DasepContext, filePath: string): Promise<ParsedDocument> {
    const cfg = (await loadConfig(ctx)) ?? {}
    const doc = await parseAndChunk(cfg, filePath)
    if (ctx.dasepKnowledgeIngest) {
        await ctx.dasepKnowledgeIngest.ingest(doc)
    } else {
        ctx.dasepLogger?.warn(`切片已产出，待 knowledge-ingest 向量化：${filePath}`)
    }
    return doc
}
