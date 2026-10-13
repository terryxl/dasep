/**
 * DSH unary RPC 客户端 —— 线格式镜像自
 * vendor/deepseek-harness/packages/client/connection/src/client/rpc.ts
 * （createWebConnectionRpc 的浏览器侧实现，按标准复刻，不引入 DSH 前端包）。
 *
 * 线格式（与 DSH 官方客户端完全一致）：
 * - 请求：POST <origin>/api/<endpoint>（相对路径，与页面同源）
 *   header: content-type: application/json
 *   body: { "type": "client-request", "rpcId": "<uuid>", "method": "<endpoint>", "payload": <对象> }
 * - 响应：{ "type": "server-response", "rpcId": "<回显>",
 *           "result": { "ok": true, "value": ... } | { "ok": false, "error": { code, message, details } } }
 * - rpcId 必须回显一致，否则视为坏包；非 2xx 抛 transport failure。
 */

/** 与 DSH 官方实现相同的请求信封。 */
export interface ClientRequest {
  type: 'client-request'
  rpcId: string
  method: string
  payload: unknown
}

/** 服务端错误体。 */
export interface RpcErrorBody {
  code: string
  message: string
  details: Record<string, unknown>
}

/** 规范化后的调用结果（ok=false 时抛出，见 {@link callDshRpc}）。 */
export type DshRpcResult<T> = { ok: true; value: T } | { ok: false; error: RpcErrorBody }

export interface DshRpcError extends Error {
  /** 服务端错误码（如 UNKNOWN_METHOD）。 */
  code: string
  /** 服务端错误详情（任意结构）。 */
  details: Record<string, unknown>
}
function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function newUuid(): string {
  return globalThis.crypto.randomUUID()
}

function parseResponse(value: unknown): { rpcId: string; result: DshRpcResult<unknown> } {
  if (!isRecord(value) || value.type !== 'server-response' || typeof value.rpcId !== 'string') {
    throw new TypeError('dsh: invalid server-response envelope')
  }
  const result = value.result
  if (!isRecord(result)) throw new TypeError('dsh: invalid server-response result')
  if (result.ok === true) {
    return { rpcId: value.rpcId, result: { ok: true, value: result.value } }
  }
  if (result.ok !== false || !isRecord(result.error)) {
    throw new TypeError('dsh: invalid server-response result')
  }
  const error = result.error
  if (typeof error.code !== 'string' || typeof error.message !== 'string' || !isRecord(error.details)) {
    throw new TypeError('dsh: invalid server-response failure')
  }
  return {
    rpcId: value.rpcId,
    result: { ok: false, error: { code: error.code, message: error.message, details: error.details } },
  }
}

export interface DshRpcCaller {
  /**
   * 调用一个 DSH unary RPC。
   * @param endpoint - 形如 `session/modelCatalog` 的远端方法名（斜杠格式）。
   * @param payload - 请求体对象。
   * @returns 成功时返回 value；失败时抛 {@link DshRpcError}。
   */
  call<T>(endpoint: string, payload?: unknown): Promise<T>
}

/**
 * 401 重试前的等待时长。
 *
 * dev 下页面经 Vite 代理（`:1420`）访问 DSH，代理在 **Node 侧**异步做 token→cookie 交换；
 * 首屏并发请求可能抢在交换完成之前发出，被 DSH 判为未鉴权（401）。稍等一拍重试即成功。
 * 生产（DSH 同源托管 dist）下 401 意味着 cookie 真丢了，重试同样拿不到，仍会如实抛错。
 */
const UNAUTHORIZED_RETRY_DELAY_MS = 150

/**
 * 传输层自动重试（仅限只读方法）的退避序列与判定。
 *
 * 覆盖两类「后端临时不可用」：fetch 抛错（连接拒绝 / 断连）与代理/网关的 502/503/504。
 * **只对只读方法重试**——unary RPC 不全幂等：`session/create` 重放会建出空会话、
 * `session/prompt` 重放会重复提问，写操作的失败必须留给调用方的手动重试。
 * 只读判定按方法的**末段**白名单（get / list / listBySession / describe /
 * modelCatalog / page / projections），与 client.ts 的命名约定对齐。
 */
const TRANSPORT_RETRY_DELAYS_MS = [300, 600, 1_200]
const TRANSPORT_RETRY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504])
const READONLY_LAST_SEGMENTS: ReadonlySet<string> = new Set([
  'get',
  'list',
  'listBySession',
  'describe',
  'modelCatalog',
  'page',
  'projections',
])

/** 等待若干毫秒（仅用于上面的 401 重试）。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 创建标准 DSH unary RPC 调用器。
 * @param doFetch - 传输覆盖（默认页面全局 fetch；相对路径自动解析到同源）。
 */
export function createDshRpc(doFetch?: (input: string | URL, init: RequestInit) => Promise<Response>): DshRpcCaller {
  const send = doFetch ?? ((input, init) => globalThis.fetch(input, init))
  return {
    async call<T>(endpoint: string, payload: unknown = { args: {} }): Promise<T> {
      // 与官方 createWebConnectionRpc 相同的路由拼装：channel=/api，
      // route = `/api/<endpoint>` 去掉前导斜杠 → 相对同源路径。
      const rpcId = newUuid()
      const message: ClientRequest = { type: 'client-request', rpcId, method: endpoint, payload }
      const route = `/api/${endpoint}`.slice(1)
      const init: RequestInit = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(message),
      }
      // 传输层自动重试（只读方法）：连接失败 / 502/503/504 按退避序列重放。
      // 请求体是同一个 JSON 字符串，重放直接复用；只读方法无副作用，重放安全。
      const readonly = READONLY_LAST_SEGMENTS.has(endpoint.slice(endpoint.lastIndexOf('/') + 1))
      const maxRetries = readonly ? TRANSPORT_RETRY_DELAYS_MS.length : 0
      let response: Response | null = null
      let transportError: unknown = null
      for (let attempt = 0; ; attempt++) {
        transportError = null
        response = null
        try {
          response = await send(route, init)
        } catch (error) {
          transportError = error
        }
        const retriable =
          transportError !== null ||
          (response !== null && TRANSPORT_RETRY_STATUSES.has(response.status))
        if (!retriable || attempt >= maxRetries) break
        await delay(TRANSPORT_RETRY_DELAYS_MS[attempt])
      }
      if (response === null) throw transportError
      if (response.status === 401) {
        // 401 发生在**鉴权层**（业务逻辑尚未执行、无副作用），重放安全；
        // 请求体是同一个 JSON 字符串，可直接复用。只重试一次，避免真的未授权时反复打后端。
        await delay(UNAUTHORIZED_RETRY_DELAY_MS)
        response = await send(route, init)
      }
      if (!response.ok) {
        throw new Error(`dsh: transport failure for ${endpoint}: HTTP ${String(response.status)}`)
      }
      const full = parseResponse(await response.json())
      if (full.rpcId !== rpcId) {
        throw new Error(`dsh: rpcId mismatch for ${endpoint}: sent ${rpcId}, got ${full.rpcId}`)
      }
      if (!full.result.ok) {
        const error: DshRpcError = new Error(`dsh rpc ${endpoint}: ${full.result.error.message}`) as DshRpcError
        error.code = full.result.error.code
        error.details = full.result.error.details
        throw error
      }
      return full.result.value as T
    },
  }
}
