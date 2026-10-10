/**
 * 类型 → 控件 / 渲染器 默认映射（纯函数，零依赖、零 IO）。
 *
 * 渲染层不认 `FieldType`、不解析 `format`；**所有类型判断收敛在本文件**。
 * 解析顺序（高 → 低）：`ViewConfig` 的显式指定 → 本文件的 `format` / `enum` 特判
 * → `FieldType` 默认 → `json` 兜底。口径见 `docs/dasep/schema-form.zh.md` §4。
 */

import type { FieldSpec, FieldType } from './resource.types.ts'
import type { ColumnRenderer, WidgetKind } from './view.types.ts'

/** 窄区间判定：档位数（区间 / 步长）不超过此值且上下界都有 → 用 slider 更顺手。 */
export const SLIDER_MAX_STEPS = 20

/** 超过这个字符数（`maxLength`）的长文本默认给 textarea。 */
export const TEXTAREA_MAX_LENGTH = 255

/** 未配置 `list.columns` 时，默认最多自动出几列。 */
export const DEFAULT_MAX_COLUMNS = 8

/** 默认参与列表的字段类型：复杂结构（object / object 数组）不自动上列，噪。 */
const LISTABLE_TYPES: readonly FieldType[] = [
    'string',
    'number',
    'integer',
    'boolean',
    'date',
    'datetime',
    'time',
    'enum',
    'file',
]

/** 默认可排序的字段类型（复杂结构排序语义模糊，默认关）。 */
const SORTABLE_TYPES: readonly FieldType[] = [
    'string',
    'number',
    'integer',
    'boolean',
    'date',
    'datetime',
    'time',
    'enum',
]

/** 有枚举值即按枚举渲染。 */
export function hasEnum(field: FieldSpec): boolean {
    return Array.isArray(field.enum) && field.enum.length > 0
}

/** 长文本判定：显式 `format: 'textarea'`，或 `maxLength` 超过阈值。 */
export function isLongText(field: FieldSpec): boolean {
    if (field.format === 'textarea') return true
    const maxLength = field.constraints?.maxLength
    return typeof maxLength === 'number' && maxLength > TEXTAREA_MAX_LENGTH
}

/** 窄区间判定：上下界齐、有步长、档位数可控。 */
export function isNarrowRange(field: FieldSpec): boolean {
    const { minimum, maximum, step } = field.constraints ?? {}
    if (typeof minimum !== 'number' || typeof maximum !== 'number') return false
    if (typeof step !== 'number' || step <= 0) return false
    if (maximum < minimum) return false
    return (maximum - minimum) / step <= SLIDER_MAX_STEPS
}

/** 数组元素是不是结构化对象（→ 子表 / JSON，而不是 tags）。 */
export function isObjectArray(field: FieldSpec): boolean {
    return field.type === 'array' && (field.itemType === 'object' || Boolean(field.itemFields?.length))
}

/**
 * `FieldType` + `format` → 默认表单控件。
 *
 * 不含 `ViewConfig` 的显式覆盖 —— 那一步在 `resolveWidget()` 里做。
 */
export function defaultWidgetFor(field: FieldSpec): WidgetKind {
    if (hasEnum(field)) return 'select'

    switch (field.type) {
        case 'boolean':
            return 'switch'
        case 'file':
            return 'file'
        case 'date':
            return 'date'
        case 'datetime':
            return 'datetime'
        case 'time':
            return 'time'
        case 'number':
        case 'integer':
            return isNarrowRange(field) ? 'slider' : 'number'
        case 'array':
            if (field.itemType === 'enum') return 'multiselect'
            if (isObjectArray(field)) return 'table'
            return 'tags'
        case 'object':
            return field.fields?.length ? 'subform' : 'json'
        case 'string':
            // writeOnly 是「只进不出」的强信号（密码 / 密钥），默认给密码框
            if (field.format === 'password' || field.writeOnly === true) return 'password'
            if (isLongText(field)) return 'textarea'
            return 'text'
        default:
            // 'enum' 已在上方短路；'unknown' 落这里
            return 'json'
    }
}

/** `FieldType` + `format` → 默认列表单元格渲染器。 */
export function defaultRendererFor(field: FieldSpec): ColumnRenderer {
    if (hasEnum(field)) return 'tag'

    switch (field.type) {
        case 'boolean':
            return 'boolean'
        case 'date':
        case 'datetime':
        case 'time':
            return 'date'
        case 'number':
        case 'integer':
            return 'number'
        case 'file':
            return field.format === 'image' ? 'image' : 'link'
        case 'array':
        case 'object':
            return 'json'
        case 'string':
            return field.format === 'uri' || field.format === 'url' ? 'link' : 'text'
        default:
            return 'json'
    }
}

/** 显式指定优先，否则回落默认映射。 */
export function resolveWidget(field: FieldSpec, override?: WidgetKind): WidgetKind {
    return override ?? defaultWidgetFor(field)
}

/** 显式指定优先，否则回落默认映射。 */
export function resolveRenderer(field: FieldSpec, override?: ColumnRenderer): ColumnRenderer {
    return override ?? defaultRendererFor(field)
}

/** 该字段默认是否可排序。 */
export function defaultSortable(field: FieldSpec): boolean {
    return SORTABLE_TYPES.includes(field.type)
}

/** 该字段是否适合自动上列表（排除 writeOnly 与复杂结构）。 */
export function isListableField(field: FieldSpec): boolean {
    if (field.writeOnly === true) return false
    // 基本类型数组（如 tags）能当一列看；array<object> 只会渲染成一坨 JSON，不上
    if (field.type === 'array') return !isObjectArray(field)
    return LISTABLE_TYPES.includes(field.type)
}

/**
 * 未配置 `list.columns` 时的默认列：按 spec 顺序取前 `max` 个可列字段。
 *
 * 只取基本类型（`isListableField`），object / object 数组不自动上列 ——
 * 它们渲染成 JSON 反而占宽又难读，需要时由 `ViewConfig` 显式指定。
 */
export function defaultColumnFields(
    fields: readonly FieldSpec[],
    max: number = DEFAULT_MAX_COLUMNS,
): readonly FieldSpec[] {
    return fields.filter(isListableField).slice(0, Math.max(0, max))
}
