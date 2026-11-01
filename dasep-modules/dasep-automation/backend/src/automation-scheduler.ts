/**
 * 自动化调度器 —— `automation-scheduler.ts`
 *
 * 把 `Automation.frequency` 映射为 cron 表达式（用 `@dasep-ai/common` 的 `nextCronRun`，
 * 零依赖纯函数），算出 `next_run_at` 落库；用 setTimeout 链周期扫描
 * `enabled=1 & next_run_at<=now & 在有效期内` 的自动化，触发执行（triggerType='schedule'），
 * 触发后重算 next_run_at。
 *
 * 不做独立线程：Node 事件循环 + setTimeout 链即可（无需 cron 运行时依赖，同 doc-pipeline）。
 * 并发防护：内存 inFlight 集合防止同一自动化在扫描间隙被重复触发。
 */

import { computeNextRunAt, getDefaultLogger, isWithinValidity } from '@dasep-ai/common'
import type { AutomationStore } from './automation-store.js'
import type { Automation, AutomationRun, RunTriggerType } from './automation.types.js'

/** 进程级默认 logger（调度触发 / 补算 next_run_at 都要留痕，scope 独立）。 */
const log = () => getDefaultLogger('dasep-automation-scheduler')

/**
 * 计算下一次应执行的时刻（epoch ms）。
 *
 * 时间数学本身在 `@dasep-ai/common` 的 `computeNextRunAt`（与数字员工 Routine 共用同一份
 * 频率语义）；这里只做「Automation 行 → 计算上下文」的适配。
 *
 * @returns 下次执行时刻；null = 不再调度（单次已过 / 无法表达）。
 * @throws 无效 cron（如无匹配）——调用方应 catch。
 */
export function computeNextRun(a: Automation, from: Date): number | null {
    return computeNextRunAt(a.frequency, { from, createdAt: a.createdAt, lastRunAt: a.lastRunAt })
}

/** 时刻是否在有效期（longTerm=true 恒有效；否则须落在 start~end 区间）。 */
function validityApplies(a: Automation, at: number): boolean {
    return isWithinValidity(a.validity, at)
}

/** 调度器依赖：store + 执行入口（装配侧复用 runner）。 */
export interface SchedulerDeps {
    store: AutomationStore
    run(automation: Automation, opts: { triggerType: RunTriggerType; provider?: string; model?: string }): Promise<AutomationRun>
}

export interface AutomationScheduler {
    start(): void
    stop(): void
    /** 手动触发一轮扫描（测试 / 开机立即对齐用）。 */
    tickNow(): Promise<void>
}

/** 扫描间隔（ms）：每分钟。 */
const SCAN_MS = 60_000

/** 创建调度器。 */
export function createAutomationScheduler(deps: SchedulerDeps): AutomationScheduler {
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    const inFlight = new Set<string>()

    async function tick(): Promise<void> {
        if (stopped) return
        let automations: readonly Automation[]
        try {
            automations = await deps.store.list()
        } catch {
            return // 库暂不可读：本 tick 静默跳过
        }
        const now = Date.now()
        for (const a of automations) {
            if (inFlight.has(a.automationId)) continue
            // 缺失 next_run_at → 补算落库（本 tick 不触发，等下一轮）。
            if (a.nextRunAt === undefined || a.nextRunAt === null) {
                try {
                    await deps.store.scheduleNext(a.automationId, computeNextRun(a, new Date(now)))
                } catch {
                    await deps.store.scheduleNext(a.automationId, null) // 无法表达 → 停止调度
                }
                continue
            }
            // 停用 → 跳过。⚠️ 不按 status==='running' 拦：进程重启后可能残留 running，
            // 拦了就再也不自动执行；同进程并发重入由 inFlight 防。
            if (!a.enabled) continue
            // 无频率（创建后等模型生成）→ 不调度，保持 next_run_at 空。
            if (a.frequency === null) continue
            if (a.nextRunAt > now) continue
            if (!validityApplies(a, now)) {
                try {
                    await deps.store.scheduleNext(a.automationId, computeNextRun(a, new Date(now)))
                } catch {
                    await deps.store.scheduleNext(a.automationId, null)
                }
                continue
            }
            // 到点：触发（schedule），防并发重复。
            inFlight.add(a.automationId)
            log().info('自动化调度触发', {
                where: 'dasep-modules/dasep-automation/backend/src/automation-scheduler.ts#tick',
                fields: { automationId: a.automationId, name: a.name, dueAt: a.nextRunAt, now, mode: a.frequency.mode },
            })
            void (async () => {
                try {
                    await deps.run(a, { triggerType: 'schedule' })
                } catch {
                    // run 本身不抛（runner 收尾为 error run），这里兜底不中断其它任务
                } finally {
                    try {
                        const after = await deps.store.get(a.automationId)
                        const n = computeNextRun(after ?? a, new Date(Date.now()))
                        await deps.store.scheduleNext(a.automationId, n)
                    } catch {
                        await deps.store.scheduleNext(a.automationId, null)
                    }
                    inFlight.delete(a.automationId)
                }
            })()
        }
    }

    return {
        start() {
            if (timer !== null) return
            stopped = false
            // 进程重启后可能残留 status='running'（执行态未收尾），先清回 idle，
            // 否则这些任务永远不会再被调度触发。
            void deps.store.resetRunningStatus().catch(() => {})
            const loop = async () => {
                await tick()
                if (stopped) return
                timer = setTimeout(loop, SCAN_MS)
            }
            void loop()
        },
        stop() {
            stopped = true
            if (timer !== null) {
                clearTimeout(timer)
                timer = null
            }
        },
        async tickNow() {
            await tick()
        },
    }
}
