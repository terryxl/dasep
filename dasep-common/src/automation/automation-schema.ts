/**
 * 自动化（automation）定义契约 + JSON Schema + 校验/归一化（dasep-common，零依赖）。
 *
 * 定位：自动化「几句话 → AutomationInput」转化链路的**单一真源**：
 *   - 类型：Frequency / Validity / AutomationInput（前后端共用，杜绝重复定义）
 *   - schema：JSON Schema 常量（供 LLM 结构化抽取 + 前端即时校验）
 *   - normalize：把 LLM 输出 / 用户手填窄化为合法 AutomationInput（健壮、不抛错）
 *
 * 口径与 backend `dasep-automation/automation.types.ts` 一致；转化参考 DSH
 * `ui-schedule` 的窄化思路（narrowScheduleRecord：流式/回放数据不抛错，尽力收窄）。
 */

// ────────────────────────────────────────────────────────────
// 类型契约（单一真源）
// ────────────────────────────────────────────────────────────

/** 执行频率：周期模式（cycle）/ 间隔模式（interval）。 */
export type FreqMode = 'cycle' | 'interval'

/** 周期模式下的周期种类。 */
export type CycleKind = 'once' | 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'yearly'

/** 星期：0=周一 … 6=周日。 */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6

/** 执行频率配置。 */
export interface Frequency {
    mode: FreqMode
    kind: CycleKind
    /** 时刻 "HH:mm"。 */
    time: string
    /** 选了哪些日子执行（周/双周）。 */
    weekdays: Weekday[]
    /** 每月第几天（"1"–"31"）。 */
    monthlyDay: string
    /** 每年哪个月（"1"–"12"）。 */
    month: string
    /** 每年第几天（"1"–"31"）。 */
    day: string
    /** 单次的日期时间（datetime-local 值，形如 2026-10-24T18:00）。 */
    onceAt: string
    /** 间隔模式：每隔几小时执行 1 次。 */
    intervalHours: string
}

/** 有效期配置。 */
export interface Validity {
    /** true = 长期有效；false = 使用 start ~ end 区间。 */
    longTerm: boolean
    /** 开始 datetime-local 值。 */
    start: string
    /** 结束 datetime-local 值。 */
    end: string
}

/** 创建自动化的输入（来自前端 AutomationForm / LLM 结构化抽取）。 */
export interface AutomationInput {
    name: string
    prompt: string
    workspace: string
    frequency: Frequency
    validity: Validity
}

// ────────────────────────────────────────────────────────────
// JSON Schema（LLM 结构化抽取 + 前端校验用）
// ────────────────────────────────────────────────────────────

/** 正则：24 小时制 "HH:mm"（容忍 H:m，归一化会补零）。 */
const TIME_RE = '^([01]?[0-9]|2[0-3]):[0-5][0-9]$'
/** 正则：1–31。 */
const DAY_RE = '^([1-9]|[12][0-9]|3[01])$'
/** 正则：1–12。 */
const MONTH_RE = '^([1-9]|1[0-2])$'
/** 正则：数字（可小数）。 */
const HOURS_RE = '^\\d+(\\.\\d+)?$'

/** 自动化输入 JSON Schema（draft-07）。 */
export const AUTOMATION_INPUT_SCHEMA: Record<string, unknown> = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'dasep:automation-input',
    title: 'AutomationInput',
    type: 'object',
    additionalProperties: false,
    required: ['name', 'prompt', 'workspace', 'frequency', 'validity'],
    properties: {
        name: { type: 'string', minLength: 1, maxLength: 60 },
        prompt: { type: 'string', minLength: 1 },
        workspace: { type: 'string' },
        frequency: {
            type: 'object',
            additionalProperties: false,
            required: ['mode', 'kind'],
            properties: {
                mode: { type: 'string', enum: ['cycle', 'interval'] },
                kind: { type: 'string', enum: ['once', 'daily', 'weekly', 'biweekly', 'monthly', 'yearly'] },
                time: { type: 'string', pattern: TIME_RE },
                weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 } },
                monthlyDay: { type: 'string', pattern: DAY_RE },
                month: { type: 'string', pattern: MONTH_RE },
                day: { type: 'string', pattern: DAY_RE },
                onceAt: { type: 'string' },
                intervalHours: { type: 'string', pattern: HOURS_RE },
            },
        },
        validity: {
            type: 'object',
            additionalProperties: false,
            required: ['longTerm'],
            properties: {
                longTerm: { type: 'boolean' },
                start: { type: 'string' },
                end: { type: 'string' },
            },
        },
    },
}

// ────────────────────────────────────────────────────────────
// 纯函数校验
// ────────────────────────────────────────────────────────────

/** 把任意值窄化为 string；非 string 返回 undefined。 */
function asString(v: unknown): string | undefined {
    return typeof v === 'string' ? v : undefined
}

/** 把任意值窄化为 number 集合（兼容 "4" 这类字符串星期）。 */
function asWeekdayArray(v: unknown): Weekday[] | undefined {
    if (!Array.isArray(v)) return undefined
    const out: Weekday[] = []
    for (const item of v) {
        const n = typeof item === 'number' ? item : typeof item === 'string' ? Number(item) : Number.NaN
        if (!Number.isInteger(n) || n < 0 || n > 6) return undefined
        out.push(n as Weekday)
    }
    return out
}

/** 归一化 "HH:mm"（容忍 "8:0" → "08:00"）；非法返回 undefined。 */
export function normalizeTime(v: string): string | undefined {
    const m = /^([01]?[0-9]|2[0-3]):([0-5]?\d)$/.exec(v.trim())
    if (m === null) return undefined
    return `${m[1]!.padStart(2, '0')}:${m[2]!.padStart(2, '0')}`
}

/** 归一化 "1"–"31"（去掉前导零）；非法返回 undefined。 */
export function normalizeDay(v: string): string | undefined {
    const n = Number(v)
    return Number.isInteger(n) && n >= 1 && n <= 31 ? String(n) : undefined
}

/** 归一化 "1"–"12"（去掉前导零）；非法返回 undefined。 */
export function normalizeMonth(v: string): string | undefined {
    const n = Number(v)
    return Number.isInteger(n) && n >= 1 && n <= 12 ? String(n) : undefined
}

/** 归一化间隔小时数；非法返回 undefined。 */
export function normalizeHours(v: string): string | undefined {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? String(n) : undefined
}

/** 频率必填字段：按 kind 判定缺失项。返回缺失字段名列表。 */
export function missingFrequencyFields(f: Frequency): string[] {
    const missing: string[] = []
    if (f.mode === 'interval') {
        if (f.intervalHours.trim() === '') missing.push('intervalHours')
        return missing
    }
    switch (f.kind) {
        case 'once':
            if (f.onceAt.trim() === '') missing.push('onceAt')
            break
        case 'daily':
            if (f.time.trim() === '') missing.push('time')
            break
        case 'weekly':
        case 'biweekly':
            if (f.time.trim() === '') missing.push('time')
            if (f.weekdays.length === 0) missing.push('weekdays')
            break
        case 'monthly':
            if (f.time.trim() === '') missing.push('time')
            if (f.monthlyDay.trim() === '') missing.push('monthlyDay')
            break
        case 'yearly':
            if (f.time.trim() === '') missing.push('time')
            if (f.month.trim() === '') missing.push('month')
            if (f.day.trim() === '') missing.push('day')
            break
    }
    return missing
}

/** 校验一份 Frequency：返回错误列表（空 = 合法）。 */
export function validateFrequency(f: Frequency): string[] {
    const errors: string[] = []
    if (f.mode !== 'cycle' && f.mode !== 'interval') errors.push(`frequency.mode 非法：${f.mode}`)
    if (!['once', 'daily', 'weekly', 'biweekly', 'monthly', 'yearly'].includes(f.kind)) {
        errors.push(`frequency.kind 非法：${f.kind}`)
    }
    if (f.time !== '' && normalizeTime(f.time) === undefined) errors.push(`frequency.time 非法：${f.time}`)
    for (const w of f.weekdays) {
        if (!Number.isInteger(w) || w < 0 || w > 6) errors.push(`frequency.weekdays 含非法值：${w}`)
    }
    if (f.monthlyDay !== '' && normalizeDay(f.monthlyDay) === undefined) errors.push(`frequency.monthlyDay 非法：${f.monthlyDay}`)
    if (f.month !== '' && normalizeMonth(f.month) === undefined) errors.push(`frequency.month 非法：${f.month}`)
    if (f.day !== '' && normalizeDay(f.day) === undefined) errors.push(`frequency.day 非法：${f.day}`)
    if (f.intervalHours !== '' && normalizeHours(f.intervalHours) === undefined) errors.push(`frequency.intervalHours 非法：${f.intervalHours}`)
    errors.push(...missingFrequencyFields(f).map(field => `缺少必填字段 frequency.${field}`))
    return errors
}

// ────────────────────────────────────────────────────────────
// 窄化 + 归一化（LLM 输出 / 用户输入 → 合法 AutomationInput）
// ────────────────────────────────────────────────────────────

/** 归一化一次窄化结果：ok=true 时 value 合法且已按 kind 清洗。 */
export type NormalizeAutomationInputResult =
    | { ok: true; value: AutomationInput }
    | { ok: false; errors: string[] }

function emptyFrequency(): Frequency {
    return { mode: 'cycle', kind: 'once', time: '', weekdays: [], monthlyDay: '', month: '', day: '', onceAt: '', intervalHours: '' }
}

function emptyValidity(): Validity {
    return { longTerm: true, start: '', end: '' }
}

/** 从任意值收窄一份 Frequency（缺字段用默认，非法值跳过）。 */
function narrowFrequency(v: unknown): Frequency {
    const out = emptyFrequency()
    if (typeof v !== 'object' || v === null) return out
    const o = v as Record<string, unknown>
    if (o.mode === 'cycle' || o.mode === 'interval') out.mode = o.mode
    if (typeof o.kind === 'string' && ['once', 'daily', 'weekly', 'biweekly', 'monthly', 'yearly'].includes(o.kind)) {
        out.kind = o.kind as CycleKind
    }
    const time = asString(o.time)
    if (time !== undefined) { const t = normalizeTime(time); if (t !== undefined) out.time = t }
    const weekdays = asWeekdayArray(o.weekdays)
    if (weekdays !== undefined) out.weekdays = weekdays
    const monthlyDay = asString(o.monthlyDay)
    if (monthlyDay !== undefined) { const d = normalizeDay(monthlyDay); if (d !== undefined) out.monthlyDay = d }
    const month = asString(o.month)
    if (month !== undefined) { const m = normalizeMonth(month); if (m !== undefined) out.month = m }
    const day = asString(o.day)
    if (day !== undefined) { const d = normalizeDay(day); if (d !== undefined) out.day = d }
    const onceAt = asString(o.onceAt)
    if (onceAt !== undefined && onceAt.trim() !== '') out.onceAt = onceAt.trim()
    const intervalHours = asString(o.intervalHours)
    if (intervalHours !== undefined) { const h = normalizeHours(intervalHours); if (h !== undefined) out.intervalHours = h }
    return out
}

/** 从任意值收窄一份 Validity。 */
function narrowValidity(v: unknown): Validity {
    const out = emptyValidity()
    if (typeof v !== 'object' || v === null) return out
    const o = v as Record<string, unknown>
    if (typeof o.longTerm === 'boolean') out.longTerm = o.longTerm
    const start = asString(o.start)
    if (start !== undefined && start.trim() !== '') out.start = start.trim()
    const end = asString(o.end)
    if (end !== undefined && end.trim() !== '') out.end = end.trim()
    return out
}

/**
 * 把任意值（LLM 输出 / 表单 / RPC 载荷）窄化并归一化为合法 AutomationInput。
 * 健壮、不抛错；字段缺失用默认，非法值被清洗，最后按 kind 校验必填。
 * @param raw - 待收窄值。
 */
export function normalizeAutomationInput(raw: unknown): NormalizeAutomationInputResult {
    if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['输入不是对象'] }
    const o = raw as Record<string, unknown>
    const name = asString(o.name)?.trim() ?? ''
    const prompt = asString(o.prompt)?.trim() ?? ''
    const workspace = asString(o.workspace)?.trim() ?? ''
    const frequency = narrowFrequency(o.frequency)
    const validity = narrowValidity(o.validity)

    const errors: string[] = []
    if (name === '') errors.push('缺少必填字段 name')
    if (prompt === '') errors.push('缺少必填字段 prompt')
    errors.push(...validateFrequency(frequency))
    if (validity.longTerm === false && (validity.start.trim() === '' || validity.end.trim() === '')) {
        errors.push('validity.longTerm=false 时需要 start 与 end')
    }

    if (errors.length > 0) return { ok: false, errors }
    return { ok: true, value: { name, prompt, workspace, frequency, validity } }
}
