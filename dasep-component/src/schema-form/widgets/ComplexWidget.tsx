/**
 * 复杂族控件：`tags` / `table` / `subform` / `json` / `file`。
 *
 * `tags` 是真编辑（chips 输入 + 回车提交 + 退格删末尾）。
 * `table`（`array<object>`）与 `subform`（`object`）**P0 退化为 JSON 编辑** ——
 * 逐字段嵌套编辑需要「未解析的 `FieldSpec` → `ResolvedField`」这一步，属于 P1；
 * 与其假装能编辑，不如让用户明确按 JSON 改，并给出一行提示。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { WidgetProps } from '../types.ts'
import { asArray, widgetId } from './shared.ts'
import styles from '../../styles/schema-view.module.scss'
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.schema-widget-complex")

/** 值 → 便于编辑的 JSON 文本。 */
function stringifyJson(value: unknown): string {
    if (value === undefined) return ''
    try {
        return JSON.stringify(value, null, 2)
    } catch {
        return ''
    }
}

// ──────────────────────────────────────────────────────────── tags

function TagsBody({ field, value, readOnly, onChange, onBlur }: WidgetProps) {
    const [draft, setDraft] = useState('')
    const items = asArray(value)
    const removed = (index: number) => onChange(items.filter((_, position) => position !== index))

    const commitDraft = () => {
        const text = draft.trim()
        if (text === '') return
        if (!items.some((item) => String(item) === text)) onChange([...items, text])
        setDraft('')
    }

    return (
        <div className={styles.widgetTags}>
            {items.map((item, index) => (
                <span key={`${String(item)}#${index}`} className={styles.widgetTag}>
                    {String(item)}
                    {!readOnly && (
                        <button
                            type="button"
                            className={styles.widgetTagRemove}
                            aria-label={`移除 ${String(item)}`}
                            onClick={() => removed(index)}
                        >
                            ×
                        </button>
                    )}
                </span>
            ))}
            {!readOnly && (
                <input
                    id={widgetId(field.name)}
                    className={styles.widgetTagInput}
                    value={draft}
                    placeholder={items.length === 0 ? (field.placeholder ?? '输入后回车') : ''}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                            event.preventDefault()
                            commitDraft()
                        } else if (event.key === 'Backspace' && draft === '' && items.length > 0) {
                            removed(items.length - 1)
                        }
                    }}
                    onBlur={() => {
                        commitDraft()
                        onBlur?.()
                    }}
                />
            )}
        </div>
    )
}

// ──────────────────────────────────────────────────────────── json / table / subform

/**
 * JSON 编辑器。
 *
 * 本地保留一份**原始文本**，只在解析成功时才把值递给宿主 —— 否则用户打到一半的半截 JSON
 * 会污染宿主状态（把对象变成字符串）。`emitted` 记着「最后一次递出去的值」，
 * 只在外部值与它不同（= 宿主真的改了值）时才用外部值重置文本，避免打字时被回灌覆盖。
 */
function JsonEditor({
    id,
    value,
    readOnly,
    rows,
    onCommit,
    onBlur,
}: {
    id?: string
    value: unknown
    readOnly: boolean
    rows: number
    onCommit: (value: unknown) => void
    onBlur?: () => void
}) {
    const external = useMemo(() => stringifyJson(value), [value])
    const [text, setText] = useState(external)
    const [error, setError] = useState<string | undefined>(undefined)
    const emitted = useRef<unknown>(value)

    useEffect(() => {
        if (emitted.current === value) return
        emitted.current = value
        setText(external)
        setError(undefined)
    }, [value, external])

    const handle = (next: string) => {
        setText(next)
        if (next.trim() === '') {
            setError(undefined)
            emitted.current = undefined
            onCommit(undefined)
            return
        }
        try {
            const parsed: unknown = JSON.parse(next)
            setError(undefined)
            emitted.current = parsed
            onCommit(parsed)
        } catch (cause) {
            const msg = cause instanceof Error ? cause.message : 'JSON 解析失败'
            setError(msg)
            log.warn("JSON 解析失败，未提交", { op: "parse", where: "schema-form/widgets/ComplexWidget.tsx#JsonEditor.handle", fields: { error: msg, len: next.length } })
        }
    }

    return (
        <span className={styles.widgetWithHint}>
            <textarea
                id={id}
                className={error ? `${styles.widgetJson} ${styles.widgetInputError}` : styles.widgetJson}
                value={text}
                readOnly={readOnly}
                rows={rows}
                spellCheck={false}
                placeholder="{}"
                onChange={(event) => handle(event.target.value)}
                onBlur={onBlur}
            />
            {error && <span className={styles.widgetError}>JSON 无效：{error}</span>}
        </span>
    )
}

function NestedBody({ field, value, readOnly, onChange, onBlur }: WidgetProps) {
    const hint =
        field.widget === 'table'
            ? '嵌套对象数组暂按 JSON 编辑（逐行表格编辑待 P1）'
            : '嵌套对象暂按 JSON 编辑（分组子表单待 P1）'
    return (
        <span className={styles.widgetWithHint}>
            <JsonEditor
                id={widgetId(field.name)}
                value={value}
                readOnly={readOnly}
                rows={5}
                onCommit={onChange}
                onBlur={onBlur}
            />
            <span className={styles.widgetHint}>{hint}</span>
        </span>
    )
}

// ──────────────────────────────────────────────────────────── file

function FileBody({ field, value, readOnly, onChange, onBlur }: WidgetProps) {
    const text = typeof value === 'string' ? value : ''
    return (
        <span className={styles.widgetWithHint}>
            <input
                id={widgetId(field.name)}
                className={styles.widgetInput}
                type="text"
                value={text}
                readOnly={readOnly}
                placeholder={field.placeholder ?? '文件地址 / 路径'}
                onChange={(event) => onChange(event.target.value === '' ? undefined : event.target.value)}
                onBlur={onBlur}
            />
            <span className={styles.widgetHint}>上传走宿主实现（P0 只录入地址）</span>
        </span>
    )
}

// ──────────────────────────────────────────────────────────── 出口

export default function ComplexWidget(props: WidgetProps) {
    switch (props.field.widget) {
        case 'tags':
            return <TagsBody {...props} />
        case 'file':
            return <FileBody {...props} />
        case 'table':
        case 'subform':
            return <NestedBody {...props} />
        case 'json':
        default:
            return (
                <JsonEditor
                    id={widgetId(props.field.name)}
                    value={props.value}
                    readOnly={props.readOnly}
                    rows={5}
                    onCommit={props.onChange}
                    onBlur={props.onBlur}
                />
            )
    }
}
