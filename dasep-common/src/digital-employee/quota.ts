/**
 * 团队配额（S24）：`dasep_team.quota` JSON 的解析与校验纯函数。
 *
 * 语义：
 *   - quota 字段缺省 = 不限制（本地版无订阅概念，产品级配额只收窄不强制全局）；
 *   - 计数口径：maxMembers = 团队成员总数（员工+真人，全量替换后）；maxTasks = 未完成任务
 *     （pending+in_progress，completed 释放额度）；maxMeetings = 团队历史会议总数；
 *   - 校验返回**超限字段列表**（空 = 通过），调用方（DAO/RPC）组装成明确报错；
 *   - 全局订阅配额（token/并发/资产类目）由 dasep-entitlement 承担——该插件目前仅骨架
 *     （apply 空实现、无运行时 API），本层只做团队产品级配额，接点留给 control-plane 拉订阅。
 */

/** 团队配额（存储为 dasep_team.quota JSON；负数/小数/非整数视为不限制）。 */
export interface TeamQuota {
    /** 团队内数字员工成员上限（员工成员数） */
    maxEmployees?: number
    /** 团队成员总数上限（员工 + 真人；addMember / 全量替换后校验） */
    maxMembers?: number
    /** 团队任务板未完成任务上限（pending + in_progress；completed 释放额度） */
    maxTasks?: number
    /** 团队历史会议总数上限 */
    maxMeetings?: number
}

/** 配额用量（调用方现算计数后传入）。 */
export interface QuotaUsage {
    employees?: number
    members?: number
    tasks?: number
    meetings?: number
}

function toNonNegativeInt(v: unknown): number | undefined {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return undefined
    return v
}

/**
 * 校验配额用量，返回超限字段列表（如 `['maxMembers: 5 已用 6']`）；空数组 = 通过。
 * 负数/小数/非整数配额视为不限制（防御脏配置）。
 */
export function quotaViolations(quota: unknown, used: QuotaUsage): string[] {
    const q = (quota !== null && typeof quota === 'object' ? quota : {}) as TeamQuota
    const out: string[] = []
    const check = (key: keyof TeamQuota, usedN: number | undefined, label: string): void => {
        const limit = toNonNegativeInt(q[key])
        if (limit === undefined || usedN === undefined || usedN <= limit) return
        out.push(`${key}(${label}): 上限 ${limit}，已用 ${usedN}`)
    }
    check('maxEmployees', used.employees, '员工成员')
    check('maxMembers', used.members, '成员总数')
    check('maxTasks', used.tasks, '未完成任务')
    check('maxMeetings', used.meetings, '会议总数')
    return out
}
