/**
 * 数据视图 · 列表区 —— 表头（排序 / 全选）+ 行（勾选 / 单元格）+ 行内动作 + 三态。
 *
 * 布局：**左「数据区」可横向 / 纵向滚动，右「操作列」独立成栏、不参与横向滚动** ——
 * 于是横向滚动条只出现在数据区下方，不会铺到「操作」列底下（本版式口径）。
 *
 * 本件不发意图、不拼 `label`；它只把「用户点了什么」原样上报（`onSort` / `onRowAction` / `onIntent`），
 * 由 `DataListView` 组装成 `UiIntent`。
 *
 * 视口高度：**固定为 10 行（含表头）**，超出即数据区内部纵向滚动 —— 与「每页条数」解耦，
 * 这样切到 20 / 50 条时列表不再把整页撑长，只在框内滚。行数不足 10 行时按实际高度自然收拢。
 *
 * 两栏是**各自独立渲染**的，故需显式对齐：纵向滚动由数据区驱动（`onScroll` → 操作栏 `scrollTop`），
 * 行高则由数据区实测后逐行写回操作行（`getBoundingClientRect`），避免两侧行错位。
 */

import { useLayoutEffect, useRef, useState } from 'react'
import type { ViewTableProps, ViewActionContext } from './types.ts'
import { isActionVisible, isSelected, recordId, toggleSelection } from '../../schema-form/intent.ts'
import { resolveCellRenderer } from '../../schema-form/cells.tsx'
import { mergeTexts } from '../../schema-form/texts.ts'
import { alignClass, columnStyle, sortMark } from './helpers.ts'
import styles from '../../styles/schema-view.module.scss'

/** 视口固定容纳的数据行数（不含表头）。 */
const VISIBLE_ROWS = 10
/** 视口余量：吸顶表头 / 横向滚动条 / 末行描边容易压住最后一行，留 30px 让第 10 行完整可见。 */
const VIEWPORT_SLACK_PX = 30

export default function ViewTable({
    model,
    onSort,
    onSelectionChange,
    onRowAction,
    onIntent,
    cellRenderers,
    texts,
}: ViewTableProps) {
    const copy = mergeTexts(texts)
    const wrapRef = useRef<HTMLDivElement>(null)
    const scrollRef = useRef<HTMLDivElement>(null)
    const paneBodyRef = useRef<HTMLDivElement>(null)
    // 行 hover 需**跨两栏**同步（左右各自渲染，CSS `:hover` 管不到对面），故提为状态
    const [hovered, setHovered] = useState<number | null>(null)

    const hasActions = model.rowActions.length > 0

    // 视口高度 + 两栏行高对齐：都在真实布局后实测（抗字体 / 主题差异）
    useLayoutEffect(() => {
        const wrap = wrapRef.current
        const box = scrollRef.current
        if (!wrap || !box) return

        const head = box.querySelector('thead tr')
        const dataRows = [...box.querySelectorAll('tbody tr')]

        // 视口 = 表头 + 10 行；不足 10 行（含三态占位）时按自然高度
        if (dataRows.length >= VISIBLE_ROWS) {
            const height =
                (head?.getBoundingClientRect().height ?? 0) +
                dataRows.slice(0, VISIBLE_ROWS).reduce((sum, row) => sum + row.getBoundingClientRect().height, 0)
            wrap.style.setProperty('--sf-vp-h', height > 0 ? `${Math.ceil(height) + VIEWPORT_SLACK_PX}px` : '')
        } else {
            wrap.style.removeProperty('--sf-vp-h')
        }

        // 操作行与数据行**分别渲染**，逐行把实测行高写回操作行 —— 否则两端行会各按各的内容高错位
        const paneRows = [...(paneBodyRef.current?.querySelectorAll('[data-action-row]') ?? [])] as HTMLElement[]
        dataRows.forEach((row, index) => {
            const target = paneRows[index]
            if (!target) return
            const rowHeight = row.getBoundingClientRect().height
            target.style.height = rowHeight > 0 ? `${Math.ceil(rowHeight)}px` : ''
        })
    }, [model])

    const rowIds = model.rows
        .map((row) => recordId(row, model.rowKey))
        .filter((id): id is string | number => id !== undefined)
    const allChecked = rowIds.length > 0 && rowIds.every((id) => isSelected(model.selection, id))

    /** 数据区列数（三态占位行跨这些列；「操作」列不在本表内）。 */
    const dataSpan = (model.selectable ? 1 : 0) + model.columns.length
    /** 有真实数据行时才在操作栏里铺行（三态占位时只留表头）。 */
    const hasRows = !model.state.loading && model.state.error === undefined && model.rows.length > 0

    /** 数据区纵向滚 → 操作栏跟着滚（操作栏自身 `overflow: hidden`，仍可编程滚动）。 */
    const syncScroll = () => {
        const box = scrollRef.current
        const pane = paneBodyRef.current
        if (box && pane) pane.scrollTop = box.scrollTop
    }

    const rowActionButtons = (row: Readonly<Record<string, unknown>>, context: ViewActionContext) => (
        <span className={styles.rowActions}>
            {model.rowActions
                .filter((action) => isActionVisible(action, row))
                .map((action) => (
                    <button
                        key={action.id}
                        type="button"
                        className={`${styles.linkBtn}${action.variant === 'danger' ? ` ${styles.linkBtnDanger}` : ''}`}
                        disabled={onRowAction === undefined || action.disabled}
                        title={action.disabledReason}
                        onClick={() => onRowAction?.(action, context)}
                    >
                        {action.label}
                    </button>
                ))}
        </span>
    )

    return (
        <div className={styles.listWrap} ref={wrapRef} onMouseLeave={() => setHovered(null)}>
            {/* ── 数据区：单表 + 吸顶表头，横 / 纵都在这层滚（横向滚动条只属这一栏） ── */}
            <div className={styles.scroll} ref={scrollRef} onScroll={syncScroll}>
                <table className={styles.table}>
                    <thead>
                        <tr>
                            {model.selectable && (
                                <th className={`${styles.th} ${styles.thCheck}`}>
                                    <input
                                        type="checkbox"
                                        aria-label="全选本页"
                                        checked={allChecked}
                                        disabled={rowIds.length === 0 || onSelectionChange === undefined}
                                        onChange={(event) => onSelectionChange?.(event.target.checked ? rowIds : [])}
                                    />
                                </th>
                            )}
                            {model.columns.map((column) => (
                                <th
                                    key={column.name}
                                    className={[styles.th, alignClass(column), column.sortable ? styles.thSortable : '']
                                        .filter(Boolean)
                                        .join(' ')}
                                    style={columnStyle(column)}
                                    onClick={() => {
                                        if (!column.sortable) return
                                        onSort?.(column)
                                    }}
                                >
                                    <span className={styles.thLabel}>{column.label}</span>
                                    {column.sortable && (
                                        <span className={styles.sortMark}>{sortMark(column, model.sort)}</span>
                                    )}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {model.state.loading ? (
                            <tr>
                                <td className={styles.stateCell} colSpan={dataSpan}>
                                    <span className={styles.spinner} />
                                    {copy.loading}
                                </td>
                            </tr>
                        ) : model.state.error !== undefined ? (
                            <tr>
                                <td className={`${styles.stateCell} ${styles.stateError}`} colSpan={dataSpan}>
                                    {copy.error}：{model.state.error}
                                </td>
                            </tr>
                        ) : model.rows.length === 0 ? (
                            <tr>
                                <td className={styles.stateCell} colSpan={dataSpan}>
                                    {copy.empty}
                                </td>
                            </tr>
                        ) : (
                            model.rows.map((row, index) => {
                                const id = recordId(row, model.rowKey)
                                const context: ViewActionContext = {
                                    record: row,
                                    rowKey: model.rowKey,
                                    selection: model.selection,
                                }
                                return (
                                    <tr
                                        key={id !== undefined ? String(id) : `row-${index}`}
                                        className={hovered === index ? `${styles.tr} ${styles.trOn}` : styles.tr}
                                        onMouseEnter={() => setHovered(index)}
                                    >
                                        {model.selectable && (
                                            <td className={`${styles.td} ${styles.tdCheck}`}>
                                                <input
                                                    type="checkbox"
                                                    aria-label="选择本行"
                                                    checked={isSelected(model.selection, id)}
                                                    disabled={id === undefined || onSelectionChange === undefined}
                                                    onChange={(event) => {
                                                        if (id === undefined || !onSelectionChange) return
                                                        onSelectionChange(toggleSelection(model.selection, id, event.target.checked))
                                                    }}
                                                />
                                            </td>
                                        )}
                                        {model.columns.map((column) => {
                                            const Cell = resolveCellRenderer(column.renderer, cellRenderers)
                                            return (
                                                <td
                                                    key={column.name}
                                                    className={`${styles.td} ${alignClass(column)}`}
                                                    style={columnStyle(column)}
                                                >
                                                    <Cell
                                                        column={column}
                                                        value={row[column.name]}
                                                        row={row}
                                                        onIntent={onIntent}
                                                        context={context}
                                                    />
                                                </td>
                                            )
                                        })}
                                    </tr>
                                )
                            })
                        )}
                    </tbody>
                </table>
            </div>

            {/* ── 操作列：独立一栏钉在右侧，横向滚动时不随动（纵向与数据区同步） ── */}
            {hasActions && (
                <div className={styles.actionsPane}>
                    <div className={styles.actionsHead}>操作</div>
                    <div className={styles.actionsBody} ref={paneBodyRef}>
                        {hasRows &&
                            model.rows.map((row, index) => {
                                const id = recordId(row, model.rowKey)
                                const context: ViewActionContext = {
                                    record: row,
                                    rowKey: model.rowKey,
                                    selection: model.selection,
                                }
                                return (
                                    <div
                                        key={id !== undefined ? String(id) : `act-${index}`}
                                        data-action-row=""
                                        className={
                                            hovered === index ? `${styles.actionsRow} ${styles.actionsRowOn}` : styles.actionsRow
                                        }
                                        onMouseEnter={() => setHovered(index)}
                                    >
                                        {rowActionButtons(row, context)}
                                    </div>
                                )
                            })}
                    </div>
                </div>
            )}
        </div>
    )
}
