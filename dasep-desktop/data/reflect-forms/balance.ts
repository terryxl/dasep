/**
 * 全域数映 · 用友 ERP / 总账 / **科目余额表** —— mock 件。
 *
 * 对应 `data/reflect.ts` 里 `yonyou-gl-2`。
 *
 * 与「凭证管理」刻意做成**两种权限形态**：这是一张**只读 + 可编辑需审核**的报表 ——
 * OpenAPI 只有 `GET`（列表 + 单条），**目录侧的能力只有 `list` / `get` / `update`**
 * （见 `data/permission-catalog.ts#SYSTEM_SEEDS`）：`list` / `get` 直接放行；
 * `update` 是写类 ⇒ 自动落 risk='high' ⇒ r5（L4 高危写 approve）命中 ⇒ **可操作但需审核**
 * （聊天窗口发起修改 → 建单挂起，页面出现「编辑」按钮）；导出能力未配置（「不可下载」=
 * 无授权 → 闸门直接拒绝）。授权侧另有 `org` 字段不可见（`fieldPolicy`）。
 * 行多选与批量动作走平台通用默认（见 `index.ts`）。
 */

import type { OpenApiDocument } from 'dasep-common/schema'
import type { RfFormFixture } from './types.ts'

// ──────────────────────────────────────────────────────────── mock OpenAPI

const openapi: OpenApiDocument = {
    openapi: '3.0.3',
    info: { title: '用友 ERP · 科目余额表', version: '1.0.0' },
    servers: [{ url: 'https://erp.example.com/api/gl' }],
    paths: {
        '/subject-balances': {
            get: {
                tags: ['科目余额表'],
                summary: '查询科目余额表',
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
                                                items: {
                                                    type: 'array',
                                                    items: { $ref: '#/components/schemas/SubjectBalance' },
                                                },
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
        },
        '/subject-balances/{id}': {
            get: {
                tags: ['科目余额表'],
                summary: '查询单个科目余额',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': {
                        content: {
                            'application/json': { schema: { $ref: '#/components/schemas/SubjectBalance' } },
                        },
                    },
                },
            },
            // 本表**唯一**的写操作：只改级次。其余字段由总账记账自动生成，契约里就是
            // `readOnly`（⇒ 即便有 `update` 能力也改不动，见 `data/table-query.ts#updateRow`
            // 的 `field_readonly` 判据）。云端真实接口同形状（PATCH 语义用 PUT 表达，只带一个字段）。
            put: {
                tags: ['科目余额表'],
                summary: '修改科目级次',
                description: '只允许修改 level（级次 1–5），其余字段只读。',
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                properties: {
                                    level: { type: 'integer', minimum: 1, maximum: 5, title: '级次' },
                                },
                                required: ['level'],
                            },
                        },
                    },
                },
                responses: {
                    '200': {
                        content: {
                            'application/json': { schema: { $ref: '#/components/schemas/SubjectBalance' } },
                        },
                    },
                },
            },
        },
    },
    components: {
        schemas: {
            SubjectBalance: {
                type: 'object',
                properties: {
                    id: { type: 'string', readOnly: true, title: '科目编码' },
                    subjectName: { type: 'string', readOnly: true, title: '科目名称' },
                    level: {
                        type: 'integer',
                        title: '级次',
                        minimum: 1,
                        maximum: 5,
                        description: '科目级次（1–5），本表唯一可维护字段',
                    },
                    direction: {
                        type: 'string',
                        readOnly: true,
                        title: '余额方向',
                        enum: ['借', '贷'],
                        'x-enum-labels': ['借方', '贷方'],
                    },
                    currency: {
                        type: 'string',
                        readOnly: true,
                        title: '币种',
                        enum: ['CNY', 'USD'],
                        'x-enum-labels': ['人民币', '美元'],
                    },
                    beginDebit: { type: 'number', readOnly: true, title: '期初借方' },
                    beginCredit: { type: 'number', readOnly: true, title: '期初贷方' },
                    currentDebit: { type: 'number', readOnly: true, title: '本期借方' },
                    currentCredit: { type: 'number', readOnly: true, title: '本期贷方' },
                    endDebit: { type: 'number', readOnly: true, title: '期末借方' },
                    endCredit: { type: 'number', readOnly: true, title: '期末贷方' },
                    org: { type: 'string', readOnly: true, title: '核算组织', description: '服务端注入，不外露' },
                },
            },
        },
    },
}

// ──────────────────────────────────────────────────────────── 假数据

const rows: Readonly<Record<string, unknown>>[] = [
    { id: '1001', subjectName: '库存现金', level: 1, direction: '借', currency: 'CNY', beginDebit: 18600, beginCredit: 0, currentDebit: 42000, currentCredit: 38600, endDebit: 22000, endCredit: 0, org: '总部' },
    { id: '1002', subjectName: '银行存款', level: 1, direction: '借', currency: 'CNY', beginDebit: 2480000, beginCredit: 0, currentDebit: 620000, currentCredit: 415000, endDebit: 2685000, endCredit: 0, org: '总部' },
    { id: '1122', subjectName: '应收账款', level: 1, direction: '借', currency: 'CNY', beginDebit: 860000, beginCredit: 0, currentDebit: 340000, currentCredit: 298000, endDebit: 902000, endCredit: 0, org: '总部' },
    { id: '1221', subjectName: '其他应收款', level: 1, direction: '借', currency: 'CNY', beginDebit: 64000, beginCredit: 0, currentDebit: 12000, currentCredit: 30000, endDebit: 46000, endCredit: 0, org: '总部' },
    { id: '1403', subjectName: '原材料', level: 1, direction: '借', currency: 'CNY', beginDebit: 420000, beginCredit: 0, currentDebit: 216000, currentCredit: 148000, endDebit: 488000, endCredit: 0, org: '总部' },
    { id: '1601', subjectName: '固定资产', level: 1, direction: '借', currency: 'CNY', beginDebit: 3260000, beginCredit: 0, currentDebit: 88000, currentCredit: 0, endDebit: 3348000, endCredit: 0, org: '总部' },
    { id: '1602', subjectName: '累计折旧', level: 1, direction: '贷', currency: 'CNY', beginDebit: 0, beginCredit: 742000, currentDebit: 0, currentCredit: 9600, endDebit: 0, endCredit: 751600, org: '总部' },
    { id: '2202', subjectName: '应付账款', level: 1, direction: '贷', currency: 'CNY', beginDebit: 0, beginCredit: 620000, currentDebit: 86000, currentCredit: 128000, endDebit: 0, endCredit: 662000, org: '总部' },
    { id: '2211', subjectName: '应付职工薪酬', level: 1, direction: '贷', currency: 'CNY', beginDebit: 0, beginCredit: 0, currentDebit: 258000, currentCredit: 258000, endDebit: 0, endCredit: 0, org: '总部' },
    { id: '2221', subjectName: '应交税费', level: 1, direction: '贷', currency: 'CNY', beginDebit: 0, beginCredit: 86000, currentDebit: 34800, currentCredit: 72000, endDebit: 0, endCredit: 123200, org: '总部' },
    { id: '4001', subjectName: '实收资本', level: 1, direction: '贷', currency: 'CNY', beginDebit: 0, beginCredit: 3000000, currentDebit: 0, currentCredit: 0, endDebit: 0, endCredit: 3000000, org: '总部' },
    { id: '4103', subjectName: '本年利润', level: 1, direction: '贷', currency: 'CNY', beginDebit: 0, beginCredit: 318000, currentDebit: 0, currentCredit: 402000, endDebit: 0, endCredit: 720000, org: '总部' },
    { id: '6001', subjectName: '主营业务收入', level: 1, direction: '贷', currency: 'CNY', beginDebit: 0, beginCredit: 0, currentDebit: 0, currentCredit: 98000, endDebit: 0, endCredit: 98000, org: '总部' },
    { id: '6401', subjectName: '主营业务成本', level: 1, direction: '借', currency: 'CNY', beginDebit: 0, beginCredit: 0, currentDebit: 210000, currentCredit: 0, endDebit: 210000, endCredit: 0, org: '总部' },
    { id: '6602', subjectName: '管理费用', level: 1, direction: '借', currency: 'CNY', beginDebit: 0, beginCredit: 0, currentDebit: 3400, currentCredit: 0, endDebit: 3400, endCredit: 0, org: '总部' },
    { id: '6701', subjectName: '信用减值损失', level: 1, direction: '借', currency: 'CNY', beginDebit: 0, beginCredit: 0, currentDebit: 15000, currentCredit: 0, endDebit: 15000, endCredit: 0, org: '总部' },
]

// ──────────────────────────────────────────────────────────── 组装

export const BALANCE_FIXTURE: RfFormFixture = {
    businessId: 'yonyou-gl-2',
    openapi,
    layout: {
        list: {
            columns: [
                { field: 'id', width: 110 },
                { field: 'subjectName', minWidth: 160 },
                { field: 'level', align: 'center', width: 70 },
                {
                    field: 'direction',
                    renderer: 'tag',
                    width: 90,
                    props: { tones: { 借: 'blue', 贷: 'violet' } },
                },
                { field: 'currency', renderer: 'tag', width: 90 },
                { field: 'beginDebit', align: 'right', format: 'currency:CNY', width: 130 },
                { field: 'beginCredit', align: 'right', format: 'currency:CNY', width: 130 },
                { field: 'currentDebit', align: 'right', format: 'currency:CNY', width: 130 },
                { field: 'currentCredit', align: 'right', format: 'currency:CNY', width: 130 },
                { field: 'endDebit', align: 'right', format: 'currency:CNY', width: 130 },
                { field: 'endCredit', align: 'right', format: 'currency:CNY', width: 130 },
            ],
            searchable: ['subjectName', 'id'],
            filters: [{ field: 'direction' }, { field: 'level' }, { field: 'currency' }],
            pageSize: 10,
            pageSizeOptions: [10, 20, 50],
            defaultSort: { field: 'id', dir: 'asc' },
        },
        detail: {
            sections: [
                { title: '科目', fields: ['id', 'subjectName', 'level', 'direction', 'currency'] },
                { title: '期初余额', fields: ['beginDebit', 'beginCredit'] },
                { title: '本期发生', fields: ['currentDebit', 'currentCredit'] },
                { title: '期末余额', fields: ['endDebit', 'endCredit'] },
            ],
        },
        texts: {},
    },
    rows,
}
