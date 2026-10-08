/**
 * 工具 API 端到端信封验证（node 直跑；执行目录：仓库根）。
 * 用 fake cordis ctx（webServer.register 捕获 handler——cordis 注入的是 DSH 官方注册名，
 * 插件取用后别名 dasepWebServer，fake 对应官方名）装配 dasep-tools 插件，
 * 起真实 http server 把 /api/dasep/* 交给插件的 handler，验证完整信封链路：
 * client-request 解析 → controller 分发（uploadDayLogsToSaaS 真实执行）→ server-response {ok,value}。
 * 运行：node scripts/verify-tools-api.mjs
 */
import { createServer } from 'node:http'
import { apply } from '../dasep-desktop/host/dasep-tools.ts'

process.env.DASEP_CONFIG_DIR = new URL('../config', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

/** 捕获插件的路由 handler（fake webServer）。 */
let handler = null
const fakeCtx = {
  // cordis 的 effect 在启动阶段执行注册；fake 里同步执行（返回 disposer）
  effect: (fn) => fn() ?? (() => {}),
  webServer: {
    register: (route) => { handler = route.handler; return () => {} },
  },
}
apply(fakeCtx, {})
if (handler === null) throw new Error('插件未注册路由 handler')

// 起真实 http server：/api/dasep/* → 插件 handler（其余 404）
const server = createServer((req, res) => {
  if (req.url?.startsWith('/api/dasep')) {
    void handler(req, res)
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise((resolve) => server.listen(19399, '127.0.0.1', resolve))

const call = (method, args) => fetch('http://127.0.0.1:19399/api/dasep/logs/uploadDay', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'client-request', rpcId: 'v-t', method, payload: { args } }),
}).then((r) => r.json())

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

server.close()
console.log('[verify-tools-api] 完成')
