/**
 * `approval/ticket-respond` 的**审核人校验**（跨模块统一口径）。
 *
 * ## 背景
 *
 * 右上角任务中心 / 审批中心页都走 Host 通用通道 `dasep-tools`；业务模块设置页走模块自己的
 * channel 并已带「审核人不是你，不能裁决」校验。此前通用通道只校验状态 + 乐观锁
 * ⇒ 任何登录用户都能批别人名下的单，两条通道口径不一致。
 *
 * ## 采取的口径（刻意保守）
 *
 * - 单据带 `approver.resolved` ⇒ 用注入的当前主体 `matchesApprover` 校验，不符则拒；
 * - 单据**没有** `approver`（旧单 / 非业务模块单）⇒ 放行（与「旧单不隐藏」一致）；
 * - 未注入主体 / 主体取不到 ⇒ 放行（避免旧环境把通道锁死）。
 *
 * 运行：`node --test dasep-core/tests/ticket-approver-guard.test.ts`（读 dasep-core/dist）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDasepToolsController } from '@dasep-ai/core'
import {
  DASEP_TOOLS_METHODS,
  type ApprovalTask,
  type IApprovalTaskStore,
  type PermissionScope,
} from '@dasep-ai/common'

/** 内存版审核单 DAO（只实现本用例用到的部分；支持 1..N 张单）。 */
function memoryStore(...tasks: ApprovalTask[]): IApprovalTaskStore {
  const records = new Map(tasks.map((t) => [t.taskId, { ...t }]))
  const updateStatus: IApprovalTaskStore['updateStatus'] = async (taskId, patch, expectedRevision) => {
    const current = records.get(taskId)
    if (current === undefined || current.revision !== expectedRevision) return false
    records.set(taskId, {
      ...current,
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(patch.decision === undefined ? {} : { decision: patch.decision }),
      ...(patch.decisionSource === undefined ? {} : { decisionSource: patch.decisionSource }),
      revision: current.revision + 1,
    })
    return true
  }
  const all = () => [...records.values()]
  return {
    insert: async () => ({ ok: false } as never),
    listBySession: async (sessionId) => all().filter((t) => t.sessionId === sessionId),
    listPending: async () => all().filter((t) => t.status === 'pending'),
    listRecent: async () => all(),
    get: async (taskId) => records.get(taskId),
    findLive: async () => undefined,
    updateStatus,
    markConsumed: async () => false,
    remove: async () => true,
  }
}

/** 一张 pending 单（业务审核单的最小形状）。 */
function ticket(overrides: Partial<ApprovalTask> = {}): ApprovalTask {
  return {
    taskId: 'task-guard-1',
    ticketCode: 'AP-20261123-0001',
    tenantId: 'local',
    subject: { kind: 'operation', toolId: 'yonyou-prod.voucher.delete' },
    sessionId: 'page',
    toolName: 'yonyou-prod.voucher.delete',
    askedAt: Date.now(),
    taskKind: 'operation.invoke',
    risk: 'high',
    status: 'pending',
    revision: 1,
    idempotencyKey: 'idem-guard-1',
    expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    ...overrides,
  }
}

const scopeOf = (roles: readonly string[]): PermissionScope => ({
  merchantId: 'local',
  departmentId: 'local',
  userId: 'local-user',
  roles,
})

test('审核人不符 ⇒ 拒绝裁决（不再"谁点谁批"）', async () => {
  const tools = createDasepToolsController({
    getApprovalTaskStore: () => memoryStore(ticket({ approver: { resolved: ['role:finance-manager'], spec: { resolve: 'role:finance-manager', timeout: '24h', onTimeout: 'reject' } } })),
    getCurrentApprovalScope: () => scopeOf(['finance-operator']),
  })
  const res = await tools.methods[DASEP_TOOLS_METHODS.approvalTicketRespond]({ taskId: 'task-guard-1', approve: true })
  assert.equal(res.ok, false)
  assert.match(String(res.error), /审核人不是你/)
  assert.equal(res.status, 'pending', '被拒后单据状态不变')
})

test('审核人匹配 ⇒ 正常通过', async () => {
  const tools = createDasepToolsController({
    getApprovalTaskStore: () => memoryStore(ticket({ approver: { resolved: ['role:finance-manager'], spec: { resolve: 'role:finance-manager', timeout: '24h', onTimeout: 'reject' } } })),
    getCurrentApprovalScope: () => scopeOf(['finance-manager']),
  })
  const res = await tools.methods[DASEP_TOOLS_METHODS.approvalTicketRespond]({ taskId: 'task-guard-1', approve: true })
  assert.equal(res.ok, true)
  assert.equal(res.status, 'approved')
})

test('`user:current`（本地自审）恒真 ⇒ 通过', async () => {
  const tools = createDasepToolsController({
    getApprovalTaskStore: () => memoryStore(ticket({ approver: { resolved: ['user:current'], spec: { resolve: 'user:current', timeout: '24h', onTimeout: 'reject' } } })),
    getCurrentApprovalScope: () => scopeOf([]),
  })
  const res = await tools.methods[DASEP_TOOLS_METHODS.approvalTicketRespond]({ taskId: 'task-guard-1', approve: false })
  assert.equal(res.ok, true)
  assert.equal(res.status, 'rejected')
})

test('旧单没有 approver 字段 ⇒ 照旧放行（不把历史单锁死）', async () => {
  const tools = createDasepToolsController({
    getApprovalTaskStore: () => memoryStore(ticket()),
    getCurrentApprovalScope: () => scopeOf(['finance-operator']),
  })
  const res = await tools.methods[DASEP_TOOLS_METHODS.approvalTicketRespond]({ taskId: 'task-guard-1', approve: true })
  assert.equal(res.ok, true)
})

test('未注入当前主体 ⇒ 不校验（旧环境 / 无登录态不锁死）', async () => {
  const tools = createDasepToolsController({
    getApprovalTaskStore: () => memoryStore(ticket({ approver: { resolved: ['role:finance-manager'], spec: { resolve: 'role:finance-manager', timeout: '24h', onTimeout: 'reject' } } })),
  })
  const res = await tools.methods[DASEP_TOOLS_METHODS.approvalTicketRespond]({ taskId: 'task-guard-1', approve: true })
  assert.equal(res.ok, true)
})

test('待审清单按审核人过滤：不该我批的不出现，旧单（无 approver）照旧可见', async () => {
  const mine = ticket({
    taskId: 'task-mine',
    ticketCode: 'AP-20261123-0002',
    idempotencyKey: 'idem-mine',
    approver: { resolved: ['user:current'], spec: { resolve: 'user:current', timeout: '24h', onTimeout: 'reject' } },
  })
  const others = ticket({
    taskId: 'task-others',
    ticketCode: 'AP-20261123-0003',
    idempotencyKey: 'idem-others',
    approver: { resolved: ['role:finance-manager'], spec: { resolve: 'role:finance-manager', timeout: '24h', onTimeout: 'reject' } },
  })
  const legacy = ticket({ taskId: 'task-legacy', ticketCode: 'AP-20261123-0004', idempotencyKey: 'idem-legacy' })

  const tools = createDasepToolsController({
    getApprovalTaskStore: () => memoryStore(mine, others, legacy),
    getCurrentApprovalScope: () => scopeOf(['finance-operator']),
  })
  const listed = await tools.methods[DASEP_TOOLS_METHODS.approvalTicketList]({})
  const ids = listed.tickets.map((t) => t.taskId).sort()
  assert.deepEqual(ids, ['task-legacy', 'task-mine'], '只保留「该我批」的与旧单（无 approver）')

  // 指定 sessionId（会话内清单）不做过滤：会话里本来就都是自己发起的
  const sessionListed = await tools.methods[DASEP_TOOLS_METHODS.approvalTicketList]({ sessionId: 'page' })
  assert.equal(sessionListed.tickets.length, 3, '按会话取数不过滤')
})

test('裁决人落库为当前主体（不再一律 `local`）', async () => {
  // ⚠️ DAO 取用器是**每次调用重新取**的（生产就是惰性 get），所以这里必须复用同一个实例，
  //    否则"裁决写入"和"读回"落在两个不同的内存库上，断言永远读不到 decision。
  const store = memoryStore(ticket())
  const tools = createDasepToolsController({
    getApprovalTaskStore: () => store,
    getCurrentApprovalScope: () => scopeOf(['finance-operator']),
  })
  const res = await tools.methods[DASEP_TOOLS_METHODS.approvalTicketRespond]({ taskId: 'task-guard-1', approve: true })
  assert.equal(res.ok, true)
  const listed = await tools.methods[DASEP_TOOLS_METHODS.approvalTicketRecent]({})
  const decided = listed.tickets.find((t) => t.taskId === 'task-guard-1')
  assert.equal(decided?.decision?.by, 'local-user', '审计要看出「谁批的」')
})
