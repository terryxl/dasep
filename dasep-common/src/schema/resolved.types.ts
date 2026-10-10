/**
 * 合并结果（ResolvedView）——渲染器的**唯一**输入。
 *
 * 由 `compose(resourceSpec, viewConfig)` 产出：所有默认值已填满、所有覆盖已合并。
 * 渲染层只读本结构，**不做任何 schema 判断**（不认 `FieldType`、不解析 `format`）——
 * 因此单测渲染器时手写一份 `ResolvedView` 即可，不需要真 schema、不需要起后端。
 *
 * 口径见 `docs/dasep/schema-form.zh.md` §2.3。
 */

import type { CapabilityKind, FieldSpec } from './resource.types.ts'
import type { ActionConfig, ColumnAlign, ColumnRenderer, FilterConfig, MaskKind, WidgetKind } from './view.types.ts'

/** 一列的最终形态。 */
export interface ResolvedColumn {
    /** 原始字段契约（`label` / `type` / `constraints` 都在里面，渲染层按需取） */
    spec: FieldSpec
    label: string
    width?: number | string
    align: ColumnAlign
    sortable: boolean
    filterable: boolean
    /** 已解析的渲染器（override > type 默认） */
    renderer: ColumnRenderer
    format?: string
    emptyText: string
    props?: Readonly<Record<string, unknown>>
}

/** 一个字段的最终形态（表单 / 详情共用）。 */
export interface ResolvedField {
    spec: FieldSpec
    /** 已解析控件：`FieldOverride.widget` > `format`/`enum` 特判 > `type` 默认 > `json` 兜底 */
    widget: WidgetKind
    label: string
    placeholder?: string
    help?: string
    required: boolean
    readOnly: boolean
    /** 跨列数 */
    span: 1 | 2 | 3
    defaultValue?: unknown
    props?: Readonly<Record<string, unknown>>
}

/** 一个分组（带标题的字段集合）。 */
export interface ResolvedGroup {
    title?: string
    fields: readonly ResolvedField[]
}

/** 列表视图的最终形态。 */
export interface ResolvedList {
    columns: readonly ResolvedColumn[]
    rowKey: string
    defaultSort?: { field: string; dir: 'asc' | 'desc' }
    pageSize: number
    pageSizeOptions: readonly number[]
    /** 搜索框命中的字段（已解析成 `FieldSpec`，渲染层直接拿去建输入项） */
    searchable: readonly FieldSpec[]
    filters: readonly FilterConfig[]
    rowActions: readonly ActionConfig[]
    batchActions: readonly ActionConfig[]
    selectable: boolean
}

/** 表单视图的最终形态。 */
export interface ResolvedForm {
    groups: readonly ResolvedGroup[]
    columns: 1 | 2 | 3
    submitLabel: string
    cancelLabel: string
    readOnly: boolean
}

/** 详情视图的最终形态。 */
export interface ResolvedDetail {
    sections: readonly ResolvedGroup[]
    mask: Readonly<Record<string, MaskKind>>
}

/** 已填满的文案（无缺省空洞，渲染层不必再兜底）。 */
export interface ResolvedTexts {
    empty: string
    loading: string
    error: string
    createTitle: string
    editTitle: string
    submit: string
}

/**
 * 渲染器的唯一输入。
 *
 * `list` / `form` / `detail` 三者**按 `capabilities` 与 `ViewConfig` 是否存在**决定有无：
 * 缺 `ops.list` 就没有 `list`，缺 `ops.create`/`ops.update` 就没有 `form`。
 */
export interface ResolvedView {
    resourceId: string
    title: string
    description?: string
    /** 全量能力表（已按 `ops` + `capabilities` 合并，渲染层直接读布尔值） */
    capabilities: Readonly<Record<CapabilityKind, boolean>>
    list?: ResolvedList
    form?: ResolvedForm
    detail?: ResolvedDetail
    texts: ResolvedTexts
}
