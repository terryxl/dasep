/**
 * `$events` 订阅客户端（公共层，主程序与数字员工共用）。
 *
 * 契约（vendor）：
 * - `packages/api/gateway/src/stream-protocol.ts:7-19`
 *   `$events` 流端点、`{ args: {} }` 载荷、首帧 `ready`；
 * - `packages/api/gateway/src/client/remote-events.ts:265-333` 下行帧：
 *   `ready {clientId,host}` / `emit {event,args}` / `waterfall {event,eventId,agentId,request}` /
 *   `cancel {eventId}`；
 * - `$events/result` 是**一元 RPC**，body 必须恰好是 `{ args: { clientId, eventId, outcome } }`
 *   （`gateway/src/index.ts:1251-1259`），outcome 只允许 `next` / `result` / `rejected`。
 *
 * ★ waterfall 义务：owner 流收到的每一帧都必须回结果。这里统一回 `{ kind: 'next' }`
 *   （vendor `REMOTE_EVENT_NEXT` 语义 = 「我不处理，交给下一个 answerer」）。**漏答的后果**
 *   不是丢一条消息，而是 host 侧的 `pending` 永不 settle：审批条 / 问询弹层永远不出现。
 *   要真正接管审批，应在 `onWaterfall` 里返回 `result`；本客户端当前只回 next，保持与
 *   官方「不由该客户端裁决」的行为一致。
 *
 * 事件不回放（`packages/api/remotes/README.zh.md:79`）：所以 `ready` 帧一到位就必须拉一次
 * 基线（见 `../store/sessionListStore.ts`），否则断线期间的变化永久丢失。
 */

import { createDshRpc, getDefaultLogger } from '@dasep-ai/common'
import { getSharedStreamClient, type DshStreamError, type DshStreamHandle } from './stream.ts'

const log = getDefaultLogger('dasep-ui.session-events')

/** 官方常量（镜像 gateway `stream-protocol.ts`；不引 vendor 运行时，避免前端依赖）。 */
const EVENTS_ENDPOINT = '$events'
const EVENTS_RESULT_ENDPOINT = '$events/result'

/** 一条 emit 帧。 */
interface EmitFrame {
  readonly type: 'emit'
  readonly event: string
  readonly args: readonly unknown[]
}

/** 一条待回 waterfall 帧（本客户端只回 next）。 */
interface WaterfallFrame {
  readonly type: 'waterfall'
  readonly eventId: string
}

interface ReadyFrame {
  readonly type: 'ready'
  readonly clientId: string
}

/** 事件消费方（由组合层提供）。 */
export interface SessionEventSink {
  /** 事件源就绪（首连 / 重连 / 唤醒后重建）：**此时拉一次基线**。 */
  onReady(): void
  /** `api-session/added`，args = `[SessionSummary]`。 */
  onAdded(summary: unknown): void
  /** `api-session/status`，args = `[sessionId, running]`。 */
  onStatus(sessionId: string, running: boolean): void
  /** `api-session/activity`，args = `[sessionId, updatedAt]`。 */
  onActivity(sessionId: string, updatedAt: number): void
  /** `api-session/removed`，args = `[sessionId]`。 */
  onRemoved(sessionId: string): void
  /** 流不可用（未装 api-remotes / 被拒 / 传输失败）：调用方应降级。 */
  onUnavailable?(error: DshStreamError): void
}

/** 打开 `$events`；返回句柄（`cancel()` 停止订阅）。 */
export function openSessionEvents(sink: SessionEventSink): DshStreamHandle {
  const streams = getSharedStreamClient()
  let clientId: string | null = null
  const rpc = createDshRpc()

  const replyNext = (eventId: string): void => {
    if (clientId === null) return
    void rpc
      .call(EVENTS_RESULT_ENDPOINT, {
        args: { clientId, eventId, outcome: { kind: 'next' } },
      })
      .catch((error: unknown) => {
        // 回执失败只会让该次 waterfall 挂起（host 侧超时或上层 answerer 兜底），
        // 这里只记录，不重试：重试需要幂等 id，缺了就重复投递。
        log.warn('waterfall 回执发送失败', {
          op: 'event-result',
          where: 'services/events.ts#replyNext',
          fields: { eventId, message: error instanceof Error ? error.message : String(error) },
        })
      })
  }

  const handleFrame = (raw: unknown): void => {
    if (typeof raw !== 'object' || raw === null) return
    const frame = raw as { type?: unknown }
    switch (frame.type) {
      case 'ready': {
        const ready = raw as ReadyFrame
        if (typeof ready.clientId !== 'string') return
        clientId = ready.clientId
        log.info('事件流已就绪', {
          op: 'ready',
          where: 'services/events.ts#handleFrame',
          fields: { clientId },
        })
        sink.onReady()
        return
      }
      case 'emit': {
        const emit = raw as EmitFrame
        if (typeof emit.event !== 'string' || !Array.isArray(emit.args)) return
        const [first, second] = emit.args
        switch (emit.event) {
          case 'api-session/added':
            sink.onAdded(first)
            return
          case 'api-session/status':
            if (typeof first === 'string' && typeof second === 'boolean') sink.onStatus(first, second)
            return
          case 'api-session/activity':
            if (typeof first === 'string' && typeof second === 'number') sink.onActivity(first, second)
            return
          case 'api-session/removed':
            if (typeof first === 'string') sink.onRemoved(first)
            return
          default:
            // 其它事件（api-session/error 等）当前不消费：保持静默，避免日志噪音。
            return
        }
      }
      case 'waterfall': {
        const waterfall = raw as WaterfallFrame
        if (typeof waterfall.eventId !== 'string') return
        replyNext(waterfall.eventId)
        return
      }
      case 'cancel':
        // 已取消的 pending 无需回执。
        return
      default:
        return
    }
  }

  const handle = streams.open({
    endpoint: EVENTS_ENDPOINT,
    payload: { args: {} },
    onItem: handleFrame,
    onError: (error) => {
      // 最常见原因：profile 没装 `@deepseek-ai/dsh-api-remotes`（端点不存在），或该连接
      // 未声明 `interactions=answer`（`browser-auth.ts:321-325`，默认 none）。
      log.warn('事件流不可用', {
        op: 'stream-error',
        where: 'services/events.ts#openSessionEvents',
        fields: { code: error.code, message: error.message },
      })
      clientId = null
      sink.onUnavailable?.(error)
    },
    onEnd: () => {
      clientId = null
    },
  })

  log.info('已订阅会话事件', {
    op: 'subscribe',
    where: 'services/events.ts#openSessionEvents',
    fields: { endpoint: EVENTS_ENDPOINT },
  })

  return handle
}

/** 供测试/诊断用：端点常量。 */
export const SESSION_EVENTS_ENDPOINT = EVENTS_ENDPOINT
export const SESSION_EVENTS_RESULT_ENDPOINT = EVENTS_RESULT_ENDPOINT
