/**
 * A 方案验收（2026-11-23）：「`save` / `submit` 这类网关端点怎么和"发起审批"区分？」
 *
 * 结论是**零代码**：契约里给该端点声明 `x-risk-level`，它就会以 `risk` 的形式进入
 * 审批目录（`ApprovalOperationRef.risk`），用户可以写一条 `match: { verb:['create'], risk:['high'] }`
 * 的规则把它单独拎出来 —— 不需要新增 verb、不需要改 `CapabilityKind`、不需要改云端契约。
 *
 * 这个测试守两段：
 *   ① 契约声明 → `compileOps` 的部署清单里 `risk` 落得住（桌面只读得到清单）；
 *   ② 同一个 verb（都是 `create`）的两条端点，只因 risk 不同就能被规则分开判。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { decideApproval, type ApprovalCatalogLookup, type ApprovalPolicyDto } from '@dasep-ai/common'
import { compileOps } from '../src/openapi-forge/connector.ts'

/** 一个"保存" + 一个"提交"，两者都会 derive 成 `create`，靠契约声明的 risk 区分严宽。 */
function specOf(): Record<string, unknown> {
  return {
    openapi: '3.0.3',
    info: { title: '申请系统', version: '1' },
    paths: {
      '/company/getlist': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { data: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, amount: { type: 'number' } } } } } },
                },
              },
            },
          },
        },
      },
      // 保存草稿：普通新建，不声明风险
      '/company/save': {
        post: {
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' }, amount: { type: 'number' } } } } } },
          responses: { '200': { description: 'ok' } },
        },
      },
      // 提交申请：同一个 kind（create），但**契约里声明了高风险**
      '/company/submit': {
        post: {
          'x-risk-level': 'high',
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' }, amount: { type: 'number' } } } } } },
          responses: { '200': { description: 'ok' } },
        },
      },
    },
  }
}

/** 只给"提交要审"一条规则；新建走 defaultAction = pass（即"显式放行"）。 */
function policyOf(): ApprovalPolicyDto {
  const base = {
    tenantId: 'local',
    merchantId: 'local',
    departmentId: 'local',
    userId: 'local-user',
    updatedAt: 1,
    revision: 'r1',
  }
  return {
    ...base,
    policyRevision: 'p1',
    defaultAction: 'pass',
    rules: [
      {
        ruleId: 'local-submit-high-approve',
        level: 'tenant',
        match: { layer: 'L4', verb: ['create'], risk: ['high'] },
        action: 'approve',
        reason: '发起/提交类高风险新建需要你确认',
        approver: 'self',
      },
    ],
  } as unknown as ApprovalPolicyDto
}

test('A：契约 x-risk-level 落到部署清单的 risk 上（save 无、submit high）', () => {
  const ops = compileOps(specOf(), 'oas-apply', 'apply-1')
  const save = ops.find((o) => o.op.path.endsWith('/save'))
  const submit = ops.find((o) => o.op.path.endsWith('/submit'))
  assert.ok(save !== undefined && submit !== undefined, '两个端点都应编译出工具（pickle：它们同属 create）')
  assert.equal(save.op.kind, 'create', 'save 被压平为 create（没有独立 verb）')
  assert.equal(submit.op.kind, 'create', 'submit 同样被压平为 create')
  assert.equal(save.risk, undefined, '没声明就不写 risk（下游走配置兜底）')
  assert.equal(submit.risk, 'high', '契约声明必须原样落到清单，否则桌面侧无从区分')
})

test('A：同一个 verb，只因 risk 不同就能分开判（save 放行、submit 建单）', () => {
  const catalog: ApprovalCatalogLookup = {
    lookupOperation: (toolId: string) => {
      if (toolId.endsWith('.submit')) return { connectorId: 'apply-1', action: 'company.submit', verb: 'create', risk: 'high' }
      if (toolId.endsWith('.save')) return { connectorId: 'apply-1', action: 'company.save', verb: 'create', risk: 'low' }
      return undefined
    },
  }
  const policy = policyOf()

  const submit = decideApproval(policy, { subject: { kind: 'operation', toolId: 'apply-1.company.submit' }, catalog })
  assert.equal(submit.action, 'approve', '声明了 high 的提交必须建单')
  assert.equal(submit.rule?.ruleId, 'local-submit-high-approve')
  assert.equal(submit.rule?.approver, 'self', '本地仍是"自己审自己"')

  const save = decideApproval(policy, { subject: { kind: 'operation', toolId: 'apply-1.company.save' }, catalog })
  assert.equal(save.action, 'pass', '没声明的保存按 defaultAction 放行（用户显式选择放行才放行）')
  assert.equal(save.rule, undefined)
})
