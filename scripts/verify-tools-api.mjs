/**
 * 工具 API 端到端信封验证（node 直跑；执行目录：仓库根）。
 * 用 fake cordis ctx（webServer.register 捕获 handler——cordis 注入的是 DSH 官方注册名，
 * 插件取用后别名 dasepWebServer，fake 对应官方名）装配 dasep-tools 插件，
 * 起真实 http server 把 /api/dasep/* 交给插件的 handler，验证完整信封链路：
 * client-request 解析 → controller 分发（uploadDayLogsToSaaS 真实执行）→ server-response {ok,value}。
 *
 * 另验证**鉴权前置**：插件现在会先调 connection.requestRejection（我们的 /api/dasep 前缀比
 * 官方 /api 长，webServer 最长前缀匹配 → 官方那条带鉴权的路由永不命中我们）。fake ctx 里
 * 用可切换的 rejection 复现 401 分支。
 * 运行：node scripts/verify-tools-api.mjs
 */
import { createServer } from 'node:http'
import { apply } from '../dasep-desktop/host/dasep-tools.ts'

process.env.DASEP_CONFIG_DIR = new URL('../config', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

/** 当前生效的插件 handler（build 会替换）。 */
let handler = null

/**
 * 用 fake ctx 装配插件并捕获 handler。
 * @param rejection 模拟 connection.requestRejection 的裁决（undefined = 放行）。
 */
function build(rejection) {
  const fakeCtx = {
    // cordis 的 effect 在启动阶段执行注册；fake 里同步执行（返回 disposer）
    effect: (fn) => fn() ?? (() => {}),
    webServer: {
      register: (route) => { handler = route.handler; return () => {} },
    },
    connection: { requestRejection: () => rejection },
  }
  apply(fakeCtx, {})
  if (handler === null) throw new Error('插件未注册路由 handler')
}

build(undefined)

// 起真实 http server：/api/dasep/* → 当前插件 handler（其余 404）
const server = createServer((req, res) => {
  if (req.url?.startsWith('/api/dasep')) {
    void handler(req, res)
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise((resolve) => server.listen(19399, '127.0.0.1', resolve))

const post = (path, method, args) => fetch(`http://127.0.0.1:19399${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'client-request', rpcId: 'v-t', method, payload: { args } }),
})
const call = async (method, args) => (await post('/api/dasep/logs/uploadDay', method, args)).json()

// 1) 正常调用：dasep/logs/uploadDay（2026-10-07，压缩真实执行；8787 无云端 → uploaded=false）
const r1 = await call('dasep/logs/uploadDay', { date: '2026-10-07' })
console.log('[verify] r1 envelope:', JSON.stringify({ type: r1.type, rpcId: r1.rpcId, ok: r1.result?.ok }))
console.log('[verify] r1 error:', JSON.stringify(r1.result?.error ?? null))
console.log('[verify] r1 value:', JSON.stringify(r1.result?.value, null, 2))

// 2) 未知方法 → result.ok=false + code
const r2 = await call('dasep/unknown/method', {})
console.log(`[verify] r2 未知方法 ok=${r2.result?.ok} code=${r2.result?.error?.code}`)

// 3) 缺 date → value.ok=false（能力内不抛，值结构返回）
const r3 = await call('dasep/logs/uploadDay', {})
console.log(`[verify] r3 缺 date value.ok=${r3.result?.value?.ok} error=${r3.result?.value?.error ?? '-'}`)

// 4) 鉴权前置：rejection=401 → HTTP 401 + 'unauthorized'（业务逻辑不执行）
build(401)
const denied = await post('/api/dasep/logs/uploadDay', 'dasep/logs/uploadDay', { date: '2026-10-07' })
const deniedText = await denied.text()
console.log(`[verify] r4 鉴权拒绝 HTTP=${denied.status} body=${deniedText}`)
if (denied.status !== 401 || deniedText !== 'unauthorized') {
  throw new Error(`鉴权前置失败：期望 401/unauthorized，实际 ${denied.status}/${deniedText}`)
}

// 5) 栅栏：rejection=403 → HTTP 403 + 'forbidden'
build(403)
const forbidden = await post('/api/dasep/logs/uploadDay', 'dasep/logs/uploadDay', { date: '2026-10-07' })
const forbiddenText = await forbidden.text()
console.log(`[verify] r5 栅栏拒绝 HTTP=${forbidden.status} body=${forbiddenText}`)
if (forbidden.status !== 403 || forbiddenText !== 'forbidden') {
  throw new Error(`栅栏失败：期望 403/forbidden，实际 ${forbidden.status}/${forbiddenText}`)
}

server.close()
console.log('[verify-tools-api] 完成')
