/**
 * 目录风险等级（P1-2）：`buildOperationsOf` 要按**契约声明 → 配置 → 内置**算风险，
 * `compileOps` 要把契约的 `x-risk-level` 原样落到部署清单（桌面侧只读得到清单）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ViewDescriptor } from '@dasep-ai/common'
import { buildOperationsOf } from '../src/data/business-catalog.ts'
import { compileOps } from '../src/openapi-forge/connector.ts'
import { buildQuery } from '../src/openapi-forge/call-tool.ts'
import type { ForgeOpSpec } from '../src/openapi-forge/types.ts'

function viewOf(bindings: ViewDescriptor['bindings']): ViewDescriptor {
  return {
    viewId: 'openapi:s1_company',
    connectorId: 'sys-1',
    title: '公司',
    source: 'openapi',
    capabilities: bindings.map((b) => b.capability),
    bindings,
  }
}

test('buildOperationsOf：契约声明优先（update 声明 read 就是 low，不被"写类一律 high"覆盖）', () => {
  const views = [
    viewOf([
      { capability: 'list', toolId: 'openapi_s1_company_getlist_list', target: 'tool' },
      { capability: 'update', toolId: 'openapi_s1_company_update_update', target: 'tool' },
      { capability: 'delete', toolId: 'openapi_s1_company_delete_delete', target: 'tool' },
    ]),
  ]
  const ops = buildOperationsOf(views, {
    declared: {
      openapi_s1_company_getlist_list: 'low',
      openapi_s1_company_update_update: 'low',
      openapi_s1_company_delete_delete: 'high',
    },
  })
  assert.deepEqual(
    ops.map((o) => [o.capability, o.risk]),
    [
      ['list', 'low'],
      ['update', 'low'],
      ['delete', 'high'],
    ],
  )
  // writeLike 与 risk 是两件事：update 风险低，但仍是写类（照样进审批闸门）
  assert.equal(ops.find((o) => o.capability === 'update')?.writeLike, true)
})

test('buildOperationsOf：契约没声明时按 verb 的配置/内置兜底（update=medium、delete=high）', () => {
  const views = [
    viewOf([
      { capability: 'list', toolId: 't_list', target: 'tool' },
      { capability: 'create', toolId: 't_create', target: 'tool' },
      { capability: 'update', toolId: 't_update', target: 'tool' },
      { capability: 'delete', toolId: 't_delete', target: 'tool' },
    ]),
  ]
  const ops = buildOperationsOf(views)
  assert.deepEqual(
    ops.map((o) => [o.capability, o.risk]),
    [
      ['list', 'low'],
      ['create', 'medium'],
      ['update', 'medium'],
      ['delete', 'high'],
    ],
  )
})

test('compileOps：契约的 x-risk-level 落到部署清单（桌面只读得到清单）', () => {
  const rowSchema = {
    type: 'object',
    properties: { id: { type: 'string' }, name: { type: 'string' } },
  }
  const listSchema = {
    type: 'object',
    properties: { data: { type: 'array', items: rowSchema } },
  }
  const spec = {
    openapi: '3.0.3',
    info: { title: '测试系统', version: '1' },
    paths: {
      '/company/getlist': {
        get: {
          operationId: 'companyList',
          summary: '公司列表',
          tags: ['company'],
          responses: { '200': { description: 'ok', content: { 'application/json': { schema: listSchema } } } },
        },
      },
      '/company/update': {
        post: {
          operationId: 'companyUpdate',
          summary: '修改公司',
          tags: ['company'],
          'x-risk-level': 'danger',
          requestBody: { content: { 'application/json': { schema: rowSchema } } },
          responses: { '200': { description: 'ok', content: { 'application/json': { schema: rowSchema } } } },
        },
      },
    },
  }
  const ops = compileOps(spec, 'oas-sys-1', 'sys-1')
  assert.ok(ops.length > 0, '至少编译出一个 op')
  const update = ops.find((o) => o.op.kind === 'update')
  assert.ok(update !== undefined, '应有 update 能力')
  // 落盘是**归一化后的三档**（契约为 `danger` → `high`），桌面侧不必再懂契约词表
  assert.equal(update?.risk, 'high')
  // 没有声明的 op 不写空字符串（下游据此走配置兜底）
  const list = ops.find((o) => o.op.kind === 'list')
  assert.equal(list?.risk, undefined)
})

/**
 * 裸写类接口（无响应字段、无路径参数、无 query、无 body）—— 2026-11-23 用户口径：
 * 「录到了写接口就必须有对应工具」。两段都要通：**能编译出工具** + **调用时 id 发得出去**。
 */
test('裸写类接口：编译出 delete 工具（带可选 id），且未声明参数时 id 会走到 query', () => {
  const spec = {
    openapi: '3.0.3',
    info: { title: '裸接口系统', version: '1' },
    paths: {
      '/archive/company/remove': { post: { responses: { '200': { description: 'ok' } } } },
    },
  }
  const ops = compileOps(spec, 'oas-bare', 'bare-1')
  const del = ops.find((o) => o.op.kind === 'delete')
  assert.ok(del !== undefined, '裸删除接口必须产出 delete 工具（不能再被 empty-schema 丢掉）')

  const params = del.parameters as { properties: Record<string, unknown>; required: string[] }
  assert.ok(params.properties.id !== undefined, '必须带可选 id，否则模型没法说明删哪一条')
  assert.equal(params.required.length, 0, 'id 保持可选（有些系统靠会话上下文或服务端固定参数）')

  // 执行侧：`buildQuery` 只发"声明过的参数"，裸 op 若不兜底，id 会被静默丢掉 ——
  // 用户会看到"调用成功"，但业务上什么都没删。
  const q = buildQuery({ kind: 'delete', method: 'POST', path: '/archive/company/remove' } as ForgeOpSpec, { id: 'c-1' })
  assert.equal(q.get('id'), 'c-1', '裸 op 的 id 必须真正发出去')

  // 有声明参数的 op 不受影响：多传的键仍不发，避免污染既有请求
  const q2 = buildQuery({ kind: 'update', method: 'POST', path: '/archive/company/update', paramIn: { companyId: 'query' } } as ForgeOpSpec, {
    companyId: 'c-9',
    extra: 'x',
  })
  assert.deepEqual([...q2.keys()], ['companyId'], '已声明参数的 op 只发声明过的键')
})
