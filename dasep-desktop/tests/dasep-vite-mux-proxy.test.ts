/**
 * dev 代理 WS 隧道（vite.config.ts#dshApiProxy）的 409 回归测试。
 *
 * 背景（2026-11-15）：曾把 token→cookie 交换从 `/` 改成优先
 * `/connect?interactions=answer`，后者下发 v2 operator cookie，对应 publishPeer()
 * 建的一个独立 Peer。`rpc-host.ts#admitConnection` 对该 Peer 只允许一条 mux socket
 * （record.ownsSocket → 第二条 409）。dev 下所有 localhost:1420 客户端共用代理里缓存的
 * 那一枚 cookie，于是「桌面版先连上 → 网页版永远 409」，整页刷新也解不掉。
 *
 * 修法：退回 `/` 的 v1 浏览器 cookie → browserPeer 不在 peers map 里 → 直接放行；
 * 且 HTTP（含 `$events/result` 回执）与 mux 共用同一枚 cookie，Peer 一致。
 *
 * 本测试用假 DSH 复现 vendor 规则：v2 cookie 同 Peer 第二条回 409；v1 cookie 全部放行。
 * 断言代理只走 `/`、两条 mux 都握手成功。
 *
 * 运行：node --test tests/dasep-vite-mux-proxy.test.ts
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import os from 'node:os'

/** 假浏览器侧 socket：收集隧道写回来的响应字节。 */
class FakeBrowserSocket extends Duplex {
  readonly chunks: string[] = []
  constructor() {
    super()
  }
  _read(): void {}
  _write(chunk: Buffer | string, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk)
    cb()
  }
  get text(): string {
    return this.chunks.join('')
  }
}

/** 从 HTTP upgrade 请求文本里取 Cookie 值。 */
function cookieOf(request: string): string | null {
  const line = request.split('\r\n').find((l) => /^cookie:/i.test(l))
  return line === undefined ? null : line.slice(line.indexOf(':') + 1).trim()
}

test('代理走 v1 浏览器 cookie：两条 mux 共用同一枚且都不触发 409', async () => {
  // ── 假 DSH：模拟 vendor 的「v2 operator Peer 只允许一条 mux」规则 ──
  const seenCookies: string[] = []
  const responses: string[] = []
  const accepted = new Set<Socket>()
  const fakeDsh = createServer((socket) => {
    accepted.add(socket)
    socket.on('close', () => accepted.delete(socket))
    socket.once('data', (chunk: Buffer) => {
      const request = chunk.toString('utf8')
      const cookie = cookieOf(request)
      assert.ok(cookie !== null, '隧道必须带上 Cookie 头')
      seenCookies.push(cookie)
      // v1 浏览器 cookie 不带 operator id（本测试用 `dsh_browser=…` 表示）→ browserPeer
      // 不在 peers map 里 → admitConnection 直接放行，多条 mux 都允许。
      // v2 operator cookie（dsh_peer=…）同 Peer 第二条会被判 409。
      const isV2 = cookie.includes('dsh_peer=')
      const duplicate = isV2 && seenCookies.filter((c) => c === cookie).length > 1
      const status = duplicate ? '409 Conflict' : '101 Switching Protocols'
      responses.push(status)
      socket.write(
        `HTTP/1.1 ${status}\r\n` +
          (duplicate ? 'Content-Length: 8\r\nConnection: close\r\n\r\nconflict' : 'Upgrade: websocket\r\nConnection: Upgrade\r\n\r\n'),
      )
      if (duplicate) socket.end()
    })
  })
  await new Promise<void>((resolve) => fakeDsh.listen(0, '127.0.0.1', resolve))
  const addr = fakeDsh.address()
  assert.ok(addr !== null && typeof addr === 'object')
  const dshOrigin = `http://127.0.0.1:${addr.port}`

  // ── 把 readDshUrl() 指向临时目录，避免碰用户真实的 last-url.txt ──
  const home = mkdtempSync(join(tmpdir(), 'dasep-mux-test-'))
  const dshDir = join(home, '.dasep', 'dsh')
  mkdirSync(dshDir, { recursive: true })
  writeFileSync(join(dshDir, 'last-url.txt'), `${dshOrigin}/?token=test-token\n`)
  const realHomedir = homedir
  os.homedir = () => home

  // ── mock token→cookie 交换 ──
  const realFetch = globalThis.fetch
  const fetched: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    fetched.push(url)
    // `/connect` 若被误用，下发 v2 operator cookie；`/` 下发 v1 浏览器 cookie。
    const isConnect = url.includes('/connect?')
    return new Response(null, {
      status: isConnect ? 302 : 302,
      headers: {
        'set-cookie': isConnect
          ? 'dsh_peer=operator-1; Path=/; HttpOnly'
          : 'dsh_browser=v1-session; Path=/; HttpOnly',
      },
    })
  }) as typeof fetch

  try {
    // patch homedir 之后再加载配置：LAST_URL_FILE 是模块顶层常量。
    const { loadConfigFromFile } = await import('vite')
    const loaded = await loadConfigFromFile(
      { command: 'serve', mode: 'development' },
      join(process.cwd(), 'vite.config.ts'),
    )
    assert.ok(loaded, 'vite.config.ts 必须能加载')
    const plugins = (loaded.config.plugins ?? []).flat(Infinity) as {
      name?: string
      configureServer?: (s: unknown) => void
    }[]
    const proxy = plugins.find((p) => p?.name === 'dasep:dsh-api-proxy')
    assert.ok(proxy?.configureServer, '必须找到 dshApiProxy 插件')

    const httpServer = new EventEmitter()
    proxy.configureServer({ middlewares: { use: () => {} }, httpServer })

    // ── 模拟两次独立的 WS upgrade（桌面版窗口 + 浏览器网页）──
    const sockets: FakeBrowserSocket[] = []
    for (let i = 0; i < 2; i += 1) {
      const socket = new FakeBrowserSocket()
      sockets.push(socket)
      httpServer.emit(
        'upgrade',
        {
          url: '/api/remote.mux',
          headers: {
            'sec-websocket-key': `dGhlIHNhbXBsZSBub25jZQ==${i}`,
            'sec-websocket-version': '13',
          },
        },
        socket,
        Buffer.alloc(0),
      )
    }

    // 隧道是异步的（await ensureReady → net.createConnection），等两边都落地。
    const deadline = Date.now() + 5_000
    while (seenCookies.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }

    assert.equal(seenCookies.length, 2, '假 DSH 应收到两条 upgrade')
    assert.ok(
      fetched.every((u) => !u.includes('/connect?')),
      '代理必须只走 `/`（v1 浏览器 cookie），不能改用 /connect 的 v2 operator cookie',
    )
    assert.ok(
      seenCookies.every((c) => c.includes('dsh_browser=')),
      '两条 mux 都应带 v1 浏览器 cookie',
    )
    assert.equal(seenCookies[0], seenCookies[1], 'HTTP 与 mux 共用同一枚 cookie（Peer 一致）')
    assert.deepEqual(
      responses,
      ['101 Switching Protocols', '101 Switching Protocols'],
      'v1 browserPeer 允许多条 mux；若误用 v2 共用一枚，第二条会被判 409',
    )
    assert.match(sockets[1].text, /101 Switching Protocols/, '浏览器侧应收到成功握手')
  } finally {
    globalThis.fetch = realFetch
    os.homedir = realHomedir
    for (const socket of accepted) socket.destroy()
    accepted.clear()
    await new Promise<void>((resolve) => fakeDsh.close(() => resolve()))
    rmSync(home, { recursive: true, force: true })
  }
})
