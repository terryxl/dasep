/**
 * 全域数映 · 用友 ERP / 总账 / **凭证管理** —— mock 件。
 *
 * 对应 `data/reflect.ts` 里 `yonyou-gl-1`。
 * OpenAPI 是「真接口契约该有的样子」的简化版（只保留编译器用得到的字段），
 * 权限元数据与展示布局按 ERP 凭证簿的习惯给。
 */

import type { OpenApiDocument } from 'dasep-common/schema'
import type { RfFormFixture } from './types.ts'

// ──────────────────────────────────────────────────────────── mock OpenAPI

const openapi: OpenApiDocument = {
    openapi: '3.0.3',
    info: { title: '用友 ERP · 凭证管理', version: '1.0.0' },
    servers: [{ url: 'https://erp.example.com/api/gl' }],
    paths: {
        '/vouchers': {
            get: {
                tags: ['凭证管理'],
                summary: '分页查询凭证',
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
                                                items: { type: 'array', items: { $ref: '#/components/schemas/Voucher' } },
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
                tags: ['凭证管理'],
                summary: '新增凭证',
                requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/VoucherCreate' } } } },
                responses: { '201': { description: 'created' } },
            },
        },
        '/vouchers/{voucherId}': {
            get: {
                tags: ['凭证管理'],
                parameters: [{ name: 'voucherId', in: 'path', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/Voucher' } } } },
                },
            },
            put: {
                tags: ['凭证管理'],
                parameters: [{ name: 'voucherId', in: 'path', required: true, schema: { type: 'string' } }],
                requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/VoucherCreate' } } } },
                responses: { '200': { description: 'ok' } },
            },
            delete: {
                tags: ['凭证管理'],
                parameters: [{ name: 'voucherId', in: 'path', required: true, schema: { type: 'string' } }],
                responses: { '204': { description: 'deleted' } },
            },
        },
    },
    components: {
        schemas: {
            Voucher: {
                type: 'object',
                required: ['voucherType', 'period', 'voucherDate', 'summary', 'subjectCode', 'debit', 'credit'],
                properties: {
                    id: { type: 'string', readOnly: true, title: '凭证编号' },
                    voucherType: {
                        type: 'string',
                        title: '凭证类别',
                        enum: ['记', '收', '付'],
                        'x-enum-labels': ['记账凭证', '收款凭证', '付款凭证'],
                    },
                    period: {
                        type: 'string',
                        title: '会计期间',
                        enum: ['2026-07', '2026-08', '2026-09', '2026-10'],
                        'x-enum-labels': ['2026 年 7 期', '2026 年 8 期', '2026 年 9 期', '2026 年 10 期'],
                        description: '由系统按凭证日期归期，不可手改',
                    },
                    voucherDate: { type: 'string', format: 'date', title: '凭证日期' },
                    summary: { type: 'string', title: '摘要', maxLength: 120 },
                    subjectCode: { type: 'string', title: '科目编码', pattern: '^\\d{4,10}$' },
                    subjectName: { type: 'string', title: '科目名称' },
                    debit: { type: 'number', title: '借方金额', minimum: 0 },
                    credit: { type: 'number', title: '贷方金额', minimum: 0 },
                    status: {
                        type: 'string',
                        title: '状态',
                        enum: ['draft', 'audited', 'posted'],
                        'x-enum-labels': ['草稿', '已审核', '已记账'],
                    },
                    maker: { type: 'string', readOnly: true, title: '制单人' },
                    auditor: { type: 'string', readOnly: true, title: '审核人' },
                    attachmentCount: { type: 'integer', title: '附件数', minimum: 0, maximum: 20 },
                    remark: { type: 'string', title: '备注', maxLength: 300 },
                },
            },
            VoucherCreate: {
                allOf: [
                    { $ref: '#/components/schemas/Voucher' },
                    {
                        type: 'object',
                        properties: {
                            signatureKey: {
                                type: 'string',
                                title: '签章密钥',
                                writeOnly: true,
                                description: '提交时附带的电子签章密钥，只进不出',
                            },
                        },
                    },
                ],
            },
        },
    },
}

// ──────────────────────────────────────────────────────────── 假数据

const rows: Readonly<Record<string, unknown>>[] = [
    { id: 'V2026070001', voucherType: '记', period: '2026-07', voucherDate: '2026-07-03', summary: '结转上月损益', subjectCode: '4103', subjectName: '本年利润', debit: 0, credit: 318000, status: 'posted', maker: '刘洋', auditor: '李娜', attachmentCount: 0, remark: '' },
    { id: 'V2026080001', voucherType: '收', period: '2026-08', voucherDate: '2026-08-04', summary: '收到客户货款', subjectCode: '1002', subjectName: '银行存款', debit: 142000, credit: 0, status: 'posted', maker: '张伟', auditor: '李娜', attachmentCount: 1, remark: '' },
    { id: 'V2026080002', voucherType: '记', period: '2026-08', voucherDate: '2026-08-09', summary: '计提本月折旧', subjectCode: '1602', subjectName: '累计折旧', debit: 0, credit: 9600, status: 'posted', maker: '张伟', auditor: '李娜', attachmentCount: 0, remark: '' },
    { id: 'V2026080003', voucherType: '付', period: '2026-08', voucherDate: '2026-08-15', summary: '缴纳增值税', subjectCode: '2221', subjectName: '应交税费', debit: 0, credit: 11400, status: 'audited', maker: '王强', auditor: '李娜', attachmentCount: 2, remark: '' },
    { id: 'V2026080004', voucherType: '记', period: '2026-08', voucherDate: '2026-08-27', summary: '采购原材料入库', subjectCode: '1403', subjectName: '原材料', debit: 96000, credit: 0, status: 'posted', maker: '刘洋', auditor: '李娜', attachmentCount: 3, remark: '含运费' },
    { id: 'V2026090001', voucherType: '记', period: '2026-09', voucherDate: '2026-09-01', summary: '采购原材料入库', subjectCode: '1403', subjectName: '原材料', debit: 120000, credit: 0, status: 'posted', maker: '张伟', auditor: '李娜', attachmentCount: 3, remark: '' },
    { id: 'V2026090002', voucherType: '记', period: '2026-09', voucherDate: '2026-09-02', summary: '支付供应商货款', subjectCode: '2202', subjectName: '应付账款', debit: 0, credit: 86000, status: 'posted', maker: '张伟', auditor: '李娜', attachmentCount: 1, remark: '银行转账' },
    { id: 'V2026090003', voucherType: '收', period: '2026-09', voucherDate: '2026-09-03', summary: '收到客户预付款', subjectCode: '1122', subjectName: '应收账款', debit: 0, credit: 45000, status: 'audited', maker: '王强', auditor: '李娜', attachmentCount: 0, remark: '' },
    { id: 'V2026090004', voucherType: '付', period: '2026-09', voucherDate: '2026-09-05', summary: '缴纳增值税', subjectCode: '2221', subjectName: '应交税费', debit: 0, credit: 12800, status: 'posted', maker: '王强', auditor: '李娜', attachmentCount: 2, remark: '' },
    { id: 'V2026090005', voucherType: '记', period: '2026-09', voucherDate: '2026-09-08', summary: '结转销售成本', subjectCode: '6401', subjectName: '主营业务成本', debit: 210000, credit: 0, status: 'draft', maker: '王强', auditor: '', attachmentCount: 0, remark: '' },
    { id: 'V2026090006', voucherType: '记', period: '2026-09', voucherDate: '2026-09-11', summary: '发放职工薪酬', subjectCode: '2211', subjectName: '应付职工薪酬', debit: 0, credit: 258000, status: 'posted', maker: '刘洋', auditor: '李娜', attachmentCount: 5, remark: '' },
    { id: 'V2026090007', voucherType: '记', period: '2026-09', voucherDate: '2026-09-12', summary: '购买办公用品', subjectCode: '6602', subjectName: '管理费用', debit: 3400, credit: 0, status: 'audited', maker: '刘洋', auditor: '李娜', attachmentCount: 1, remark: '含税' },
    { id: 'V2026090008', voucherType: '记', period: '2026-09', voucherDate: '2026-09-18', summary: '确认软件服务收入', subjectCode: '6001', subjectName: '主营业务收入', debit: 0, credit: 98000, status: 'posted', maker: '张伟', auditor: '李娜', attachmentCount: 2, remark: '' },
    { id: 'V2026090009', voucherType: '记', period: '2026-09', voucherDate: '2026-09-22', summary: '采购设备一台', subjectCode: '1601', subjectName: '固定资产', debit: 88000, credit: 0, status: 'audited', maker: '张伟', auditor: '李娜', attachmentCount: 4, remark: '发票已到' },
    { id: 'V2026090010', voucherType: '收', period: '2026-09', voucherDate: '2026-09-24', summary: '收回外部借款', subjectCode: '1221', subjectName: '其他应收款', debit: 0, credit: 30000, status: 'posted', maker: '王强', auditor: '李娜', attachmentCount: 0, remark: '' },
    { id: 'V2026090011', voucherType: '记', period: '2026-09', voucherDate: '2026-09-28', summary: '期末结转制造费用', subjectCode: '5101', subjectName: '制造费用', debit: 52000, credit: 0, status: 'draft', maker: '张伟', auditor: '', attachmentCount: 0, remark: '' },
    { id: 'V2026100001', voucherType: '记', period: '2026-10', voucherDate: '2026-10-02', summary: '计提坏账准备', subjectCode: '6701', subjectName: '信用减值损失', debit: 15000, credit: 0, status: 'draft', maker: '刘洋', auditor: '', attachmentCount: 0, remark: '' },
    { id: 'V2026100002', voucherType: '付', period: '2026-10', voucherDate: '2026-10-06', summary: '预缴企业所得税', subjectCode: '2221', subjectName: '应交税费', debit: 0, credit: 22000, status: 'draft', maker: '王强', auditor: '', attachmentCount: 0, remark: '' },
]

// ──────────────────────────────────────────────────────────── 组装

export const VOUCHER_FIXTURE: RfFormFixture = {
    businessId: 'yonyou-gl-1',
    system: '用友 ERP',
    module: '总账',
    title: '凭证管理',
    description: '总账凭证的录入、审核与记账',
    openapi,
    permissions: {
        // 凭证簿：增删改查齐全，另允许导出
        ops: { list: true, get: true, create: true, update: true, delete: true, export: true },
        // 会计期间由系统按凭证日期归期，不给手改
        readOnlyFields: ['period'],
    },
    layout: {
        columns: [
            { field: 'id', width: 130 },
            { field: 'voucherDate', width: 120, format: 'yyyy-MM-dd' },
            { field: 'period', width: 110 },
            {
                field: 'voucherType',
                renderer: 'tag',
                width: 110,
                props: { tones: { 记: 'blue', 收: 'green', 付: 'amber' } },
            },
            { field: 'summary', minWidth: 180 },
            { field: 'subjectCode', width: 100 },
            { field: 'subjectName', minWidth: 150 },
            { field: 'debit', align: 'right', format: 'currency:CNY', width: 130 },
            { field: 'credit', align: 'right', format: 'currency:CNY', width: 130 },
            {
                field: 'status',
                renderer: 'badge',
                width: 110,
                props: { tones: { draft: 'neutral', audited: 'amber', posted: 'green' } },
            },
            { field: 'maker', width: 90 },
            { field: 'attachmentCount', align: 'center', width: 80 },
        ],
        searchable: ['summary', 'subjectName', 'id'],
        filters: [{ field: 'voucherType' }, { field: 'status' }, { field: 'period' }],
        // 不用行多选（随之也不会有批量动作）
        selectable: false,
        pageSize: 10,
        pageSizeOptions: [10, 20, 50],
        defaultSort: { field: 'voucherDate', dir: 'desc' },
        groups: [
            { title: '凭证信息', fields: ['voucherType', 'period', 'voucherDate', 'summary'] },
            { title: '分录', fields: ['subjectCode', 'subjectName', 'debit', 'credit'] },
            { title: '其它', fields: ['status', 'attachmentCount', 'remark', 'signatureKey'] },
        ],
        formColumns: 2,
        sections: [
            { title: '凭证信息', fields: ['voucherType', 'period', 'voucherDate', 'summary'] },
            { title: '分录', fields: ['subjectCode', 'subjectName', 'debit', 'credit'] },
            { title: '其它', fields: ['status', 'maker', 'auditor', 'attachmentCount', 'remark'] },
        ],
        texts: { createTitle: '新建', editTitle: '编辑凭证' },
    },
    rows,
}
