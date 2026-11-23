/**
 * P1-4 审核人匹配：`approver.resolved` × 当前主体。
 *
 * 目的：`listPending()` 以前全量返回，本地单人时看不出问题；一旦把 `self.resolve`
 * 改成 `role:admin`（或 SaaS 下发跨人规则），不做匹配就会把别人的单混进「待我审批」。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { matchesApprover, matchesApproverToken } from '../dasep-common/dist/index.js'

const scope = {
  merchantId: 'local',
  departmentId: 'dept-a',
  departmentPath: ['local', 'dept-a'],
  userId: 'u-1',
  userName: '本机用户',
  roles: ['local-owner', 'finance'],
  teamIds: ['team-x'],
}

test('user:current 恒真（"当前登录人"就是调用方）', () => {
  assert.equal(matchesApproverToken('user:current', scope), true)
  assert.equal(matchesApprover(['user:current'], scope), true)
})

test('user / role / team / merchant / department 精确匹配', () => {
  assert.equal(matchesApproverToken('user:u-1', scope), true)
  assert.equal(matchesApproverToken('user:u-2', scope), false)
  assert.equal(matchesApproverToken('role:finance', scope), true)
  assert.equal(matchesApproverToken('role:admin', scope), false)
  assert.equal(matchesApproverToken('team:team-x', scope), true)
  assert.equal(matchesApproverToken('merchant:local', scope), true)
  assert.equal(matchesApproverToken('tenant:local', scope), true)
  assert.equal(matchesApproverToken('department:dept-a', scope), true)
  assert.equal(matchesApproverToken('dept:dept-b', scope), false)
})

test('认不出的写法一律不匹配（fail-closed，不猜）', () => {
  assert.equal(matchesApproverToken('', scope), false)
  assert.equal(matchesApproverToken('u-1', scope), false)
  assert.equal(matchesApproverToken('boss', scope), false)
  assert.equal(matchesApproverToken('user:', scope), false)
  assert.equal(matchesApproverToken('department-manager:dept-a', scope), false)
})

test('多审核人是「或」关系；空数组谁都批不了', () => {
  assert.equal(matchesApprover(['role:admin', 'role:finance'], scope), true)
  assert.equal(matchesApprover(['role:admin', 'user:u-2'], scope), false)
  assert.equal(matchesApprover([], scope), false)
})

test('缺省 roles / teamIds 时按"没有"处理，不崩', () => {
  const minimal = { merchantId: 'local', departmentId: '', userId: 'u-1' }
  assert.equal(matchesApproverToken('role:finance', minimal), false)
  assert.equal(matchesApproverToken('team:x', minimal), false)
  assert.equal(matchesApproverToken('department-manager', minimal), false)
  assert.equal(matchesApproverToken('user:u-1', minimal), true)
})
