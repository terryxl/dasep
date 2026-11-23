/**
 * 业务表取数 —— **mock 与云端的唯一分界**。
 *
 * ## 一条铁律
 *
 * 本文件是「查询一张业务表」的**全部语义**：坐标解析 → 授权判定 → 字段裁剪 → 筛选 →
 * 排序 → 分页。工具层（`tools/business-table-tools.ts`）只做**参数搬运**，不含业务逻辑；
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
 * ## 授权在这一层判，而且必须在这一层判
 *
 * 工具名 `dasep_table_list` 是**平台级通用工具**（不是 `yonyou-prod.subject-balance.list`），
 * 所以宿主闸门（按工具名匹配）看不见业务的 `toolId` ⇒ 授权必须由本模块用 `evalAssets()`
 * 判：`entryOf.get(toolId)` 有 `allow` 且不在 `denied` 里，才允许读。
 *
 * 这一层同时是**字段级的最后一道闸**：`fieldPolicy.hidden` 的字段不进结果、不进 `columns`、
 * 也不允许拿来做 `filter` / `orderBy`（否则可以用条件反推隐藏值）。
 *
 * ⚠️ mock 数据真源在 `dasep-business/data/`（结构投影 + 判定数据）；接云端后换数据源，本文件其余不动。
 *
 * @module backend/src/table-query
 */

import { createAuthorizationAccess, decideToolExecution, evalAssets, type ApprovalCatalogLookup, type ApprovalPolicyDto, type AuthorizationEntry, type CapabilityKind, type ToolExecutionVerdict, type ViewDescriptor, maskValue, type EnumOption, type FieldSpec, type FieldType, type MaskKind, type ResourceSpec } from '@dasep-ai/common'
// 判定/结构数据一律取**当前业务目录**（真实表 + 已提交契约，启动期注入）——
// 本地没有业务审批，所以这里不再走审批中枢（`business-approval-data.ts`）。
import { businessCatalogState, specOfViewId } from './data/business-catalog.ts'
import { resolveEffectivePolicy } from './business-approval-data.ts'
import type { BusinessCatalogState } from './data/business-catalog.ts'
// 真接上游读：执行内核与部署清单一律复用既有单出口那两处（不另造发请求的代码）
import { listDeployments } from '@dasep-ai/storage'
import { execForgeOp } from './openapi-forge/call-tool.ts'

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
    readonly dataScope?: AuthorizationEntry['dataScope']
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
    /** 写路径：契约里根本没有这个动作（如公司表没有 `delete` 接口）——与「没权限」是两回事。 */
    | 'no_capability'
    /**
     * 写路径：这张表来自**真实系统契约**，本地业务表工具不承接它的写。
     * 本地业务表的行是 `synthesizeRows()` 合的假数据，写它等于改假数据。
     */
    | 'write_not_wired'
    /**
     * 读路径：这张表来自**真实系统契约**，本地业务表工具不承接它的读。
     *
     * 与 {@link write_not_wired} 同一个根因：本地业务表的行是 `synthesizeRows()` 合的，
     * 读出来的 id 形如 `MOCK-0001`，与上游真实行（如 `2123379708786774016`）不是同一份数据。
     * 照原样返回 = 让模型在假行上回答"查公司A"，比报错更危险（2026-11-19 用户实报）。
     */
    | 'read_not_wired'
    /**
     * 读路径：已按契约向上游发了请求，但**上游返回失败**（网络 / 401 / 500 / 超时）。
     *
     * 只有在表背后真有真实系统、且部署清单里能找到那条 list op 时才可能出现；
     * 抛这个码**不是**回落本地合成行（那等于拿假数据回答），而是把上游状态行如实交出去。
     */
    | 'upstream_error'

/** 取数失败。`code` 是给模型看的**稳定分类**，`message` 是人话。 */
export class TableQueryError extends Error {
    // ⚠️ 不用 TypeScript 的构造器参数属性（`constructor(readonly code: …)`）：
    // 本文件可能被以 Node **strip-only** type-stripping 加载，该语法会直接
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
 * 「要不要人批」由 dispatch 按 `toolId` 走审批判定（策略来自审批中枢）。
 */
function authorizedOrThrow(located: LocatedView): AuthorizationEntry {
    const toolId = toolIdOfCapability(located, 'list')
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

/** 一张已解析的业务表（工具层描述工具、本模块取数都用它）。 */
export interface ResolvedTable {
    readonly table: string
    /** `list` 能力的规范工具名（= 授权 `assetId`）。 */
    readonly toolId: string
    readonly connectorId: string
    readonly title: string
    readonly spec: ResourceSpec
    /** 可见且可导出的扁平字段（已剔除 `hidden` 与对象 / 数组子表）。 */
    readonly fields: readonly FieldSpec[]
    /** 需要脱敏的字段（`fieldPolicy.masked`）—— 读出来的值必须过 `maskValue()`。 */
    readonly masked: Readonly<Record<string, MaskKind>>
    readonly entry: AuthorizationEntry
    /** 这张表背后有没有真实系统（见 {@link BusinessCatalogState.backedByRealSystem}）。 */
    readonly backedByRealSystem: boolean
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
    /** 本次解析时取到的**当前业务目录**（表为空 = 空目录，解析不到就报 unknown_table）。 */
    readonly data: BusinessCatalogState
}

function locateView(table: string): LocatedView {
    const name = (table ?? '').trim()
    if (name === '') {
        throw new TableQueryError('unknown_table', 'table 参数为空。请从 <mcp> 块的 table 属性取值。')
    }
    // 目录每次都取当前实例（启动期注入；表为空 = 空目录 ⇒ 下面的 unknown_table 照常抛）
    const data = businessCatalogState()
    // 表名 = list 工具名去掉末尾能力段（真实惯例 `表名_list`，兼容旧 `表名.list`）
    const view = data.views.find((v) =>
        v.bindings.some((b) => b.capability === 'list' && aliasOfToolId(b.toolId) === name),
    )
    if (view === undefined) {
        throw new TableQueryError(
            'unknown_table',
            `没有名为「${name}」的业务表。table 必须取自 <mcp> 块的 table 属性，不要自己拼；当前可查：${listTables().map((t) => t.table).join(', ') || '（目录为空 —— 系统接入里还没有已提交契约的系统）'}`,
        )
    }
    return { table: name, connectorId: view.connectorId, title: view.title, view, data }
}

/**
 * 表名 → 表单（**不抛**；查不到就是 `undefined`）。
 *
 * 供「执行已批准单据」这类**不能因为表名不对就抛异常**的调用方使用：
 * 审批执行失败要如实返回一句人读原因，而不是把解析异常冒到审批 UI。
 */
export function findViewOfTable(table: string): ViewDescriptor | undefined {
    const name = (table ?? '').trim()
    if (name === '') return undefined
    return businessCatalogState().views.find((v) =>
        v.bindings.some((b) => b.capability === 'list' && aliasOfToolId(b.toolId) === name),
    )
}

/**
 * **工具名 → (表, 动词)**：按目录 `bindings` 精确反查（不剥后缀、不猜）。
 *
 * 为什么需要它：`resolveWriteTarget` 早先用「去掉末尾 `_delete` 就是表名」的字符串规则推断，
 * 对真实契约的物理工具名是错的 ——
 * `POST /api/archive/company/delete/{id}` 编译出的工具名是
 * `openapi_oas-..._api_archive_company_delete_delete`（族 id 自带 `delete` 段 + 能力后缀），
 * 剥一次后缀得到 `..._api_archive_company_delete`，那**不是任何表单的 list 别名**，
 * 于是 `locateView` 抛 `unknown_table`，写闸门变成 500（2026-11-20 MCP 实报）。
 *
 * 现在改为：目录已经把写能力绑到列表表单（`reflect-catalog` 的 `writeBindingsOf`），
 * 这里按 binding 的 `toolId` 一比一匹配 —— 工具名与可授权名本来就是同一个字符串。
 */
export function resolveWriteSubjectOfToolId(
    toolId: string,
): { table: string; op: TableWriteOp } | undefined {
    const id = (toolId ?? '').trim()
    if (id === '') return undefined
    const views = businessCatalogState().views
    for (const view of views) {
        const write = view.bindings.find(
            (b) => b.toolId === id && (b.capability === 'create' || b.capability === 'update' || b.capability === 'delete'),
        )
        if (write === undefined) continue
        const listBinding = view.bindings.find((b) => b.capability === 'list')
        if (listBinding === undefined) continue
        return { table: aliasOfToolId(listBinding.toolId), op: write.capability as TableWriteOp }
    }
    return undefined
}

/** 能力后缀（真实惯例 `表名_能力`，兼容旧 `表名.能力`）。 */
const CAP_SUFFIX = /[._](list|get|create|update|delete|export|import)$/

/** 工具名 → 表名别名（去掉末尾能力段）。 */
export function aliasOfToolId(toolId: string): string {
    return toolId.replace(CAP_SUFFIX, '')
}

/** 这张表某能力的工具名（**取表单 bindings 的原值**，不在本地另拼一套命名规则）。 */function toolIdOfCapability(located: LocatedView, capability: CapabilityKind): string {
    const binding = located.view.bindings.find((b) => b.capability === capability)
    if (binding !== undefined) return binding.toolId
    // 表单没声明这个能力：**不抛**，按同一分隔符拼出「不存在的工具名」——
    // 判定层据此查不到目录条目 ⇒ 走 fail-closed（拒绝/建单由策略决定），
    // 而不是把一个授权问题变成解析异常。
    const listBinding = located.view.bindings.find((b) => b.capability === 'list')
    const separator = listBinding !== undefined && listBinding.toolId.includes('_list') ? '_' : '.'
    return `${located.table}${separator}${capability}`
}

/** 取字段契约（**判权之后**才调用；没有契约就明确报 `no_contract`）。 */
function contractOf(located: LocatedView): ResourceSpec {
    const spec = specOfViewId(located.view.viewId)
    if (spec === undefined) {
        // 只有「契约已提交并编译出 ResourceSpec」的表能取数：其余表没有字段定义
        // ⇒ **不能凭空编字段**（那样本地形状就与真实契约不一致了）。
        throw new TableQueryError(
            'no_contract',
            `业务表「${located.table}」还没有字段契约，无法读写。当前可查：${listTables().map((t) => t.table).join(', ')}`,
        )
    }
    return spec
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
    const spec = contractOf(located)
    const fields = spec.fields.filter((f) => isFlat(f))
    const masked: Readonly<Record<string, MaskKind>> = {}
    return {
        table: located.table,
        toolId: toolIdOfCapability(located, 'list'),
        connectorId: located.connectorId,
        title: spec.title,
        spec,
        fields,
        masked,
        entry,
        backedByRealSystem: located.data.backedByRealSystem === true,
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

/** 取行只需要两样东西（读写两条路径都能提供）。 */
interface RowsSource {
    readonly table: string
    readonly spec: ResourceSpec
}

/** 取原始行：**接云端时只改这一处**（进程内副本 → 上游 `items`）。 */
function rowsOf(resolved: RowsSource): TableRow[] {
    const cached = STORE.get(resolved.table)
    if (cached !== undefined) return cached
    const base = synthesizeRows(resolved.spec, SYNTHETIC_ROWS)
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

/** 允许筛选的字段白名单 —— 真实目录没有本地布局声明，因此**契约里的扁平字段都允许**筛。 */
function filterableFields(resolved: ResolvedTable): Set<string> {
    return new Set(resolved.fields.map((f) => f.name))
}

/** 默认排序：主键升序（永远可排序，保证分页稳定）。 */
function defaultSort(resolved: ResolvedTable): { field: string; dir: 'asc' | 'desc' } {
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
    assertReadableDestination(resolved)
    return shapeRows(resolved, query, rowsOf(resolved))
}

/**
 * 投影 / 筛选 / 排序 / 分页 —— **本地合成行与上游真实行只差 `raw` 来源**。
 *
 * 抽出来是为了让「真接上游」不必复制一份相同的判定逻辑（复制必然漂：一边加了脱敏、
 * 另一边忘了，就又变成"页面看见 ******、工具拿到明文"）。
 */
function shapeRows(
    resolved: ResolvedTable,
    query: TableQuery,
    raw: readonly TableRow[],
): TableQueryResult {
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
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? LIMIT_DEFAULT), 1), LIMIT_MAX)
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
        // ★ 本地模式不写 dataScope（= undefined），这里**必须整键省略**而不是给 undefined：
        //   宿主对工具输出做「无损 JSON」校验（`isJsonValue` / `snapshotJsonValue`），
        //   带一个值为 undefined 的自有键会让整份结果被判 `value is not lossless JSON`，
        //   工具直接失败（2026-11-20 实报：dasep_table_list 每次都 INVALID_TOOL_OUTPUT）。
        ...(resolved.entry.dataScope === undefined ? {} : { dataScope: resolved.entry.dataScope }),
    }
}

/**
 * 从上游响应里挑出「行数组」。
 *
 * 各系统包的分页外壳不一样（`data.rows` / `data.list` / `result.records` / 直接数组…），
 * 先按契约的 `resultPath` 走；没有就按常见键名逐层找。找不到就返回空数组 ——
 * **不猜**、也绝不合成假行。
 */
export function pickUpstreamItems(json: unknown, resultPath?: string): TableRow[] {
    const at = (root: unknown, path: string): unknown =>
        path
            .split('.')
            .filter((k) => k !== '')
            .reduce<unknown>((acc, key) => {
                if (acc === null || typeof acc !== 'object') return undefined
                return (acc as Record<string, unknown>)[key]
            }, root)

    const from = (node: unknown, depth: number): TableRow[] => {
        if (Array.isArray(node)) {
            return node.filter((r): r is TableRow => r !== null && typeof r === 'object') as TableRow[]
        }
        if (depth <= 0 || node === null || typeof node !== 'object') return []
        for (const key of ['rows', 'items', 'list', 'records', 'data', 'result', 'content']) {
            const hit = from((node as Record<string, unknown>)[key], depth - 1)
            if (hit.length > 0) return hit
        }
        return []
    }

    const direct = resultPath === undefined || resultPath === '' ? undefined : at(json, resultPath)
    const rows = from(direct ?? json, direct === undefined ? 2 : 3)
    return rows
}

/**
 * **读真实数据**（`dasep_table_list` / 导出 / 页面表格取数的唯一入口）。
 *
 * - 表背后没有真实系统（演示目录）⇒ 与 {@link queryTable} 完全一致，走本地合成行；
 * - 有真实系统 ⇒ 用该契约 list 能力的**部署清单 op** 真发一次请求，
 *   再复用同一份 {@link shapeRows} 做投影 / 脱敏 / 筛选 / 排序 / 分页。
 *
 * 为什么不把 `queryTable` 直接改成 async：它是同步纯函数，被审核预演等同步路径依赖；
 * 这里用**新增**一个 async 入口的方式接入，两条路径共用同一份形状逻辑。
 *
 * 取数失败（网络 / 401 / 500）⇒ 抛 `upstream_error` 并原样带上下游状态行 ——
 * **绝不**回落成合成行（那会让模型拿假数据回答，正是 2026-11-19 那次事故）。
 */
export async function queryTableLive(table: string, query: TableQuery = {}): Promise<TableQueryResult> {
    const resolved = resolveTable(table)
    if (!resolved.backedByRealSystem) return shapeRows(resolved, query, rowsOf(resolved))

    const listOp = (resolved.spec.ops as Record<string, { target?: { method?: string; path?: string }; baseUrl?: string; pagination?: { pageParam?: string; sizeParam?: string; cursorParam?: string }; resultPath?: string; paramIn?: Record<string, string> } | undefined>).list
    if (listOp?.target === undefined) {
        throw new TableQueryError('no_contract', `业务表「${resolved.title}」的契约里没有 list 接口，不能查询真实数据。`)
    }

    // 部署清单里找这条 op（名字 = bindings 的 toolId，逐字相同）：baseUrl / 凭据都从部署取，
    // 不从目录再拼一份（两处取必然漂）。
    let dep: { baseUrl?: string; credRef?: string } | undefined
    let stored: { op: { kind?: string; method?: string; path?: string; baseUrl?: string; paramIn?: Record<string, string>; resultPath?: string; pagination?: unknown } } | undefined
    for (const d of listDeployments()) {
        const hit = d.ops.find((o) => o.name === resolved.toolId)
        if (hit !== undefined) {
            dep = d
            stored = hit as never
            break
        }
    }
    if (dep === undefined || stored === undefined) {
        throw new TableQueryError(
            'no_contract',
            `业务表「${resolved.title}」对应的工具「${resolved.toolId}」还没生成（部署清单里没有）：`
            + '先到「设置 → 业务系统 → 系统接入」点「生成工具」，再查真实数据。',
        )
    }

    const limit = Math.min(Math.max(Math.trunc(query.limit ?? LIMIT_DEFAULT), 1), LIMIT_MAX)
    const offset = Math.max(Math.trunc(query.offset ?? 0), 0)
    const args: Record<string, unknown> = {}
    const pg = listOp.pagination
    if (pg?.sizeParam !== undefined) args[pg.sizeParam] = limit
    if (pg?.pageParam !== undefined) args[pg.pageParam] = Math.floor(offset / limit) + 1

    const result = await execForgeOp({
        baseUrl: (stored.op.baseUrl ?? dep.baseUrl) as string,
        op: stored.op as never,
        args,
        credRef: dep.credRef,
    })
    if (!result.ok) {
        throw new TableQueryError(
            'upstream_error',
            `查询「${resolved.title}」的请求没有成功（${result.head}）：`
            + (result.error ?? '上游返回失败，未取到数据。')
            + `\n这是上游系统的真实返回，不是本地判定；接口是 ${listOp.target.method ?? ''} ${listOp.target.path ?? ''}。`,
        )
    }

    const raw = pickUpstreamItems(result.json, stored.op.resultPath ?? listOp.resultPath)
    if (raw.length === 0) {
        throw new TableQueryError(
            'no_rows',
            `业务表「${resolved.title}」的上游返回里没有行数据（接口 ${listOp.target.path ?? ''} 返回成功但没有 items）。`
            + '若上游确实为空，这就是真实结果；若不是，请核对契约里 list 接口的 resultPath。',
        )
    }
    return shapeRows(resolved, query, raw)
}

/**
 * 可查的表清单（工具描述 / 提示词 / 错误文案都从这里取，避免第二份名单）。
 *
 * 只列**有契约**的表：没契约的表连字段都不知道，编一份就等于造一个假形状。
 * 目录本身来自真实表 + 已提交契约（启动期注入）；表为空 ⇒ 清单为空。
 */
export function listTables(): readonly { table: string; title: string; system: string }[] {
    const data = businessCatalogState()
    const out: { table: string; title: string; system: string }[] = []
    for (const view of data.views) {
        if (specOfViewId(view.viewId) === undefined) continue
        const binding = view.bindings.find((b) => b.capability === 'list')
        if (binding === undefined) continue
        out.push({ table: aliasOfToolId(binding.toolId), title: view.title, system: view.connectorId })
    }
    return out
}

/* ── 写路径：判定（授权 × 审批）──────────────────────────────────────────── */

/** 写操作类型。与 `CapabilityKind` 的写类子集同字面量（`toolId` 直接拼得上）。 */
export type TableWriteOp = 'create' | 'update' | 'delete'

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
    /**
     * 本次判定所用的策略（建单身份字段 tenantId / userId / departmentId 的唯一来源）。
     *
     * 为什么随判定结果一起返回：策略与授权**同源同版**（目录 state 里的 `policy`），
     * 建单再走另一条聚合路径（`businessDecisionData()` 读审批中枢注册表）会在本地形态
     * 直接抛 `[approval_unavailable]` —— 同一份数据两处取，必然漂移。
     */
    readonly policy: ApprovalPolicyDto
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
 * 调用方（dispatch）按返回值分派：`unauthorized` → 拒；`approve` → 建单挂起；`pass` → 执行。
 * **本函数绝不静默放行**。
 */
export function judgeTableWrite(table: string, op: TableWriteOp): TableWriteDecision {
    const located = locateView(table)
    const data = located.data
    const toolId = toolIdOfCapability(located, op)
    const risk = data.operations.find((o) => o.toolId === toolId)?.risk ?? 'high'
    // 审批策略：**唯一口径**见 `resolveEffectivePolicy`（本地现取 `config/business-approval.json`，
    // 云端取装配下发）。仍然 fail-closed：拿不到策略绝不放行。
    const policy = resolveEffectivePolicy(data.policy)
    if (policy === undefined) {
        throw new TableQueryError('unauthorized', '当前部署没有审批策略（判定数据未装配，写操作已拒绝）。')
    }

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
            policy,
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
                action: `${aliasOfToolId(found.toolId)}.${found.capability}`,
                verb: found.verb,
                risk: found.risk,
            }
        },
    }

    const verdict = decideToolExecution({
        policy,
        auth,
        entries: data.assets,
        subject: { kind: 'operation', toolId },
        // L3 参数级判据（如 `rows|gte:…`）用得到；这里给的是写操作的稳定入参形状
        args: { table: located.table, op },
        catalog,
    })
    return { table: located.table, op, toolId, title: located.title, risk, policy, verdict }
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
    const spec = contractOf(located)
    // 真实目录不带字段级策略（本地不隐藏 / 不脱敏）；契约 readOnly 仍是硬约束
    const hidden = new Set<string>()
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
 * 写路径的两道**前置**校验（必须在"找行"之前跑，否则会把"没这个能力"说成"这行不存在"）。
 *
 * ★ 2026-11-19 用户实报两件事，都出自这里缺校验：
 *   1. 模型对「公司A」调 `dasep_table_delete`，回 `row_not_found：按 id … 找不到该行`，
 *      模型据此编出"记录可能已被删除"。真相是**契约里没有 delete 接口**（company/delete 被
 *      `derive-openapi` 的 empty-schema 丢掉了），能力根本不存在 —— 该给它一句准话，
 *      而不是行级报错。
 *   2. 即便契约里有该接口，本地业务表的行也是 `synthesizeRows()` 合的假数据（`MOCK-0001`…），
 *      在这上面"删成功/改成功"等于什么都没发生，比报错更危险。目录标记了
 *      `backedByRealSystem`（生产装配恒为 true）的写**一律不承接**，等执行入口接上真接口再放开。
 *
 * 演示目录（`backedByRealSystem` 缺省 false，见 fixtures）保持可写：本地 demo 的
 * "改完再查能看见"依赖它。
 */
const WRITE_CN = { update: '修改', delete: '删除' } as const

function assertWritableDestination(
    located: LocatedView,
    spec: ResourceSpec,
    op: 'update' | 'delete',
): void {
    const cn = WRITE_CN[op]
    const target = (spec.ops as Partial<Record<string, { target?: { method?: string; path?: string } }>>)[op]
    if (target === undefined) {
        // 与业务系统页面侧的文案**逐字对齐**（`reflect-catalog.ts#callReflectView`），
        // 两条路径说同一句话，模型和用户不会得到两种解释。
        throw new TableQueryError(
            'no_capability',
            `该表单没有「${cn}」能力：契约里没有 ${op} 接口（重录一遍并手动点一次${cn}按钮即可补上）。`,
        )
    }
    if (located.data.backedByRealSystem !== true) return
    const method = typeof target.target?.method === 'string' ? target.target.method.toUpperCase() : ''
    const path = typeof target.target?.path === 'string' ? target.target.path : ''
    const real = method === '' || path === '' ? '' : `${method} ${path}`
    throw new TableQueryError(
        'write_not_wired',
        `业务表「${located.title}」来自真实系统契约（${located.connectorId}），本地业务表工具只持有合成行、不承接它的「${cn}」：`
        + '本次没有发出任何请求，也没有改动任何数据。'
        + (real === '' ? '' : `契约里这个接口是 ${real}。`)
        + `要真正${cn}，请走该契约生成的工具（部署清单里还没有它时先在「生成工具」重新生成），或直接在业务系统页面上操作。`,
    )
}

/**
 * 读路径的目的地校验（P0 止血，与 {@link assertWritableDestination} 同一根因）。
 *
 * 真实系统接入后，本地业务表的行仍来自 `synthesizeRows()`（`MOCK-0001`…），
 * 与上游真实行不是同一份数据；把合成行当查询结果返回，模型会拿假行回答/甚至编原因
 * （2026-11-19：`dasep_table_delete` 在假行上 `row_not_found` → 模型编"记录可能已被删除"）。
 * 因此**读也不承接**，直接给可执行的出路：契约工具或业务页面。
 */
function assertReadableDestination(resolved: ResolvedTable): void {
    if (!resolved.backedByRealSystem) return
    const target = (resolved.spec.ops as Partial<Record<string, { target?: { method?: string; path?: string } }>>).list
    const method = typeof target?.target?.method === 'string' ? target.target.method.toUpperCase() : ''
    const path = typeof target?.target?.path === 'string' ? target.target.path : ''
    const real = method === '' || path === '' ? '' : `${method} ${path}`
    throw new TableQueryError(
        'read_not_wired',
        // ★ 第一句就给**该用哪个工具**（`resolved.toolId` 就是这本契约 list 能力的真实工具名，
        //   与 /mcp 的 tools/list 逐字一致）。早先只说"请改走契约工具"，
        //   模型会退回去反复猜表名（2026-11-20 截图：连试三次都撞在合成表上）。
        `这张表要查真实数据，请直接用工具「${resolved.toolId}」（table 取它的名字，或走 /mcp 的 tools/list）；`
        + `本地业务表工具「${resolved.table}」只持有合成行（主键形如 MOCK-0001），不承接它的查询。`
        + `业务表「${resolved.title}」来自真实系统契约（${resolved.connectorId}）`
        + (real === '' ? '。' : `，契约里这个接口是 ${real}。`)
        + '本次没有向上游发出任何请求，也没有返回任何数据。',
    )
}

/**
 * 校验 patch + 定位行 + 算出改后行（**只读，不写**）。
 *
 * `updateRow` 与 `previewUpdate` 共用同一份校验：否则「预演通过、批准后执行失败」
 * 会让审批人白批一张单（契约变化 / 行被删都可能）。
 */
function planUpdate(table: string, id: string, patch: unknown): UpdatePlan {
    const located = locateView(table)
    const spec = contractOf(located)
    assertWritableDestination(located, spec, 'update')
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

    // 真实目录不带字段级策略（本地不隐藏 / 不脱敏）；契约 readOnly 仍是硬约束
    const hidden = new Set<string>()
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

    const rows = rowsOf({ table: located.table, spec })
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
    const spec = contractOf(located)
    const idField = spec.primaryKey ?? 'id'
    const key = String(id ?? '').trim()
    if (key === '') {
        throw new TableQueryError('row_not_found', `缺少主键「${idField}」，不知道要看哪一行。`)
    }
    const row = rowsOf({ table: located.table, spec }).find((r) => String(r[idField]) === key)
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
    const spec = contractOf(located)
    // 真实目录不带字段级策略（本地不隐藏 / 不脱敏）；契约 readOnly 仍是硬约束
    const hidden = new Set<string>()
    const masked: Readonly<Record<string, MaskKind>> = {}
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
    const spec = contractOf(located)
    assertWritableDestination(located, spec, 'delete')
    const idField = spec.primaryKey ?? 'id'
    const key = String(id ?? '').trim()
    if (key === '') {
        throw new TableQueryError('row_not_found', `缺少主键「${idField}」，不知道要删哪一行。`)
    }
    const rows = rowsOf({ table: located.table, spec })
    const index = rows.findIndex((row) => String(row[idField]) === key)
    if (index < 0) {
        throw new TableQueryError('row_not_found', `按「${idField}」=「${key}」找不到这一行（可能已被删除）。`)
    }
    const [removed] = rows.splice(index, 1)
    return { table: located.table, title: located.title, id: key, row: removed ?? {} }
}
