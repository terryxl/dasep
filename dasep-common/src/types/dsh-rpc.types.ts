/**
 * DSH 远端调用 / 流式线协议 与 聊天基础契约（纯类型 + 常量，零 runtime 依赖）。
 *
 * 镜像 vendor/deepseek-harness（浏览器侧可安全 import，宿主侧同样可引用）：
 *  - `packages/api/gateway/src/stream-protocol.ts` —— WebSocket `/api/remote.mux` 的帧协议
 *  - `packages/api/session-controller/src/{index,types}.ts` —— prompt / page / follow /
 *    cancel / projections 等聊天端点及其请求/响应结构
 *
 * 说明：会话**事件体**（SessionWireEvent 的完整联合：user/message、assistant/message、
 * turn/start、step/…、tool/…）在 UI 层做会话渲染时再精确化；传输层只把它当通用
 * JSON 透传，故此处用 `DshJsonValue` 承载，避免把 vendor 深层类型整个复制进来。
 */

/** DSH Remote 流 WebSocket 路径（gateway `REMOTE_STREAM_MUX_PATH`）。 */
export const DSH_STREAM_MUX_PATH = '/api/remote.mux' as const

/** 空标准 Remote payload（打开 `$events` 转发事件流用）。 */
export const DSH_REMOTE_EVENT_STREAM_PAYLOAD = { args: {} } as const

/** 通用 JSON 值（wire 上可传输的一切）。 */
export type DshJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly DshJsonValue[]
  | { readonly [key: string]: DshJsonValue }

/* ------------------------------ WebSocket 流线协议 ------------------------------ */

/** 浏览器 → Host 的一条流消息（gateway `RemoteStreamClientMessage`）。 */
export type DshStreamClientMessage =
  | {
    readonly type: 'open'
    readonly streamId: string
    /** 远端方法名，如 `session/follow`。 */
    readonly endpoint: string
    /** Remote 请求体，如 `{ args: {...} }`。 */
    readonly payload: unknown
  }
  | { readonly type: 'item'; readonly streamId: string; readonly value?: unknown }
  | { readonly type: 'end'; readonly streamId: string }
  | { readonly type: 'cancel'; readonly streamId: string }

/** Host 交付的流失败体（gateway `RemoteStreamFailure`）。 */
export interface DshStreamFailure {
  readonly code: string
  readonly message: string
  readonly details: object
}

/** Host → 浏览器 的一条流帧（gateway `RemoteStreamServerMessage`）。 */
export type DshStreamServerMessage =
  | { readonly type: 'item'; readonly streamId: string; readonly value?: unknown }
  | { readonly type: 'error'; readonly streamId: string; readonly error: DshStreamFailure }
  | { readonly type: 'end'; readonly streamId: string }

/* ------------------------------ 聊天基础契约（session-controller） ------------------------------ */

/** 一次提示词的正文片（gateway `PromptContentPart`）。 */
export type DshPromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'image'
    readonly mediaType: string
    readonly data: string
    readonly name?: string
  }
  | { readonly type: 'file'; readonly receiptId: string }

/** 会话地址（普通会话 / 直接父子 subagent）。 */
export type DshSessionAddress =
  | { readonly kind: 'session'; readonly sessionId: string }
  | {
    readonly kind: 'subagent'
    readonly parentSessionId: string
    readonly childSessionId: string
    readonly mode: 'one-shot' | 'continuable' | 'unknown'
  }

/** `session/prompt` 请求。 */
export interface DshPromptRequest {
  /** 客户端铸造的幂等标识；持久化在确切被接受的用户消息上。 */
  readonly requestId: string
  readonly sessionId: string
  readonly mode: 'queue' | 'steer'
  /** 至少一个非空白文本片或附件。 */
  readonly content: readonly DshPromptContentPart[]
  readonly clientTimeZone?: string
}

/** `session/prompt` 受理回执。 */
export interface DshPromptValue {
  readonly accepted: true
}

/** `session/cancel` 请求 / 回执。 */
export interface DshCancelRequest {
  readonly sessionId: string
}
export interface DshCancelValue {
  readonly accepted: true
}

/** 对一条仍处于排队中（pending）的消息施加的一次操作（`session/updateQueue` action）。 */
export type DshQueueAction =
  | {
    readonly kind: 'edit'
    /** 纯文本替换内容（DSH 契约：edit 只接受 text-only）。 */
    readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }

/** `session/updateQueue` 请求：编辑 / 删除 / 提升打断 一条已排队消息。 */
export interface DshUpdateQueueRequest {
  readonly sessionId: string
  /** 排队项的 DSH 消息 id（follow 流 `user/message` 事件的 id）。 */
  readonly itemId: string
  readonly action: DshQueueAction
}

/** `session/updateQueue` 受理回执。 */
export interface DshUpdateQueueValue {
  readonly accepted: true
}

/** `session/page` 历史分页请求。 */
export interface DshPageRequest {
  readonly address: DshSessionAddress
  /**
   * 含首 log cut。**可选**：省略 = 取读到的日志末尾（vendor 真源
   * `session-controller/src/types.ts` 同为可选，`history/controller.ts:214`
   * 省略时回落 `observation.cursor`）——侧栏悬停预热走的就是省略路径。
   */
  readonly throughSeq?: number
  readonly beforeSeq?: number
  readonly maxMessages?: number
  readonly turnWindow?: {
    readonly minMessages: number
    readonly minTurns: number
  }
}

/** 一条历史记录（事件体暂以通用 JSON 承载）。 */
export interface DshPageRecord {
  readonly type: 'event'
  readonly seq: number
  readonly event: DshJsonValue
}

/** `session/page` 返回的一页历史。 */
export interface DshPage {
  readonly records: readonly DshPageRecord[]
  readonly hasMore: boolean
}

/** `session/follow` 请求（含可选 assistant 流块）。 */
export interface DshFollowRequest {
  readonly address: DshSessionAddress
  readonly maxMessages?: number
  readonly turnWindow?: {
    readonly minMessages: number
    readonly minTurns: number
  }
  /** 设为 true 时接收 cursorless assistant 流块帧。 */
  readonly assistantStream?: true
}

/**
 * `session/follow` 的一帧：开屏快照 / 有序持久事件 / assistant 流块。
 * 事件体暂以通用 JSON 承载，UI 渲染阶段精确化为消息 / 回合 / 步骤 / 工具等联合。
 */
export type DshFollowFrame =
  | {
    readonly type: 'snapshot'
    readonly header: DshJsonValue
    readonly cursor: number
    readonly records: readonly DshJsonValue[]
    readonly hasMore: boolean
    readonly projections: DshJsonValue
    readonly assistantStream?: DshJsonValue
  }
  | { readonly type: 'event'; readonly event: DshJsonValue }
  | { readonly type: 'assistant-stream'; readonly frame: DshJsonValue }

/** `session/projections` 请求（会话投影基线，不激活 Agent）。 */
export interface DshProjectionsRequest {
  readonly sessionId: string
}
