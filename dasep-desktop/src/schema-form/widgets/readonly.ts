/**
 * 控件 → 只读文本（纯函数，零 React）。
 *
 * 详情页与只读表单共用：同一个值，在表单里由控件编辑、在详情里要写成人读的一行字。
 * 口径跟着控件走（`select` 出枚举 label、`date` 出 `yyyy-MM-dd`），而不是跟着字段类型走 ——
 * 因为控件是 `compose` 已经解析完的最终判据。
 */

import type { ResolvedFieldModel } from 'dasep-common/schema'
import {
    EMPTY_TEXT,
    displayBoolean,
    displayEnum,
    displayJson,
    displayText,
    formatDate,
    formatNumber,
} from '../display.ts'

/** 密码 / 密钥类字段的只读占位。 */
const SECRET_MASK = '••••••'

/** 按已解析控件把值写成人读文本。 */
export function widgetText(
    field: ResolvedFieldModel,
    value: unknown,
    emptyText: string = EMPTY_TEXT,
): string {
    if (value === null || value === undefined || value === '') {
        // 数组 / 对象的空值交由各自的展示口径处理（空数组显示成空更自然）
        if (field.widget !== 'tags' && field.widget !== 'multiselect') return emptyText
    }

    switch (field.widget) {
        case 'switch':
        case 'checkbox':
            return displayBoolean(value)
        case 'number':
        case 'slider':
        case 'rate':
            return formatNumber(value)
        case 'select':
        case 'radio':
        case 'tree-select':
            return displayEnum(value, field.spec.enum)
        case 'multiselect':
        case 'tags':
            if (!Array.isArray(value)) return displayText(value, emptyText)
            if (value.length === 0) return emptyText
            return value.map((item) => displayEnum(item, field.spec.enum)).join('、')
        case 'date':
            return formatDate(value, 'yyyy-MM-dd')
        case 'datetime':
            return formatDate(value, 'yyyy-MM-dd HH:mm')
        case 'time':
            return formatDate(value, 'HH:mm')
        case 'daterange':
            if (!Array.isArray(value) || value.length === 0) return emptyText
            return value
                .filter((item) => item !== null && item !== undefined && item !== '')
                .map((item) => formatDate(item, 'yyyy-MM-dd'))
                .join(' ~ ')
        case 'json':
        case 'table':
        case 'subform':
            return displayJson(value, 200)
        case 'password':
            return value === null || value === undefined || value === '' ? emptyText : SECRET_MASK
        case 'file':
        case 'text':
        case 'textarea':
        default:
            return displayText(value, emptyText)
    }
}
