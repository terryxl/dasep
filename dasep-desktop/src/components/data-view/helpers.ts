/**
 * 数据视图 · 纯展示辅助 —— 无状态、可单测。
 *
 * 这些函数原本内联在 `SchemaTable` 里；拆件时集中到这里，供各构件共用。
 */

import type { CSSProperties } from 'react'
import type { ListPageModel, ResolvedColumn, SortSpec, UiActionModel, UiIntent } from 'dasep-common/schema'
import styles from '../../styles/schema-view.module.scss'

/** 动作按钮的类名（primary / danger / 默认）。 */
export function actionClass(action: UiActionModel): string {
    if (action.variant === 'primary') return `${styles.btn} ${styles.btnPrimary}`
    if (action.variant === 'danger') return `${styles.btn} ${styles.btnDanger}`
    return styles.btn
}

/** 列对齐类名。 */
export function alignClass(column: ResolvedColumn): string {
    if (column.align === 'center') return styles.alignCenter
    if (column.align === 'right') return styles.alignRight
    return styles.alignLeft
}

/** 列宽（px 数字 / 百分比字符串 / min / max）。 */
export function columnStyle(column: ResolvedColumn): CSSProperties {
    const style: CSSProperties = {}
    if (column.width !== undefined) style.width = column.width
    if (column.minWidth !== undefined) style.minWidth = column.minWidth
    if (column.maxWidth !== undefined) style.maxWidth = column.maxWidth
    return style
}

/** 表头排序标记：可排序给 ↕，当前升序 ↑、降序 ↓。 */
export function sortMark(column: ResolvedColumn, sort: SortSpec | undefined): string {
    if (!column.sortable) return ''
    if (sort?.field !== column.name) return '↕'
    return sort.dir === 'asc' ? '↑' : '↓'
}

/** 总页数（至少 1 页）。 */
export function pageCountOf(model: ListPageModel): number {
    const { total, size } = model.pagination
    if (!Number.isFinite(size) || size <= 0) return 1
    return Math.max(1, Math.ceil(total / size))
}

/** 当前筛选值集合（只收有值的项）。 */
export function filterValues(model: ListPageModel): Record<string, unknown> {
    const values: Record<string, unknown> = {}
    for (const filter of model.filters) {
        if (filter.value !== undefined) values[filter.field] = filter.value
    }
    return values
}

/**
 * 把「当前这一屏的完整状态」包成一个 `list` 意图。
 *
 * 约定：`list` 意图是**完整快照**，宿主整份覆盖 `ListUiState` 即可；
 * `sort` 传 `null` = 清空排序（区别于「未带 = 保持不变」）。
 */
export function listIntent(
    model: ListPageModel,
    patch: { page?: number; size?: number; sort?: SortSpec | null; filters?: Record<string, unknown>; search?: string },
): UiIntent {
    return {
        kind: 'list',
        page: patch.page ?? model.pagination.page,
        size: patch.size ?? model.pagination.size,
        sort: patch.sort !== undefined ? patch.sort : (model.sort ?? null),
        filters: patch.filters ?? filterValues(model),
        search: patch.search ?? model.search?.value ?? '',
    }
}
