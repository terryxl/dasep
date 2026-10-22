/**
 * 控件层共享小工具（零 React）—— 各 `*Widget.tsx` 复用，避免每处重复。
 */

/** 稳定的控件 id（`FieldShell` 的 `label[for]` 用）。 */
export function widgetId(name: string): string {
    return `sf-w-${name}`
}

/** 控件值 → 字符串：`null` / `undefined` → `''`；对象走紧凑 JSON。 */
export function asText(value: unknown): string {
    if (value === null || value === undefined) return ''
    if (typeof value === 'object') {
        try {
            return JSON.stringify(value)
        } catch {
            return ''
        }
    }
    return String(value)
}

/** 数字输入：空串 → `undefined`；非数字原样返回 `undefined`（不把 `NaN` 递出去）。 */
export function asNumber(text: string): number | undefined {
    if (text.trim() === '') return undefined
    const num = Number(text)
    return Number.isFinite(num) ? num : undefined
}

/** 字符串数组化：`null` / 非数组 → `[]`。 */
export function asArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : []
}

/** 布尔化：`true` / `1` / `'1'` / `'true'` 视作真。 */
export function asBool(value: unknown): boolean {
    return value === true || value === 1 || value === '1' || value === 'true'
}
