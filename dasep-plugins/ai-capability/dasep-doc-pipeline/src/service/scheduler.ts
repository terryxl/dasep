/**
 * 扫描调度：两套目录各自独立配置 + 周期扫描（首扫 + interval/cron）+ 可选目录监视。
 *
 * 权限口径（docs/dasep/rag-ingest.zh.md §8.1）：
 *  - **personal**：无权限判定，配了定时即扫（单机/云上都一样）；
 *  - **tenant**：**创建定时器时**判定 `maintain-enterprise-knowledge` 权限，无权限不建
 *    定时器（fail-closed，不静默）；已建定时器扫描时不再判。
 *
 * 启动开关（`DocSourceConfig.enabled`，personal / tenant 独立）：
 *  - 缺省 / false = **关闭**：不首扫、不建定时器、不 watch；
 *  - 由用户在 UI 上打开后，经宿主暴露的 `setDocScanEnabled(scope, true)` 动态启动
 *    （`startScopeScanning`），关闭则停掉该 scope 的调度与监视（`stopScopeScanning`）。
 *
 * 调度形态（`DocScheduleConfig`，app.json `docPipeline.*.schedule`）：
 *  - `mode='cron'` + `cron` 表达式 → `nextCronRun`（dasep-common utils）算下次触发，setTimeout 链；
 *  - 否则走 `interval`（固定间隔秒，缺省 3600）；
 *  - `watch.enabled=true` → `fs.watch` 目录变更防抖触发增量扫描（失败记 warn 降级，不影响定时）。
 *
 * 增量：指纹（mtime+size）落盘 `ctx.dasepDocIngestState`；未注入用内存兜底（显式说明）。
 * 入库交接：切片产出后调 `ctx.dasepKnowledgeIngest.ingest/remove`；未装配则记日志降级。
 */

import {
    USER_PERMISSIONS_KEY,
    createPermissionAccess,
    everyInterval,
    nextCronRun,
    type DasepContext,
    type DocIngestState,
    type DocPipelineConfig,
    type DocSourceConfig,
    type GetPermissionsDto,
} from '@dasep-ai/common'
import { watch } from 'node:fs'
import { scanDirectory } from '../utils/scanner.ts'
import { parseAndChunk } from '../utils/pipeline.ts'

/** 默认扫描周期（秒）。 */
const DEFAULT_INTERVAL_SECONDS = 3600
/** watch 变更防抖窗口（毫秒）：目录批量落盘时合并为一次扫描。 */
const WATCH_DEBOUNCE_MS = 2000

/** 模块级内存状态兜底（`ctx.dasepDocIngestState` 未注入时用；进程内去重，重启全扫）。 */
const memoryState = new Map<string, DocIngestState>()

/** 各 scope 当前活动的扫描调度（cleanup 表）：`setDocScanEnabled(scope, true)` 时登记，关闭时注销。 */
const activeScans = new Map<string, () => void>()

/**
 * 启动两套目录的扫描调度。返回清理函数（关 watch、清 cron setTimeout 链），
 * 供插件 `onStop` 调用——避免进程退出后残留定时器/文件监听。
 *
 * **只启动 `enabled=true` 的 scope**：personal / tenant 独立开关，缺省关闭——
 * 用户未在 UI 打开前，不首扫、不建定时器（避免 dev 环境全仓库扫描刷日志）。
 */
export function startScanning(ctx: DasepContext, cfg: DocPipelineConfig): () => void {
    const cleanup: Array<() => void> = []

    // personal：无权限判定，enabled 才扫
    if (cfg.personal?.enabled === true) {
        startScopeScanning(ctx, cfg, 'personal')
        cleanup.push(() => stopScopeScanning(ctx, 'personal'))
    } else {
        ctx.dasepLogger?.info('[doc-pipeline] personal 扫描未启用（enabled=false，默认关闭），跳过调度')
    }

    // tenant：enabled 且须有维护企业知识库权限才创建定时器
    if (cfg.tenant?.enabled === true) {
        if (hasEnterprisePermission(ctx)) {
            startScopeScanning(ctx, cfg, 'tenant')
            cleanup.push(() => stopScopeScanning(ctx, 'tenant'))
        } else {
            ctx.dasepLogger?.warn('无「维护企业知识库」权限，未创建上云目录扫描定时器（tenant）')
        }
    } else {
        ctx.dasepLogger?.info('[doc-pipeline] tenant 扫描未启用（enabled=false，默认关闭），跳过调度')
    }

    return () => {
        for (const fn of cleanup) {
            try {
                fn()
            } catch (err) {
                ctx.dasepLogger?.warn(`[doc-pipeline] 清理调度资源失败：${(err as Error)?.message ?? String(err)}`)
            }
        }
    }
}

/**
 * 动态启动单个 scope 的扫描（用户在 UI 打开开关时经宿主调用）。
 * 幂等：该 scope 已在扫描中则直接返回；启动成功登记到活动表。
 * 返回当前是否处于扫描中。
 */
export function startScopeScanning(
    ctx: DasepContext,
    cfg: DocPipelineConfig,
    scope: 'personal' | 'tenant',
): boolean {
    if (activeScans.has(scope)) {
        ctx.dasepLogger?.info(`[doc-pipeline] ${scope} 扫描已在运行，跳过重复启动`)
        return true
    }
    const source = scope === 'personal' ? cfg.personal : cfg.tenant
    const dir = source?.dir ?? process.cwd()
    const cleanup = scheduleScope(ctx, cfg, scope, dir, source)
    activeScans.set(scope, cleanup)
    ctx.dasepLogger?.info(`[doc-pipeline] ${scope} 扫描已启动（dir=${dir}）`)
    return true
}

/**
 * 动态停止单个 scope 的扫描（用户在 UI 关闭开关时经宿主调用）。
 * 幂等：未在扫描中则直接返回。返回当前是否仍处于扫描中。
 */
export function stopScopeScanning(ctx: DasepContext, scope: 'personal' | 'tenant'): boolean {
    const cleanup = activeScans.get(scope)
    if (!cleanup) {
        ctx.dasepLogger?.info(`[doc-pipeline] ${scope} 扫描未在运行，无需停止`)
        return false
    }
    activeScans.delete(scope)
    try {
        cleanup()
    } catch (err) {
        ctx.dasepLogger?.warn(`[doc-pipeline] ${scope} 停止扫描失败：${(err as Error)?.message ?? String(err)}`)
    }
    ctx.dasepLogger?.info(`[doc-pipeline] ${scope} 扫描已停止`)
    return false
}

/** 当前 scope 的扫描是否在运行（供 UI 状态回显）。 */
export function isScopeScanning(scope: 'personal' | 'tenant'): boolean {
    return activeScans.has(scope)
}

/** 是否持有维护企业知识库权限（fail-closed：无权限清单即 false）。 */
function hasEnterprisePermission(ctx: DasepContext): boolean {
    const raw = ctx.dasepSecrets?.get(USER_PERMISSIONS_KEY) as GetPermissionsDto | undefined
    if (!raw?.permissions) return false
    const access = createPermissionAccess(raw.permissions, raw.revision)
    return access.has('maintain-enterprise-knowledge')
}

/**
 * 为单个 scope 安排调度：立即首扫 + 周期扫描（interval 或 cron）+ 可选目录监视。
 * 返回该 scope 的清理函数。
 */
function scheduleScope(
    ctx: DasepContext,
    cfg: DocPipelineConfig,
    scope: 'personal' | 'tenant',
    dir: string,
    source: DocSourceConfig | undefined,
): () => void {
    const run = (): Promise<void> => runScan(ctx, cfg, scope, dir)
    const cleanup: Array<() => void> = []

    // 首扫立即执行（失败只记日志，不阻断后续周期）
    void run().catch((err) => {
        ctx.dasepLogger?.error(`[doc-pipeline] ${scope} 首扫失败：${(err as Error)?.message ?? String(err)}`)
    })

    // 周期调度：cron 优先，否则 interval
    if (source?.schedule?.mode === 'cron' && source.schedule.cron) {
        const timers = new Set<ReturnType<typeof setTimeout>>()
        const tick = (): void => {
            let next: Date
            try {
                next = nextCronRun(source.schedule!.cron!)
            } catch (err) {
                ctx.dasepLogger?.error(
                    `[doc-pipeline] ${scope} cron 表达式非法或 5 年内无匹配，改用 interval：${(err as Error)?.message ?? String(err)}`,
                )
                timers.add(setTimeout(runCronFallback, DEFAULT_INTERVAL_SECONDS * 1000))
                return
            }
            const delay = Math.max(1000, next.getTime() - Date.now())
            timers.add(
                setTimeout(() => {
                    void run().catch((err) => {
                        ctx.dasepLogger?.error(`[doc-pipeline] ${scope} 周期扫描失败：${(err as Error)?.message ?? String(err)}`)
                    })
                    tick() // 触发后重算下一次
                }, delay),
            )
        }
        const runCronFallback = (): void => {
            void run().catch((err) => {
                ctx.dasepLogger?.error(`[doc-pipeline] ${scope} 周期扫描失败：${(err as Error)?.message ?? String(err)}`)
            })
            tick()
        }
        tick()
        cleanup.push(() => {
            for (const t of timers) clearTimeout(t)
            timers.clear()
        })
    } else {
        const intervalSeconds = source?.schedule?.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS
        const stop = everyInterval(ctx, Math.max(1, Math.floor(intervalSeconds)) * 1000, run)
        cleanup.push(stop)
    }

    // 目录监视（可选；变更防抖后增量扫描）。watch 失败不阻断定时扫描，显式降级记 warn。
    if (source?.watch?.enabled) {
        const stopWatch = watchDirectory(ctx, dir, run)
        if (stopWatch) cleanup.push(stopWatch)
    }

    return () => {
        for (const fn of cleanup) {
            try {
                fn()
            } catch (err) {
                ctx.dasepLogger?.warn(`[doc-pipeline] ${scope} 清理失败：${(err as Error)?.message ?? String(err)}`)
            }
        }
    }
}

/** 目录变更监视：fs.watch（recursive，平台尽力）→ 防抖触发扫描。失败返回 undefined（显式降级）。 */
function watchDirectory(
    ctx: DasepContext,
    dir: string,
    run: () => Promise<void>,
): (() => void) | undefined {
    let debounce: ReturnType<typeof setTimeout> | undefined
    let closed = false

    let watcher: ReturnType<typeof watch>
    try {
        watcher = watch(dir, { recursive: true }, () => {
            if (closed) return
            clearTimeout(debounce)
            debounce = setTimeout(() => {
                void run().catch((err) => {
                    ctx.dasepLogger?.warn(`[doc-pipeline] 目录变更扫描失败：${(err as Error)?.message ?? String(err)}`)
                })
            }, WATCH_DEBOUNCE_MS)
        })
    } catch (err) {
        // Windows 上 recursive watch 对部分网络盘/权限目录可能失败——降级为不监视，不影响定时
        ctx.dasepLogger?.warn(`[doc-pipeline] 目录监视不可用（${dir}），仅定时扫描：${(err as Error)?.message ?? String(err)}`)
        return undefined
    }
    watcher.on('error', (err) => {
        ctx.dasepLogger?.warn(`[doc-pipeline] 目录监视出错（${dir}）：${(err as Error)?.message ?? String(err)}`)
    })
    ctx.dasepLogger?.info(`[doc-pipeline] 目录监视已启用：${dir}`)
    return () => {
        closed = true
        clearTimeout(debounce)
        watcher.close()
    }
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
