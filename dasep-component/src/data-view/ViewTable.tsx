/**
 * 数据视图 · 列表区 —— 表头（排序 / 全选）+ 行（勾选 / 单元格）+ 行内动作 + 三态。
 *
 * 布局：**左「数据区」可横向 / 纵向滚动，右「操作列」独立成栏、不参与横向滚动** ——
 * 于是横向滚动条只出现在数据区下方，不会铺到「操作」列底下（本版式口径）。
 *
 * 本件不发意图、不拼 `label`；它只把「用户点了什么」原样上报（`onSort` / `onRowAction` / `onIntent`），
 * 由 `DataListView` 组装成 `UiIntent`。
 *
 * 视口高度：**恒为 10 行（含表头）**，超出即数据区内部纵向滚动 —— 与「每页条数」解耦。
 * 行数不足 10 行（含空 / 载入 / 出错三态）时**框内留白**，视口高度不变，翻页位置不随条数跳动。
 *
 * 两栏是**各自独立渲染**的，故需显式对齐：纵向滚动由数据区驱动（`onScroll` → 操作栏 `scrollTop`），
 * 行高则由数据区实测后逐行写回操作行（`getBoundingClientRect`），避免两侧行错位。
 */

import { useLayoutEffect, useRef, useState } from 'react'
import type { ViewTableProps, ViewActionContext } from './types.ts'
import { isActionVisible, isSelected, recordId, toggleSelection } from '../schema-form/intent.ts'
import { resolveCellRenderer } from '../schema-form/cells.tsx'
import { mergeTexts } from '../schema-form/texts.ts'
import { alignClass, columnStyle, sortMark } from './helpers.ts'
import styles from '../styles/schema-view.module.scss'
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.data-view-table")

/** 视口固定容纳的数据行数（不含表头）。 */
const VISIBLE_ROWS = 10
/** 视口余量：吸顶表头 / 横向滚动条 / 末行描边容易压住最后一行，留 15px 让第 10 行完整可见。 */
const VIEWPORT_SLACK_PX = 15
/** 没有数据行可实测时（三态）用来撑起视口的缺省行高。 */
const FALLBACK_ROW_PX = 40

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
    const paneInnerRef = useRef<HTMLDivElement>(null)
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
        const dataRowHeights = dataRows.map((row) => row.getBoundingClientRect().height).filter((h) => h > 0)
        const hasDataRows = !model.state.loading && model.state.error === undefined && model.rows.length > 0

        // 视口高度**恒为「表头 + 10 行」**：少于 10 行时框内留白，翻页位置不随条数 / 三态跳动。
        const headHeight = head?.getBoundingClientRect().height ?? 0
        let rowsHeight: number
        if (hasDataRows && dataRowHeights.length >= VISIBLE_ROWS) {
            rowsHeight = dataRowHeights.slice(0, VISIBLE_ROWS).reduce((sum, h) => sum + h, 0)
        } else if (hasDataRows && dataRowHeights.length > 0) {
            const average = dataRowHeights.reduce((sum, h) => sum + h, 0) / dataRowHeights.length
            rowsHeight = average * VISIBLE_ROWS
        } else {
            rowsHeight = FALLBACK_ROW_PX * VISIBLE_ROWS
        }
        const viewportHeight = headHeight + rowsHeight
        // 写在**父容器**上（列表外层的定位插槽）：高度上限要盖住「列表 + 浮层」这一整层，
        // 否则插槽仍会撑满可用高、把翻页条顶到底部；CSS 变量会向下继承，列表本身照样取到。
        const viewportHost = wrap.parentElement ?? wrap
        viewportHost.style.setProperty(
            '--sf-vp-h',
            viewportHeight > 0 ? `${Math.ceil(viewportHeight) + VIEWPORT_SLACK_PX}px` : '',
        )

        // 操作行与数据行**分别渲染**，逐行把实测行高写回操作行 —— 否则两端行会各按各的内容高错位。
        // 写回**不取整**：行高常带小数（字号 / 行高比例所致），逐行 Math.ceil 会累积成几像素漂移，
        // 越靠下的行错位越明显。保留原始小数高度，两端累计高度才严格一致。
        const paneRows = [...(paneBodyRef.current?.querySelectorAll('[data-action-row]') ?? [])] as HTMLElement[]
        dataRows.forEach((row, index) => {
            const target = paneRows[index]
            if (!target) return
            const rowHeight = row.getBoundingClientRect().height
            target.style.height = rowHeight > 0 ? `${rowHeight}px` : ''
        })

        // 数据区若有横向滚动条，其视口比操作栏矮，用 `scrollTop` 同步会在到底部时被夹住而错行；
        // 改用 `translateY(-scrollTop)` 平移操作栏内容（平移不受滚动范围夹取），两端逐行严格对齐。
        const inner = paneInnerRef.current
        if (inner) inner.style.transform = `translateY(${-box.scrollTop}px)`
    }, [model])

    const rowIds = model.rows
        .map((row) => recordId(row, model.rowKey))
        .filter((id): id is string | number => id !== undefined)
    const allChecked = rowIds.length > 0 && rowIds.every((id) => isSelected(model.selection, id))

    /** 数据区列数（三态占位行跨这些列；「操作」列不在本表内）。 */
    const dataSpan = (model.selectable ? 1 : 0) + model.columns.length
    /** 有真实数据行时才在操作栏里铺行（三态占位时只留表头）。 */
    const hasRows = !model.state.loading && model.state.error === undefined && model.rows.length > 0

    /** 数据区纵向滚 → 操作栏内容整体位移（`translateY` 不受滚动范围夹取，避免到底部时错行）。 */
    const syncScroll = () => {
        const box = scrollRef.current
        const inner = paneInnerRef.current
        if (box && inner) inner.style.transform = `translateY(${-box.scrollTop}px)`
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
                                        onChange={(event) => { const next = event.target.checked ? rowIds : []; log.info("全选/取消本页", { op: "select", where: "data-view/ViewTable.tsx#headSelect", fields: { checked: event.target.checked, count: next.length } }); onSelectionChange?.(next) }}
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
                                                        const next = toggleSelection(model.selection, id, event.target.checked)
                                                        log.info("切换行选择", { op: "select", where: "data-view/ViewTable.tsx#rowSelect", fields: { id, checked: event.target.checked, total: next.length } })
                                                        onSelectionChange(next)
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
                        <div className={styles.actionsScroll} ref={paneInnerRef}>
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
                </div>
            )}
        </div>
    )
}
