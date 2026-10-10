/**
 * 数据视图 · 独立构件 —— 对外契约。
 *
 * 这一层把「一个列表页」拆成互不依赖的小件：
 *
 *   ViewQuery（查询）· ViewActions / ViewHeader / ViewBatchBar（按钮）· ViewTable（列表）· ViewPager（翻页）
 *                                     ↓ 由 DataListView 组装
 *
 * 每条约束与 `schema-form` 渲染层一致：**不认 schema、不取数、输出只有 `UiIntent`**。
 * 单件都可单独渲染（给一份 `ListPageModel` / 纯展示 props 即可），便于分别测与复用。
 *
 * 与 `schema-form` 的分工：底层「一格怎么画 / 一个控件怎么编辑」仍在 `schema-form/cells.tsx` 与
 * `schema-form/widgets/`；本层只做**列表页的编排**（查询 / 按钮 / 列表 / 翻页）。
 */

import type { ReactNode } from 'react'
import type {
    ListPageModel,
    ResolvedColumn,
    ResolvedTexts,
    UiActionModel,
    UiIntent,
} from 'dasep-common/schema'
import type {
    CellRendererComponent,
    IntentHandler,
    ViewActionContext,
    ViewTextsProps,
} from '../../schema-form/types.ts'

export type { CellRendererComponent, IntentHandler, ViewActionContext, ViewTextsProps }

/** 一组动作按钮（工具栏 / 批量条共用）。 */
export interface ViewActionsProps {
    actions: readonly UiActionModel[]
    /** 整体禁用（如渲染层无 `onIntent`） */
    disabled?: boolean
    onAction: (action: UiActionModel) => void
}

/**
 * 列表页头部：标题 + 工具栏按钮。
 *
 * 刻意**不带计数**（「共 N 条」已按产品口径去掉）；要显示规模请用 `ViewPager` 的分页信息。
 */
export interface ViewHeaderProps extends ViewTextsProps {
    title: string
    toolbar: readonly UiActionModel[]
    /** 头部右侧附加内容（如模式切换） */
    extra?: ReactNode
    disabled?: boolean
    onAction: (action: UiActionModel) => void
}

/** 批量操作条：已选计数 + 按钮。 */
export interface ViewBatchBarProps {
    count: number
    actions: readonly UiActionModel[]
    disabled?: boolean
    onAction: (action: UiActionModel) => void
}

/** 「手动查询」提交的载荷。 */
export interface QueryPatch {
    search?: string
    filters: Record<string, unknown>
}

/**
 * 查询区：搜索框 + 常驻筛选。
 *
 * 两种模式：
 *  - **即时**（默认，不给 `onApply`）：搜索防抖 250ms、筛选一改就发 `onFilterChange`；
 *  - **手动**（给 `onApply`）：搜索 / 筛选先在本地攒着，点「查询」才一次性提交。
 *    适合凭证簿这类「表单 + 查询按钮」的 ERP 习惯。
 */
export interface ViewQueryProps {
    model: ListPageModel
    onSearchChange?: (value: string) => void
    onFilterChange?: (name: string, value: unknown) => void
    /** 有则进手动模式（出「查询」按钮） */
    onApply?: (patch: QueryPatch) => void
    /** 有则出「重置」按钮 */
    onReset?: () => void
}

/** 列表区：表头排序 / 勾选 / 单元格 / 行内动作 / 三态。 */
export interface ViewTableProps extends ViewTextsProps {
    model: ListPageModel
    /** 点表头 → 请求排序（由上层做三击循环，本件只上报被点的列） */
    onSort?: (column: ResolvedColumn) => void
    onSelectionChange?: (ids: readonly (string | number)[]) => void
    /** 行内动作（已按行求值可见性、已补 `intent.id` 后回调） */
    onRowAction?: (action: UiActionModel, context: ViewActionContext) => void
    /** 单元格内部的意图（如 link 单元格） */
    onIntent?: IntentHandler
    cellRenderers?: Partial<Record<string, CellRendererComponent>>
}

/** 翻页区：每页条数 + 上/下页。完全受控、纯展示（不带「共 N 条」，产品口径已去掉）。 */
export interface ViewPagerProps {
    page: number
    pageCount: number
    size: number
    sizeOptions: readonly number[]
    disabled?: boolean
    onPageChange: (page: number) => void
    onSizeChange: (size: number) => void
}

/** 组合器 props：与 `SchemaTableProps` 同形（`SchemaTable` 已是本组合器的薄壳）。 */
export interface DataListViewProps extends ViewTextsProps {
    model: ListPageModel
    onIntent?: IntentHandler
    onSearchChange?: (value: string) => void
    onFilterChange?: (name: string, value: unknown) => void
    /** 手动查询模式（透传给 `ViewQuery.onApply`） */
    onApply?: (patch: QueryPatch) => void
    /** 重置查询（透传给 `ViewQuery.onReset`） */
    onReset?: () => void
    onSelectionChange?: (ids: readonly (string | number)[]) => void
    cellRenderers?: Partial<Record<string, CellRendererComponent>>
    /** 头部右侧附加内容（如 reflect 的「列表 / 详情 / 表单」切换） */
    headerExtra?: ReactNode
    /**
     * 是否渲染头部（标题 + 工具栏）。缺省 `true`。
     *
     * 置 `false` 用于「宿主已自带标题栏、要把工具栏放进去」的场景 —— 全域数映就是这么用的：
     * 顶部那条「📄 凭证管理」由宿主渲染，工具栏（导出 / 刷新 / 新建）挂在它右边。
     */
    showHeader?: boolean
    className?: string
}

export type { ListPageModel, ResolvedColumn, ResolvedTexts, UiActionModel, UiIntent }
