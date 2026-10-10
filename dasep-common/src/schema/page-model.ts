/**
 * 页面模型构建器（纯函数，零依赖、零 IO）。
 *
 * 把「静态骨架 + 数据 + 交互状态」拼成**可渲染 JSON**：`ResolvedView` → `PageModel`。
 * 渲染层因此只剩「照着画 + 派意图」，不用管 schema、不用管取值、不用管脱敏。
 *
 * 三条约定：
 *   1. **零函数** —— 输出全是数据（按钮只带 `intent`），可 `JSON.stringify` 往返；
 *   2. **不猜数据形状的深层语义** —— 响应包裹只做有限归一化（见 `normalizeListData`），
 *      真正的取数路径（`OperationSpec.resultPath`）由执行器负责，构建器只管「已经拿到手的东西怎么摆」；
 *   3. **高频路径零成本** —— 翻页 / 排序 / 输入都只调本文件的纯函数，不往返 Node。
 */

import type { OpKind } from './resource.types.ts'
import type { ResolvedColumn, ResolvedDetail, ResolvedField, ResolvedFilter, ResolvedGroup, ResolvedView } from './resolved.types.ts'
import type { ActionConfig, MaskKind, SortSpec } from './view.types.ts'
import type {
    DetailPageModel,
    FilterModel,
    FormPageModel,
    FormUiState,
    ListPageModel,
    ListUiState,
    PageState,
    ResolvedFieldModel,
    ResolvedGroupModel,
    UiActionModel,
    UiIntent,
} from './page-model.types.ts'

/** 页码从 1 开始。 */
export const DEFAULT_PAGE = 1

/** 列表响应里「装数组的键」，越靠前越优先。 */
const ROW_KEYS = ['items', 'list', 'rows', 'records', 'results', 'data'] as const

/** 单条响应里「装记录的键」。 */
const RECORD_KEYS = ['data', 'result', 'record', 'payload'] as const

/** 总数的候选键。 */
const TOTAL_KEYS = ['total', 'count', 'totalCount', 'total_count', 'totalElements', 'total_elements'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asId(value: unknown): string | number | undefined {
    return typeof value === 'string' || typeof value === 'number' ? value : undefined
}

// ──────────────────────────────────────────────────────────── 响应归一化

function toRows(items: readonly unknown[]): Record<string, unknown>[] {
    return items.map((item) => (isPlainObject(item) ? item : { value: item }))
}

function pickRows(source: Record<string, unknown>): Record<string, unknown>[] {
    for (const key of ROW_KEYS) {
        const node = source[key]
        if (Array.isArray(node)) return toRows(node)
        if (isPlainObject(node)) {
            for (const inner of ROW_KEYS) {
                const nested = node[inner]
                if (Array.isArray(nested)) return toRows(nested)
            }
        }
    }
    return []
}

function scanNumber(source: Record<string, unknown>, keys: readonly string[]): number | undefined {
    for (const key of keys) {
        const value = source[key]
        if (typeof value === 'number' && Number.isFinite(value)) return value
    }
    return undefined
}

/**
 * 找总数。顺序：响应根 → `meta` / `pagination` 旁挂节点 → `data` / `result` 包裹层内部。
 * 最后那档是必需的：`{ data: { items: [...], total: 137 } }` 是很常见的写法。
 */
function pickNumber(source: Record<string, unknown>, keys: readonly string[]): number | undefined {
    const direct = scanNumber(source, keys)
    if (direct !== undefined) return direct
    for (const key of ['meta', 'pagination', 'pageInfo', 'page_info', 'data', 'result', 'payload']) {
        const node = source[key]
        if (!isPlainObject(node)) continue
        const nested = scanNumber(node, keys)
        if (nested !== undefined) return nested
    }
    return undefined
}

/**
 * 把任意列表响应归一化成「行数组 + 总数」。
 *
 * 只认**常见包裹**（顶层数组 / `items` / `data.items` / `{ total }` 一类），
 * 复杂路径应由 `OperationSpec.resultPath` 在执行器里先取好再喂进来。
 */
export function normalizeListData(data: unknown): { rows: Record<string, unknown>[]; total?: number } {
    if (Array.isArray(data)) return { rows: toRows(data) }
    if (!isPlainObject(data)) return { rows: [] }
    const rows = pickRows(data)
    const total = pickNumber(data, TOTAL_KEYS)
    return total === undefined ? { rows } : { rows, total }
}

/** 把任意单条响应归一化成一条记录（`{ data: {...} }` → `{...}`）。 */
export function normalizeRecord(data: unknown): Record<string, unknown> {
    if (!isPlainObject(data)) return {}
    for (const key of RECORD_KEYS) {
        const node = data[key]
        if (isPlainObject(node)) return node
    }
    return data
}

// ──────────────────────────────────────────────────────────── 脱敏

/**
 * 按口径脱敏（详情页 `ViewConfig.detail.mask`）。
 *
 * 只在**服务端已允许下发原值**的前提下做展示层遮蔽；真正不能出网的字段应该在后端就不返回。
 */
export function maskValue(value: unknown, kind: MaskKind): unknown {
    if (value === null || value === undefined) return value
    const text = String(value)
    switch (kind) {
        case 'email': {
            const at = text.indexOf('@')
            if (at <= 0) return `${text.slice(0, 1)}***`
            return `${text.slice(0, 1)}***${text.slice(at)}`
        }
        case 'phone':
            return text.length <= 4 ? '****' : `${text.slice(0, 3)}****${text.slice(-4)}`
        case 'id':
            return text.length <= 6 ? '******' : `${text.slice(0, 3)}****${text.slice(-4)}`
        case 'secret':
        default:
            return '******'
    }
}

// ──────────────────────────────────────────────────────────── 可见性表达式

/**
 * 简易可见性表达式（`ActionConfig.visibleWhen`）。
 *
 * 支持的语法只有四种：`字段`（真值）／`!字段`／`字段 == 字面量`／`字段 != 字面量`。
 * 字面量可以是带引号的字符串、数字、`true` / `false` / `null`。
 * **语法不认识时一律返回 `true`（fail-open）** —— 不能因为一段配置看不懂就把按钮藏掉，
 * 真正的权限闸门是 `capabilities`，那一道在 `compose` 已经过完了。
 */
export function evaluateVisibleWhen(expression: string | undefined, row: Readonly<Record<string, unknown>>): boolean {
    if (!expression || expression.trim() === '') return true
    const matched = /^\s*(!?)\s*([A-Za-z_$][\w$]*(?:\.[\w$]+)*)\s*(?:(==|===|!=|!==)\s*(.+?)\s*)?$/.exec(expression)
    if (!matched) return true

    const [, negate, path, operator, rawLiteral] = matched
    let actual: unknown = row
    for (const segment of path.split('.')) {
        if (!isPlainObject(actual)) {
            actual = undefined
            break
        }
        actual = actual[segment]
    }

    if (operator === undefined) {
        const truthy = Boolean(actual)
        return negate === '!' ? !truthy : truthy
    }

    const expected = parseLiteral(rawLiteral)
    const equal = actual === expected || String(actual) === String(expected)
    const passed = operator === '==' || operator === '===' ? equal : !equal
    return negate === '!' ? !passed : passed
}

function parseLiteral(raw: string): unknown {
    const text = raw.trim()
    if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
        return text.slice(1, -1)
    }
    if (text === 'true') return true
    if (text === 'false') return false
    if (text === 'null') return null
    if (text === 'undefined') return undefined
    if (text !== '') {
        const num = Number(text)
        if (Number.isFinite(num)) return num
    }
    return text
}

// ──────────────────────────────────────────────────────────── 动作

function opIntent(op: OpKind | undefined, actionId: string): UiIntent {
    switch (op) {
        case 'get':
            return { kind: 'detail' }
        case 'update':
            return { kind: 'update' }
        case 'delete':
            return { kind: 'delete' }
        case 'list':
            return { kind: 'list' }
        case 'create':
            return { kind: 'create' }
        default:
            return { kind: 'custom', actionId }
    }
}

function baseAction(action: ActionConfig, intent: UiIntent, variant: UiActionModel['variant']): UiActionModel {
    const model: UiActionModel = {
        id: action.id,
        label: action.label,
        intent,
        variant,
        disabled: false,
    }
    if (action.icon !== undefined) model.icon = action.icon
    if (action.visibleWhen !== undefined) model.visibleWhen = action.visibleWhen
    return model
}

/** 行内动作：`intent.id` 留空，由渲染器用当前行主键补齐（`bind: 'record'`）。 */
function toRowAction(action: ActionConfig): UiActionModel {
    const model = baseAction(action, opIntent(action.op, action.id), action.danger === true ? 'danger' : 'default')
    model.bind = 'record'
    return model
}

function toBatchAction(action: ActionConfig, hasSelection: boolean): UiActionModel {
    const intent: UiIntent = action.op === 'delete' ? { kind: 'batch-delete' } : { kind: 'custom', actionId: action.id }
    const model = baseAction(action, intent, action.danger === true ? 'danger' : 'default')
    if (!hasSelection) {
        model.disabled = true
        model.disabledReason = '未选中任何行'
    }
    return model
}

/**
 * 列表工具栏：按 `capabilities` 裁剪。
 *
 * **顺序即展示顺序**（从左到右）：导出 → 导入 → 刷新 → 新建。
 * 刷新是常驻项（不需要任何能力）；新建放最右（主操作靠右，符合工具栏习惯）。
 */
function buildToolbar(view: ResolvedView): UiActionModel[] {
    const actions: UiActionModel[] = []
    if (view.capabilities.export) {
        actions.push({ id: 'export', label: '导出', intent: { kind: 'custom', actionId: 'export' }, variant: 'default', disabled: false })
    }
    if (view.capabilities.import) {
        actions.push({ id: 'import', label: '导入', intent: { kind: 'custom', actionId: 'import' }, variant: 'default', disabled: false })
    }
    actions.push({ id: 'refresh', label: '刷新', intent: { kind: 'list' }, variant: 'default', disabled: false })
    if (view.capabilities.create) {
        actions.push({
            id: 'create',
            label: view.texts.createTitle,
            intent: { kind: 'create' },
            variant: 'primary',
            disabled: false,
        })
    }
    return actions
}

// ──────────────────────────────────────────────────────────── 字段 / 分组

function toFieldModel(field: ResolvedField, value: unknown, mask: MaskKind | undefined): ResolvedFieldModel {
    const model: ResolvedFieldModel = { ...field }
    if (mask !== undefined && value !== null && value !== undefined) {
        model.value = maskValue(value, mask)
        model.masked = true
    } else if (value !== undefined) {
        model.value = value
    }
    return model
}

function toGroupModel(
    group: ResolvedGroup,
    values: Readonly<Record<string, unknown>>,
    mask: Readonly<Record<string, MaskKind>> | undefined,
    errors: Readonly<Record<string, string>> | undefined,
): ResolvedGroupModel {
    const fields = group.fields.map((field) => {
        const model = toFieldModel(field, values[field.name], mask?.[field.name])
        const error = errors?.[field.name]
        if (error !== undefined) model.error = error
        return model
    })
    const resolved: ResolvedGroupModel = { fields }
    if (group.title !== undefined) resolved.title = group.title
    return resolved
}

// ──────────────────────────────────────────────────────────── 三态

function buildPageState(loading: boolean, error: string | undefined, count: number): PageState {
    const state: PageState = { loading, empty: !loading && count === 0 }
    if (error !== undefined) state.error = error
    return state
}

// ──────────────────────────────────────────────────────────── 列表页

/** 构建列表页模型。`data` 是列表操作的原始响应（会做有限归一化）。 */
export function buildListView(view: ResolvedView, data: unknown = [], state: ListUiState = {}): ListPageModel {
    const list = view.list
    if (!list) throw new Error(`资源「${view.resourceId}」没有 list 视图（缺 ops.list），无法构建列表页`)

    const { rows, total } = normalizeListData(data)
    const selection = state.selection ?? []
    const loading = state.loading === true

    let sort: SortSpec | undefined
    if (state.sort === null) sort = undefined
    else if (state.sort !== undefined) sort = state.sort
    else sort = list.defaultSort

    const searchable = list.searchable
    const model: ListPageModel = {
        kind: 'list',
        resourceId: view.resourceId,
        title: view.title,
        toolbar: buildToolbar(view),
        // 已剔除 hidden；要列显隐菜单请读 ResolvedView.list.columns
        columns: list.columns.filter((column: ResolvedColumn) => !column.hidden),
        rows,
        rowKey: list.rowKey,
        selectable: list.selectable,
        selection,
        pagination: {
            page: state.page ?? DEFAULT_PAGE,
            size: state.size ?? list.pageSize,
            total: state.total ?? total ?? rows.length,
            sizeOptions: list.pageSizeOptions,
        },
        search:
            searchable.length === 0
                ? null
                : {
                      value: state.search ?? '',
                      placeholder: `搜索${searchable.map((field) => field.label).join('、')}`,
                  },
        filters: buildFilters(list.filters, state.filters),
        rowActions: list.rowActions.map(toRowAction),
        batchActions: list.batchActions.map((action) => toBatchAction(action, selection.length > 0)),
        state: buildPageState(loading, state.error, rows.length),
    }
    if (sort !== undefined) model.sort = sort
    return model
}

function buildFilters(filters: readonly ResolvedFilter[], values: Readonly<Record<string, unknown>> | undefined): FilterModel[] {
    return filters.map((filter) => {
        const model: FilterModel = {
            field: filter.name,
            spec: filter.spec,
            label: filter.label,
            widget: filter.widget,
        }
        const value = values?.[filter.name] ?? filter.defaultValue
        if (value !== undefined) model.value = value
        return model
    })
}

// ──────────────────────────────────────────────────────────── 详情页

/** 构建详情页模型。`record` 是单条操作的原始响应（会 unwrap `{ data }`）。 */
export function buildDetailView(
    view: ResolvedView,
    record: unknown,
    state: { loading?: boolean; error?: string } = {},
): DetailPageModel {
    const detail: ResolvedDetail | undefined = view.detail
    if (!detail) throw new Error(`资源「${view.resourceId}」没有 detail 视图，无法构建详情页`)

    const row = normalizeRecord(record)
    const id = asId(row[view.primaryKey])
    const loading = state.loading === true

    const actions: UiActionModel[] = [
        { id: 'back', label: '返回', intent: { kind: 'cancel' }, variant: 'default', disabled: false },
    ]
    if (view.capabilities.update) {
        actions.push({
            id: 'edit',
            label: '编辑',
            intent: id === undefined ? { kind: 'update' } : { kind: 'update', id },
            variant: 'primary',
            disabled: false,
        })
    }
    if (view.capabilities.delete) {
        actions.push({
            id: 'delete',
            label: '删除',
            intent: id === undefined ? { kind: 'delete' } : { kind: 'delete', id },
            variant: 'danger',
            disabled: false,
        })
    }

    return {
        kind: 'detail',
        resourceId: view.resourceId,
        title: view.title,
        sections: detail.sections.map((section) => toGroupModel(section, row, detail.mask, undefined)),
        actions,
        state: buildPageState(loading, state.error, Object.keys(row).length),
    }
}

// ──────────────────────────────────────────────────────────── 表单页

/** 构建表单页模型。`mode` 决定提交意图（`create` 还是 `update`）。 */
export function buildFormView(
    view: ResolvedView,
    mode: 'create' | 'edit',
    values: Readonly<Record<string, unknown>> = {},
    state: FormUiState = {},
): FormPageModel {
    const form = view.form
    if (!form) throw new Error(`资源「${view.resourceId}」没有 form 视图（缺 ops.create/update），无法构建表单页`)

    const id = state.recordId
    const submitIntent: UiIntent =
        mode === 'create' ? { kind: 'create' } : id === undefined ? { kind: 'update' } : { kind: 'update', id }

    // 只读表单禁提交；调用方要了当前资源没有的能力（如 edit 但没有 ops.update）也要挡住
    const capabilityOff = mode === 'create' ? !view.capabilities.create : !view.capabilities.update
    const submit: UiActionModel = {
        id: 'submit',
        label: form.submitLabel,
        intent: submitIntent,
        variant: 'primary',
        disabled: form.readOnly || capabilityOff,
    }
    if (form.readOnly) submit.disabledReason = '表单为只读'
    else if (capabilityOff) submit.disabledReason = mode === 'create' ? '当前资源不支持新建' : '当前资源不支持编辑'

    return {
        kind: 'form',
        mode,
        resourceId: view.resourceId,
        title: mode === 'create' ? view.texts.createTitle : view.texts.editTitle,
        groups: form.groups.map((group) => toGroupModel(group, values, undefined, state.errors)),
        columns: form.columns,
        readOnly: form.readOnly,
        errors: state.errors ?? {},
        dirty: state.dirty === true,
        actions: [submit, { id: 'cancel', label: form.cancelLabel, intent: { kind: 'cancel' }, variant: 'default', disabled: false }],
    }
}
