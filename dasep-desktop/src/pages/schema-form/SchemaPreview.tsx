/**
 * 声明式视图渲染 —— 预览台（开发用）。
 *
 * 目的：**在一个页面里把整条链跑通**，证明渲染层可用 ——
 *
 *   OpenAPI 文档 ─derive→ ResourceSpec ─compose→ ResolvedView ─build*View→ PageModel ─→ SchemaView
 *
 * 与正式页面的差别只有一处：**数据是内存假数据**（本层不做取数，符合渲染层契约）。
 * 所有交互（翻页 / 排序 / 搜索 / 筛选 / 勾选 / 增删改）都在本地 `setState` 上兑现，
 * 打印日志便于观察意图流转。
 *
 * 入口（dev）：
 *   http://localhost:1420/#/schema-preview
 */

import { useMemo, useState } from 'react'
import {
    buildDetailView,
    buildFormView,
    buildListView,
    compose,
    deriveFromOpenApiDocument,
} from 'dasep-common/schema'
import type { ResourceSpec, SortSpec, UiIntent, ViewConfig } from 'dasep-common/schema'
import SchemaView from '../../schema-form/SchemaView.tsx'
import type { ViewActionContext } from '../../schema-form/types.ts'
import { uiLogger } from '../../dsh/log.ts'
import styles from '../../styles/schema-preview.module.scss'

const log = uiLogger('dasep-ui.schema-preview')

// ──────────────────────────────────────────────────────────── 演示用 OpenAPI 文档

const DOC = {
    openapi: '3.0.3',
    info: { title: 'Pet Store', version: '1.0.0' },
    servers: [{ url: 'https://api.pets.dev/v1' }],
    paths: {
        '/pets': {
            get: {
                tags: ['Pets'],
                parameters: [
                    { name: 'page', in: 'query', schema: { type: 'integer' } },
                    { name: 'pageSize', in: 'query', schema: { type: 'integer' } },
                ],
                responses: {
                    '200': {
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        data: {
                                            type: 'object',
                                            properties: {
                                                items: { type: 'array', items: { $ref: '#/components/schemas/Pet' } },
                                                total: { type: 'integer' },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            post: {
                tags: ['Pets'],
                requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/PetCreate' } } } },
                responses: { '201': { description: 'created' } },
            },
        },
        '/pets/{petId}': {
            get: {
                tags: ['Pets'],
                parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
                responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } } },
            },
            put: {
                tags: ['Pets'],
                parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
                requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/PetCreate' } } } },
                responses: { '200': { description: 'ok' } },
            },
            delete: {
                tags: ['Pets'],
                parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
                responses: { '204': { description: 'deleted' } },
            },
        },
    },
    components: {
        schemas: {
            Pet: {
                type: 'object',
                required: ['name'],
                properties: {
                    id: { type: 'string', readOnly: true, title: '编号' },
                    name: { type: 'string', title: '名称', maxLength: 40 },
                    status: {
                        type: 'string',
                        title: '状态',
                        enum: ['available', 'pending', 'sold'],
                        'x-enum-labels': ['在售', '待定', '已售'],
                    },
                    category: {
                        type: 'string',
                        title: '品类',
                        enum: ['dog', 'cat', 'bird'],
                        'x-enum-labels': ['犬', '猫', '鸟'],
                    },
                    // 0~100 步长 5 → 20 档 ≤ SLIDER_MAX_STEPS，自动出滑块
                    score: { type: 'integer', title: '人气', minimum: 0, maximum: 100, multipleOf: 5 },
                    price: { type: 'number', title: '价格' },
                    createdAt: { type: 'string', format: 'date-time', title: '创建时间', readOnly: true },
                    tags: { type: 'array', title: '标签', items: { type: 'string' } },
                    contact: { type: 'string', format: 'email', title: '联系邮箱' },
                    enabled: { type: 'boolean', title: '启用' },
                },
            },
            PetCreate: {
                allOf: [
                    { $ref: '#/components/schemas/Pet' },
                    {
                        type: 'object',
                        properties: {
                            secret: { type: 'string', title: '访问密钥', writeOnly: true, description: '仅提交时使用' },
                        },
                    },
                ],
            },
        },
    },
} as const

// ──────────────────────────────────────────────────────────── 假数据

interface PetRow extends Record<string, unknown> {
    id: string
    name: string
    status: string
    category: string
    score: number
    price: number
    createdAt: string
    tags: string[]
    contact: string
    enabled: boolean
}

const SEED: PetRow[] = [
    { id: 'p-001', name: '旺财', status: 'available', category: 'dog', score: 85, price: 1899.5, createdAt: '2026-09-18T09:12:00', tags: ['幼犬', '已驱虫'], contact: 'wang@pets.dev', enabled: true },
    { id: 'p-002', name: '咪咪', status: 'pending', category: 'cat', score: 60, price: 899, createdAt: '2026-09-22T14:05:00', tags: ['短毛'], contact: 'mimi@pets.dev', enabled: true },
    { id: 'p-003', name: '小黑', status: 'sold', category: 'dog', score: 95, price: 3200, createdAt: '2026-08-30T08:40:00', tags: ['护卫犬'], contact: 'hei@pets.dev', enabled: false },
    { id: 'p-004', name: '雪球', status: 'available', category: 'cat', score: 72, price: 1200, createdAt: '2026-09-29T19:30:00', tags: ['长毛', '布偶'], contact: 'snow@pets.dev', enabled: true },
    { id: 'p-005', name: '豆豆', status: 'available', category: 'bird', score: 45, price: 260, createdAt: '2026-10-01T11:00:00', tags: ['会说话'], contact: 'dou@pets.dev', enabled: true },
    { id: 'p-006', name: '大黄', status: 'pending', category: 'dog', score: 78, price: 1500, createdAt: '2026-09-12T16:20:00', tags: ['金毛'], contact: 'huang@pets.dev', enabled: true },
    { id: 'p-007', name: '灰灰', status: 'available', category: 'cat', score: 55, price: 680, createdAt: '2026-09-05T10:10:00', tags: ['橘猫'], contact: 'hui@pets.dev', enabled: false },
    { id: 'p-008', name: '皮皮', status: 'sold', category: 'bird', score: 88, price: 420, createdAt: '2026-07-21T07:45:00', tags: ['鹦鹉'], contact: 'pi@pets.dev', enabled: false },
    { id: 'p-009', name: '来福', status: 'available', category: 'dog', score: 66, price: 2100, createdAt: '2026-10-03T13:35:00', tags: ['德牧'], contact: 'lai@pets.dev', enabled: true },
    { id: 'p-010', name: '团子', status: 'pending', category: 'cat', score: 91, price: 1780, createdAt: '2026-09-26T21:15:00', tags: ['蓝白'], contact: 'tuan@pets.dev', enabled: true },
    { id: 'p-011', name: '闪电', status: 'available', category: 'dog', score: 74, price: 2600, createdAt: '2026-09-08T12:00:00', tags: ['边牧'], contact: 'shan@pets.dev', enabled: true },
    { id: 'p-012', name: '小白', status: 'sold', category: 'cat', score: 39, price: 520, createdAt: '2026-06-15T09:00:00', tags: ['田园'], contact: 'bai@pets.dev', enabled: false },
]

// ──────────────────────────────────────────────────────────── 本地列表运算（替代取数）

interface ListState {
    page: number
    size: number
    sort: SortSpec | null
    search: string
    filters: Record<string, unknown>
    /** 与 `PageModel.selection` 同口径（只读数组，避免和渲染层来回拷贝） */
    selection: readonly (string | number)[]
}

function query(rows: PetRow[], state: ListState): { rows: PetRow[]; total: number } {
    let out = rows

    const search = state.search.trim().toLowerCase()
    if (search !== '') {
        out = out.filter((row) => String(row.name ?? '').toLowerCase().includes(search))
    }
    for (const [key, value] of Object.entries(state.filters)) {
        if (value === undefined || value === '') continue
        out = out.filter((row) => String(row[key]) === String(value))
    }
    if (state.sort) {
        const { field, dir } = state.sort
        out = [...out].sort((a, b) => {
            const left = a[field] as string | number | undefined
            const right = b[field] as string | number | undefined
            if (left === right) return 0
            if (left === undefined) return -1
            if (right === undefined) return 1
            const compared = left < right ? -1 : 1
            return dir === 'asc' ? compared : -compared
        })
    }

    const total = out.length
    const start = Math.max(0, (state.page - 1) * state.size)
    return { rows: out.slice(start, start + state.size), total }
}

// ──────────────────────────────────────────────────────────── 视图配置（附加数据）

function configFor(spec: ResourceSpec): ViewConfig {
    return {
        resourceId: spec.id,
        list: {
            columns: [
                { field: 'id', width: 90 },
                { field: 'name', minWidth: 120 },
                {
                    field: 'status',
                    renderer: 'badge',
                    props: { tones: { available: 'green', pending: 'amber', sold: 'neutral' } },
                },
                { field: 'category', renderer: 'tag' },
                { field: 'price', align: 'right', format: 'currency:CNY' },
                { field: 'score', renderer: 'progress', align: 'center' },
                { field: 'enabled', renderer: 'boolean', align: 'center' },
                { field: 'createdAt', width: 160 },
                { field: 'tags', renderer: 'json' },
            ],
            searchable: ['name'],
            filters: [{ field: 'status' }, { field: 'enabled' }],
            selectable: true,
            pageSize: 5,
            pageSizeOptions: [5, 10, 20],
            defaultSort: { field: 'createdAt', dir: 'desc' },
            rowActions: [
                { id: 'view', label: '查看', kind: 'call', op: 'get' },
                { id: 'edit', label: '编辑', kind: 'dialog-form', op: 'update' },
                { id: 'delete', label: '删除', kind: 'confirm', op: 'delete', danger: true },
            ],
            batchActions: [{ id: 'batch-delete', label: '批量删除', kind: 'confirm', op: 'delete', danger: true }],
        },
        form: {
            columns: 2,
            groups: [
                { title: '基本信息', fields: ['name', 'status', 'category', 'price', 'score', 'enabled', 'contact'] },
                { title: '其它', fields: ['tags', 'secret'] },
            ],
        },
        detail: { mask: { contact: 'email' } },
        texts: { createTitle: '新建宠物', editTitle: '编辑宠物' },
    }
}

// ──────────────────────────────────────────────────────────── 组件

type Mode = 'list' | 'detail' | 'form'

export default function SchemaPreview() {
    const specs = useMemo(() => deriveFromOpenApiDocument(DOC), [])
    const spec = specs[0]
    const view = useMemo(() => compose(spec, configFor(spec)), [spec])

    const [rows, setRows] = useState<PetRow[]>(SEED)
    const [mode, setMode] = useState<Mode>('list')
    const [listState, setListState] = useState<ListState>({
        page: 1,
        size: view.list?.pageSize ?? 5,
        sort: view.list?.defaultSort ?? null,
        search: '',
        filters: {},
        selection: [],
    })
    const [detailId, setDetailId] = useState<string | undefined>(undefined)
    const [formMode, setFormMode] = useState<'create' | 'edit'>('create')
    const [formValues, setFormValues] = useState<Record<string, unknown>>({})

    const specLabel = `${spec.source.ref} · ${spec.fields.length} 字段 · 能力 ${Object.entries(view.capabilities)
        .filter(([, on]) => on)
        .map(([key]) => key)
        .join('/')}`

    const openDetail = (id: unknown) => {
        if (typeof id !== 'string' && typeof id !== 'number') return
        setDetailId(String(id))
        setMode('detail')
    }

    const openForm = (recordId?: unknown) => {
        const found =
            typeof recordId === 'string' || typeof recordId === 'number'
                ? rows.find((row) => String(row.id) === String(recordId))
                : undefined
        setFormMode(found ? 'edit' : 'create')
        setFormValues(found ? { ...found } : {})
        setDetailId(found ? String(found.id) : undefined)
        setMode('form')
    }

    const removeRows = (ids: readonly (string | number)[]) => {
        const keys = new Set(ids.map(String))
        setRows((prev) => prev.filter((row) => !keys.has(row.id)))
        setListState((prev) => ({ ...prev, selection: [] }))
    }

    const handleIntent = (intent: UiIntent, context: ViewActionContext) => {
        log.info('preview 意图', { op: 'intent', where: 'SchemaPreview#handleIntent', fields: { kind: intent.kind } })
        switch (intent.kind) {
            case 'list':
                setListState((prev) => ({
                    page: intent.page ?? prev.page,
                    size: intent.size ?? prev.size,
                    // `null` = 清空排序；`undefined`（未带）= 保持
                    sort: intent.sort !== undefined ? intent.sort : prev.sort,
                    search: intent.search ?? prev.search,
                    filters: (intent.filters as Record<string, unknown> | undefined) ?? prev.filters,
                    selection: prev.selection,
                }))
                break
            case 'detail':
                openDetail(intent.id ?? context.record?.id)
                break
            case 'create':
                openForm()
                break
            case 'update':
                openForm(intent.id ?? context.record?.id)
                break
            case 'delete': {
                const target = intent.id ?? (context.record?.id as string | number | undefined)
                if (target !== undefined) removeRows([target])
                setMode('list')
                break
            }
            case 'batch-delete':
                removeRows(intent.ids ?? context.selection ?? [])
                break
            case 'cancel':
                setMode('list')
                break
            case 'navigate':
                window.open(intent.to, '_blank', 'noreferrer')
                break
            case 'custom':
                log.info('preview 自定义动作', { op: 'custom', where: 'SchemaPreview#handleIntent', fields: { actionId: intent.actionId } })
                break
            default:
                break
        }
    }

    const pageModel = (() => {
        if (mode === 'detail') {
            const record = detailId !== undefined ? rows.find((row) => row.id === detailId) : undefined
            return buildDetailView(view, record ?? {})
        }
        if (mode === 'form') {
            return buildFormView(view, formMode, formValues, {
                recordId: formMode === 'edit' ? (formValues.id as string | undefined) : undefined,
                dirty: Object.keys(formValues).length > 0,
            })
        }
        const { rows: pageRows, total } = query(rows, listState)
        return buildListView(
            view,
            { items: pageRows, total },
            {
                page: listState.page,
                size: listState.size,
                sort: listState.sort,
                search: listState.search,
                filters: listState.filters,
                selection: listState.selection,
                total,
            },
        )
    })()

    const modes: { key: Mode; label: string }[] = [
        { key: 'list', label: '列表' },
        { key: 'detail', label: '详情' },
        { key: 'form', label: '表单' },
    ]

    return (
        <div className={styles.page}>
            <div className={styles.bar}>
                <div className={styles.segment}>
                    {modes.map((item) => (
                        <button
                            key={item.key}
                            type="button"
                            className={item.key === mode ? `${styles.segBtn} ${styles.segOn}` : styles.segBtn}
                            onClick={() => {
                                if (item.key === 'detail' && detailId === undefined) openDetail(rows[0]?.id)
                                else setMode(item.key)
                            }}
                        >
                            {item.label}
                        </button>
                    ))}
                </div>
                <span className={styles.meta}>{specLabel}</span>
                <span className={styles.hint}>内存假数据 · 渲染层不取数</span>
            </div>

            <div className={styles.stage}>
                <SchemaView
                    model={pageModel}
                    onIntent={handleIntent}
                    onSearchChange={(value) => setListState((prev) => ({ ...prev, page: 1, search: value }))}
                    onFilterChange={(name, value) =>
                        setListState((prev) => ({ ...prev, page: 1, filters: { ...prev.filters, [name]: value } }))
                    }
                    onSelectionChange={(ids) => setListState((prev) => ({ ...prev, selection: ids }))}
                    onFieldChange={(name, value) => setFormValues((prev) => ({ ...prev, [name]: value }))}
                    texts={view.texts}
                />
            </div>
        </div>
    )
}
