/**
 * 通用定时器契约（connector-hub 基础设施，供三方拉取等业务复用）。
 *
 * 支持三种任务类型：
 *  - `interval`：固定间隔循环执行（如每 5 分钟拉一次待审）；
 *  - `cron`：cron 表达式调度（如每天 0 点刷新），字段见 `cron-parser` 约定
 *    （`* * * * * *` 为秒-分-时-日-月-周；本项目推荐至少写分/时，见 README）；
 *  - `timeout`：一次性延迟后执行（用于临时补偿任务，执行完即消失）。
 */

export type TaskType = 'interval' | 'cron' | 'timeout'

/** 注册 / 更新任务所需的规格。 */
export interface TaskSpec {
    /** 任务唯一 Id（同 Id 重复注册视为更新）。 */
    id: string
    type: TaskType
    /** `interval`：固定间隔（ms）。 */
    intervalMs?: number
    /** `cron`：cron 表达式。 */
    cron?: string
    /** `timeout`：一次性延迟（ms）。 */
    timeoutMs?: number
    /** 注册后是否立即启用（默认 true）。 */
    enabled?: boolean
}

/** 任务运行状态快照（供 `list()` 可观测）。 */
export interface TaskState {
    id: string
    type: TaskType
    /** 人类可读调度描述（如「每 5000ms」「0 * * * *」）。 */
    schedule: string
    enabled: boolean
    /** 预估下次触发时间（epoch ms；cron 用 nextDate，interval 估算，timeout 无）。 */
    nextRunAt?: number | null
    /** 上次运行时间（epoch ms）。 */
    lastRunAt?: number | null
    /** 累计运行次数。 */
    runCount: number
    /** 上次运行是否成功。 */
    lastRunOk?: boolean | null
    /** 上次运行错误信息（成功为 null）。 */
    lastError?: string | null
}

/** 更新任务的可选字段（仅覆盖传入项）。 */
export type TaskPatch = Partial<Pick<TaskSpec, 'intervalMs' | 'cron' | 'timeoutMs' | 'enabled'>>
