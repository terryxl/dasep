/**
 * ★★ **结构投影 mock 真源**（dasep-business / data）—— 表单种子 / 视图编译 / viewId 反查。
 *
 * ## 落位纪律（接云端后整目录删除）
 *
 * 本目录（`dasep-business/data/`）是业务 mock 的**唯一数据真源**，接云端后**整目录丢弃**：
 * - 本文件 = **结构投影**（表单种子 SYSTEM_SEEDS / 摊平 FLAT_VIEWS / ResourceSpec 编译 /
 *   viewId ↔ businessId 反查）—— **只放结构，不放判定数据**；
 * - 判定数据（授权 BUSINESS_ASSETS / 操作目录 BUSINESS_OPERATIONS / 连接器目录
 *   BUSINESS_CONNECTORS / 审批策略）在同目录 `./business-catalog.ts`（判定真源）；
 * - fixtures（mock OpenAPI / 本地布局）在 `./reflect-forms/`。
 *
 * ⚠️ 三处同步：本结构投影（backend 判定真源）与 frontend 的
 * `workspaces/overview/data/permission-catalog.ts`（UI 投影）必须同版 ——
 * 改种子 / 能力 / 字段策略两侧一起改，否则 UI 树与审批判定漂移。
 *
 * 形状（SystemSeed / FlatView / ResourceSpec 编译）严格照 backend 判定真源原
 * `approval/business-catalog.ts` 的结构部分（避免双份种子漂移：判定目录只 import 本文件）。
 */

import { type CapabilityKind, type DataScope, type FieldPolicy, type ResourceSpec, deriveFromOpenApiDocument } from '@dasep-ai/common'
import { BALANCE_FIXTURE, VOUCHER_FIXTURE, ASSET_CARD_FIXTURE } from './reflect-forms/index.ts'
import type { RfFormFixture } from './reflect-forms/types.ts'

/* ──────────────────────────────────────────────────────────── ① 结构种子（人只需要写这一份） */

/** 一份表单的种子 —— 人写「它有哪些能力」，工具名 / 绑定全部机械展开（结构部分）。 */
interface ViewSeed {
    /** = 旧 `data/reflect.ts` 里的业务 id（`FlatView.businessId` 语义） */
    businessId: string
    /** 表单名（★ 有 fixture 时必须与 OpenAPI 的单一 tag 一致） */
    title: string
    /** ★ 本表单支持的表单能力闸门（= `ViewDescriptor.capabilities`，结构投影用）。 */
    capabilities: readonly CapabilityKind[]
    /** 工具名里的动作前缀（`${entity}.${capability}`）；缺省用 `businessId` */
    entity?: string
    /** 备了真实契约（mock OpenAPI）的表单 —— 目前只有这两个能渲染出列表页 */
    fixture?: RfFormFixture
    /** 风险刻度（写类动作更醒目；缺省按能力推） */
    risk?: 'low' | 'medium' | 'high'
    /** 该表单的字段级策略（结构投影：mock 合成行 / 隐藏字段用）。 */
    fieldPolicy?: FieldPolicy
    /** 该表单的数据范围（同上，结构投影用）。缺省按能力取默认。 */
    dataScope?: DataScope
}

interface ModuleSeed {
    moduleId: string
    name: string
    description?: string
    views: readonly ViewSeed[]
}

interface SystemSeed {
    connectorId: string
    /** ★ = `adapter_profile` id（厂商产品线） */
    systemCode: string
    /** `'用友 ERP'` */
    systemName: string
    /** ★ 实例显示名（同一系统可有 生产 / 测试 两个实例） */
    instanceName: string
    /** 无模块层的系统（飞书 / 钉钉 / 企业微信）用 `views` 直挂 */
    modules?: readonly ModuleSeed[]
    views?: readonly ViewSeed[]
}

/** ★ 唯一种子清单（判定目录与结构投影共用，禁止第二份）。 */
export const SYSTEM_SEEDS: readonly SystemSeed[] = [
    {
        connectorId: 'yonyou-prod',
        systemCode: 'yonyou',
        systemName: '用友 ERP',
        instanceName: '用友 ERP（生产）',
        modules: [
            {
                moduleId: 'yonyou-gl',
                name: '总账',
                views: [
                    {
                        businessId: 'yonyou-gl-1',
                        title: '凭证管理',
                        entity: 'voucher',
                        fixture: VOUCHER_FIXTURE,
                        risk: 'high',
                        capabilities: ['list', 'get', 'create', 'update', 'delete', 'export'],
                        // 字段级 + 数据范围（挂 list 条目）：期间只读、备注脱敏、只看本部门及下级
                        fieldPolicy: { readonly: ['period'], masked: { remark: 'secret' } },
                        dataScope: { kind: 'dept', includeSubtree: true },
                    },
                    {
                        businessId: 'yonyou-gl-2',
                        title: '科目余额表',
                        entity: 'subject-balance',
                        fixture: BALANCE_FIXTURE,
                        capabilities: ['list', 'get', 'update'],
                        // 服务端注入的内部字段不外露
                        fieldPolicy: { hidden: ['org'] },
                    },
                    {
                        // ★ 演示：结账是 exec 类动作、没有列表页 ⇒ 结构里就没有 list
                        businessId: 'yonyou-gl-3',
                        title: '期末结账',
                        entity: 'period-close',
                        risk: 'high',
                        capabilities: ['export'],
                    },
                ],
            },
            {
                moduleId: 'yonyou-rpt',
                name: '报表',
                views: [
                    { businessId: 'yonyou-rpt-1', title: '财务报表', entity: 'finance-report', capabilities: ['list', 'get', 'export'] },
                    { businessId: 'yonyou-rpt-2', title: '自定义报表', entity: 'custom-report', capabilities: ['list', 'get', 'create', 'update', 'delete'] },
                ],
            },
            {
                moduleId: 'yonyou-fa',
                name: '固定资产',
                views: [
                    { businessId: 'yonyou-fa-1', title: '资产卡片', entity: 'asset-card', fixture: ASSET_CARD_FIXTURE, capabilities: ['list', 'get', 'create', 'update'] },
                    { businessId: 'yonyou-fa-2', title: '折旧计提', entity: 'depreciation', risk: 'high', capabilities: ['list', 'get'] },
                ],
            },
        ],
    },
    {
        connectorId: 'oa-prod',
        systemCode: 'oa',
        systemName: '泛微 OA',
        instanceName: '泛微 OA（生产）',
        modules: [
            {
                moduleId: 'oa-flow',
                name: '流程审批',
                views: [
                    { businessId: 'oa-flow-1', title: '请假申请', entity: 'leave', capabilities: ['list', 'get', 'create'] },
                    { businessId: 'oa-flow-2', title: '报销申请', entity: 'expense', capabilities: ['list', 'get', 'create', 'update'] },
                    { businessId: 'oa-flow-3', title: '用印申请', entity: 'seal', risk: 'high', capabilities: ['list', 'get', 'create'] },
                ],
            },
            {
                moduleId: 'oa-doc',
                name: '公文管理',
                views: [
                    { businessId: 'oa-doc-1', title: '发文登记', entity: 'dispatch', capabilities: ['list', 'get', 'create', 'update', 'delete'] },
                    { businessId: 'oa-doc-2', title: '收文登记', entity: 'receipt', capabilities: ['list', 'get', 'create', 'update'] },
                ],
            },
        ],
    },
    {
        connectorId: 'feishu-prod',
        systemCode: 'feishu',
        systemName: '飞书',
        instanceName: '飞书（生产）',
        views: [
            { businessId: 'feishu-1', title: '即时消息', entity: 'message', capabilities: ['list', 'get', 'create'] },
            { businessId: 'feishu-2', title: '云文档', entity: 'doc', capabilities: ['list', 'get', 'create', 'update', 'delete', 'export'] },
            { businessId: 'feishu-3', title: '视频会议', entity: 'meeting', capabilities: ['list', 'get', 'create'] },
            { businessId: 'feishu-4', title: '多维表格', entity: 'bitable', capabilities: ['list', 'get', 'create', 'update', 'delete', 'export', 'import'] },
        ],
    },
    {
        connectorId: 'dingtalk-prod',
        systemCode: 'dingtalk',
        systemName: '钉钉',
        instanceName: '钉钉（生产）',
        views: [
            { businessId: 'dingtalk-1', title: '考勤打卡', entity: 'attendance', capabilities: ['list', 'get'] },
            { businessId: 'dingtalk-2', title: '审批中心', entity: 'approval', capabilities: ['list', 'get', 'create'] },
            { businessId: 'dingtalk-3', title: '智能人事', entity: 'hr', risk: 'high', capabilities: ['list', 'get', 'export'] },
        ],
    },
    {
        connectorId: 'kingdee-prod',
        systemCode: 'kingdee',
        systemName: '金蝶 ERP',
        instanceName: '金蝶 ERP（生产）',
        modules: [
            {
                moduleId: 'kingdee-fin',
                name: '财务',
                views: [
                    { businessId: 'kingdee-fin-1', title: '总账', entity: 'gl', capabilities: ['list', 'get', 'create', 'update', 'delete', 'export'] },
                    { businessId: 'kingdee-fin-2', title: '应收应付', entity: 'ar-ap', capabilities: ['list', 'get', 'export'] },
                ],
            },
            {
                moduleId: 'kingdee-sc',
                name: '供应链',
                views: [
                    { businessId: 'kingdee-sc-1', title: '采购管理', entity: 'purchase', capabilities: ['list', 'get', 'create', 'update'] },
                    { businessId: 'kingdee-sc-2', title: '销售管理', entity: 'sales', risk: 'high', capabilities: ['list', 'get', 'create', 'update', 'delete', 'export'] },
                    { businessId: 'kingdee-sc-3', title: '库存管理', entity: 'inventory', capabilities: ['list', 'get', 'export', 'import'] },
                ],
            },
        ],
    },
    {
        connectorId: 'wecom-prod',
        systemCode: 'wecom',
        systemName: '企业微信',
        instanceName: '企业微信（生产）',
        views: [
            // ★ 演示：连接器级 deny ⇒ 整个系统不进树（这几条注定看不见）
            { businessId: 'wecom-1', title: '客户联系', entity: 'customer', capabilities: ['list', 'get'] },
            { businessId: 'wecom-2', title: '日程会议', entity: 'schedule', capabilities: ['list', 'get', 'create'] },
            { businessId: 'wecom-3', title: '应用管理', entity: 'app', capabilities: ['list', 'get', 'update'] },
        ],
    },
]

/* ──────────────────────────────────────────────────────────── ② 摊平 + 视图编译 + 反查 */

/** 摊平后的表单种子（加了归属）。结构投影用。 */
export interface FlatView extends ViewSeed {
    connectorId: string
    moduleId?: string
}

export const FLAT_VIEWS: readonly FlatView[] = SYSTEM_SEEDS.flatMap((seed) => [
    ...(seed.modules ?? []).flatMap((mod) =>
        mod.views.map((view): FlatView => ({ ...view, connectorId: seed.connectorId, moduleId: mod.moduleId })),
    ),
    ...(seed.views ?? []).map((view): FlatView => ({ ...view, connectorId: seed.connectorId })),
])

const SEED_BY_BUSINESS = new Map(FLAT_VIEWS.map((view) => [view.businessId, view]))

/**
 * 业务 id → 摊平后的表单种子（含 `connectorId` / `moduleId` / `entity` / `fixture`）。
 *
 * 「引用提问 / 引用回复」的结构化定位从这里取：业务系统 code = `connectorId`、
 * 模块 code = `moduleId`、表单 code = `entity ?? businessId` —— 与权限目录 / 工具名三段同源。
 */
export function viewOfBusiness(businessId: string): FlatView | undefined {
    return SEED_BY_BUSINESS.get(businessId)
}

/**
 * 业务 id → 连接器 id（审核卡标题 / 策略匹配要用）。
 */
export function connectorOfBusiness(businessId: string): string | undefined {
    return SEED_BY_BUSINESS.get(businessId)?.connectorId
}

/** 业务 id → 编译好的 `ResourceSpec`（每个业务**只编译一次**，供 `viewId` / `SPECS` 共用）。 */
const SPEC_BY_BUSINESS = new Map<string, ResourceSpec>()
for (const seed of FLAT_VIEWS) {
    if (seed.fixture === undefined) continue
    const spec = deriveFromOpenApiDocument(seed.fixture.openapi, { serverId: seed.businessId })[0]
    if (spec !== undefined) SPEC_BY_BUSINESS.set(seed.businessId, spec)
}

/** 表单契约目录 —— `ResourceSpec[]`（结构投影：mock 合成行 / 字段契约用；判定目录 re-export 为 BUSINESS_SPECS）。 */
export const SPECS: readonly ResourceSpec[] = FLAT_VIEWS.flatMap((seed) => {
    const spec = SPEC_BY_BUSINESS.get(seed.businessId)
    return spec === undefined ? [] : [spec]
})

/** `viewId` → 该表单的 `ResourceSpec`（右侧渲染 / 取字段契约用）。 */
export function specOfViewId(viewId: string | undefined): ResourceSpec | undefined {
    if (viewId === undefined) return undefined
    return SPECS.find((spec) => spec.id === viewId)
}

/**
 * ★ `viewId` 的口径（两种，取决于这份表单有没有真实契约）：
 * - **有 fixture**（凭证管理 / 科目余额表）⇒ **`ResourceSpec.id`**（由 mock OpenAPI 机械推出）；
 * - **没有 fixture** ⇒ `mcp:<businessId>`（尚无契约，留占位）。
 */
export function viewIdOfSeed(seed: FlatView): string | undefined {
    if (seed.fixture === undefined) return `mcp:${seed.businessId}`
    return SPEC_BY_BUSINESS.get(seed.businessId)?.id
}

/** 业务 id → `viewId`。 */
export function viewIdOf(businessId: string): string | undefined {
    const seed = SEED_BY_BUSINESS.get(businessId)
    return seed === undefined ? undefined : viewIdOfSeed(seed)
}

const BUSINESS_BY_VIEW_ID = new Map<string, string>()
for (const seed of FLAT_VIEWS) {
    const id = viewIdOfSeed(seed)
    if (id !== undefined) BUSINESS_BY_VIEW_ID.set(id, seed.businessId)
}

/** `viewId` → 业务 id（结构投影：把视图叶子接回种子 / fixture）。 */
export function businessOfViewId(viewId: string): string | undefined {
    return BUSINESS_BY_VIEW_ID.get(viewId)
}

/**
 * 连接器的**展示名** —— 与左树完全同源：就是 `instanceName`（「用友 ERP（生产）」）。
 * 不另起名；这里只做 id → 名字的反查（引用卡抬头 / 展示用）。
 */
export function connectorDisplayNameOf(connectorId: string | undefined): string | undefined {
    if (connectorId === undefined) return undefined
    return SYSTEM_SEEDS.find((seed) => seed.connectorId === connectorId)?.instanceName
}
