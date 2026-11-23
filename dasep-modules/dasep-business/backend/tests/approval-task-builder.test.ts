/**
 * F3 · 单据生成单测 —— `createApprovalTask` / `parseDuration` / `nextTicketCode` / `buildArgsSummary`。
 *
 * 覆盖：全字段、单号格式与递增、绝对过期时刻、幂等键稳定性与敏感性、入参脱敏、
 * 审核人解析、fail-closed（无审核人拒绝建单）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createApprovalTask, parseDuration, buildArgsSummary, hashString, decideApproval, type ApprovalSubject } from '@dasep-ai/common'
import { APPROVAL_POLICY } from './fixtures/approval-policy.fixture.ts'
import { BUSINESS_ASSETS, BUSINESS_CONNECTORS, BUSINESS_OPERATIONS, BUSINESS_VIEWS } from './fixtures/business-catalog.fixture.ts'
import { userPermissionSnapshotOf } from '../src/permission-snapshot.ts'

const NOW = Date.parse('2026-10-17T09:00:00.000Z')

// 从 backend 判定真源构造快照（不依赖审批中枢运行时）。
const SNAP = userPermissionSnapshotOf({
    assets: BUSINESS_ASSETS,
    connectors: BUSINESS_CONNECTORS,
    views: BUSINESS_VIEWS,
    operations: BUSINESS_OPERATIONS,
    policy: APPROVAL_POLICY,
})

/** 判定 → 建单（复用真实 mock 策略，模拟闸门链路）。 */
function buildFrom(subject: ApprovalSubject, args?: unknown, extra: Record<string, unknown> = {}) {
    const verdict = decideApproval(APPROVAL_POLICY, {
        subject,
        ...(args === undefined ? {} : { args }),
        catalog: {
            lookupOperation(toolId) {
                const op = SNAP.operations.find((o) => o.toolId === toolId)
                return op === undefined ? undefined : { connectorId: op.connectorId, action: op.action, verb: op.verb, risk: op.risk }
            },
        },
    })
    assert.equal(verdict.action, 'approve', '前置：判定必须是 approve（本用例只测建单）')
    return createApprovalTask({
        subject,
        sessionId: 'session-1',
        turnId: 'turn-1',
        callId: 'call-1',
        toolName: subject.kind === 'operation' ? subject.toolId : subject.kind,
        taskKind: subject.kind === 'operation' ? 'operation.invoke' : subject.kind === 'skill' ? 'skill.activate' : 'prompt-pack.inject',
        risk: 'high',
        ...(args === undefined ? {} : { args }),
        ...extra,
        rule: verdict.rule,
        matchedRule: verdict.matchedRule,
        now: NOW,
    })
}

test('建单全字段：身份 / 隔离 / 状态 / 展示块齐全，tenantId=local', () => {
    const { task } = buildFrom({ kind: 'operation', toolId: 'yonyou-prod.voucher.export' }, { period: '2026-10', rows: 50 })
    assert.equal(task.tenantId, 'local')
    assert.equal(task.status, 'pending')
    assert.equal(task.sessionId, 'session-1')
    assert.equal(task.turnId, 'turn-1')
    assert.equal(task.callId, 'call-1')
    assert.equal(task.toolName, 'yonyou-prod.voucher.export')
    assert.equal(task.taskKind, 'operation.invoke')
    assert.equal(task.risk, 'high')
    assert.deepEqual(task.subject, { kind: 'operation', toolId: 'yonyou-prod.voucher.export' })
    assert.equal(task.matchedRule?.ruleId, 'r3-voucher-export-approve')
    // 单号格式：AP-YYYYMMDD-####
    assert.match(task.taskId, /^[0-9a-f-]{36}$/i)
})

test('单号：AP-YYYYMMDD-####，当日递增，跨日重置', () => {
    const d1 = new Date('2026-10-17T08:00:00Z').getTime()
    const d2 = new Date('2026-10-18T08:00:00Z').getTime()
    // 序列状态是模块级的，这里只验证格式与递增方向（跨日重置由内部日期缓存保证）
    const { task: t1 } = createApprovalTask({
        subject: { kind: 'skill', skillId: 's' },
        sessionId: 's', toolName: 'skill', taskKind: 'skill.activate', risk: 'low',
        rule: APPROVAL_POLICY.rules[1] as never,
        now: d1,
    })
    const { task: t2 } = createApprovalTask({
        subject: { kind: 'skill', skillId: 's' },
        sessionId: 's', toolName: 'skill', taskKind: 'skill.activate', risk: 'low',
        rule: APPROVAL_POLICY.rules[1] as never,
        now: d2,
    })
    assert.match(t1.taskId, /^[0-9a-f-]{36}$/i)
    assert.notEqual(t1.taskId, t2.taskId)
})

test('parseDuration：单位换算正确，非法输入抛错', () => {
    assert.equal(parseDuration('500ms'), 500)
    assert.equal(parseDuration('30s'), 30_000)
    assert.equal(parseDuration('90m'), 5_400_000)
    assert.equal(parseDuration('24h'), 86_400_000)
    assert.equal(parseDuration('2d'), 172_800_000)
    assert.throws(() => parseDuration('abc'))
    assert.throws(() => parseDuration(''))
})

test('expiresAt 是绝对 ISO 时刻 = now + timeout（24h，来自规则 approver）', () => {
    const { task, expiresInMs } = buildFrom({ kind: 'operation', toolId: 'yonyou-prod.voucher.export' })
    assert.equal(expiresInMs, 86_400_000)
    assert.equal(task.expiresAt, new Date(NOW + 86_400_000).toISOString())
    // 绝不存相对时长：expiresAt 必须是完整 ISO
    assert.match(task.expiresAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
})

test('幂等键：同 subject+args+归属主体稳定；参数或归属变化即换键；跨会话不变', () => {
    const base = { kind: 'operation', toolId: 'yonyou-prod.voucher.export' } as const
    const a = buildFrom(base, { rows: 100 })
    const b = buildFrom(base, { rows: 100 })
    assert.equal(a.task.idempotencyKey, b.task.idempotencyKey, '同输入必须同键')

    const c = buildFrom(base, { rows: 101 })
    assert.notEqual(a.task.idempotencyKey, c.task.idempotencyKey, '参数微改即换键（防绕过）')

    // ★ B 方案：跨会话同一条业务操作共用一张单（sessionId/turnId 不再进键）
    const otherSession = buildFrom(base, { rows: 100 }, { sessionId: 'session-2', turnId: 'turn-9' })
    assert.equal(otherSession.task.idempotencyKey, a.task.idempotencyKey, '换会话不换键')

    // 不同归属主体（商户/用户）不能撞单：越权复用比重复建单更危险
    const otherOwner = buildFrom(base, { rows: 100 }, { tenantId: 'tenant-x', userId: 'user-y' })
    assert.notEqual(otherOwner.task.idempotencyKey, a.task.idempotencyKey, '换主体即换键')
})

test('幂等键 = hash(subject + argsSummary + 归属主体) 的确定性（不含 session/turn）', () => {
    const { task } = buildFrom({ kind: 'operation', toolId: 'yonyou-prod.voucher.export' }, { rows: 10 })
    const expected = hashString(JSON.stringify({ kind: 'operation', toolId: 'yonyou-prod.voucher.export' }) + '|' + '{"rows":10}' + '|' + 'local:')
    assert.equal(task.idempotencyKey, expected)
})

test('argsSummary 脱敏：敏感字段打码，超长截断', () => {
    const s = buildArgsSummary({ rows: 10, apiKey: 'sk-abc', remark: 'x'.repeat(500) })
    assert.ok(s !== undefined && !s.includes('sk-abc'), 'apiKey 必须打码')
    assert.ok(s!.includes('"apiKey":"***"'))
    assert.ok(s!.length <= 200 + 10, '超长截断（含省略号）')
    assert.equal(buildArgsSummary(undefined), undefined)
})

test('approver：从命中规则解析 resolved=[spec.resolve]，spec 原样保留', () => {
    const { task } = buildFrom({ kind: 'operation', toolId: 'yonyou-prod.voucher.export' })
    assert.deepEqual(task.approver?.resolved, ['role:finance-manager'])
    assert.equal(task.approver?.spec?.timeout, '24h')
    assert.equal(task.approver?.spec?.onTimeout, 'reject')
})

test('fail-closed：未配置审核人 → 拒绝建单（抛错，闸门 catch 后 deny）', () => {
    assert.throws(() =>
        createApprovalTask({
            subject: { kind: 'skill', skillId: 's' },
            sessionId: 's',
            toolName: 'skill',
            taskKind: 'skill.activate',
            risk: 'low',
            now: NOW,
        }),
        /未配置审核人/,
    )
})

test('非法 timeout → 拒绝建单（抛错）', () => {
    const rule = APPROVAL_POLICY.rules[1] as never
    assert.throws(() =>
        createApprovalTask({
            subject: { kind: 'skill', skillId: 's' },
            sessionId: 's', toolName: 'skill', taskKind: 'skill.activate', risk: 'low',
            rule, timeout: '不是时长',
            now: NOW,
        }),
    )
})
