/**
 * 本地形态（`DASEP_DEPLOY_MODE` 缺省 = local）也要走同一条审批判定。
 *
 * 之前 `dispatch.ts` 在本地直接 `{ ok:true, verdict:'allow' }`：
 * 全域数映页面点「删除」不审，对话窗口发「删除」被 skill-guard 闸住 —— 同一个动作两条路。
 * 本文件守的就是「单一出口」：**同一个 `businessDispatchHandler`，本地与 SaaS 判定一致**。
 *
 * 与 `business-flow.test.ts` 的差别：本文件**清掉** `DASEP_DEPLOY_MODE`，
 * 并且**不**向审批中枢注册表塞业务声明（本地生产环境就是这样：目录走 `setBusinessCatalogState`，
 * 建单身份走判定结果里的 `decision.policy`，不依赖注册表）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApprovalDispatchInput } from '@dasep-ai/common'
import { createAppDbAt, ensureApprovalTaskSchema, createApprovalTaskStore } from '@dasep-ai/storage'
import { createApprovalToolRegistry, setApprovalCenter, type ApprovalCenter } from '@dasep-ai/core'
import { businessDispatchHandler } from '../src/approval/dispatch.ts'
import { businessChannelMethods } from '../src/business-rpc.ts'
import { judgeTableWrite } from '../src/table-query.ts'
// 目录样本（生产由 `buildReflectCatalog` 注入同一形状；策略由 `resolveEffectivePolicy`
// 现取 —— 本进程是本地形态，所以读到的是 `config/business-approval.json`）
import './fixtures/business-catalog.fixture.ts'

// ★ 本地形态：把 SaaS 标记清掉（其它测试文件在自己进程里设，互不影响）
delete process.env.DASEP_DEPLOY_MODE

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

test('本地形态：update / delete 与 SaaS 一样要审批，只读仍然放行', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-local-approval-'))
  t.after(() => cleanup(dir))

  const db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureApprovalTaskSchema(db)
  const store = createApprovalTaskStore(db)
  // 注册表故意保持空：本地生产环境不注册业务声明，判定数据来自 catalog state
  setApprovalCenter({ store, registry: createApprovalToolRegistry() } as unknown as ApprovalCenter)
  t.after(() => setApprovalCenter(null))

  // ── ① 判定层：写类必须 approve（不依赖部署形态）───────────────────────
  const upd = judgeTableWrite('yonyou-prod.subject-balance', 'update')
  assert.equal(upd.verdict.action, 'approve', '本地 update 也命中写类 approve 规则')
  assert.ok(upd.policy.merchantId.length > 0, '判定结果自带策略（建单身份不再另取）')

  // ── ② 链路层：同一入口 dispatch 建单（local 不再整条放行）───────────────
  const updateInput: ApprovalDispatchInput = {
    moduleId: 'dasep.business',
    toolId: 'dasep_table_update',
    subject: { kind: 'operation', toolId: 'dasep_table_update' },
    args: { table: 'yonyou-prod.subject-balance', id: 'MOCK-0001', patch: { level: 2 }, reason: '本地形态冒烟' },
    sessionId: 'sess-local-smoke',
    callId: 'call-local-1',
    turnId: 'turn-local-1',
  }
  const dispatched = await businessDispatchHandler(updateInput)
  assert.equal(dispatched.verdict, 'approve-required', '本地 update 应建单挂起（以前是 allow）')
  assert.ok(dispatched.taskId, '本地也应真实落库产生 taskId')
  assert.match(dispatched.reason ?? '', /已提交人工审核/, '文案仍告知已提交审核')

  // ── ③ 只读不建单（否则每次列表都拉一张审批单）───────────────────────────
  const listInput: ApprovalDispatchInput = {
    ...updateInput,
    toolId: 'dasep_table_list',
    subject: { kind: 'operation', toolId: 'dasep_table_list' },
    args: { table: 'yonyou-prod.subject-balance', limit: 2 },
    callId: 'call-local-2',
  }
  const listed = await businessDispatchHandler(listInput)
  assert.equal(listed.verdict, 'allow', '只读动作不受写类规则影响')
})

test('页面按钮（reflectCall）与对话走同一道闸：修改 → 已提交审核、不发请求', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-local-page-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureApprovalTaskSchema(db)
  const store = createApprovalTaskStore(db)
  setApprovalCenter({ store, registry: createApprovalToolRegistry() } as unknown as ApprovalCenter)
  try {
  // 目录样本里「科目余额表」的 update 有授权（viewId `openapi:yonyou-gl-2_subject-balances` /
  // 表 `yonyou-prod.subject-balance`）：用它验「页面按钮 → 建单挂起」。
  const methods = businessChannelMethods() as unknown as Record<string, (a: unknown) => Promise<unknown>>
  const call = methods['business/reflectCall']
  assert.ok(call !== undefined, '方法表里必须有 reflectCall')
  const out = (await call({
    viewId: 'openapi:yonyou-gl-2_subject-balances',
    kind: 'update',
    id: 'MOCK-0001',
    body: { level: 2 },
  })) as {
    ok: boolean
    pending?: boolean
    error?: string
  }
  assert.equal(out.ok, false, '页面写操作不再直连上游')
  assert.equal(out.pending, true, `这次不是失败，是挂起等审核；实际文案：${out.error ?? ''}`)
  assert.match(out.error ?? '', /已提交人工审核/, '页面文案与对话一致：已提交审核')
  } finally {
    await db.close()
    cleanup(dir)
  }
})
