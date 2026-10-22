/**
 * 选择族控件：`switch` / `checkbox` / `radio` / `select` / `multiselect` / `tree-select`。
 *
 * 选项一律来自 `field.spec.enum`（编译期已把 OpenAPI 的 `enum` / `oneOf` 收敛成 `EnumOption[]`）。
 * `tree-select` 目前**没有层级数据来源**（`FieldSpec` 里没有 children 概念），退化成扁平 `select` 并给出提示 ——
 * 等 P1 有了 `optionsSource` 再补真树。
 */

import type { WidgetProps } from '../types.ts'
import { asArray, asBool, widgetId } from './shared.ts'
import styles from '../../styles/schema-view.module.scss'

interface Option {
    value: string | number
    label: string
}

function optionsOf(field: WidgetProps['field']): Option[] {
    return (field.spec.enum ?? []).map((option) => ({
        value: option.value,
        label: option.label ?? String(option.value),
    }))
}

function SwitchBody({ field, value, readOnly, onChange }: WidgetProps) {
    const on = asBool(value)
    return (
        <button
            id={widgetId(field.name)}
            type="button"
            role="switch"
            aria-checked={on}
            disabled={readOnly}
            className={on ? `${styles.widgetSwitch} ${styles.widgetSwitchOn}` : styles.widgetSwitch}
            onClick={() => onChange(!on)}
        >
            <span className={styles.widgetSwitchTrack}>
                <span className={styles.widgetSwitchThumb} />
            </span>
            <span className={styles.widgetSwitchText}>{on ? '是' : '否'}</span>
        </button>
    )
}

function CheckboxBody({ field, value, readOnly, onChange }: WidgetProps) {
    return (
        <label className={styles.widgetCheck}>
            <input
                id={widgetId(field.name)}
                type="checkbox"
                checked={asBool(value)}
                disabled={readOnly}
                onChange={(event) => onChange(event.target.checked)}
            />
            <span>{field.spec.description ?? field.label}</span>
        </label>
    )
}

function RadioBody({ field, value, readOnly, onChange }: WidgetProps) {
    const options = optionsOf(field)
    const current = value === null || value === undefined ? undefined : String(value)
    return (
        <span className={styles.widgetRadioGroup}>
            {options.map((option) => {
                const checked = current !== undefined && String(option.value) === current
                return (
                    <label key={String(option.value)} className={styles.widgetRadio}>
                        <input
                            type="radio"
                            name={widgetId(field.name)}
                            value={String(option.value)}
                            checked={checked}
                            disabled={readOnly}
                            onChange={() => onChange(option.value)}
                        />
                        <span>{option.label}</span>
                    </label>
                )
            })}
        </span>
    )
}

function SelectBody({ field, value, readOnly, onChange, onBlur }: WidgetProps) {
    const options = optionsOf(field)
    // 单选：把当前值原样交给 <select>（值可能是 string 或 number，用字符串比较对齐 option）
    const current = value === null || value === undefined ? '' : String(value)
    return (
        <select
            id={widgetId(field.name)}
            className={styles.widgetSelect}
            value={current}
            disabled={readOnly}
            onChange={(event) => {
                const hit = options.find((option) => String(option.value) === event.target.value)
                onChange(hit ? hit.value : event.target.value)
            }}
            onBlur={onBlur}
        >
            <option value="">{field.placeholder ?? '请选择'}</option>
            {options.map((option) => (
                <option key={String(option.value)} value={String(option.value)}>
                    {option.label}
                </option>
            ))}
        </select>
    )
}

function MultiBody({ field, value, readOnly, onChange }: WidgetProps) {
    const options = optionsOf(field)
    const selected = asArray(value).map((item) => String(item))
    return (
        <span className={styles.widgetMulti}>
            {options.map((option) => {
                const checked = selected.includes(String(option.value))
                return (
                    <label key={String(option.value)} className={styles.widgetMultiItem}>
                        <input
                            type="checkbox"
                            checked={checked}
                            disabled={readOnly}
                            onChange={(event) => {
                                const next = event.target.checked
                                    ? [...selected, String(option.value)]
                                    : selected.filter((item) => item !== String(option.value))
                                // 保持原始类型：命中的选项回填 option.value（可能是 number）
                                onChange(
                                    next.map(
                                        (item) => options.find((option2) => String(option2.value) === item)?.value ?? item,
                                    ),
                                )
                            }}
                        />
                        <span>{option.label}</span>
                    </label>
                )
            })}
        </span>
    )
}

export default function ChoiceWidget(props: WidgetProps) {
    const { field } = props
    switch (field.widget) {
        case 'switch':
            return <SwitchBody {...props} />
        case 'checkbox':
            return <CheckboxBody {...props} />
        case 'radio':
            return <RadioBody {...props} />
        case 'multiselect':
            return <MultiBody {...props} />
        case 'tree-select':
            // 无层级来源：退化扁平选择 + 明确提示，别假装有树
            return (
                <span className={styles.widgetWithHint}>
                    <SelectBody {...props} />
                    <span className={styles.widgetHint}>暂无可选层级数据，已按扁平选项渲染</span>
                </span>
            )
        case 'select':
        default:
            return <SelectBody {...props} />
    }
}
