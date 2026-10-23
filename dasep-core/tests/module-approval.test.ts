/**
 * 模块审批能力注册表 + 通用审核代理 —— 流程打通冒烟测试。
 *
 * 验证「模块自持审批能力 → Host 通用转发」的完整回环：
 *   ① 模块 register(moduleId + toolIds + dispatch + notify)；
 *   ② Host 用 registry.dispatchForTool(toolId, input) 拦截一次工具调用 → 定位模块 → 派发；
 *   ③ 模块 dispatch 返回裁决（这里 mock：需要审批，已建单挂起）；
 *   ④ 模块裁决后调 notify 下行推送 → Host onNotice 监听器收到结果（结果通知通道闭环）。
 *
 * 运行：node --test dasep-core/tests/module-approval.test.ts（引用 dasep-core/dist 构建产物）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createModuleApprovalRegistry, type ApprovalDispatchInput, type ApprovalResultNotice } from '@dasep-ai/core'

/** mock 模块：dispatch 收到待审数据后「建单挂起」，裁决后 publishResult 下行推给 Host。 */
function mockModule() {
  let pendingTaskId = ''
  const registry = createModuleApprovalRegistry()
  const notices: ApprovalResultNotice[] = []
  registry.onNotice((n) => notices.push(n))

  registry.register({
    moduleId: 'dasep.business',
    approvalChannel: 'dasep.business.approval',
    toolIds: ['yonyou-prod.voucher.export', 'yonyou-prod.voucher.update'],
    dispatch: async (input: ApprovalDispatchInput) => {
      if (input.toolId.endsWith('.export')) {
        // mock：导出类直接放行（权限门通过）
        return { ok: true, verdict: 'allow' }
      }
      // mock：写类需要人工审批，建单挂起
      pendingTaskId = `task-${input.toolId}`
      return { ok: true, verdict: 'approve-required', taskId: pendingTaskId, ticketCode: 'AP-20261022-0007' }
    },
  })

  return { registry, notices, getPending: () => pendingTaskId }
}

test('模块注册：toolId → 模块定位正确', () => {
  const registry = createModuleApprovalRegistry()
  registry.register({
    moduleId: 'dasep.business',
    approvalChannel: 'dasep.business.approval',
    toolIds: ['yonyou-prod.voucher.export'],
    dispatch: async () => ({ ok: true, verdict: 'allow' }),
  })
  assert.equal(registry.moduleOfTool('yonyou-prod.voucher.export')?.moduleId, 'dasep.business')
  assert.equal(registry.moduleOfTool('yonyou-prod.order.export'), undefined)
  assert.equal(registry.byModule('dasep.business')?.approvalChannel, 'dasep.business.approval')
  assert.equal(registry.all().length, 1)
})

test('Host 通用代理：拦截工具调用 → 派发到模块审核通道，未注册工具不监管', async () => {
  const registry = createModuleApprovalRegistry()
  const dispatched: ApprovalDispatchInput[] = []
  registry.register({
    moduleId: 'dasep.business',
    approvalChannel: 'dasep.business.approval',
    toolIds: ['yonyou-prod.voucher.update'],
    dispatch: async (input) => {
      dispatched.push(input)
      return { ok: true, verdict: 'approve-required', taskId: 'task-1', ticketCode: 'AP-1' }
    },
  })

  // 写类：派发到模块，模块返回「需审批」
  const r1 = await registry.dispatchForTool('yonyou-prod.voucher.update', {
    subject: { kind: 'operation', toolId: 'yonyou-prod.voucher.update' },
    sessionId: 's1',
    args: { id: '1001', patch: { status: '2' } },
  })
  assert.equal(r1?.verdict, 'approve-required')
  assert.equal(r1?.taskId, 'task-1')
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].moduleId, 'dasep.business')
  assert.equal(dispatched[0].toolId, 'yonyou-prod.voucher.update')

  // 未注册工具：返回 undefined → 调用方「不监管」放行
  const r2 = await registry.dispatchForTool('yonyou-prod.order.export', { subject: { kind: 'operation', toolId: 'yonyou-prod.order.export' }, sessionId: 's1' })
  assert.equal(r2, undefined)
})

test('完整回环：模块注册 → Host 派发 → 模块裁决 → notify 下行通知 Host', async () => {
  const { registry, notices, getPending } = mockModule()

  // Host 拦截一次写类工具调用 → 派发到模块 → 模块建单挂起
  const verdict = await registry.dispatchForTool('yonyou-prod.voucher.update', {
    subject: { kind: 'operation', toolId: 'yonyou-prod.voucher.update' },
    sessionId: 's1',
    args: { id: '1001', patch: { status: '2' } },
    userId: 'u1',
    departmentId: 'd1',
  })
  assert.equal(verdict?.verdict, 'approve-required')
  assert.equal(getPending(), 'task-yonyou-prod.voucher.update')

  // 模块裁决（用户点「通过」）→ 经 publishResult 下行推送 → Host onNotice 收到结果
  registry.publishResult({
    moduleId: 'dasep.business',
    taskId: getPending(),
    ticketCode: 'AP-20261022-0007',
    status: 'approved',
    by: 'u1',
    at: new Date().toISOString(),
    effect: { title: '凭证状态已更新为 2', changed: 1 },
  })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].status, 'approved')
  assert.equal(notices[0].moduleId, 'dasep.business')
  assert.equal(notices[0].taskId, 'task-yonyou-prod.voucher.update')
})

test('同 moduleId 覆盖注册：旧 toolId 解绑', () => {
  const registry = createModuleApprovalRegistry()
  registry.register({ moduleId: 'm', approvalChannel: 'c', toolIds: ['a.b.one'], dispatch: async () => ({ ok: true, verdict: 'allow' }) })
  assert.equal(registry.moduleOfTool('a.b.one')?.moduleId, 'm')
  registry.register({ moduleId: 'm', approvalChannel: 'c', toolIds: ['a.b.two'], dispatch: async () => ({ ok: true, verdict: 'allow' }) })
  assert.equal(registry.moduleOfTool('a.b.one'), undefined) // 旧 toolId 已解绑
  assert.equal(registry.moduleOfTool('a.b.two')?.moduleId, 'm')
  assert.equal(registry.all().length, 1)
})
