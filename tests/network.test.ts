/**
 * 网络统一检测测试：
 *  - NetworkMonitor（OS 网卡 + 云端探测聚合，`online/offline` 单一状态，change 事件）；
 *  - HttpClient 断网闸门（networkGuard=false → 请求短路，不发起）；
 *  - host 装配（bootstrap 注入 `ctx.dasepNetwork`）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNetworkMonitor } from '../dasep-core/src/network/NetworkMonitor.ts'
import { DasepHttpClient } from '../dasep-common/src/http/dasep-client.ts'
import { bootstrapDasepContext } from '../host/bootstrap.ts'
import type { DasepContext } from '../dasep-common/src/types/context.types.ts'

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

test('NetworkMonitor：无云端目标且 OS 有网卡 → online，start/stop 幂等', async () => {
  const m = createNetworkMonitor({ probeIntervalMs: 60_000 }) // 慢间隔，测试期不重复探测
  const calls: string[] = []
  m.on('change', s => calls.push(s))
  m.start()
  await delay(30) // 立即 evaluate 完成后
  assert.equal(m.isOnline(), true, 'OS 有网卡 + 无云端 → 在线')
  assert.equal(m.status, 'online')
  assert.equal(calls.length, 0, '初始即 online，无切换 → 不触发 change')
  // start 幂等：再次 start 不重建 timer
  m.start()
  assert.equal(m.isOnline(), true)
  m.stop()
  m.stop() // stop 幂等
})

test('NetworkMonitor：change 订阅可注销，stop 后不再探测', async () => {
  const m = createNetworkMonitor({ probeIntervalMs: 60_000 })
  let hit = 0
  const unsub = m.on('change', () => hit++)
  unsub()
  m.start()
  await delay(30)
  assert.equal(hit, 0)
  m.stop()
})

test('HttpClient：networkGuard=false 短路，不发起请求', async () => {
  const client = new DasepHttpClient({
    baseUrl: 'http://127.0.0.1:9', // 不可达地址——若真发起会失败；短路则不会尝试
    serviceToken: 't',
    requestTimeout: 2000,
    networkGuard: () => false, // 断网闸门：离线
    identity: { merchantId: 'm', departmentId: 'd', userId: 'u' },
  })
  const res = await client.get('/x')
  assert.equal(res.ok, false)
  assert.equal(res.status, 0)
  assert.match(res.error ?? '', /网络离线/)
})

test('host：bootstrap 装配 ctx.dasepNetwork（OS 探测源）', async () => {
  const ctx: DasepContext = { emit: () => {}, logger: undefined } as unknown as DasepContext
  const result = await bootstrapDasepContext(ctx, {
    uiWs: false, // 避开 UI ws server 端口竞争
    network: { probeIntervalMs: 60_000 },
    configDir: undefined,
  })
  assert.ok(ctx.dasepNetwork, 'ctx.dasepNetwork 应被装配')
  assert.ok(result.dasepNetwork, 'bootstrap 应登记 dasepNetwork')
  assert.equal(ctx.dasepNetwork!.isOnline(), true, 'OS 有网卡 → 在线')
  // 停止探测（宿主退出清理）
  ctx.dasepNetwork!.stop()
})
