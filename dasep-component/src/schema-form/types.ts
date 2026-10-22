/**
 * 声明式视图渲染层 —— 对外契约。
 *
 * 四条刻意的约束：
 *
 *  1. **不认 schema**：组件只吃 `ResolvedView` / `PageModel` 的已解析产物（列、控件、文案都已定死），
 *     不做任何 `FieldType` / `format` 判断 —— 那些在 `dasep-common` 的 `widget-map` 里收敛完了。
 *     所以单测渲染器时手写一份 `PageModel` 即可，不需要真 schema、不需要起后端、不需要 jsdom。
 *  2. **不取数据**：本层不做任何请求。数据由宿主取好后经 `buildListView` / `buildDetailView` /
 *     `buildFormView` 拼成 `PageModel` 传进来；本层只负责「照着画 + 派意图」。
 *  3. **输出只有意图**：按钮不带 `onClick`，统一走 `onIntent(intent, context)`。
 *     宿主拿到意图再决定是翻页、开弹窗，还是调 RPC —— 渲染层因此完全可测、可快照、可跨端。
 *  4. **文案可覆盖**：三态文案由 `texts` prop 传入（缺省用 `texts.ts` 的兜底），宿主通常直接透传
 *     `ResolvedView.texts`。
 *
 * 口径见 `docs/dasep/schema-form.zh.md` §3.2 / §10。
 */

import type { ComponentType, ReactNode } from 'react'
import type {
    DetailPageModel,
    FormPageModel,
    ListPageModel,
    PageModel,
    ResolvedColumn,
    ResolvedFieldModel,
    ResolvedTexts,
    UiIntent,
} from 'dasep-common/schema'

/**
 * 意图补齐上下文。
 *
 * `PageModel` 里的 `UiActionModel` 是**一份形状喂所有行**的，所以行内动作不带 id ——
 * 渲染器在执行时用本上下文把 id 补上：行内动作取 `record` 的主键，批量动作取 `selection`，
 * 表单提交取 `FormUiState.recordId`。
 */
export interface ViewActionContext {
    /** 当前行记录；`bind: 'record'` 的动作据此补 `intent.id` */
    record?: Readonly<Record<string, unknown>>
    /** 记录主键字段名（= `ListPageModel.rowKey` / `ResolvedView.primaryKey`）；缺省 `'id'` */
    rowKey?: string
    /** 当前勾选的行主键（批量动作） */
    selection?: readonly (string | number)[]
}

/** 渲染层唯一的输出通道。不传时所有按钮渲染为 disabled（纯静态预览）。 */
export type IntentHandler = (intent: UiIntent, context: ViewActionContext) => void

/** 单元格渲染器入参。 */
export interface CellProps {
    /** 列定义（`spec.enum` / `format` / `props` 都在里面） */
    column: ResolvedColumn
    /** 这一行的值 */
    value: unknown
    /** 整行（`link` 类渲染器可能要取别的字段拼 href） */
    row: Readonly<Record<string, unknown>>
    /** 行内点击 → 派意图（如把单元格做成「查看详情」入口） */
    onIntent?: IntentHandler
    /** 当前行的补齐上下文 */
    context: ViewActionContext
}

/** 表单控件入参。 */
export interface WidgetProps {
    /** 已解析字段（`label` / `enum` / `constraints` + 这一帧的 `value` / `error`） */
    field: ResolvedFieldModel
    value: unknown
    /** 只读（`readOnly` 或 `disabled`）——控件应渲染成可见但不可编辑 */
    readOnly: boolean
    onChange: (value: unknown) => void
    /** 失焦（宿主可据此做即时校验） */
    onBlur?: () => void
}

/** 单元格渲染器组件。 */
export type CellRendererComponent = ComponentType<CellProps>
/** 表单控件组件。 */
export type WidgetComponent = ComponentType<WidgetProps>

/** 文案覆盖（同 `ResolvedTexts`；只覆盖非空项）。 */
export interface ViewTextsProps {
    texts?: Partial<ResolvedTexts>
}

/** 列表页 props。 */
export interface SchemaTableProps extends ViewTextsProps {
    model: ListPageModel
    onIntent?: IntentHandler
    /** 搜索框输入 */
    onSearchChange?: (value: string) => void
    /** 筛选条变更 */
    onFilterChange?: (name: string, value: unknown) => void
    /** 行勾选变更（整份新选择集） */
    onSelectionChange?: (ids: readonly (string | number)[]) => void
    /** 覆盖内置单元格渲染器（自定义列 `renderer: 'custom'` 必须在这里注册） */
    cellRenderers?: Partial<Record<string, CellRendererComponent>>
    className?: string
}

/** 详情页 props。 */
export interface SchemaDetailProps extends ViewTextsProps {
    model: DetailPageModel
    onIntent?: IntentHandler
    /**
     * 字段排布：
     *  - `grid`（默认）标签在上、值在下的两列栅格；
     *  - `rows` 一行一个属性（名称 值），整块固定高度、超出滚动。
     */
    layout?: 'grid' | 'rows'
    className?: string
}

/** 表单页 props。 */
export interface SchemaFormProps extends ViewTextsProps {
    model: FormPageModel
    onIntent?: IntentHandler
    /** 字段值变更（宿主负责回写并重建 `PageModel`） */
    onFieldChange?: (name: string, value: unknown) => void
    /** 覆盖内置控件（同一 `WidgetKind` 换实现） */
    widgets?: Partial<Record<string, WidgetComponent>>
    /**
     * 字段排布：
     *  - `grid`（默认）按分组的栅格，标签在上、控件在下；
     *  - `rows` 一行一个，标签靠左、控件靠右（同详情页「行」排布）。
     */
    layout?: 'grid' | 'rows'
    /** 顶部标题覆盖（缺省用 `model.title`，如「编辑凭证」固定为「编辑」） */
    title?: string
    /**
     * 动作按钮（保存 / 取消）排布：
     *  - `footer`（默认）动作条在表单底部，`footerNote` 高亮提示在其下方；
     *  - `header` 动作与 `footerNote` 上移到标题栏右侧（如全域数映编辑页顶栏）。
     */
    actionsPlacement?: 'footer' | 'header'
    /** 动作条下方的常驻提示（如「所有修改将提交审核」），宿主给文案，渲染层只负责高亮排版 */
    footerNote?: ReactNode
    className?: string
}

/**
 * 三态分发 props：按 `model.kind` 转发到对应视图。
 *
 * 不 `extends` 三个子 props（`model` 类型互斥会撞车），改成显式罗列全部可选回调。
 */
export interface SchemaViewProps extends ViewTextsProps {
    model: PageModel
    onIntent?: IntentHandler
    onSearchChange?: (value: string) => void
    onFilterChange?: (name: string, value: unknown) => void
    onSelectionChange?: (ids: readonly (string | number)[]) => void
    onFieldChange?: (name: string, value: unknown) => void
    cellRenderers?: Partial<Record<string, CellRendererComponent>>
    widgets?: Partial<Record<string, WidgetComponent>>
    className?: string
}
