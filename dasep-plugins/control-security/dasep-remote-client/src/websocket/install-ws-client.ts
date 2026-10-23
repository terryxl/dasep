/**
 * WebSocket 客户端装配（`installWsClient` / `uninstallWsClient` / `parseInbound`）。
 *
 * 与云端 SDK 同装配点（`dasep-remote-client`）：有云端配置（`saas.baseUrl` 非空）且
 * 已有 HTTP 客户端时装配——`createWsLifecycle`（dasep-core）建 ws 实例，`endpoint`
 * 取值函数走 {@link WsEndpointSdk}（**加密 API 每次现取**，token 过期自动刷新重取）；
 * 挂 `ctx.dasepWs` 供其它插件经 {@link WebSocketLifecycle} 接口使用。本地单机
 * （无云端配置 / 无 HTTP 客户端）跳过装配 → `ctx.dasepWs` undefined，消费方判空降级。
 *
 * ## 下行广播（进程内）
 * ws 收到的**下行**消息（云端 → 客户端）在此解析为 {@link WsInboundEnvelope} 并
 * `ctx.emit(WS_MESSAGE_EVENT, envelope)` 派发；消费插件 `ctx.on('dasep/ws/message')`
 * 自行按 `type` 路由（待审通知、推送、其它用途）。**上行暂不考虑**（走 HTTP，预留）。
 */
import {
    DasepHttpClient,
    WS_KNOWN_INBOUND_TYPES,
    WS_FALLBACK_EVENT,
    type DasepContext,
    type WsInboundEnvelope,
} from '@dasep-ai/common'
import { createWsLifecycle } from '@dasep-ai/core'
import { readSaasConfig } from '../sdk/saas-config.ts'
import { WsEndpointSdk } from './ws-endpoint-sdk.ts'

export interface InstallWsClientOptions {
    /** HTTP 客户端（缺省取全局；测试可注入 mock）。 */
    client?: DasepHttpClient
    /** 覆盖 `saas.baseUrl`（测试可注入）。 */
    baseUrl?: string
    /** 心跳间隔（ms），默认 30_000。 */
    heartbeatIntervalMs?: number
    /** 断线重连参数（透传 dasep-core WsClient）。 */
    reconnect?: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number }
}

/** 解析下行原始消息（ws message 数据）为 {@link WsInboundEnvelope}；非法返回 undefined。 */
export function parseInbound(data: unknown): WsInboundEnvelope | undefined {
    let text: string
    if (typeof data === 'string') {
        text = data
    } else if (data instanceof Uint8Array) {
        text = Buffer.from(data).toString('utf8')
    } else if (data instanceof ArrayBuffer) {
        text = Buffer.from(data).toString('utf8')
    } else {
        return undefined
    }
    try {
        const obj: unknown = JSON.parse(text)
        if (typeof obj !== 'object' || obj === null) return undefined
        const type = (obj as { type?: unknown }).type
        if (typeof type !== 'string') return undefined
        const envelope: WsInboundEnvelope = { type }
        const data2 = (obj as { data?: unknown }).data
        if (data2 !== undefined) envelope.data = data2
        const ts = (obj as { ts?: unknown }).ts
        if (typeof ts === 'number') envelope.ts = ts
        return envelope
    } catch {
        return undefined
    }
}

/**
 * 装配 WebSocket 客户端：建实例（端点经加密 API 现取）+ 挂 `ctx.dasepWs` +
 * 下行消息解析广播。单机 / 无客户端跳过（判空降级，R4）。
 */
export function installWsClient(
  ctx: DasepContext,
  opts: InstallWsClientOptions = {},
): ReturnType<typeof createWsLifecycle> | undefined {
  if (ctx.dasepWs) return undefined
  const baseUrl = opts.baseUrl ?? readSaasConfig().baseUrl
  if (!baseUrl) {
    ctx.dasepLogger?.info('未配置 saas.baseUrl，跳过 WebSocket 客户端装配（本地单机）')
    return undefined
  }
  const client = opts.client ?? DasepHttpClient.getGlobal()
  if (!client) {
    ctx.dasepLogger?.warn('无可用 HTTP 客户端（未登录 / 未创建），跳过 WebSocket 客户端装配')
    return undefined
  }

  const sdk = new WsEndpointSdk({ client })
  const lifecycle = createWsLifecycle({
    // 每次建连现取连接信息（token 过期 / 断线重连自动重取刷新）。
    endpoint: async () => (await sdk.get()).endpoint,
    heartbeatIntervalMs: opts.heartbeatIntervalMs,
    reconnect: opts.reconnect,
  })

  // 下行广播：收到消息 → 解析 envelope → 派发。**事件名 = envelope.type（全局统一）**：
  // 已知业务 type 按 type 广播（消费插件 ctx.on(type)）；未知 type 走 WS_FALLBACK_EVENT 兜底。
  lifecycle.on('message', e => {
    const envelope = parseInbound(e.data)
    if (!envelope) {
      ctx.dasepLogger?.warn(`WebSocket 收到无法解析的消息，丢弃：${String(e.data).slice(0, 200)}`)
      return
    }
    const known = (WS_KNOWN_INBOUND_TYPES as readonly string[]).includes(envelope.type)
    ctx.emit(known ? envelope.type : WS_FALLBACK_EVENT, envelope)
  })

  ctx.dasepWs = lifecycle
  // 连接失败不阻断装配：状态机转 reconnecting / closed，消费方经 ctx.dasepWs 判空降级。
  void lifecycle.connect().catch(err => {
    ctx.dasepLogger?.error(`WebSocket 连接失败：${(err as Error)?.message ?? String(err)}`)
  })
  ctx.dasepLogger?.info('WebSocket 客户端已装配（下行广播到 dasep/ws/message）')
  return lifecycle
}

/** 卸载清理：关闭连接（终态，停心跳与重连）+ 摘除 ctx.dasepWs。 */
export function uninstallWsClient(ctx: DasepContext): void {
  ctx.dasepWs?.close()
  ctx.dasepWs = undefined
}
