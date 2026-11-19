import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyApproval, name as pluginName } from '../dasep-desktop/host/dasep-approval.ts'
import { hasGrant, listPendingApprovals, resetTurnGrants, respondApproval } from '@dasep-ai/common'

/**
 * 回归（2026-11-19 用户实报）：opencode provider 的 `external_directory` 审批只有
 * 「禁止 / 仅本次」两项，删除文件那条却有「始终允许」。根因是它不走 fs/shell 自动
 * 提权补丁 → 没有 grantKey → 前端 `rememberable=false`。本测试锁住三件事：
 *   1) 这类 ask 按目标目录补出稳定 grantKey，前端因此显示第三项；
 *   2) 它不是「沙箱提权到完全访问」，escalation=false（去掉误导提示）；
 *   3) 点「始终允许」写会话记忆后，同类目录访问直接放行、不再挂 ask。
 */
function makeCtx() {
  let listener:
    | ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>)
    | undefined
  const ctx = {
    effect: (fn: () => () => void) => { fn() },
    on: (event: string, fn: (request: unknown, next: () => Promise<unknown>) => Promise<unknown>) => {
      if (event === 'approval/request') listener = fn
      return () => {}
    },
  }
  const fire = (request: unknown) => listener!(request, async () => 'unavailable')
  return { ctx, fire }
}

const ASK = {
  agent: { id: 'session-external-dir' },
  toolName: 'opencode.external_directory',
  callId: 'call-1',
  reason: 'OpenCode wants to run external_directory: E:\\Project\\dasep\\dasep-modules',
}

test('dasep-approval：external_directory 请求带 grantKey 且不算沙箱提权', async () => {
  resetTurnGrants()
  const { ctx, fire } = makeCtx()
  applyApproval(ctx)
  assert.equal(pluginName, 'dasep-approval')

  const answered = fire(ASK)
  // 给 answerer 一拍把 pending 挂上
  await new Promise((r) => setTimeout(r, 10))
  const views = listPendingApprovals('session-external-dir')
  assert.equal(views.length, 1)
  const view = views[0]!
  assert.equal(view.scope, 'once')
  assert.equal(view.escalation, false)
  assert.equal(view.grantKey, 'provider:external_directory:e:/Project/dasep/dasep-modules')

  // 必须回应，否则 120s 超时句柄挂着
  assert.equal(respondApproval(view.id, true, 'session-external-dir', 'session').ok, true)
  assert.equal(await answered, 'allowed-once')
})

test('dasep-approval：「始终允许」后同类目录免弹；路径分隔符/尾斜杠/盘符大小写不影响命中', async () => {
  resetTurnGrants()
  const { ctx, fire } = makeCtx()
  applyApproval(ctx)

  const first = fire(ASK)
  await new Promise((r) => setTimeout(r, 10))
  const view = listPendingApprovals('session-external-dir')[0]!
  assert.equal(respondApproval(view.id, true, 'session-external-dir', 'session').ok, true)
  assert.equal(await first, 'allowed-once')
  assert.equal(hasGrant('session-external-dir', view.grantKey!), true)

  // 同一目录：反斜杠→正斜杠、带尾斜杠、盘符大写 —— 都该命中同一会话记忆。
  const second = await fire({
    ...ASK,
    callId: 'call-2',
    reason: 'OpenCode wants to run external_directory: E:/Project/dasep/dasep-modules/',
  })
  assert.equal(second, 'allowed-once')
  assert.equal(listPendingApprovals('session-external-dir').length, 0)
})

test('dasep-approval：非 external_directory 的无登记来源仍不带 grantKey（fail-safe 两项）', async () => {
  resetTurnGrants()
  const { ctx, fire } = makeCtx()
  applyApproval(ctx)

  const answered = fire({
    ...ASK,
    toolName: 'opencode.mystery_permission',
    reason: 'OpenCode wants to run mystery_permission: E:\\tmp',
  })
  await new Promise((r) => setTimeout(r, 10))
  const views = listPendingApprovals('session-external-dir')
  assert.equal(views.length, 1)
  assert.equal(views[0]!.grantKey, undefined)
  assert.equal(views[0]!.escalation, true)
  assert.equal(respondApproval(views[0]!.id, false, 'session-external-dir').ok, true)
  assert.equal(await answered, 'rejected')
})
