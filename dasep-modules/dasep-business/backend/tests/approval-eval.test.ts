/**
 * F2 · 审批判定接口单测 —— `decideApproval` / `matchApprovalRule`。
 *
 * 输入 = **测试夹具**策略（`tests/fixtures/approval-policy.fixture.ts`，四层都有命中样本；
 * 生产策略真源是 `config/business-approval.json`）+ 目录反查（`fetchUserPermissionSnapshot`），
 * 覆盖：四层短路（L1 资产 / L2 动作 / L3 参数 / L4 风险默认）、defaultAction、catalog 缺失
 * 退化、未支持 kind。
 *
 * 判定样例对照 §6.7.2：order.list→pass（默认）、export→approve、delete→block、技能→approve。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { decideApproval, type ApprovalCatalogLookup, type ApprovalSubject } from '@dasep-ai/common'
import { APPROVAL_POLICY } from './fixtures/approval-policy.fixture.ts'
import { BUSINESS_ASSETS, BUSINESS_CONNECTORS, BUSINESS_OPERATIONS, BUSINESS_VIEWS } from './fixtures/business-catalog.fixture.ts'
import { userPermissionSnapshotOf } from '../src/permission-snapshot.ts'

// 从 backend 判定真源构造快照（不依赖审批中枢运行时）。
const SNAP = userPermissionSnapshotOf({
    assets: BUSINESS_ASSETS,
    connectors: BUSINESS_CONNECTORS,
    views: BUSINESS_VIEWS,
    operations: BUSINESS_OPERATIONS,
    policy: APPROVAL_POLICY,
})

/** 目录反查：从 backend 快照的 operations 构建（判定器的 L4 verb/risk 来源）。 */
const catalog: ApprovalCatalogLookup = {
    lookupOperation(toolId) {
        const op = SNAP.operations.find((o) => o.toolId === toolId)
        if (op === undefined) return undefined
        return { connectorId: op.connectorId, action: op.action, verb: op.verb, risk: op.risk }
    },
}

function decide(subject: ApprovalSubject, args?: unknown, withCatalog: boolean = true) {
    return decideApproval(APPROVAL_POLICY, {
        subject,
        ...(args === undefined ? {} : { args }),
        ...(withCatalog ? { catalog } : {}),
    })
}

test('§6.7.2 判定样例：只读 list 未命中规则 → defaultAction(pass)，不建单', () => {
    const v = decide({ kind: 'operation', toolId: 'yonyou-prod.voucher.list' })
    assert.equal(v.action, 'pass')
    assert.equal(v.matchedRule, undefined)
})

test('L2 动作级：凭证导出（export·high）→ approve（r3），先于 L4 默认命中', () => {
    const v = decide({ kind: 'operation', toolId: 'yonyou-prod.voucher.export' })
    assert.equal(v.action, 'approve')
    assert.equal(v.matchedRule?.ruleId, 'r3-voucher-export-approve')
    assert.equal(v.matchedRule?.layer, 'L2')
    // 建单要用：命中规则全文带 approver
    assert.ok(v.rule?.approver)
})

test('L2 动作级：凭证删除（delete·high）→ block（r2，不可放宽）', () => {
    const v = decide({ kind: 'operation', toolId: 'yonyou-prod.voucher.delete' })
    assert.equal(v.action, 'block')
    assert.equal(v.matchedRule?.ruleId, 'r2-voucher-delete-block')
    assert.equal(v.rule?.mandatory, true)
})

test('L3 参数级：科目余额导出 rows<10000（low risk）→ 未命中 → pass', () => {
    const v = decide({ kind: 'operation', toolId: 'yonyou-prod.subject-balance.export' }, { rows: 500 })
    assert.equal(v.action, 'pass')
})

test('L3 参数级：科目余额导出 rows≥10000 → approve（r4），L3 比 L4 默认更具体', () => {
    for (const rows of [10000, 20000, 99999]) {
        const v = decide({ kind: 'operation', toolId: 'yonyou-prod.subject-balance.export' }, { rows })
        assert.equal(v.action, 'approve', `rows=${rows}`)
        assert.equal(v.matchedRule?.ruleId, 'r4-subject-balance-large-export-approve')
    }
})

test('L1 资产级：金蝶连接器下任意操作 → approve（r1，先于一切 L2/L4）', () => {
    for (const toolId of ['kingdee-prod.sales.export', 'kingdee-prod.sales.create', 'kingdee-prod.gl.list']) {
        const v = decide({ kind: 'operation', toolId })
        assert.equal(v.action, 'approve', toolId)
        assert.equal(v.matchedRule?.ruleId, 'r1-kingdee-connector-approve')
    }
})

test('L4 风险默认：高风险写操作（用印申请 create）→ approve（r5）', () => {
    const v = decide({ kind: 'operation', toolId: 'oa-prod.seal.create' }, { applicant: '陈伟', days: 3 })
    assert.equal(v.action, 'approve')
    assert.equal(v.matchedRule?.ruleId, 'r5-high-risk-write-approve')
})

test('L4 风险默认：高风险导出（钉钉智能人事 export）→ approve（r6）', () => {
    const v = decide({ kind: 'operation', toolId: 'dingtalk-prod.hr.export' })
    assert.equal(v.action, 'approve')
    assert.equal(v.matchedRule?.ruleId, 'r6-high-risk-export-approve')
})

test('技能：命中规则的具体技能 → approve（r7）；未列出的技能 → defaultAction', () => {
    const hit = decide({ kind: 'skill', skillId: 'finance-voucher-skill' })
    assert.equal(hit.action, 'approve')
    assert.equal(hit.matchedRule?.ruleId, 'r7-skill-finance-voucher-approve')

    const miss = decide({ kind: 'skill', skillId: 'unlisted-skill' })
    assert.equal(miss.action, 'pass')
    assert.equal(miss.matchedRule, undefined)
})

test('提示词包：类型占位 → approve（r8）', () => {
    const v = decide({ kind: 'prompt-pack', packId: 'finance-period-close' })
    assert.equal(v.action, 'approve')
    assert.equal(v.matchedRule?.ruleId, 'r8-prompt-period-close-approve')
})

test('本期不支持的 kind（agent-reply）→ defaultAction，不匹配任何规则', () => {
    const v = decide({ kind: 'agent-reply', turnId: 'turn-1' })
    assert.equal(v.action, APPROVAL_POLICY.defaultAction)
    assert.equal(v.matchedRule, undefined)
})

test('catalog 缺失：L2 动作级照常命中（toolId 拆前缀），L4 规则退化不命中', () => {
    // L2：无需目录反查，仍 block
    const block = decide({ kind: 'operation', toolId: 'yonyou-prod.voucher.delete' }, undefined, false)
    assert.equal(block.action, 'block')

    // L4：需要 verb/risk 反查，catalog 缺失 → 不命中 → defaultAction
    const write = decide({ kind: 'operation', toolId: 'oa-prod.seal.create' }, undefined, false)
    assert.equal(write.action, APPROVAL_POLICY.defaultAction)
})

test('L3 参数操作符边界：非数值入参不命中参数规则', () => {
    const v = decide({ kind: 'operation', toolId: 'yonyou-prod.subject-balance.export' }, { rows: '很多' })
    assert.equal(v.action, 'pass')
})

test('匹配键完整性：同 action 不同连接器（voucher.export 只属用友）', () => {
    // 目录里只有 yonyou-prod 有 voucher.*；金蝶无 voucher → toolId 前缀拆分后 action 段不存在
    const v = decide({ kind: 'operation', toolId: 'yonyou-prod.voucher.export' }, undefined, false)
    assert.equal(v.action, 'approve')
})
