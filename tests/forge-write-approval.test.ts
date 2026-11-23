/**
 * #10 开闸 + #11 两条默认规则 回归。
 *
 * 现场问题（2026-11-19）：`DASEP_ASSET_AUTH_MOCK` 默认 undefined ⇒ 快照返回 null ⇒
 * `applyApprovalGate` 直接 `next()`，删除/修改**永远不审**。开闸后又遇到第二个坑：
 * `decideToolExecution` 对没有授权条目的 operation 是 fail-closed（无条目=拒绝），
 * 只开闸不给授权条目 = 连 list 都拒。所以两条必须一起验：
 *
 *   1. 策略：读（query）→ pass（不建单）；写（create/update/delete）→ approve；
 *   2. 授权：目录里的 op 自带 allow 条目 ⇒ list 放行、delete 建单；
 *   3. `localOperationOnly`：技能/连接器（云端才有授权真源）直接放行，不被本地闸门误杀。
 *
 * 跑法：`node --test tests/forge-write-approval.test.ts`
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { decideToolExecution, createAuthorizationAccess, businessApprovalPolicy } from '@dasep-ai/common'
import { applyApprovalGate } from '@dasep-plugins/skill-guard'

/**
 * 策略来自唯一真源 `config/business-approval.json`（编译成 `ApprovalPolicyDto`）。
 * 本测试因此兼作「出厂配置的自检」：读 pass / 写 approve / delete 走高危口径。
 */
const POLICY = businessApprovalPolicy()

const catalog = {
  lookupOperation(toolId: string) {
    const map: Record<string, { connectorId: string; action: string; verb: 'query' | 'create' | 'update' | 'delete'; risk: 'low' | 'medium' | 'high' }> = {
      'openapi_oas-sys-x_company_list': { connectorId: 'sys-x', action: 'Company.list', verb: 'query', risk: 'low' },
      'openapi_oas-sys-x_company_delete': { connectorId: 'sys-x', action: 'Company.delete', verb: 'delete', risk: 'high' },
      'openapi_oas-sys-x_company_update': { connectorId: 'sys-x', action: 'Company.update', verb: 'update', risk: 'medium' },
    }
    return map[toolId]
  },
}

const operations = Object.keys({
  'openapi_oas-sys-x_company_list': 1,
  'openapi_oas-sys-x_company_delete': 1,
  'openapi_oas-sys-x_company_update': 1,
}).map((toolId) => {
  const ref = catalog.lookupOperation(toolId)!
  return {
    toolId,
    ...ref,
    capability: ref.verb === 'query' ? 'list' : ref.verb,
    displayName: toolId,
    writeLike: ref.verb !== 'query',
    defaultDataScope: { kind: 'all' as const },
  }
})

/** 目录里每个 op 一条 allow（本地"已部署 = 已授权"）。 */
const assets = [
  ...operations.map((o) => ({ assetId: o.toolId, kind: 'operation' as const, name: o.toolId, installState: 'granted' as const, effect: 'allow' as const })),
  { assetId: 'connector/sys-x', kind: 'connector' as const, name: 'sys-x', installState: 'granted' as const, effect: 'allow' as const },
]

const snap = {
  approvalPolicy: POLICY,
  scope: { merchantId: 'm', departmentId: 'd', userId: 'u' },
  operations,
  connectors: [{ connectorId: 'sys-x' }],
  assets,
  localOperationOnly: true,
}

test('策略：读 pass（不建单），写 approve（建单）；delete 风险 high 来自目录', () => {
  const auth = createAuthorizationAccess(assets)
  for (const toolId of ['openapi_oas-sys-x_company_list', 'openapi_oas-sys-x_company_delete', 'openapi_oas-sys-x_company_update']) {
    const verdict = decideToolExecution({
      policy: POLICY,
      auth,
      entries: assets,
      subject: { kind: 'operation', toolId },
      args: {},
      catalog,
    })
    const ref = catalog.lookupOperation(toolId)!
    if (ref.verb === 'query') {
      assert.equal(verdict.action, 'pass', '读必须放行')
      assert.equal(verdict.rule, undefined, '读不该命中任何规则')
    } else {
      assert.equal(verdict.action, 'approve', `${ref.verb} 必须走审批`)
      assert.equal(verdict.rule?.ruleId, `local-default-${ref.verb}`)
    }
    assert.equal(ref.risk, ref.verb === 'delete' ? 'high' : ref.verb === 'update' ? 'medium' : 'low')
  }
})

/** 最小审批单仓：只验"有没有建单"，不落库。 */
function fakeStore() {
  const inserted: Array<{ ticketCode: string; subject: unknown }> = []
  return {
    inserted,
    store: {
      findLive: async () => undefined,
      insert: async (task: { ticketCode: string; subject: unknown }) => {
        inserted.push(task)
        return { ok: true, task }
      },
    },
  }
}

test('闸门：list 放行；delete 建单（deny+单号）；技能在本地形态直接放行', async () => {
  const { inserted, store } = fakeStore()
  const deps = {
    fetchPermissionSnapshot: () => snap as never,
    getApprovalTaskStore: () => store as never,
  }
  const facts = { sessionId: 's1', callId: 'c1' } as never

  // list → next()
  let nextCalled = false
  const r1 = await applyApprovalGate({ name: 'openapi_oas-sys-x_company_list', args: {} } as never, facts, deps as never, async () => {
    nextCalled = true
    return 'ok'
  })
  assert.equal(nextCalled, true)
  assert.equal(r1, 'ok')

  // delete → 建单挂起
  nextCalled = false
  const r2 = (await applyApprovalGate({ name: 'openapi_oas-sys-x_company_delete', args: { id: '123' } } as never, facts, deps as never, async () => {
    nextCalled = true
    return 'ok'
  })) as { kind: string; reason: string }
  assert.equal(nextCalled, false, 'approve 不能放行')
  assert.equal(r2.kind, 'deny')
  assert.match(r2.reason, /已提交人工审核（单号/)
  assert.equal(inserted.length, 1)

  // 技能：本地形态只审业务操作 → 放行（不建单）
  nextCalled = false
  const r3 = await applyApprovalGate({ name: 'skill', args: { name: 'some-skill' } } as never, facts, deps as never, async () => {
    nextCalled = true
    return 'ok'
  })
  assert.equal(nextCalled, true, '本地形态不该把技能误判成未授权')
  assert.equal(r3, 'ok')
  assert.equal(inserted.length, 1, '技能放行不该建单')
})
