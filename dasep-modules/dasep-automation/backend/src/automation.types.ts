/**
 * 自动化（automation）领域类型 —— 后台侧（DSH 进程）。
 *
 * 字段口径与前端 `frontend/workspaces/automation-editor/components/automation.data.ts`
 * 保持一致（Frequency / Validity），存储侧以 JSON 列存子对象（单表自包含，不拆关系）。
 */

/** 执行频率：周期模式（cycle）/ 间隔模式（interval）。 */
export type FreqMode = 'cycle' | 'interval'

/** 周期模式下的周期种类。 */
export type CycleKind = 'once' | 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'yearly'

/** 星期：0=周一 … 6=周日。 */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6

/** 执行频率配置（JSON 序列化到 frequency_json）。 */
export interface Frequency {
    mode: FreqMode
    kind: CycleKind
    /** 时刻 "HH:mm"。 */
    time: string
    /** 选了哪些日子执行（周/双周；间隔模式表示「每周几」）。 */
    weekdays: Weekday[]
    /** 每月第几天（"1"–"31"）。 */
    monthlyDay: string
    /** 每年哪个月（"1"–"12"）。 */
    month: string
    /** 每年第几天（"1"–"31"）。 */
    day: string
    /** 单次的日期时间（datetime-local 值）。 */
    onceAt: string
    /** 间隔模式：每隔几小时执行 1 次。 */
    intervalHours: string
}

/** 有效期配置（JSON 序列化到 validity_json）。 */
export interface Validity {
    /** true = 长期有效；false = 使用 start ~ end 区间。 */
    longTerm: boolean
    /** 开始 datetime-local 值。 */
    start: string
    /** 结束 datetime-local 值。 */
    end: string
}

/** 运行态。 */
export type AutomationStatus = 'idle' | 'running' | 'error'

/** 自动化领域对象（dasep_automation 一行）。 */
export interface Automation {
    automationId: string
    tenantId: string
    /** 创建人用户 id（快照 scope.userId；本地模式可能为空串）。 */
    userId?: string
    name: string
    /** 挂载的提示词。 */
    prompt: string
    /** 运行所在的工作空间（目录路径）。 */
    workspace: string
    /** 执行频率；null = 未设置（创建后由模型生成，生成前不调度、不执行中）。 */
    frequency: Frequency | null
    validity: Validity
    /** 是否启用（1 运行 / 0 暂停）。 */
    enabled: boolean
    status: AutomationStatus
    /** 累计运行次数。 */
    runCount: number
    /** 最近一次运行时刻（epoch ms）。 */
    lastRunAt?: number
    /** 下次调度时刻（epoch ms，调度扫描用）。 */
    nextRunAt?: number
    /** 最近一次错误信息（展示/诊断）。 */
    lastError?: string
    /** 乐观锁版本。 */
    revision: number
    createdAt: number
    updatedAt: number
}

/** 创建自动化的输入（来自前端 AutomationForm）。 */
export interface AutomationInput {
    name: string
    prompt: string
    workspace: string
    /** 未设置频率时传 null（创建后由模型生成，生成前保持停止）。 */
    frequency: Frequency | null
    validity: Validity
    /** 是否直接开启执行；仅当已有频率时才允许 true（默认 false = 创建后停止）。 */
    enabled?: boolean
}

/** 更新自动化的补丁（可选字段，合并覆盖；frequency 可为 null 清空频率）。 */
export interface AutomationUpdate {
    name?: string
    prompt?: string
    workspace?: string
    frequency?: Frequency | null
    validity?: Validity
    /** 开启/停止（更新执行状态用）。 */
    enabled?: boolean
}

// ---------- 执行历史（dasep_automation_run） ----------

/** 执行触发方式。 */
export type RunTriggerType = 'manual' | 'schedule'

/** 单次执行结果态。 */
export type RunStatus = 'running' | 'success' | 'error'

/** 自动化单次执行记录（dasep_automation_run 一行）。 */
export interface AutomationRun {
    runId: string
    automationId: string
    tenantId: string
    /** 创建人用户 id（快照 scope.userId）。 */
    userId?: string
    /** 触发方式：manual 手动 / schedule 定时。 */
    triggerType: RunTriggerType
    status: RunStatus
    /** 开始执行时刻（epoch ms）。 */
    startedAt: number
    /** 结束时刻（epoch ms；未结束为空）。 */
    finishedAt?: number
    /** 执行耗时（ms，= finished - started）。 */
    durationMs?: number
    /** 执行结果摘要（JSON / 文本，展示用）。 */
    output?: string
    /** 失败信息（status=error 时）。 */
    error?: string
    createdAt: number
}

/** 记录一次执行的入参（未来调度器/手动触发用）。 */
export interface RunRecordInput {
    triggerType: RunTriggerType
    status: RunStatus
    startedAt?: number
    finishedAt?: number
    durationMs?: number
    output?: string
    error?: string
}
