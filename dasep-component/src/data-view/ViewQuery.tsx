/**
 * 数据视图 · 查询区 —— 搜索框（防抖）+ 常驻筛选（+ 可选的「查询 / 重置」按钮）。
 *
 * 两种模式：
 *  - **即时**（不给 `onApply`）：搜索防抖 250ms、筛选一改就上报，与旧列表行为一致；
 *  - **手动**（给 `onApply`）：搜索 / 筛选先攒在本地草稿里，点「查询」才整份提交。
 */

import { useEffect, useRef, useState } from 'react'
import type { FilterModel, ResolvedFieldModel } from '@dasep-ai/common'
import { resolveWidgetComponent } from '../schema-form/widgets/index.tsx'
import type { ViewQueryProps } from './types.ts'
import { filterValues } from './helpers.ts'
import styles from '../styles/schema-view.module.scss'
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.data-view-query")

/** 带防抖的搜索框；`debounceMs <= 0` 时每次输入立即上报（手动查询模式用）。 */
function SearchBox({
    value,
    placeholder,
    debounceMs = 250,
    onChange,
}: {
    value: string
    placeholder: string
    debounceMs?: number
    onChange?: (value: string) => void
}) {
    const [text, setText] = useState(value)
    const external = useRef(value)

    // 外部值变了（宿主重置了搜索）才回灌，避免打字时被覆盖
    useEffect(() => {
        if (value !== external.current) {
            external.current = value
            setText(value)
        }
    }, [value])

    useEffect(() => {
        if (text === external.current) return
        if (debounceMs <= 0) {
            external.current = text
            onChange?.(text)
            return
        }
        const timer = window.setTimeout(() => {
            external.current = text
            onChange?.(text)
        }, debounceMs)
        return () => window.clearTimeout(timer)
    }, [text, onChange, debounceMs])

    return (
        <input
            className={styles.searchInput}
            value={text}
            placeholder={placeholder}
            readOnly={onChange === undefined}
            onChange={(event) => setText(event.target.value)}
        />
    )
}

/**
 * 筛选条一项：按已解析的控件类型渲染（枚举出下拉、布尔出开关……）。
 *
 * **不另起标题**：字段名通过 `placeholder` 传给控件 ——
 * 下拉会把它当第一项（默认显示），文本框会当输入提示，都不会多占一行。
 */
function FilterField({
    filter,
    value,
    onFilterChange,
}: {
    filter: FilterModel
    value: unknown
    onFilterChange?: (name: string, value: unknown) => void
}) {
    // `FilterModel` 只带字段名 + 契约 + 控件，控件需要 `ResolvedFieldModel`，这里补全其余字段
    const field: ResolvedFieldModel = {
        name: filter.field,
        spec: filter.spec,
        widget: filter.widget,
        label: filter.label,
        required: false,
        readOnly: false,
        span: 1,
        placeholder: filter.label,
    }
    const Widget = resolveWidgetComponent(filter.widget)
    return (
        <label className={styles.filterItem}>
            <Widget
                field={field}
                value={value}
                readOnly={onFilterChange === undefined}
                onChange={(next) => onFilterChange?.(filter.field, next)}
            />
        </label>
    )
}

export default function ViewQuery({ model, onSearchChange, onFilterChange, onApply, onReset }: ViewQueryProps) {
    const search = model.search
    const manual = onApply !== undefined

    const searchValue = search?.value ?? ''
    const filterMap = filterValues(model)
    // 模型侧的签名：只有它变了才回灌草稿（打字过程不会误触发）
    const sig = JSON.stringify({ s: searchValue, f: filterMap })

    const [draft, setDraft] = useState<{ search: string; filters: Record<string, unknown> }>(() => ({
        search: searchValue,
        filters: filterMap,
    }))
    const latest = useRef({ search: searchValue, filters: filterMap })
    latest.current = { search: searchValue, filters: filterMap }
    const sigRef = useRef(sig)
    useEffect(() => {
        if (sig === sigRef.current) return
        sigRef.current = sig
        setDraft(latest.current)
    }, [sig])

    if (!search && model.filters.length === 0) return null

    const handleApply = () => {
        const query = { search: draft.search, filters: draft.filters }
        log.info("提交查询", { op: "query", where: "data-view/ViewQuery.tsx#handleApply", fields: { search: sanitizeValue(draft.search), filters: sanitizeValue(draft.filters) } })
        onApply?.(query)
    }
    const handleReset = () => {
        log.info("重置查询", { op: "reset", where: "data-view/ViewQuery.tsx#handleReset", fields: { search: "", filters: {} } })
        setDraft({ search: '', filters: {} })
        onReset?.()
    }

    return (
        <div className={styles.filters}>
            {search && (
                <SearchBox
                    value={manual ? draft.search : search.value}
                    placeholder={search.placeholder}
                    debounceMs={manual ? 0 : 250}
                    onChange={manual ? (value) => setDraft((prev) => ({ ...prev, search: value })) : onSearchChange}
                />
            )}
            {model.filters.map((filter) => (
                <FilterField
                    key={filter.field}
                    filter={filter}
                    value={manual ? draft.filters[filter.field] : filter.value}
                    onFilterChange={
                        manual
                            ? (name, value) => setDraft((prev) => ({ ...prev, filters: { ...prev.filters, [name]: value } }))
                            : onFilterChange
                    }
                />
            ))}
            {(onApply || onReset) && (
                <span className={styles.queryActions}>
                    {onApply && (
                        <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} onClick={handleApply}>
                            查询
                        </button>
                    )}
                    {onReset && (
                        <button type="button" className={styles.btn} onClick={handleReset}>
                            重置
                        </button>
                    )}
                </span>
            )}
        </div>
    )
}
