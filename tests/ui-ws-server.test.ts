/**
 * 本地 UI ws server 测试（与云端 ws 完全独立的 server 端真实传输）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { UIWsServer, DEFAULT_UI_WS_PORT } from '../dasep-core/src/ws/UIWsServer.ts'

test('UIWsServer：start 后监听，broadcast 推送给前端 client', async () => {
  const server = new UIWsServer({ port: 0 })
  assert.equal(server.listening, false)
  await server.start()
  assert.equal(server.listening, true)
  const port = server.boundPort
  assert.ok(port && port > 0, 'boundPort 应为实际端口')

  const received: unknown[] = []
  const client = new WebSocket(`ws://127.0.0.1:${port}`)
  await new Promise<void>((resolve, reject) => {
    client.once('open', resolve)
    client.once('error', reject)
  })
  client.on('message', data => received.push(JSON.parse(String(data))))

  server.broadcast({ kind: 'command.preference', message: '已添加偏好：中文' })
  await new Promise<void>(resolve => setTimeout(resolve, 200))

  assert.equal(received.length, 1)
  assert.equal((received[0] as { kind: string }).kind, 'command.preference')
  assert.equal((received[0] as { message: string }).message, '已添加偏好：中文')

  client.close()
  server.close()
})

test('UIWsServer：未监听时 broadcast 不抛错、close 幂等', async () => {
  const server = new UIWsServer()
  assert.doesNotThrow(() => server.broadcast({ kind: 'notify.platform' }))
  server.close()
  server.close()
})

test('UIWsServer：默认端口常量有效', () => {
  assert.ok(DEFAULT_UI_WS_PORT > 0 && DEFAULT_UI_WS_PORT < 65536)
  assert.equal(new UIWsServer().port, DEFAULT_UI_WS_PORT)
})

test('UIWsServer：端口被占用时自动顺延到下一个可用端口', async () => {
  const blocker = new UIWsServer({ port: 0 })
  await blocker.start()
  const taken = blocker.boundPort
  assert.ok(taken && taken > 0)

  const server = new UIWsServer({ port: taken }) // 首选端口被 blocker 占用
  await server.start()
  assert.equal(server.listening, true)
  assert.equal(server.boundPort, taken + 1, '应顺延到被占端口的下一可用端口')
  assert.notEqual(server.boundPort, taken, '不能与占用端口冲突')

  // broadcast 仍工作（新端口）
  const received: unknown[] = []
  const client = new WebSocket(`ws://127.0.0.1:${server.boundPort}`)
  await new Promise<void>((resolve, reject) => {
    client.once('open', resolve)
    client.once('error', reject)
  })
  client.on('message', data => received.push(JSON.parse(String(data))))
  server.broadcast({ kind: 'notify.platform' })
  await new Promise<void>(resolve => setTimeout(resolve, 200))
  assert.equal(received.length, 1)

  client.close()
  server.close()
  blocker.close()
})
