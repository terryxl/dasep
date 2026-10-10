/**
 * 运行时页面模型（PageModel）——「**这一帧**要画什么」。
 *
 * 与 `ResolvedView` 的分工（见 `docs/dasep/schema-form.zh.md` §3.2）：
 *
 * | | `ResolvedView` | `PageModel` |
 * |---|---|---|
 * | 依赖 | `ResourceSpec` + `ViewConfig` + 权限 | 骨架 + 数据行 + 交互状态 |
 * | 变化频率 | **低**（schema / 权限变了才变） | **高**（每次翻页 / 排序 / 输入都变） |
 * | 谁产 | Node 端产一次、可缓存 | 前端纯函数、本地零往返 |
 *
 * **硬约束：本结构里不能有函数。** 按钮只写「要干什么」（`intent`），不写 `onClick`；
 * 渲染器维护一张 `intent → handler` 查表负责落到具体行为。这是「可序列化」的代价，
 * 也是它最大的价值（可快照、可缓存、可过 RPC、可跨端）。
 *
 * 约定：`id` / `ids` **缺省**表示「由渲染器按上下文补齐」——
 * 行内动作取当前行的 `rowKey`，批量动作取当前 `selection`，表单动作取 `recordId`。
 */

import type { FieldSpec } from './resource.types.ts'
import type { ResolvedColumn, ResolvedField, ResolvedGroup } from './resolved.types.ts'
import type { SortSpec, WidgetKind } from './view.types.ts'

/**
 * 交互意图。JSON 里只带意图，不带函数；渲染器据此查表。
 *
 * `id` / `ids` 缺省时的补齐规则见文件头。
 */
export type UiIntent =
    | {
          kind: 'list'
          page?: number
          size?: number
          /** `null` = 清空排序（不要回落到默认排序），与 `ListUiState.sort` 同口径 */
          sort?: SortSpec | null
          filters?: Readonly<Record<string, unknown>>
          search?: string
      }
    | { kind: 'detail'; id?: string | number }
    | { kind: 'create' }
    | { kind: 'update'; id?: string | number }
    | { kind: 'delete'; id?: string | number }
    | { kind: 'batch-delete'; ids?: readonly (string | number)[] }
    | { kind: 'cancel' }
    | { kind: 'custom'; actionId: string; id?: string | number }
    | { kind: 'navigate'; to: string }

export type UiActionVariant = 'primary' | 'default' | 'danger'

/** 一个按钮。 */
export interface UiActionModel {
    id: string
    label: string
    /** 意图；`bind: 'record'` 时其中的 `id` 由渲染器用当前行的主键补齐 */
    intent: UiIntent
    variant: UiActionVariant
    /** 行内动作标记：渲染器需按当前行补齐 `intent.id` */
    bind?: 'record'
    icon?: string
    disabled: boolean
    disabledReason?: string
    /** 简易可见性表达式（如 `status == "draft"`）；行内动作留给渲染器按行求值 */
    visibleWhen?: string
}

/** 字段 + 这一帧的值与校验态（渲染器不再自己管 value）。 */
export interface ResolvedFieldModel extends ResolvedField {
    value?: unknown
    /** 值已脱敏（详情页 `mask`）；渲染器可据此提供「显示原文」入口 */
    masked?: boolean
    error?: string
    disabled?: boolean
}

export interface ResolvedGroupModel {
    title?: string
    fields: readonly ResolvedFieldModel[]
}

export interface PaginationModel {
    /** 从 1 开始 */
    page: number
    size: number
    total: number
    sizeOptions: readonly number[]
}

/** 三态：加载中 / 出错 / 空。 */
export interface PageState {
    loading: boolean
    error?: string
    empty: boolean
}

/** 常驻筛选条的一项（字段已解析，渲染层不必再查 schema）。 */
export interface FilterModel {
    field: string
    /** 字段契约：控件要用它的 `enum`，所以不能只给字段名 */
    spec: FieldSpec
    label: string
    widget: WidgetKind
    value?: unknown
}

export interface ListPageModel {
    kind: 'list'
    resourceId: string
    title: string
    /** 已按权限裁剪（新建 / 导入导出 / 刷新） */
    toolbar: readonly UiActionModel[]
    /** 已剔除 `hidden` 的列；要列显隐菜单请读 `ResolvedView.list.columns` */
    columns: readonly ResolvedColumn[]
    rows: readonly Readonly<Record<string, unknown>>[]
    rowKey: string
    /** 是否开行多选（决定是否渲染勾选列） */
    selectable: boolean
    selection: readonly (string | number)[]
    sort?: SortSpec
    pagination: PaginationModel
    search: { value: string; placeholder: string } | null
    filters: readonly FilterModel[]
    rowActions: readonly UiActionModel[]
    batchActions: readonly UiActionModel[]
    state: PageState
}

export interface DetailPageModel {
    kind: 'detail'
    resourceId: string
    title: string
    sections: readonly ResolvedGroupModel[]
    /** 返回 / 编辑 / 删除（按权限裁剪） */
    actions: readonly UiActionModel[]
    state: PageState
}

export interface FormPageModel {
    kind: 'form'
    mode: 'create' | 'edit'
    resourceId: string
    title: string
    groups: readonly ResolvedGroupModel[]
    /** 栅格列数（= `ResolvedForm.columns`），渲染层据此设 `grid-template-columns` */
    columns: 1 | 2 | 3
    /** 整表只读（= `ResolvedForm.readOnly`）：控件全部不可编辑，但值照常显示 */
    readOnly: boolean
    errors: Readonly<Record<string, string>>
    dirty: boolean
    /** 提交 / 取消 */
    actions: readonly UiActionModel[]
}

export type PageModel = ListPageModel | DetailPageModel | FormPageModel

/** `buildListView` 的交互状态（**高频**，每次翻页 / 排序 / 筛选都变）。 */
export interface ListUiState {
    /** 从 1 开始；缺省 1 */
    page?: number
    size?: number
    /** `null` = 用户清掉了排序（不要回落到默认排序） */
    sort?: SortSpec | null
    filters?: Readonly<Record<string, unknown>>
    search?: string
    selection?: readonly (string | number)[]
    /** 后端返回的总数；缺省用当前页行数 */
    total?: number
    loading?: boolean
    error?: string
}

/** `buildFormView` 的交互状态。 */
export interface FormUiState {
    errors?: Readonly<Record<string, string>>
    dirty?: boolean
    /** 编辑态的记录主键，用于提交时填 `intent.id` */
    recordId?: string | number
}
