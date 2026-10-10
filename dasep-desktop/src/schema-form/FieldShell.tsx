/**
 * 字段外壳 —— 标签 + 必填星号 + 控件槽 + 说明 + 错误。
 *
 * 表单与详情共用同一套栅格跨度（`ResolvedField.span`），所以两处布局天然对齐。
 * 刻意不做「自己管理值」的事：控件槽由调用方塞进来，本组件只管排版与文案。
 */

import type { ReactNode } from 'react'
import type { ResolvedFieldModel } from 'dasep-common/schema'
import { widgetId } from './widgets/shared.ts'
import styles from '../styles/schema-view.module.scss'

interface Props {
    field: ResolvedFieldModel
    /** 控件槽（表单）/ 只读文本（详情） */
    children: ReactNode
    /** 详情态：标签在上、值在下的堆叠样式 */
    stacked?: boolean
}

export default function FieldShell({ field, children, stacked = false }: Props) {
    return (
        <div
            className={[
                styles.field,
                stacked ? styles.fieldStacked : '',
                field.span === 2 ? styles.span2 : field.span === 3 ? styles.span3 : styles.span1,
            ]
                .filter(Boolean)
                .join(' ')}
        >
            <label className={styles.fieldLabel} htmlFor={widgetId(field.name)}>
                <span className={styles.fieldName}>{field.label}</span>
                {field.required && <span className={styles.fieldRequired}>*</span>}
                {/* 详情态整页都是只读的（`compose` 会把字段标成 readOnly），逐字段再挂一个角标纯属噪音 */}
                {field.readOnly && !stacked && <span className={styles.fieldBadge}>只读</span>}
            </label>
            <div className={styles.fieldControl}>{children}</div>
            {field.help && <div className={styles.fieldHelp}>{field.help}</div>}
            {field.error && <div className={styles.fieldError}>{field.error}</div>}
        </div>
    )
}
