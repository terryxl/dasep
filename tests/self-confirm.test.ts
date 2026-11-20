/**
 * #13 本人确认（self-confirm）回归。
 *
 * 口径（2026-11-19 用户拍板）：
 *   - 同一套策略两种出口：`approver.resolve = 'user:self'` ⇒ 不建单，同轮问发起人一次；
 *   - 确认落**服务端**（`approval-store` 的回合记忆），不写前端 localStorage；
 *   - 键绑定「能力 + 行主键 + 参数摘要」：换行 / 换参数必须重新确认；
 *   - 删除 / 修改即使配成 self 也强制回落到审批单（删改一律有人批）。
 *
 * 跑法：`node --test tests/self-confirm.test.ts`
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  askForApproval,
  buildSelfConfirmKey,
  clearHeadlessSessions,
  clearTurnMarks,
  createAuthorizationAccess,
  decideToolExecution,
  listPendingApprovals,
  markHeadlessSession,
  resetTurnGrants,
  respondApproval,
  selfConfirmOf,
  takePolicyAsk,
} from '@dasep-ai/common'
import { applyApprovalGate } from '@dasep-plugins/skill-guard'

const SUBJECT = { kind: 'operation', toolId: 'openapi_oas-sys-x_company_create' } as never

test('判定：只有 create + approver=user:self 才走本人确认；删改强制回落审批', () => {
  const rule = (verb: string) => ({ approver: { resolve: 'user:self' }, match: { verb: [verb] } })

  assert.equal(selfConfirmOf({ action: 'approve', rule: rule('create') }, SUBJECT, { body: { name: 'A' } }, 'create')?.label, '新增')
  assert.equal(selfConfirmOf({ action: 'approve', rule: rule('update') }, SUBJECT, { id: '1', patch: {} }, 'update'), undefined, '修改不许降级')
  assert.equal(selfConfirmOf({ action: 'approve', rule: rule('delete') }, SUBJECT, { id: '1' }, 'delete'), undefined, '删除不许降级')
  assert.equal(selfConfirmOf({ action: 'approve', rule: { approver: { resolve: 'role:admin' }, match: { verb: ['create'] } } }, SUBJECT, {}, 'create'), undefined, '非 self 审核人照常建单')
  assert.equal(selfConfirmOf({ action: 'pass', rule: rule('create') }, SUBJECT, {}, 'create'), undefined, 'pass 不确认')
})

test('确认键：能力 / 行主键 / 参数摘要 任一变化都换键', () => {
  const base = buildSelfConfirmKey(SUBJECT, { id: '100', patch: { level: 1 } }, 'update')
  assert.notEqual(base, buildSelfConfirmKey(SUBJECT, { id: '101', patch: { level: 1 } }, 'update'), '换行必须换键')
  assert.notEqual(base, buildSelfConfirmKey(SUBJECT, { id: '100', patch: { level: 2 } }, 'update'), '换参数必须换键')
  assert.notEqual(base, buildSelfConfirmKey({ kind: 'operation', toolId: 'openapi_oas-sys-y_company_update' } as never, { id: '100', patch: { level: 1 } }, 'update'), '换能力必须换键')
  assert.equal(base, buildSelfConfirmKey(SUBJECT, { id: '100', patch: { level: 1 } }, 'update'), '同输入必须稳定')
})

/* ── 闸门整链：ask → 用户允许（服务端记）→ 同参数免问 → 换参数再问 ───────────── */

const catalog = {
  lookupOperation(toolId: string) {
    const map: Record<string, { connectorId: string; action: string; verb: 'create' | 'update'; risk: 'low' | 'medium' }> = {
      'openapi_oas-sys-x_company_create': { connectorId: 'sys-x', action: 'Company.create', verb: 'create', risk: 'low' },
      'openapi_oas-sys-x_company_update': { connectorId: 'sys-x', action: 'Company.update', verb: 'update', risk: 'medium' },
    }
    return map[toolId]
  },
}

const operations = ['openapi_oas-sys-x_company_create', 'openapi_oas-sys-x_company_update'].map((toolId) => {
  const ref = catalog.lookupOperation(toolId)!
  return { toolId, ...ref, capability: ref.verb, displayName: toolId, writeLike: true, defaultDataScope: { kind: 'all' as const } }
})

const assets = [
  ...operations.map((o) => ({ assetId: o.toolId, kind: 'operation' as const, name: o.toolId, installState: 'granted' as const, effect: 'allow' as const })),
  { assetId: 'connector/sys-x', kind: 'connector' as const, name: 'sys-x', installState: 'granted' as const, effect: 'allow' as const },
]

const policy = {
  merchantId: 'm',
  departmentId: 'd',
  userId: 'u',
  revision: 'rev',
  policyRevision: 'prev',
  fetchedAt: '2026-11-19T00:00:00.000Z',
  rules: [
    {
      ruleId: 'r10-create-self-confirm',
      level: 'platform',
      match: { layer: 'L4', verb: ['create'], risk: ['low', 'medium'] },
      action: 'approve',
      reason: '低风险新增只需发起人本人确认一次',
      displayReason: { zh: '本次新增需要你确认一次（仅本次）', en: 'confirm once' },
      approver: { resolve: 'user:self', timeout: '10m', onTimeout: 'reject' },
    },
    {
      ruleId: 'r9-any-write-approve',
      level: 'platform',
      match: { layer: 'L4', verb: ['create', 'update', 'delete'] },
      action: 'approve',
      reason: '写操作需人工审核',
      displayReason: { zh: '写操作需要人工审核', en: 'write needs approval' },
      approver: { resolve: 'role:admin', fallback: 'tenant-approver', timeout: '24h', onTimeout: 'reject' },
    },
  ],
  defaultAction: 'pass',
} as never

const snap = {
  approvalPolicy: policy,
  scope: { merchantId: 'm', departmentId: 'd', userId: 'u' },
  operations,
  connectors: [{ connectorId: 'sys-x' }],
  assets,
  localOperationOnly: true,
}

function fakeStore() {
  const inserted: unknown[] = []
  return {
    inserted,
    store: {
      findLive: async () => undefined,
      insert: async (task: unknown) => {
        inserted.push(task)
        return { ok: true, task }
      },
    },
  }
}

test('闸门：create 配 self → 返回 ask 不建单；允许后同键免问；换参数再问；update 仍建单', async () => {
  resetTurnGrants()
  clearTurnMarks('sc-1')
  const { inserted, store } = fakeStore()
  const deps = { fetchPermissionSnapshot: () => snap as never, getApprovalTaskStore: () => store as never }
  const facts = { sessionId: 'sc-1', callId: 'call-create-1' } as never

  // 1) create → ask（不建单）
  let nextCalled = false
  const r1 = (await applyApprovalGate(
    { name: 'openapi_oas-sys-x_company_create', args: { body: { name: '公司A' } } } as never,
    facts,
    deps as never,
    async () => { nextCalled = true; return 'ok' },
  )) as { kind: string; reason: string }
  assert.equal(nextCalled, false, '本人确认前不能执行')
  assert.equal(r1.kind, 'ask')
  assert.equal(inserted.length, 0, '本人确认不建审批单')
  assert.equal(takePolicyAsk('call-create-1') !== undefined, true, '确认键必须登记到服务端桥')

  // 2) 用户在授权条上点「允许」→ 服务端写回合记忆
  const ask = askForApproval({ sessionId: 'sc-1', toolName: 'openapi_oas-sys-x_company_create', grantKey: buildSelfConfirmKey(SUBJECT, { body: { name: '公司A' } }, 'create'), scope: 'turn' })
  const pending = listPendingApprovals('sc-1')
  assert.equal(pending.length, 1)
  assert.equal(respondApproval(pending[0]!.id, true).ok, true)
  assert.equal(await ask, 'allowed-once')

  // 3) 同参数再调 → 命中服务端 memories，直接放行
  const r2 = await applyApprovalGate(
    { name: 'openapi_oas-sys-x_company_create', args: { body: { name: '公司A' } } } as never,
    { sessionId: 'sc-1', callId: 'call-create-2' } as never,
    deps as never,
    async () => { nextCalled = true; return 'ok-2' },
  )
  assert.equal(nextCalled, true, '同键已确认过，不再重复弹')
  assert.equal(r2, 'ok-2')

  // 4) 换参数 → 重新确认
  nextCalled = false
  const r3 = (await applyApprovalGate(
    { name: 'openapi_oas-sys-x_company_create', args: { body: { name: '公司B' } } } as never,
    { sessionId: 'sc-1', callId: 'call-create-3' } as never,
    deps as never,
    async () => { nextCalled = true; return 'ok-3' },
  )) as { kind: string }
  assert.equal(nextCalled, false, '换参数必须重新确认')
  assert.equal(r3.kind, 'ask')

  // 5) update 即使策略写 user:self 也不降级 → 照常建单
  const policyWithSelfUpdate = { ...(policy as object), rules: [
    { ...(policy as { rules: object[] }).rules[0]!, ruleId: 'x-self-update', match: { layer: 'L4', verb: ['update'], risk: ['low', 'medium'] } },
    ...(policy as { rules: object[] }).rules.slice(1),
  ] } as never
  const deps2 = { fetchPermissionSnapshot: () => ({ ...snap, approvalPolicy: policyWithSelfUpdate }) as never, getApprovalTaskStore: () => store as never }
  nextCalled = false
  const r4 = (await applyApprovalGate(
    { name: 'openapi_oas-sys-x_company_update', args: { id: '100', patch: { level: 2 } } } as never,
    { sessionId: 'sc-1', callId: 'call-update-1' } as never,
    deps2 as never,
    async () => { nextCalled = true; return 'ok-4' },
  )) as { kind: string; reason: string }
  assert.equal(nextCalled, false, 'update 不能降级成本人点一下')
  assert.equal(r4.kind, 'deny')
  assert.match(r4.reason, /已提交人工审核/)
  assert.equal(inserted.length, 1, 'update 必须建单')
  // 顺带确认 create 的判定确实命中 r10（而不是 r9）
  const verdict = decideToolExecution({
    policy,
    auth: createAuthorizationAccess(assets as never),
    entries: assets as never,
    subject: SUBJECT,
    args: { body: {} },
    catalog: catalog as never,
  })
  assert.equal(verdict.rule?.ruleId, 'r10-create-self-confirm')
})

test('无人值守降级：headless 会话不弹 ask，直接建审批单（ask/approve 互斥）', async () => {
  resetTurnGrants()
  clearHeadlessSessions()
  clearTurnMarks('sc-headless')
  const { inserted, store } = fakeStore()
  const deps = { fetchPermissionSnapshot: () => snap as never, getApprovalTaskStore: () => store as never }

  markHeadlessSession('sc-headless', true)
  let nextCalled = false
  const r = (await applyApprovalGate(
    { name: 'openapi_oas-sys-x_company_create', args: { body: { name: '公司C' } } } as never,
    { sessionId: 'sc-headless', callId: 'call-headless-1' } as never,
    deps as never,
    async () => { nextCalled = true; return 'ok' },
  )) as { kind: string; reason: string }

  assert.equal(nextCalled, false, '降级后仍不能直接执行')
  assert.equal(r.kind, 'deny', 'headless 下不能返回 ask（没人点）')
  assert.match(r.reason, /已提交人工审核/, '必须落到审批单')
  assert.equal(inserted.length, 1, '必须建单')
  assert.equal(listPendingApprovals('sc-headless').length, 0, '不能同时挂一条 ask（互斥）')
  clearHeadlessSessions()
})
