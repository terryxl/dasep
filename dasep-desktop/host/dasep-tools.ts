/**
 * dasep-tools —— DASEP 工具 API 的 DSH 装配插件（cordis 插件，薄层）。
 *
 * 职责：把 dasep-core 的 `createDasepToolsController`（能力实现）挂到 DSH webserver 的
 * **独立 prefix 路由** `/api/dasep/*`，提供「壳 UI ↔ 桌面后台」的标准调用面。
 *
 * 独立性（用户明确约束）：
 *  - 不复用 DSH 已有机制（官方 @Remote / ctx.http / connection 等）；
 *  - 信封格式与 DSH 一致（client-request / server-response + `<channel>/<method>` 斜杠命名），
 *    前端经 src/dsh/client.ts 统一调用（风格统一、机制独立）；
 *  - 本插件不 import 任何 @deepseek-ai 运行时包（只依赖 node 标准库 + webServer 路由注册），
 *    与 dasep-frontend 同款可被 DSH loader 以任意路径加载。
 *
 * 用法（经 overlay patch 插入，见 dasep-frontend.patch.yml 的 dasep-tools 行）。
 * 配置目录经 dev-all 注入的环境变量 DASEP_CONFIG_DIR 传入（dev=仓库 config / prod=~/.dasep/config）。
 */

import { createDasepToolsController } from '../../dasep-core/dist/index.js'
import { DASEP_TOOLS_CHANNEL } from '../../dasep-common/dist/index.js'
import type { DshToolsRequestEnvelope, DshToolsResponseEnvelope } from '../../dasep-common/dist/index.js'

export const name = 'dasep-tools'

/**
 * 依赖 DSH 的 webserver 服务（仅用其路由注册，不动其它）。
 * **注意**：cordis `inject` 依赖名是 DSH **官方注册名** `webServer`（vendor 契约，不可改）；
 * 代码内统一以 `dasepWebServer` 别名引用（见 apply）。
 */
export const inject = ['webServer']

export interface Config {
  /** DASEP 配置目录（dev=仓库 config / prod=~/.dasep/config）；缺省读 DASEP_CONFIG_DIR env。 */
  configDir?: string
}

// channel 常量来自 common 契约（单一事实源，与页面 createDasepClient 同一份）
const TOOLS_CHANNEL = DASEP_TOOLS_CHANNEL

/** 读取请求 body（JSON 信封；非 JSON / 超大限流返回 null）。 */
function readBody(req: import('node:http').IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 64 * 1024) {
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

/** 装配：挂 /api/dasep/* 前缀路由，解析信封 → 分发 core 控制器 → 回响应信封。 */
export function apply(ctx: unknown, config: Config = {}): void {
  // 注意：cordis 在插件无 config 段时传 undefined（非空对象），必须给默认值，否则激活即炸。
  // 统一命名：cordis 注入的是 DSH 官方注册名 webServer（vendor 契约，运行时只认这个名字），
  // 取用后立即别名 dasepWebServer，之后代码统一 dasep 前缀引用。
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    webServer: {
      register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
    }
  }
  const dasepWebServer = c.webServer
  const configDir = config.configDir ?? (typeof process.env.DASEP_CONFIG_DIR === 'string' ? process.env.DASEP_CONFIG_DIR : undefined)
  const tools = createDasepToolsController({ configDir })

  c.effect(() => dasepWebServer.register({
    kind: 'prefix',
    path: `/api/${TOOLS_CHANNEL}`,
    handler: async (req, res) => {
      const r = req as import('node:http').IncomingMessage
      const s = res as import('node:http').ServerResponse
      if (r.method !== 'POST') {
        s.writeHead(405, { 'content-type': 'application/json' })
        s.end(JSON.stringify({ type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed', details: {} } } }))
        return
      }
      const raw = await readBody(r)
      if (raw === null) {
        s.writeHead(400, { 'content-type': 'application/json' })
        s.end(JSON.stringify({ type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'INVALID_BODY', message: 'invalid body', details: {} } } }))
        return
      }
      let envelope: DshToolsRequestEnvelope | null = null
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed !== null && typeof parsed === 'object') {
          const m = parsed as Record<string, unknown>
          if (m.type === 'client-request' && typeof m.method === 'string' && typeof m.rpcId === 'string') {
            envelope = {
              type: 'client-request',
              rpcId: m.rpcId,
              method: m.method,
              payload: m.payload !== null && typeof m.payload === 'object' ? (m.payload as { args: Record<string, unknown> }) : { args: {} },
            }
          }
        }
      } catch {
        envelope = null
      }
      // 响应信封与官方完全一致：result = { ok:true, value } | { ok:false, error:{code,message,details} }
      // （页面 src/dsh/rpc.ts 的 parseResponse 按此解析，前端无需差异分支）
      const respond = (dto: DshToolsResponseEnvelope): void => {
        s.writeHead(200, { 'content-type': 'application/json' })
        s.end(JSON.stringify(dto))
      }
      if (envelope === null) {
        respond({ type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'MALFORMED_ENVELOPE', message: 'malformed envelope', details: {} } } })
        return
      }
      const { rpcId, method, payload } = envelope
      // 信封 method 形如 `dasep/logs/uploadDay`；controller 方法表用 namespace 键 `logs/uploadDay`（不带 channel）
      const key = method.startsWith(`${TOOLS_CHANNEL}/`) ? method.slice(`${TOOLS_CHANNEL}/`.length) : method
      const handler = (tools.methods as Record<string, unknown>)[key]
      if (typeof handler !== 'function') {
        respond({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'UNKNOWN_METHOD', message: `未知方法：${TOOLS_CHANNEL}/${key}`, details: {} } } })
        return
      }
      try {
        const result = await (handler as (args: Record<string, unknown>) => Promise<unknown>)(payload.args)
        respond({ type: 'server-response', rpcId, result: { ok: true, value: result } })
      } catch (error) {
        // 能力实现已不抛；这里兜底（信封解析等外层异常）——落日志（DSH stdout 会被 dev-all 捕获）
        const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
        console.error(`[dasep-tools] 方法 ${TOOLS_CHANNEL}/${key} 执行失败：${text}`)
        respond({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'DASEP_TOOLS_ERROR', message: (error instanceof Error ? error.message : String(error)).slice(0, 800), details: {} } } })
      }
    },
  }), 'dasep-tools: /api/dasep/* tools api')

  console.log(`[dasep-tools] 工具 API 已挂载：/api/${TOOLS_CHANNEL}/*（channel=${TOOLS_CHANNEL}，configDir=${configDir ?? '未指定（回落默认）'}）`)
}
