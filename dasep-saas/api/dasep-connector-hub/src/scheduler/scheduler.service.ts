/**
 * `SchedulerService` —— 通用定时器（封装 `@nestjs/schedule` 的 SchedulerRegistry）。
 *
 * 定位：connector-hub 的基础设施层，供三方拉取、hooks 补偿、后台刷新等业务**编程式**注册 /
 * 更新 / 停止定时任务（而非静态 @Cron 装饰器），这样任务可由运行时配置（数据库/配置中心）
 * 动态驱动。
 *
 * 能力：
 *  - interval / cron / timeout 三类任务；
 *  - 运行时动态 `register` / `update` / `start` / `stop` / `remove`；
 *  - **错误隔离**：单个任务 handler 抛错不中断调度，记 error 日志并更新状态；
 *  - **可观测**：`list()` 返回每个任务的下次触发 / 上次运行 / 失败原因 / 运行次数。
 */
import { Injectable, Logger } from '@nestjs/common'
import { SchedulerRegistry } from '@nestjs/schedule'
import { CronJob } from 'cron'
import type { TaskPatch, TaskSpec, TaskState, TaskType } from './scheduler.types.ts'

interface RegisteredTask {
    spec: TaskSpec
    handler: () => void | Promise<void>
    stats: {
        nextRunAt?: number
        lastRunAt?: number | null
        runCount: number
        lastRunOk?: boolean | null
        lastError?: string | null
    }
}

@Injectable()
export class SchedulerService {
    private readonly log = new Logger(SchedulerService.name)
    private readonly tasks = new Map<string, RegisteredTask>()

    constructor(private readonly registry: SchedulerRegistry) {}

    /** 注册任务（同 Id 重复调用视为更新，见 `update`）。默认注册即启用。 */
    register(spec: TaskSpec, handler: () => Promise<void> | void): void {
        if (!spec?.id || !spec?.type) {
            throw new Error(`[scheduler] 任务规格非法：id/type 必填（id=${spec?.id}, type=${spec?.type}）`)
        }
        const existing = this.tasks.get(spec.id)
        if (existing) {
            // 已存在：仅更新 handler 与规格（不清统计），保持原启停状态
            existing.spec = { ...existing.spec, ...spec }
            existing.handler = handler
            return
        }
        this.tasks.set(spec.id, {
            spec,
            handler,
            stats: { lastRunAt: null, runCount: 0, lastRunOk: null, lastError: null },
        })
        if (spec.enabled !== false) {
            this.schedule(spec.id)
        } else {
            this.log.warn(`[scheduler] 任务已注册但未启用：${spec.id}`)
        }
        this.log.log(`[scheduler] 已注册任务 ${spec.id}（${describeSchedule(spec)}）`)
    }

    /** 更新任务调度参数；`enabled=false` 会停止该任务，`true` 会重新启动。 */
    update(id: string, patch: TaskPatch): void {
        const t = this.tasks.get(id)
        if (!t) throw new Error(`[scheduler] 更新失败：任务不存在 ${id}`)
        t.spec = { ...t.spec, ...patch }
        this.removeTimer(id)
        if (t.spec.enabled !== false) this.schedule(id)
        else this.log.warn(`[scheduler] 任务已停止：${id}`)
    }

    /** 启动任务（若未启用）。 */
    start(id: string): void {
        const t = this.tasks.get(id)
        if (!t) throw new Error(`[scheduler] 启动失败：任务不存在 ${id}`)
        t.spec.enabled = true
        this.removeTimer(id)
        this.schedule(id)
    }

    /** 停止任务（保留注册与统计，可 `start` 恢复）。 */
    stop(id: string): void {
        const t = this.tasks.get(id)
        if (!t) throw new Error(`[scheduler] 停止失败：任务不存在 ${id}`)
        t.spec.enabled = false
        this.removeTimer(id)
    }

    /** 移除任务（含定时器与统计）。 */
    remove(id: string): void {
        this.removeTimer(id)
        this.tasks.delete(id)
    }

    /** 任务运行状态快照（可观测 / 诊断）。 */
    list(): TaskState[] {
        return [...this.tasks.entries()].map(([id, t]) => this.toState(id, t))
    }

    /** 单任务状态（不存在返回 undefined）。 */
    get(id: string): TaskState | undefined {
        const t = this.tasks.get(id)
        return t ? this.toState(id, t) : undefined
    }

    // ---- internal ----

    private toState(id: string, t: RegisteredTask): TaskState {
        const s = t.spec
        const running = this.isRunning(id)
        const next = this.nextRunAt(id, t)
        return {
            id,
            type: s.type,
            schedule: describeSchedule(s),
            enabled: running || s.enabled !== false,
            nextRunAt: next,
            lastRunAt: t.stats.lastRunAt,
            runCount: t.stats.runCount,
            lastRunOk: t.stats.lastRunOk,
            lastError: t.stats.lastError,
        }
    }

    private schedule(id: string): void {
        const t = this.tasks.get(id)
        if (!t) return
        const s = t.spec
        const run = (): void => {
            // 错误隔离：handler 抛错不中断调度，记 error + 更新状态
            t.stats.lastRunAt = Date.now()
            Promise.resolve()
                .then(() => t.handler())
                .then(() => {
                    t.stats.lastRunOk = true
                    t.stats.lastError = null
                })
                .catch((err: unknown) => {
                    t.stats.lastRunOk = false
                    t.stats.lastError = (err as Error)?.message ?? String(err)
                    this.log.error(`[scheduler] 任务 ${id} 运行失败：${t.stats.lastError}`)
                })
                .finally(() => {
                    t.stats.runCount++
                })
        }
        try {
            if (s.type === 'interval') {
                const ms = s.intervalMs ?? 0
                if (ms <= 0) throw new Error('intervalMs 必须为正数')
                this.registry.addInterval(id, setInterval(run, ms))
                t.stats.nextRunAt = Date.now() + ms
            } else if (s.type === 'cron') {
                if (!s.cron) throw new Error('cron 表达式必填')
                const job = new CronJob(s.cron, run, null, false)
                this.registry.addCronJob(id, job)
                job.start()
                t.stats.nextRunAt = job.nextDate().toMillis()
            } else if (s.type === 'timeout') {
                const ms = s.timeoutMs ?? 0
                if (ms <= 0) throw new Error('timeoutMs 必须为正数')
                // 一次性任务：触发后自清理（执行 + 移除）
                const oneShot = (): void => {
                    run()
                    this.remove(id)
                }
                this.registry.addTimeout(id, setTimeout(oneShot, ms))
                t.stats.nextRunAt = Date.now() + ms
            }
        } catch (err) {
            this.log.error(`[scheduler] 任务 ${id} 调度失败：${(err as Error)?.message ?? String(err)}`)
            this.removeTimer(id)
        }
    }

    private removeTimer(id: string): void {
        try {
            if (this.registry.getCronJobs().has(id)) this.registry.deleteCronJob(id)
        } catch {
            /* 忽略：任务本就不存在 */
        }
        try {
            if (this.registry.getIntervals().includes(id)) this.registry.deleteInterval(id)
        } catch {
            /* 忽略 */
        }
        try {
            if (this.registry.getTimeouts().includes(id)) this.registry.deleteTimeout(id)
        } catch {
            /* 忽略 */
        }
    }

    private isRunning(id: string): boolean {
        try {
            if (this.registry.getCronJobs().has(id)) {
                // cron v4 CronJob<null,null> 类型未公开 running，运行时属性存在，按需 cast 读取
                return (this.registry.getCronJob(id) as unknown as { running: boolean }).running
            }
        } catch {
            /* 忽略 */
        }
        return this.registry.getIntervals().includes(id) || this.registry.getTimeouts().includes(id)
    }

    private nextRunAt(id: string, t: RegisteredTask): number | null | undefined {
        try {
            if (this.registry.getCronJobs().has(id)) {
                return this.registry.getCronJob(id).nextDate().toMillis()
            }
        } catch {
            /* 忽略 */
        }
        if (t.spec.type === 'interval' && t.spec.intervalMs) {
            return (t.stats.lastRunAt ?? Date.now()) + t.spec.intervalMs
        }
        if (t.spec.type === 'timeout') return t.stats.nextRunAt ?? null
        return null
    }
}

/** 人类可读的调度描述。 */
function describeSchedule(s: TaskSpec): string {
    if (s.type === 'interval') return `每 ${s.intervalMs}ms`
    if (s.type === 'cron') return s.cron ?? '(空)'
    return `一次性 ${s.timeoutMs}ms 后`
}
