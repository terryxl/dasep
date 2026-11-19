/**
 * 视图配置（ViewConfig）——「想怎么摆、让不让做」。
 *
 * 与 `resource.types.ts` 的 `ResourceSpec` **严格正交**：本文件不含任何数据形状，
 * 只描述展示意图。人工维护 / 可持久化（`~/.dasep/dasep-desktop/views/<resourceId>.json`），
 * 上游 schema 变了也不会被冲掉。
 *
 * 三层优先级（低 → 高）：内置默认（`compose` 兜底）< 本文件（资源级）< 用户级偏好
 * （列宽 / 显隐 / 排序，落桌面 `config.yml`，是极小的运行时 delta，**不属于**本结构）。
 *
 * 口径见 `docs/dasep/schema-form.zh.md` §2.2。
 */

import type { CapabilityKind, OpKind } from './resource.types.ts'

/**
 * 表单控件类型。与渲染层 `dasep-desktop/src/schema-form/widgets/` **一一对应**，
 * 新增控件时两边同步加。
 */
export type WidgetKind =
    | 'text'
    | 'textarea'
    | 'password'
    | 'number'
    | 'slider'
    | 'switch'
    | 'checkbox'
    | 'radio'
    | 'select'
    | 'multiselect'
    | 'tree-select'
    | 'date'
    | 'datetime'
    | 'time'
    | 'daterange'
    | 'tags'
    | 'table'
    | 'subform'
    | 'json'
    | 'file'
    | 'rate'

/** 列表单元格渲染器。`custom` 由调用方通过 `ColumnConfig.props` 注入实现。 */
export type ColumnRenderer =
    | 'text'
    | 'number'
    | 'date'
    | 'tag'
    | 'badge'
    | 'boolean'
    | 'link'
    | 'image'
    | 'avatar'
    | 'progress'
    | 'json'
    | 'custom'

export type ColumnAlign = 'left' | 'center' | 'right'

export type ColumnFixed = 'left' | 'right'

/** 详情页脱敏口径。 */
export type MaskKind = 'email' | 'phone' | 'id' | 'secret'

/**
 * 一列怎么显示。
 *
 * 注意 `renderer`（列表怎么画一格）与 `WidgetKind`（表单怎么编辑）是**两个不同的面** ——
 * 同一个字段在列表里可能是 tag，在表单里是 select，不能共用一个字段。
 */
export interface ColumnConfig {
    field: string
    /** 缺省用 `FieldSpec.label` */
    label?: string
    /** 数字 = px；`'20%'` 等百分比字符串也接受；缺省自适应 */
    width?: number | string
    minWidth?: number
    maxWidth?: number
    align?: ColumnAlign
    /** 横向滚动时的冻结列 */
    fixed?: ColumnFixed
    sortable?: boolean
    /** 是否给该列挂列头筛选 */
    filterable?: boolean
    /** 默认隐藏（用户级偏好可以再切回来） */
    hidden?: boolean
    /** 缺省按 `FieldSpec.type` 推导 */
    renderer?: ColumnRenderer
    /** `currency:CNY` / `yyyy-MM-dd HH:mm` / `percent` */
    format?: string
    /** 空值占位，缺省 `-` */
    emptyText?: string
    /** 透传给 renderer 的额外参数（tag 色板、link 目标等） */
    props?: Readonly<Record<string, unknown>>
}

/** 筛选算子。 */
export type FilterOperator = 'eq' | 'contains' | 'in' | 'range' | 'gte' | 'lte'

/** 常驻筛选条的一项。 */
export interface FilterConfig {
    field: string
    /** 缺省按字段类型推导 */
    widget?: WidgetKind
    operator?: FilterOperator
    label?: string
    defaultValue?: unknown
}

/** 动作怎么执行。 */
export type ActionKind = 'navigate' | 'dialog-form' | 'call' | 'confirm'

/** 行内 / 批量按钮。 */
export interface ActionConfig {
    /** `view` / `edit` / `delete` / 自定义动作 id */
    id: string
    label: string
    kind: ActionKind
    /** 绑到哪个操作（决定调 `ResourceSpec.ops` 里的哪一条） */
    op?: OpKind
    icon?: string
    danger?: boolean
    /** 简易可见性表达式（如 `status == "draft"`）；缺省恒可见 */
    visibleWhen?: string
}

/** 排序口径。列表默认排序、用户级偏好、`PageModel` 的排序态共用同一个形状。 */
export interface SortSpec {
    field: string
    dir: 'asc' | 'desc'
}

/** 列表页配置。 */
export interface ListConfig {
    /** 显示字段数组。**数组顺序即列顺序**，无需额外维护 order */
    columns: readonly ColumnConfig[]
    /** 行主键；缺省 `spec.primaryKey` */
    rowKey?: string
    defaultSort?: SortSpec
    pageSize?: number
    pageSizeOptions?: readonly number[]
    /** 顶部搜索框命中哪些字段 */
    searchable?: readonly string[]
    filters?: readonly FilterConfig[]
    rowActions?: readonly ActionConfig[]
    batchActions?: readonly ActionConfig[]
    /** 是否开行多选 */
    selectable?: boolean
}

/** 单字段的展示覆盖。优先级高于一切自动推导。 */
export interface FieldOverride {
    /** 强制指定控件（覆盖 `format` / `type` 的推导结果） */
    widget?: WidgetKind
    label?: string
    placeholder?: string
    /** 字段下方一行说明 */
    help?: string
    visible?: boolean
    order?: number
    /** 跨列数（配合 `FormConfig.columns` 栅格） */
    span?: 1 | 2 | 3
    defaultValue?: unknown
    props?: Readonly<Record<string, unknown>>
}

/** 字段分组（表单 / 详情页共用）。 */
export interface FieldGroup {
    title?: string
    fields: readonly string[]
    /** 表单里默认折叠 */
    collapsed?: boolean
}

/** 表单页配置。 */
export interface FormConfig {
    /** 有 `groups` 则忽略 `order` */
    groups?: readonly FieldGroup[]
    /** 未分组时的字段顺序 */
    order?: readonly string[]
    /**
     * 新建态**只渲染**这些字段（白名单）。
     *
     * 为什么需要它：新建与编辑共用同一份 `spec.fields`（= 整表字段全集），
     * 而「新建要填的字段」和「编辑要填的字段」在契约里本来就是两套
     * （`POST /add` 只收 2 个，`POST /update` 收 id + 审计列共 7 个）。
     * 只给 `order` 是不够的 —— `order` 的语义是排序，其余字段仍会照原序跟上，
     * 于是新建弹窗把编辑的 7 个字段（含 `create_user`/`create_time` 等审计列）全画出来。
     * 给了白名单才真正裁掉。缺省 = 不裁剪（保持旧行为）。
     */
    createFields?: readonly string[]
    /** 编辑态**只渲染**这些字段（白名单）；语义同 `createFields`。 */
    editFields?: readonly string[]
    /** 不渲染的字段（如服务端注入的 tenant_id） */
    hidden?: readonly string[]
    /** 栅格列数，缺省 1 */
    columns?: 1 | 2 | 3
    overrides?: Readonly<Record<string, FieldOverride>>
    submitLabel?: string
    cancelLabel?: string
    /** 整表只读（也可直接复用作「详情」） */
    readOnly?: boolean
}

/** 详情页配置。 */
export interface DetailConfig {
    sections?: readonly FieldGroup[]
    overrides?: Readonly<Record<string, FieldOverride>>
    /** 脱敏：字段名 → 掩码类型 */
    mask?: Readonly<Record<string, MaskKind>>
}

/** 字段级权限。本期（P0）只做全局判定，按角色的部分先占位。 */
export interface FieldAccess {
    visible?: boolean
    readOnly?: boolean
    required?: boolean
}

/** 空态 / 加载 / 文案覆盖（i18n 用）。 */
export interface ViewTexts {
    empty?: string
    loading?: string
    error?: string
    createTitle?: string
    editTitle?: string
    submit?: string
}

/**
 * 一份资源的视图配置 —— 即「附加数据」。
 *
 * 全字段可选：什么都没配时 `compose()` 会按 `ResourceSpec` 生成一份合理默认，
 * 因此手写 spec 阶段（P0）可以直接给 `{}`。
 */
export interface ViewConfig {
    /** 与 `ResourceSpec.id` 对应 */
    resourceId: string
    /** 能力闸门；缺省按 `ResourceSpec.ops` 有无推导 */
    capabilities?: Partial<Record<CapabilityKind, boolean>>
    /** 字段级权限；缺省全可见 + 按 `spec` 的 `readOnly` */
    fieldAccess?: Readonly<Record<string, FieldAccess>>
    list?: ListConfig
    form?: FormConfig
    detail?: DetailConfig
    texts?: ViewTexts
}
