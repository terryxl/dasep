/**
 * 常驻职责执行器（G1，2026-11-01）—— 把「职责定义」变成「员工真的开始干活」。
 *
 * ## 为什么投喂到员工**单聊主线**，而不是开任务会话
 *
 * 数字员工是「一个固定的同事」，它的判断力来自连续的工作上下文（SELF.md + 主线会话）。
 * 定时/事件唤醒如果每次都开一条全新会话，员工会「失忆式」执行 —— 不知道自己上周做过什么、
 * 上次为什么放弃。所以唤醒统一投进它自己的主线会话，等同于「闹钟响了，同事接着干」。
 *
 * ## 为什么用 queue 而不是 steer
 *
 * `sendChat` 走 `mode: 'steer'`（会打断正在跑的那一轮）—— 那是**人**发消息的语义：人要它停下手上的活。
 * 闹钟没有这个资格：员工正在执行任务时被例行职责打断，等于自己踩自己。
 * 故这里走 `promptQueue`（排队等当前轮结束），宁可晚一点，不打断。
 *
 * ## 失败语义
 *
 * 单次唤醒失败**不暂停职责**（记 last_error 即可）：员工被叫停 / DSH 抖动 / 会话拒绝受理
 * 都是可恢复状态；把职责置停反而让人每次都得手动重开。真正该停的是「人主动关掉」。
 */

import type { EmployeeRoutine, RoutineEventRow } from './domain/index.ts'
import type { EmployeeSessionService } from './employee-session-service.ts'
import { getDefaultLogger } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee-routine')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-routine-runner.ts' }

/** 事件类型 → 人话（拼唤醒文案用；未知类型回落成「业务事件」）。 */
const EVENT_LABEL: Record<string, string> = {
    'task.completed': '任务已完成',
    'task.cancelled': '任务被叫停',
    'meeting.closed': '会议已收会',
}

/** 触发来源：定时闹钟 / 业务事件。 */
export type RoutineTrigger = 'schedule' | 'event'

/**
 * 拼唤醒文案。
 *
 * 三个必须写进去的信息，缺一条员工就会走偏：
 *  1. **这是谁叫的**（系统按职责唤醒，不是真人刚发了话）—— 否则它会以为人在等它回复，先反问一句；
 *  2. **为什么现在叫**（到点了 / 刚发生了什么事）—— 否则它不知道上下文该接哪一段；
 *  3. **不需要请示**（能做就做，做不了说一句原因）—— 否则它会把「职责」当成一次对话开场。
 */
export function buildRoutinePrompt(routine: EmployeeRoutine, trigger: RoutineTrigger, event?: RoutineEventRow): string {
    const lines: string[] = []
    if (trigger === 'schedule') {
        const at = new Date()
        const hh = String(at.getHours()).padStart(2, '0')
        const mm = String(at.getMinutes()).padStart(2, '0')
        lines.push(`【常驻职责 · 定时】${routine.name}`)
        lines.push(`现在是 ${hh}:${mm}，到了你负责的这件事该做的时间了。`)
    } else {
        const what = event === undefined
            ? '业务事件'
            : `${EVENT_LABEL[event.kind] ?? '业务事件'}${event.title === null ? '' : `：${event.title}`}`
        lines.push(`【常驻职责 · 事件】${routine.name}`)
        lines.push(`刚刚发生：${what}。`)
    }
    lines.push('')
    lines.push('这条消息是系统按你设定的常驻职责自动发起的，不是真人临时找你。')
    lines.push('请直接按职责开始处理，做完把结论和产出落下来，不需要先征求同意。')
    lines.push('如果当前条件确实不适合执行（缺资料、前置没做完、重复触发），用一句话说明原因即可，不要反复追问。')
    lines.push('')
    lines.push('职责要求：')
    lines.push(routine.prompt)
    return lines.join('\n')
}

/** 一次唤醒的结果（供调度器记 run_count / last_error）。 */
export interface RoutineRunResult {
    ok: boolean
    sessionId: string | null
    error: string | null
    /**
     * 跳过（**不是失败**）：员工不存在 / 已停用，这条职责现在根本跑不了。
     *
     * 调度器据此**不重试、不刷屏**：事件当场消费掉、定时那一轮只记一条冷却日志。
     * 此前把它当失败处理，停用员工的每条事件会在之后每个 60s tick 重试一次
     * （直到毒丸上限），日志里全是「唤醒失败」，真正的故障反而被淹掉。
     */
    skipped?: boolean
}

/** 执行器依赖：会话服务 + 员工查询（只要 active 才叫醒）。 */
export interface RoutineRunnerDeps {
    employees: {
        get(id: string): Promise<{ id: string; name: string; status: string } | undefined>
    }
    sessions: Pick<EmployeeSessionService, 'openChat' | 'promptQueue'>
}

/**
 * 唤醒一条职责。
 *
 * 幂等性：本函数**不写库**（run_count / next_run_at 由调度器负责），只负责「投进去」。
 * 这样重试与记账解耦 —— 调度器可以先排下一轮再执行，避免执行抛错把排期卡在过去时刻。
 */
export async function runRoutine(
    deps: RoutineRunnerDeps,
    routine: EmployeeRoutine,
    trigger: RoutineTrigger,
    event?: RoutineEventRow,
): Promise<RoutineRunResult> {
    const employee = await deps.employees.get(routine.employeeId)
    if (employee === undefined) {
        // 员工被删：职责成了孤儿。标记 skipped（不是失败）——重试一百次也不会变好。
        log().warn('常驻职责跳过：员工不存在（职责成孤儿，需人工清理）', {
            where: `${WHERE.file}#runRoutine`,
            routineId: routine.id,
            employeeId: routine.employeeId,
            trigger,
        })
        return { ok: false, skipped: true, sessionId: null, error: `员工不存在（${routine.employeeId}）` }
    }
    if (employee.status !== 'active') {
        // 停用员工不唤醒：它连会话都开不了，硬投只会每轮刷一条失败日志。
        // skipped 而非失败：调度器据此当场消费事件 / 冷却日志，不再按失败重试。
        return { ok: false, skipped: true, sessionId: null, error: `员工已停用（${employee.name}）` }
    }
    log().info('常驻职责开始执行', {
        where: `${WHERE.file}#runRoutine`,
        routineId: routine.id,
        employeeId: routine.employeeId,
        trigger,
        eventKind: event?.kind ?? null,
    })
    const text = buildRoutinePrompt(routine, trigger, event)
    // promptQueue 在接口上是可选方法（历史实现未必提供）——先判空再调，别等 TypeError。
    const queue = deps.sessions.promptQueue
    if (queue === undefined) {
        return { ok: false, sessionId: null, error: '会话服务未提供排队投递（promptQueue），无法唤醒' }
    }
    let sessionId: string | null = null
    try {
        const opened = await deps.sessions.openChat(routine.employeeId)
        sessionId = opened.sessionId
        const delivered = await queue.call(deps.sessions, opened.sessionId, text)
        if (!delivered) {
            return { ok: false, sessionId, error: '会话拒绝受理唤醒消息（DSH 未装配或队列拒绝）' }
        }
        log().info('常驻职责已唤醒员工', {
            where: 'dasep-modules/dasep-employee/backend/src/employee-routine-runner.ts#runRoutine',
            fields: {
                routineId: routine.id,
                employeeId: routine.employeeId,
                employeeName: employee.name,
                trigger,
                eventKind: event?.kind ?? null,
                sessionId,
            },
        })
        return { ok: true, sessionId, error: null }
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log().warn('常驻职责唤醒失败（不暂停职责，下轮照常）', {
            where: 'dasep-modules/dasep-employee/backend/src/employee-routine-runner.ts#runRoutine',
            routineId: routine.id,
            employeeId: routine.employeeId,
            trigger,
            error: msg,
        })
        return { ok: false, sessionId, error: msg }
    }
}
