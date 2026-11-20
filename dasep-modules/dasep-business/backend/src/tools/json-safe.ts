/**
 * 工具输出的「无损 JSON」收口。
 *
 * ## 为什么需要
 *
 * 宿主（`@deepseek-ai/dsh-tools`）在工具返回后立刻对结果做一次 `snapshotJsonValue()` 校验：
 * 只接受 `null` / boolean / **有限且非 -0** 的 number / string / 稠密原生数组 / **普通对象**
 * （自有可枚举字符串键、值本身也必须是 JSON 值）。任何一项不合格 ⇒ 整体判
 * `tool "xxx" returned invalid output: value is not lossless JSON` ⇒ `INVALID_TOOL_OUTPUT`，
 * 工具调用直接失败。
 *
 * 2026-11-20 实报：`dasep_table_list` 对真实表每次都失败。根因是结果里带了一个
 * `dataScope: undefined` 的自有键（本地模式没有 dataScope）。`JSON.stringify` 会把
 * undefined 静默丢掉，所以肉眼看不出来 —— 但校验发生在 stringify **之前**。
 *
 * ## 口径
 *
 * 在**工具边界**统一过一遍，而不是在每个 return 处手工挑键：
 * - 对象的 `undefined` / 函数 / symbol 值 ⇒ 整键省略；
 * - 数组里的 `undefined` ⇒ `null`（保持下标）；
 * - `NaN` / `Infinity` ⇒ `null`；`-0` ⇒ `0`；
 * - `BigInt` ⇒ 十进制字符串（`155…n` 这种上游 id 不能变成裸数字）；
 * - `Date` ⇒ ISO 字符串；其它类实例 ⇒ 摊平成普通对象（只取自有可枚举键）。
 *
 * 副作用可控：只改形状、不改值；`null`、布尔、字符串、安全整数原样返回。
 */

/** 深度清理为宿主可接受的无损 JSON 值（顶层为 undefined 时返回 `null`）。 */
export function toLosslessJson(value: unknown): unknown {
    const cleaned = clean(value, 0)
    return cleaned === undefined ? null : cleaned
}

const MAX_DEPTH = 32

function clean(value: unknown, depth: number): unknown {
    if (value === null) return null
    const t = typeof value
    if (t === 'string' || t === 'boolean') return value
    if (t === 'number') {
        const n = value as number
        if (!Number.isFinite(n)) return null
        // -0 不是无损 JSON（JSON.parse('-0') 得到 -0，但宿主只收 0）
        return Object.is(n, -0) ? 0 : n
    }
    if (t === 'bigint') return (value as bigint).toString()
    if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined
    if (depth >= MAX_DEPTH) return null
    const obj = value as object
    if (Array.isArray(obj)) {
        const out: unknown[] = []
        for (const item of obj) {
            const inner = clean(item, depth + 1)
            // 稀疏数组 / undefined 元素 → null，保持长度与下标
            out.push(inner === undefined ? null : inner)
        }
        return out
    }
    if (typeof (obj as { toJSON?: unknown }).toJSON === 'function') {
        return clean((obj as { toJSON: () => unknown }).toJSON(), depth + 1)
    }
    if (obj instanceof Date) return Number.isNaN(obj.getTime()) ? null : obj.toISOString()
    const out: Record<string, unknown> = {}
    for (const [key, innerRaw] of Object.entries(obj as Record<string, unknown>)) {
        const inner = clean(innerRaw, depth + 1)
        if (inner === undefined) continue
        out[key] = inner
    }
    return out
}
