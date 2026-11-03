/**
 * 常驻职责调度器（G1，2026-11-01）—— 挂在本模块既有的 60s 巡检 tick 上，不另建 timer。
 *
 * ## 两条触发路
 *
 * - **schedule**：`next_run_at <= now` 的职责被唤醒。排期在**执行之前**就算好并落库 ——
 *   否则执行抛错会让 `next_run_at` 永远停在过去，变成「每 60s 重试一次」的死循环。
 * - **event**：消费 `dasep_employee_routine_event` 里的 pending 行，按 `event_kind` +
 *   `team_id` 匹配职责后唤醒；事件行本身是幂等消费单位（成功 → dispatched，毒丸 → skipped）。
 *
 * ## 三条防雪崩的闸门（都在这里，不要在别处另加）
 *
 * 1. **单轮上限**（`maxRunsPerTick`）：一次 tick 最多叫醒这么多条，剩下的留给下一轮；
 * 2. **过期补偿窗口**（`catchUpMinutes`）：机器睡了一夜醒来，不该把 12 小时里错过的
 *    每次闹钟都补跑一遍（那是 12 次模型调用）。超过窗口的**跳过并直接排下一轮**；
 * 3. **in-flight 集合**：同一职责在同一进程内不重入（异步执行期间下轮 tick 不重复触发）。
 */
import type {
    EmployeeRoutine,
    IEmployeeRoutineStore,
    RoutineEventRow,
} from './domain/index.ts'
import type { EmployeeModuleSettings } from './domain/index.ts'
import type { RoutineRunResult, RoutineTrigger } from './employee-routine-runner.ts'
import { computeNextRunAt, getDefaultLogger, isWithinValidity, logCatch } from '@dasep-ai/common'
import { ROUTINE_EVENT_MAX_ATTEMPTS } from './db/routine-store.ts'

const log = () => getDefaultLogger('dasep-employee-routine')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-routine-scheduler.ts' }

/** 调度器依赖。 */
export interface RoutineSchedulerDeps {
    routines: IEmployeeRoutineStore
    /** 唤醒执行（`runRoutine` 的绑定版）。 */
    run(routine: EmployeeRoutine, trigger: RoutineTrigger, event?: RoutineEventRow): Promise<RoutineRunResult>
    /** 现读模块设置（改配置下一轮生效，与其它 tick 消费点同口径）。 */
    settings(): EmployeeModuleSettings['routine']
}

/** 一轮 tick 的统计（日志 / 诊断）。 */
export interface RoutineTickResult {
    /** 本轮补算了排期的职责数（新建 / 频率变更 / 上次算不出来）。 */
    rescheduled: number
    /** 本轮实际唤醒的定时职责数。 */
    fired: number
    /** 本轮因超补偿窗口而跳过（只排期不执行）的职责数。 */
    skippedOverdue: number
    /** 本轮消费的事件数（含无匹配职责被直接消费的）。 */
    events: number
}

export interface RoutineScheduler {
    /** 跑一轮（幂等；由 60s tick 调用，也可手动触发）。 */
    tick(now?: number): Promise<RoutineTickResult>
}

/** 单轮最多消费多少个待分发事件（事件通常来自任务/会议收口，量很小）。 */
const MAX_EVENTS_PER_TICK = 20

export function createRoutineScheduler(deps: RoutineSchedulerDeps): RoutineScheduler {
    /** 正在执行中的职责（防同一职责在异步执行期间被下一轮 tick 重复唤醒）。 */
    const inFlight = new Set<string>()

    /**
     * 事件 → 本进程**已成功消费过该事件**的职责集合（跨 tick 去重）。
     *
     * 为什么需要：一条事件常常被多个职责订阅（如 `task.completed` 同时触发「复盘」和「通知」）。
     * 只要其中一个失败，事件就保持 pending、下一 tick 重投 —— 而重投时**已成功的那些会再跑一遍**，
     * 副作用重复（重复发通知、重复写复盘）。
     *
     * 本集合记住「这条事件对这些职责已经做过了」，重投时只补跑失败的那几个。
     * 只在内存里：重启后最坏重跑一次（幂等性由职责自己保证），换取零 schema 改动。
     */
    const handledByEvent = new Map<string, Set<string>>()

    /** 职责 → 上次「跳过（员工停用/不存在）」日志的时刻：这类跳过会持续发生，不能每轮刷一条。 */
    const lastSkipLogAt = new Map<string, number>()
    const SKIP_LOG_COOLDOWN_MS = 60 * 60_000

    const markHandled = (eventId: string, routineId: string): void => {
        const set = handledByEvent.get(eventId) ?? new Set<string>()
        set.add(routineId)
        handledByEvent.set(eventId, set)
    }

    /** 跳过（不是失败）的统一日志：同一职责每小时最多一条。 */
    const logSkipped = (routine: EmployeeRoutine, now: number, error: string | null, trigger: RoutineTrigger): void => {
        const last = lastSkipLogAt.get(routine.id)
        if (last !== undefined && now - last < SKIP_LOG_COOLDOWN_MS) return
        lastSkipLogAt.set(routine.id, now)
        log().info('常驻职责跳过本轮（员工不存在或已停用，不重试）', {
            where: `${WHERE.file}#logSkipped`,
            routineId: routine.id,
            employeeId: routine.employeeId,
            trigger,
            error,
        })
    }

    /** 算下一次触发时刻（异常 → null = 停止调度，绝不把 tick 带崩）。 */
    function nextOf(routine: EmployeeRoutine, from: Date): number | null {
        try {
            return computeNextRunAt(routine.frequency, {
                from,
                createdAt: routine.createdAt,
                lastRunAt: routine.lastRunAt ?? undefined,
            })
        } catch (err) {
            log().warn('职责频率无法计算下次触发（停止调度该条）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-routine-scheduler.ts#nextOf',
                routineId: routine.id,
                error: err instanceof Error ? err.message : String(err),
            })
            return null
        }
    }

    /** 定时路：补排期 + 到点唤醒。 */
    async function tickSchedule(now: number, cfg: EmployeeModuleSettings['routine'], result: RoutineTickResult): Promise<void> {
        // ① 漏排期的（新建 / 频率刚改 / 上次算不出来）先补排，本轮不执行。
        try {
            const all = await deps.routines.list({ enabledOnly: true })
            for (const r of all) {
                if (r.triggerType !== 'schedule' || r.nextRunAt !== null) continue
                if (r.frequency === null) continue
                await deps.routines.scheduleNext(r.id, nextOf(r, new Date(now)))
                result.rescheduled += 1
            }
        } catch (err) {
            log().warn('职责补排期失败（下轮重试）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-routine-scheduler.ts#tickSchedule',
                error: err instanceof Error ? err.message : String(err),
            })
        }

        // ② 到点的：先排下一轮，再执行（顺序不能反）。
        let due: EmployeeRoutine[]
        try {
            due = await deps.routines.listDue(now, cfg.maxRunsPerTick)
        } catch (err) {
            logCatch(log(), { ...WHERE, fn: 'tickSchedule' }, err)
            return // 库暂不可读：本 tick 静默跳过
        }
        for (const r of due) {
            if (inFlight.has(r.id)) {
                log().info('常驻职责触发幂等去重命中（正在运行，不重复触发）', {
                    where: `${WHERE.file}#tickSchedule`,
                    routineId: r.id,
                    employeeId: r.employeeId,
                    trigger: 'schedule',
                })
                continue
            }
            const dueAt = r.nextRunAt ?? now
            // 不在有效期 → 不执行，只排下一轮。
            if (!isWithinValidity(r.validity, now)) {
                await deps.routines.scheduleNext(r.id, nextOf(r, new Date(now))).catch((err) => {
                    log().warn('职责排期失败（有效期外跳过分支，已忽略）', {
                        where: `${WHERE.file}#tickSchedule`,
                        routineId: r.id,
                        error: String(err),
                    })
                })
                result.skippedOverdue += 1
                continue
            }
            // 超补偿窗口：跳过这一轮，只排期（避免睡一夜醒来补跑几十次）。
            // 约定：catchUpMinutes <= 0 表示「不限补偿窗口」（补跑所有逾期），仅当 >0 才按阈值跳过。
            const lateMs = now - dueAt
            if (cfg.catchUpMinutes > 0 && lateMs > cfg.catchUpMinutes * 60_000) {
                await deps.routines.scheduleNext(r.id, nextOf(r, new Date(now))).catch((err) => {
                    log().warn('职责排期失败（补偿窗口外跳过分支，已忽略）', {
                        where: `${WHERE.file}#tickSchedule`,
                        routineId: r.id,
                        error: String(err),
                    })
                })
                result.skippedOverdue += 1
                log().info('职责逾期超过补偿窗口，跳过本次并排下一轮', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-routine-scheduler.ts#tickSchedule',
                    routineId: r.id,
                    lateMinutes: Math.round(lateMs / 60_000),
                    catchUpMinutes: cfg.catchUpMinutes,
                })
                continue
            }
            // 先排下一轮（按「现在」算，不按逾期时刻），再执行 —— 执行抛错也不会卡死排期。
            try {
                await deps.routines.scheduleNext(r.id, nextOf(r, new Date(now)), now)
            } catch (err) {
                // 排期失败就别执行了：否则下轮 tick 会拿同一条再触发一遍（重复唤醒）。
                logCatch(log(), { ...WHERE, fn: 'tickSchedule' }, err, { routineId: r.id })
                continue
            }
            log().info('常驻职责到期触发', {
                where: `${WHERE.file}#tickSchedule`,
                routineId: r.id,
                employeeId: r.employeeId,
                trigger: 'schedule',
            })
            inFlight.add(r.id)
            result.fired += 1
            void (async () => {
                try {
                    const res = await deps.run(r, 'schedule')
                    if (res.skipped === true) logSkipped(r, now, res.error, 'schedule')
                    try {
                        await deps.routines.recordRun(r.id, { error: res.error, runAt: now })
                    } catch (err) {
                        logCatch(log(), { ...WHERE, fn: 'tickSchedule' }, err, { routineId: r.id })
                    }
                } catch (err) {
                    logCatch(log(), { ...WHERE, fn: 'tickSchedule' }, err, { routineId: r.id, employeeId: r.employeeId })
                } finally {
                    inFlight.delete(r.id)
                }
            })()
        }
    }

    /** 事件路：消费 pending 事件，按 kind + team 匹配职责后唤醒。 */
    async function tickEvents(now: number, cfg: EmployeeModuleSettings['routine'], result: RoutineTickResult): Promise<void> {
        const cfgLimit = Math.min(cfg.maxRunsPerTick, MAX_EVENTS_PER_TICK)
        let events: RoutineEventRow[]
        let routines: EmployeeRoutine[]
        try {
            events = await deps.routines.listPendingEvents(cfgLimit)
            if (events.length === 0) return
            routines = (await deps.routines.list({ enabledOnly: true })).filter((r) => r.triggerType === 'event')
        } catch (err) {
            logCatch(log(), { ...WHERE, fn: 'tickEvents' }, err)
            return
        }
        for (const e of events) {
            // 匹配：事件类型相同；团队要么没限定、要么与事件同团队。
            const matched = routines.filter(
                (r) => r.eventKind === e.kind && (r.teamId === null || r.teamId === e.teamId),
            )
            if (matched.length === 0) {
                // 没人订阅 → 直接消费掉，否则没人认领的事件会永远堆在队列里。
                await deps.routines.markEvent(e.id, 'dispatched', null).catch((err) => {
                    log().warn('事件无订阅者，标记消费失败（事件将滞留队列）', {
                        where: `${WHERE.file}#tickEvents`,
                        eventId: e.id,
                        error: String(err),
                    })
                })
                result.events += 1
                continue
            }
            let failed = 0
            let deferred = 0
            let lastError: string | null = null
            for (const r of matched) {
                // 重投去重：这条职责在之前某一轮已经成功消费过本事件 → 不再跑一遍。
                const done = handledByEvent.get(e.id)
                if (done !== undefined && done.has(r.id)) {
                    log().info('事件重投：该职责已执行过本事件，跳过（防副作用重复）', {
                        where: `${WHERE.file}#tickEvents`,
                        routineId: r.id,
                        eventId: e.id,
                        eventKind: e.kind,
                    })
                    continue
                }
                if (inFlight.has(r.id)) {
                    // 正在跑：这一路**还没消费**本事件。既不能标记 dispatched（会被静默吞掉），
                    // 也不该算失败（会白烧毒丸次数）→ 计 deferred，事件保持 pending 等下轮。
                    deferred += 1
                    log().info('常驻职责触发幂等去重命中（正在运行，事件留待下轮）', {
                        where: `${WHERE.file}#tickEvents`,
                        routineId: r.id,
                        employeeId: r.employeeId,
                        trigger: 'event',
                        eventKind: e.kind,
                        teamId: e.teamId,
                    })
                    continue
                }
                inFlight.add(r.id)
                result.fired += 1
                log().info('常驻职责事件触发', {
                    where: `${WHERE.file}#tickEvents`,
                    routineId: r.id,
                    employeeId: r.employeeId,
                    trigger: 'event',
                    eventKind: e.kind,
                    teamId: e.teamId,
                })
                try {
                    // 事件唤醒同步执行（事件量小且要判定成败后才能标记事件状态）。
                    const res = await deps.run(r, 'event', e)
                    try {
                        await deps.routines.recordRun(r.id, { error: res.error, runAt: now })
                    } catch (err) {
                        logCatch(log(), { ...WHERE, fn: 'tickEvents' }, err, { routineId: r.id, eventId: e.id })
                    }
                    if (res.skipped === true) {
                        // 跑不了（员工停用/不存在）：当已处理 —— 否则事件会被反复重投成毒丸，
                        // 而真正的「失败」被这些噪音盖住。员工恢复后不会再补这条旧事件（可接受）。
                        markHandled(e.id, r.id)
                        logSkipped(r, now, res.error, 'event')
                    } else if (!res.ok) {
                        failed += 1
                        lastError = res.error
                    } else {
                        markHandled(e.id, r.id)
                    }
                } catch (err) {
                    failed += 1
                    lastError = err instanceof Error ? err.message : String(err)
                    logCatch(log(), { ...WHERE, fn: 'tickEvents' }, err, { routineId: r.id, eventId: e.id })
                } finally {
                    inFlight.delete(r.id)
                }
            }
            if (failed === 0 && deferred === 0) {
                await deps.routines.markEvent(e.id, 'dispatched', null).catch((err) => {
                    log().warn('事件分发成功，标记 dispatched 失败（事件可能重复消费）', {
                        where: `${WHERE.file}#tickEvents`,
                        eventId: e.id,
                        error: String(err),
                    })
                })
                handledByEvent.delete(e.id)
            } else if (failed === 0) {
                // 只有「还在跑」的职责没消费：不烧重试次数，下一 tick 再来（去重表保住了已成功的）。
                log().info('事件留待下轮（订阅职责正在运行）', {
                    where: `${WHERE.file}#tickEvents`,
                    eventId: e.id,
                    eventKind: e.kind,
                    deferred,
                })
            } else {
                const attempts = await deps.routines
                    .bumpEventAttempt(e.id, lastError ?? '部分订阅职责唤醒失败')
                    .catch((err) => {
                        log().warn('事件重试计数失败（回落为已达上限）', {
                            where: `${WHERE.file}#tickEvents`,
                            eventId: e.id,
                            error: String(err),
                        })
                        return ROUTINE_EVENT_MAX_ATTEMPTS
                    })
                if (attempts >= ROUTINE_EVENT_MAX_ATTEMPTS) {
                    // 毒丸事件：停止重试，留 last_error 供排查（与 mailbox 死信同语义）。
                    await deps.routines.markEvent(e.id, 'skipped', lastError ?? '分发失败达上限').catch((err) => {
                        log().warn('毒丸事件标记 skipped 失败（事件可能滞留队列）', {
                            where: `${WHERE.file}#tickEvents`,
                            eventId: e.id,
                            error: String(err),
                        })
                    })
                }
            }
            result.events += 1
        }
    }

    return {
        async tick(now = Date.now()) {
            const result: RoutineTickResult = { rescheduled: 0, fired: 0, skippedOverdue: 0, events: 0 }
            const cfg = deps.settings()
            if (cfg.scheduleEnabled) {
                try {
                    await tickSchedule(now, cfg, result)
                } catch (err) {
                    // 单条异常不该让整个 tick 崩（巡检器同一 tick 还挂着 SLA / 容错闭环）。
                    log().warn('职责定时路本轮失败（下轮重试）', {
                        where: 'dasep-modules/dasep-employee/backend/src/employee-routine-scheduler.ts#tick',
                        error: err instanceof Error ? err.message : String(err),
                    })
                }
            }
            if (cfg.eventEnabled) {
                try {
                    await tickEvents(now, cfg, result)
                } catch (err) {
                    log().warn('职责事件路本轮失败（下轮重试）', {
                        where: 'dasep-modules/dasep-employee/backend/src/employee-routine-scheduler.ts#tick',
                        error: err instanceof Error ? err.message : String(err),
                    })
                }
            }
            if (result.fired > 0 || result.events > 0 || result.skippedOverdue > 0) {
                log().info('常驻职责本轮统计', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-routine-scheduler.ts#tick',
                    ...result,
                })
            }
            return result
        },
    }
}
