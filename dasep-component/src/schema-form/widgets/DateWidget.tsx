/**
 * 日期族控件：`date` / `datetime` / `time` / `daterange`。
 *
 * 输出**原生 `<input>` 的字符串**（`yyyy-MM-dd` / `yyyy-MM-ddTHH:mm` / `HH:mm`），
 * 而不是 `Date` —— 这样不需要猜后端想要的时区语义，值出网就是用户在框里看到的那串。
 */

import type { WidgetProps } from '../types.ts'
import { formatDate } from '../display.ts'
import { asArray, widgetId } from './shared.ts'
import styles from '../../styles/schema-view.module.scss'

/** 已是目标形状的字符串就原样用，避免 `new Date('09:30')` 这类解析失败。 */
function toInputValue(value: unknown, widget: WidgetProps['field']['widget']): string {
    if (value === null || value === undefined || value === '') return ''

    if (widget === 'time') {
        if (typeof value === 'string' && /^\d{1,2}:\d{2}/.test(value)) return value.slice(0, 5)
        return formatDate(value, 'HH:mm')
    }
    if (widget === 'date') {
        if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value
        return formatDate(value, 'yyyy-MM-dd')
    }
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) {
        return value.slice(0, 16)
    }
    return formatDate(value, 'yyyy-MM-ddTHH:mm')
}

export default function DateWidget({ field, value, readOnly, onChange, onBlur }: WidgetProps) {
    const id = widgetId(field.name)

    if (field.widget === 'daterange') {
        const pair = asArray(value)
        const start = toInputValue(pair[0], 'date')
        const end = toInputValue(pair[1], 'date')
        const emit = (nextStart: string, nextEnd: string) =>
            onChange([nextStart === '' ? undefined : nextStart, nextEnd === '' ? undefined : nextEnd])
        return (
            <span className={styles.widgetRange}>
                <input
                    id={id}
                    className={styles.widgetInput}
                    type="date"
                    value={start}
                    readOnly={readOnly}
                    onChange={(event) => emit(event.target.value, end)}
                    onBlur={onBlur}
                />
                <span className={styles.widgetRangeSep}>~</span>
                <input
                    className={styles.widgetInput}
                    type="date"
                    value={end}
                    readOnly={readOnly}
                    onChange={(event) => emit(start, event.target.value)}
                    onBlur={onBlur}
                />
            </span>
        )
    }

    const type = field.widget === 'date' ? 'date' : field.widget === 'time' ? 'time' : 'datetime-local'
    return (
        <input
            id={id}
            className={styles.widgetInput}
            type={type}
            value={toInputValue(value, field.widget)}
            readOnly={readOnly}
            onChange={(event) => onChange(event.target.value === '' ? undefined : event.target.value)}
            onBlur={onBlur}
        />
    )
}
