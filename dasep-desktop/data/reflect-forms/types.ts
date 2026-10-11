/**
 * 全域数映（reflect）· 业务的表单 mock 件 —— 类型。
 *
 * 一个「业务」（见 `data/reflect.ts` 的 `RfBusiness`）对应一份本结构：
 * 它是**声明式视图三件套**的输入打包 ——
 *
 *   mock OpenAPI 文档 ─derive→ ResourceSpec ─┐
 *                                             ├─compose→ ResolvedView ─build*View→ PageModel → 渲染
 *   展示布局 layout ────────────────────────┘
 *   权限元数据 permissions ─────────────────┘
 *
 * 三块刻意分开：
 *  - `openapi`     「数据本来长什么样」（可机械重算，来自真实系统的接口契约）
 *  - `permissions` 「让不让做」（操作闸门 / 字段级访问 / 脱敏口径）
 *  - `layout`      「想怎么摆」（列 / 筛选 / 分组 / 排序 / 分页 / 文案）
 *
 * 本文件只放类型与纯数据，**不引 React、不取数**；真实取数在 P1 的宿主取数桥（`host/dasep-views.ts`）。
 */

import type {
    ActionConfig,
    CapabilityKind,
    ColumnConfig,
    FilterConfig,
    FieldGroup,
    MaskKind,
    OpenApiDocument,
    SortSpec,
    ViewTexts,
} from 'dasep-common/schema'

/**
 * 权限元数据 —— 对该业务各操作与字段的授权口径。
 *
 * 落点是 `ViewConfig.capabilities` + `ViewConfig.fieldAccess` + `ViewConfig.detail.mask`，
 * 由 `fixtureToViewConfig()` 合并进展示配置。
 */
export interface RfFormPermissions {
    /** 允许的操作（缺省按 OpenAPI 里实际存在的 op 推导） */
    ops: Partial<Record<CapabilityKind, boolean>>
    /** 只读字段（能看不能改，如审核人） */
    readOnlyFields?: readonly string[]
    /** 完全不可见字段（如服务端注入的内部 id） */
    hiddenFields?: readonly string[]
    /** 脱敏字段 → 掩码口径（详情页展示时遮蔽） */
    maskedFields?: Readonly<Record<string, MaskKind>>
}

/** 展示布局 —— 「想怎么摆」的部分。 */
export interface RfFormLayout {
    /** 列表列（数组顺序即列顺序） */
    columns: readonly ColumnConfig[]
    /** 顶部搜索框命中字段 */
    searchable?: readonly string[]
    /** 常驻筛选条 */
    filters?: readonly FilterConfig[]
    /** 行多选 */
    selectable?: boolean
    /** 批量动作（勾选后出现在列表下方） */
    batchActions?: readonly ActionConfig[]
    /** 每页条数（含档位） */
    pageSize?: number
    pageSizeOptions?: readonly number[]
    /** 默认排序 */
    defaultSort?: SortSpec
    /** 表单分组（新建 / 编辑共用） */
    groups?: readonly FieldGroup[]
    /** 表单栅格列数 */
    formColumns?: 1 | 2 | 3
    /** 详情分组 */
    sections?: readonly FieldGroup[]
    /** 文案覆盖 */
    texts?: ViewTexts
}

/** 一个业务的完整 mock 件。 */
export interface RfFormFixture {
    /**
     * 对应 `data/reflect.ts` 的 `RfBusiness.id`。
     *
     * 同时作为 `deriveFromOpenApiDocument` 的 `serverId`，所以编译出的 `ResourceSpec.id`
     * 形如 `openapi:yonyou-gl-1/vouchers` —— 溯源可读（哪个系统 / 哪个模块的哪份契约）。
     */
    businessId: string
    /** 展示用：所属系统 / 模块（面包屑用） */
    system: string
    module: string
    /**
     * 业务（表单）名，如「凭证管理」。
     *
     * ⚠️ **列表页标题取的是编译出的 `ResourceSpec.title`**（= mock OpenAPI 的**单一 tag**，
     * 见 `derive-openapi.ts`），本字段只用于文档/面包屑 —— 两者必须写一致，
     * 否则左树名与右侧标题会对不上。
     */
    title: string
    description?: string
    /** mock OpenAPI 3.0 文档（已解析好的 JS 对象，非字符串 / 非 URL） */
    openapi: OpenApiDocument
    /** 权限元数据 */
    permissions: RfFormPermissions
    /** 展示布局 */
    layout: RfFormLayout
    /** 内存假数据行（P1 由取数桥替换） */
    rows: readonly Readonly<Record<string, unknown>>[]
}
