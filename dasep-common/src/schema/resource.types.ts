/**
 * 资源数据契约（ResourceSpec）——「数据本来长什么样」。
 *
 * 由 OpenAPI / MCP tool schema **机械编译**而来（见 `derive-openapi.ts` / `derive-mcp.ts`），
 * 幂等、可随时重算，**不含任何展示意图**（列宽、权限、分组一律在 `view.types.ts` 的
 * `ViewConfig` 里）。列表 / 详情 / 表单三视图只是本契约的投影。
 *
 * 口径见 `docs/dasep/schema-form.zh.md` §2.1。
 */

/**
 * 归一化后的字段类型。
 *
 * OpenAPI 的原始 `type` + `format` 在编译期先收敛到这里；**控件映射只认本联合类型**，
 * 渲染层不再看 OpenAPI 字段（见 `widget-map.ts`）。
 */
export type FieldType =
    | 'string'
    | 'number'
    | 'integer'
    | 'boolean'
    | 'date'
    | 'datetime'
    | 'time'
    | 'enum'
    | 'array'
    | 'object'
    | 'file'
    | 'unknown'

/** 枚举项。 */
export interface EnumOption {
    /** 提交给后端的真实值 */
    value: string | number
    /** 展示文案；缺省用 `String(value)` 兜底 */
    label?: string
}

/** 字段约束（校验用；不参与控件选择）。 */
export interface FieldConstraints {
    /** `number` / `integer` 的下界（OpenAPI `minimum`） */
    minimum?: number
    /** 上界（OpenAPI `maximum`） */
    maximum?: number
    /** 步长；同时是「窄区间 → slider」的判定依据之一 */
    step?: number
    minLength?: number
    maxLength?: number
    /** 正则字符串（OpenAPI `pattern`），前端校验用；不保证后端同源 */
    pattern?: string
    minItems?: number
    maxItems?: number
}

/**
 * 单个字段的数据契约。**只描述数据形状，不描述怎么画**。
 *
 * 想改控件 / 加 placeholder / 调顺序，一律走 `view.types.ts` 的 `FieldOverride`。
 */
export interface FieldSpec {
    /** 提交 / 读取用的键（OpenAPI property 名 / MCP inputSchema property 名） */
    name: string
    /** 展示名：`title` → `description` → `name` 兜底 */
    label: string
    type: FieldType
    required?: boolean
    /** OpenAPI `readOnly`：表单禁改，但列表 / 详情仍要展示 */
    readOnly?: boolean
    /** OpenAPI `writeOnly`（密码类）：只出现在表单，列表 / 详情不出现 */
    writeOnly?: boolean
    nullable?: boolean
    deprecated?: boolean
    /** 有值即视作 `type: 'enum'`（编译期从 `enum` / `oneOf` 收敛而来） */
    enum?: readonly EnumOption[]
    /** `email` / `uri` / `uuid` / `date-time` / `password` …；控件映射的第二判据 */
    format?: string
    default?: unknown
    example?: unknown
    description?: string
    constraints?: FieldConstraints
    /** `array` 的元素类型 */
    itemType?: FieldType
    /** `array<object>` 的子字段 → 渲染为子表 */
    itemFields?: readonly FieldSpec[]
    /** `object` 的子字段 → 渲染为分组 / 子表单 */
    fields?: readonly FieldSpec[]
}

/** 对某份资源的操作种类。 */
export type OpKind = 'list' | 'get' | 'create' | 'update' | 'delete'

/** 能力闸门键：操作 + 导入导出（`export` / `import` 本期不落地，先占位）。 */
export type CapabilityKind = OpKind | 'export' | 'import'

/** 约定顺序即展示顺序（操作按钮从左到右）。 */
export const OP_KINDS: readonly OpKind[] = ['list', 'get', 'create', 'update', 'delete'] as const

/** 约定顺序即展示顺序。 */
export const CAPABILITY_KINDS: readonly CapabilityKind[] = [
    'list',
    'get',
    'create',
    'update',
    'delete',
    'export',
    'import',
] as const

/** 未显式指定主键时的兜底字段名。 */
export const DEFAULT_ID_FIELD = 'id'

/** 操作落到哪：MCP 工具，或一条 HTTP 请求。 */
export type OperationTarget =
    | { kind: 'tool'; name: string }
    | { kind: 'http'; method: string; path: string }

/** 参数位置（OpenAPI `in`）。决定 `list` 的筛选条件落 query 还是 body。 */
export type ParamLocation = 'path' | 'query' | 'body' | 'header'

/** 分页口径。 */
export interface OperationPagination {
    style: 'page' | 'offset' | 'cursor'
    /** `style=page` 是页码参数名；`style=offset` 是起始偏移参数名 */
    pageParam?: string
    /** 每页条数参数名 */
    sizeParam?: string
    /** `style=cursor` 的游标参数名 */
    cursorParam?: string
}

/** 一个可用操作怎么发出去、结果怎么取回来。 */
export interface OperationSpec {
    target: OperationTarget
    /** 表单 / 筛选字段名 → 目标参数名；缺省同名 */
    bind?: Readonly<Record<string, string>>
    /** 字段名 → 参数位置；缺省 all-in `body` */
    paramIn?: Readonly<Record<string, ParamLocation>>
    /** 从响应里取数组 / 对象的路径（JSONPath-lite，如 `data.items`）；缺省 `data` */
    resultPath?: string
    /** 定位单条记录的主键字段；缺省 `DEFAULT_ID_FIELD` */
    idField?: string
    pagination?: OperationPagination
}

/** 契约血缘：来自哪、什么版本、什么时候同步的。 */
export interface ResourceSource {
    kind: 'openapi' | 'mcp' | 'manual'
    /** 来源引用：OpenAPI 的 server+path / MCP 的 server·tool / 手写配置的文件路径 */
    ref: string
    version?: string
    /** schema 指纹。变了说明上游契约变了 → `ViewConfig` 需复核（提示，不自动改） */
    hash?: string
    syncedAt?: string
}

/**
 * 一份资源的数据契约。
 *
 * `id` 形如 `openapi:<server>/<path>`、`mcp:<server>/<tool>`、`manual:<name>`，
 * 是 `ViewConfig.resourceId` 与外层持久化文件名（`views/<id>.json`）的对应键。
 */
export interface ResourceSpec {
    id: string
    title: string
    description?: string
    /** 主键字段名；缺省 `DEFAULT_ID_FIELD` */
    primaryKey?: string
    fields: readonly FieldSpec[]
    /** 只放编译得出的可用操作；缺失的 op 视作「不支持」，不推断 */
    ops: Partial<Record<OpKind, OperationSpec>>
    source: ResourceSource
}
