/**
 * 闸门 HITL 分支测试（F5）：四类归一 + 判定 + 建单挂起（真实 mock 策略 + 临时库）。
 *
 * 链路 = 生产装配的镜像：`fetchUserPermissionSnapshot()`（mock 快照，含 8 条策略）
 * + `createApprovalTaskStore`（临时库）→ `applyApprovalGate`。
 *
 * 覆盖：r1 连接器级 approve（kingdee）、r7 技能门槛式 approve、r2 凭证删除 block、
 * r3 凭证导出 approve、L4 高危写 approve、pass 放行、幂等复用单号、快照缺失放行、
 * 存储未就绪 fail-closed。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppDbAt, ensureApprovalTaskSchema, createApprovalTaskStore } from '../../dasep-storage/dist/index.js'
import { APPROVAL_POLICY } from '../../dasep-modules/dasep-business/backend/src/approval/approval-policy.ts'
import { BUSINESS_ASSETS, BUSINESS_CONNECTORS, BUSINESS_OPERATIONS, BUSINESS_VIEWS } from '../../dasep-modules/dasep-business/backend/src/approval/business-catalog.ts'
import { userPermissionSnapshotOf } from '../data/permission-snapshot.ts'
import { applyApprovalGate, toApprovalSubject } from '../../dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts'
import type { ApprovalGateDeps } from '../../dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts'

// 从 backend 判定真源构造快照（不依赖审批中枢运行时；与生产 fetchUserPermissionSnapshot 同构）。
const SNAP = userPermissionSnapshotOf({
    assets: BUSINESS_ASSETS,
    connectors: BUSINESS_CONNECTORS,
    views: BUSINESS_VIEWS,
    operations: BUSINESS_OPERATIONS,
    policy: APPROVAL_POLICY,
})

function cleanup(dir: string): void {
    const nap = new Int32Array(new SharedArrayBuffer(4))
    for (let i = 0; i < 8; i += 1) {
        try {
            rmSync(dir, { recursive: true, force: true })
            return
        } catch {
            Atomics.wait(nap, 0, 0, 60)
        }
    }
}

/** 组装依赖：快照恒为真实 mock；store 可换（null = 未就绪）。 */
async function makeDeps(store: ReturnType<typeof createApprovalTaskStore> | null): Promise<{ deps: ApprovalGateDeps; dir: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-gate-'))
    if (store === null) return { deps: { fetchPermissionSnapshot: () => SNAP, getApprovalTaskStore: () => null }, dir }
    return {
        deps: { fetchPermissionSnapshot: () => SNAP, getApprovalTaskStore: () => store },
        dir,
    }
}

function gateInput(name: string, args: unknown) {
    return { name, args, mode: 'workspace-write' as const }
}

async function runGate(deps: ApprovalGateDeps, name: string, args: unknown, sessionId = 'sess-gate') {
    let nextCalled = false
    const result = await applyApprovalGate(gateInput(name, args), { name, args, sessionId }, deps, async () => {
        nextCalled = true
        return 'NEXT'
    })
    return { result, nextCalled }
}

test('归一：skill / operation / connector / 未知 / prompt-pack', () => {
    // 技能激活：内核 skill 工具，技能名在 args.name
    assert.deepEqual(toApprovalSubject('skill', { name: 'finance-voucher-skill' }, SNAP), { kind: 'skill', skillId: 'finance-voucher-skill' })
    assert.equal(toApprovalSubject('skill', {}, SNAP), undefined)
    // MCP operation：以 connectorId 前缀识别（toolId = connectorId.action）
    assert.deepEqual(toApprovalSubject('yonyou-prod.voucher.export', {}, SNAP), { kind: 'operation', toolId: 'yonyou-prod.voucher.export' })
    // 连接器主体（罕见形态）
    assert.deepEqual(toApprovalSubject('kingdee-prod', {}, SNAP), { kind: 'connector', connectorId: 'kingdee-prod' })
    // 未知调用 / 提示词包（注入式，本期不接）→ 不归一
    assert.equal(toApprovalSubject('write', {}, SNAP), undefined)
    assert.equal(toApprovalSubject('finance-period-close', {}, SNAP), undefined)
})

test('approve：技能门槛式（r7）→ 建单挂起 deny，reason 带单号，单据落库 pending', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    const { result, nextCalled } = await runGate(deps, 'skill', { name: 'finance-voucher-skill' })
    assert.equal(nextCalled, false)
    assert.equal(result.kind, 'deny')
    const reason = result.reason as string
    assert.match(reason, /已提交人工审核（单号 AP-\d{8}-\d{4}）/)

    // 单据真实落库：pending + approver=ADMIN + subject=skill + 身份来自快照 scope
    const tickets = await store.listBySession('sess-gate')
    assert.equal(tickets.length, 1)
    assert.equal(tickets[0].status, 'pending')
    assert.equal(tickets[0].subject.kind, 'skill')
    assert.equal(tickets[0].approver?.resolved[0], 'role:admin')
    assert.equal(tickets[0].matchedRule?.ruleId, 'r7-skill-finance-voucher-approve')
    assert.equal(tickets[0].tenantId, 'merchant-demo')
    assert.equal(tickets[0].userId, 'user-chenwei')
    assert.equal(tickets[0].departmentId, 'dept-finance')
    await db.close()
    cleanup(dir)
})

test('approve：幂等复用单号 —— 同会话同参数再次触发不重复建单', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    const first = await runGate(deps, 'yonyou-prod.voucher.export', { format: 'xlsx' }, 'sess-gate')
    const second = await runGate(deps, 'yonyou-prod.voucher.export', { format: 'xlsx' }, 'sess-gate')
    assert.equal(first.result.kind, 'deny')
    assert.equal(second.result.kind, 'deny')
    // 同一单号（幂等键命中）
    const m1 = /单号 (AP-\d{8}-\d{4})/.exec(first.result.reason as string)![1]
    const m2 = /单号 (AP-\d{8}-\d{4})/.exec(second.result.reason as string)![1]
    assert.equal(m1, m2)

    const tickets = await store.listBySession('sess-gate')
    assert.equal(tickets.length, 1) // 未重复建单
    await db.close()
    cleanup(dir)
})

test('block：凭证删除（r2 mandatory）→ deny，不建单', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    const { result, nextCalled } = await runGate(deps, 'yonyou-prod.voucher.delete', { id: 'v-001' })
    assert.equal(nextCalled, false)
    assert.equal(result.kind, 'deny')
    assert.match(result.reason as string, /业务审批策略禁止/)
    const tickets = await store.listBySession('sess-gate')
    assert.equal(tickets.length, 0)
    await db.close()
    cleanup(dir)
})

test('approve：连接器级（r1 kingdee）→ 建单；L4 高危写（r5）→ 建单', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    // kingdee 下实体是 gl（总账），gl.create 有授权 → 命中 r1 连接器级 approve
    const kingdee = await runGate(deps, 'kingdee-prod.gl.create', { no: 'KD-1' }, 'sess-a')
    assert.equal(kingdee.result.kind, 'deny')
    assert.equal(kingdee.nextCalled, false)
    const kt = (await store.listBySession('sess-a'))[0]
    assert.equal(kt.matchedRule?.ruleId, 'r1-kingdee-connector-approve')
    assert.equal(kt.approver?.resolved[0], 'role:finance-manager')

    const highWrite = await runGate(deps, 'yonyou-prod.voucher.update', { id: 'v-9' }, 'sess-b')
    assert.equal(highWrite.result.kind, 'deny')
    const ht = (await store.listBySession('sess-b'))[0]
    assert.equal(ht.matchedRule?.ruleId, 'r5-high-risk-write-approve')
    await db.close()
    cleanup(dir)
})

test('pass：未命中规则（只读 / 低风险）→ 放行不建单', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    // 目录里只读查询（verb=query）且非 kingdee → 无规则命中 → pass
    const { result, nextCalled } = await runGate(deps, 'yonyou-prod.voucher.list', { page: 1 })
    assert.equal(nextCalled, true)
    assert.equal(result, 'NEXT')
    const tickets = await store.listBySession('sess-gate')
    assert.equal(tickets.length, 0)
    await db.close()
    cleanup(dir)
})

test('快照缺失 → 业务门不开启（放行）；存储未就绪 → fail-closed deny', async () => {
    // 快照缺失
    const dir1 = mkdtempSync(join(tmpdir(), 'dasep-gate-'))
    const missing: ApprovalGateDeps = { fetchPermissionSnapshot: () => null, getApprovalTaskStore: () => null }
    const pass = await runGate(missing, 'yonyou-prod.voucher.export', {}, 'sess-x')
    assert.equal(pass.nextCalled, true)
    cleanup(dir1)

    // 判定 approve 但存储未就绪 → deny（fail-closed，绝不静默放行）
    const dir2 = mkdtempSync(join(tmpdir(), 'dasep-gate-'))
    const noStore: ApprovalGateDeps = { fetchPermissionSnapshot: () => SNAP, getApprovalTaskStore: () => null }
    const blocked = await runGate(noStore, 'yonyou-prod.voucher.export', {}, 'sess-y')
    assert.equal(blocked.nextCalled, false)
    assert.equal(blocked.result.kind, 'deny')
    assert.match(blocked.result.reason as string, /审批服务未就绪/)
    cleanup(dir2)
})

/* ─────────────────────────────────────────────── 授权 × 审批联合判定（§6.7，2026-10-17） */

test('无权限（未配置）：科目余额表 delete 没配置 → 直接拒绝，不建单（A2）', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    // 幻觉调用目录里不存在的 delete（用户语义：没配置 = 直接拒绝）
    const { result, nextCalled } = await runGate(deps, 'yonyou-prod.subject-balance.delete', { id: '1001' })
    assert.equal(nextCalled, false)
    assert.equal(result.kind, 'deny')
    assert.match(result.reason as string, /没有权限/)
    const tickets = await store.listBySession('sess-gate')
    assert.equal(tickets.length, 0) // 拒绝不建单
    await db.close()
    cleanup(dir)
})

test('无权限（能力已移除）：科目余额表 export 不可下载 → 直接拒绝，不建单（B1）', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    // 「前十条存 excel」→ export 调用：能力已从目录移除（无授权条目）→ 拒绝；
    // 即便 rows=10 未达 r4 阈值也到不了审批层（授权先拦）
    const { result, nextCalled } = await runGate(deps, 'yonyou-prod.subject-balance.export', { rows: 10 })
    assert.equal(nextCalled, false)
    assert.equal(result.kind, 'deny')
    assert.match(result.reason as string, /没有权限/)
    const tickets = await store.listBySession('sess-gate')
    assert.equal(tickets.length, 0)
    await db.close()
    cleanup(dir)
})

test('无权限（未配置）：科目余额表 update 有配置 → 可操作但需审核（r5 建单）（A1 改造后）', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    // 「把这条数据的级次改成 2」→ update 调用：已授权（按钮可见）+ r5（写类高危）→ 建单挂起
    const { result, nextCalled } = await runGate(deps, 'yonyou-prod.subject-balance.update', { id: '1001', level: 2 })
    assert.equal(nextCalled, false)
    assert.equal(result.kind, 'deny')
    assert.match(result.reason as string, /已提交人工审核（单号 AP-\d{8}-\d{4}）/)
    const tickets = await store.listBySession('sess-gate')
    assert.equal(tickets.length, 1)
    assert.equal(tickets[0].status, 'pending')
    assert.equal(tickets[0].matchedRule?.ruleId, 'r5-high-risk-write-approve')
    assert.equal(tickets[0].tenantId, 'merchant-demo')
    assert.equal(tickets[0].userId, 'user-chenwei')
    assert.equal(tickets[0].departmentId, 'dept-finance')
    await db.close()
    cleanup(dir)
})

test('有权限直接放行：科目余额表 list（可查看检索）→ 不建单（B2）', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    const { result, nextCalled } = await runGate(deps, 'yonyou-prod.subject-balance.list', { page: 1, pageSize: 10 })
    assert.equal(nextCalled, true)
    assert.equal(result, 'NEXT')
    const tickets = await store.listBySession('sess-gate')
    assert.equal(tickets.length, 0)
    await db.close()
    cleanup(dir)
})

test('显式 deny 拦截（越权修复）：feishu 多维表格 list 被 deny → 直接拒绝不建单', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    // 页面隐藏了按钮（deny 条目），模型若幻觉调用 → 闸门直接拒（原先会 pass 放行 = 越权）
    const { result, nextCalled } = await runGate(deps, 'feishu-prod.bitable.list', { page: 1 })
    assert.equal(nextCalled, false)
    assert.equal(result.kind, 'deny')
    assert.match(result.reason as string, /没有权限/)
    const tickets = await store.listBySession('sess-gate')
    assert.equal(tickets.length, 0)
    await db.close()
    cleanup(dir)
})

test('连接器级 deny 一票否决：企业微信 → 直接拒绝不建单', async () => {
    const db = createAppDbAt(join(mkdtempSync(join(tmpdir(), 'dasep-gate-')), 't.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const { deps, dir } = await makeDeps(store)

    const { result, nextCalled } = await runGate(deps, 'wecom-prod', {}, 'sess-gate')
    assert.equal(nextCalled, false)
    assert.equal(result.kind, 'deny')
    assert.match(result.reason as string, /没有权限/)
    const tickets = await store.listBySession('sess-gate')
    assert.equal(tickets.length, 0)
    await db.close()
    cleanup(dir)
})
