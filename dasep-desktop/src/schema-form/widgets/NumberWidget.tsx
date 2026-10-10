/**
 * 数字族控件：`number` / `slider` / `rate`。
 *
 * `slider` 只在「窄区间」时由 `widget-map` 自动选中（`SLIDER_MAX_STEPS`），
 * 此时上下界与步长必然齐全；仍做缺省兜底，免得手写 `ViewConfig` 指定 `slider` 时控件崩掉。
 */

import type { WidgetProps } from '../types.ts'
import { asNumber, asText, widgetId } from './shared.ts'
import styles from '../../styles/schema-view.module.scss'

/** 缺省步长 / 上下界：`slider` 用。 */
const DEFAULT_MIN = 0
const DEFAULT_MAX = 100
const DEFAULT_STEP = 1

/** `rate` 的最大星数。 */
const DEFAULT_RATE_MAX = 5

export default function NumberWidget({ field, value, readOnly, onChange, onBlur }: WidgetProps) {
    const { minimum, maximum, step, maxLength } = field.spec.constraints ?? {}

    if (field.widget === 'slider') {
        const min = minimum ?? DEFAULT_MIN
        const max = maximum ?? DEFAULT_MAX
        const stride = step && step > 0 ? step : DEFAULT_STEP
        const current = typeof value === 'number' ? value : min
        const percent = max > min ? ((current - min) / (max - min)) * 100 : 0
        return (
            <div className={styles.widgetSliderRow}>
                <input
                    id={widgetId(field.name)}
                    className={styles.widgetSlider}
                    type="range"
                    min={min}
                    max={max}
                    step={stride}
                    value={current}
                    disabled={readOnly}
                    onChange={(event) => onChange(Number(event.target.value))}
                    onBlur={onBlur}
                />
                <span className={styles.widgetSliderValue}>{Math.round(percent)}%</span>
                <span className={styles.widgetSliderNumber}>{current}</span>
            </div>
        )
    }

    if (field.widget === 'rate') {
        const max = maximum ?? DEFAULT_RATE_MAX
        const current = typeof value === 'number' ? Math.trunc(value) : 0
        const stars: number[] = []
        for (let index = 1; index <= max; index += 1) stars.push(index)
        return (
            <span className={styles.widgetRate}>
                {stars.map((star) => (
                    <button
                        key={star}
                        type="button"
                        className={star <= current ? `${styles.widgetRateStar} ${styles.widgetRateStarOn}` : styles.widgetRateStar}
                        disabled={readOnly}
                        aria-label={`${star} 星`}
                        onClick={() => onChange(star === current ? 0 : star)}
                    >
                        ★
                    </button>
                ))}
                {current > 0 && <span className={styles.widgetRateValue}>{current}</span>}
            </span>
        )
    }

    return (
        <input
            id={widgetId(field.name)}
            className={styles.widgetInput}
            type="number"
            value={asText(value)}
            placeholder={field.placeholder ?? ''}
            readOnly={readOnly}
            min={minimum}
            max={maximum}
            step={step}
            // 数字字段的 `maxLength` 按位数折算，避免输入法塞进超长串
            maxLength={typeof maxLength === 'number' ? maxLength : undefined}
            onChange={(event) => onChange(asNumber(event.target.value))}
            onBlur={onBlur}
        />
    )
}
