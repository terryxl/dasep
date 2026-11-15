/**
 * dasep-sessions 瘦身端点的**基线复用**测试：TTL + 单飞 + `fresh` 绕过。
 *
 * 背景（`docs/dasep/task-chat-request-audit.zh.md`）：该端点的耗时几乎全在
 * `sessionQuery.listSessions()` —— 那是「把所有会话 jsonl 枚举一遍」的全量扫描
 * （实测 281 文件、450–1450 ms，**与返回包体积无关**）。所以瘦身只减字节不减时间，
 * 真正的杠杆是让同一窗口内的多发改用同一批 records。
 *
 * 这里用最小 ctx 装配（只提供 `apply` 依赖的六个服务）直接驱动 handler，断言：
 *  1. TTL 内的第二发不再扫盘（reused）；
 *  2. 并发两发共享同一次扫描（单飞）；
 *  3. `args.fresh = true` 强制重扫（写操作后的真值校正）；
 *  4. 窗口过期后重新扫描。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { apply } from '../host/dasep-sessions.ts'

interface Envelope {
  result: { ok: boolean; value?: { items: { sessionId: string }[]; total: number }; error?: unknown }
}

const RECORDS = [
  { header: { id: 's-old', createdAt: 1_000 } },
  { header: { id: 's-new', createdAt: 2_000 } },
]

/** 装配一个只捕获 handler 的最小 ctx，并给出「发一次请求」的辅助函数。 */
function makeHarness(
  fetchImpl?: () => Promise<readonly { header: { id: string; createdAt: number } }[]>,
): {
  list: (args?: Record<string, unknown>) => Promise<Envelope>
  calls: () => number
} {
  let handler: ((req: unknown, res: unknown) => unknown) | null = null
  let calls = 0
  apply({
    effect: (fn: () => () => void) => {
      fn()
    },
    webServer: {
      register: (route: { handler: (req: unknown, res: unknown) => unknown }) => {
        handler = route.handler
        return () => {}
      },
    },
    connection: { requestRejection: () => undefined },
    sessionQuery: {
      listSessions: async () => {
        calls += 1
        return fetchImpl === undefined ? RECORDS : await fetchImpl()
      },
    },
    sessions: { get: () => undefined },
    agents: { get: () => undefined },
    // summaryKeys() 返回空 → 行不带投影（本测试只关心扫描次数与行集）。
    sessionProjections: { summaryKeys: () => [], snapshot: () => undefined },
    get: () => undefined,
  })
  assert.ok(handler !== null, 'apply 必须注册路由')

  const list = async (args: Record<string, unknown> = {}): Promise<Envelope> => {
    const body = JSON.stringify({
      type: 'client-request',
      rpcId: 'r1',
      method: 'dasep-sessions/list',
      payload: { args },
    })
    const req = Readable.from([Buffer.from(body)]) as unknown as { method: string }
    req.method = 'POST'
    let out = ''
    const res = {
      writeHead: () => {},
      end: (chunk: string) => {
        out += chunk
      },
    }
    await (handler as (req: unknown, res: unknown) => unknown)(req, res)
    return JSON.parse(out) as Envelope
  }

  return { list, calls: () => calls }
}

test('TTL 内复用：连续两发只扫一次盘，行集一致', async () => {
  const harness = makeHarness()
  const first = await harness.list()
  const second = await harness.list()
  assert.equal(harness.calls(), 1)
  assert.equal(first.result.ok, true)
  // 按 updatedAt 倒序
  assert.deepEqual(first.result.value?.items.map((r) => r.sessionId), ['s-new', 's-old'])
  assert.deepEqual(second.result.value?.items, first.result.value?.items)
})

test('单飞：并发两发共享同一次扫描', async () => {
  const harness = makeHarness()
  const [a, b] = await Promise.all([harness.list(), harness.list()])
  assert.equal(harness.calls(), 1)
  assert.deepEqual(a.result.value?.items, b.result.value?.items)
})

test('fresh=true 绕过复用窗口（写操作后的真值校正）', async () => {
  const harness = makeHarness()
  await harness.list()
  await harness.list({ fresh: true })
  assert.equal(harness.calls(), 2)
})

test('窗口过期后重新扫描', async () => {
  const harness = makeHarness()
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    await harness.list()
    now += 3_001
    await harness.list()
  } finally {
    Date.now = realNow
  }
  assert.equal(harness.calls(), 2)
})

/** 手动控制完成时机的 promise（模拟「旧扫描慢、新扫描快」）。 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

test('代际写入：先发起的旧扫描晚完成，不会覆盖 fresh 的新结果', async () => {
  const slow = deferred<readonly { header: { id: string; createdAt: number } }[]>()
  const fast = deferred<readonly { header: { id: string; createdAt: number } }[]>()
  const queue = [slow, fast]
  let index = 0
  const harness = makeHarness(async () => {
    const next = queue[index]
    index += 1
    return next === undefined ? RECORDS : await next.promise
  })

  // A：普通请求（会挂起，等 slow 完成）
  const a = harness.list()
  // B：fresh 请求（另起一次扫描，等 fast 完成）
  const b = harness.list({ fresh: true })

  // 新结果先落地
  fast.resolve([{ header: { id: 's-fresh', createdAt: 9_000 } }])
  await b
  // 旧结果后落地 —— 不能写进缓存
  slow.resolve([{ header: { id: 's-stale', createdAt: 1_000 } }])
  await a

  // C：TTL 内普通请求 —— 应命中缓存里的 fresh 结果，且不再扫盘
  const c = await harness.list()
  assert.equal(harness.calls(), 2)
  assert.deepEqual(c.result.value?.items.map((r) => r.sessionId), ['s-fresh'])
})
