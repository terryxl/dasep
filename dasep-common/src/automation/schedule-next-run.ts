/**
 * 「执行频率 + 有效期 → 下次触发时刻」的纯计算（dasep-common，零依赖）。
 *
 * ## 为什么放在公共层
 *
 * 有两类东西需要同一套口径：
 *   1. 自动化（`dasep-automation`）：一条 `dasep_automation` 行按 Frequency 周期跑；
 *   2. 数字员工常驻职责（`dasep-employee` 的 Routine）：一个员工的「定时职责」按同样的
 *      Frequency 周期把自己唤醒。
 *
 * 两者的**频率语义完全相同**（前端用同一个频率编辑器、同一份 `Frequency` 契约），
 * 差别只在「触发之后干什么」。把时间计算留在一个模块里必然被复制一份，然后两边行为
 * 慢慢漂移（一个支持双周、一个忘了 weekday 过滤）。故上提到 common，作为单一真源。
 *
 * ## 口径（与 `dasep-automation/automation-scheduler.ts` 原实现完全一致）
 *
 * - `cycle` 模式：把 kind/time/weekdays/monthlyDay/month/day 拼成五字段 cron，
 *   用 `utils/cron.ts` 的 `nextCronRun` 求下一次（零依赖，不引入 cron 运行时）；
 * - `interval` 模式：按 `intervalHours` 步进，且必须落在允许的星期上；
 * - `biweekly`：以 `createdAt` 所在「周块」为基准做奇偶过滤（weekBlock 差为偶数）；
 * - `once`：`onceAt` 已过 → 返回 null（不再调度）。
 *
 * 返回值一律 epoch ms；null = 不再调度（单次已过 / 频率未设置）。
 */

import { nextCronRun } from '../utils/cron.ts'
import type { Frequency, Validity } from './automation-schema.ts'

/** 计算上下文：从哪个时刻算起 + 该主体的创建时刻 / 上次执行时刻。 */
export interface NextRunContext {
    /** 从这一时刻（不含）往后找下一次。 */
    from: Date
    /** 主体创建时刻（epoch ms）—— 双周奇偶的基准。 */
    createdAt: number
    /** 上次执行时刻（epoch ms；interval 模式以它为步进基准，没有则用 now）。 */
    lastRunAt?: number | undefined
}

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
 *
 * @returns 下次执行时刻；null = 不再调度（单次已过 / 频率未设置 / 无法表达）。
 * @throws 无效 cron（如永不匹配）——调用方应 catch 并落到「停止调度」。
 */
export function computeNextRunAt(frequency: Frequency | null, ctx: NextRunContext): number | null {
    // 无频率（创建后等模型生成 / 职责只配了事件触发）→ 不再调度。
    if (frequency === null) return null
    const f = frequency
    const from = ctx.from
    if (f.mode === 'interval') {
        const hours = Number(f.intervalHours)
        // 整数毫秒：避免 1 分钟 = 1/60 小时这类浮点（59999.999…）导致的毫秒级漂移。
        const step = Math.round((hours > 0 ? hours : 1) * 3600000)
        // 从上次执行时刻起算（没有则从现在），每次 +intervalHours，
        // 找第一个严格大于 from 且星期允许的时刻。
        const base = ctx.lastRunAt ?? from.getTime()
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
            return Number.isFinite(t) && t > from.getTime() ? t : null // 已过 / 非法 → 不再调度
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
            const baseWeek = weekBlock(ctx.createdAt)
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

/**
 * 时刻是否在有效期（longTerm=true 恒有效；否则须落在 start~end 区间）。
 *
 * 空字符串表示该端点不设限（对齐 automation 的 datetime-local 语义）。
 */
export function isWithinValidity(validity: Validity, at: number): boolean {
    if (validity.longTerm) return true
    if (validity.start !== '') {
        const s = new Date(validity.start).getTime()
        if (Number.isFinite(s) && at < s) return false
    }
    if (validity.end !== '') {
        const e = new Date(validity.end).getTime()
        if (Number.isFinite(e) && at > e) return false
    }
    return true
}
