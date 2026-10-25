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

import { nextCronRun, getDefaultLogger } from '@dasep-ai/common'
import type { AutomationStore } from './automation-store.js'
import type { Automation, AutomationRun, RunTriggerType } from './automation.types.js'

/** 进程级默认 logger（调度触发 / 补算 next_run_at 都要留痕，scope 独立）。 */
const log = () => getDefaultLogger('dasep-automation-scheduler')

/** 把 "HH:mm" → { min, hour }（cron 用：min=分、hour=时）；非法回落 {0,0}。 */
function timeParts(time: string): { min: number; hour: number } {
    const m = /^(\d{1,2}):(\d{2})$/.exec(time)
    if (m === null) return { min: 0, hour: 0 }
    return { min: Number(m[2]), hour: Number(m[1]) } // "18:00" → min=0, hour=18
}

/** 前端 weekdays（0=周一…6=周日）→ cron dow（0=周日）：(w+1)%7。 */
function toCronDow(weekdays: readonly number[]): string {
    if (weekdays.length === 0) return '*'
    return weekdays.map(w => String((w + 1) % 7)).join(',')
}

/** 7 天为一个「周块」的序号（用于 biweekly 奇偶过滤）。 */
function weekBlock(ms: number): number {
    return Math.floor(ms / (7 * 86400000))
}

/** 时刻所在星期的前端索引（0=周一…6=周日）；weekdays 空 = 每天允许。 */
function weekdayAllowed(weekdays: readonly number[], d: Date): boolean {
    if (weekdays.length === 0) return true
    const fw = (d.getDay() + 6) % 7 // Date.getDay(): 0=周日 → 前端 0=周一
    return weekdays.includes(fw)
}

/**
 * 计算下一次应执行的时刻（epoch ms）。
 * @returns 下次执行时刻；null = 不再调度（单次已过 / 无法表达）。
 * @throws 无效 cron（如无匹配）——调用方应 catch。
 */
export function computeNextRun(a: Automation, from: Date): number | null {
    const f = a.frequency
    // 无频率（创建后等模型生成）→ 不再调度，由模型回填频率后重新计算。
    if (f === null) return null
    if (f.mode === 'interval') {
        const hours = Number(f.intervalHours)
        // 整数毫秒：避免 1 分钟 = 1/60 小时这类浮点（59999.999…）导致的毫秒级漂移。
        const step = Math.round((hours > 0 ? hours : 1) * 3600000)
        // 从上次执行时刻起算（没有则从现在），每次 +intervalHours，找第一个严格大于 from 且星期允许的时刻。
        const base = a.lastRunAt ?? from.getTime()
        let t = base + step
        for (let i = 0; i < 100000; i++) {
            if (t > from.getTime() && weekdayAllowed(f.weekdays, new Date(t))) return t
            t += step
        }
        return null
    }
    const { min, hour } = timeParts(f.time)
    switch (f.kind) {
        case 'once': {
            if (f.onceAt === '') return null
            const t = new Date(f.onceAt).getTime()
            return t > from.getTime() ? t : null // 已过 → 不再调度
        }
        case 'daily':
            return nextCronRun(`${min} ${hour} * * *`, from).getTime()
        case 'weekly': {
            const dow = toCronDow(f.weekdays)
            return nextCronRun(`${min} ${hour} * * ${dow}`, from).getTime()
        }
        case 'biweekly': {
            const dow = toCronDow(f.weekdays)
            const expr = `${min} ${hour} * * ${dow}`
            const baseWeek = weekBlock(a.createdAt)
            let d = nextCronRun(expr, from)
            for (let i = 0; i < 400; i++) {
                if ((weekBlock(d.getTime()) - baseWeek) % 2 === 0) return d.getTime()
                d = nextCronRun(expr, d)
            }
            return null
        }
        case 'monthly':
            return nextCronRun(`${min} ${hour} ${f.monthlyDay || '1'} * *`, from).getTime()
        case 'yearly':
            return nextCronRun(`${min} ${hour} ${f.day || '1'} ${f.month || '1'} *`, from).getTime()
    }
}

/** 时刻是否在有效期（longTerm=true 恒有效；否则须落在 start~end 区间）。 */
function validityApplies(a: Automation, at: number): boolean {
    const v = a.validity
    if (v.longTerm) return true
    if (v.start !== '') { const s = new Date(v.start).getTime(); if (at < s) return false }
    if (v.end !== '') { const e = new Date(v.end).getTime(); if (at > e) return false }
    return true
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
