/**
 * 外部时间的规范化（纯函数，零依赖）。
 *
 * 用途：接外部系统的时间字段（MES 的 10 位秒、JS 的 13 位毫秒、GitHub 的整秒 ISO、
 * 人手工填的 `2026-11-01 14:30`）时，先统一成同一种形状再比较或落库。
 *
 * 为什么必须做：`new Date(1793512800)` 不会报错，它给你 1970-01-21 ——
 * 把秒当毫秒是最常见、也最安静的错。
 */

/** 秒与毫秒的分界：1e12 毫秒 ≈ 2001 年，1e12 秒 ≈ 公元 33658 年。10 位数字落在秒区间。 */
const SECOND_MS_LIMIT = 1e12

/** 十位数字 = epoch 秒；十三位 = epoch 毫秒。 */
const EPOCH_SECONDS_RE = /^\d{10}$/
const EPOCH_MILLIS_RE = /^\d{13}$/

/**
 * 把外部时间值规范成 **UTC ISO 字符串**（`2026-11-01T06:00:00.000Z`）。
 *
 * 接受：
 * - `number`：按量纲自动判秒/毫秒（`< 1e12` 视为秒）；
 * - 十位 / 十三位数字**字符串**（很多系统把时间序列化成字符串）；
 * - 其余非空字符串：**原样返回**，交给调用方自己的校验（可能是 ISO，也可能是带时区的写法）。
 *
 * 返回 `''` 表示「没有可用时间」：`null`/`undefined`/空串/`NaN`/`Infinity`。
 *
 * ⚠️ 不抛异常。接外部数据时，一条时间坏了不该让整批事件失败 —— 由调用方决定
 * 是拒绝这条事件，还是退回自己的时钟。
 */
export function toIsoTime(value: unknown): string {
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return ''
        return new Date(value < SECOND_MS_LIMIT ? value * 1000 : value).toISOString()
    }
    if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed === '') return ''
        if (EPOCH_SECONDS_RE.test(trimmed)) return new Date(Number(trimmed) * 1000).toISOString()
        if (EPOCH_MILLIS_RE.test(trimmed)) return new Date(Number(trimmed)).toISOString()
        return trimmed
    }
    return ''
}

/**
 * 时间比较：`a` 是否**严格晚于** `b`。任一侧不可解析时返回 `false`
 * （「不知道」不当成「更新」，否则坏的旧数据会把水位顶掉）。
 */
export function isAfter(a: string, b: string): boolean {
    const left = Date.parse(a)
    const right = Date.parse(b)
    if (Number.isNaN(left) || Number.isNaN(right)) return a > b
    return left > right
}
