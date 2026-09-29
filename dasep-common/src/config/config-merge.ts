/**
 * 配置合并与校验（纯函数，无 IO）
 *
 * 口径见 docs/dasep/CONFIG.zh.md §4 生效优先级、§5 稀疏存储约定。
 */

import type { ConfigValue, IConfigFieldSchema, IConfigMergeResult, IPluginConfigSchema } from './config.types.ts'

/** 判断实际值是否符合 schema 声明的类型 */
function matchesType(value: unknown, field: IConfigFieldSchema): boolean {
    switch (field.type) {
        case 'string':
            return typeof value === 'string'
        case 'number':
            // 拒绝 NaN / Infinity：写进 JSON 会变成 null，属于静默数据损坏
            return typeof value === 'number' && Number.isFinite(value)
        case 'boolean':
            return typeof value === 'boolean'
        case 'array':
            return Array.isArray(value)
        case 'object':
            return typeof value === 'object' && value !== null && !Array.isArray(value)
    }
}

/** 校验单个覆盖值是否可用 */
function checkValue(key: string, value: unknown, field: IConfigFieldSchema): string | null {
    if (!matchesType(value, field)) {
        return `类型不符：schema 声明 ${field.type}，实际 ${value === null ? 'null' : typeof value}`
    }
    if (field.enum && !field.enum.includes(value as ConfigValue)) {
        return `不在 enum 取值范围内：${JSON.stringify(field.enum)}`
    }
    return null
}

/**
 * 把 schema 默认值与稀疏覆盖合并成生效配置。
 *
 * 关键约定（CONFIG.zh.md §5）：
 *   - 只写差异：未出现在覆盖里的 key 一律取 schema 默认值
 *   - 删除即回落：覆盖里没有该 key = 用默认值，无「置空」语义
 *   - 未知 key / 类型不符：剔除该项 + 记入 rejected，**不静默接受、不自动转型**
 */
export function mergePluginConfig<T extends Record<string, ConfigValue>>(
    schema: IPluginConfigSchema,
    override: Record<string, ConfigValue> | null | undefined,
): IConfigMergeResult<T> {
    const value = {} as Record<string, ConfigValue>
    const rejected: Array<{ key: string; reason: string }> = []

    // L1 基线：schema 默认值
    for (const [key, field] of Object.entries(schema)) {
        value[key] = field.default
    }

    if (!override) return { value: value as T, rejected }

    for (const [key, raw] of Object.entries(override)) {
        const field = schema[key]
        if (!field) {
            rejected.push({ key, reason: '未知 key：不在 schema 中' })
            continue
        }
        const err = checkValue(key, raw, field)
        if (err) {
            rejected.push({ key, reason: err })
            continue
        }
        value[key] = raw
    }

    return { value: value as T, rejected }
}

/**
 * 校验待写入的覆盖补丁（写入路径用，比读取路径严格）。
 * 非法项直接抛错——写入时静默丢数据比报错更糟。
 * @returns 规范化后的补丁；值为 undefined 的 key 会被剔除（由调用方转成删除）
 */
export function validatePatch(
    schema: IPluginConfigSchema,
    patch: Record<string, ConfigValue | undefined>,
): Record<string, ConfigValue> {
    const out: Record<string, ConfigValue> = {}
    const errors: string[] = []

    for (const [key, raw] of Object.entries(patch)) {
        if (raw === undefined) continue // 删除语义，交调用方处理
        const field = schema[key]
        if (!field) {
            errors.push(`未知 key「${key}」：不在 schema 中`)
            continue
        }
        const err = checkValue(key, raw, field)
        if (err) errors.push(`key「${key}」${err}`)
        else out[key] = raw
    }

    if (errors.length > 0) {
        throw new Error(`配置校验失败，已整体拒绝写入：\n  - ${errors.join('\n  - ')}`)
    }
    return out
}
