/**
 * DSH 实时流客户端（浏览器侧）。
 *
 * 在 `WSH_STREAM_MUX_PATH`（/api/remote.mux）上建立一个 WebSocket，把多条逻辑流
 * （streamId 唯一）复用在同一连接上，对齐 gateway `stream-protocol.ts`：
 *  - 浏览器 → Host：`open`（携带 endpoint + payload）/ `item` / `end` / `cancel`
 *  - Host → 浏览器：`item`（value）/ `error` / `end`
 *
 * 职责：建连、open 打开流、按 streamId 分发服务端帧、断线后对仍活动的流自动重连并重发 open。
 * 不含会话/消息渲染逻辑（那属于 UI 层，后续接入）。仅依赖浏览器原生 WebSocket，可被 dasep-desktop 直接 import。
 */

import {
  DSH_STREAM_MUX_PATH,
  type DshStreamClientMessage,
  type DshStreamServerMessage,
} from 'dasep-common/dsh-rpc'

/** 一条流上交付的失败信息。 */
export interface DshStreamError {
  readonly code: string
  readonly message: string
  readonly details: object
}

/** 打开一条流时的回调集合。 */
export interface DshStreamOpen {
  /** 远端方法名，如 `session/follow`、`session/control`。 */
  readonly endpoint: string
  /** Remote 请求体，如 `{ args: { request } }`；缺省用空 `{ args: {} }`。 */
  readonly payload?: unknown
  readonly onItem: (value: unknown) => void
  readonly onEnd?: () => void
  readonly onError?: (error: DshStreamError) => void
}

/** 一条已打开流的控制句柄。 */
export interface DshStreamHandle {
  readonly streamId: string
  /** 上行半关闭并释放本地流。 */
  end(): void
  /** 通知 Host 取消该流并释放本地流。 */
  cancel(): void
}

/** 流客户端接口（可供注入/替换以便测试）。 */
export interface DshStreamClient {
  open(opts: DshStreamOpen): DshStreamHandle
  close(): void
}

interface PendingStream extends DshStreamOpen {
  readonly streamId: string
}

function streamId(): string {
  const c = globalThis.crypto
  return c.randomUUID ? c.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** 创建 DSH 实时流客户端（单连接多路复用）。 */
export function createDshStreamClient(): DshStreamClient {
  let ws: WebSocket | null = null
  let connecting = false
  let manualClosed = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null

  /** 仍处于活动状态（已 open、未 end/cancel）的流。 */
  const streams = new Map<string, PendingStream>()

  const url = `${globalThis.location.origin}${DSH_STREAM_MUX_PATH}`

  const send = (msg: DshStreamClientMessage): void => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
  }

  const resendOpens = (): void => {
    for (const stream of streams.values()) {
      send({
        type: 'open',
        streamId: stream.streamId,
        endpoint: stream.endpoint,
        payload: stream.payload ?? { args: {} },
      })
    }
  }

  const dispatch = (msg: DshStreamServerMessage): void => {
    const stream = streams.get(msg.streamId)
    if (!stream) return
    if (msg.type === 'item') {
      stream.onItem(msg.value)
    } else if (msg.type === 'end') {
      streams.delete(msg.streamId)
      stream.onEnd?.()
    } else {
      streams.delete(msg.streamId)
      stream.onError?.(msg.error)
    }
  }

  const ensureOpen = (): void => {
    if (ws) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) return
    }
    if (connecting || manualClosed) return
    connecting = true
    const socket = new WebSocket(url)
    ws = socket
    socket.addEventListener('open', () => {
      connecting = false
      // 重连场景下重发所有仍活动的 open
      resendOpens()
    })
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      let msg: DshStreamServerMessage
      try {
        msg = JSON.parse(event.data) as DshStreamServerMessage
      } catch {
        return
      }
      dispatch(msg)
    })
    socket.addEventListener('close', () => {
      connecting = false
      if (ws === socket) ws = null
      if (manualClosed) return
      // 还有活动流则稍后重连（本地 DSH，基本可恢复）
      if (streams.size > 0 && reconnectTimer === null) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          ensureOpen()
        }, 300)
      }
    })
  }

  return {
    open(opts) {
      const id = streamId()
      streams.set(id, { streamId: id, ...opts })
      if (ws && ws.readyState === WebSocket.OPEN) {
        send({ type: 'open', streamId: id, endpoint: opts.endpoint, payload: opts.payload ?? { args: {} } })
      } else {
        ensureOpen()
      }
      return {
        streamId: id,
        end() {
          if (!streams.has(id)) return
          streams.delete(id)
          send({ type: 'end', streamId: id })
        },
        cancel() {
          if (!streams.has(id)) return
          streams.delete(id)
          send({ type: 'cancel', streamId: id })
        },
      }
    },
    close() {
      manualClosed = true
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      streams.clear()
      if (ws) ws.close()
      ws = null
    },
  }
}
