/**
 * `dasep/*` RPC 冒烟（手动跑）：验证**信封分发**这一层，不只是函数层。
 *
 * ```bash
 * cd dasep-desktop && CODEBUDDY_SAFE_DELETE_ENABLED=0 node --experimental-strip-types tests/smoke-tools-rpc.mjs
 * ```
 *
 * 为什么需要单独一条：`table/query` 与「审批通过即执行」都是前端经 HTTP 信封调的，
 * 函数层能跑不代表 RPC 接上了（handlers 分发 / 本地扩展方法优先 / 后置串行都可能漏）。
 *
 * 用假的 `webServer` / `connection` 接住路由，构造 req/res 直接调 handler ——
 * 不真起端口，也不碰 `~/.dasep`（数据根目录指到 `data/.tmp-rpc-smoke`，跑完删）。
 */

import { EventEmitter } from 'node:events'
import { mkdirSync, rmSync } from 'node:fs'

const ROOT = 'E:/Project/dasep/dasep-desktop/data/.tmp-rpc-smoke'
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })

const common = await import('dasep-common')
common.configureRoots({ dataRoot: ROOT })

const scenario = await import('../data/approval-scenarios.ts')
const BAL = scenario.APPROVAL_SCENARIO_TABLE
const ROW = scenario.APPROVAL_SCENARIO_ROW_ID

const storeMod = await import('../host/dasep-approval-store.ts')
await storeMod.apply()
const store = storeMod.getApprovalTaskStore()

const plugin = await import('../host/dasep-mock-connector.ts')
const registered = new Map()
plugin.apply({ tools: { register: (tool) => registered.set(tool.name, tool) } })

// 挂 dasep-tools（真插件），用假的 webServer / connection 接住路由
const toolsMod = await import('../host/dasep-tools.ts')
let route = null
toolsMod.apply({
    effect: (factory) => {
        factory()
    },
    webServer: {
        register: (r) => {
            route = r
            return () => {}
        },
    },
    connection: { requestRejection: () => undefined },
})
if (route === null) throw new Error('路由没挂上')

/** 构造一次信封调用（等价于前端 `caller.call()`）。 */
function call(method, args) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify({ type: 'client-request', rpcId: 'r1', method, payload: { args } })
        const req = new EventEmitter()
        req.method = 'POST'
        req.destroy = () => {}
        const res = {
            statusCode: 0,
            writeHead(code) {
                res.statusCode = code
            },
            end(text) {
                resolve(JSON.parse(text))
            },
        }
        Promise.resolve(route.handler(req, res)).catch(reject)
        setImmediate(() => {
            req.emit('data', Buffer.from(payload))
            req.emit('end')
        })
    })
}

const line = (t) => console.log(`\n── ${t} ──`)

line('① table/query（前端列表取数）')
const listed = await call('dasep/table/query', { table: BAL, limit: 200 })
console.log('ok =', listed.result.ok, '| 行数 =', listed.result.value?.rows?.length, '| total =', listed.result.value?.total)

line('② 建单（工具直接调，模拟会话里被挂起）')
try {
    await registered.get('dasep_table_update').execute({ table: BAL, id: ROW, patch: { level: 2 } }, { agent: { id: 'sess-rpc' } })
} catch (error) {
    console.log('挂起 =', error.message.split('\n')[0])
}
const pending = await store.listPending()
const ticket = pending[0]
if (ticket === undefined) throw new Error('没有建单')
console.log('单号 =', ticket.ticketCode, '| diff =', JSON.stringify(ticket.diff))

line('③ approval/ticket-respond（通过 → 应自动执行）')
const responded = await call('dasep/approval/ticket-respond', { taskId: ticket.taskId, approve: true })
console.log('ok =', responded.result.ok)
console.log('effect =', JSON.stringify(responded.result.value?.effect))

line('④ 数据与列表')
const after = await call('dasep/table/query', { table: BAL, limit: 200 })
const row = after.result.value?.rows?.find((r) => r.id === ROW)
console.log('level（应为 2）=', row?.level)
console.log('consumedAt =', (await store.get(ticket.taskId))?.consumedAt ?? '(空)')

// sqlite 连接在本进程内仍持有句柄（Windows 上会 EBUSY）—— 尽力清理，删不掉就留给下次覆盖
try {
    rmSync(ROOT, { recursive: true, force: true })
    console.log('\n（临时数据根目录已清理）')
} catch {
    console.log(`\n（临时数据根目录未删除：${ROOT}，下次运行会先清空）`)
}
