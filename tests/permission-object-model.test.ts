/**
 * 「云端下发的权限对象模型」契约自检（口径文档 §六）。
 *
 * ## 这份测试测什么
 *
 * **不测任何业务逻辑**（判定引擎 / 闸门 / 审核单据 / 树派生都还没实现），只回答一个问题：
 *
 * > **文档 §6.7.2 那段 mock 载荷，能不能被 §6.2 ~ §6.5 的契约类型「原样装下」？**
 *
 * 它同时是**契约的可执行样例** —— 下一步构造 mock 时直接从下面的 `FIXTURE_*` 取，
 * 不必再去文档里手抄一遍（两处抄写必然漂移）。
 *
 * ## 类型层证明（编译期）
 *
 * 每个 `FIXTURE_*` 都带**显式类型标注**：少字段、错字段名、多余字段（excess property
 * check）都会让 `tsc` 直接失败 ⇒ **这份测试能编译，就等于契约装得下 mock**。
 *
 * ## 已知的契约缺口（本文件的断言刻意回避了它们）
 *
 * - **资产目录没有独立端点 DTO**（`connectors` / `views` / `operations` 三类）。
 *   §6.0 只说「物理上平包四个端点」，§6.8 的落点表也只为「整包」定义了类型；
 *   这三类目前只有**领域类型**（`asset-catalog.types.ts`），**wire 形态待定**
 *   （本地桥接现算 or 随云端下发）。
 * - 因上一条，**不能对 mock 做完整引用完整性断言**：`operations[]` 在 §6.7.2 里明说
 *   是「片段：只列被授权的那几个」，`views[].bindings` 引用的 `gl.voucher.detail`
 *   也不在 `assets` 里（它是「读继承」要补的那条 —— 见 §6.9.2 ②）。
 *   ⇒ 只对**目录侧自洽**（connector / module 能解析）与**命名规则**做断言。
 *
 * 口径：`docs/dasep/unified-permission-rbac.zh.md` §6.2 ~ §6.9。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
    APPROVAL_ACTIONS,
    AUTHORIZED_ASSET_KINDS,
    CAPABILITY_KINDS,
    OPERATION_VERBS,
    type ApprovalPolicyDto,
    type AuthorizedAssetsDto,
    type ConnectorDescriptor,
    type OperationDescriptor,
    type ReflectTreeDto,
    type ViewDescriptor,
} from '@dasep-ai/common'

/* ══════════════════════════════════════════════════════════════════════════════
 * mock 载荷（§6.7.2 · 用友订单系统，覆盖用户点名的全部形态）
 *
 * ★ mock **只在这一层**（数据来源）—— 判定 / 闸门 / 单据 / 派生一律按生产标准写。
 * ══════════════════════════════════════════════════════════════════════════════ */

/** 用友 ERP（生产）—— 三个业务系统实例 + 各自模块清单（模块名称的唯一真源）。 */
const FIXTURE_CONNECTORS: readonly ConnectorDescriptor[] = [
    {
        connectorId: 'yonyou-erp-prod',
        systemCode: 'yonyou-u8',
        systemName: '用友 U8',
        instanceName: '用友 ERP（生产）',
        displayPath: '用友 U8 · 用友 ERP（生产）',
        modules: [
            { moduleId: 'so', name: '销售管理' },
            { moduleId: 'gl', name: '总账' },
            { moduleId: 'ar', name: '应收管理' },
        ],
    },
    {
        connectorId: 'feishu-prod',
        systemCode: 'feishu',
        systemName: '飞书',
        instanceName: '飞书（企业）',
        displayPath: '飞书',
        modules: [
            { moduleId: 'im', name: '消息' },
            { moduleId: 'doc', name: '云文档' },
        ],
    },
    {
        connectorId: 'oa-weaver-prod',
        systemCode: 'oa-weaver',
        systemName: '泛微 OA',
        instanceName: 'OA（生产）',
        displayPath: '泛微 OA',
        modules: [{ moduleId: 'flow', name: '流程审批' }],
    },
]

/** 表单目录（全域数映左树的叶子）—— `bindings` 是「表单能力 → MCP 工具」的绑定。 */
const FIXTURE_VIEWS: readonly ViewDescriptor[] = [
    {
        viewId: 'openapi:yonyou-gl-1/vouchers',
        connectorId: 'yonyou-erp-prod',
        moduleId: 'gl',
        title: '凭证管理',
        source: 'openapi',
        capabilities: ['list', 'get', 'create', 'update', 'delete', 'export'],
        bindings: [
            { capability: 'list', toolId: 'yonyou-erp-prod.gl.voucher.list', target: 'tool' },
            { capability: 'get', toolId: 'yonyou-erp-prod.gl.voucher.detail', target: 'tool' },
            { capability: 'create', toolId: 'yonyou-erp-prod.gl.voucher.create', target: 'tool' },
            { capability: 'update', toolId: 'yonyou-erp-prod.gl.voucher.update', target: 'tool' },
            { capability: 'delete', toolId: 'yonyou-erp-prod.gl.voucher.delete', target: 'tool' },
            { capability: 'export', toolId: 'yonyou-erp-prod.gl.voucher.export', target: 'tool' },
        ],
    },
    {
        viewId: 'openapi:yonyou-gl-2/balance',
        connectorId: 'yonyou-erp-prod',
        moduleId: 'gl',
        title: '科目余额表',
        source: 'openapi',
        capabilities: ['list', 'export'],
        bindings: [
            { capability: 'list', toolId: 'yonyou-erp-prod.gl.balance.list', target: 'tool' },
            { capability: 'export', toolId: 'yonyou-erp-prod.gl.balance.export', target: 'tool' },
        ],
    },
]

/** 操作目录（**片段**：只列用户点名的 order.* 五个动作）。 */
const FIXTURE_OPERATIONS: readonly OperationDescriptor[] = [
    {
        toolId: 'yonyou-erp-prod.order.list',
        connectorId: 'yonyou-erp-prod',
        moduleId: 'so',
        action: 'order.list',
        displayName: '查看订单列表',
        business: { type: 'order', entity: '订单' },
        verb: 'query',
        writeLike: false,
        risk: 'low',
        defaultDataScope: { kind: 'dept' },
        params: [{ name: 'rows', type: 'number', patternable: true }],
        upstreamScopeSupport: 'yes',
    },
    {
        toolId: 'yonyou-erp-prod.order.detail',
        connectorId: 'yonyou-erp-prod',
        moduleId: 'so',
        action: 'order.detail',
        displayName: '订单详情',
        business: { type: 'order', idParam: 'orderId' },
        verb: 'query',
        writeLike: false,
        risk: 'low',
        defaultDataScope: { kind: 'dept' },
        upstreamScopeSupport: 'yes',
    },
    {
        toolId: 'yonyou-erp-prod.order.update',
        connectorId: 'yonyou-erp-prod',
        moduleId: 'so',
        action: 'order.update',
        displayName: '修改订单',
        business: { type: 'order', idParam: 'orderId', amountParam: 'amount' },
        verb: 'update',
        writeLike: true,
        risk: 'medium',
        defaultDataScope: { kind: 'dept' },
        upstreamScopeSupport: 'yes',
    },
    {
        toolId: 'yonyou-erp-prod.order.export',
        connectorId: 'yonyou-erp-prod',
        moduleId: 'so',
        action: 'order.export',
        displayName: '导出订单',
        business: { type: 'order' },
        verb: 'export',
        writeLike: true,
        risk: 'high',
        defaultDataScope: { kind: 'named', tag: 'region:cn-east' },
        params: [{ name: 'rows', type: 'number', patternable: true }],
        upstreamScopeSupport: 'unknown',
    },
    {
        toolId: 'yonyou-erp-prod.order.approve',
        connectorId: 'yonyou-erp-prod',
        moduleId: 'so',
        action: 'order.approve',
        displayName: '审批订单',
        business: { type: 'order', idParam: 'orderId' },
        verb: 'approve',
        writeLike: true,
        risk: 'high',
        defaultDataScope: { kind: 'self' },
        upstreamScopeSupport: 'yes',
    },
]

/** 资产授权清单（五类 kind 齐全）。 */
const FIXTURE_ASSETS: AuthorizedAssetsDto = {
    merchantId: 'local',
    departmentId: 'dept-sales',
    departmentPath: ['dept-hq', 'dept-sales'],
    userId: 'u_1001',
    roles: ['sales'],
    teamIds: ['team-q3-finance'],
    revision: 'rev-20261015-0001',
    policyRevision: 'pol-20261015-0001',
    fetchedAt: '2026-10-15T19:30:00+08:00',
    assets: [
        { assetId: 'contract-review-v3', kind: 'prompt', name: '合同审查提示词', effect: 'allow', origin: 'official', subject: { kind: 'department', id: 'dept-sales' } },
        { assetId: 'third-party-crm-sync', kind: 'skill', name: '第三方 CRM 同步', effect: 'allow', origin: 'market', installState: 'installed', highRisk: true },
        { assetId: 'pack:sales-assistant', kind: 'agent-pack', name: '销售助手包', effect: 'allow', includes: ['contract-review-v3', 'third-party-crm-sync'] },
        { assetId: 'yonyou-erp-prod', kind: 'connector', name: '用友 ERP（生产）', effect: 'allow', origin: 'cloud-aggregated', installState: 'installed' },

        { assetId: 'yonyou-erp-prod.order.list', kind: 'operation', name: '查看订单列表', effect: 'allow', dataScope: { kind: 'dept' } },
        { assetId: 'yonyou-erp-prod.order.detail', kind: 'operation', name: '订单详情', effect: 'allow', dataScope: { kind: 'dept' } },
        { assetId: 'yonyou-erp-prod.order.update', kind: 'operation', name: '修改订单', effect: 'allow', dataScope: { kind: 'dept' }, highRisk: true },
        { assetId: 'yonyou-erp-prod.order.export', kind: 'operation', name: '导出订单', effect: 'allow', dataScope: { kind: 'named', tag: 'region:cn-east' }, highRisk: true, expiresAt: '2026-12-31T23:59:59+08:00' },
        { assetId: 'yonyou-erp-prod.order.approve', kind: 'operation', name: '审批订单', effect: 'allow', dataScope: { kind: 'self' }, highRisk: true },

        { assetId: 'yonyou-erp-prod.gl.voucher.list', kind: 'operation', name: '凭证列表', effect: 'allow', dataScope: { kind: 'dept' } },
        { assetId: 'yonyou-erp-prod.gl.voucher.create', kind: 'operation', name: '新建凭证', effect: 'allow', dataScope: { kind: 'dept' }, highRisk: true },
        { assetId: 'yonyou-erp-prod.gl.voucher.export', kind: 'operation', name: '导出凭证', effect: 'allow', dataScope: { kind: 'dept' }, highRisk: true },
        { assetId: 'yonyou-erp-prod.gl.voucher.delete', kind: 'operation', name: '删除凭证', effect: 'deny', subject: { kind: 'merchant', id: 'local' }, mandatory: true },
        { assetId: 'yonyou-erp-prod.gl.balance.list', kind: 'operation', name: '余额表列表', effect: 'allow', dataScope: { kind: 'dept' } },
        { assetId: 'yonyou-erp-prod.gl.balance.export', kind: 'operation', name: '导出余额表', effect: 'allow', dataScope: { kind: 'dept' } },

        { assetId: 'yonyou-erp-prod.order.delete', kind: 'operation', name: '删除订单', effect: 'deny', subject: { kind: 'merchant', id: 'local' }, mandatory: true },
    ],
}

/** 审批策略（四层 × 五动作的样例：L2 动作级 / L3 参数级 / L4 风险默认）。 */
const FIXTURE_POLICY: ApprovalPolicyDto = {
    merchantId: 'local',
    departmentId: 'dept-sales',
    departmentPath: ['dept-hq', 'dept-sales'],
    userId: 'u_1001',
    roles: ['sales'],
    teamIds: ['team-q3-finance'],
    revision: 'rev-20261015-0001',
    policyRevision: 'pol-20261015-0001',
    fetchedAt: '2026-10-15T19:30:00+08:00',
    rules: [
        {
            ruleId: 'r-export-approve',
            level: 'tenant',
            match: { layer: 'L2', asset: { kind: 'connector', id: 'yonyou-erp-prod' }, action: 'order.export' },
            action: 'approve',
            reason: '导出订单属数据出境，需主管审批',
            approver: {
                resolve: 'department-manager',
                fallback: 'tenant-approver',
                escalate: { after: '2h', to: 'role:sales-director' },
                timeout: '24h',
                onTimeout: 'reject',
            },
        },
        {
            ruleId: 'r-writelike-approve',
            level: 'platform',
            match: { layer: 'L4', verb: ['update', 'delete', 'export', 'approve'] },
            action: 'approve',
            reason: '写类操作需审批',
            approver: { resolve: 'department-manager', timeout: '24h', onTimeout: 'reject' },
        },
        {
            ruleId: 'r-sensitive-redact',
            level: 'platform',
            match: { layer: 'L4', sensitiveFields: ['idCard', 'phone', 'bankAccount'] },
            action: 'redact',
            options: { mask: 'partial', keepFields: ['name'] },
        },
        {
            ruleId: 'r-rows-limit',
            level: 'tenant',
            match: { layer: 'L3', action: 'order.list', params: { 'rows|gte': 1000 } },
            action: 'limit',
            options: { limitRows: 100 },
        },
    ],
    defaultAction: 'pass',
    notify: { channels: ['desktop'], remindAfter: '1h' },
}

/**
 * 全域数映树（§6.9.1）—— ⚠️ **生产里由真逻辑派生**（`assets` × 目录），
 * 这里只给一个**最小样例**验证类型可表达，**不是** mock 数据源（别照抄成第二份 mock）。
 */
const FIXTURE_TREE: ReflectTreeDto = {
    revision: 'rev-20261015-0001',
    systems: [
        {
            connectorId: 'yonyou-erp-prod',
            systemCode: 'yonyou-u8',
            systemName: '用友 U8',
            instanceName: '用友 ERP（生产）',
            modules: [
                {
                    moduleId: 'gl',
                    name: '总账',
                    views: [
                        { viewId: 'openapi:yonyou-gl-1/vouchers', title: '凭证管理', kind: 'form', capabilities: ['list', 'get', 'create', 'update', 'export'] },
                        { viewId: 'openapi:yonyou-gl-2/balance', title: '科目余额表', kind: 'form', capabilities: ['list', 'export'] },
                    ],
                },
            ],
        },
    ],
}

/* ══════════════════════════════════════════════════════════════════════════════
 * 断言
 * ══════════════════════════════════════════════════════════════════════════════ */

const CONNECTOR_IDS = new Set(FIXTURE_CONNECTORS.map((c) => c.connectorId))

/** 找 assetId 所属的连接器（`operation.assetId` = `` `${connectorId}.${action}` ``）。 */
function connectorOf(assetId: string): string | undefined {
    return [...CONNECTOR_IDS].find((id) => assetId.startsWith(`${id}.`))
}

describe('6.2 资产授权：五类 kind', () => {
    it('mock 覆盖全部 5 类可授权 kind，且不含 module / view（§6.2 裁决）', () => {
        const kinds = [...new Set(FIXTURE_ASSETS.assets.map((a) => a.kind))].sort()
        assert.deepEqual(kinds, [...AUTHORIZED_ASSET_KINDS].sort())
        assert.equal(AUTHORIZED_ASSET_KINDS.length, 5)
        // `module` / `view` 不落授权 —— 它们只出现在目录（connectors.modules / views）里
        assert.ok(!AUTHORIZED_ASSET_KINDS.includes('module' as never))
        assert.ok(!AUTHORIZED_ASSET_KINDS.includes('view' as never))
    })

    it('信封补齐 departmentPath / roles / teamIds / policyRevision（§6.1）', () => {
        assert.deepEqual(FIXTURE_ASSETS.departmentPath, ['dept-hq', 'dept-sales'])
        assert.deepEqual(FIXTURE_ASSETS.roles, ['sales'])
        assert.deepEqual(FIXTURE_ASSETS.teamIds, ['team-q3-finance'])
        assert.equal(FIXTURE_ASSETS.policyRevision, FIXTURE_POLICY.policyRevision)
    })

    it('operation 的 assetId = `connectorId.action`（桥接层零改动的前提）', () => {
        const ops = FIXTURE_ASSETS.assets.filter((a) => a.kind === 'operation')
        assert.ok(ops.length >= 10)
        for (const a of ops) {
            const cid = connectorOf(a.assetId)
            assert.ok(cid !== undefined, `operation assetId 应以某个 connectorId 开头：${a.assetId}`)
            // 去掉 `<connectorId>.` 前缀后还应含一个 `.`（即 `module.entity.action` / `entity.action`）
            assert.ok(a.assetId.slice(cid.length + 1).includes('.'), `动作名应含点分：${a.assetId}`)
        }
    })

    it('反例：mandatory 的 deny 存在（⇒ 授权侧就不过，根本到不了审批）', () => {
        const hard = FIXTURE_ASSETS.assets.filter((a) => a.effect === 'deny' && a.mandatory === true)
        assert.equal(hard.length, 2)
        assert.deepEqual(
            hard.map((a) => a.assetId).sort(),
            ['yonyou-erp-prod.gl.voucher.delete', 'yonyou-erp-prod.order.delete'],
        )
        // `mandatory` 的来自商户层（下层不可解，§2.2 规则 2）
        for (const a of hard) assert.equal(a.subject?.kind, 'merchant')
    })

    it('行级 dataScope / 列级 fieldPolicy 都可空且互不干扰（§6.3.4）', () => {
        const exportOp = FIXTURE_ASSETS.assets.find((a) => a.assetId === 'yonyou-erp-prod.order.export')
        assert.deepEqual(exportOp?.dataScope, { kind: 'named', tag: 'region:cn-east' })
        // 本期 mock 未下发 fieldPolicy —— 它是「选中表单之后」的事（§6.3.4 结尾）
        assert.equal(exportOp?.fieldPolicy, undefined)
    })
})

describe('6.3 资产目录：四级引用自洽', () => {
    it('modules 是模块名称的唯一真源（操作侧只引 id）', () => {
        const names = new Set<string>()
        for (const c of FIXTURE_CONNECTORS) for (const m of c.modules) names.add(`${c.connectorId}.${m.moduleId}`)
        assert.ok(names.has('yonyou-erp-prod.gl'))
        assert.ok(names.has('yonyou-erp-prod.so'))
    })

    it('views / operations 的 connectorId、moduleId 都能在连接器目录里解析', () => {
        for (const v of FIXTURE_VIEWS) {
            assert.ok(CONNECTOR_IDS.has(v.connectorId), `未知 connectorId：${v.connectorId}`)
            if (v.moduleId !== undefined) {
                const conn = FIXTURE_CONNECTORS.find((c) => c.connectorId === v.connectorId)
                assert.ok(
                    conn?.modules.some((m) => m.moduleId === v.moduleId),
                    `view ${v.viewId} 的 moduleId 无法解析：${v.moduleId}`,
                )
            }
        }
        for (const o of FIXTURE_OPERATIONS) {
            assert.ok(CONNECTOR_IDS.has(o.connectorId), `未知 connectorId：${o.connectorId}`)
            assert.equal(o.toolId, `${o.connectorId}.${o.action}`, `toolId 应 = connectorId.action：${o.toolId}`)
            const conn = FIXTURE_CONNECTORS.find((c) => c.connectorId === o.connectorId)
            if (o.moduleId !== undefined) {
                assert.ok(conn?.modules.some((m) => m.moduleId === o.moduleId), `未知 moduleId：${o.moduleId}`)
            }
        }
    })

    it('★ 跨模块是常态：同一实例下 `so.*` 与 `gl.*` 并存（模块必须挂操作侧）', () => {
        const glVoucher = FIXTURE_VIEWS.find((v) => v.moduleId === 'gl')
        const soOrder = FIXTURE_OPERATIONS.find((o) => o.moduleId === 'so')
        assert.equal(glVoucher?.connectorId, soOrder?.connectorId)
        assert.notEqual(glVoucher?.moduleId, soOrder?.moduleId)
    })

    it('bindings 的 capability ⊆ 该表单声明的 capabilities；target 只认 tool / http', () => {
        for (const v of FIXTURE_VIEWS) {
            for (const c of v.capabilities) assert.ok(CAPABILITY_KINDS.includes(c), `未知能力：${c}`)
            for (const b of v.bindings) {
                assert.ok(v.capabilities.includes(b.capability), `${v.viewId} 的 binding 能力不在 capabilities 里：${b.capability}`)
                assert.ok(CONNECTOR_IDS.has(connectorOf(b.toolId) ?? ''), `binding.toolId 无法寻址到连接器：${b.toolId}`)
            }
        }
    })

    it('两个词表各自固定：verb 与 capability 都取自词表（多对多，不能反推）', () => {
        for (const o of FIXTURE_OPERATIONS) assert.ok(OPERATION_VERBS.includes(o.verb), `未知 verb：${o.verb}`)
        // ★ `query` 同时贡献 list 与 get；`create` 同时被 create 与 import 归一 —— 见 §6.9.2 ①
        assert.ok(new Set(OPERATION_VERBS).size === OPERATION_VERBS.length)
        assert.ok(CAPABILITY_KINDS.includes('import'))
        assert.ok(!OPERATION_VERBS.includes('import' as never))
    })
})

describe('6.4 审批策略：规则自洽', () => {
    it('defaultAction 不含 approve（否则没审核人即死锁，§6.6）', () => {
        assert.equal(FIXTURE_POLICY.defaultAction, 'pass')
        assert.notEqual(FIXTURE_POLICY.defaultAction as string, 'approve')
    })

    it('每一条 approve 都必须给出 approver（否则单据解析不出审核人）', () => {
        const approves = FIXTURE_POLICY.rules.filter((r) => r.action === 'approve')
        assert.ok(approves.length >= 2)
        for (const r of approves) assert.ok(r.approver !== undefined, `${r.ruleId} 是 approve 但没给 approver`)
    })

    it('redact / limit 必须带 options（五动作里唯一带参的两个）', () => {
        for (const r of FIXTURE_POLICY.rules) {
            if (r.action === 'redact' || r.action === 'limit') {
                assert.ok(r.options !== undefined, `${r.ruleId} 是 ${r.action} 但没给 options`)
            }
        }
    })

    it('审核人 timeout 是小时/天级（★ 跨天档，不是 120s 的回合内档）', () => {
        for (const r of FIXTURE_POLICY.rules) {
            if (r.approver === undefined) continue
            assert.equal(r.approver.onTimeout, 'reject') // fail-closed
            assert.match(r.approver.timeout, /^\d+[hd]$/, `审核超时应为小时/天级：${r.approver.timeout}`)
        }
    })

    it('规则层级落在四层词表内；动作落在五动作词表内', () => {
        const levels = new Set(['platform', 'tenant', 'department', 'user-exception'])
        for (const r of FIXTURE_POLICY.rules) {
            assert.ok(levels.has(r.level), `未知策略层级：${r.level}`)
            assert.ok(APPROVAL_ACTIONS.includes(r.action), `未知审批动作：${r.action}`)
            assert.ok(['L1', 'L2', 'L3', 'L4'].includes(r.match.layer))
        }
        // mock 覆盖了 L2（动作级）/ L3（参数级）/ L4（风险默认）三层；L1（实例级）由平台按需下发
        assert.deepEqual([...new Set(FIXTURE_POLICY.rules.map((r) => r.match.layer))].sort(), ['L2', 'L3', 'L4'])
    })

    it('L3 参数匹配用「操作符后缀式」键（`rows|gte`）', () => {
        const l3 = FIXTURE_POLICY.rules.find((r) => r.match.layer === 'L3')
        assert.deepEqual(l3?.match.params, { 'rows|gte': 1000 })
    })
})

describe('6.9 全域数映树：类型与可见性前提', () => {
    it('树节点带的是「投影」（capabilities），不是权限对象（§6.9.4）', () => {
        for (const s of FIXTURE_TREE.systems) {
            for (const m of s.modules) {
                for (const v of m.views) {
                    assert.ok(Array.isArray(v.capabilities))
                    assert.equal(v.kind, 'form')
                    // 不得出现 effect / dataScope / fieldPolicy 等授权字段
                    const asRecord = v as unknown as Record<string, unknown>
                    for (const forbidden of ['effect', 'mandatory', 'dataScope', 'fieldPolicy', 'subject']) {
                        assert.equal(asRecord[forbidden], undefined, `树节点不该带授权字段：${forbidden}`)
                    }
                }
            }
        }
    })

    it('★ 每个树节点都含 `list`（没有 list 的表单不进树，§6.9.1）', () => {
        for (const s of FIXTURE_TREE.systems) {
            for (const m of s.modules) {
                for (const v of m.views) {
                    assert.ok(v.capabilities.includes('list'), `${v.viewId} 不含 list 却出现在树里`)
                }
            }
        }
    })

    it('树的标题与表单目录的 title 同源（不另起一份名字）', () => {
        const titles = new Map(FIXTURE_VIEWS.map((v) => [v.viewId, v.title]))
        for (const s of FIXTURE_TREE.systems) {
            for (const m of s.modules) {
                for (const v of m.views) {
                    assert.equal(v.title, titles.get(v.viewId), `树标题与 ViewDescriptor.title 不一致：${v.viewId}`)
                }
            }
        }
    })

    it('树的 revision 与 assets 同源（否则「树里有导出、点进去却没有」，§6.9.4 硬约束）', () => {
        assert.equal(FIXTURE_TREE.revision, FIXTURE_ASSETS.revision)
    })
})
