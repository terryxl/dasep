/**
 * 扫描调度：两套目录各自独立配置 + 周期扫描（首扫 + everyInterval）。
 *
 * 权限口径（docs/dasep/RAG-INGEST.zh.md §8.1）：
 *  - **personal**：无权限判定，配了定时即扫（单机/云上都一样）；
 *  - **tenant**：**创建定时器时**判定 `maintain-enterprise-knowledge` 权限，无权限不建
 *    定时器（fail-closed，不静默）；已建定时器扫描时不再判。
 *
 * 增量：指纹（mtime+size）落盘 `ctx.dasepDocIngestState`；未注入用内存兜底（显式说明）。
 * 入库交接：切片产出后调 `ctx.dasepKnowledgeIngest.ingest/remove`；未装配则记日志降级。
 */

import {
    USER_PERMISSIONS_KEY,
    createPermissionAccess,
    everyInterval,
    type DasepContext,
    type DocIngestState,
    type DocPipelineConfig,
    type GetPermissionsDto,
} from 'dasep-common'
import { scanDirectory } from './scanner.ts'
import { parseAndChunk } from './pipeline.ts'

/** 默认扫描周期（秒）。 */
const DEFAULT_INTERVAL_SECONDS = 3600

/** 模块级内存状态兜底（`ctx.dasepDocIngestState` 未注入时用；进程内去重，重启全扫）。 */
const memoryState = new Map<string, DocIngestState>()

/** 启动两套目录的扫描调度。 */
export function startScanning(ctx: DasepContext, cfg: DocPipelineConfig): void {
    const intervalOf = (s: DocPipelineConfig['personal']): number =>
        s?.schedule?.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS

    // personal：无权限判定，配了定时即扫
    const personalDir = cfg.personal?.dir ?? process.cwd()
    scheduleScope(ctx, cfg, 'personal', personalDir, intervalOf(cfg.personal))

    // tenant：须有维护企业知识库权限才创建定时器
    if (cfg.tenant?.dir) {
        if (hasEnterprisePermission(ctx)) {
            scheduleScope(ctx, cfg, 'tenant', cfg.tenant.dir, intervalOf(cfg.tenant))
        } else {
            ctx.dasepLogger?.warn('无「维护企业知识库」权限，未创建上云目录扫描定时器（tenant）')
        }
    }
}

/** 是否持有维护企业知识库权限（fail-closed：无权限清单即 false）。 */
function hasEnterprisePermission(ctx: DasepContext): boolean {
    const raw = ctx.dasepSecrets?.get(USER_PERMISSIONS_KEY) as GetPermissionsDto | undefined
    if (!raw?.permissions) return false
    const access = createPermissionAccess(raw.permissions, raw.revision)
    return access.has('maintain-enterprise-knowledge')
}

/** 为单个 scope 安排调度：立即首扫 + 周期扫描。 */
function scheduleScope(
    ctx: DasepContext,
    cfg: DocPipelineConfig,
    scope: 'personal' | 'tenant',
    dir: string,
    intervalSeconds: number,
): void {
    const run = (): Promise<void> => runScan(ctx, cfg, scope, dir)
    // 首扫立即执行（失败只记日志，不阻断后续周期）
    void run().catch((err) => {
        ctx.dasepLogger?.error(`[doc-pipeline] ${scope} 首扫失败：${(err as Error)?.message ?? String(err)}`)
    })
    // 周期扫描（异常由 everyInterval 内部上报宿主，不中断后续周期）
    everyInterval(ctx, Math.max(1, Math.floor(intervalSeconds)) * 1000, run)
}

/** 一次完整扫描：白名单 → 指纹增量 → 解析切片 → 入库 → 落盘状态。 */
export async function runScan(
    ctx: DasepContext,
    cfg: DocPipelineConfig,
    scope: 'personal' | 'tenant',
    dir: string,
): Promise<void> {
    const state = await loadState(ctx, scope)
    const fingerprints = state.fingerprints
    const prev = new Map(Object.entries(fingerprints))
    const files = await scanDirectory(dir)
    const seen = new Set<string>()
    let changed = 0
    let removed = 0

    for (const f of files) {
        seen.add(f.path)
        const cur = { mtime: f.mtime, size: f.size }
        const prevFp = prev.get(f.path)
        if (prevFp && prevFp.mtime === cur.mtime && prevFp.size === cur.size) continue // 未变
        try {
            const doc = await parseAndChunk(cfg, f.path)
            if (ctx.dasepKnowledgeIngest) {
                await ctx.dasepKnowledgeIngest.ingest(doc)
            } else {
                ctx.dasepLogger?.warn(`切片已产出，待 knowledge-ingest 向量化：${f.path}`)
            }
            fingerprints[f.path] = cur
            changed++
        } catch (err) {
            ctx.dasepLogger?.error(`[doc-pipeline] 解析失败 ${f.path}：${(err as Error)?.message ?? String(err)}`)
        }
    }

    // 删除：指纹里存在但目录里已不存在的文件 → 移除向量/索引 + 清指纹
    for (const [path] of prev) {
        if (seen.has(path)) continue
        try {
            if (ctx.dasepKnowledgeIngest) {
                await ctx.dasepKnowledgeIngest.remove(path, { scope })
            }
        } catch (err) {
            ctx.dasepLogger?.warn(`[doc-pipeline] 移除失败 ${path}：${(err as Error)?.message ?? String(err)}`)
        }
        delete fingerprints[path]
        removed++
    }

    state.lastScan = Date.now()
    await saveState(ctx, scope, state)
    // 批量落盘索引（knowledge-ingest 攒批；未提供 flush 则跳过）
    try {
        await ctx.dasepKnowledgeIngest?.flush?.()
    } catch (err) {
        ctx.dasepLogger?.warn(`[doc-pipeline] 索引落盘失败：${(err as Error)?.message ?? String(err)}`)
    }
    ctx.dasepLogger?.info(`[doc-pipeline] ${scope} 扫描完成：${changed} 变更 / ${removed} 移除 / 共 ${seen.size} 文件`)
}

/** 读取摄取状态（宿主 store 优先；未注入用内存兜底；每 scope 一文件/一内存条目）。 */
async function loadState(ctx: DasepContext, scope: string): Promise<DocIngestState> {
    if (ctx.dasepDocIngestState) {
        return (await ctx.dasepDocIngestState.load(scope)) ?? { fingerprints: {}, lastScan: 0 }
    }
    return memoryState.get(scope) ?? { fingerprints: {}, lastScan: 0 }
}

/** 保存摄取状态。 */
async function saveState(ctx: DasepContext, scope: string, state: DocIngestState): Promise<void> {
    if (ctx.dasepDocIngestState) {
        await ctx.dasepDocIngestState.save(scope, state)
    } else {
        memoryState.set(scope, state)
    }
}
