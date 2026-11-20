/**
 * **MCP 出站 HTTP 传输**（Streamable HTTP）—— 挂在宿主既有 webserver 上，不新开端口、不起子进程。
 *
 * ## 为什么挂这里
 *
 * DASEP 网页版本身就是 DSH 的 webserver（`127.0.0.1:18818`，见
 * `dasep-desktop/host/dasep-frontend.patch.yml`），而 `/api/dasep/*` 与官方 `/api`
 * **共用同一套鉴权裁决**（`dasep-desktop/host/dasep-tools.ts:182-194` 自调
 * `ctx.connection.requestRejection`）。MCP 出口若要"谁能连端口 = 谁能用工具"，
 * 就必须挂在同一个 webserver、调同一个裁决函数，而不是另起一套 token。
 *
 * ## 鉴权（两段式，B 方案）
 *
 * 1. `connection.requestRejection(req)` —— 与 `/api/dasep/*` 逐字相同：
 *    `403` = Host/Origin 栅栏（防 DNS rebinding / 跨站）；`401` = 无有效浏览器 cookie。
 * 2. 只有 `401` 时才补一道 **Bearer**：外部 MCP 客户端不理浏览器 cookie 流程，
 *    我们额外认 `Authorization: Bearer <mcp token>`。token 落在
 *    `~/.dasep/mcp/token.json`（0600，可轮换），**不与网页登录互绑**，但同属本机单用户边界。
 *
 * 注意 DSH 的 `authenticateApi` **只读 cookie、不读 Authorization**（vendor
 * `client/connection/src/browser-auth.ts`），所以第二段必须由本模块自己实现 —— 这也是
 * 为什么不能简单"共用 DSH 的 token"。
 *
 * ## 安全边界（fail-closed）
 *
 * - 端口由宿主 webserver 决定（默认 `127.0.0.1` 回环）；
 * - 写操作的审批闸门在 `outbound.ts` 里已 fail-closed（没有 gate 即拒绝），本层不重复判；
 * - 没有部署清单 ⇒ `tools/list` 为空（不是"默认全放行"）。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getDefaultLogger, logCatch, type ILogger } from '@dasep-ai/common'
import { createMcpOutbound, type McpGate, type McpJsonRpcResponse } from './outbound.ts'
import { parseJsonLossless } from '../openapi-forge/lossless-json.ts'

const WHERE = { file: 'dasep-modules/dasep-business/backend/src/mcp/http.ts' }

const log = (): ILogger => getDefaultLogger('dasep-mcp-http')

/** 默认路由前缀（Streamable HTTP 的端点，客户端填 `http://127.0.0.1:18818/mcp`）。 */
export const MCP_ROUTE_PATH = '/mcp'

/** token 文件位置（`~/.dasep/mcp/token.json`）；`DASEP_HOME` 可覆盖，便于测试与多实例。 */
export function mcpTokenPath(): string {
  const home = process.env.DASEP_HOME !== undefined && process.env.DASEP_HOME !== ''
    ? process.env.DASEP_HOME
    : join(homedir(), '.dasep')
  return join(home, 'mcp', 'token.json')
}

/** token 文件形态。`generatedAt` 只用于设置页显示，不参与鉴权。 */
export interface McpTokenRecord {
  readonly version: 1
  readonly token: string
  readonly generatedAt: string
}

/**
 * 读或**首次生成** MCP token（0600）。已存在但内容不合法 ⇒ 抛错，绝不静默换新
 * （换新会让所有已配置的客户端同时失效，属于破坏性动作）。
 */
export function readOrCreateMcpToken(path = mcpTokenPath()): McpTokenRecord {
  if (existsSync(path)) {
    const raw = readFileSync(path, 'utf8')
    const parsed = JSON.parse(raw) as Partial<McpTokenRecord>
    if (parsed.version !== 1 || typeof parsed.token !== 'string' || parsed.token.length < 16) {
      throw new Error(`[mcp] token 文件格式不合法：${path}（请手动删除后重启以重新签发）`)
    }
    return parsed as McpTokenRecord
  }
  const token = randomBytes(32).toString('base64url')
  const record: McpTokenRecord = { version: 1, token, generatedAt: new Date().toISOString() }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'readOrCreateMcpToken' }, error, { path, note: 'chmod 失败（Windows 无 POSIX 模式）' })
  }
  log().info('MCP 出站 token 已签发', { ...WHERE, fn: 'readOrCreateMcpToken', path })
  return record
}

/** 从 `Authorization` 头取 Bearer 值（大小写不敏感；无 / 非 Bearer ⇒ undefined）。 */
export function bearerOf(headerValue: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue
  if (raw === undefined || raw === '') return undefined
  const m = /^\s*bearer\s+(\S+)\s*$/i.exec(raw)
  return m?.[1]
}

/** 定长时间比较（长度不同也不提前返回，避免长度侧信道）。 */
export function tokenMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  const len = Math.max(a.length, b.length, 1)
  const pa = Buffer.concat([a, Buffer.alloc(len - a.length)])
  const pb = Buffer.concat([b, Buffer.alloc(len - b.length)])
  return timingSafeEqual(pa, pb) && a.length === b.length
}

/** 本层依赖（全部可注入，便于不碰用户目录地测试）。 */
export interface McpHttpDeps {
  /** 与 `/api/dasep/*` 同一裁决（`ctx.connection.requestRejection`）。缺省 ⇒ 只有 Bearer 一道。 */
  readonly requestRejection?: (req: unknown) => 401 | 403 | undefined
  /** 读 token（缺省读 `~/.dasep/mcp/token.json`，必要时签发）。 */
  readonly token?: () => string
  /** JSON-RPC 处理器（缺省用 `createMcpOutbound()` 的本机实例）。 */
  readonly handle?: (message: unknown) => Promise<McpJsonRpcResponse | undefined>
  /** 工具清单（仅用于设置页展示；不传则从 outbound 现取）。 */
  readonly listTools?: () => Array<{ name: string; description: string }>
}

/** 把 `handle` 包成单次调用（默认实现：每个请求都新建 outbound —— 工具清单来自磁盘，无状态）。 */
function defaultHandler(gate: McpGate | undefined): (message: unknown) => Promise<McpJsonRpcResponse | undefined> {
  const outbound = createMcpOutbound(gate === undefined ? {} : { gate })
  return (message) => outbound.handle(message)
}

/** 组装 `handle` + `listTools` 的默认依赖。 */
export function defaultMcpHttpDeps(gate?: McpGate): McpHttpDeps {
  const outbound = createMcpOutbound(gate === undefined ? {} : { gate })
  return {
    handle: (message) => outbound.handle(message),
    listTools: () => outbound.listTools().map((t) => ({ name: t.name, description: t.description })),
  }
}

/** 鉴权裁决：`undefined` = 放行；`401 / 403` = 拒绝码。 */
export function authorizeMcpRequest(
  req: { headers: Record<string, string | string[] | undefined> },
  deps: McpHttpDeps,
  expectedToken: string | undefined,
): 401 | 403 | undefined {
  // 裁决未注入（`connection` 未装配）时**按未认证处理**，不能当成放行 —— fail-closed
  const rejected = deps.requestRejection === undefined ? 401 : deps.requestRejection(req)
  if (rejected === 403) return 403
  if (rejected === undefined) return undefined
  // rejected === 401：浏览器 cookie 不成立 —— 补一道 Bearer
  const bearer = bearerOf(req.headers['authorization'] ?? req.headers['Authorization'])
  if (bearer === undefined || expectedToken === undefined) return 401
  return tokenMatches(bearer, expectedToken) ? undefined : 401
}

/** 极简写响应（避免依赖具体 ServerResponse 实现，测试用假对象也能跑）。 */
function writePlain(res: ServerResponse, status: number, body: string, extra?: Record<string, string>): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra })
  res.end(status === 204 ? undefined : body)
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

/** `Accept` 里是否要 SSE（Streamable HTTP 允许客户端只收事件流）。 */
function wantsSse(accept: string | string[] | undefined): boolean {
  const raw = Array.isArray(accept) ? accept.join(',') : (accept ?? '')
  return raw.includes('text/event-stream') && !raw.includes('application/json')
}

/** 读请求体（限 8 MiB，防止一个畸形请求吃满内存）。 */
async function readBody(req: IncomingMessage, limit = 8 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buf.length
    if (size > limit) throw new Error('[mcp] 请求体超过 8 MiB，已拒绝')
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 一条 JSON-RPC 消息的处理（`undefined` = 通知，无需响应）。 */
async function dispatchOne(
  message: unknown,
  handle: (message: unknown) => Promise<McpJsonRpcResponse | undefined>,
): Promise<McpJsonRpcResponse | undefined> {
  return handle(message)
}

/**
 * 路由处理器：`POST` 收 JSON-RPC，`GET`/`DELETE` 明确回 405/204。
 *
 * Streamable HTTP 语义裁剪（与 SDK 传输层对接时可替换为本函数的等价实现）：
 * - `POST` 带 id ⇒ 回单条 JSON-RPC 响应（或按 `Accept` 回一帧 SSE）；
 * - `POST` 批量数组 ⇒ 回数组（通知条目被剔除后仍非空才回）；
 * - `POST` 全为通知 ⇒ `202` 空响应；
 * - `GET` ⇒ `405`（我们不推 server→client 流，客户端用轮询/重连即可）；
 * - `DELETE` ⇒ `204`（无会话可终止）。
 */
export async function handleMcpHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: McpHttpDeps,
  gate?: McpGate,
): Promise<void> {
  // 鉴权：先跑同一裁决（403 栅栏 / 401 cookie），401 时再看 Bearer
  const expectedToken = (() => {
    try {
      return deps.token?.() ?? readOrCreateMcpToken().token
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'handleMcpHttpRequest' }, error, { note: 'token 不可用生效 fail-closed' })
      return undefined
    }
  })()
  const rejected = authorizeMcpRequest(req, deps, expectedToken)
  if (rejected !== undefined) {
    writePlain(res, rejected, rejected === 401 ? 'unauthorized' : 'forbidden')
    return
  }

  const method = (req.method ?? 'GET').toUpperCase()
  if (method === 'GET') {
    writePlain(res, 405, 'MCP 出站不提供 GET 事件流；请用 POST 发 JSON-RPC。', { allow: 'POST, DELETE' })
    return
  }
  if (method === 'DELETE') {
    writePlain(res, 204, '')
    return
  }
  if (method !== 'POST') {
    writePlain(res, 405, '只接受 POST。', { allow: 'POST, DELETE' })
    return
  }

  let parsed: unknown
  try {
    const text = await readBody(req)
    // 无损解析：外部客户端把 19 位 id 当 number 发来时（JS 客户端本身就已经失真，这是它们的锅），
    // 发成字符串/裸字面量的都能原样保留，不在我们这一跳再丢一次精度
    parsed = parseJsonLossless(text) as unknown
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'handleMcpHttpRequest' }, error, { note: '请求体解析失败' })
    writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: '请求体不是合法 JSON' } })
    return
  }

  try {
    // 一次请求复用一个 handler（批量消息不重复建 outbound）
    const handle = deps.handle ?? defaultHandler(gate)
    if (Array.isArray(parsed)) {
      const responses = (await Promise.all(parsed.map((m) => dispatchOne(m, handle)))).filter(
        (r): r is McpJsonRpcResponse => r !== undefined,
      )
      if (responses.length === 0) {
        writePlain(res, 202, '')
        return
      }
      writeJson(res, 200, responses)
      return
    }

    const single = await dispatchOne(parsed, handle)
    if (single === undefined) {
      writePlain(res, 202, '')
      return
    }
    if (wantsSse(req.headers['accept'])) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
      res.write(`event: message\ndata: ${JSON.stringify(single)}\n\n`)
      res.end()
      return
    }
    writeJson(res, 200, single)
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'handleMcpHttpRequest' }, error, { note: 'JSON-RPC 处理失败' })
    writeJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: '内部错误' } })
  }
}

/** 宿主 webserver 的最小面（与 `WebRoute` 对齐，避免 import vendor 类型）。 */
interface McpWebServer {
  register(route: {
    kind: 'prefix'
    path: string
    handler: (req: unknown, res: unknown) => void | Promise<void>
  }): () => void
}

/** 挂载上下文（由模块 backend 的 `ctx` 投进来）。 */
export interface McpRouteContext {
  readonly webServer: McpWebServer
  readonly connection?: { requestRejection(request: unknown): 401 | 403 | undefined }
}

/**
 * 在宿主 webserver 上挂 `/mcp` 前缀路由（Streamable HTTP）。
 *
 * @returns 卸载函数（由模块 apply 的 disposer 统一调用）。
 */
export function registerMcpRoute(ctx: McpRouteContext, options: { gate?: McpGate; deps?: McpHttpDeps } = {}): () => void {
  const deps: McpHttpDeps = {
    ...(ctx.connection === undefined
      ? {}
      : { requestRejection: (req: unknown) => ctx.connection!.requestRejection(req) }),
    ...options.deps,
  }
  return ctx.webServer.register({
    kind: 'prefix',
    path: MCP_ROUTE_PATH,
    handler: async (req, res) => {
      await handleMcpHttpRequest(
        req as IncomingMessage,
        res as ServerResponse,
        deps,
        options.gate,
      )
    },
  })
}
