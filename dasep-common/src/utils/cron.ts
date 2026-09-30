/**
 * 极简 cron 解析与下一次触发时间计算（五字段：分 时 日 月 周）。
 *
 * 零依赖纯函数，供 doc-pipeline 的 schedule 模式 cron 使用：scheduler 拿到下次触发
 * 时间后走 setTimeout 链，不引入 cron 运行时依赖。支持字段子集：星号通配、斜杠步进、
 * 横线范围、逗号列表、单值。周字段取值范围 0 到 6（0 表示周日，兼容 7 表示周日）。
 */

/** 单个 cron 字段的解析结果：通配（含步进）或值集合。 */
interface CronField {
    /** 是否为通配（星号或斜杠步进；步进用 min 语义，等价于命中集合按 n 取模） */
    wildcard: boolean
    /** 步进值（斜杠步进用；1 = 每分钟） */
    step: number
    /** 显式值集合（a-b / a,b,c / 单值） */
    values: Set<number>
}

/** 解析一个字段文本（part）为 CronField。 */
export function parseCronField(part: string, min: number, max: number): CronField {
    const p = part.trim()
    if (p === '*') return { wildcard: true, step: 1, values: new Set() }

    const stepMatch = /^\*\/(\d+)$/.exec(p)
    if (stepMatch) {
        const step = parseInt(stepMatch[1], 10)
        if (!Number.isFinite(step) || step < 1) throw new Error(`cron 步进非法：${part}`)
        return { wildcard: true, step, values: new Set() }
    }

    const values = new Set<number>()
    for (const item of p.split(',')) {
        const rangeMatch = /^(\d+)-(\d+)$/.exec(item.trim())
        if (rangeMatch) {
            const lo = parseInt(rangeMatch[1], 10)
            const hi = parseInt(rangeMatch[2], 10)
            if (lo > hi) throw new Error(`cron 范围颠倒：${item}`)
            for (let v = lo; v <= hi; v++) values.add(v)
            continue
        }
        const v = parseInt(item.trim(), 10)
        if (!Number.isFinite(v)) throw new Error(`cron 字段非法：${item}`)
        values.add(v)
    }
    return { wildcard: false, step: 1, values }
}

/** 完整解析 5 字段 cron 表达式（分 时 日 月 周）。 */
export interface CronSchedule {
    minute: CronField
    hour: CronField
    dom: CronField
    month: CronField
    dow: CronField
}

/** 将周字段里的 7 归一为 0（两者都表示周日）。 */
function normalizeDow(field: CronField): CronField {
    if (field.wildcard) return field
    const values = new Set<number>()
    for (const v of field.values) values.add(v === 7 ? 0 : v)
    return { ...field, values }
}

export function parseCron(expr: string): CronSchedule {
    const parts = expr.trim().split(/\s+/)
    if (parts.length !== 5) {
        throw new Error(`cron 表达式需 5 字段（分 时 日 月 周），收到 ${parts.length} 段：${expr}`)
    }
    return {
        minute: parseCronField(parts[0], 0, 59),
        hour: parseCronField(parts[1], 0, 23),
        dom: parseCronField(parts[2], 1, 31),
        month: parseCronField(parts[3], 1, 12),
        dow: normalizeDow(parseCronField(parts[4], 0, 6)),
    }
}

function matches(field: CronField, value: number, max: number): boolean {
    if (field.wildcard) return field.step === 1 || value % field.step === 0
    return field.values.has(value)
}

/** 给定时间的秒/毫秒清零后是否命中 cron（dow 兼容 7=周日）。 */
export function cronMatches(schedule: CronSchedule, d: Date): boolean {
    const dow = d.getDay() === 7 ? 0 : d.getDay()
    return (
        matches(schedule.minute, d.getMinutes(), 59) &&
        matches(schedule.hour, d.getHours(), 23) &&
        matches(schedule.dom, d.getDate(), 31) &&
        matches(schedule.month, d.getMonth() + 1, 12) &&
        matches(schedule.dow, dow, 6)
    )
}

/** 求从 from（不含）起下一次命中 cron 的时间（分钟级，秒/毫秒清零）。5 年内无匹配抛错。 */
export function nextCronRun(expr: string, from: Date = new Date()): Date {
    const schedule = parseCron(expr)
    const d = new Date(from.getTime())
    d.setSeconds(0, 0)
    d.setMinutes(d.getMinutes() + 1) // 从下一分钟起找

    // 上限 5 年（分钟级步进），防止非法/永不匹配的表达式死循环
    for (let i = 0; i < 5 * 366 * 24 * 60; i++) {
        if (cronMatches(schedule, d)) return new Date(d.getTime())
        d.setMinutes(d.getMinutes() + 1)
    }
    throw new Error(`cron 表达式在 5 年内无匹配时间：${expr}`)
}
