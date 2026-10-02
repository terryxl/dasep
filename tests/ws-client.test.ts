/**
 * dasep-remote-client WebSocket 装配测试：
 *  1. `parseInbound` 下行 envelope 解析（纯函数）；
 *  2. `installWsClient` 单机 / 无客户端跳过（判空降级）；
 *  3. 集成：本地 ws server 推送 → 装配 → `ctx.emit('dasep/ws/message')` 广播；
 *  4. `dasep-core` WsClient 生命周期（连接 → open → 收消息 → close 终态）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { parseInbound, installWsClient } from '../dasep-plugins/control-security/dasep-remote-client/src/websocket/install-ws-client.ts'
import { createWsLifecycle } from '../dasep-core/src/index.ts'

const silentLogger = { info(){}, warn(){}, error(){}, debug(){} }

// ── 1. parseInbound ────────────────────────────────────────────────────

test('parseInbound：合法 JSON envelope（string / Buffer / ArrayBuffer）', () => {
  const env = { type: 'approval.pending', data: { id: '1' }, ts: 123 }
  const raw = JSON.stringify(env)
  assert.deepEqual(parseInbound(raw), env)
  assert.deepEqual(parseInbound(Buffer.from(raw)), env)
  assert.deepEqual(parseInbound(new TextEncoder().encode(raw)), env)
})

test('parseInbound：data / ts 可缺省；type 缺失或非字符串 → undefined', () => {
  assert.deepEqual(parseInbound(JSON.stringify({ type: 'hello' })), { type: 'hello' })
  assert.equal(parseInbound(JSON.stringify({ data: { a: 1 } })), undefined)
  assert.equal(parseInbound(JSON.stringify({ type: 42 })), undefined)
  assert.equal(parseInbound(JSON.stringify({})), undefined)
})

test('parseInbound：非法 JSON / 非文本数据 → undefined（不抛错）', () => {
  assert.equal(parseInbound('not-json{'), undefined)
  assert.equal(parseInbound(undefined), undefined)
  assert.equal(parseInbound(42), undefined)
})

// ── 2. installWsClient 判空降级 ────────────────────────────────────────

test('installWsClient：无 saas.baseUrl（本地单机）→ 跳过装配', () => {
  const ctx = { dasepLogger: silentLogger } as never
  const r = installWsClient(ctx as never, { baseUrl: '' })
  assert.equal(r, undefined)
  assert.equal((ctx as { dasepWs?: unknown }).dasepWs, undefined)
})

test('installWsClient：有 baseUrl 无 HTTP 客户端 → 跳过装配', () => {
  const ctx = { dasepLogger: silentLogger } as never
  const r = installWsClient(ctx as never, { baseUrl: 'http://x', client: undefined as never })
  assert.equal(r, undefined)
  assert.equal((ctx as { dasepWs?: unknown }).dasepWs, undefined)
})

// ── 3. 集成：装配 + 下行广播 ──────────────────────────────────────────

test('集成：连接本地 ws server，server 推送 envelope → ctx.emit 广播收到', async () => {
  const server = new WebSocketServer({ port: 0 })
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  const port = (server.address() as { port: number }).port
  const url = `ws://127.0.0.1:${port}`

  // fake HTTP 客户端：加密取端点 API 返回本地 server 连接信息。
  const fakeClient = {
    get: async () => ({ ok: true, status: 200, data: { endpoint: { wsUrl: url, token: 't' } } }),
  }

  const events: Array<{ event: string; args: unknown[] }> = []
  const ctx = {
    dasepLogger: silentLogger,
    emit: (event: string, ...args: unknown[]) => { events.push({ event, args }); return true },
    on: () => () => {},
  } as never

  // server 一旦收到连接即推送一条下行 envelope。
  const pushed = new Promise<void>(resolve => {
    server.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'approval.pending', data: { id: '1' }, ts: 1700000000000 }))
      resolve()
    })
  })

  const lifecycle = installWsClient(ctx as never, {
    client: fakeClient as never,
    baseUrl: 'http://mock',
    reconnect: { maxAttempts: 0 },
  })
  assert.ok(lifecycle, '应装配成功（挂 ctx.dasepWs）')
  assert.equal((ctx as { dasepWs?: unknown }).dasepWs, lifecycle)

  await pushed
  // 等广播事件送达。
  await new Promise<void>(resolve => setTimeout(resolve, 300))

  const msg = events.find(e => e.event === 'approval.pending')
  assert.ok(msg, '应按 type 广播（approval.pending）事件')
  assert.deepEqual(msg.args[0], { type: 'approval.pending', data: { id: '1' }, ts: 1700000000000 })
  assert.equal(events.some(e => e.event === 'dasep/ws/message'), false, '不应再用通用 message 事件名')

  lifecycle!.close()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

test('集成：未知 type 走 WS_FALLBACK_EVENT（dasep/notify/message）兜底', async () => {
  const server = new WebSocketServer({ port: 0 })
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  const port = (server.address() as { port: number }).port
  const url = `ws://127.0.0.1:${port}`

  const fakeClient = {
    get: async () => ({ ok: true, status: 200, data: { endpoint: { wsUrl: url, token: 't' } } }),
  }
  const events: Array<{ event: string; args: unknown[] }> = []
  const ctx = {
    dasepLogger: silentLogger,
    emit: (event: string, ...args: unknown[]) => { events.push({ event, args }); return true },
    on: () => () => {},
  } as never

  const pushed = new Promise<void>(resolve => {
    server.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'some.unknown', data: { x: 1 } }))
      resolve()
    })
  })

  const lifecycle = installWsClient(ctx as never, {
    client: fakeClient as never,
    baseUrl: 'http://mock',
    reconnect: { maxAttempts: 0 },
  })
  await pushed
  await new Promise<void>(resolve => setTimeout(resolve, 300))

  const fb = events.find(e => e.event === 'dasep/notify/message')
  assert.ok(fb, '未知 type 应广播到 dasep/notify/message')
  assert.deepEqual(fb.args[0], { type: 'some.unknown', data: { x: 1 } })

  lifecycle!.close()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

// ── 4. dasep-core WsClient 生命周期 ───────────────────────────────────

test('WsClient：连接本地 server → state=open → 收消息 → close 终态', async () => {
  const server = new WebSocketServer({ port: 0 })
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  const port = (server.address() as { port: number }).port

  const states: string[] = []
  const messages: unknown[] = []
  const client = createWsLifecycle({
    endpoint: { wsUrl: `ws://127.0.0.1:${port}`, token: 't' },
    heartbeatIntervalMs: 5_000,
    reconnect: { maxAttempts: 0 },
  })
  client.on('state', e => states.push(e.state ?? ''))
  client.on('message', e => messages.push(e.data))

  const greeted = new Promise<void>(resolve => {
    server.on('connection', ws => {
      ws.send('ping')
      ws.on('message', d => ws.send(String(d)))
      resolve()
    })
  })

  await client.connect()
  await greeted
  await new Promise<void>(resolve => setTimeout(resolve, 200))

  assert.ok(states.includes('open'), `应到达 open：${states.join('→')}`)
  assert.equal(messages.length, 1, '应收到 server 消息')
  client.send('echo')
  await new Promise<void>(resolve => setTimeout(resolve, 200))
  assert.equal(messages.length, 2, '应收到 echo 回包')

  client.close()
  assert.equal(client.state, 'closed')
  await new Promise<void>(resolve => server.close(() => resolve()))
})
