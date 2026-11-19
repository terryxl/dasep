/**
 * `ResourceSpec` + `ViewConfig` → `ResolvedView`（纯函数，零依赖、零 IO）。
 *
 * 合并优先级（高 → 低）：
 *   `ViewConfig` 显式指定 → `FieldSpec` 推导默认 → 全局兜底常量。
 *
 * 三条不变量：
 *   1. **不崩** —— `ViewConfig` 引用了不存在的字段，只记 `warnings` 并忽略该项；
 *   2. **填满** —— 输出无 `undefined` 空洞（文案、列宽兜底、`capabilities` 全表），
 *      渲染层不需要再写 `?? 默认值`；
 *   3. **可序列化** —— 输出是纯 JSON（无函数、无类实例、无循环），直接 `JSON.stringify` 可缓存 / 过 RPC。
 *
 * 用户级偏好（拖过的列宽、切过的列显隐）**不属于** `ViewConfig`，是它之上的一层运行时 delta，
 * 由前端在读 `ResolvedView` 后叠加，本函数不参与。
 */

import type { CapabilityKind, FieldSpec, OpKind, ResourceSpec } from './resource.types.ts'
import { CAPABILITY_KINDS, DEFAULT_ID_FIELD } from './resource.types.ts'
import type {
    ActionConfig,
    ColumnConfig,
    FieldAccess,
    FieldOverride,
    ViewConfig,
} from './view.types.ts'
import type {
    ResolvedColumn,
    ResolvedDetail,
    ResolvedField,
    ResolvedFilter,
    ResolvedForm,
    ResolvedGroup,
    ResolvedList,
    ResolvedTexts,
    ResolvedView,
} from './resolved.types.ts'
import {
    DEFAULT_MAX_COLUMNS,
    defaultColumnFields,
    defaultSortable,
    defaultWidgetFor,
    resolveRenderer,
    resolveWidget,
} from './widget-map.ts'

/** 未指定时的分页大小。 */
export const DEFAULT_PAGE_SIZE = 20
/** 未指定时的分页档位。 */
export const DEFAULT_PAGE_SIZE_OPTIONS: readonly number[] = [10, 20, 50, 100]
/** 单元格空值占位。 */
export const DEFAULT_EMPTY_TEXT = '-'

/** 合并过程中的非致命问题。 */
export interface ComposeWarning {
    code: 'unknown-field' | 'unknown-column' | 'unknown-override'
    message: string
}

/** 合并结果 + 诊断。 */
export interface ComposeResult {
    view: ResolvedView
    warnings: ComposeWarning[]
}

const DEFAULT_TEXTS: ResolvedTexts = {
    empty: '暂无数据',
    loading: '加载中…',
    error: '加载失败',
    createTitle: '新建',
    editTitle: '编辑',
    submit: '保存',
}

// ──────────────────────────────────────────────────────────── 小工具

function fieldAccessOf(config: ViewConfig | undefined, name: string): FieldAccess {
    return config?.fieldAccess?.[name] ?? {}
}

/** `order` 数组优先，其次 `FieldOverride.order`，最后保持 spec 原序（`sort` 稳定）。 */
function orderFields(
    fields: readonly FieldSpec[],
    order: readonly string[] | undefined,
    overrides: Readonly<Record<string, FieldOverride>> | undefined,
): FieldSpec[] {
    const rank = new Map<string, number>()
    order?.forEach((name, index) => rank.set(name, index))
    return [...fields].sort((a, b) => {
        const rankA = rank.get(a.name)
        const rankB = rank.get(b.name)
        if (rankA !== undefined || rankB !== undefined) {
            return (rankA ?? Number.MAX_SAFE_INTEGER) - (rankB ?? Number.MAX_SAFE_INTEGER)
        }
        const orderA = overrides?.[a.name]?.order
        const orderB = overrides?.[b.name]?.order
        if (typeof orderA === 'number' || typeof orderB === 'number') return (orderA ?? 0) - (orderB ?? 0)
        return 0
    })
}

function toResolvedField(
    field: FieldSpec,
    overrides: Readonly<Record<string, FieldOverride>> | undefined,
    access: FieldAccess,
    globalReadOnly: boolean,
): ResolvedField {
    const override = overrides?.[field.name] ?? {}
    const readOnly = globalReadOnly || access.readOnly === true || field.readOnly === true

    const resolved: ResolvedField = {
        name: field.name,
        spec: field,
        widget: resolveWidget(field, override.widget),
        label: override.label ?? field.label,
        required: (access.required ?? field.required ?? false) && !readOnly,
        readOnly,
        span: override.span ?? 1,
    }
    if (override.placeholder !== undefined) resolved.placeholder = override.placeholder
    const help = override.help ?? field.description
    if (help !== undefined) resolved.help = help
    const defaultValue = 'defaultValue' in override ? override.defaultValue : field.default
    if (defaultValue !== undefined) resolved.defaultValue = defaultValue
    if (override.props !== undefined) resolved.props = override.props
    return resolved
}

function toResolvedColumn(field: FieldSpec, column: ColumnConfig): ResolvedColumn {
    const resolved: ResolvedColumn = {
        name: field.name,
        spec: field,
        label: column.label ?? field.label,
        align: column.align ?? 'left',
        hidden: column.hidden === true,
        sortable: column.sortable ?? defaultSortable(field),
        filterable: column.filterable === true,
        renderer: resolveRenderer(field, column.renderer),
        emptyText: column.emptyText ?? DEFAULT_EMPTY_TEXT,
    }
    if (column.width !== undefined) resolved.width = column.width
    if (column.minWidth !== undefined) resolved.minWidth = column.minWidth
    if (column.maxWidth !== undefined) resolved.maxWidth = column.maxWidth
    if (column.fixed !== undefined) resolved.fixed = column.fixed
    if (column.format !== undefined) resolved.format = column.format
    if (column.props !== undefined) resolved.props = column.props
    return resolved
}

/** 按能力表生成默认行操作。 */
function defaultRowActions(capabilities: Readonly<Record<CapabilityKind, boolean>>): ActionConfig[] {
    const actions: ActionConfig[] = []
    if (capabilities.get) actions.push({ id: 'view', label: '查看', kind: 'navigate', op: 'get' })
    if (capabilities.update) actions.push({ id: 'edit', label: '编辑', kind: 'dialog-form', op: 'update' })
    if (capabilities.delete) {
        actions.push({ id: 'delete', label: '删除', kind: 'confirm', op: 'delete', danger: true })
    }
    return actions
}

// ──────────────────────────────────────────────────────────── 主流程

/** 合并并返回 `ResolvedView`（最常用入口）。 */
export function compose(spec: ResourceSpec, config?: ViewConfig): ResolvedView {
    return composeWithDiagnostics(spec, config).view
}

/** 合并 + 收集 `ViewConfig` 里指向不存在字段的引用。 */
export function composeWithDiagnostics(spec: ResourceSpec, config?: ViewConfig): ComposeResult {
    const warnings: ComposeWarning[] = []
    const byName = new Map(spec.fields.map((field) => [field.name, field]))
    const texts = buildTexts(spec, config)
    const capabilities = buildCapabilities(spec, config)

    // ── list：能力 + ops 双闸门
    let list: ResolvedList | undefined
    if (spec.ops.list !== undefined && config?.capabilities?.list !== false) {
        list = buildList(spec, config, byName, capabilities, warnings)
    }

    // ── form：create / update 任一可用即出；编辑态与新建态共用一份结构
    const canCreate = spec.ops.create !== undefined && config?.capabilities?.create !== false
    const canUpdate = spec.ops.update !== undefined && config?.capabilities?.update !== false
    const form = canCreate || canUpdate ? buildForm(spec, config, byName, texts, warnings) : undefined

    // ── detail：有 ops.get，或用户显式配了 detail（此时可复用列表行的数据）
    const detailEnabled = config?.capabilities?.get !== false && (spec.ops.get !== undefined || config?.detail !== undefined)
    const detail = detailEnabled ? buildDetail(spec, config, byName, warnings) : undefined

    const view: ResolvedView = {
        resourceId: spec.id,
        title: spec.title,
        primaryKey: spec.primaryKey ?? DEFAULT_ID_FIELD,
        capabilities,
        texts,
    }
    if (spec.description !== undefined) view.description = spec.description
    if (list) view.list = list
    if (form) view.form = form
    if (detail) view.detail = detail

    return { view, warnings }
}

function buildTexts(spec: ResourceSpec, config?: ViewConfig): ResolvedTexts {
    const texts = config?.texts
    const out: ResolvedTexts = {
        empty: texts?.empty ?? DEFAULT_TEXTS.empty,
        loading: texts?.loading ?? DEFAULT_TEXTS.loading,
        error: texts?.error ?? DEFAULT_TEXTS.error,
        createTitle: texts?.createTitle ?? `新建${spec.title}`,
        editTitle: texts?.editTitle ?? `编辑${spec.title}`,
        submit: texts?.submit ?? DEFAULT_TEXTS.submit,
    }
    return out
}

function buildCapabilities(spec: ResourceSpec, config?: ViewConfig): Record<CapabilityKind, boolean> {
    const out = {} as Record<CapabilityKind, boolean>
    for (const kind of CAPABILITY_KINDS) {
        const explicit = config?.capabilities?.[kind]
        if (typeof explicit === 'boolean') {
            out[kind] = explicit
            continue
        }
        out[kind] = kind === 'export' || kind === 'import' ? false : spec.ops[kind as OpKind] !== undefined
    }
    return out
}

function buildList(
    spec: ResourceSpec,
    config: ViewConfig | undefined,
    byName: Map<string, FieldSpec>,
    capabilities: Readonly<Record<CapabilityKind, boolean>>,
    warnings: ComposeWarning[],
): ResolvedList {
    const list = config?.list

    const rawColumns: ColumnConfig[] =
        list?.columns && list.columns.length > 0
            ? [...list.columns]
            : defaultColumnFields(spec.fields, DEFAULT_MAX_COLUMNS).map((field) => ({ field: field.name }))

    const columns: ResolvedColumn[] = []
    for (const column of rawColumns) {
        const field = byName.get(column.field)
        if (!field) {
            warnings.push({
                code: 'unknown-column',
                message: `list.columns 引用了不存在的字段「${column.field}」，已忽略`,
            })
            continue
        }
        columns.push(toResolvedColumn(field, column))
    }

    const searchable: FieldSpec[] = []
    for (const name of list?.searchable ?? []) {
        const field = byName.get(name)
        if (!field) {
            warnings.push({ code: 'unknown-field', message: `list.searchable 引用了不存在的字段「${name}」，已忽略` })
            continue
        }
        searchable.push(field)
    }

    const filters: ResolvedFilter[] = []
    for (const filter of list?.filters ?? []) {
        const field = byName.get(filter.field)
        if (!field) {
            warnings.push({
                code: 'unknown-field',
                message: `list.filters 引用了不存在的字段「${filter.field}」，已忽略`,
            })
            continue
        }
        const resolvedFilter: ResolvedFilter = {
            name: field.name,
            spec: field,
            label: filter.label ?? field.label,
            widget: filter.widget ?? defaultWidgetFor(field),
            operator: filter.operator ?? 'eq',
        }
        if (filter.defaultValue !== undefined) resolvedFilter.defaultValue = filter.defaultValue
        filters.push(resolvedFilter)
    }

    // 不再自动生成「批量删除」：批量动作一律由配置显式给出（`list.batchActions`）
    const batchActions: readonly ActionConfig[] = list?.batchActions ?? []

    const resolved: ResolvedList = {
        columns,
        rowKey: list?.rowKey ?? spec.primaryKey ?? DEFAULT_ID_FIELD,
        pageSize: list?.pageSize ?? DEFAULT_PAGE_SIZE,
        pageSizeOptions: list?.pageSizeOptions ?? DEFAULT_PAGE_SIZE_OPTIONS,
        searchable,
        filters,
        rowActions: list?.rowActions ?? defaultRowActions(capabilities),
        batchActions,
        selectable: list?.selectable ?? batchActions.length > 0,
    }
    if (list?.defaultSort !== undefined) resolved.defaultSort = list.defaultSort
    return resolved
}

function buildForm(
    spec: ResourceSpec,
    config: ViewConfig | undefined,
    byName: Map<string, FieldSpec>,
    texts: ResolvedTexts,
    warnings: ComposeWarning[],
): ResolvedForm {
    const form = config?.form
    const overrides = form?.overrides
    const hidden = new Set(form?.hidden ?? [])
    const globalReadOnly = form?.readOnly === true

    const make = (field: FieldSpec): ResolvedField =>
        toResolvedField(field, overrides, fieldAccessOf(config, field.name), globalReadOnly)

    const visible = spec.fields.filter(
        (field) => !hidden.has(field.name) && fieldAccessOf(config, field.name).visible !== false,
    )

    /**
     * 按白名单裁一遍：白名单里的名字按**白名单顺序**在前，白名单外的同名…没有；
     * 未在白名单里的整表字段一律不出现（这正是「新建只填 2 个字段」要的效果）。
     * 白名单为空数组 = 明确的「一个字段都不渲染」，不是「没配」。
     */
    const narrow = (names: readonly string[]): FieldSpec[] => {
        const wanted = new Map<string, number>()
        names.forEach((name, index) => {
            if (!wanted.has(name)) wanted.set(name, index)
        })
        const kept = visible.filter((field) => wanted.has(field.name))
        return kept.sort((a, b) => (wanted.get(a.name) ?? 0) - (wanted.get(b.name) ?? 0))
    }

    const buildGroups = (fields: FieldSpec[], treatAsOrder?: readonly string[]): ResolvedGroup[] => {
        let groups: ResolvedGroup[] = []
        if (form?.groups && form.groups.length > 0) {
            groups = form.groups.map((group) => {
                const groupFields: ResolvedField[] = []
                for (const name of group.fields) {
                    const field = byName.get(name)
                    if (!field) {
                        warnings.push({
                            code: 'unknown-field',
                            message: `form.groups 引用了不存在的字段「${name}」，已忽略`,
                        })
                        continue
                    }
                    if (hidden.has(name)) continue
                    if (!fields.some((f) => f.name === name)) continue
                    groupFields.push(make(field))
                }
                const resolved: ResolvedGroup = { fields: groupFields }
                if (group.title !== undefined) resolved.title = group.title
                return resolved
            })
            groups = groups.filter((group) => group.fields.length > 0)
            return groups
        }
        const ordered = orderFields(fields, treatAsOrder ?? form?.order, overrides)
        if (ordered.length > 0) groups = [{ fields: ordered.map(make) }]
        return groups
    }

    const groups = buildGroups(visible)

    // ★ 新建 / 编辑两套字段集：契约里 `/add` 与 `/update` 收的字段本来就不同
    //   （公司：新建 2 个、编辑 7 个），共用一份就会把审计列画到新建弹窗上。
    const createNarrow = form?.createFields === undefined ? undefined : narrow(form.createFields)
    const editNarrow = form?.editFields === undefined ? undefined : narrow(form.editFields)

    const built: ResolvedForm = {
        groups,
        columns: form?.columns ?? 1,
        submitLabel: form?.submitLabel ?? texts.submit,
        cancelLabel: form?.cancelLabel ?? '取消',
        readOnly: globalReadOnly,
    }
    if (createNarrow !== undefined) {
        built.createGroups = buildGroups(createNarrow, form?.createFields)
    }
    if (editNarrow !== undefined) {
        built.editGroups = buildGroups(editNarrow, form?.editFields)
    }

    // 覆盖里指向不存在字段的键：只提示，不影响输出
    for (const name of Object.keys(overrides ?? {})) {
        if (!byName.has(name)) {
            warnings.push({
                code: 'unknown-override',
                message: `form.overrides 引用了不存在的字段「${name}」，已忽略`,
            })
        }
    }

    return built
}

function buildDetail(
    spec: ResourceSpec,
    config: ViewConfig | undefined,
    byName: Map<string, FieldSpec>,
    warnings: ComposeWarning[],
): ResolvedDetail {
    const detail = config?.detail
    const overrides = detail?.overrides

    const make = (field: FieldSpec): ResolvedField =>
        toResolvedField(field, overrides, fieldAccessOf(config, field.name), true)

    // writeOnly（密码类）不出现在详情；visible 显式为 false 的也不出
    const visible = spec.fields.filter(
        (field) => !field.writeOnly && fieldAccessOf(config, field.name).visible !== false,
    )

    let sections: ResolvedGroup[] = []
    if (detail?.sections && detail.sections.length > 0) {
        sections = detail.sections.map((section) => {
            const fields: ResolvedField[] = []
            for (const name of section.fields) {
                const field = byName.get(name)
                if (!field) {
                    warnings.push({
                        code: 'unknown-field',
                        message: `detail.sections 引用了不存在的字段「${name}」，已忽略`,
                    })
                    continue
                }
                if (field.writeOnly) continue
                fields.push(make(field))
            }
            const resolved: ResolvedGroup = { fields }
            if (section.title !== undefined) resolved.title = section.title
            return resolved
        })
        sections = sections.filter((section) => section.fields.length > 0)
    } else if (visible.length > 0) {
        sections = [{ fields: visible.map(make) }]
    }

    return { sections, mask: detail?.mask ?? {} }
}
