/**
 * 数据视图 · 组合器 —— 把查询 / 按钮 / 列表 / 翻页拼成一个完整列表页。
 *
 * 它是「列表页」这件事的唯一装配点：所有交互在这里换算成 `UiIntent` 交给宿主
 * （排序三击、翻页、改页大小、搜索、筛选、勾选、按钮点击），各子件本身不拼意图。
 *
 * 两个约定（沿用 `schema-form` 渲染层）：
 *  - **`list` 意图是完整快照**，不是增量补丁 —— 每次都把当前 `page` / `size` / `sort` /
 *    `filters` / `search` 一并带上，宿主整份覆盖 `ListUiState` 即可；
 *  - **行内动作 `intent.id` 由本件补**（`bind: 'record'`），用当前行的 `rowKey` 取值。
 */

import type { ResolvedColumn, UiActionModel } from 'dasep-common/schema'
import type { DataListViewProps, ViewActionContext } from './types.ts'
import { resolveActionIntent } from '../../schema-form/intent.ts'
import { listIntent, pageCountOf } from './helpers.ts'
import ViewHeader from './ViewHeader.tsx'
import ViewQuery from './ViewQuery.tsx'
import ViewBatchBar from './ViewBatchBar.tsx'
import ViewTable from './ViewTable.tsx'
import ViewPager from './ViewPager.tsx'
import styles from '../../styles/schema-view.module.scss'

export default function DataListView({
    model,
    onIntent,
    onSearchChange,
    onFilterChange,
    onApply,
    onReset,
    onSelectionChange,
    cellRenderers,
    headerExtra,
    showHeader = true,
    texts,
    className,
}: DataListViewProps) {
    const emit = onIntent
    const disabled = emit === undefined

    const page = model.pagination.page
    const pageCount = pageCountOf(model)

    /** 工具栏 / 批量动作的补齐上下文（都按「当前选择集」补）。 */
    const headContext: ViewActionContext = { selection: model.selection, rowKey: model.rowKey }

    const fireHead = (action: UiActionModel) => {
        if (!emit || action.disabled) return
        emit(resolveActionIntent(action, headContext), headContext)
    }

    const fireBatch = (action: UiActionModel) => {
        if (!emit || action.disabled) return
        emit(action.intent, headContext)
    }

    const fireRow = (action: UiActionModel, context: ViewActionContext) => {
        if (!emit || action.disabled) return
        emit(resolveActionIntent(action, context), context)
    }

    /** 表头三击：升序 → 降序 → 取消（`null` 与「未设置」区分，不会回落到默认排序）。 */
    const toggleSort = (column: ResolvedColumn) => {
        if (!emit) return
        const current = model.sort
        if (current?.field !== column.name) {
            emit(listIntent(model, { page: 1, sort: { field: column.name, dir: 'asc' } }), {})
        } else if (current.dir === 'asc') {
            emit(listIntent(model, { page: 1, sort: { field: column.name, dir: 'desc' } }), {})
        } else {
            emit(listIntent(model, { page: 1, sort: null }), {})
        }
    }

    return (
        <div className={[styles.root, className].filter(Boolean).join(' ')}>
            {showHeader && (
                <ViewHeader
                    title={model.title}
                    toolbar={model.toolbar}
                    extra={headerExtra}
                    disabled={disabled}
                    onAction={fireHead}
                />
            )}

            <ViewQuery
                model={model}
                onSearchChange={onSearchChange}
                onFilterChange={onFilterChange}
                onApply={onApply}
                onReset={onReset}
            />

            <div className={styles.listSlot}>
                <ViewTable
                    model={model}
                    onSort={toggleSort}
                    onSelectionChange={onSelectionChange}
                    onRowAction={fireRow}
                    onIntent={emit}
                    cellRenderers={cellRenderers}
                    texts={texts}
                />

                {/* 勾选后的批量动作（引用提问）：浮在表头多选框上方 */}
                {model.batchActions.length > 0 && model.selection.length > 0 && (
                    <ViewBatchBar actions={model.batchActions} disabled={disabled} onAction={fireBatch} />
                )}
            </div>

            <ViewPager
                page={page}
                pageCount={pageCount}
                size={model.pagination.size}
                sizeOptions={model.pagination.sizeOptions}
                disabled={disabled}
                onPageChange={(next) => emit?.(listIntent(model, { page: next }), {})}
                onSizeChange={(next) => emit?.(listIntent(model, { size: next, page: 1 }), {})}
            />
        </div>
    )
}
