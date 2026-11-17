/**
 * 通用 DSH unary RPC 客户端（契约层，浏览器安全，零 runtime 依赖）。
 *
 * 线格式镜像自 vendor/deepseek-harness 的 createWebConnectionRpc（浏览器侧实现按标准复刻，
 * 不引入 DSH 前端包），与 DSH 官方客户端完全一致：
 * - 请求：POST /api/<endpoint>（相对路径，与页面同源）
 *   header: content-type: application/json
 *   body: { "type": "client-request", "rpcId": "<uuid>", "method": "<endpoint>", "payload": <对象> }
 * - 响应：{ "type": "server-response", "rpcId": "<回显>",
 *           "result": { "ok": true, "value": ... } | { "ok": false, "error": { code, message, details } } }
 * - rpcId 必须回显一致，否则视为坏包；非 2xx 抛 transport failure。
 *
 * 定位：**通用 unary 调用器**，任何 channel 都能用（官方 `session/*`、dasep 自有
 * `dasep/*`、模块独立 channel 如 `dasep-automation/*`）。前端页面 / 模块 bundle 统一经此
 * `call('<channel>/<method>', { args })` 发起。页面与模块各自的 channel / 方法常量是
 * **各自业务层**的定义（模块自己的方法不进本文件）。
 */
import type { DshJsonValue } from '../types/dsh-rpc.types.ts'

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

/** 规范化后的调用结果（ok=false 时抛出，见 {@link createDshRpc}）。 */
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

/** 通用 unary RPC 调用器。 */
export interface DshRpcCaller {
  /**
   * 调用一个 DSH unary RPC。
   * @param endpoint - 形如 `session/modelCatalog`、`dasep/log/write`、`dasep-automation/automation/create` 的远端方法名（斜杠格式）。
   * @param payload - 请求体对象。
   * @returns 成功时返回 value；失败时抛 {@link DshRpcError}。
   */
  call<T>(endpoint: string, payload?: unknown): Promise<T>
}

/**
 * 401 重试前的等待时长。
 *
 * dev 下页面经 Vite 代理访问 DSH，代理在 Node 侧异步做 token→cookie 交换；首屏并发请求可能
 * 抢在交换完成之前发出，被 DSH 判为未鉴权（401）。稍等一拍重试即成功。
 * 生产（DSH 同源托管）下 401 意味着 cookie 真丢了，重试同样拿不到，仍会如实抛错。
 */
const UNAUTHORIZED_RETRY_DELAY_MS = 150

/**
 * 传输层自动重试（仅限只读方法）的退避序列与判定。
 *
 * 覆盖两类「后端临时不可用」：fetch 抛错（连接拒绝 / 断连）与代理/网关的 502/503/504。
 * **只对只读方法重试**——unary RPC 不全幂等：`session/create` 重放会建出空会话、
 * `session/prompt` 重放会重复提问，写操作的失败必须留给调用方的手动重试。
 * 只读判定按方法的末段白名单（get / list / listBySession / describe / modelCatalog / page / projections）。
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

/**
 * 「后端服务尚未激活」的等待重放（2026-11-11）。
 *
 * DSH 的 typert gateway 在某个 Host 服务仍处于 PENDING / LOADING 时，会在**派发到业务方法之前**
 * 直接拒绝请求，错误形如 `active Service "sessionController" is unavailable`。此时业务方法
 * 根本没执行 ⇒ 重放是安全的（含写方法），不会重复建会话 / 重复提问。
 *
 * 触发场景：DSH 冷启动里 `WorkspaceRegistry` 这类带异步 `Service.init` 的服务要几十秒甚至
 * 数分钟才 ACTIVE，依赖它的 `SessionController` / `WorkspaceController` / `dasep-workspaces`
 * 在那之前全是 PENDING；而桌面壳的就绪判据只认「端口监听 + 新 token」，窗口会先于服务打开，
 * 首屏 `Promise.all([modelCatalog, describeSettings, ...])` 一次性全部失败且不重试 ⇒
 * 表现为「壳能起来、后端所有接口都访问不了」。
 *
 * 只对这一类错误等待重放，其它业务错误立即抛出；总等待约 4 分钟，超时后抛最后一次原始错误
 * （保留 code / details）。这是前端侧的时序兜底，不替代后端服务真正激活。
 */
const SERVICE_UNAVAILABLE_RE = /active Service ".*?" is unavailable/
const SERVICE_UNAVAILABLE_RETRY_DELAYS_MS = [
  400, 800, 1_500, 2_500, 4_000, 6_000, 8_000,
  ...Array.from({ length: 22 }, () => 10_000),
]

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 创建标准 DSH unary RPC 调用器。
 * @param doFetch - 传输覆盖（默认页面全局 fetch；相对路径自动解析到同源）。
 */
export function createDshRpc(
  doFetch?: (input: string | URL, init: RequestInit) => Promise<Response>,
): DshRpcCaller {
  const send = doFetch ?? ((input, init) => globalThis.fetch(input, init))

  /** 单次完整调用（含传输层 / 401 重试）；失败时抛原始错误交由外层判定是否等待重放。 */
  const once = async <T>(endpoint: string, payload: unknown): Promise<T> => {
    // 与官方 createWebConnectionRpc 相同的路由拼装：route = `/api/<endpoint>` 去掉前导斜杠 → 相对同源路径。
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
      // 401 发生在鉴权层（业务逻辑尚未执行、无副作用），重放安全；只重试一次。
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
      // 只暴露后端业务 message：技术前缀（dsh rpc <endpoint>:）对最终用户是噪音，
      // 且会污染「权限校验未通过」这类提示的可读性。endpoint 仍可从调用栈/日志追溯。
      // 注意：等待重放判定（SERVICE_UNAVAILABLE_RE）匹配的是 message 正文，不依赖前缀。
      const error: DshRpcError = new Error(full.result.error.message) as DshRpcError
      error.code = full.result.error.code
      error.details = full.result.error.details
      throw error
    }
    return full.result.value as T
  }

  return {
    async call<T>(endpoint: string, payload: unknown = { args: {} }): Promise<T> {
      for (let round = 0; ; round++) {
        try {
          return await once<T>(endpoint, payload)
        } catch (error) {
          const message = error instanceof Error ? error.message : ''
          if (!SERVICE_UNAVAILABLE_RE.test(message)) throw error
          if (round >= SERVICE_UNAVAILABLE_RETRY_DELAYS_MS.length) throw error
          await delay(SERVICE_UNAVAILABLE_RETRY_DELAYS_MS[round])
        }
      }
    },
  }
}

// 顺带把聊天侧用到的通用 JSON 值类型再导出，方便模块 bundle 少一次 import 路径。
export type { DshJsonValue }
