/**
 * #17 MCP 出站出口 —— 纯适配层回归。
 *
 * 口径：
 *   1. 工具清单来自部署清单（契约编译产物），不另造名字；
 *   2. 读工具：`tools/call` 直接执行；
 *   3. 写工具（create/update/delete）：**没有闸门就拒绝**（fail-closed，外部入口不许绕过审批）；
 *   4. 闸门 `approve` → 只返回 pending + 单号，**绝不在这里执行**；
 *   5. JSON-RPC 信封：initialize / tools/list / tools/call / 未知方法 -32601 / 通知不响应。
 *
 * 跑法：`node --test tests/mcp-outbound.test.ts`
 */
import test from 'node:test'
import assert from 'assert/strict'

import {
  buildMcpToolList,
  createMcpOutbound,
  type McpGateDecision,
  type McpToolDescriptor,
} from '../src/mcp/outbound.ts'

function tool(name: string): McpToolDescriptor {
  return { name, description: name, inputSchema: { type: 'object', properties: {} } }
}

const TOOLS = [
  tool('openapi_oas-sys-x_company_getlist'),
  tool('openapi_oas-sys-x_company_create'),
  tool('openapi_oas-sys-x_company_delete'),
]

test('buildMcpToolList：按名字去重并排序（同名后部署覆盖）', () => {
  const list = buildMcpToolList([
    {
      serverName: 'a', systemId: 'sys-a', baseUrl: 'http://a', credRef: 'c',
      ops: [{ name: 'openapi_a_x_list', description: 'l', parameters: {}, op: { kind: 'list', method: 'GET', path: '/x' } as never }],
    },
    {
      serverName: 'b', systemId: 'sys-b', baseUrl: 'http://b', credRef: 'c',
      ops: [{ name: 'openapi_b_y_create', description: 'c', parameters: {}, op: { kind: 'create', method: 'POST', path: '/y' } as never }],
    },
  ])
  assert.deepEqual(list.map((t) => t.name), ['openapi_a_x_list', 'openapi_b_y_create'])
})

test('JSON-RPC：initialize / tools/list / 未知方法 / 通知 / 非法请求', async () => {
  const out = createMcpOutbound({ tools: TOOLS, execute: async () => ({ ok: true }), lookupOp: () => undefined })

  const init = await out.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(init?.result?.['protocolVersion'] !== undefined, true)
  assert.deepEqual(init?.result?.['serverInfo'], { name: 'dasep-outbound', version: '1.0.0' })

  const list = await out.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal((list?.result as { tools: unknown[] }).tools.length, 3)

  const unknown = await out.handle({ jsonrpc: '2.0', id: 3, method: 'resources/list' })
  assert.equal(unknown?.error?.code, -32601)

  assert.equal(await out.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined, '通知不响应')

  const bad = await out.handle('not an object')
  assert.equal(bad?.error?.code, -32600)
})

test('读工具：直接执行，返回文本内容', async () => {
  const calls: string[] = []
  const out = createMcpOutbound({
    tools: TOOLS,
    execute: async (name) => { calls.push(name); return { total: 3 } },
    lookupOp: () => undefined,
  })
  const res = await out.handle({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'openapi_oas-sys-x_company_getlist', arguments: {} },
  })
  const result = res?.result as { content: Array<{ text: string }>; isError?: boolean }
  assert.equal(result.isError, undefined)
  assert.deepEqual(JSON.parse(result.content[0].text), { total: 3 })
  assert.deepEqual(calls, ['openapi_oas-sys-x_company_getlist'])
})

test('写工具：无闸门一律拒绝（fail-closed，外部入口不许绕过审批）', async () => {
  let executed = 0
  const out = createMcpOutbound({
    tools: TOOLS,
    execute: async () => { executed += 1; return { ok: true } },
    lookupOp: () => undefined,
  })
  const res = await out.handle({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'openapi_oas-sys-x_company_delete', arguments: { id: '1' } },
  })
  const result = res?.result as { content: Array<{ text: string }>; isError?: boolean }
  assert.equal(result.isError, true, '写操作必须报错')
  assert.match(result.content[0].text, /未接审批闸门/)
  assert.equal(executed, 0, '绝不能执行')
})

test('写工具：gate=approve → 只返回 pending + 单号，不执行；gate=block → 拦截', async () => {
  let executed = 0
  const decisions: Array<{ name: string; verb: string }> = []
  const gate = async (input: McpToolDescriptor & { verb: string }): Promise<McpGateDecision> => {
    decisions.push({ name: input.name, verb: input.verb })
    return input.name.endsWith('_create')
      ? { decision: 'approve', taskId: 'task-1', ticketCode: 'AP-20261119-0001' }
      : { decision: 'block', reason: '高风险删除被策略禁止' }
  }
  const out = createMcpOutbound({
    tools: TOOLS,
    gate,
    execute: async () => { executed += 1; return { ok: true } },
    lookupOp: () => undefined,
  })

  const approveRes = await out.handle({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'openapi_oas-sys-x_company_create', arguments: { body: { name: '公司A' } } },
  })
  const approveResult = approveRes?.result as { content: Array<{ text: string }>; isError?: boolean }
  assert.equal(approveResult.isError, undefined)
  assert.match(approveResult.content[0].text, /已提交人工审核（单号 AP-20261119-0001）/)
  assert.equal(executed, 0, '审批单不等于执行')

  const blockRes = await out.handle({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'openapi_oas-sys-x_company_delete', arguments: { id: '1' } },
  })
  const blockResult = blockRes?.result as { content: Array<{ text: string }>; isError?: boolean }
  assert.equal(blockResult.isError, true)
  assert.match(blockResult.content[0].text, /已拦截/)
  assert.equal(executed, 0)
  assert.deepEqual(decisions.map((d) => d.verb), ['create', 'delete'], '闸门必须收到正确动词')
})

test('写工具：gate=allow → 执行（允许是闸门给出的结论，不是 MCP 自己判）', async () => {
  let executed = 0
  const out = createMcpOutbound({
    tools: TOOLS,
    gate: async () => ({ decision: 'allow' }),
    execute: async () => { executed += 1; return { ok: true } },
    lookupOp: () => undefined,
  })
  const res = await out.handle({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'openapi_oas-sys-x_company_create', arguments: { body: {} } },
  })
  assert.equal(executed, 1)
  assert.equal((res?.result as { isError?: boolean }).isError, undefined)
})

test('未知工具：报错而不是执行', async () => {
  const out = createMcpOutbound({ tools: TOOLS, execute: async () => { throw new Error('smoke') }, lookupOp: () => undefined })
  const res = await out.handle({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'openapi_oas-sys-x_nope_create', arguments: {} },
  })
  const result = res?.result as { content: Array<{ text: string }>; isError?: boolean }
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /未知工具/)
})
