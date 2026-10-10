/**
 * 文本族控件：`text` / `textarea` / `password`。
 *
 * 三者差别只在 `type` 与所用元素，共用一个实现；`readOnly` 用原生 `readOnly`（不是 `disabled`），
 * 这样只读表单里的文本仍可选中复制。
 */

import type { WidgetProps } from '../types.ts'
import { asText, widgetId } from './shared.ts'
import styles from '../../styles/schema-view.module.scss'

export default function TextWidget({ field, value, readOnly, onChange, onBlur }: WidgetProps) {
    const id = widgetId(field.name)
    const maxLength = field.spec.constraints?.maxLength
    const placeholder = field.placeholder ?? ''

    if (field.widget === 'textarea') {
        return (
            <textarea
                id={id}
                className={styles.widgetTextarea}
                value={asText(value)}
                placeholder={placeholder}
                readOnly={readOnly}
                maxLength={maxLength}
                rows={4}
                onChange={(event) => onChange(event.target.value)}
                onBlur={onBlur}
            />
        )
    }

    const password = field.widget === 'password'
    return (
        <input
            id={id}
            className={styles.widgetInput}
            type={password ? 'password' : 'text'}
            value={asText(value)}
            placeholder={placeholder}
            readOnly={readOnly}
            maxLength={maxLength}
            autoComplete={password ? 'new-password' : undefined}
            onChange={(event) => onChange(event.target.value)}
            onBlur={onBlur}
        />
    )
}
