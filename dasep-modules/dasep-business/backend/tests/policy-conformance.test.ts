/**
 * **P2-3 一致性（conformance）测试**：同一份目录 + 同一份策略，本地与云端必须判出同一个结果。
 *
 * ## 守的是什么
 *
 * 改造后策略只有一条来源链：`config/business-approval.json` → `compileApprovalPolicy()` →
 * `ApprovalPolicyDto`。两种部署形态的差别**只在"读哪里"**：
 *
 * | 形态 | 策略从哪来 | 代码 |
 * |---|---|---|
 * | local（单机版） | 现读配置文件（mtime 缓存，改完下一次判定即生效） | `resolveEffectivePolicy(undefined-ish)` |
 * | saas（云端） | 装配时云端下发的那份（已按"更严者胜"收敛） | `resolveEffectivePolicy(injected)` |
 *
 * 如果两条路径对同一个动作给出不同结论，"本地/云端一致"就是空话。所以本文件把
 * **同一份目录 + 同一份策略**分别喂给两种取数路径，比较：
 * 判定动作（`pass` / `approve` / `block` / `unauthorized`）、命中规则（layer + ruleId + 审核人）、
 * 以及版本戳（`revision` / `policyRevision`）。
 *
 * ## 覆盖面
 *
 * - 判定器层：`decideToolExecution`（授权 × 审批）—— 授权清单同源，只换策略来源；
 * - 业务入口层：`judgeTableWrite`（页面按钮 / 对话窗口 / MCP 的共同入口）；
 * - 动作矩阵：读（query）放行、写（update / delete / export）的 approve / unauthorized 分支。
 *
 * ⚠️ 本文件**不**断言策略内容本身（那是 `business-approval-config.test.ts` 的事），
 * 只断言"两条路一致"。
 */
import { test, after } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import {
  businessApprovalPolicy,
  configureRoots,
  getDataRoot,
  resetApprovalOverridesCache,
  resetBusinessApprovalConfigCache,
  createAuthorizationAccess,
  decideToolExecution,
  type ApprovalCatalogLookup,
  type ApprovalPolicyDto,
  type ToolExecutionVerdict,
} from '@dasep-ai/common'
import { setBusinessCatalogState, businessCatalogState } from '../src/data/business-catalog.ts'
import { judgeTableWrite, type TableWriteOp } from '../src/table-query.ts'
import { currentApprovalScope, resolveEffectivePolicy } from '../src/business-approval-data.ts'
import { buildBusinessWriteRegistrations } from '../src/approval/register.ts'
import { createApprovalToolRegistry } from '@dasep-ai/core'
import {
  BUSINESS_ASSETS,
  BUSINESS_CATALOG,
  BUSINESS_CONNECTORS,
  BUSINESS_OPERATIONS,
  BUSINESS_SPECS,
  BUSINESS_VIEWS,
} from './fixtures/business-catalog.fixture.ts'

/**
 * ★ 隔离数据根：本文件断言"两条取数路径**同版**"，而版本戳包含档位哈希。
 * 若跑在用户真实数据根上，用户点过的档位会让 `resolveEffectivePolicy` 多出 `+ov-…`，
 * 于是断言必挂 —— 不是代码错了，是测试没隔离。用空临时根 ⇒ 只剩 config 默认（无档位）。
 */
const sandbox = mkdtempSync(join(tmpdir(), 'dasep-policy-conformance-'))
const prevRoot = getDataRoot()
configureRoots({ dataRoot: sandbox })
resetApprovalOverridesCache()
resetBusinessApprovalConfigCache()
after(() => {
  configureRoots({ dataRoot: prevRoot })
  resetApprovalOverridesCache()
  resetBusinessApprovalConfigCache()
  try {
    rmSync(sandbox, { recursive: true, force: true })
  } catch {
    /* 清理失败不影响结论 */
  }
})

/** 本地口径编译出来的策略（= `config/business-approval.json` 编译结果）。 */
const LOCAL_POLICY: ApprovalPolicyDto = businessApprovalPolicy()

/**
 * 云端下发的那份：与本地**同一个契约**，只是经过一次 JSON 传输。
 * JSON 往返顺带证明"wire 形状一致"—— 本地策略里若有 `undefined` 字段被吞掉，
 * 后面的比较会立刻暴露（云端拿到的就是这份）。
 */
const CLOUD_POLICY: ApprovalPolicyDto = JSON.parse(JSON.stringify(LOCAL_POLICY)) as ApprovalPolicyDto

/** 用本地编译的策略装满目录（策略本身由两条取数路径各自决定，见 `resolveEffectivePolicy`）。 */
setBusinessCatalogState({
  revision: LOCAL_POLICY.revision,
  connectors: BUSINESS_CONNECTORS,
  views: BUSINESS_VIEWS,
  assets: BUSINESS_ASSETS,
  operations: BUSINESS_OPERATIONS,
  specs: BUSINESS_SPECS,
  policy: CLOUD_POLICY,
})

/** 在指定部署形态下执行一段逻辑，结束后恢复 env（同一进程内其它测试文件不受影响）。 */
function inMode<T>(mode: 'local' | 'saas', fn: () => T): T {
  const prev = process.env.DASEP_DEPLOY_MODE
  if (mode === 'saas') process.env.DASEP_DEPLOY_MODE = 'saas'
  else delete process.env.DASEP_DEPLOY_MODE
  try {
    return fn()
  } finally {
    if (prev === undefined) delete process.env.DASEP_DEPLOY_MODE
    else process.env.DASEP_DEPLOY_MODE = prev
  }
}

/** 判定结果的"可比摘要"：动作 + 命中规则 + 拒绝文案（`rule` 全文不含随机量，也一起比）。 */
function digestOf(verdict: ToolExecutionVerdict): string {
  return JSON.stringify({
    action: verdict.action,
    reason: verdict.reason ?? null,
    matchedRule: verdict.matchedRule ?? null,
    rule: verdict.rule ?? null,
  })
}

/** 取两条路径下的策略：local = 配置文件现取；saas = 注入（这里用云端那份）。 */
const LOCAL_RESOLVED = inMode('local', () => resolveEffectivePolicy(CLOUD_POLICY))
const CLOUD_RESOLVED = inMode('saas', () => resolveEffectivePolicy(CLOUD_POLICY))

test('两种部署形态都能取到策略，且版本戳一致（revision / policyRevision 同源）', () => {
  assert.ok(LOCAL_RESOLVED !== undefined, 'local 必须能取到策略（配置文件 + 内置降级）')
  assert.ok(CLOUD_RESOLVED !== undefined, 'saas 必须用下发的策略')
  const local = LOCAL_RESOLVED as ApprovalPolicyDto
  const cloud = CLOUD_RESOLVED as ApprovalPolicyDto
  assert.equal(local.revision, cloud.revision, 'revision 必须同版（否则授权与策略会错配）')
  assert.equal(local.policyRevision, cloud.policyRevision, 'policyRevision 必须同版（热更新靠它判断是否变了）')
  assert.equal(local.defaultAction, cloud.defaultAction)
  assert.equal(local.rules.length, cloud.rules.length, '规则条数一致')
})

test('decideToolExecution：同一动作在 local / saas 下判定完全一致', () => {
  const cases: readonly { label: string; subject: { kind: 'operation'; toolId: string }; args: unknown }[] = [
    { label: '读（query）应放行', subject: { kind: 'operation', toolId: 'yonyou-prod.subject-balance.list' }, args: { table: 'yonyou-prod.subject-balance' } },
    { label: '改（update）应建单', subject: { kind: 'operation', toolId: 'yonyou-prod.subject-balance.update' }, args: { table: 'yonyou-prod.subject-balance', id: 'ROW-1' } },
    { label: '删（delete）应建单', subject: { kind: 'operation', toolId: 'yonyou-prod.subject-balance.delete' }, args: { table: 'yonyou-prod.subject-balance', id: 'ROW-1' } },
    { label: '未授权的操作应直接拒（无条目 = fail-closed）', subject: { kind: 'operation', toolId: 'yonyou-rpt-1.list' }, args: {} },
  ]

  for (const c of cases) {
    const run = (policy: ApprovalPolicyDto): string =>
      digestOf(
        decideToolExecution({
          policy,
          auth: createAuthorizationAccess(BUSINESS_ASSETS, policy.revision),
          entries: BUSINESS_ASSETS,
          subject: c.subject,
          args: c.args,
          catalog: BUSINESS_CATALOG as ApprovalCatalogLookup,
        }),
      )
    const local = run(LOCAL_RESOLVED as ApprovalPolicyDto)
    const cloud = run(CLOUD_RESOLVED as ApprovalPolicyDto)
    assert.equal(local, cloud, `${c.label}：local 与 saas 必须同判（local=${local}，saas=${cloud}）`)
  }
})

test('judgeTableWrite：页面按钮 / 对话 / MCP 的共同入口在 local / saas 下结果一致', () => {
  // 两张表覆盖两种分支：
  // - `subject-balance`：只有 list/get/update ⇒ update 建单，delete/query 无条目直接拒（fail-closed 的活样本）
  // - `voucher`：带 delete ⇒ 删除也必须建单
  const cases: readonly { table: string; ops: readonly TableWriteOp[] }[] = [
    { table: 'yonyou-prod.subject-balance', ops: ['query', 'update', 'delete'] },
    { table: 'yonyou-prod.voucher', ops: ['update', 'delete'] },
  ]
  const verdicts = (mode: 'local' | 'saas'): string[] =>
    inMode(mode, () =>
      cases.flatMap(({ table, ops }) => ops.map((op) => {
        const decision = judgeTableWrite(table, op)
        return JSON.stringify({
          op: decision.op,
          toolId: decision.toolId,
          risk: decision.risk,
          action: decision.verdict.action,
          matchedRule: decision.verdict.matchedRule ?? null,
          policyRevision: decision.policy.policyRevision,
          revision: decision.policy.revision,
        })
      })),
    )

  const local = verdicts('local')
  const cloud = verdicts('saas')
  const labels = cases.flatMap(({ table, ops }) => ops.map((op) => `${table} / ${op}`))
  for (let i = 0; i < labels.length; i += 1) {
    assert.equal(local[i], cloud[i], `judgeTableWrite(${labels[i]})：local=${local[i]}，saas=${cloud[i]}`)
  }

  // 顺带守业务口径（避免两条路一起错成 pass）
  const parsed = local.map((s) => JSON.parse(s) as { op: string; action: string })
  const expect: ReadonlyArray<[string, string]> = [
    ['query', 'unauthorized'], // 写工具入口的 `query` 与授权条目（capability=list）不同名 ⇒ fail-closed
    ['update', 'approve'],
    ['delete', 'unauthorized'], // subject-balance 没有 delete 能力 ⇒ 无条目直接拒
    ['update', 'approve'],
    ['delete', 'approve'], // voucher 有 delete ⇒ 建单
  ]
  for (let i = 0; i < expect.length; i += 1) {
    assert.equal(parsed[i]?.action, expect[i]?.[1], `${labels[i]} 应为 ${expect[i]?.[1]}`)
  }
})

test('改配置即可变判：本地形态下策略带 revision 重取，仍与同一份云端下发同判', () => {
    // 模拟"用户手改配置文件后重新编译"：用同一函数再取一次（mtime 缓存命中，内容没变）
  const again = businessApprovalPolicy({ revision: LOCAL_POLICY.revision })
  assert.equal(again.policyRevision, LOCAL_POLICY.policyRevision, '未改文件时 policyRevision 稳定（缓存不误判变更）')
  const local = inMode('local', () => resolveEffectivePolicy(again)) as ApprovalPolicyDto
  const cloud = inMode('saas', () => resolveEffectivePolicy(CLOUD_POLICY)) as ApprovalPolicyDto
  assert.equal(local.policyRevision, cloud.policyRevision)
  assert.equal(digestOf(decideToolExecution({
    policy: local,
    auth: createAuthorizationAccess(BUSINESS_ASSETS, local.revision),
    entries: BUSINESS_ASSETS,
    subject: { kind: 'operation', toolId: 'yonyou-prod.subject-balance.delete' },
    args: { table: 'yonyou-prod.subject-balance', id: 'ROW-1' },
    catalog: BUSINESS_CATALOG as ApprovalCatalogLookup,
  })), digestOf(decideToolExecution({
    policy: cloud,
    auth: createAuthorizationAccess(BUSINESS_ASSETS, cloud.revision),
    entries: BUSINESS_ASSETS,
    subject: { kind: 'operation', toolId: 'yonyou-prod.subject-balance.delete' },
    args: { table: 'yonyou-prod.subject-balance', id: 'ROW-1' },
    catalog: BUSINESS_CATALOG as ApprovalCatalogLookup,
  })))
})

/**
 * **策略来源一致性**：`judgeTableWrite`（读目录 state 的 policy）与
 * `currentApprovalScope`（读审批中枢注册表第一条 policy）必须取到**同一份策略**。
 *
 * 为什么单独守：这两处是两条独立的取数路径 ——
 *   - 目录 state 的 policy 由 `refreshBusinessCatalog` 写入（`businessApprovalPolicy()` 现算）；
 *   - 注册表里的 policy 由 `registerBusinessTools` 写入（同样现算，但走的是另一条函数）。
 * 生产上应恒等，但此前从未断言过；一旦哪天有人只改其中一处（例如给注册表单独注入云端策略
 * 而忘了同步目录 state），就会出现"页面按 A 判、任务中心按 B 过滤审核人"的隐性分叉。
 */
test('策略来源一致：目录 state 与审批中枢注册表取到同一份策略', () => {
  // 走真实的注册表实现（不造完整 ApprovalCenter：那需要 db + ctx，本测试只关心"注册进去的是什么"）。
  // `registerBusinessTools` 内部就是 `buildBusinessWriteRegistrations()` 逐条 register —— 这里等价复现。
  const registry = createApprovalToolRegistry()
  const regs = buildBusinessWriteRegistrations()
  assert.ok(regs.length > 0, '目录里必须有写类操作（否则这条断言等于什么都没测）')
  for (const r of regs) registry.register(r)

  const statePolicy = businessCatalogState().policy
  assert.ok(statePolicy !== undefined, '目录 state 必须带策略（否则判定链没有真源）')

  // 注册表里第一条带内联 policy 的声明 = `currentApprovalScope()` 实际读的那一条
  const fromRegistry = [...registry.snapshot().values()]
    .map((r) => r.policy)
    .find((p) => p !== undefined)
  assert.ok(fromRegistry !== undefined, '注册表必须带内联策略（否则 currentApprovalScope 取不到主体）')

  // 本地形态下两条路径都是"现读配置文件"，因此 policyRevision 必须一致
  inMode('local', () => {
    const scope = currentApprovalScope()
    assert.ok(scope !== undefined, '本地必须能求出当前主体（配置文件 identity）')
    assert.equal(scope.userId, LOCAL_POLICY.userId, '主体 userId 来自同一份配置')
    assert.deepEqual(scope.roles, LOCAL_POLICY.roles, '角色也必须同源')
  })
  assert.equal(
    fromRegistry.policyRevision,
    businessApprovalPolicy().policyRevision,
    '注册表策略与配置文件现读结果不同版 ⇒ 有一处没走唯一真源',
  )
  assert.equal(
    statePolicy.policyRevision,
    fromRegistry.policyRevision,
    '目录 state 与注册表策略不同版 ⇒ 判定链与审核人过滤会分叉',
  )
  assert.equal(statePolicy.revision, fromRegistry.revision, 'revision 也必须同版（授权与策略同源）')
  // 值是同一份（对象可以是两次编译的不同实例 —— `businessApprovalPolicy()` 每次都返回新对象，
  // 所以这里比内容不比引用；真正要守的是"编译输入相同 ⇒ 输出相同"）。
  assert.deepEqual(fromRegistry.identity, statePolicy.identity, '主体信息必须一致')
})
