/**
 * 能力 id 归一（`<system>.<resource>.<kind>`）回归。
 *
 * 守的是这次修掉的**审批黑洞**：forge 的物理工具名是
 * `openapi_oas-sys-mwin3zks-27t_company_delete`，既不是任何 connectorId、也不带
 * `${connectorId}.` 前缀，`toApprovalSubject` 以前一律返回 undefined → 删除/修改"不审"。
 *
 * 四件事：
 *   1. id 生成 / 反解可往返（资源段带点也能反解）；
 *   2. 老清单按物理名补算（`capabilityIdFromToolName`）；
 *   3. `compileOps` 给每个 op 落 `capabilityId`；
 *   4. `toApprovalSubject` 靠**目录**认出物理名，目录里没有就不审（不靠前缀猜）。
 *
 * 跑法：`node --test tests/forge-capability-id.test.ts`
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  capabilityIdFromToolName,
  capabilityIdOf,
  defaultRiskOf,
  operationVerbOf,
  parseCapabilityId,
} from '@dasep-ai/storage'
import { compileOps } from '../dasep-modules/dasep-business/backend/src/openapi-forge/connector.ts'
import { toApprovalSubject } from '../dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts'

test('id 生成 / 反解往返：资源段本身带点也能反解', () => {
  const id = capabilityIdOf('sys-mwin3zks-27t', 'yonyou-gl-1_vouchers', 'delete')
  assert.equal(id, 'sys-mwin3zks-27t.yonyou-gl-1_vouchers.delete')
  assert.deepEqual(parseCapabilityId(id), {
    systemId: 'sys-mwin3zks-27t',
    resourceId: 'yonyou-gl-1_vouchers',
    kind: 'delete',
  })
})

test('反解不猜：kind 不认识 / 段数不够 → null', () => {
  assert.equal(parseCapabilityId('sys.Company.nosuchkind'), null)
  assert.equal(parseCapabilityId('sys.Company'), null)
  assert.equal(parseCapabilityId(''), null)
})

test('老清单按物理名补算（名字尾部就是 _<kind>，去重加的 _ 也能剥）', () => {
  assert.equal(
    capabilityIdFromToolName('sys-mwin3zks-27t', 'openapi_oas-sys-mwin3zks-27t_company_delete'),
    'sys-mwin3zks-27t.openapi_oas-sys-mwin3zks-27t_company.delete',
  )
  assert.equal(capabilityIdFromToolName('sys-x', 'Company_list_'), 'sys-x.Company.list')
  assert.equal(capabilityIdFromToolName('sys-x', 'Company'), null, '没有 kind 尾巴 → 不补')
})

test('能力 → 审批语义 / 兜底风险：读是 query，delete 是 high', () => {
  assert.equal(operationVerbOf('list'), 'query')
  assert.equal(operationVerbOf('get'), 'query')
  assert.equal(operationVerbOf('delete'), 'delete')
  assert.equal(defaultRiskOf('delete'), 'high')
  assert.equal(defaultRiskOf('update'), 'medium')
  assert.equal(defaultRiskOf('list'), 'low')
})

test('compileOps 给每个 op 落 capabilityId（同一资源的四种能力落到同一个资源段）', () => {
  const item = { type: 'object', properties: { id: { type: 'string' }, companyName: { type: 'string' } } }
  const respObj = { '200': { description: 'ok', content: { 'application/json': { schema: item } } } }
  const respList = {
    '200': {
      description: 'ok',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              data: { type: 'object', properties: { items: { type: 'array', items: item }, total: { type: 'integer' } } },
            },
          },
        },
      },
    },
  }

  const spec = {
    openapi: '3.0.0',
    info: { title: 'MES', version: '1' },
    paths: {
      '/api/archive/company/getlist': {
        get: {
          operationId: 'companyList',
          summary: '公司列表',
          parameters: [
            { name: 'page', in: 'query', schema: { type: 'integer' } },
            { name: 'size', in: 'query', schema: { type: 'integer' } },
          ],
          responses: respList,
        },
      },
      '/api/archive/company/add': {
        post: {
          operationId: 'companyAdd',
          summary: '新增公司',
          requestBody: { content: { 'application/json': { schema: item } } },
          responses: respObj,
        },
      },
      '/api/archive/company/update': {
        post: {
          operationId: 'companyUpdate',
          summary: '修改公司',
          requestBody: { content: { 'application/json': { schema: item } } },
          responses: respObj,
        },
      },
      '/api/archive/company/delete/{deleteId}': {
        post: {
          operationId: 'companyDelete',
          summary: '删除公司',
          parameters: [{ name: 'deleteId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: respObj,
        },
      },
    },
  } as unknown as Record<string, unknown>

  const ops = compileOps(spec, 'oas-sys-x', 'sys-x')
  assert.equal(ops.length, 4, `四条能力都应编译出来，实际 ${ops.length}`)

  const resources = new Set<string>()
  for (const op of ops) {
    assert.ok(typeof op.capabilityId === 'string' && op.capabilityId !== '', `op ${op.name} 缺 capabilityId`)
    const parsed = parseCapabilityId(op.capabilityId as string)
    assert.notEqual(parsed, null)
    assert.equal(parsed?.systemId, 'sys-x')
    assert.equal(parsed?.kind, op.op.kind, 'kind 段必须与 op 种类一致')
    if (parsed !== null) resources.add(parsed.resourceId)
  }
  // ★ 关键：派生按路径族切分，list/add/update/delete 是四条独立 spec；
  //   资源段若按族取，就会变成 api_archive_company_getlist / …_add 四个"资源"，
  //   审批资产与表单按钮再也聚不到一个资源上。
  assert.deepEqual([...resources], ['Company'], '同一资源的四种能力必须共用同一个资源段')
})

test('闸门认物理名只认目录：目录里有才审，没有就不审（不靠前缀猜）', () => {
  const snap = {
    approvalPolicy: { defaultAction: 'pass', rules: [] },
    operations: [
      {
        toolId: 'openapi_oas-sys-x_company_delete',
        connectorId: 'sys-x',
        action: 'Company.delete',
        capability: 'delete',
        displayName: '删除公司',
        verb: 'delete',
        writeLike: true,
        risk: 'high',
        defaultDataScope: { kind: 'all' },
      },
    ],
    connectors: [],
    assets: [],
  } as unknown as Parameters<typeof toApprovalSubject>[2]

  assert.deepEqual(toApprovalSubject('openapi_oas-sys-x_company_delete', {}, snap), {
    kind: 'operation',
    toolId: 'openapi_oas-sys-x_company_delete',
  })
  assert.equal(toApprovalSubject('openapi_oas-sys-x_company_update', {}, snap), undefined)
  // 老路径仍在：`${connectorId}.${action}` 前缀识别不受影响
  assert.deepEqual(
    toApprovalSubject('sys-x.Company.list', {}, { ...snap, connectors: [{ connectorId: 'sys-x' }] } as typeof snap),
    { kind: 'operation', toolId: 'sys-x.Company.list' },
  )
})
