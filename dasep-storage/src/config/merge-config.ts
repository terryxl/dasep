/**
 * 配置默认值的「合并覆盖」——用于安装 / 升级时把仓库模板与用户现有配置合并。
 *
 * 为什么需要它（CHECKLIST.md §B）：
 *   - 重装 / 升级**不能吃掉用户改动**（不能整体覆盖）；
 *   - 但升级**新增的配置项要能补进既有文件**（不能"已存在就跳过"，否则新版本加的字段
 *     用户永远看不到）。
 * 两条同时满足只有一个做法：**深合并，用户已有值优先、缺失的默认键补入**。
 *
 * 语义：
 *   - 两侧都是**普通对象**（非数组 / 非 null）→ 递归合并；
 *   - 其余（数组 / 标量 / 类型不一致）→ **用户值整体优先**（用户侧存在即用用户值）；
 *   - 用户侧缺失（`undefined`）的键 → 用默认值补齐；
 *   - 入参不被修改，返回新对象。
 *
 * 注意与 DSH `SettingsForms.mergeLayers` 的**方向相反**：那边是「新层覆盖旧层」，
 * 这边是「**已有（用户）值优先**」——默认值只负责补缺，绝不覆盖用户显式设置。
 */

/** 普通对象（排除数组与 null）。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    const proto: unknown = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}

/**
 * 深合并默认值与用户现有值：**用户值优先，新默认键补入**。
 * @param defaults - 模板 / 新版本默认值。
 * @param local - 已存在的用户配置（整份对象；文件缺失时传 `{}`）。
 * @returns 合并结果（新对象）。
 */
export function mergeConfigDefaults<T>(defaults: T, local: unknown): T {
    if (isPlainRecord(defaults) && isPlainRecord(local)) {
        const merged: Record<string, unknown> = { ...defaults }
        for (const [key, value] of Object.entries(local)) {
            if (value === undefined) continue
            merged[key] = Object.prototype.hasOwnProperty.call(defaults, key)
                ? mergeConfigDefaults((defaults as Record<string, unknown>)[key], value)
                : value
        }
        return merged as T
    }
    return (local === undefined ? defaults : local) as T
}
