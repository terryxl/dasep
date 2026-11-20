/**
 * #17 MCP 出站 HTTP 传输 —— 鉴权 + 信封回归。
 *
 * 口径：
 *   1. 先跑 `connection.requestRejection`（与 `/api/dasep/*` 同一裁决）：403 直接拒，不再看 Bearer；
 *   2. 只有 401（浏览器 cookie 不成立）才补 Bearer；Bearer 错/缺 ⇒ 401；
 *   3. token 落 `~/.dasep/mcp/token.json` 0600，二次读取同值；格式坏了抛错（不静默换新）；
 *   4. POST 只吃 JSON-RPC：通知 ⇒ 202、坏 JSON ⇒ 400、GET ⇒ 405、SSE Accept ⇒ 单帧事件流。
 *
 * 跑法：`node --test tests/mcp-http.test.ts`
 */
import test from 'node:test'
import assert from 'assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  authorizeMcpRequest,
  bearerOf,
  handleMcpHttpRequest,
  readOrCreateMcpToken,
  tokenMatches,
  type McpHttpDeps,
} from '../src/mcp/http.ts'

/** 极简假响应：只记录 status/headers/body，不需要真实 socket。 */
function fakeRes() {
  const state = { status: 0, headers: {} as Record<string, string>, body: '' as string | undefined }
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      state.status = status
      state.headers = headers ?? {}
      return res
    },
    write(chunk: string) {
      state.body = (state.body ?? '') + chunk
      return true
    },
    end(chunk?: string) {
      if (chunk !== undefined) state.body = (state.body ?? '') + chunk
      return res
    },
  }
  return { res, state }
}

/** 极简假请求：headers + 可异步迭代的 body。 */
function fakeReq(options: {
  method?: string
  headers?: Record<string, string>
  body?: string
}) {
  const headers = options.headers ?? {}
  const body = options.body ?? ''
  return {
    method: options.method ?? 'POST',
    headers,
    async *[Symbol.asyncIterator]() {
      if (body !== '') yield Buffer.from(body, 'utf8')
    },
  }
}

function asRes(x: ReturnType<typeof fakeRes>): never {
  return x.res as never
}
function asReq(x: ReturnType<typeof fakeReq>): never {
  return x as never
}

test('bearerOf：大小写/空白容忍，非 Bearer 一律 undefined', () => {
  assert.equal(bearerOf('Bearer abc'), 'abc')
  assert.equal(bearerOf('bearer   abc  '), 'abc')
  assert.equal(bearerOf('Basic abc'), undefined)
  assert.equal(bearerOf(''), undefined)
  assert.equal(bearerOf(undefined), undefined)
})

test('tokenMatches：等值 true，长度不同 / 内容不同 false', () => {
  assert.equal(tokenMatches('abcdef', 'abcdef'), true)
  assert.equal(tokenMatches('abcdef', 'abcde'), false)
  assert.equal(tokenMatches('abcdef', 'abcdeg'), false)
  assert.equal(tokenMatches('', ''), true)
})

test('鉴权：403 栅栏优先于 Bearer；cookie 放行；401 时 Bearer 生效', () => {
  const TOKEN = 'token-value'

  // 403：即使 Bearer 正确也拒
  assert.equal(
    authorizeMcpRequest(
      { headers: { authorization: 'Bearer token-value' } },
      { requestRejection: () => 403 },
      TOKEN,
    ),
    403,
  )

  // cookie 成立（undefined）⇒ 放行，不看 Bearer
  assert.equal(authorizeMcpRequest({ headers: {} }, { requestRejection: () => undefined }, TOKEN), undefined)

  // 401 + 正确 Bearer ⇒ 放行
  assert.equal(
    authorizeMcpRequest(
      { headers: { authorization: 'Bearer token-value' } },
      { requestRejection: () => 401 },
      TOKEN,
    ),
    undefined,
  )

  // 401 + 错 Bearer ⇒ 401
  assert.equal(
    authorizeMcpRequest({ headers: { authorization: 'Bearer nope' } }, { requestRejection: () => 401 }, TOKEN),
    401,
  )

  // 401 + 无 Bearer ⇒ 401
  assert.equal(authorizeMcpRequest({ headers: {} }, { requestRejection: () => 401 }, TOKEN), 401)

  // 未注入裁决（DSH 未就绪）+ 无 token ⇒ fail-closed 401
  assert.equal(authorizeMcpRequest({ headers: {} }, {}, undefined), 401)
})

test('token 文件：首次签发 0600、二次同值、格式坏了抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-mcp-token-'))
  const path = join(dir, 'mcp', 'token.json')
  try {
    const first = readOrCreateMcpToken(path)
    assert.equal(first.version, 1)
    assert.ok(first.token.length >= 16)
    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as { token: string }
    assert.equal(onDisk.token, first.token)
    const second = readOrCreateMcpToken(path)
    assert.equal(second.token, first.token, '二次读取不得换 token')

    writeFileSync(path, '{"version":1,"token":"short"}', 'utf8')
    assert.throws(() => readOrCreateMcpToken(path), /格式不合法/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** 注入式依赖：鉴权通过 + JSON-RPC 由假 handle 应答，避免碰本机部署清单。 */
function deps(overrides: Partial<McpHttpDeps> = {}): McpHttpDeps {
  return {
    requestRejection: () => 401,
    token: () => 'token-value',
    handle: async (message) => {
      const m = message as { id?: string | number; method?: string }
      // 与真实 outbound 一致：通知（无 id）不响应
      if (m.id === undefined) return undefined
      if (m.method === 'initialize') {
        return { jsonrpc: '2.0' as const, id: m.id, result: { protocolVersion: '2024-11-05' } }
      }
      return { jsonrpc: '2.0' as const, id: m.id, result: { ok: true } }
    },
    ...overrides,
  }
}

test('HTTP：未带 Bearer ⇒ 401；带 Bearer 的 initialize ⇒ 200 JSON', async () => {
  const noAuth = fakeRes()
  await handleMcpHttpRequest(
    asReq(fakeReq({ body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) })),
    asRes(noAuth),
    deps(),
  )
  assert.equal(noAuth.state.status, 401)

  const ok = fakeRes()
  await handleMcpHttpRequest(
    asReq(fakeReq({
      headers: { authorization: 'Bearer token-value' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    })),
    asRes(ok),
    deps(),
  )
  assert.equal(ok.state.status, 200)
  const payload = JSON.parse(ok.state.body ?? '{}') as { result?: { protocolVersion?: string } }
  assert.equal(payload.result?.protocolVersion, '2024-11-05')
})

test('HTTP：通知 ⇒ 202 空响应；坏 JSON ⇒ 400；GET ⇒ 405；DELETE ⇒ 204', async () => {
  const notify = fakeRes()
  await handleMcpHttpRequest(
    asReq(fakeReq({
      headers: { authorization: 'Bearer token-value' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })),
    asRes(notify),
    deps(),
  )
  assert.equal(notify.state.status, 202)

  const bad = fakeRes()
  await handleMcpHttpRequest(
    asReq(fakeReq({ headers: { authorization: 'Bearer token-value' }, body: '{not json' })),
    asRes(bad),
    deps(),
  )
  assert.equal(bad.state.status, 400)

  const get = fakeRes()
  await handleMcpHttpRequest(
    asReq(fakeReq({ method: 'GET', headers: { authorization: 'Bearer token-value' } })),
    asRes(get),
    deps(),
  )
  assert.equal(get.state.status, 405)

  const del = fakeRes()
  await handleMcpHttpRequest(
    asReq(fakeReq({ method: 'DELETE', headers: { authorization: 'Bearer token-value' } })),
    asRes(del),
    deps(),
  )
  assert.equal(del.state.status, 204)
})

test('HTTP：Accept 只要 text/event-stream ⇒ 单帧 SSE', async () => {
  const sse = fakeRes()
  await handleMcpHttpRequest(
    asReq(fakeReq({
      headers: { authorization: 'Bearer token-value', accept: 'text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })),
    asRes(sse),
    deps(),
  )
  assert.equal(sse.state.status, 200)
  assert.equal(sse.state.headers['content-type'], 'text/event-stream')
  assert.match(sse.state.body ?? '', /event: message\ndata: /)
})

test('HTTP：403 栅栏下 Bearer 无效', async () => {
  const res = fakeRes()
  await handleMcpHttpRequest(
    asReq(fakeReq({ headers: { authorization: 'Bearer token-value' }, body: '{}' })),
    asRes(res),
    deps({ requestRejection: () => 403 }),
  )
  assert.equal(res.state.status, 403)
})
