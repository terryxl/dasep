/**
 * 展示层纯函数（零 React、零 DOM、零运行时依赖）—— 「值 → 一段可读文本」。
 *
 * 为什么放渲染层而不放 `dasep-common`：这一步是**展示口径**（千分位、`-` 占位、日期风格、
 * 货币符号），不是数据契约。契约层只回答「值是什么类型」，不回答「怎么写给人看」。
 * 本文件不带 React / scss 依赖，可被 `node --test` 直接覆盖。
 *
 * 所有函数对坏数据一律**降级成 `displayText`**，不抛异常 —— 渲染层崩一屏比显示 `-` 糟得多。
 */

import type { EnumOption } from 'dasep-common/schema'

/** 默认空值占位。 */
export const EMPTY_TEXT = '-'

/** `formatValue` 的展示口径（比 `ColumnRenderer` 窄，只保留「怎么把值写成一行字」的差异）。 */
export type ValueKind = 'text' | 'number' | 'date' | 'boolean' | 'json'

/** 是否「纯对象」：排除 `Date` / `Map` / 类实例等有原型的内建对象 —— 它们不是「空对象」。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null) return false
    const proto: unknown = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}

/** 空值判定：`null` / `undefined` / 纯空白串 / 空数组 / 空**纯**对象。 */
export function isEmptyValue(value: unknown): boolean {
    if (value === null || value === undefined) return true
    if (typeof value === 'string') return value.trim() === ''
    if (Array.isArray(value)) return value.length === 0
    if (isPlainObject(value)) return Object.keys(value).length === 0
    return false
}

/**
 * 通用文本：对象 / 数组走紧凑 JSON，其余 `String()`。
 *
 * `Date` 单独走 `formatDate` —— 否则会显示成带引号的 ISO 串（`"2026-10-10T…"`）。
 */
export function displayText(value: unknown, emptyText: string = EMPTY_TEXT): string {
    if (isEmptyValue(value)) return emptyText
    if (value instanceof Date) return formatDate(value)
    if (typeof value === 'object') return displayJson(value)
    return String(value)
}

/** 紧凑 JSON 文本；超长截断。循环引用 / 不可序列化 → 空占位。 */
export function displayJson(value: unknown, maxLength = 60): string {
    if (value === undefined) return EMPTY_TEXT
    let text: string | undefined
    try {
        text = JSON.stringify(value)
    } catch {
        return EMPTY_TEXT
    }
    if (text === undefined) return EMPTY_TEXT
    if (text.length <= maxLength) return text
    return `${text.slice(0, Math.max(0, maxLength - 1))}…`
}

// ──────────────────────────────────────────────────────────── 数字

/** 货币符号表；未收录的币种退化成「代码 + 空格」前缀。 */
const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
    CNY: '¥',
    RMB: '¥',
    JPY: '¥',
    USD: '$',
    EUR: '€',
    GBP: '£',
    HKD: 'HK$',
    TWD: 'NT$',
    KRW: '₩',
}

function toNumber(value: unknown): number | undefined {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
    if (typeof value === 'string' && value.trim() !== '') {
        const num = Number(value)
        return Number.isFinite(num) ? num : undefined
    }
    return undefined
}

function group(num: number, minDigits = 0): string {
    return num.toLocaleString('zh-CN', {
        minimumFractionDigits: minDigits,
        maximumFractionDigits: Math.max(minDigits, 3),
    })
}

/** 去掉浮点误差尾巴（`0.1+0.2` → `0.3`）。 */
function trimFloat(num: number): string {
    return String(Math.round(num * 1e6) / 1e6)
}

/**
 * 数字格式化。`format` 支持的取值（其余一律原样输出数字）：
 *
 * | `format` | 含义 | 例 |
 * |---|---|---|
 * | `thousands` | 分组千分位 | `1234567` → `1,234,567` |
 * | `percent` | 原样加 `%`（值已是百分数） | `35` → `35%` |
 * | `ratio-percent` | 比值转百分数 | `0.35` → `35%` |
 * | `currency` / `currency:CNY` | 货币，两位小数（缺省 CNY） | `1234.5` → `¥1,234.5` |
 * | `fixed:2` | 固定小数位 | `1.5` → `1.50` |
 */
export function formatNumber(value: unknown, format?: string): string {
    const num = toNumber(value)
    if (num === undefined) return displayText(value)
    if (!format) return String(num)

    if (format === 'thousands') return group(num)
    if (format === 'percent') return `${trimFloat(num)}%`
    if (format === 'ratio-percent') return `${trimFloat(num * 100)}%`
    if (format.startsWith('fixed:')) {
        const digits = Number(format.slice('fixed:'.length))
        if (Number.isFinite(digits)) {
            return num.toFixed(Math.max(0, Math.min(20, Math.trunc(digits))))
        }
    }
    if (format === 'currency' || format.startsWith('currency:')) {
        const raw = format.includes(':') ? format.slice(format.indexOf(':') + 1) : 'CNY'
        const code = raw.trim().toUpperCase() || 'CNY'
        const symbol = CURRENCY_SYMBOLS[code] ?? `${code} `
        return `${symbol}${group(num, 2)}`
    }
    return String(num)
}

// ──────────────────────────────────────────────────────────── 日期

const DATE_TOKEN_KEYS = ['yyyy', 'yy', 'MM', 'M', 'dd', 'd', 'HH', 'H', 'mm', 'm', 'ss', 's'] as const

function pad(num: number, length = 2): string {
    return String(num).padStart(length, '0')
}

function toDate(value: unknown): Date | undefined {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value
    if (typeof value === 'number' && Number.isFinite(value)) {
        // 秒级时间戳（约 10 位）自动升到毫秒
        const ms = Math.abs(value) < 1e12 ? value * 1000 : value
        const date = new Date(ms)
        return Number.isNaN(date.getTime()) ? undefined : date
    }
    if (typeof value === 'string' && value.trim() !== '') {
        const date = new Date(value)
        return Number.isNaN(date.getTime()) ? undefined : date
    }
    return undefined
}

function tokenValue(token: string, date: Date): string {
    switch (token) {
        case 'yyyy':
            return String(date.getFullYear())
        case 'yy':
            return String(date.getFullYear()).slice(-2)
        case 'MM':
            return pad(date.getMonth() + 1)
        case 'M':
            return String(date.getMonth() + 1)
        case 'dd':
            return pad(date.getDate())
        case 'd':
            return String(date.getDate())
        case 'HH':
            return pad(date.getHours())
        case 'H':
            return String(date.getHours())
        case 'mm':
            return pad(date.getMinutes())
        case 'm':
            return String(date.getMinutes())
        case 'ss':
            return pad(date.getSeconds())
        case 's':
            return String(date.getSeconds())
        default:
            return token
    }
}

/**
 * 日期格式化，默认 `yyyy-MM-dd HH:mm`。
 * 支持令牌 `yyyy yy MM M dd d HH H mm m ss s`；其余字符原样保留。
 * 接受的输入：`Date`、毫秒/秒时间戳、可解析字符串（ISO 8601 等）；不认识则降级成 `displayText`。
 */
export function formatDate(value: unknown, format = 'yyyy-MM-dd HH:mm'): string {
    const date = toDate(value)
    if (!date) return displayText(value)
    const pattern = new RegExp(DATE_TOKEN_KEYS.join('|'), 'g')
    return format.replace(pattern, (token) => tokenValue(token, date))
}

// ──────────────────────────────────────────────────────────── 布尔 / 枚举

/** 布尔展示：`是` / `否`；`1/0`、`'true'/'false'` 也认；其余回落通用文本。 */
export function displayBoolean(value: unknown): string {
    if (value === true || value === 1 || value === '1' || value === 'true') return '是'
    if (value === false || value === 0 || value === '0' || value === 'false') return '否'
    return displayText(value)
}

/** 枚举取值 → 展示文案（`EnumOption.label` 缺省用 `String(value)`）；查不到回落通用文本。 */
export function displayEnum(value: unknown, options: readonly EnumOption[] | undefined): string {
    if (options && options.length > 0) {
        const hit = options.find(
            (option) => option.value === value || String(option.value) === String(value),
        )
        if (hit) return hit.label ?? String(hit.value)
    }
    return displayText(value)
}

// ──────────────────────────────────────────────────────────── 统一入口

/** 按展示口径把值写成一行文本。`json` 口径不吃空值占位（空对象 / 空数组要如实显示）。 */
export function formatValue(
    value: unknown,
    kind: ValueKind,
    format?: string,
    emptyText: string = EMPTY_TEXT,
): string {
    if (kind !== 'json' && isEmptyValue(value)) return emptyText
    switch (kind) {
        case 'number':
            return formatNumber(value, format)
        case 'date':
            return formatDate(value, format)
        case 'boolean':
            return displayBoolean(value)
        case 'json':
            return displayJson(value)
        case 'text':
            return displayText(value, emptyText)
        default:
            return displayText(value, emptyText)
    }
}
