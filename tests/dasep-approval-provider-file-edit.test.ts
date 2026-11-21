import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyApproval } from '../dasep-desktop/host/dasep-approval.ts'
import { hasGrant, listPendingApprovals, resetTurnGrants, respondApproval } from '@dasep-ai/common'

/**
 * 回归（2026-11-21 用户实报）：`opencode:edit` 的授权条只有
 * 「禁止操作 / 提权·仅本次允许」两项，没有「始终允许」，底部还误挂
 * 「⚠️ 临时完全访问，仅本次」。根因与 2026-11-19 的 external_directory 相同：
 * provider 权限请求不经 fs/shell 提权补丁、没有 callId 登记 → view 没有 grantKey
 * → 前端 `rememberable=false`。
 *
 * 本测试锁住三件事：
 *   1) 按**目标文件**补稳定 grantKey，前端因此显示第三项；
 *   2) 它不是沙箱提权，escalation=false（去掉误导提示）；
 *   3) 点「始终允许」后同一文件免弹，但别的文件仍问（不放大授权范围）。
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

const SESSION = 'session-provider-file-edit'
const TARGET = 'E:\\Project\\dasep\\dasep-desktop\\src\\pages\\approvals\\ApprovalCenterPage.tsx'
const EXPECTED_KEY =
  'provider:file_edit:edit:e:/Project/dasep/dasep-desktop/src/pages/approvals/ApprovalCenterPage.tsx'

const ASK = {
  agent: { id: SESSION },
  toolName: 'opencode:edit',
  callId: 'call-edit-1',
  reason: `OpenCode wants to run edit: ${TARGET}`,
}

test('dasep-approval：opencode:edit 请求带按文件的 grantKey，且不算沙箱提权', async () => {
  resetTurnGrants()
  const { ctx, fire } = makeCtx()
  applyApproval(ctx)

  const answered = fire(ASK)
  // 给 answerer 一拍把 pending 挂上
  await new Promise((r) => setTimeout(r, 10))
  const views = listPendingApprovals(SESSION)
  assert.equal(views.length, 1)
  const view = views[0]!
  assert.equal(view.scope, 'once')
  assert.equal(view.escalation, false, '文件编辑不是 danger-full-access 提权')
  assert.equal(view.grantKey, EXPECTED_KEY)

  // 必须回应，否则 120s 超时句柄挂着
  assert.equal(respondApproval(view.id, true, SESSION, 'session').ok, true)
  assert.equal(await answered, 'allowed-once')
})

test('dasep-approval：「始终允许」后同一文件免弹；分隔符/盘符归一化仍命中，别的文件仍问', async () => {
  resetTurnGrants()
  const { ctx, fire } = makeCtx()
  applyApproval(ctx)

  const first = fire(ASK)
  await new Promise((r) => setTimeout(r, 10))
  const view = listPendingApprovals(SESSION)[0]!
  assert.equal(respondApproval(view.id, true, SESSION, 'session').ok, true)
  assert.equal(await first, 'allowed-once')
  assert.equal(hasGrant(SESSION, EXPECTED_KEY), true)

  // 正斜杠 + 盘符小写：归一化后应命中同一会话记忆，不再弹条。
  const second = await fire({
    ...ASK,
    callId: 'call-edit-2',
    reason: 'OpenCode wants to run edit: e:/Project/dasep/dasep-desktop/src/pages/approvals/ApprovalCenterPage.tsx',
  })
  assert.equal(second, 'allowed-once')
  assert.equal(listPendingApprovals(SESSION).length, 0)

  // 别的文件：不能命中上一份授权（按文件精确匹配，fail-safe）。
  const other = fire({
    ...ASK,
    callId: 'call-edit-3',
    reason: 'OpenCode wants to run edit: E:\\Project\\dasep\\dasep-desktop\\src\\pages\\Chat.tsx',
  })
  await new Promise((r) => setTimeout(r, 10))
  const otherViews = listPendingApprovals(SESSION)
  assert.equal(otherViews.length, 1, '同目录另一文件仍应询问')
  assert.notEqual(otherViews[0]!.grantKey, EXPECTED_KEY)
  assert.equal(respondApproval(otherViews[0]!.id, false, SESSION).ok, true)
  assert.equal(await other, 'rejected')
})

test('dasep-approval：opencode.write（点号分隔符）同样补键；reason 不匹配时仍 fail-safe 两项', async () => {
  resetTurnGrants()
  const { ctx, fire } = makeCtx()
  applyApproval(ctx)

  const writeAsk = fire({
    ...ASK,
    callId: 'call-write-1',
    toolName: 'opencode.write',
    reason: 'OpenCode wants to run write: E:\\tmp\\note.md',
  })
  await new Promise((r) => setTimeout(r, 10))
  const writeView = listPendingApprovals(SESSION)[0]!
  assert.equal(writeView.grantKey, 'provider:file_edit:write:e:/tmp/note.md')
  assert.equal(writeView.escalation, false)
  assert.equal(respondApproval(writeView.id, false, SESSION).ok, true)
  assert.equal(await writeAsk, 'rejected')

  // toolName 是 edit，但 reason 说的是另一个权限：解析不出目标即不给键、不猜格子。
  const mismatch = fire({
    ...ASK,
    callId: 'call-mismatch-1',
    reason: 'OpenCode wants to run mystery_permission: E:\\tmp',
  })
  await new Promise((r) => setTimeout(r, 10))
  const mismatchView = listPendingApprovals(SESSION)[0]!
  assert.equal(mismatchView.grantKey, undefined)
  assert.equal(mismatchView.escalation, true, '未识别来源保持提权高亮（fail-safe）')
  assert.equal(respondApproval(mismatchView.id, false, SESSION).ok, true)
  assert.equal(await mismatch, 'rejected')
})
