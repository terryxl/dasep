/**
 * 授权 × 审批联合判定单测（T1，§6.7）—— 每个操作 = 「是否可见」×「是否需要审核」。
 *
 * 链路 = `decideToolExecution`（授权 deny/无条目 → unauthorized；allow → 审批 approve/pass）。
 * 数据 = 真实 mock 快照（`fetchUserPermissionSnapshot`）+ 真实目录 catalog。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    createAuthorizationAccess,
    decideToolExecution,
    type ApprovalCatalogLookup,
    type ApprovalSubject,
} from '../../dasep-common/dist/index.js'
import { APPROVAL_POLICY } from '../../dasep-modules/dasep-business/backend/src/approval/approval-policy.ts'
import { BUSINESS_ASSETS, BUSINESS_CONNECTORS, BUSINESS_OPERATIONS, BUSINESS_VIEWS } from '../../dasep-modules/dasep-business/backend/src/approval/business-catalog.ts'
import { userPermissionSnapshotOf } from '../data/permission-snapshot.ts'

// 从 backend 判定真源构造快照（不依赖审批中枢运行时）。
const SNAP = userPermissionSnapshotOf({
    assets: BUSINESS_ASSETS,
    connectors: BUSINESS_CONNECTORS,
    views: BUSINESS_VIEWS,
    operations: BUSINESS_OPERATIONS,
    policy: APPROVAL_POLICY,
})
const AUTH = createAuthorizationAccess(SNAP.assets)

/** 真实目录 → catalog（L4 反查 verb / risk）。 */
const CATALOG: ApprovalCatalogLookup = {
    lookupOperation(toolId) {
        const op = SNAP.operations.find((o) => o.toolId === toolId)
        if (op === undefined) return undefined
        return { connectorId: op.connectorId, action: op.action, verb: op.verb, risk: op.risk }
    },
}

function decide(subject: ApprovalSubject, args?: unknown) {
    return decideToolExecution({ policy: SNAP.approvalPolicy, auth: AUTH, entries: SNAP.assets, subject, args, catalog: CATALOG })
}

/* ── operation：无条目 = 拒绝（fail-closed）────────────────────────────────────── */

test('operation 没配置（科目余额表 delete 无授权条目）→ unauthorized 拒绝', () => {
    const v = decide({ kind: 'operation', toolId: 'yonyou-prod.subject-balance.delete' }, { id: '1001' })
    assert.equal(v.action, 'unauthorized')
})

test('operation 显式 deny（多维表格 list）→ unauthorized 拒绝（deny 压过 allow）', () => {
    const v = decide({ kind: 'operation', toolId: 'feishu-prod.bitable.list' }, {})
    assert.equal(v.action, 'unauthorized')
})

/* ── operation：allow → 审批判定（pass / approve）─────────────────────────────── */

test('operation allow + 未命中规则（科目余额表 list，只读）→ pass 放行', () => {
    const v = decide({ kind: 'operation', toolId: 'yonyou-prod.subject-balance.list' }, { page: 1 })
    assert.equal(v.action, 'pass')
    assert.equal(v.matchedRule, undefined)
})

test('operation allow + r5（科目余额表 update = 写类高危）→ approve 建单（可操作但需审核）', () => {
    const v = decide({ kind: 'operation', toolId: 'yonyou-prod.subject-balance.update' }, { id: '1001', level: 2 })
    assert.equal(v.action, 'approve')
    assert.equal(v.matchedRule?.ruleId, 'r5-high-risk-write-approve')
})

/* ── skill / prompt：无条目 = 拒绝；allow + approve 规则 = 建单 ─────────────────── */

test('skill 没配置 → unauthorized 拒绝', () => {
    const v = decide({ kind: 'skill', skillId: 'not-installed-skill' })
    assert.equal(v.action, 'unauthorized')
})

test('skill allow + r7 → approve（技能激活门槛式审核）', () => {
    const v = decide({ kind: 'skill', skillId: 'finance-voucher-skill' })
    assert.equal(v.action, 'approve')
    assert.equal(v.matchedRule?.ruleId, 'r7-skill-finance-voucher-approve')
})

test('prompt allow + r8 → approve（提示词包注入需审核，物理接缝本期未接）', () => {
    const v = decide({ kind: 'prompt-pack', packId: 'finance-period-close' })
    assert.equal(v.action, 'approve')
    assert.equal(v.matchedRule?.ruleId, 'r8-prompt-period-close-approve')
})

/* ── connector：deny 一票否决；无 deny = 可用（可见性已由 operation 表达） ───────── */

test('连接器级 deny（企业微信）→ unauthorized 拒绝', () => {
    const v = decide({ kind: 'connector', connectorId: 'wecom-prod' })
    assert.equal(v.action, 'unauthorized')
})

test('连接器 allow + r1（金蝶）→ approve（连接器级审核）', () => {
    const v = decide({ kind: 'connector', connectorId: 'kingdee-prod' })
    assert.equal(v.action, 'approve')
    assert.equal(v.matchedRule?.ruleId, 'r1-kingdee-connector-approve')
})

/* ── 本期不审：agent-reply / policy-change → 放行不建单 ────────────────────────── */

test('agent-reply（本期不审）→ 走 defaultAction（pass）', () => {
    const v = decide({ kind: 'agent-reply', turnId: 't1' })
    assert.equal(v.action, 'pass')
})
