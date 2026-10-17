/**
 * 全域数映 · 用友 ERP / 固定资产 / **资产卡片** —— mock 件。
 *
 * 对应 `data/reflect.ts` 里 `yonyou-fa-1`（entity `asset-card`）。
 *
 * 能力 = `list` / `get` / `create` / `update`（见 `data/permission-catalog.ts#SYSTEM_SEEDS`）：
 * `list` / `get` 直接放行出列表页；`create` / `update` 是写类 ⇒ 自动落 risk='high'
 * ⇒ r5（L4 高危写 approve）命中 ⇒ 新建 / 编辑保存走审核（页面只出按钮与提示，
 * 拦截在执行闸门）。导出 / 删除能力未配置 ⇒ 工具栏不出现对应按钮。
 * 行多选与批量动作走平台通用默认（见 `index.ts`）。
 */

import type { OpenApiDocument } from 'dasep-common/schema'
import type { RfFormFixture } from './types.ts'

// ──────────────────────────────────────────────────────────── mock OpenAPI

const openapi: OpenApiDocument = {
    openapi: '3.0.3',
    info: { title: '用友 ERP · 资产卡片', version: '1.0.0' },
    servers: [{ url: 'https://erp.example.com/api/fa' }],
    paths: {
        '/asset-cards': {
            get: {
                tags: ['资产卡片'],
                summary: '分页查询资产卡片',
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
                                                items: { type: 'array', items: { $ref: '#/components/schemas/AssetCard' } },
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
                tags: ['资产卡片'],
                summary: '新增资产卡片',
                requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/AssetCardCreate' } } } },
                responses: { '201': { description: 'created' } },
            },
        },
        '/asset-cards/{cardId}': {
            get: {
                tags: ['资产卡片'],
                summary: '查询单张资产卡片',
                parameters: [{ name: 'cardId', in: 'path', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/AssetCard' } } } },
                },
            },
            put: {
                tags: ['资产卡片'],
                summary: '修改资产卡片',
                parameters: [{ name: 'cardId', in: 'path', required: true, schema: { type: 'string' } }],
                requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/AssetCardCreate' } } } },
                responses: { '200': { description: 'ok' } },
            },
        },
    },
    components: {
        schemas: {
            AssetCard: {
                type: 'object',
                required: ['assetName', 'category', 'department', 'acquiredDate', 'originValue', 'status'],
                properties: {
                    id: { type: 'string', readOnly: true, title: '卡片编号' },
                    assetName: { type: 'string', title: '资产名称', maxLength: 60 },
                    category: {
                        type: 'string',
                        title: '资产类别',
                        enum: ['electronic', 'furniture', 'vehicle', 'machine'],
                        'x-enum-labels': ['电子设备', '办公家具', '运输工具', '机器设备'],
                    },
                    model: { type: 'string', title: '规格型号', maxLength: 80 },
                    department: {
                        type: 'string',
                        title: '使用部门',
                        enum: ['finance', 'admin', 'rd', 'sales'],
                        'x-enum-labels': ['财务部', '行政部', '研发部', '销售部'],
                    },
                    location: { type: 'string', title: '存放地点', maxLength: 80 },
                    acquiredDate: { type: 'string', format: 'date', title: '取得日期' },
                    originValue: { type: 'number', title: '资产原值', minimum: 0 },
                    accDepreciation: { type: 'number', title: '累计折旧', minimum: 0 },
                    netValue: { type: 'number', readOnly: true, title: '资产净值', description: '原值 − 累计折旧，由系统计算' },
                    status: {
                        type: 'string',
                        title: '使用状态',
                        enum: ['in-use', 'idle', 'repair', 'disposed'],
                        'x-enum-labels': ['在用', '闲置', '维修中', '已处置'],
                    },
                    keeper: { type: 'string', title: '保管人', maxLength: 30 },
                    remark: { type: 'string', title: '备注', maxLength: 300 },
                },
            },
            AssetCardCreate: {
                allOf: [{ $ref: '#/components/schemas/AssetCard' }],
            },
        },
    },
}

// ──────────────────────────────────────────────────────────── 假数据

const rows: Readonly<Record<string, unknown>>[] = [
    { id: 'ZC20240001', assetName: 'ThinkPad T14 笔记本', category: 'electronic', model: 'ThinkPad T14 Gen4', department: 'finance', location: '总部 3F-301', acquiredDate: '2024-03-15', originValue: 12800, accDepreciation: 6400, netValue: 6400, status: 'in-use', keeper: '陈伟', remark: '' },
    { id: 'ZC20240002', assetName: '戴尔 OptiPlex 台式机', category: 'electronic', model: 'OptiPlex 7010MT', department: 'admin', location: '总部 2F-205', acquiredDate: '2024-05-20', originValue: 6800, accDepreciation: 3400, netValue: 3400, status: 'in-use', keeper: '刘洋', remark: '' },
    { id: 'ZC20240003', assetName: '惠普激光打印机', category: 'electronic', model: 'LaserJet M405dn', department: 'finance', location: '总部 3F-财务室', acquiredDate: '2024-06-01', originValue: 4200, accDepreciation: 2800, netValue: 1400, status: 'repair', keeper: '李娜', remark: '进纸器卡纸，报修中' },
    { id: 'ZC20240004', assetName: '办公桌椅（套装）', category: 'furniture', model: '标准工位 A 型', department: 'sales', location: '总部 5F-销售区', acquiredDate: '2024-01-10', originValue: 3600, accDepreciation: 2100, netValue: 1500, status: 'in-use', keeper: '王强', remark: '' },
    { id: 'ZC20250001', assetName: '会议一体机 86 寸', category: 'electronic', model: 'MAXHUB V6 86"', department: 'admin', location: '总部 4F-大会议室', acquiredDate: '2025-02-18', originValue: 26800, accDepreciation: 5360, netValue: 21440, status: 'in-use', keeper: '刘洋', remark: '' },
    { id: 'ZC20250002', assetName: '研发服务器', category: 'machine', model: 'Dell R750', department: 'rd', location: '机房 A-12', acquiredDate: '2025-03-30', originValue: 96000, accDepreciation: 19200, netValue: 76800, status: 'in-use', keeper: '张伟', remark: '测试环境' },
    { id: 'ZC20250003', assetName: '网络交换机 48 口', category: 'machine', model: 'H3C S5130S-48P', department: 'rd', location: '机房 A-03', acquiredDate: '2025-04-12', originValue: 18500, accDepreciation: 3700, netValue: 14800, status: 'in-use', keeper: '张伟', remark: '' },
    { id: 'ZC20250004', assetName: '投影仪', category: 'electronic', model: 'Epson CB-FH52', department: 'sales', location: '总部 5F-培训室', acquiredDate: '2025-06-05', originValue: 7600, accDepreciation: 2280, netValue: 5320, status: 'in-use', keeper: '王强', remark: '' },
    { id: 'ZC20250005', assetName: '文件柜（钢制）', category: 'furniture', model: '五节柜 2000×900', department: 'finance', location: '总部 3F-档案室', acquiredDate: '2025-07-22', originValue: 2400, accDepreciation: 480, netValue: 1920, status: 'in-use', keeper: '李娜', remark: '' },
    { id: 'ZC20260001', assetName: '笔记本（新员工标配）', category: 'electronic', model: 'ThinkPad E16', department: 'rd', location: '总部 6F-研发区', acquiredDate: '2026-01-08', originValue: 7800, accDepreciation: 780, netValue: 7020, status: 'in-use', keeper: '赵敏', remark: '入职配发' },
    { id: 'ZC20260002', assetName: '皮带输送机', category: 'machine', model: 'DTII-650', department: 'rd', location: '实验车间 B-01', acquiredDate: '2026-02-14', originValue: 46000, accDepreciation: 1533, netValue: 44467, status: 'idle', keeper: '张伟', remark: '项目结束后闲置' },
    { id: 'ZC20260003', assetName: '商务用车（帕萨特）', category: 'vehicle', model: '330TSI 精英版', department: 'sales', location: '总部地下车库-08', acquiredDate: '2026-03-02', originValue: 198000, accDepreciation: 8250, netValue: 189750, status: 'in-use', keeper: '王强', remark: '客户拜访用车' },
    { id: 'ZC20260004', assetName: '碎纸机', category: 'electronic', model: '得力 9939', department: 'admin', location: '总部 2F-前台', acquiredDate: '2026-04-20', originValue: 1500, accDepreciation: 125, netValue: 1375, status: 'in-use', keeper: '刘洋', remark: '' },
    { id: 'ZC20220001', assetName: '旧款投影仪', category: 'electronic', model: 'Epson CB-X05', department: 'admin', location: '仓库 C-02', acquiredDate: '2022-09-01', originValue: 4600, accDepreciation: 4370, netValue: 230, status: 'disposed', keeper: '刘洋', remark: '2026-06 走报废流程' },
]

// ──────────────────────────────────────────────────────────── 组装

export const ASSET_CARD_FIXTURE: RfFormFixture = {
    businessId: 'yonyou-fa-1',
    openapi,
    layout: {
        list: {
            columns: [
                { field: 'id', width: 120 },
                { field: 'assetName', minWidth: 180 },
                {
                    field: 'category',
                    renderer: 'tag',
                    width: 100,
                    props: { tones: { electronic: 'blue', furniture: 'amber', vehicle: 'violet', machine: 'green' } },
                },
                { field: 'model', minWidth: 150 },
                {
                    field: 'department',
                    renderer: 'tag',
                    width: 100,
                    props: { tones: { finance: 'teal', admin: 'neutral', rd: 'blue', sales: 'amber' } },
                },
                { field: 'acquiredDate', width: 120, format: 'yyyy-MM-dd' },
                { field: 'originValue', align: 'right', format: 'currency:CNY', width: 130 },
                { field: 'accDepreciation', align: 'right', format: 'currency:CNY', width: 130 },
                { field: 'netValue', align: 'right', format: 'currency:CNY', width: 130 },
                {
                    field: 'status',
                    renderer: 'badge',
                    width: 100,
                    props: { tones: { 'in-use': 'green', idle: 'neutral', repair: 'amber', disposed: 'neutral' } },
                },
                { field: 'keeper', width: 90 },
            ],
            searchable: ['assetName', 'model', 'id', 'keeper'],
            filters: [{ field: 'category' }, { field: 'department' }, { field: 'status' }],
            pageSize: 10,
            pageSizeOptions: [10, 20, 50],
            defaultSort: { field: 'acquiredDate', dir: 'desc' },
        },
        form: {
            groups: [
                { title: '资产信息', fields: ['assetName', 'category', 'model', 'department'] },
                { title: '归属与价值', fields: ['location', 'acquiredDate', 'originValue', 'accDepreciation'] },
                { title: '其它', fields: ['status', 'keeper', 'remark'] },
            ],
            columns: 2,
        },
        detail: {
            sections: [
                { title: '资产信息', fields: ['id', 'assetName', 'category', 'model'] },
                { title: '归属', fields: ['department', 'location', 'keeper', 'acquiredDate'] },
                { title: '价值', fields: ['originValue', 'accDepreciation', 'netValue'] },
                { title: '状态', fields: ['status', 'remark'] },
            ],
        },
        texts: { createTitle: '新建卡片', editTitle: '编辑卡片' },
    },
    rows,
}
