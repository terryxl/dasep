/**
 * 第二步业务审批架构 —— 模块工具链路端到端冒烟（进程内，不启前端/DSH）。
 * 随模块存放（dasep-business/backend/tests），只引用模块自身 src 与上层包契约，
 * **不反向引用 dasep-desktop**（壳侧禁止 import dasep-modules 源码）。
 *
 * 链路：聊天发起（模拟）→ 模块审核 dispatch（businessDispatchHandler 判定+建单挂起）
 *      → 模块审核 channel 裁决（ticket/respond）→ runApprovedEffect 自动执行
 *      → publishResult 结果下行 → Host onNotice 接收；外加 mock 数据加载（queryTable）。
 *
 * 装配镜像生产（dasep-approval-store + dasep-business backend apply）：
 * - 审批单存储用**临时库**（os.tmpdir 下唯一目录，createApprovalTaskStore），不碰真实 main.db；
 * - 审批中枢单例 setApprovalCenter({ store, registry } stub) —— dispatch/channel 惰性取用；
 * - 模块审批注册表单例 setModuleApprovalRegistry + register(dasep.business)；
 * - 判定真源经 buildBusinessWriteRegistrations 注册进 registry，businessDecisionData 才能聚合到 policy。
 *
 * import：dasep-common / dasep-core / dasep-storage 经包名（backend 依赖 workspace:*，
 * node_modules 软链 + dist 产物）；模块 src 经相对路径（.ts 后缀，Node type-strip 可直接跑）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApprovalDispatchInput, ApprovalResultNotice } from '@dasep-ai/common'
import { createAppDbAt, ensureApprovalTaskSchema, createApprovalTaskStore } from '@dasep-ai/storage'
import { createModuleApprovalRegistry, setModuleApprovalRegistry, getModuleApprovalRegistry, setApprovalCenter, createApprovalToolRegistry, type ApprovalCenter, type ApprovalToolRegistration } from '@dasep-ai/core'
import { businessDispatchHandler } from '../src/approval/dispatch.ts'
import { BUSINESS_APPROVAL_CHANNEL, businessApprovalChannelMethods } from '../src/approval/approval-channel.ts'
import { executeLocal } from '../src/approval-runner.ts'
import { buildBusinessWriteRegistrations } from '../src/approval/register.ts'
import { queryTable, listTables } from '../src/table-query.ts'
// ★ 目录样本（生产目录来自真实表 + 契约）；本文件验的是 **SaaS** 审批链路
import './fixtures/business-catalog.fixture.ts'

process.env.DASEP_DEPLOY_MODE = 'saas'

/** Windows 上 SQLite WAL 的 -wal/-shm 句柄在 db.close() 后可能延迟释放 → rmSync 偶发 EBUSY。同步重试。 */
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

let notices: ApprovalResultNotice[] = []

test('模块工具链路：dispatch 建单 → channel 裁决 → 结果下行 → mock 数据加载', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-flow-'))
  t.after(() => cleanup(dir))

  // ── 审批单存储（临时库）──────────────────────────────────────────────
  const db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureApprovalTaskSchema(db)
  const store = createApprovalTaskStore(db)

  // ── 审批中枢单例 stub（dispatch/channel 惰性取 store + registry）──────
  const registry = createApprovalToolRegistry()
  for (const reg of buildBusinessWriteRegistrations()) {
    // P1-4 起「只有审核人本人能裁决」：本用例模拟 SaaS 多用户，单据审核人是 `role:finance-manager`
    // （fixture 的 r5），所以把当前登录主体的角色补上 finance-manager —— 否则裁决会被正确拒绝。
    const scopePatch = {
      roles: [...((reg.policy?.roles ?? []) as readonly string[]), 'finance-manager'],
    }
    registry.register(
      (reg.policy === undefined
        ? reg
        : { ...reg, policy: { ...reg.policy, ...scopePatch } }) as ApprovalToolRegistration,
    )
  }
  setApprovalCenter({ store, registry } as unknown as ApprovalCenter)

  // ── 模块审批注册表（镜像 backend apply：注册 dasep.business 模块）──────
  notices = []
  const reg = createModuleApprovalRegistry()
  setModuleApprovalRegistry(reg)
  reg.onNotice((notice) => {
    notices.push(notice)
  })
  reg.register({
    moduleId: 'dasep.business',
    approvalChannel: BUSINESS_APPROVAL_CHANNEL,
    toolIds: [...buildBusinessWriteRegistrations().map((r) => r.toolId), 'dasep_table_update', 'dasep_table_delete'],
    dispatch: businessDispatchHandler,
    executeLocal,
  })
  assert.equal(getModuleApprovalRegistry(), reg, '单例应取到刚装配的注册表')

  // ── ① mock 数据加载：listTables 三张表 + 科目余额表可查 ────────────────
  const tables = listTables()
  assert.equal(tables.length, 3, '业务 mock 三张表（科目余额表/凭证/客户档案）应可列出')
  const bal = queryTable('yonyou-prod.subject-balance', { limit: 2 })
  assert.ok(bal.rows.length > 0, '科目余额表应有 mock 行')
  assert.ok(tables.some((x) => x.title === '科目余额表'), '科目余额表在系统清单中')

  // ── ② 聊天发起写操作 → 模块审核 dispatch：判定 + 建单挂起 ─────────────
  const input: ApprovalDispatchInput = {
    moduleId: 'dasep.business',
    toolId: 'dasep_table_update',
    subject: { kind: 'operation', toolId: 'dasep_table_update' },
    args: { table: 'yonyou-prod.subject-balance', id: 'MOCK-0001', patch: { level: 2 }, reason: '冒烟测试' },
    sessionId: 'sess-smoke',
    callId: 'call-1',
    turnId: 'turn-1',
  }
  const dispatched = await getModuleApprovalRegistry()?.dispatchForTool('dasep_table_update', input)
  assert.ok(dispatched, 'dispatchForTool 应命中注册模块')
  assert.equal(dispatched!.verdict, 'approve-required', '科目余额表 update 命中 r5 高风险写 → 需人工审核')
  assert.ok(dispatched!.taskId, '建单应返回 taskId')
  assert.ok(dispatched!.ticketCode, '建单应返回 ticketCode（单号）')
  assert.match(dispatched!.reason ?? '', /已提交人工审核/, 'approve-required 文案应告知已提交审核')
  const taskId = dispatched!.taskId!

  // 单据真实落库（pending）
  const created = await store.get(taskId)
  assert.ok(created, '单据应落库')
  assert.equal(created!.status, 'pending', '挂起单为 pending')

  // ── ③ 模块审核 channel 裁决：同意 → 自动执行 + 结果下行 ───────────────
  const methods = businessApprovalChannelMethods()
  const respond = await methods['ticket/respond']({ taskId, approve: true, by: 'role:admin', comment: '同意' })
  assert.equal(respond.ok, true, `裁决应成功：${JSON.stringify(respond)}（审核人=${JSON.stringify(created!.approver)}）`)
  assert.equal(respond.status, 'approved', '同意 → approved')
  assert.ok((respond as { effect?: unknown }).effect !== undefined, '批后应自动执行（effect 非空）')

  // ── ④ 结果下行：publishResult → Host onNotice 收到 ───────────────────
  assert.equal(notices.length, 1, 'onNotice 应收到一条结果下行')
  assert.equal(notices[0]!.status, 'approved', '下行状态 approved')
  assert.equal(notices[0]!.moduleId, 'dasep.business', '下行携带模块 id')
  assert.equal(notices[0]!.taskId, taskId, '下行携带 taskId')
  assert.ok(notices[0]!.effect !== undefined, '下行携带执行结果 effect')

  // ── ⑤ 单据终态 + 执行确实改了 mock 数据 ───────────────────────────────
  const after = await store.get(taskId)
  assert.equal(after!.status, 'approved', '单据终态 approved')
  const row = queryTable('yonyou-prod.subject-balance', { filter: [{ field: 'level', op: 'eq', value: 2 }], limit: 1 })
  assert.equal(row.rows[0]!.level, 2, 'approved 后 mock 数据 level 应已更新为 2')

  // ── ⑥ 拒绝路径：驳回 → 不执行 + 下行 rejected ─────────────────────────
  setApprovalCenter({ store, registry } as unknown as ApprovalCenter)
  const input2: ApprovalDispatchInput = {
    moduleId: 'dasep.business',
    toolId: 'dasep_table_update',
    subject: { kind: 'operation', toolId: 'dasep_table_update' },
    args: { table: 'yonyou-prod.subject-balance', id: 'MOCK-0001', patch: { level: 3 }, reason: '冒烟-驳回' },
    sessionId: 'sess-smoke-2',
    callId: 'call-2',
    turnId: 'turn-2',
  }
  const dispatched2 = await getModuleApprovalRegistry()?.dispatchForTool('dasep_table_update', input2)
  assert.equal(dispatched2!.verdict, 'approve-required', '第二单同样需审核')
  const beforeReject = await store.get(dispatched2!.taskId!)
  const reject = await methods['ticket/respond']({ taskId: dispatched2!.taskId!, approve: false, by: 'role:admin', comment: '不同意' })
  assert.equal(reject.status, 'rejected', '驳回 → rejected')
  const afterReject = await store.get(dispatched2!.taskId!)
  assert.equal(afterReject!.status, 'rejected', '驳回单终态 rejected')
  assert.equal((await store.get(dispatched2!.taskId!))?.status, 'rejected')
  const rowAfterReject = queryTable('yonyou-prod.subject-balance', { filter: [{ field: 'level', op: 'eq', value: 2 }], limit: 1 })
  assert.equal(rowAfterReject.rows[0]!.level, 2, '驳回后数据不变（level 仍 2）')
  assert.equal(notices.length, 2, 'onNotice 应收到第二条下行')
  assert.equal(notices[1]!.status, 'rejected', '第二条为 rejected')
  assert.ok(beforeReject !== undefined, '驳回前单据存在')
})

test('无权限分支：科目余额表 delete（未配置能力）→ dispatch block 不建单', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-flow-block-'))
  t.after(() => cleanup(dir))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureApprovalTaskSchema(db)
  const store = createApprovalTaskStore(db)
  const registry = createApprovalToolRegistry()
  for (const reg of buildBusinessWriteRegistrations()) registry.register(reg as ApprovalToolRegistration)
  setApprovalCenter({ store, registry } as unknown as ApprovalCenter)
  const reg = createModuleApprovalRegistry()
  setModuleApprovalRegistry(reg)
  reg.register({
    moduleId: 'dasep.business',
    approvalChannel: BUSINESS_APPROVAL_CHANNEL,
    toolIds: ['dasep_table_update', 'dasep_table_delete'],
    dispatch: businessDispatchHandler,
    executeLocal,
  })
  const input: ApprovalDispatchInput = {
    moduleId: 'dasep.business',
    toolId: 'dasep_table_delete',
    subject: { kind: 'operation', toolId: 'dasep_table_delete' },
    args: { table: 'yonyou-prod.subject-balance', id: 'MOCK-0001' },
    sessionId: 'sess-smoke-block',
    callId: 'call-3',
    turnId: 'turn-3',
  }
  const dispatched = await getModuleApprovalRegistry()?.dispatchForTool('dasep_table_delete', input)
  assert.equal(dispatched!.verdict, 'block', '未配置 delete 能力 → block')
  assert.match(dispatched!.reason ?? '', /unauthorized/, 'block 文案带 [unauthorized]')
  const pending = await store.listPending()
  assert.equal(pending.length, 0, 'block 不建单')
})
