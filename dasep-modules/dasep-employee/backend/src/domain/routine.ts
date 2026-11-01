/**
 * 常驻职责（Routine）领域契约 —— 纯类型 + DAO 接口，无实现。
 *
 * ## 这是什么
 *
 * 一条 Routine = 「这个员工的某项固定职责，什么时候该自己开始干」：
 *   - `schedule`：按频率醒来（`Frequency` 契约与 `dasep_automation` **完全同一份**，
 *     时间数学走 `@dasep-ai/common` 的 `computeNextRunAt`）；
 *   - `event`：业务收口点投事件（任务完成 / 叫停 / 会议收会）时被唤醒。
 *
 * ## 与「派单」的区别
 *
 * 派单是**有人发话**（真人、Lead、IM）；Routine 是**没人发话也会开始**。
 * 所以 Routine 不做 DAG 依赖、不占任务板，只是「以该员工身份往它自己的会话里投一条指令」，
 * 让同一套人设 / 技能 / 记忆接着起作用 —— 员工不需要知道自己是被人叫醒还是被闹钟叫醒。
 */

import type { Frequency, Validity } from '@dasep-ai/common'

/** 触发方式：按点（schedule）/ 按事件（event）。 */
export type RoutineTriggerType = 'schedule' | 'event'

/**
 * 可订阅的业务事件类型。
 *
 * 只收「已经发生且已落库」的事实（任务结算、会议收会），不收运行中状态 ——
 * 状态事件会高频抖动（进度更新一次一条），把员工刷成话痨。
 */
export type RoutineEventKind = 'task.completed' | 'task.cancelled' | 'meeting.closed'

/** 职责实体（dasep_employee_routine 一行）。 */
export interface EmployeeRoutine {
    id: string
    employeeId: string
    /** 可选：职责所属团队（事件按团队过滤；NULL = 不限团队）。 */
    teamId: string | null
    name: string
    /** 唤醒时投给员工的指令正文（完整一句话，不是人设）。 */
    prompt: string
    triggerType: RoutineTriggerType
    /** schedule 用：频率（NULL = 未排期 / 纯事件职责）。 */
    frequency: Frequency | null
    /** schedule 用：有效期（longTerm=true 恒有效）。 */
    validity: Validity
    /** event 用：订阅哪类事件（schedule 时为 null）。 */
    eventKind: RoutineEventKind | null
    enabled: boolean
    /** schedule：下次触发时刻（ms；NULL = 不再调度）。 */
    nextRunAt: number | null
    /** 最近一次实际被唤醒的时刻（ms）。 */
    lastRunAt: number | null
    runCount: number
    lastError: string | null
    createdAt: number
    updatedAt: number
}

/** 创建职责的输入。 */
export interface EmployeeRoutineInput {
    employeeId: string
    teamId?: string | null
    name: string
    prompt: string
    triggerType: RoutineTriggerType
    frequency?: Frequency | null
    validity?: Validity
    eventKind?: RoutineEventKind | null
    enabled?: boolean
}

/** 更新职责的补丁（字段缺省 = 不改）。 */
export interface EmployeeRoutinePatch {
    name?: string
    prompt?: string
    teamId?: string | null
    triggerType?: RoutineTriggerType
    frequency?: Frequency | null
    validity?: Validity
    eventKind?: RoutineEventKind | null
    enabled?: boolean
}

/** 事件队列中的一条（dasep_employee_routine_event 一行）。 */
export interface RoutineEventRow {
    id: string
    kind: RoutineEventKind
    teamId: string | null
    /** 事件主体 id（任务 / 会议 UUID）。 */
    refId: string | null
    /** 事件主体标题（拼进唤醒文案）。 */
    title: string | null
    status: 'pending' | 'dispatched' | 'skipped'
    attempts: number
    lastError: string | null
    createdAt: number
    dispatchedAt: number | null
}

/** 职责 DAO（进程级单例，注入 IAppDb）。 */
export interface IEmployeeRoutineStore {
    /** 列表（按员工过滤；不传 = 全库，巡检用）。 */
    list(filter?: { employeeId?: string; enabledOnly?: boolean }): Promise<EmployeeRoutine[]>
    get(id: string): Promise<EmployeeRoutine | undefined>
    create(input: EmployeeRoutineInput): Promise<EmployeeRoutine>
    update(id: string, patch: EmployeeRoutinePatch): Promise<EmployeeRoutine>
    remove(id: string): Promise<boolean>
    /** 到点且启用的定时职责（`next_run_at <= now`），按到期时刻升序。 */
    listDue(now: number, limit: number): Promise<EmployeeRoutine[]>
    /**
     * 排下一轮：`nextRunAt = null` 表示不再调度（单次已过 / 频率非法）。
     * `lastRunAt` 只在「刚跑完」时传（推进 interval 步进基准）。
     */
    scheduleNext(id: string, nextRunAt: number | null, lastRunAt?: number): Promise<void>
    /** 记一次执行结果（成功清 last_error；失败写归因 —— 失败不暂停职责，下轮照常）。 */
    recordRun(id: string, result: { error?: string | null; runAt: number }): Promise<void>

    /* ── 事件队列 ─────────────────────────────────────────────────────── */
    /** 待分发事件（按创建时刻升序）。 */
    listPendingEvents(limit: number): Promise<RoutineEventRow[]>
    /** 标记事件终态（dispatched / skipped）。 */
    markEvent(id: string, status: 'dispatched' | 'skipped', error?: string | null): Promise<void>
    /** 事件分发失败 +1 次尝试；返回累计次数（达上限由调用方置 skipped）。 */
    bumpEventAttempt(id: string, error: string): Promise<number>
}
