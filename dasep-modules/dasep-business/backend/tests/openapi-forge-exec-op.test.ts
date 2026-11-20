/**
 * 执行内核（`openapi-forge/call-tool.ts#execForgeOp`）回归。
 *
 * 三处调用点（列表取数 / 写操作 / 关联字段选项）以前各自把
 * `"HTTP 200 OK\n----\n{…}"` 这段文本切一遍，口径还会漂。现在解析只在 `execForgeOp` 里做，
 * 这份测试守的就是它的四条口径：
 *   - 2xx + JSON → `ok:true`、`json` 有值；
 *   - 4xx → `ok:false`、`error` 带状态行与正文摘要（**不抛**）；
 *   - 2xx 但不是 JSON → `ok:true` 但 `json` 为 undefined（由调用方决定怎么提示）；
 *   - 连不上 → `status:0`、`ok:false`、`error` 是"请求失败：…"（不伪装成 HTTP 错误）。
 *
 * 跑法：`node --test tests/openapi-forge-exec-op.test.ts`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { execForgeOp, type CallForgeOpArgs } from '../src/openapi-forge/call-tool.ts'

type Handler = (path: string) => { status: number; body: string }

async function withServer(handler: Handler, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createServer((req, res) => {
    const out = handler(req.url ?? '')
    res.writeHead(out.status, { 'content-type': 'application/json' })
    res.end(out.body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    await run(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function opArgs(baseUrl: string, path: string): CallForgeOpArgs {
  return { baseUrl, op: { kind: 'list', method: 'GET', path }, args: {} }
}

test('2xx + JSON：ok / status / json 都能直接用', async () => {
  await withServer(
    () => ({ status: 200, body: JSON.stringify({ data: { items: [{ id: '1' }] } }) }),
    async (baseUrl) => {
      const res = await execForgeOp(opArgs(baseUrl, '/api/archive/company/getlist'))
      assert.equal(res.ok, true)
      assert.equal(res.status, 200)
      assert.deepEqual((res.json as { data: { items: unknown[] } }).data.items.length, 1)
    },
  )
})

test('4xx：ok=false，error 里带状态行（调用方不需要再切文本）', async () => {
  await withServer(
    () => ({ status: 401, body: JSON.stringify({ message: 'token expired' }) }),
    async (baseUrl) => {
      const res = await execForgeOp(opArgs(baseUrl, '/api/archive/company/getlist'))
      assert.equal(res.ok, false)
      assert.equal(res.status, 401)
      assert.match(res.error ?? '', /HTTP 401/)
      assert.match(res.error ?? '', /token expired/)
    },
  )
})

test('2xx 但不是 JSON：不算失败，json 留 undefined（由调用方提示）', async () => {
  await withServer(
    () => ({ status: 200, body: '<html>not json</html>' }),
    async (baseUrl) => {
      const res = await execForgeOp(opArgs(baseUrl, '/index.html'))
      assert.equal(res.ok, true)
      assert.equal(res.status, 200)
      assert.equal(res.json, undefined)
      assert.match(res.text, /not json/)
    },
  )
})

test('连不上：status=0、error 是「请求失败：…」，不伪装成 HTTP 错误', async () => {
  // 先占一个端口再关掉，拿到一个确定没人在听的地址
  await withServer(() => ({ status: 200, body: '{}' }), async (baseUrl) => {
    const res = await execForgeOp(opArgs(baseUrl, '/api/archive/company/getlist'))
    assert.equal(res.ok, true, '服务还活着时应当成功 —— 这条先证明 baseUrl 拼得对')
  })

  const res = await execForgeOp(opArgs('http://127.0.0.1:1', '/api/archive/company/getlist'))
  assert.equal(res.ok, false)
  assert.equal(res.status, 0)
  assert.match(res.error ?? '', /请求失败/)
})
