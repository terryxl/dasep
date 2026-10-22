/**
 * 业务表取数 —— **mock 与云端的唯一分界**。
 *
 * ## 一条铁律
 *
 * 本文件是「查询一张业务表」的**全部语义**：坐标解析 → 授权判定 → 字段裁剪 → 筛选 →
 * 排序 → 分页。宿主侧的工具（`host/dasep-mock-connector.ts`）只做**参数搬运**，不含业务逻辑；
 * 接云端时**只替换本文件的两个底层取数**（`rowsOf()` 由内存假数据换成 HTTP / MCP 调用），
 * 工具定义、参数 schema、出参 schema、授权口径一律不动。
 *
 * ## 坐标 = 工具名的前缀
 *
 * `table` 就是 `<mcp table>` 属性的值，形如 `'yonyou-prod.subject-balance'`，等于
 * `OperationDescriptor.toolId` 去掉末尾的 `.list`：
 *
 * ```
 * toolId = `${connectorId}.${entity}.${capability}`
 * table  = `${connectorId}.${entity}`          ← 本文件的输入
 * ```
 *
 * 所以「表 → 工具」不是另建一张表，而是**同一个命名的两种截法**（见 `permission-catalog.ts#toolIdOf`）。
 *
 * ## 授权在这一层判，而且必须在这一层判
 *
 * 工具名 `dasep_table_list` 是**平台级通用工具**（不是 `yonyou-prod.subject-balance.list`），
 * 所以宿主闸门（按工具名匹配）看不见业务的 `toolId` ⇒ 授权必须由本模块用 `evalAssets()`
 * 判：`entryOf.get(toolId)` 有 `allow` 且不在 `denied` 里，才允许读。
 *
 * 这一层同时是**字段级的最后一道闸**：`fieldPolicy.hidden` 的字段不进结果、不进 `columns`、
 * 也不允许拿来做 `filter` / `orderBy`（否则可以用条件反推隐藏值）。
 *
 * ## 与云端「形状一致」的落点
 *
 * - 行：字段名 / 类型 / 可空性全部来自 `ResourceSpec`（由 OpenAPI 机械推导），不是手写的；
 * - 出参：`{ rows, columns, total, returned, offset, limit, hasMore }` —— 即云端
 *   `{ data: { items, total } }` 剥掉信封 + 补分页元信息的形态（`resultPath` 语义）；
 * - 假数据（`synthesizeRows`）只在本文件产生，且**严格按 `spec.fields` 造**：接云端时
 *   整个函数删掉，行从上游来，其余结构不变。
 *
 * @module data/table-query
 */

import { createAuthorizationAccess, decideToolExecution, evalAssets } from 'dasep-common/permission-approval'
import type { ApprovalCatalogLookup, AuthorizationEntry, ToolExecutionVerdict } from 'dasep-common/permission-approval'
import type { ViewDescriptor } from 'dasep-common'
import { maskValue } from 'dasep-common/schema'
import type { EnumOption, FieldSpec, FieldType, MaskKind, ResourceSpec } from 'dasep-common/schema'
// 判定数据（授权 / 策略 / 目录）一律经统一审批中枢惰性取数（data/business-approval-data.ts）；
// 结构反查（viewId ↔ 业务 ↔ 种子）来自结构投影（data/business-forms.ts）。
import { businessDecisionData } from './business-approval-data.ts'
import type { BusinessDecisionData } from './business-approval-data.ts'
import { businessOfViewId, specOfViewId, viewOfBusiness } from './business-forms.ts'
import type { FlatView } from './business-forms.ts'

/** 一行的形状（字段名 → 值）。与上游 item 完全同构。 */
export type TableRow = Readonly<Record<string, unknown>>

/* ── 入参 ─────────────────────────────────────────────────────────────────── */

/** 筛选算子。`eq` 对枚举字段额外接受**展示文案**（见 {@link canonicalValue}）。 */
export type FilterOp = 'eq' | 'ne' | 'in' | 'contains' | 'lt' | 'lte' | 'gt' | 'gte'

/** 一个筛选条件。 */
export interface TableFilter {
    readonly field: string
    /** 缺省 `'eq'`。 */
    readonly op?: FilterOp
    readonly value: unknown
}

/** 排序条件（缺省用表单布局里的 `defaultSort`）。 */
export interface TableSort {
    readonly field: string
    /** 缺省 `'asc'`。 */
    readonly dir?: 'asc' | 'desc'
}

/** 一次查询。 */
export interface TableQuery {
    readonly filter?: readonly TableFilter[]
    readonly orderBy?: TableSort
    /** 每页条数，缺省表单布局的 `pageSize`，上限 {@link LIMIT_MAX}。 */
    readonly limit?: number
    readonly offset?: number
    /** 只要这些列（仍受字段策略约束；缺省 = 全部可见列）。 */
    readonly fields?: readonly string[]
}

/* ── 出参 ─────────────────────────────────────────────────────────────────── */

/** 一列的定义（`label` 直接可用作 xlsx 表头）。 */
export interface TableColumn {
    readonly field: string
    readonly label: string
    readonly type: FieldType
}

/** 查询结果 —— 与云端 item 同构的行 + 分页元信息。 */
export interface TableQueryResult {
    readonly table: string
    /** 表单标题（`ResourceSpec.title`，如「科目余额表」）。 */
    readonly title: string
    /** 应用 `filter` 后的总行数（= 云端 `total`）。 */
    readonly total: number
    /** 本次返回行数（`rows.length`）。 */
    readonly returned: number
    readonly offset: number
    readonly limit: number
    /** 实际生效的排序（含布局默认值 —— 这就是「前 N 条」的稳定语义）。 */
    readonly orderBy: { readonly field: string; readonly dir: 'asc' | 'desc' }
    readonly columns: readonly TableColumn[]
    readonly rows: readonly TableRow[]
    readonly hasMore: boolean
    /** 数据范围（授权条目上的 `dataScope`）—— mock 阶段仅回显，不参与过滤，见文件头注释。 */
    readonly dataScope: AuthorizationEntry['dataScope']
}

/** 每页上限（防止模型一次要 10 万行把上下文撑爆）。 */
export const LIMIT_MAX = 200
/** 没给 `limit` 也没布局时兜底。 */
export const LIMIT_DEFAULT = 20
/** 没有 fixture 的表合成多少行假数据（>10 便于演示「前十条」）。 */
const SYNTHETIC_ROWS = 24

/** 取数失败的原因码（宿主层据此给模型可读提示，别让它瞎猜）。 */
export type TableErrorCode =
    | 'unknown_table'
    | 'no_contract'
    | 'unauthorized'
    | 'connector_denied'
    | 'unknown_field'
    | 'bad_filter'
    | 'no_rows'
    /** 写路径：字段在契约里是 `readOnly`（或 `hidden`），不接受修改。 */
    | 'field_readonly'
    /** 写路径：按主键找不到这一行（或它已被删除）。 */
    | 'row_not_found'
    /** 写路径：`patch` 为空 —— 没有要改的东西，不该发一次写请求。 */
    | 'empty_patch'
    /** 写路径：给的值与字段类型不符（如往数字字段塞汉字）。 */
    | 'bad_value'

/** 取数失败。`code` 是给模型看的**稳定分类**，`message` 是人话。 */
export class TableQueryError extends Error {
    // ⚠️ 不用 TypeScript 的构造器参数属性（`constructor(readonly code: …)`）：
    // 本文件被 host 以 Node **strip-only** type-stripping 加载，该语法会直接
    // `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`（2026-10-17 实测）。
    readonly code: TableErrorCode

    constructor(code: TableErrorCode, message: string) {
        super(message)
        this.name = 'TableQueryError'
        this.code = code
    }
}

/* ── 授权：每次判定时惰性求值（中枢运行时才就绪，骨架期不缓存）───────────── */

/**
 * 判「这张表的 list 能力能不能读」。
 *
 * - 没有条目 / 显式 `deny` / 连接器被一票否决 ⇒ `unauthorized`；
 * - 与 `execution-eval.ts#authorizedFor` 的 fail-closed 口径一致（没配置就是拒）。
 *
 * 审批（要不要建单）**不在这里**：本模块只回答「有没有权限拿数」，
 * 「要不要人批」由宿主闸门按 `toolId` 走 `decideApproval`（策略来自审批中枢）。
 */
function authorizedOrThrow(located: LocatedView): AuthorizationEntry {
    const toolId = `${located.table}.list`
    const evaluated = evalAssets(located.data.assets)
    if (evaluated.connectorDenied.has(located.connectorId)) {
        throw new TableQueryError(
            'connector_denied',
            `业务系统「${located.connectorId}」已被停用（连接器级拒绝），无法查询。`,
        )
    }
    const entry = evaluated.entryOf.get(toolId)
    const denied = evaluated.denied.has(toolId)
    if (entry === undefined || denied || !evaluated.allowed.has(toolId)) {
        throw new TableQueryError(
            'unauthorized',
            `当前账号没有「${toolId}」的读取授权（未配置或已拒绝），不能查询该表。`,
        )
    }
    return entry
}

/* ── 坐标解析 ─────────────────────────────────────────────────────────────── */

/** 一张已解析的业务表（宿主侧描述工具、本模块取数都用它）。 */
export interface ResolvedTable {
    readonly table: string
    /** `list` 能力的规范工具名（= 授权 `assetId`）。 */
    readonly toolId: string
    readonly connectorId: string
    readonly title: string
    readonly spec: ResourceSpec
    readonly seed: FlatView
    /** 可见且可导出的扁平字段（已剔除 `hidden` 与对象 / 数组子表）。 */
    readonly fields: readonly FieldSpec[]
    /** 需要脱敏的字段（`fieldPolicy.masked`）—— 读出来的值必须过 `maskValue()`。 */
    readonly masked: Readonly<Record<string, MaskKind>>
    readonly entry: AuthorizationEntry
}

/** 对象 / 数组字段不作为表格列（子表落 xlsx 会变成嵌套，先不做）。 */
function isFlat(field: FieldSpec): boolean {
    return field.type !== 'object' && field.type !== 'array'
}

/**
 * `table` → **坐标**（不含授权判定、不含字段契约）。
 *
 * 读写两条路径共用：读要判 `<table>.list`，写要判 `<table>.update` / `<table>.delete`。
 * 若解析时就先判 `list`，「有写权无读权」的形态会被误杀；同理**契约也要等判权之后**再取
 * ——否则 `no_contract` 与 `unauthorized` 的区别本身就成了「这张表有没有契约」的探针。
 */
interface LocatedView {
    readonly table: string
    readonly connectorId: string
    readonly title: string
    readonly view: ViewDescriptor
    /** 本次解析时从审批中枢取到的判定整包（未就绪则 locateView 已抛错 fail-closed）。 */
    readonly data: BusinessDecisionData
}

function locateView(table: string): LocatedView {
    const name = (table ?? '').trim()
    if (name === '') {
        throw new TableQueryError('unknown_table', 'table 参数为空。请从 <mcp> 块的 table 属性取值。')
    }
    // 判定数据惰性取数：中枢未就绪则抛错（fail-closed），读路径同样失败（预期语义）。
    const data = businessDecisionData()
    const toolId = `${name}.list`
    const op = data.operations.find((o) => o.toolId === toolId)
    if (op === undefined) {
        throw new TableQueryError(
            'unknown_table',
            `没有名为「${name}」的业务表。table 必须取自 <mcp> 块的 table 属性（形如 'yonyou-prod.subject-balance'），不要自己拼。`,
        )
    }
    const view = data.views.find((v) => v.bindings.some((b) => b.toolId === toolId))
    if (view === undefined) {
        throw new TableQueryError('unknown_table', `业务表「${name}」没有 list 能力，不能查询。`)
    }
    return { table: name, connectorId: op.connectorId, title: view.title, view, data }
}

/** 取字段契约（**判权之后**才调用；没有契约就明确报 `no_contract`）。 */
function contractOf(located: LocatedView): { seed: FlatView; spec: ResourceSpec } {
    const businessId = businessOfViewId(located.view.viewId)
    const seed = businessId === undefined ? undefined : viewOfBusiness(businessId)
    const spec = specOfViewId(located.view.viewId)
    if (seed === undefined || spec === undefined) {
        // mock 阶段只有「有 mock OpenAPI 契约」的表能取数（`SPECS` 的生成规则见
        // `permission-catalog.ts` 文件头）：其余表的 `viewId` 还是 `mcp:<businessId>` 占位，
        // 没有字段定义 ⇒ **不能凭空编字段**（那样 mock 的形状就与云端不一致了）。
        throw new TableQueryError(
            'no_contract',
            `业务表「${located.table}」还没有字段契约，无法在 mock 阶段读写。当前可查：${listTables().map((t) => t.table).join(', ')}`,
        )
    }
    return { seed, spec }
}

/**
 * `table` → 全部元信息（含 `list` 授权判定）。解析不到 / 无读权抛 {@link TableQueryError}。
 *
 * `table` 的写法就是 `<mcp table>`：`'yonyou-prod.subject-balance'`。
 */
export function resolveTable(table: string): ResolvedTable {
    const located = locateView(table)
    // ★ 授权先判、契约后取：未授权的表不该因为「有没有字段契约」给出不同错误
    //   （否则错误码本身就成了"这张表有没有契约"的探针）。
    const entry = authorizedOrThrow(located)
    const { seed, spec } = contractOf(located)
    const hidden = new Set(seed.fieldPolicy?.hidden ?? [])
    const fields = spec.fields.filter((f) => isFlat(f) && !hidden.has(f.name))
    const masked = seed.fieldPolicy?.masked ?? {}
    return {
        table: located.table,
        toolId: `${located.table}.list`,
        connectorId: located.connectorId,
        title: spec.title,
        spec,
        seed,
        fields,
        masked,
        entry,
    }
}

/* ── 假数据（切云端时整段删除）───────────────────────────────────────────── */

/** 确定性伪随机（同一 index 永远同一值；不用 Math.random，便于断言）。 */
function noise(seed: number, index: number): number {
    let x = (seed + 1) * 2654435761 + index * 40503
    x ^= x >>> 13
    x = Math.imul(x, 1274126177)
    return Math.abs(x % 1000)
}

/** 枚举取值（按行号轮转，保证每种分支都能被筛到）。 */
function enumValue(options: readonly EnumOption[], index: number): string | number {
    const pick = options[index % options.length]
    return pick?.value ?? ''
}

/**
 * 按 `spec.fields` **机械合成**行（字段名 / 类型严格照契约）。
 *
 * ⚠️ 这是**唯一**的假数据来源：接云端后删除本函数，`rowsOf()` 改成返回上游 items。
 * 不要在任何地方手写第二份假数据（必与契约漂移）。
 */
function synthesizeRows(spec: ResourceSpec, count: number): TableRow[] {
    const idField = spec.primaryKey ?? 'id'
    const rows: TableRow[] = []
    for (let i = 0; i < count; i += 1) {
        const row: Record<string, unknown> = {}
        for (const field of spec.fields) {
            if (!isFlat(field)) continue
            if (field.type === 'enum' || field.enum !== undefined) {
                row[field.name] = enumValue(field.enum ?? [], i)
                continue
            }
            switch (field.type) {
                case 'number':
                case 'integer':
                    row[field.name] = Number(((noise(field.name.length, i) % 9000) + 100) * 10)
                    break
                case 'boolean':
                    row[field.name] = i % 2 === 0
                    break
                case 'date':
                    row[field.name] = `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`
                    break
                case 'datetime':
                    row[field.name] = `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}T09:00:00`
                    break
                default:
                    // 主键给人可读编号（便于「前十条」肉眼核对顺序），其余字符串带 label 前缀
                    row[field.name] = field.name === idField ? `MOCK-${String(i + 1).padStart(4, '0')}` : `${field.label}-${i + 1}`
            }
        }
        rows.push(row)
    }
    return rows
}

/**
 * 进程内**可变行副本** —— mock 的「数据库」。
 *
 * 写路径（`updateRow` / `deleteRow`）改的是这里，读路径读的也是这里 ⇒ 同一进程内
 * 「改完再查」能看见新值（否则演示只能看到「已提交」，改了跟没改一样）。
 *
 * ⚠️ 与 `synthesizeRows` 一样属于**切云端时整段删除**的部分：接云端后这里变成
 * 上游读写，`STORE` 不再存在。**不要**在别处再开一份副本（两份状态必然漂移）。
 */
const STORE = new Map<string, TableRow[]>()

/** 取行只需要三样东西（读写两条路径都能提供）。 */
interface RowsSource {
    readonly table: string
    readonly spec: ResourceSpec
    readonly seed: FlatView
}

/** 取原始行：**接云端时只改这一处**（进程内副本 → 上游 `items`）。 */
function rowsOf(resolved: RowsSource): TableRow[] {
    const cached = STORE.get(resolved.table)
    if (cached !== undefined) return cached
    const fixture = resolved.seed.fixture
    const base = fixture === undefined ? synthesizeRows(resolved.spec, SYNTHETIC_ROWS) : fixture.rows
    // 拷一层：fixture 是模块级常量（`readonly`），写路径不能就地改它
    const rows = base.map((row) => ({ ...row }))
    STORE.set(resolved.table, rows)
    return rows
}

/* ── 筛选 / 排序 ──────────────────────────────────────────────────────────── */

/**
 * 把「展示文案」收敛成真实值（枚举字段）。
 *
 * 例：`currency` 的枚举是 `[{value:'CNY',label:'人民币'}]`，用户说「币种是人民币」时模型
 * 很可能直接传 `'人民币'`。上游只认 `'CNY'` ⇒ 这里换成值。
 *
 * ⚠️ 这是 mock 阶段的**容错**（本地没有 schema 强校验）。接云端后参数走 JSON Schema
 * 校验 + 上游过滤，本函数不再是必需路径 —— 保留也不影响语义（它只做同义归一）。
 */
function canonicalValue(field: FieldSpec | undefined, value: unknown): unknown {
    if (field?.enum === undefined || value === null || value === undefined) return value
    if (Array.isArray(value)) return value.map((v) => canonicalValue(field, v))
    const hit = field.enum.find(
        (option) => String(option.value) === String(value) || (option.label !== undefined && option.label === String(value)),
    )
    return hit?.value ?? value
}

/** 数字优先按数值比，其余按本地化字符串比（中文排序结果符合直觉）。 */
function compareValues(a: unknown, b: unknown): number {
    if (a === b) return 0
    if (a === null || a === undefined) return -1
    if (b === null || b === undefined) return 1
    const na = Number(a)
    const nb = Number(b)
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb
    return String(a).localeCompare(String(b), 'zh-Hans-CN')
}

/** 单条筛选是否命中。未知算子按 `eq` 处理（容忍模型写成 `'='` / `'=='`）。 */
function matches(row: TableRow, filter: TableFilter, field: FieldSpec | undefined): boolean {
    const raw = row[filter.field]
    const expected = canonicalValue(field, filter.value)
    const op = filter.op ?? 'eq'
    switch (op) {
        case 'ne':
            return String(raw) !== String(expected)
        case 'in':
            return (Array.isArray(expected) ? expected : [expected]).some((v) => String(v) === String(raw))
        case 'contains':
            return String(raw ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase())
        case 'lt':
        case 'lte':
        case 'gt':
        case 'gte': {
            const cmp = compareValues(raw, expected)
            if (op === 'lt') return cmp < 0
            if (op === 'lte') return cmp <= 0
            if (op === 'gt') return cmp > 0
            return cmp >= 0
        }
        case 'eq':
        default:
            return String(raw) === String(expected)
    }
}

/** 布局里的筛选声明（`layout.list.filters`）—— 允许拿来筛的字段白名单。 */
function filterableFields(resolved: ResolvedTable): Set<string> {
    const declared = resolved.seed.fixture?.layout.list?.filters ?? []
    const out = new Set<string>()
    for (const f of declared) {
        // `filters` 的形状是 `{ field }`（本地展示意图），字段名直接可用
        if (typeof f.field === 'string') out.add(f.field)
    }
    return out
}

/** 布局里的默认排序（「前 N 条」的稳定语义就来自它）。 */
function defaultSort(resolved: ResolvedTable): { field: string; dir: 'asc' | 'desc' } {
    const declared = resolved.seed.fixture?.layout.list?.defaultSort
    if (declared !== undefined && typeof declared.field === 'string') {
        return { field: declared.field, dir: declared.dir === 'desc' ? 'desc' : 'asc' }
    }
    // 没有布局 ⇒ 退回主键升序（永远可排序，保证分页稳定）
    return { field: resolved.spec.primaryKey ?? 'id', dir: 'asc' }
}

/* ── 主入口 ───────────────────────────────────────────────────────────────── */

/**
 * 查询一张业务表（**mock 阶段唯一的读路径**）。
 *
 * 步骤：解析坐标（含授权）→ 取原始行 → 字段裁剪 → 筛选 → 排序 → 分页。
 * 任何一步不成立都抛 {@link TableQueryError}（带稳定 `code`），不返回半成品。
 */
export function queryTable(table: string, query: TableQuery = {}): TableQueryResult {
    const resolved = resolveTable(table)
    const visible = new Map(resolved.fields.map((f) => [f.name, f]))
    const all = resolved.fields.map((f) => f.name)

    // ① 要哪些列（仍受字段策略约束 —— 被 hidden 的列要不到）
    const wanted = query.fields === undefined || query.fields.length === 0 ? all : query.fields
    const columns = wanted.map((name) => {
        const field = visible.get(name)
        if (field === undefined) {
            throw new TableQueryError(
                'unknown_field',
                `字段「${name}」不存在或不可见。可选字段：${all.join(', ')}`,
            )
        }
        return { field: field.name, label: field.label, type: field.type }
    })

    // ② 筛选（字段必须可见且被布局声明为可筛 —— 否则等于用条件探测隐藏数据）
    const filterable = filterableFields(resolved)
    const filters = query.filter ?? []
    for (const f of filters) {
        if (!visible.has(f.field)) {
            throw new TableQueryError('unknown_field', `筛选字段「${f.field}」不存在或不可见。`)
        }
        if (filterable.size > 0 && !filterable.has(f.field)) {
            throw new TableQueryError(
                'bad_filter',
                `字段「${f.field}」不支持筛选。可筛字段：${[...filterable].join(', ')}`,
            )
        }
    }
    const raw = rowsOf(resolved)
    const filtered = filters.length === 0 ? [...raw] : raw.filter((row) => filters.every((f) => matches(row, f, visible.get(f.field))))

    // ③ 排序（显式 > 布局默认 > 主键）
    const sort = query.orderBy ?? defaultSort(resolved)
    if (!visible.has(sort.field)) {
        throw new TableQueryError('unknown_field', `排序字段「${sort.field}」不存在或不可见。`)
    }
    const dir = sort.dir === 'desc' ? 'desc' : 'asc'
    const field = visible.get(sort.field)
    const sorted = [...filtered].sort((a, b) => {
        const cmp = compareValues(canonicalValue(field, a[sort.field]), canonicalValue(field, b[sort.field]))
        return dir === 'desc' ? -cmp : cmp
    })

    // ④ 分页（limit 夹在 [1, LIMIT_MAX]）
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? resolved.seed.fixture?.layout.list?.pageSize ?? LIMIT_DEFAULT), 1), LIMIT_MAX)
    const offset = Math.max(Math.trunc(query.offset ?? 0), 0)
    const page = sorted.slice(offset, offset + limit)

    if (raw.length === 0) {
        throw new TableQueryError('no_rows', `业务表「${resolved.title}」当前没有数据。`)
    }

    // ⑤ 投影成结果行（只带选中列 ⇒ 隐藏字段不会因为你没指定 fields 而泄露）
    //    `masked` 字段在这里脱敏：与页面详情同一份 fieldPolicy、同一个 maskValue()，
    //    不另立一套规则（否则「页面看见 ******、导出拿到明文」就是必然）。
    const rows = page.map((row) => {
        const out: Record<string, unknown> = {}
        for (const col of columns) {
            const value = row[col.field] ?? null
            const kind = resolved.masked[col.field]
            out[col.field] = kind === undefined ? value : maskValue(value, kind)
        }
        return out
    })

    return {
        table: resolved.table,
        title: resolved.title,
        total: filtered.length,
        returned: rows.length,
        offset,
        limit,
        orderBy: { field: sort.field, dir },
        columns,
        rows,
        hasMore: offset + rows.length < filtered.length,
        dataScope: resolved.entry.dataScope,
    }
}

/**
 * **mock 阶段可查**的表清单（工具描述 / 提示词 / 错误文案都从这里取，避免第二份名单）。
 *
 * 只列有 `ResourceSpec` 的表：没契约的表连字段都不知道，编一份就等于造一个假形状。
 * 接云端后这里改成真实目录（`GET /api/v1/authorization/business-tree` 的叶子 + 各表单契约），
 * 调用方（工具描述、提示词）不动。
 */
export function listTables(): readonly { table: string; title: string; system: string }[] {
    const data = businessDecisionData()
    const out: { table: string; title: string; system: string }[] = []
    for (const view of data.views) {
        if (specOfViewId(view.viewId) === undefined) continue
        const binding = view.bindings.find((b) => b.capability === 'list')
        if (binding === undefined) continue
        out.push({ table: binding.toolId.slice(0, -'.list'.length), title: view.title, system: view.connectorId })
    }
    return out
}

/* ── 写路径：判定（授权 × 审批）──────────────────────────────────────────── */

/** 写操作类型。与 `CapabilityKind` 的写类子集同字面量（`toolId` 直接拼得上）。 */
export type TableWriteOp = 'update' | 'delete'

/** 一次写操作的联合判定结果（「有没有权限」× 「要不要人批」）。 */
export interface TableWriteDecision {
    readonly table: string
    readonly op: TableWriteOp
    /** 本次判定用的规范工具名（= 授权 `assetId`），如 `yonyou-prod.subject-balance.update`。 */
    readonly toolId: string
    readonly title: string
    /**
     * 目录里这个动作的风险等级（建单要写进 `ApprovalTask.risk`）。
     * 取值就是中枢注册声明的 `risk` —— 写类缺省 `'high'`，不在这里另立规则。
     */
    readonly risk: 'low' | 'medium' | 'high'
    readonly verdict: ToolExecutionVerdict
}

/**
 * 判「这次写能不能做」—— **只判定，不改数据**。
 *
 * 两个问题按契约顺序回答（`execution-eval.ts#decideToolExecution`）：
 * 1. **有没有权限**：`<table>.<op>` 在授权清单里有没有 `allow`（无条目 = fail-closed 拒绝，
 *    这正是「科目余额表没有 delete 能力 ⇒ 删除直接拒」的机制来源，不需要特判）；
 * 2. **要不要人批**：有权限才进审批判定（写类在目录里自动 `risk='high'` ⇒ r5 命中 `approve`）。
 *
 * 判定数据（assets / operations / policy / revision）全部在调用时从审批中枢惰性取数。
 *
 * 调用方（宿主工具）按返回值分派：`unauthorized` → 直接拒；`approve` → 建单挂起；
 * `pass` → 执行。**本函数绝不静默放行**。
 */
export function judgeTableWrite(table: string, op: TableWriteOp): TableWriteDecision {
    const located = locateView(table)
    const data = located.data
    const toolId = `${located.table}.${op}`
    const risk = data.operations.find((o) => o.toolId === toolId)?.risk ?? 'high'

    // 连接器级一票否决：与读路径同口径（`authorizedFor` 只看 operation 条目，
    // 连接器被停用这件事由清单的 `connectorDenied` 表达 —— 两条路径必须一致）。
    const evaluated = evalAssets(data.assets)
    if (evaluated.connectorDenied.has(located.connectorId)) {
        return {
            table: located.table,
            op,
            toolId,
            title: located.title,
            // 目录里查不到这条动作（连接器停用不影响目录），写类兜底 high —— 保守方向
            risk,
            verdict: {
                action: 'unauthorized',
                reason: `业务系统「${located.connectorId}」已被停用（连接器级拒绝），不能执行写操作。`,
            },
        }
    }

    // operation 目录反查（L4 的 verb / risk 来源）：同一张表单的「读能不能过」与
    // 「写要不要批」必须看同一个目录（来自中枢注册声明），否则两套账必然漂移。
    const auth = createAuthorizationAccess(data.assets, data.revision)
    const catalog: ApprovalCatalogLookup = {
        lookupOperation: (tid) => {
            const found = data.operations.find((o) => o.toolId === tid)
            if (found === undefined) return undefined
            return {
                connectorId: found.connectorId,
                action: found.toolId.slice(found.connectorId.length + 1),
                verb: found.verb,
                risk: found.risk,
            }
        },
    }

    const verdict = decideToolExecution({
        policy: data.policy,
        auth,
        entries: data.assets,
        subject: { kind: 'operation', toolId },
        // L3 参数级判据（如 `rows|gte:…`）用得到；这里给的是写操作的稳定入参形状
        args: { table: located.table, op },
        catalog,
    })
    return { table: located.table, op, toolId, title: located.title, risk, verdict }
}

/**
 * 可写字段清单（`field_readonly` 的判据，也是工具描述里「能改什么」的唯一来源）。
 *
 * 三类排除：非扁平字段（子表不落这一层）、`fieldPolicy.hidden`（看不见 ⇒ 更不能改）、
 * 契约 `readOnly`（OpenAPI 声明只读）。
 *
 * ⚠️ 这里**取契约**（`contractOf`）：故只能由「已判权」的调用方使用（工具描述生成 /
 * 执行体）。判权前拿它会把 `no_contract` 暴露给未授权方。
 */
export function writableFieldsOf(table: string): readonly FieldSpec[] {
    const located = locateView(table)
    const { seed, spec } = contractOf(located)
    const hidden = new Set(seed.fieldPolicy?.hidden ?? [])
    return spec.fields.filter((f) => isFlat(f) && !hidden.has(f.name) && f.readOnly !== true)
}

/** 把入参值收敛成字段类型；不合法抛 `bad_value`（宁可拒绝，也不写进一个错类型的值）。 */
function coerceValue(field: FieldSpec, value: unknown): unknown {
    if (value === null || value === undefined) {
        if (field.nullable === true) return null
        throw new TableQueryError('bad_value', `字段「${field.label}」不接受空值。`)
    }
    switch (field.type) {
        case 'integer':
        case 'number': {
            const n = Number(value)
            if (!Number.isFinite(n)) {
                throw new TableQueryError('bad_value', `字段「${field.label}」要数字，收到「${String(value)}」。`)
            }
            return field.type === 'integer' ? Math.trunc(n) : n
        }
        case 'boolean':
            if (typeof value === 'boolean') return value
            if (value === 'true' || value === 'false') return value === 'true'
            throw new TableQueryError('bad_value', `字段「${field.label}」要布尔值，收到「${String(value)}」。`)
        case 'enum': {
            const canonical = canonicalValue(field, value)
            const values = (field.enum ?? []).map((o) => o.value)
            if (!values.some((v) => String(v) === String(canonical))) {
                const labels = (field.enum ?? []).map((o) => o.label ?? String(o.value)).join(' / ')
                throw new TableQueryError(
                    'bad_value',
                    `字段「${field.label}」只能是：${labels}（收到「${String(value)}」）。`,
                )
            }
            return canonical
        }
        default:
            return String(value)
    }
}

/** `update` 的结果（改前 / 改后逐字段列出 —— 模型与审核卡都靠它说清「改了什么」）。 */
export interface TableUpdateResult {
    readonly table: string
    readonly title: string
    readonly id: string
    readonly changed: readonly { field: string; label: string; before: unknown; after: unknown }[]
    readonly row: TableRow
}

/** 修改**预演**（不写数据）：建审批单时用它填 `diff`，审批人批准前就能看到「会改成什么」。 */
export interface TableUpdatePreview {
    readonly table: string
    readonly title: string
    readonly id: string
    readonly changed: readonly { field: string; label: string; before: unknown; after: unknown }[]
}

/** 一次修改的完整计划（只读产物；`updateRow` 才把它写回 `STORE`）。 */
interface UpdatePlan {
    readonly table: string
    readonly title: string
    readonly id: string
    readonly rows: TableRow[]
    readonly index: number
    readonly before: TableRow
    readonly after: TableRow
    readonly changed: { field: string; label: string; before: unknown; after: unknown }[]
}

/**
 * 校验 patch + 定位行 + 算出改后行（**只读，不写**）。
 *
 * `updateRow` 与 `previewUpdate` 共用同一份校验：否则「预演通过、批准后执行失败」
 * 会让审批人白批一张单（契约变化 / 行被删都可能）。
 */
function planUpdate(table: string, id: string, patch: unknown): UpdatePlan {
    const located = locateView(table)
    const { seed, spec } = contractOf(located)
    const idField = spec.primaryKey ?? 'id'
    const key = String(id ?? '').trim()
    if (key === '') {
        throw new TableQueryError('row_not_found', `缺少主键「${idField}」，不知道要改哪一行。`)
    }
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new TableQueryError('empty_patch', 'patch 必须是对象，如 { "level": 2 }。')
    }
    const entries = Object.entries(patch as Record<string, unknown>)
    if (entries.length === 0) {
        throw new TableQueryError('empty_patch', 'patch 为空 —— 没有要改的字段。')
    }

    const hidden = new Set(seed.fieldPolicy?.hidden ?? [])
    const writable = new Map(
        spec.fields
            .filter((f) => isFlat(f) && !hidden.has(f.name) && f.readOnly !== true)
            .map((f) => [f.name, f]),
    )
    const visible = new Set(spec.fields.map((f) => f.name))
    const next: { field: FieldSpec; value: unknown }[] = []
    for (const [name, raw] of entries) {
        const field = writable.get(name)
        if (field === undefined) {
            if (!visible.has(name)) {
                throw new TableQueryError('unknown_field', `字段「${name}」不存在。可改字段：${[...writable.keys()].join(', ')}`)
            }
            throw new TableQueryError(
                'field_readonly',
                `字段「${name}」是只读的（${located.title} 契约声明 readOnly），不能修改。可改字段：${[...writable.keys()].join(', ')}`,
            )
        }
        next.push({ field, value: coerceValue(field, raw) })
    }

    const rows = rowsOf({ table: located.table, spec, seed })
    const index = rows.findIndex((row) => String(row[idField]) === key)
    if (index < 0) {
        throw new TableQueryError('row_not_found', `按「${idField}」=「${key}」找不到这一行（可能已被删除）。`)
    }
    const before = { ...rows[index] }
    const after: Record<string, unknown> = { ...before }
    const changed: { field: string; label: string; before: unknown; after: unknown }[] = []
    for (const item of next) {
        changed.push({
            field: item.field.name,
            label: item.field.label,
            before: before[item.field.name] ?? null,
            after: item.value,
        })
        after[item.field.name] = item.value
    }
    return { table: located.table, title: located.title, id: key, rows, index, before, after, changed }
}

/**
 * 预演一次修改（**不写**）。审批建单前调用：patch 不合法就在建单前拒绝，
 * 而不是让审批人批完才发现「这个字段改不动」。
 */
export function previewUpdate(table: string, id: string, patch: unknown): TableUpdatePreview {
    const plan = planUpdate(table, id, patch)
    return { table: plan.table, title: plan.title, id: plan.id, changed: plan.changed }
}

/** 读一行（写前存在性校验 / 删单的 `diff` 用）。找不到抛 `row_not_found`。 */
export function readRow(table: string, id: string): { table: string; title: string; id: string; row: TableRow } {
    const located = locateView(table)
    const { seed, spec } = contractOf(located)
    const idField = spec.primaryKey ?? 'id'
    const key = String(id ?? '').trim()
    if (key === '') {
        throw new TableQueryError('row_not_found', `缺少主键「${idField}」，不知道要看哪一行。`)
    }
    const row = rowsOf({ table: located.table, spec, seed }).find((r) => String(r[idField]) === key)
    if (row === undefined) {
        throw new TableQueryError('row_not_found', `按「${idField}」=「${key}」找不到这一行（可能已被删除）。`)
    }
    return { table: located.table, title: located.title, id: key, row: { ...row } }
}

/**
 * 一行的**人读摘要**（脱敏 + 剔除隐藏字段）—— 审批单的 `diff` 与删除预览用它。
 *
 * ⚠️ 必须走 `fieldPolicy`：审批单是给人看的，隐藏字段出现在审批卡上就是泄露
 * （与 `queryTable` 的投影**同一份策略**，不另立一套）。
 */
export function describeRow(table: string, id: string, maxFields = 6): string {
    const located = locateView(table)
    const { seed, spec } = contractOf(located)
    const hidden = new Set(seed.fieldPolicy?.hidden ?? [])
    const masked = seed.fieldPolicy?.masked ?? {}
    const { row } = readRow(table, id)
    const parts: string[] = []
    for (const field of spec.fields) {
        if (parts.length >= maxFields) break
        if (!isFlat(field) || hidden.has(field.name)) continue
        const raw = row[field.name]
        if (raw === null || raw === undefined || raw === '') continue
        const kind = masked[field.name]
        parts.push(`${field.label}=${String(kind === undefined ? raw : maskValue(raw, kind))}`)
    }
    return parts.length === 0 ? `id=${id}` : parts.join('；')
}

/**
 * 改一行（**已通过判定之后**才调用 —— 本函数不再判权，也不建单）。
 *
 * 只接受 `writableFieldsOf()` 里的字段；`patch` 里出现只读 / 隐藏 / 不存在的字段
 * 一律拒绝（不静默丢弃：静默丢弃会让模型以为改成功了）。
 */
export function updateRow(table: string, id: string, patch: unknown): TableUpdateResult {
    const plan = planUpdate(table, id, patch)
    plan.rows[plan.index] = plan.after
    return { table: plan.table, title: plan.title, id: plan.id, changed: plan.changed, row: plan.after }
}

/** `delete` 的结果（返回被删行，便于回复里说清「删的是哪条」）。 */
export interface TableDeleteResult {
    readonly table: string
    readonly title: string
    readonly id: string
    readonly row: TableRow
}

/**
 * 删一行（**已通过判定之后**才调用）。删掉后 `queryTable` 立刻看不到它 ——
 * 同一份进程内副本（`STORE`），不是两份状态。
 */
export function deleteRow(table: string, id: string): TableDeleteResult {
    const located = locateView(table)
    const { seed, spec } = contractOf(located)
    const idField = spec.primaryKey ?? 'id'
    const key = String(id ?? '').trim()
    if (key === '') {
        throw new TableQueryError('row_not_found', `缺少主键「${idField}」，不知道要删哪一行。`)
    }
    const rows = rowsOf({ table: located.table, spec, seed })
    const index = rows.findIndex((row) => String(row[idField]) === key)
    if (index < 0) {
        throw new TableQueryError('row_not_found', `按「${idField}」=「${key}」找不到这一行（可能已被删除）。`)
    }
    const [removed] = rows.splice(index, 1)
    return { table: located.table, title: located.title, id: key, row: removed ?? {} }
}
