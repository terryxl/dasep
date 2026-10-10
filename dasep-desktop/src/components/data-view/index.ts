/**
 * 数据视图 · 独立构件 —— barrel。
 *
 * | 构件 | 职责 |
 * |---|---|
 * | `DataListView` | 组合器：把下面几件拼成一个完整列表页，并把交互换算成 `UiIntent` |
 * | `ViewQuery` | 查询区：搜索（防抖）+ 常驻筛选（+ 可选「查询 / 重置」） |
 * | `ViewHeader` | 头部：标题 + 计数 + 工具栏按钮 |
 * | `ViewActions` | 按钮组（工具栏 / 批量条共用） |
 * | `ViewBatchBar` | 批量操作条：已选计数 + 批量按钮 |
 * | `ViewTable` | 列表区：表头排序 / 勾选 / 单元格 / 行内动作 / 三态 |
 * | `ViewPager` | 翻页区：总数 + 每页条数 + 上/下页 |
 *
 * 底层「一格怎么画 / 一个控件怎么编辑」仍复用 `schema-form/cells.tsx` 与 `schema-form/widgets/`。
 */

export { default as DataListView } from './DataListView.tsx'
export { default as ViewQuery } from './ViewQuery.tsx'
export { default as ViewHeader } from './ViewHeader.tsx'
export { default as ViewActions } from './ViewActions.tsx'
export { default as ViewBatchBar } from './ViewBatchBar.tsx'
export { default as ViewTable } from './ViewTable.tsx'
export { default as ViewPager } from './ViewPager.tsx'

export type {
    CellRendererComponent,
    DataListViewProps,
    IntentHandler,
    ListPageModel,
    QueryPatch,
    ResolvedColumn,
    UiActionModel,
    ViewActionContext,
    ViewActionsProps,
    ViewBatchBarProps,
    ViewHeaderProps,
    ViewPagerProps,
    ViewQueryProps,
    ViewTableProps,
    ViewTextsProps,
} from './types.ts'

export { actionClass, alignClass, columnStyle, filterValues, listIntent, pageCountOf, sortMark } from './helpers.ts'
