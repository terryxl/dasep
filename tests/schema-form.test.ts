/**
 * 声明式资源视图契约层测试（schema-form.zh.md）
 *
 * 跑法：pnpm build:common && node --test tests/schema-form.test.ts
 *
 * 覆盖重点：
 *   1. widget-map：OpenAPI type/format → 控件 / 单元格渲染器的默认映射（对照文档 §4 表）
 *   2. inline-refs：内部 $ref 消解、allOf 合并、循环引用截断、外部 ref 降级
 *   3. derive-openapi：路径族归并成 CRUD 资源、op 种类判定、分页/resultPath/idField 推断、
 *      读模型 + 写模型字段合并、deprecated 与空 schema 的跳过
 *   4. compose：默认值填满、ViewConfig 覆盖、能力闸门、未知引用只告警不崩
 *   5. 端到端：OpenAPI → ResourceSpec → ResolvedView，且产物可 JSON 往返
 */

import { describe, it } from 'node:test'
import * as dasepCommon from '@dasep-ai/common'
import { type FieldSpec, type OpenApiDocument, type ResourceSpec, type ViewConfig } from '@dasep-ai/common'
import assert from 'node:assert/strict'

const {
    compose,
    composeWithDiagnostics,
    defaultRendererFor,
    defaultWidgetFor,
    deriveFromOpenApiDocument,
    deriveFromOpenApiDocumentDetailed,
    fingerprint,
    inlineRefs,
    resourceIdOf,
    resolveWidget,
    sanitizeIdPart,
} = dasepCommon as typeof import('@dasep-ai/common')


// ──────────────────────────────────────────────────────────── 脚手架

/** 只填必要字段的 FieldSpec 工厂。 */
function field(name: string, patch: Partial<FieldSpec> = {}): FieldSpec {
    return { name, label: name, type: 'string', ...patch }
}

/** 一份带 CRUD 全操作的 Pet Store 文档，覆盖 $ref / allOf / 包裹响应 / 分页参数。 */
function petStoreDoc(): OpenApiDocument {
    const json = (schema: unknown) => ({ content: { 'application/json': { schema } } })
    return {
        openapi: '3.0.3',
        info: { title: 'Pet Store', version: '1.0.0' },
        servers: [{ url: 'https://api.pets.dev/v1' }],
        paths: {
            '/pets': {
                get: {
                    operationId: 'listPets',
                    tags: ['Pets'],
                    parameters: [
                        { name: 'page', in: 'query', schema: { type: 'integer' } },
                        { name: 'pageSize', in: 'query', schema: { type: 'integer' } },
                        { name: 'status', in: 'query', schema: { $ref: '#/components/schemas/PetStatus' } },
                    ],
                    responses: {
                        '200': json({
                            type: 'object',
                            properties: {
                                data: {
                                    type: 'object',
                                    properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Pet' } } },
                                },
                            },
                        }),
                    },
                },
                post: {
                    operationId: 'createPet',
                    tags: ['Pets'],
                    requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/PetCreate' } } } },
                    responses: { '201': json({ $ref: '#/components/schemas/Pet' }) },
                },
            },
            '/pets/{petId}': {
                parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
                get: {
                    operationId: 'getPet',
                    tags: ['Pets'],
                    responses: {
                        '200': json({ type: 'object', properties: { data: { $ref: '#/components/schemas/Pet' } } }),
                    },
                },
                patch: {
                    operationId: 'updatePet',
                    tags: ['Pets'],
                    requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/PetCreate' } } } },
                    responses: { '200': json({ $ref: '#/components/schemas/Pet' }) },
                },
                delete: { operationId: 'deletePet', tags: ['Pets'], responses: { '204': { description: 'deleted' } } },
            },
            '/owners': {
                get: {
                    operationId: 'listOwners',
                    tags: ['Owners'],
                    responses: { '200': json({ type: 'array', items: { $ref: '#/components/schemas/Owner' } }) },
                },
            },
            '/health': {
                get: { operationId: 'health', tags: ['Ops'], responses: { '200': { description: 'ok' } } },
            },
            '/legacy': {
                get: { operationId: 'legacy', deprecated: true, responses: { '200': { description: 'ok' } } },
            },
        },
        components: {
            schemas: {
                PetStatus: {
                    type: 'string',
                    enum: ['available', 'pending', 'sold'],
                    'x-enum-labels': ['可领养', '待定', '已售'],
                },
                Pet: {
                    type: 'object',
                    required: ['id', 'name'],
                    properties: {
                        id: { type: 'string', readOnly: true },
                        name: { type: 'string', maxLength: 60 },
                        status: { $ref: '#/components/schemas/PetStatus' },
                        createdAt: { type: 'string', format: 'date-time', readOnly: true },
                        price: { type: 'number', minimum: 0, maximum: 100, multipleOf: 10 },
                        tags: { type: 'array', items: { type: 'string' } },
                        owner: { $ref: '#/components/schemas/Owner' },
                    },
                },
                Owner: {
                    type: 'object',
                    properties: { name: { type: 'string' }, email: { type: 'string', format: 'email' } },
                },
                PetCreate: {
                    allOf: [
                        { $ref: '#/components/schemas/Pet' },
                        {
                            type: 'object',
                            properties: { secret: { type: 'string', writeOnly: true }, ownerId: { type: 'string' } },
                        },
                    ],
                },
            },
        },
    }
}

function findSpec(specs: readonly ResourceSpec[], title: string): ResourceSpec {
    const found = specs.find((spec) => spec.title === title)
    assert.ok(found, `未编译出标题为「${title}」的资源，实际有：${specs.map((s) => s.title).join(' / ')}`)
    return found
}

function fieldNames(spec: ResourceSpec): string[] {
    return spec.fields.map((item) => item.name)
}

// ──────────────────────────────────────────────────────────── 1. widget-map

describe('widget-map：类型 → 控件 / 渲染器默认映射', () => {
    it('对照文档 §4 表逐行成立', () => {
        const cases: Array<[string, FieldSpec, string, string]> = [
            ['string', field('a'), 'text', 'text'],
            ['uri', field('b', { format: 'uri' }), 'text', 'link'],
            ['password', field('c', { format: 'password' }), 'password', 'text'],
            ['writeOnly', field('d', { writeOnly: true }), 'password', 'text'],
            ['textarea(长)', field('e', { constraints: { maxLength: 400 } }), 'textarea', 'text'],
            ['enum', field('f', { type: 'enum', enum: [{ value: 'x' }] }), 'select', 'tag'],
            ['date', field('g', { type: 'date' }), 'date', 'date'],
            ['datetime', field('h', { type: 'datetime' }), 'datetime', 'date'],
            ['time', field('i', { type: 'time' }), 'time', 'date'],
            ['boolean', field('j', { type: 'boolean' }), 'switch', 'boolean'],
            [
                'number',
                field('k', { type: 'number', constraints: { minimum: 0, maximum: 1000, step: 1 } }),
                'number',
                'number',
            ],
            [
                'number(窄区间)',
                field('l', { type: 'number', constraints: { minimum: 0, maximum: 10, step: 1 } }),
                'slider',
                'number',
            ],
            ['array<string>', field('m', { type: 'array', itemType: 'string' }), 'tags', 'json'],
            ['array<enum>', field('n', { type: 'array', itemType: 'enum' }), 'multiselect', 'json'],
            ['array<object>', field('o', { type: 'array', itemType: 'object' }), 'table', 'json'],
            ['object', field('p', { type: 'object', fields: [field('p.x')] }), 'subform', 'json'],
            ['object(空)', field('q', { type: 'object' }), 'json', 'json'],
            ['file', field('r', { type: 'file' }), 'file', 'link'],
            ['unknown', field('s', { type: 'unknown' }), 'json', 'json'],
        ]

        for (const [label, spec, widget, renderer] of cases) {
            assert.equal(defaultWidgetFor(spec), widget, `widget 映射不符：${label}`)
            assert.equal(defaultRendererFor(spec), renderer, `renderer 映射不符：${label}`)
        }
    })

    it('显式覆盖优先于默认映射', () => {
        assert.equal(defaultWidgetFor(field('a', { type: 'boolean' })), 'switch')
        assert.equal(resolveWidget(field('a', { type: 'boolean' }), 'radio'), 'radio')
    })
})

// ──────────────────────────────────────────────────────────── 2. inline-refs

describe('inline-refs：$ref 消解与 allOf 展平', () => {
    it('消解内部引用，且不改动入参', () => {
        const doc = {
            components: { schemas: { A: { type: 'string', format: 'date' } } },
            target: { $ref: '#/components/schemas/A' },
        }
        const out = inlineRefs<{ target: Record<string, unknown> }>(doc)
        assert.deepEqual(out.target, { type: 'string', format: 'date' })
        assert.deepEqual(doc.target, { $ref: '#/components/schemas/A' }, '入参被修改了')
    })

    it('allOf 合并 properties / required 并集', () => {
        const doc = {
            components: {
                schemas: {
                    Base: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
                },
            },
            target: {
                allOf: [
                    { $ref: '#/components/schemas/Base' },
                    { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
                ],
            },
        }
        const out = inlineRefs<{ target: Record<string, unknown> }>(doc)
        assert.deepEqual(Object.keys(out.target.properties as object).sort(), ['id', 'name'])
        assert.deepEqual(out.target.required, ['id', 'name'])
    })

    it('循环引用就地截断并告警，不抛错', () => {
        const doc = {
            components: {
                schemas: {
                    Node: {
                        type: 'object',
                        properties: { name: { type: 'string' }, child: { $ref: '#/components/schemas/Node' } },
                    },
                },
            },
            target: { $ref: '#/components/schemas/Node' },
        }
        const warnings: string[] = []
        const out = inlineRefs<{ target: Record<string, unknown> }>(doc, undefined, {
            onWarn: (code, message) => warnings.push(`${code}:${message}`),
        })
        const props = out.target.properties as Record<string, unknown>
        assert.equal((props.name as { type?: string }).type, 'string')
        assert.deepEqual(props.child, {}, '循环处应截断为空对象')
        assert.ok(warnings.length >= 1, '循环引用应至少告警一次')
        for (const warning of warnings) assert.match(warning, /^circular-ref:/)
    })

    it('外部 ref 降级为空对象并告警', () => {
        const warnings: string[] = []
        const out = inlineRefs<Record<string, unknown>>(
            { target: { $ref: 'https://example.com/schemas/A.json' } },
            undefined,
            { onWarn: (code) => warnings.push(code) },
        )
        assert.deepEqual(out.target, {})
        assert.deepEqual(warnings, ['unresolved-ref'])
    })
})

// ──────────────────────────────────────────────────────────── 3. derive-openapi

describe('derive-openapi：OpenAPI → ResourceSpec', () => {
    const doc = petStoreDoc()
    const result = deriveFromOpenApiDocumentDetailed(doc, { serverId: 'petstore' })
    const specs = result.specs

    it('路径族归并：/pets 与 /pets/{petId} 合成一个 CRUD 资源', () => {
        assert.deepEqual(
            specs.map((spec) => spec.title).sort(),
            ['Owners', 'Pets'],
            '无字段的 /health 与 deprecated 的 /legacy 应被跳过',
        )
        const pets = findSpec(specs, 'Pets')
        assert.equal(pets.id, 'openapi:petstore_pets')
        assert.deepEqual(Object.keys(pets.ops).sort(), ['create', 'delete', 'get', 'list', 'update'])
    })

    it('字段来自读模型（get 响应），writeOnly 字段由写模型补入', () => {
        const pets = findSpec(specs, 'Pets')
        assert.deepEqual(fieldNames(pets), [
            'id',
            'name',
            'status',
            'createdAt',
            'price',
            'tags',
            'owner',
            'secret',
            'ownerId',
        ])
        const byName = new Map(pets.fields.map((item) => [item.name, item]))
        assert.equal(byName.get('status')?.type, 'enum')
        assert.equal(byName.get('status')?.enum?.length, 3)
        assert.deepEqual(byName.get('status')?.enum?.[0], { value: 'available', label: '可领养' })
        assert.equal(byName.get('createdAt')?.type, 'datetime')
        assert.equal(byName.get('id')?.readOnly, true)
        assert.equal(byName.get('secret')?.writeOnly, true)
        assert.deepEqual(byName.get('price')?.constraints, { minimum: 0, maximum: 100, step: 10 })
        assert.equal(byName.get('tags')?.type, 'array')
        assert.equal(byName.get('tags')?.itemType, 'string')
        assert.equal(byName.get('owner')?.type, 'object')
        assert.deepEqual(byName.get('owner')?.fields?.map((item) => item.name), ['name', 'email'])
        assert.deepEqual(
            pets.fields.filter((item) => item.required).map((item) => item.name),
            ['id', 'name'],
        )
    })

    it('op 判定：method + 末段是否路径参数', () => {
        const pets = findSpec(specs, 'Pets')
        assert.deepEqual(pets.ops.list?.target, { kind: 'http', method: 'GET', path: '/pets' })
        assert.deepEqual(pets.ops.create?.target, { kind: 'http', method: 'POST', path: '/pets' })
        assert.deepEqual(pets.ops.get?.target, { kind: 'http', method: 'GET', path: '/pets/{petId}' })
        assert.deepEqual(pets.ops.update?.target, { kind: 'http', method: 'PATCH', path: '/pets/{petId}' })
        assert.deepEqual(pets.ops.delete?.target, { kind: 'http', method: 'DELETE', path: '/pets/{petId}' })
    })

    it('resultPath / pagination / paramIn / idField 推断', () => {
        const pets = findSpec(specs, 'Pets')
        assert.equal(pets.ops.list?.resultPath, 'data.items')
        assert.deepEqual(pets.ops.list?.pagination, { style: 'page', pageParam: 'page', sizeParam: 'pageSize' })
        assert.deepEqual(pets.ops.list?.paramIn, { page: 'query', pageSize: 'query', status: 'query' })
        assert.equal(pets.ops.get?.resultPath, 'data')
        assert.deepEqual(pets.ops.get?.paramIn, { petId: 'path' })
        assert.equal(pets.ops.get?.idField, 'id')
        assert.equal(pets.primaryKey, 'id')
    })

    it('顶层数组响应的 resultPath 为空串（表示「就是根部」）', () => {
        const owners = findSpec(specs, 'Owners')
        assert.deepEqual(Object.keys(owners.ops), ['list'])
        assert.equal(owners.ops.list?.resultPath, '')
        assert.deepEqual(fieldNames(owners), ['name', 'email'])
    })

    it('血缘：kind / ref / version / hash', () => {
        const pets = findSpec(specs, 'Pets')
        assert.equal(pets.source.kind, 'openapi')
        assert.equal(pets.source.ref, 'petstore/pets')
        assert.equal(pets.source.version, '3.0.3')
        assert.match(pets.source.hash ?? '', /^[0-9a-z]+$/)
    })

    it('指纹与键序无关，内容变化则改变', () => {
        assert.equal(fingerprint({ a: 1, b: [2, 3] }), fingerprint({ b: [2, 3], a: 1 }))
        assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 2 }))
    })

    it('include 过滤与 methodFilter 生效', () => {
        const onlyOwners = deriveFromOpenApiDocument(doc, { serverId: 'petstore', include: ['/owners'] })
        assert.deepEqual(onlyOwners.map((spec) => spec.title), ['Owners'])

        const readOnlyDoc = deriveFromOpenApiDocument(doc, { serverId: 'petstore', methodFilter: ['get'] })
        const pets = findSpec(readOnlyDoc, 'Pets')
        assert.deepEqual(Object.keys(pets.ops).sort(), ['get', 'list'], '写操作应被 methodFilter 挡掉')
    })

    it('告警覆盖空 schema 与 deprecated，且不抛错', () => {
        const codes = result.warnings.map((warning) => warning.code)
        assert.ok(codes.includes('empty-schema'), '无 content 的 /health 应记 empty-schema')
        assert.ok(codes.includes('skipped-path'), 'deprecated 的 /legacy 应记 skipped-path')
    })

    it('空文档不抛错，返回空数组 + no-paths 告警', () => {
        const empty = deriveFromOpenApiDocumentDetailed({ openapi: '3.0.0', paths: {} })
        assert.deepEqual(empty.specs, [])
        assert.deepEqual(empty.warnings.map((warning) => warning.code), ['no-paths'])
    })

    it('id 片段做文件名安全化（Windows 可用）', () => {
        assert.equal(sanitizeIdPart('https://api.pets.dev/v1'), 'https_api.pets.dev_v1')
        assert.equal(resourceIdOf('openapi', 'https://api.pets.dev/v1', '/pets/{petId}'), 'openapi:https_api.pets.dev_v1_pets_petId')
        assert.equal(resourceIdOf('openapi', 'petstore', '/pets'), 'openapi:petstore_pets')
    })

    it('POST + 写动词末段：delete/update 不再被当成新增，也不因无响应字段被整条丢掉', () => {
        // 现场形状（永逊MES）：删除/修改都是 POST，末段是动词；删除接口没有响应体。
        const doc: OpenApiDocument = {
            openapi: '3.0.0',
            info: { title: 'rpc' },
            servers: [{ url: '/api' }],
            paths: {
                '/archive/company/getlist': {
                    get: {
                        responses: {
                            200: {
                                content: {
                                    'application/json': {
                                        schema: {
                                            type: 'object',
                                            properties: {
                                                data: {
                                                    type: 'object',
                                                    properties: {
                                                        items: {
                                                            type: 'array',
                                                            items: {
                                                                type: 'object',
                                                                properties: {
                                                                    id: { type: 'string' },
                                                                    company_name: { type: 'string' },
                                                                },
                                                            },
                                                        },
                                                    },
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                '/archive/company/delete/{deleteId}': {
                    post: {
                        parameters: [{ name: 'deleteId', in: 'path', required: true, schema: { type: 'string' } }],
                        responses: { 200: { description: 'ok' } },
                    },
                },
                '/archive/company/update': {
                    post: {
                        requestBody: {
                            content: {
                                'application/json': {
                                    schema: {
                                        type: 'object',
                                        properties: { id: { type: 'string' }, company_name: { type: 'string' } },
                                    },
                                },
                            },
                        },
                        responses: { 200: { description: 'ok' } },
                    },
                },
            },
        }

        const specs = deriveFromOpenApiDocument(doc, { serverId: 'mes' })
        assert.equal(specs.length, 3, '三个族都应保留（删除族不再被 empty-schema 跳过）')

        const del = specs.find((spec) => spec.ops.delete !== undefined)
        assert.ok(del !== undefined, '必须产出 delete op —— 否则就是「录到了删除接口却没有删除能力」')
        const target = del.ops.delete?.target as { kind: 'http'; method: string; path: string }
        assert.equal(target.method, 'POST')
        assert.equal(target.path, '/archive/company/delete/{deleteId}')
        assert.deepEqual(del.ops.delete?.paramIn, { deleteId: 'path' })
        assert.equal(del.fields.length, 1, '只取接口声明的路径参数，不编造字段')
        assert.equal(del.fields[0].name, 'deleteId')

        const upd = specs.find((spec) => spec.ops.update !== undefined)
        assert.ok(upd !== undefined, 'update 末段的 POST 应改判为 update，而不是 create')
        assert.equal((upd.ops.update?.target as { method: string }).method, 'POST')

        // 标题取父段，不把动作当资源名
        assert.equal(del.title, 'Company')
        assert.equal(upd.title, 'Company')
    })

    it('裸写类族（无响应字段、无任何参数）不再被丢弃：生成最小标识字段', () => {
        // 2026-11-23 用户口径：只要录制到了写接口，就必须有对应工具。
        // 极端形态 = 没有响应 schema、没有路径参数、没有 query、没有 body。
        // 以前 return null ⇒ 部署清单里 0 个 delete，页面上根本点不到删除。
        // 注意末段必须是**精确动词**（`remove` / `delete`），`removeBare` 这种不会命中动词表，
        // 会按"非 item POST ⇒ create"处理 —— 那是另一个话题（语义识别），不影响"不丢能力"。
        const doc: OpenApiDocument = {
            openapi: '3.0.0',
            info: { title: 'bare' },
            paths: {
                '/archive/company/remove': {
                    post: { responses: { 200: { description: 'ok' } } },
                },
            },
        }
        const detail = deriveFromOpenApiDocumentDetailed(doc, { serverId: 'bare' })
        assert.equal(detail.specs.length, 1, '裸写类族必须保留（否则"录到了却没有工具"）')
        const spec = detail.specs[0]
        assert.deepEqual(Object.keys(spec.ops), ['delete'])
        assert.equal(spec.fields.length, 1, '至少要有标识列，否则表格/表单无法渲染')
        assert.equal(spec.fields[0].name, 'id')
        assert.equal(spec.primaryKey, 'id')
        assert.ok(
            detail.warnings.some((w) => w.code === 'empty-schema' && w.at === '/archive/company/remove' && w.message.includes('最小标识字段')),
            '必须留警告：这是猜出来的最小契约，不是真实字段',
        )
    })

    it('纯读族没有字段时仍跳过；getbyid 归 get 而非 list（不抢列表接口的基准位）', () => {
        const doc: OpenApiDocument = {
            openapi: '3.0.0',
            info: { title: 'rpc' },
            paths: {
                '/archive/company/getlist': {
                    get: { responses: { 200: { content: { 'application/json': { schema: { type: 'object', properties: { data: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } } } } } } } } } } },
                },
                '/archive/company/getbyid': {
                    get: { parameters: [{ name: 'id', in: 'query', schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } },
                },
                '/archive/group/getlist': {
                    get: { parameters: [{ name: 'mes_flag', in: 'query', schema: { type: 'integer' } }], responses: { 200: { description: 'ok' } } },
                },
            },
        }
        const detail = deriveFromOpenApiDocumentDetailed(doc, { serverId: 'mes' })
        const company = detail.specs.filter((spec) => spec.id.includes('company'))
        // 只有 getlist 这一族成立；getbyid 没有响应 schema 且没有写能力 ⇒ 按读族旧口径跳过，
        // 不会因为它"看起来像 list"而抢掉基准位。
        assert.equal(company.length, 1)
        assert.deepEqual(Object.keys(company[0].ops), ['list'])
        assert.equal((company[0].ops.list?.target as { path: string }).path, '/archive/company/getlist')
        assert.ok(!detail.specs.some((spec) => spec.id.includes('getbyid')), 'getbyid 不应自成资源')

        // 纯读族（group/getlist）没有响应字段 ⇒ 仍跳过，不生成只有参数列的空壳表
        assert.ok(!detail.specs.some((spec) => spec.id.includes('group')))
        assert.ok(detail.warnings.some((w) => w.code === 'empty-schema' && w.at === '/archive/group/getlist'))
    })
})

// ──────────────────────────────────────────────────────────── 4. compose

describe('compose：ResourceSpec + ViewConfig → ResolvedView', () => {
    const pets = findSpec(deriveFromOpenApiDocument(petStoreDoc(), { serverId: 'petstore' }), 'Pets')

    it('默认值已填满，能力表按 ops 推导', () => {
        const view = compose(pets)
        assert.deepEqual(view.capabilities, {
            list: true,
            get: true,
            create: true,
            update: true,
            delete: true,
            export: false,
            import: false,
        })
        assert.equal(view.list?.pageSize, 20)
        assert.deepEqual(view.list?.pageSizeOptions, [10, 20, 50, 100])
        assert.equal(view.list?.rowKey, 'id')
        assert.equal(view.texts.empty, '暂无数据')
        assert.equal(view.texts.createTitle, '新建Pets')
        assert.ok(view.list && view.form && view.detail, '三种视图都应存在')
    })

    it('默认列：跳过 writeOnly 与复杂结构，顺序即 spec 顺序', () => {
        const view = compose(pets)
        const columns = view.list?.columns ?? []
        assert.deepEqual(columns.map((column) => column.spec.name), ['id', 'name', 'status', 'createdAt', 'price', 'tags', 'ownerId'])
        const byName = new Map(columns.map((column) => [column.spec.name, column]))
        assert.equal(byName.get('status')?.renderer, 'tag')
        assert.equal(byName.get('createdAt')?.renderer, 'date')
        assert.equal(byName.get('price')?.renderer, 'number')
        assert.equal(byName.get('name')?.emptyText, '-')
        assert.equal(byName.get('id')?.sortable, true)
    })

    it('默认行操作按能力生成；导出导入默认关', () => {
        const view = compose(pets)
        assert.deepEqual(view.list?.rowActions.map((action) => action.id), ['view', 'edit', 'delete'])
        assert.equal(view.list?.selectable, false)
        assert.deepEqual(view.list?.batchActions, [])
    })

    it('表单：readOnly 字段不再 required，writeOnly 字段给密码框', () => {
        const view = compose(pets)
        const fields = view.form?.groups[0].fields ?? []
        const byName = new Map(fields.map((item) => [item.name, item]))
        assert.equal(byName.get('id')?.readOnly, true)
        assert.equal(byName.get('id')?.required, false)
        assert.equal(byName.get('name')?.required, true)
        assert.equal(byName.get('secret')?.widget, 'password')
        assert.equal(byName.get('owner')?.widget, 'subform')
        assert.equal(view.form?.columns, 1)
    })

    it('详情：writeOnly 不出现在详情，字段一律 readonly', () => {
        const view = compose(pets)
        const fields = view.detail?.sections[0].fields ?? []
        assert.ok(!fields.some((item) => item.name === 'secret'))
        assert.ok(fields.every((item) => item.readOnly))
    })

    it('ViewConfig 覆盖：列 / 分页 / 分组 / 文案 / 能力闸门', () => {
        const config: ViewConfig = {
            resourceId: pets.id,
            capabilities: { delete: false },
            list: {
                columns: [
                    { field: 'name', width: 200, renderer: 'link', fixed: 'left' },
                    { field: 'ghost' },
                ],
                pageSize: 50,
                selectable: true,
            },
            form: {
                groups: [{ title: '基本信息', fields: ['name', 'status'] }],
                overrides: { name: { widget: 'textarea', placeholder: '请输入名称' } },
            },
            detail: { mask: { ownerId: 'id' } },
            texts: { empty: '空空如也' },
        }
        const { view, warnings } = composeWithDiagnostics(pets, config)

        assert.equal(view.capabilities.delete, false)
        assert.deepEqual(view.list?.columns.map((column) => column.spec.name), ['name'])
        assert.equal(view.list?.columns[0].width, 200)
        assert.equal(view.list?.columns[0].renderer, 'link')
        assert.equal(view.list?.columns[0].fixed, 'left')
        assert.equal(view.list?.pageSize, 50)
        assert.deepEqual(view.list?.rowActions.map((action) => action.id), ['view', 'edit'])
        assert.equal(view.list?.selectable, true)
        assert.deepEqual(view.list?.batchActions, [], 'delete 被关掉后不该有批量删除')

        assert.deepEqual(view.form?.groups.map((group) => group.title), ['基本信息'])
        assert.deepEqual(view.form?.groups[0].fields.map((item) => item.name), ['name', 'status'])
        const name = view.form?.groups[0].fields[0]
        assert.equal(name?.widget, 'textarea')
        assert.equal(name?.placeholder, '请输入名称')

        assert.deepEqual(view.detail?.mask, { ownerId: 'id' })
        assert.equal(view.texts.empty, '空空如也')
        assert.equal(view.texts.createTitle, '新建Pets', '未覆盖的文案走默认')

        const messages = warnings.map((warning) => `${warning.code}:${warning.message}`)
        assert.ok(messages.some((item) => item.startsWith('unknown-column:') && item.includes('ghost')))
    })

    it('未知字段引用只告警不崩，输出仍可用', () => {
        const { view, warnings } = composeWithDiagnostics(pets, {
            resourceId: pets.id,
            list: { columns: [{ field: 'name' }], searchable: ['name', 'nope'] },
            form: { order: ['name'], overrides: { nope: { widget: 'text' } } },
            detail: { sections: [{ title: 'S', fields: ['name', 'nope'] }] },
        })
        assert.equal(view.list?.columns.length, 1)
        assert.deepEqual(view.list?.searchable.map((item) => item.name), ['name'])
        assert.deepEqual(view.detail?.sections[0].fields.map((item) => item.name), ['name'])
        const codes = warnings.map((warning) => warning.code).sort()
        assert.deepEqual(codes, ['unknown-field', 'unknown-field', 'unknown-override'])
    })

    it('缺 ops 就不出对应视图', () => {
        const listOnly: ResourceSpec = {
            id: 'manual:readonly',
            title: '只读资源',
            fields: [field('id'), field('name')],
            ops: {},
            source: { kind: 'manual', ref: 'test' },
        }
        const view = compose(listOnly)
        assert.equal(view.list, undefined)
        assert.equal(view.form, undefined)
        assert.equal(view.detail, undefined)
    })

    it('显式配了 detail 就出详情页（可复用列表行数据，无需 ops.get）', () => {
        const listOnly: ResourceSpec = {
            id: 'manual:listonly',
            title: '仅列表',
            fields: [field('id'), field('name')],
            ops: { list: { target: { kind: 'http', method: 'GET', path: '/x' } } },
            source: { kind: 'manual', ref: 'test' },
        }
        const view = compose(listOnly, { resourceId: listOnly.id, detail: { mask: {} } })
        assert.ok(view.detail, '配了 detail 就应有详情视图')
        assert.equal(view.list?.selectable, false)
    })

    /**
     * ★ 回归：新建 / 编辑字段集必须分开。
     * 现场问题（2026-11-19）：公司资源的「新建」弹窗把编辑才该有的 7 个字段
     * （company_name、company_description、create_user、create_time、modify_user、modify_time、id）
     * 全画了出来，且全部带必填星号。根因是 `form.order` 只排序不裁剪，
     * 而契约里 `/add` 与 `/update` 收的字段本来就是两套。
     */
    it('新建 / 编辑各按自己的字段集渲染（order 只排序，白名单才裁剪）', () => {
        const company: ResourceSpec = {
            id: 'api/archive/company',
            title: '公司A',
            fields: [
                field('id'),
                field('company_name', { required: true }),
                field('company_description', { required: true }),
                field('create_user'),
                field('create_time'),
                field('modify_user'),
                field('modify_time'),
            ],
            ops: {
                create: { target: { kind: 'http', method: 'POST', path: '/api/archive/company/add' } },
                update: { target: { kind: 'http', method: 'POST', path: '/api/archive/company/update' } },
                list: { target: { kind: 'http', method: 'GET', path: '/api/archive/company/getlist' } },
            },
            source: { kind: 'manual', ref: 'test' },
        }

        // 只有 order（旧口径）：7 个字段照旧全出来 —— 这正是 bug 的样子
        const legacyView = compose(company, { resourceId: company.id, form: { order: ['company_name', 'company_description'] } })
        assert.equal(legacyView.form?.groups[0].fields.length, 7, 'order 不裁剪，字段全集仍在')

        const view = compose(company, {
            resourceId: company.id,
            form: {
                order: ['company_name', 'company_description'],
                createFields: ['company_name', 'company_description'],
                editFields: ['id', 'company_name', 'company_description', 'create_user', 'create_time', 'modify_user', 'modify_time'],
            },
        })

        assert.deepEqual(view.form?.createGroups?.[0].fields.map((item) => item.name), [
            'company_name',
            'company_description',
        ])
        assert.deepEqual(view.form?.editGroups?.[0].fields.map((item) => item.name), [
            'id',
            'company_name',
            'company_description',
            'create_user',
            'create_time',
            'modify_user',
            'modify_time',
        ])
        // 兜底 groups 仍是全集（没配分模式字段集的资源行为不变）
        assert.equal(view.form?.groups[0].fields.length, 7)

        const createModel = dasepCommon.buildFormView(view, 'create')
        const editModel = dasepCommon.buildFormView(view, 'edit', { company_name: 'A' }, { recordId: 7 })
        assert.deepEqual(createModel.groups[0].fields.map((item) => item.name), ['company_name', 'company_description'])
        assert.deepEqual(editModel.groups[0].fields.map((item) => item.name), [
            'id',
            'company_name',
            'company_description',
            'create_user',
            'create_time',
            'modify_user',
            'modify_time',
        ])
        assert.equal(createModel.title, '新建公司A')
    })
})

// ──────────────────────────────────────────────────────────── 5. 端到端

describe('端到端：OpenAPI → ResourceSpec → ResolvedView', () => {
    it('产物是纯 JSON，可 stringify 往返', () => {
        const specs = deriveFromOpenApiDocument(petStoreDoc(), { serverId: 'petstore' })
        for (const spec of specs) {
            const view = compose(spec, {
                resourceId: spec.id,
                list: { columns: [{ field: spec.fields[0].name, width: 120 }] },
                form: { columns: 2 },
            })
            assert.deepEqual(JSON.parse(JSON.stringify(view)), view, `${spec.title} 的 ResolvedView 不是纯 JSON`)
        }
    })

    it('不改动传入的 spec 与 config', () => {
        const specs = deriveFromOpenApiDocument(petStoreDoc(), { serverId: 'petstore' })
        const spec = specs[0]
        const before = JSON.stringify(spec)
        const config: ViewConfig = { resourceId: spec.id, list: { pageSize: 5 } }
        const configBefore = JSON.stringify(config)
        compose(spec, config)
        assert.equal(JSON.stringify(spec), before)
        assert.equal(JSON.stringify(config), configBefore)
    })
})
