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
 *
 * 另提供 {@link DshStreamClient.reconnectNow}：唤醒 / 网络恢复 / 上层看门狗判定链路静默时
 * **强制重建连接** —— 半开 socket 场景（见 {@link WAKE_REVIVE_MIN_HIDDEN_MS}）只能靠重建救回。
 */

import {
  DSH_STREAM_MUX_PATH,
  type DshStreamClientMessage,
  type DshStreamServerMessage,
  getDefaultLogger,
} from '@dasep-ai/common'

const log = getDefaultLogger('dasep-ui.dsh-stream')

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
  /**
   * 强制重建底层连接（丢弃当前 socket，立刻新建并重发全部活动流的 open）。
   *
   * 用于**半开连接**兜底：机器休眠 / 切网 / 页面被冻结后，socket 的 readyState 可能
   * 仍是 OPEN 且 close 事件永不到来 —— 只靠 `onclose` 驱动的自动重连救不回来。
   * 无活动流时是空操作；重建是幂等的（上层对重复 snapshot 有 cursor 幂等守卫，
   * 持久事件按 seq 去重）。
   */
  reconnectNow(): void
}

interface PendingStream extends DshStreamOpen {
  readonly streamId: string
}

/**
 * 唤醒后强断重连的最小后台时长（ms）。
 *
 * 后台不足该时长就回来的（切走一秒又切回）不重连：那种情况连接基本不可能坏，
 * 白白付一次「重开流 + 重传快照」的代价。
 */
const WAKE_REVIVE_MIN_HIDDEN_MS = 15_000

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
  /** 页面进入后台的时刻（唤醒判定用）；null=当前在前台。 */
  let hiddenSince: number | null = null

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
      log.error('实时流收到错误帧', {
        op: 'stream-error',
        where: 'services/stream.ts#dispatch',
        fields: { streamId: msg.streamId, code: msg.error.code, message: msg.error.message },
      })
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
      log.debug('实时流连接已建立', {
        op: 'connect',
        where: 'services/stream.ts#ensureOpen',
        fields: { activeStreams: streams.size, reconnected: streams.size > 0 },
      })
      // 重连场景下重发所有仍活动的 open
      resendOpens()
    })
    socket.addEventListener('message', (event) => {
      // 已被 reconnectNow 替换的旧 socket：其缓冲帧直接丢弃，避免与新连接重复交付。
      if (ws !== socket) return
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
      // 主动重建时旧 socket 已被摘掉 → 它的关闭不参与重连调度（新连接已在路上）。
      if (ws !== socket) return
      connecting = false
      ws = null
      if (manualClosed) return
      // 还有活动流则稍后重连（本地 DSH，基本可恢复）
      if (streams.size > 0 && reconnectTimer === null) {
        log.warn('实时流连接断开，准备重连', {
          op: 'disconnect',
          where: 'services/stream.ts#ensureOpen',
          fields: { activeStreams: streams.size },
        })
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          ensureOpen()
        }, 300)
      }
    })
  }

  /** 强制重建连接：摘掉（可能半开的）旧 socket，立刻新建并重发活动 open。 */
  const reconnectNow = (): void => {
    if (manualClosed || streams.size === 0) return
    log.info('强制重建实时流连接', {
      op: 'reconnect',
      where: 'services/stream.ts#reconnectNow',
      fields: { activeStreams: streams.size },
    })
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    const stale = ws
    ws = null
    connecting = false
    if (stale && (stale.readyState === WebSocket.OPEN || stale.readyState === WebSocket.CONNECTING)) {
      try {
        stale.close()
      } catch {
        // 已断开：忽略
      }
    }
    ensureOpen()
  }

  /** 页面回到前台 / 网络恢复：连接可能已半开（close 事件永不到达）→ 重建。 */
  const onWake = (): void => {
    if (manualClosed) return
    const hiddenFor = hiddenSince === null ? 0 : Date.now() - hiddenSince
    hiddenSince = null
    if (streams.size === 0) return
    if (hiddenFor >= WAKE_REVIVE_MIN_HIDDEN_MS) {
      log.info('页面唤醒后重建流连接（后台过久）', {
        op: 'reconnect',
        where: 'services/stream.ts#onWake',
        fields: { hiddenForMs: hiddenFor, activeStreams: streams.size },
      })
      reconnectNow()
      return
    }
    // 前台短暂抖动（如 online 事件）：只在连接确实已断时才补建。
    if (ws === null || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) ensureOpen()
  }

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      if (hiddenSince === null) hiddenSince = Date.now()
      return
    }
    onWake()
  }

  const hasDom = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
  if (hasDom) document.addEventListener('visibilitychange', onVisibilityChange)
  if (typeof globalThis.addEventListener === 'function') globalThis.addEventListener('online', onWake)

  return {
    open(opts) {
      const id = streamId()
      streams.set(id, { streamId: id, ...opts })
      log.info('已打开实时流', {
        op: 'open',
        where: 'services/stream.ts#open',
        fields: { streamId: id, endpoint: opts.endpoint },
      })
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
      if (hasDom) document.removeEventListener('visibilitychange', onVisibilityChange)
      if (typeof globalThis.removeEventListener === 'function') globalThis.removeEventListener('online', onWake)
      streams.clear()
      if (ws) ws.close()
      ws = null
    },
    reconnectNow,
  }
}
