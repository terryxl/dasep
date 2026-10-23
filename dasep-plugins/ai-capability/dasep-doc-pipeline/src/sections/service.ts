/**
 * dasep-doc-pipeline 业务：配置读取 / 手动摄取 / 扫描调度装配（§3.1.1：业务逻辑与装配入口分离）。
 *
 * 配置主源：`app.json` 的 `docPipeline` 段（`ctx.dasepConfig.read('docPipeline')`），
 * cordis 静态 config 作兜底。两套目录（personal/tenant）各自独立调度与权限口径见
 * `scheduler.ts`。解析/切片经 `dasep-common` 契约（`dasep-doc-engine` 已注册 node 实现）。
 */
import {
    type DasepContext,
    type ParsedDocument,
    type DocPipelineConfig as DocPipelineAppConfig,
} from '@dasep-ai/common'
import type { DocPipelineConfig } from './config.ts'
import {
    startScanning,
    startScopeScanning,
    stopScopeScanning,
    isScopeScanning,
} from '../service/scheduler.ts'
import { parseAndChunk } from '../utils/pipeline.ts'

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

/**
 * 装配扫描调度（onStart 调用）：主配置源是 app.json `docPipeline` 段（`loadConfig`），
 * cordis 静态 config 兜底。返回 cleanup——关闭 watch / 清 cron setTimeout 链。
 */
export async function startPipeline(
    ctx: DasepContext,
    config: DocPipelineConfig = {},
): Promise<() => void> {
    const cfg = (await loadConfig(ctx)) ?? (config as unknown as DocPipelineAppConfig)
    const cleanup = startScanning(ctx, cfg)
    ctx.dasepLogger?.info('doc-pipeline 扫描调度装配完成（仅 enabled=true 的 scope 会启动）')
    return cleanup
}

/**
 * 用户（UI）动态启停某个 scope 的扫描——**启动扫描的唯一入口**。
 *
 * personal / tenant 独立：
 *  - `enabled=true` → 立即启动该 scope（首扫 + 周期 + watch），幂等；
 *  - `enabled=false` → 停止该 scope 的调度与监视（cleanup），幂等。
 *
 * 返回该 scope 的最新运行状态。调用方（宿主 / UI 桥）先判 `ctx.dasepConfig`
 * 是否存在（不存在则仅内存状态生效，不落配置）。
 */
export async function setDocScanEnabled(
    ctx: DasepContext,
    scope: 'personal' | 'tenant',
    enabled: boolean,
): Promise<{ scope: 'personal' | 'tenant'; enabled: boolean }> {
    const cfg = (await loadConfig(ctx)) ?? {}
    if (enabled) {
        startScopeScanning(ctx, cfg, scope)
    } else {
        stopScopeScanning(ctx, scope)
    }
    return { scope, enabled: isScopeScanning(scope) }
}
