/**
 * 页面模型构建器测试（schema-form.zh.md §3.2）
 *
 * 跑法：pnpm build:common && node --test tests/page-model.test.ts
 *
 * 覆盖重点：
 *   1. 响应归一化：顶层数组 / `data.items` / `{ total }` / 非对象行
 *   2. 脱敏：email / phone / id / secret
 *   3. 可见性表达式：真值、取反、`==` / `!=`、语法不认识时 fail-open
 *   4. 列表页：工具栏按能力裁剪、列剔除 hidden、分页总数、排序三级回落（state > null > 默认）
 *   5. 详情页：writeOnly 不出、mask 生效、actions 带 id
 *   6. 表单页：create/edit 意图、默认值、错误、只读禁提交
 *   7. 三个模型都能 JSON 往返，意图里没有函数
 */

import { describe, it } from 'node:test'
import * as dasepCommon from '@dasep-ai/common'
import { type ResourceSpec, type ResolvedView, type ViewConfig } from '@dasep-ai/common'
import assert from 'node:assert/strict'

const {
    buildDetailView,
    buildFormView,
    buildListView,
    compose,
    evaluateVisibleWhen,
    maskValue,
    normalizeListData,
    normalizeRecord,
} = dasepCommon as typeof import('@dasep-ai/common')


// ──────────────────────────────────────────────────────────── 夹具

const petSpec: ResourceSpec = {
    id: 'manual:pets',
    title: '宠物',
    primaryKey: 'id',
    fields: [
        { name: 'id', label: 'ID', type: 'string', readOnly: true },
        { name: 'name', label: '名称', type: 'string', required: true },
        {
            name: 'status',
            label: '状态',
            type: 'enum',
            enum: [
                { value: 'available', label: '可领养' },
                { value: 'sold', label: '已售' },
            ],
        },
        { name: 'price', label: '价格', type: 'number', constraints: { minimum: 0, maximum: 100, step: 10 } },
        { name: 'ownerId', label: '主人 ID', type: 'string' },
        { name: 'secret', label: '密钥', type: 'string', writeOnly: true },
        { name: 'createdAt', label: '创建时间', type: 'datetime', readOnly: true },
    ],
    ops: {
        list: { target: { kind: 'http', method: 'GET', path: '/pets' }, resultPath: 'data.items' },
        get: { target: { kind: 'http', method: 'GET', path: '/pets/{id}' }, idField: 'id' },
        create: { target: { kind: 'http', method: 'POST', path: '/pets' } },
        update: { target: { kind: 'http', method: 'PATCH', path: '/pets/{id}' }, idField: 'id' },
        delete: { target: { kind: 'http', method: 'DELETE', path: '/pets/{id}' }, idField: 'id' },
    },
    source: { kind: 'manual', ref: 'test' },
}

const petConfig: ViewConfig = {
    resourceId: petSpec.id,
    list: {
        columns: [
            { field: 'id' },
            { field: 'name' },
            { field: 'status' },
            { field: 'ownerId', hidden: true },
        ],
        searchable: ['name'],
        filters: [{ field: 'status' }, { field: 'price' }],
        selectable: true,
        defaultSort: { field: 'createdAt', dir: 'desc' },
    },
    detail: { mask: { ownerId: 'id' } },
}

const petView: ResolvedView = compose(petSpec, petConfig)

// ──────────────────────────────────────────────────────────── 1. 归一化

describe('响应归一化', () => {
    it('顶层数组 / 常见包裹 / 非对象行', () => {
        assert.deepEqual(normalizeListData([{ a: 1 }]), { rows: [{ a: 1 }] })
        assert.deepEqual(normalizeListData({ data: { items: [{ a: 1 }] }, total: 3 }), {
            rows: [{ a: 1 }],
            total: 3,
        })
        assert.deepEqual(normalizeListData({ rows: [{ a: 1 }], meta: { total: 9 } }), { rows: [{ a: 1 }], total: 9 })
        assert.deepEqual(normalizeListData({ data: { items: [{ a: 1 }], total: 7 } }), { rows: [{ a: 1 }], total: 7 })
        assert.deepEqual(normalizeListData([1, 'x']), { rows: [{ value: 1 }, { value: 'x' }] })
        assert.deepEqual(normalizeListData(null), { rows: [] })
    })

    it('单条响应 unwrap { data }', () => {
        assert.deepEqual(normalizeRecord({ data: { id: 1 } }), { id: 1 })
        assert.deepEqual(normalizeRecord({ id: 1 }), { id: 1 })
        assert.deepEqual(normalizeRecord('nope'), {})
    })
})

// ──────────────────────────────────────────────────────────── 2. 脱敏

describe('脱敏', () => {
    it('四种口径', () => {
        assert.equal(maskValue('a@b.com', 'email'), 'a***@b.com')
        assert.equal(maskValue('13812345678', 'phone'), '138****5678')
        assert.equal(maskValue('1234567890', 'id'), '123****7890')
        assert.equal(maskValue('whatever', 'secret'), '******')
        assert.equal(maskValue(null, 'secret'), null)
    })
})

// ──────────────────────────────────────────────────────────── 3. 可见性表达式

describe('可见性表达式', () => {
    it('真值 / 取反 / 比较', () => {
        assert.equal(evaluateVisibleWhen(undefined, {}), true)
        assert.equal(evaluateVisibleWhen('draft', { draft: true }), true)
        assert.equal(evaluateVisibleWhen('draft', { draft: false }), false)
        assert.equal(evaluateVisibleWhen('!locked', { locked: false }), true)
        assert.equal(evaluateVisibleWhen('status == "available"', { status: 'available' }), true)
        assert.equal(evaluateVisibleWhen('status == "sold"', { status: 'available' }), false)
        assert.equal(evaluateVisibleWhen("status != 'sold'", { status: 'available' }), true)
        assert.equal(evaluateVisibleWhen('price == 10', { price: '10' }), true, '数字与字符串宽松比较')
        assert.equal(evaluateVisibleWhen('owner.name == "x"', { owner: { name: 'x' } }), true)
    })

    it('语法不认识时 fail-open', () => {
        assert.equal(evaluateVisibleWhen('a ==', { a: 1 }), true)
        assert.equal(evaluateVisibleWhen('a && b', { a: false, b: false }), true)
    })
})

// ──────────────────────────────────────────────────────────── 4. 列表页

describe('buildListView', () => {
    const data = { data: { items: [{ id: '1', name: 'A', status: 'available' }] }, total: 42 }

    it('基础形态：行、分页、搜索、筛选、排序', () => {
        const model = buildListView(petView, data, { page: 2, size: 10, search: 'A', selection: ['1'] })
        assert.equal(model.kind, 'list')
        assert.equal(model.resourceId, petSpec.id)
        assert.equal(model.rows.length, 1)
        assert.equal(model.rowKey, 'id')
        assert.deepEqual(model.pagination, { page: 2, size: 10, total: 42, sizeOptions: [10, 20, 50, 100] })
        assert.deepEqual(model.search, { value: 'A', placeholder: '搜索名称' })
        assert.deepEqual(
            model.filters.map((filter) => [filter.field, filter.widget]),
            [
                ['status', 'select'],
                ['price', 'slider'],
            ],
        )
        assert.deepEqual(model.sort, { field: 'createdAt', dir: 'desc' })
        assert.deepEqual(model.state, { loading: false, empty: false })
    })

    it('列剔除 hidden，但静态视图里仍保留（供列显隐菜单）', () => {
        const model = buildListView(petView, data)
        assert.deepEqual(model.columns.map((column) => column.name), ['id', 'name', 'status'])
        assert.deepEqual(petView.list?.columns.map((column) => column.name), ['id', 'name', 'status', 'ownerId'])
    })

    /**
     * ★ 2026-11-19 校准：工具栏里**没有**「刷新」这一项。
     * 刷新由列表页自己（查询态变化 / 定时）完成，模型层不再吐一个刷新按钮 ——
     * 原先的期望 `['refresh', 'create']` 是桩数据时代的遗留，代码早就不生成了。
     * 顺序即展示顺序：导出 → 导入 → 新建（新建最右，主操作靠右）。
     */
    it('工具栏按能力裁剪，顺序为 导出 → 导入 → 新建', () => {
        assert.deepEqual(buildListView(petView, data).toolbar.map((action) => action.id), ['create'])
        const noCreate = compose(petSpec, { resourceId: petSpec.id, capabilities: { create: false } })
        assert.deepEqual(buildListView(noCreate, data).toolbar.map((action) => action.id), [])
        // 能力齐时：导出 → 导入 → 新建
        const full = compose(petSpec, {
            resourceId: petSpec.id,
            capabilities: { create: true, export: true, import: true },
        })
        assert.deepEqual(
            buildListView(full, data).toolbar.map((action) => action.id),
            ['export', 'import', 'create'],
        )
    })

    /**
     * ★ 2026-11-19 校准：**批量删除不再自动生成**（见 `compose.ts` 的
     * 「批量动作一律由配置显式给出」）。默认空、配了才有，仍随选中态禁启用。
     */
    it('行内动作带 bind=record 且不预填 id；批量动作只在显式配置时出现、并随选中态禁启用', () => {
        const model = buildListView(petView, data, { selection: [] })
        assert.deepEqual(model.rowActions.map((action) => action.id), ['view', 'edit', 'delete'])
        assert.deepEqual(model.rowActions.map((action) => action.intent.kind), ['detail', 'update', 'delete'])
        assert.ok(model.rowActions.every((action) => action.bind === 'record'))
        assert.ok(model.rowActions.every((action) => !('id' in action.intent)))
        assert.equal(model.rowActions[2].variant, 'danger')

        assert.deepEqual(model.batchActions, [], '默认不自动生成批量删除')

        const withBatch = compose(petSpec, {
            resourceId: petSpec.id,
            list: { batchActions: [{ id: 'batch-delete', label: '批量删除', kind: 'custom', op: 'delete', danger: true }] },
        })
        const noSelection = buildListView(withBatch, data, { selection: [] })
        assert.deepEqual(noSelection.batchActions.map((action) => action.id), ['batch-delete'])
        assert.equal(noSelection.batchActions[0].disabled, true)
        assert.equal(noSelection.batchActions[0].disabledReason, '未选中任何行')
        assert.equal(buildListView(withBatch, data, { selection: ['1'] }).batchActions[0].disabled, false)
    })

    it('排序三级回落：state > null（清空）> ViewConfig 默认', () => {
        assert.deepEqual(buildListView(petView, data, { sort: { field: 'name', dir: 'asc' } }).sort, {
            field: 'name',
            dir: 'asc',
        })
        assert.equal(buildListView(petView, data, { sort: null }).sort, undefined)
        assert.deepEqual(buildListView(petView, data).sort, { field: 'createdAt', dir: 'desc' })
    })

    it('无 list 视图时抛错（属接线错误，不是数据问题）', () => {
        const listless = compose({ ...petSpec, ops: {} })
        assert.throws(() => buildListView(listless, []), /没有 list 视图/)
    })
})

// ──────────────────────────────────────────────────────────── 5. 详情页

describe('buildDetailView', () => {
    const record = {
        data: {
            id: '7',
            name: 'A',
            status: 'available',
            price: 10,
            ownerId: '1234567890',
            secret: 'should-not-appear',
            createdAt: '2026-01-01T00:00:00Z',
        },
    }

    it('writeOnly 不出现、mask 生效、actions 带 id', () => {
        const model = buildDetailView(petView, record)
        const fields = model.sections[0].fields
        assert.deepEqual(
            fields.map((field) => field.name),
            ['id', 'name', 'status', 'price', 'ownerId', 'createdAt'],
        )
        const ownerId = fields.find((field) => field.name === 'ownerId')
        assert.equal(ownerId?.value, '123****7890')
        assert.equal(ownerId?.masked, true)
        assert.equal(fields.find((field) => field.name === 'name')?.masked, undefined)

        assert.deepEqual(model.actions.map((action) => action.id), ['back', 'edit', 'delete'])
        assert.deepEqual(model.actions[1].intent, { kind: 'update', id: '7' })
        assert.deepEqual(model.actions[2].intent, { kind: 'delete', id: '7' })
        assert.deepEqual(model.actions[0].intent, { kind: 'cancel' })
        assert.deepEqual(model.state, { loading: false, empty: false })
    })

    it('空记录 → empty，且动作不预填 id', () => {
        const model = buildDetailView(petView, {})
        assert.equal(model.state.empty, true)
        assert.deepEqual(model.actions[1].intent, { kind: 'update' })
    })
})

// ──────────────────────────────────────────────────────────── 6. 表单页

describe('buildFormView', () => {
    it('新建：标题、默认值、提交意图', () => {
        const model = buildFormView(petView, 'create')
        assert.equal(model.kind, 'form')
        assert.equal(model.mode, 'create')
        assert.equal(model.title, '新建宠物')
        assert.equal(model.dirty, false)
        assert.deepEqual(model.errors, {})
        assert.deepEqual(model.actions.map((action) => action.id), ['submit', 'cancel'])
        assert.deepEqual(model.actions[0].intent, { kind: 'create' })
        assert.deepEqual(model.actions[1].intent, { kind: 'cancel' })

        const fields = new Map(model.groups[0].fields.map((field) => [field.name, field]))
        assert.equal(fields.get('name')?.required, true)
        assert.equal(fields.get('id')?.readOnly, true)
        assert.equal(fields.get('secret')?.widget, 'password')
    })

    it('编辑：值 / 错误 / dirty / 提交带 id', () => {
        const model = buildFormView(petView, 'edit', { name: 'A' }, { recordId: 7, dirty: true, errors: { name: '必填' } })
        assert.equal(model.title, '编辑宠物')
        assert.equal(model.dirty, true)
        assert.deepEqual(model.errors, { name: '必填' })
        assert.deepEqual(model.actions[0].intent, { kind: 'update', id: 7 })
        const name = model.groups[0].fields.find((field) => field.name === 'name')
        assert.equal(name?.value, 'A')
        assert.equal(name?.error, '必填')
    })

    it('只读表单禁提交', () => {
        const readOnly = compose(petSpec, { resourceId: petSpec.id, form: { readOnly: true } })
        const model = buildFormView(readOnly, 'create')
        assert.equal(model.actions[0].disabled, true)
        assert.equal(model.actions[0].disabledReason, '表单为只读')
    })

    it('要了当前资源没有的能力时禁提交', () => {
        const noUpdate = compose(petSpec, { resourceId: petSpec.id, capabilities: { update: false } })
        const model = buildFormView(noUpdate, 'edit', {}, { recordId: 1 })
        assert.equal(model.actions[0].disabled, true)
        assert.equal(model.actions[0].disabledReason, '当前资源不支持编辑')
    })

    it('无 form 视图时抛错', () => {
        const formless = compose({ ...petSpec, ops: { list: { target: { kind: 'http', method: 'GET', path: '/x' } } } })
        assert.throws(() => buildFormView(formless, 'create'), /没有 form 视图/)
    })
})

// ──────────────────────────────────────────────────────────── 7. 纯 JSON

describe('PageModel 是纯 JSON', () => {
    const models = () => [
        buildListView(petView, { data: { items: [{ id: '1' }] } }, { selection: ['1'] }),
        buildDetailView(petView, { id: '1', ownerId: '1234567890' }),
        buildFormView(petView, 'edit', { name: 'A' }, { recordId: '1', errors: { name: 'x' } }),
    ]

    it('可 stringify 往返', () => {
        for (const model of models()) {
            assert.deepEqual(JSON.parse(JSON.stringify(model)), model, `${model.kind} 模型不是纯 JSON`)
        }
    })

    it('意图里只有字符串 kind，没有函数', () => {
        for (const model of models()) {
            for (const action of model.actions ?? [...model.rowActions, ...model.batchActions, ...model.toolbar]) {
                assert.equal(typeof action.intent.kind, 'string')
                assert.equal(typeof (action as unknown as { onClick?: unknown }).onClick, 'undefined')
            }
        }
    })
})
