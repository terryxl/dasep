/**
 * IM 模块 RPC channel（走 dasepRPC：自定义 channel，非 DSH 官方 @Remote）。
 *
 * channel `dasep-im` + 方法表 `<namespace>/<method>`；经 dasep-core 的
 * `registerModuleChannel` 挂到 `/api/dasep-im/*`；前端用
 * `createDshRpc().call('<channel>/im/<method>', { args })` 命中。
 *
 * 通道常量与 DTO 来自 @dasep-ai/common/im（共用契约层），前后端同源。G2 起本文件接真实适配器：
 *   - 微信：qrStart 拉 iLink 真实二维码 → 内部轮询推进 pending→scanned→confirmed → 建立长连接；
 *   - QQ（S28 起）：**无自研连接**。协议/扫码/富媒体归 DSH 官方插件
 *     `@tencent-connect/dsh-qqbot`（用户经市场「插件」tab 或 DSH「插件」页自行安装，
 *     安装/加载走 DSH 内置闭环）。本模块只保留 qq 通道类型与绑定概念
 *     （dasep_im_binding 按 channel='qq' 建立；桥接路由/审计仍支持 qq）。
 * 入站消息经 `setInboundHandler` 暴露给宿主（微信长连接；QQ 经官方插件会话事件桥接）。
 */
import type { ModuleRpcMethods } from '@dasep-ai/core'
import type {
  ImBridgeInboundMessage,
  ImBridgeTransportApi,
  ImChannelId,
  ImConnection,
  ImConnectionState,
  ImOutboundRequest,
  ImQrPayload,
  ImQrStatus,
} from '@dasep-ai/common'
import { DASEP_IM_CHANNEL, IM_CHANNELS } from '@dasep-ai/common'
import {
  WechatConnection,
  WechatQrSession,
  wechatFetchQr,
  ILINK_BASE_URL,
} from './adapters/wechat.js'

export const IM_CHANNEL = DASEP_IM_CHANNEL

/** 绑定 DAO 的结构化窄类型（运行时实例来自 employee 模块挂出的 ctx.dasepImBridgeStore；
 *  这里只声明本模块用到的面，避免对 @dasep-ai/storage 增加依赖）。 */
export interface ImBindingStoreLike {
  listBindings(channel?: ImChannelId): Promise<Array<{
    id: string
    channel: ImChannelId
    externalKey: string
    chatType: 'dm' | 'group'
    targetKind: 'employee' | 'team'
    targetId: string
    userId: string | null
    createdAt: number
  }>>
  upsertBinding(input: {
    channel: ImChannelId
    externalKey: string
    chatType: 'dm' | 'group'
    targetKind: 'employee' | 'team'
    targetId: string
    userId: string | null
  }): Promise<{ id: string }>
  removeBinding(id: string): Promise<boolean>
}

/** 从共享 backendCtx 惰性取绑定 DAO（employee 模块可能晚于本模块 apply）。 */
export type ImBindingStoreGetter = () => ImBindingStoreLike | undefined

interface QrSessionHandle {
  payload: ImQrPayload
  stop: () => void
}

interface ActiveConnection {
  state: ImConnectionState
  accountId?: string
  hint?: string
  error?: string
  updatedAt: number
  /** S25：按通道回发一条消息（微信 dm / QQ dm+group）；无连接/失败返回 false。 */
  send: (req: ImOutboundRequest) => Promise<boolean>
  stop: () => void
}

const qrSessions = new Map<string, QrSessionHandle>()
const connections = new Map<ImChannelId, ActiveConnection>()

/** 入站消息钩子（宿主注册，后续把 IM 消息接到 dasep 会话 / 数字员工）。 */
export type InboundHandler = (channel: ImChannelId, payload: unknown) => void
let inboundHandler: InboundHandler | null = null
export function setInboundHandler(fn: InboundHandler | null): void {
  inboundHandler = fn
}

/**
 * 归一化：适配器原始入站消息 → ImBridgeInboundMessage（桥接契约）。
 * ⚠️ 桥接 handleInbound 按 chatId/fromUserId 判型，格式不符会**静默丢弃**——
 * 微信适配器本就发 chatId/text；QQ 适配器是 channelId/content，必须在此搬运。
 */
function normalizeInbound(channel: ImChannelId, raw: unknown): ImBridgeInboundMessage | null {
  if (raw === null || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  const fromUserId = String(m.fromUserId ?? '')
  const chatType: 'dm' | 'group' = m.chatType === 'group' ? 'group' : 'dm'
  const chatId = String(m.chatId ?? m.channelId ?? (chatType === 'dm' ? fromUserId : ''))
  const text = String(m.text ?? m.content ?? '')
  if (fromUserId === '' || chatId === '') return null
  const rawObj = (m.raw !== undefined && m.raw !== null && typeof m.raw === 'object' ? m.raw : m) as Record<string, unknown>
  return {
    channel,
    chatType,
    chatId,
    fromUserId,
    text,
    messageId: String(m.messageId ?? ''),
    raw: rawObj,
  }
}

/** 分发入站消息（归一化后交给宿主钩子；null = 无法归一化，丢弃并告警）。 */
function dispatchInbound(channel: ImChannelId, raw: unknown): void {
  const msg = normalizeInbound(channel, raw)
  if (msg === null) {
    console.warn(`[dasep-im] ${channel} 入站消息归一化失败，已丢弃：${JSON.stringify(raw).slice(0, 200)}`)
    return
  }
  inboundHandler?.(channel, msg)
}

function makeSessionId(channel: ImChannelId): string {
  return `${channel}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function toImConnection(channel: ImChannelId): ImConnection {
  const c = connections.get(channel)
  return {
    channel,
    state: c?.state ?? 'disconnected',
    accountId: c?.accountId,
    hint: c?.hint,
    error: c?.error,
    updatedAt: c?.updatedAt ?? Date.now(),
  }
}

function setConnection(channel: ImChannelId, conn: ActiveConnection): void {
  const prev = connections.get(channel)
  if (prev) prev.stop()
  connections.set(channel, conn)
}

/** 组装 IM 方法表（入参 payload.args，返回任意 JSON 值）。
 *  ⚠️ 表键必须是 `<ns>/<method>`（**不带 channel 前缀**）——registerModuleChannel 分发时
 *  先剥掉 `dasep-im/` 前缀再查表（对齐 dasep-automation 的 'automation/create' 范式）。
 *  IM_METHODS 的全名常量（`dasep-im/im/<method>`）只给前端 rpc.call 用。
 *  @param deps 绑定 DAO 惰性取用器（employee 模块可能晚于本模块 apply，见 index.ts 装配）。 */
export function imChannelMethods(deps: { getBindingStore: ImBindingStoreGetter }): ModuleRpcMethods {
  return {
    // 通道列表（助理页卡片数据源）
    'im/channels': async () => IM_CHANNELS,

    // 启动某通道二维码 / 引导会话
    'im/qrStart': async (args): Promise<ImQrPayload> => {
      const channel = args.channel
      if (channel !== 'wechat' && channel !== 'qq') {
        throw new Error(`未知通道：${String(channel)}（仅支持 wechat / qq）`)
      }
      const sessionId = makeSessionId(channel)
      if (channel === 'wechat') {
        const qr = await wechatFetchQr(ILINK_BASE_URL)
        const session = new WechatQrSession(sessionId, qr, ILINK_BASE_URL, Date.now() + 5 * 60 * 1000)
        session.start((creds) => {
          const conn = new WechatConnection(creds)
          conn.start((msg) => inboundHandler?.('wechat', msg))
          setConnection('wechat', {
            state: 'connected',
            accountId: creds.accountId,
            updatedAt: Date.now(),
            send: async (req): Promise<boolean> => {
              if (req.chatType !== 'dm') return false // 微信 iLink 当前仅私聊（IM_CHANNELS 标注）
              await conn.send(req.to, req.text)
              return true
            },
            stop: () => conn.stop(),
          })
        })
        qrSessions.set(sessionId, { payload: session.payload, stop: () => session.stop() })
        return session.payload
      }
      // qq（S28）：无自研连接——连接由 DSH 官方插件提供（市场「插件」tab 安装 →
      // DSH「设置→QQ 机器人」扫码）。返回 external 引导载荷，前端跳转引导文案。
      const meta = IM_CHANNELS.find((c) => c.id === 'qq')
      const payload: ImQrPayload = {
        sessionId,
        channel: 'qq',
        content: '',
        expiresAt: Date.now() + 5 * 60 * 1000,
        status: 'pending',
        connectMode: 'external',
        hint: meta?.externalHint ?? '请安装 DSH 官方 QQ 机器人插件后扫码连接',
      }
      qrSessions.set(sessionId, { payload, stop: () => {} })
      return payload
    },

    // 轮询二维码 / 凭证会话状态
    'im/qrPoll': async (args): Promise<ImQrPayload> => {
      const id = String(args.sessionId ?? '')
      const s = qrSessions.get(id)
      if (!s) throw new Error(`二维码会话不存在或已过期：${id}`)
      if (s.payload.status === 'pending' && s.payload.expiresAt < Date.now()) {
        s.payload.status = 'expired' as ImQrStatus
      }
      return s.payload
    },

    // 取消二维码 / 引导会话
    'im/qrCancel': async (args): Promise<{ cancelled: boolean }> => {
      const id = String(args.sessionId ?? '')
      const s = qrSessions.get(id)
      if (!s) return { cancelled: false }
      s.stop()
      qrSessions.delete(id)
      return { cancelled: true }
    },

    // 列出已建立的连接（QQ 的连接由官方插件提供，不在此列）
    'im/connections': async (): Promise<ImConnection[]> => {
      const list: ImConnection[] = []
      for (const ch of ['wechat'] as ImChannelId[]) {
        if (connections.has(ch)) list.push(toImConnection(ch))
      }
      return list
    },

    // 断开某通道连接
    'im/disconnect': async (args): Promise<{ disconnected: boolean }> => {
      const channel = args.channel as ImChannelId
      const c = connections.get(channel)
      if (!c) return { disconnected: false }
      c.stop()
      connections.delete(channel)
      return { disconnected: true }
    },

    // ── 会话绑定管理（助理页「会话绑定」区块；DAO 来自 employee 模块的 dasepImBridgeStore）──

    // 列绑定（channel 可选；不传 = 全部）
    'im/bindings': async (args) => {
      const store = deps.getBindingStore()
      if (store === undefined) throw new Error('绑定存储未就绪（dasep-employee 模块未装配）')
      const channel = args?.channel
      if (channel !== 'wechat' && channel !== 'qq') return store.listBindings()
      return store.listBindings(channel)
    },

    // 新建/覆盖绑定：外部会话键 → 员工/团队
    'im/bind': async (args) => {
      const store = deps.getBindingStore()
      if (store === undefined) throw new Error('绑定存储未就绪（dasep-employee 模块未装配）')
      const channel = args.channel
      if (channel !== 'wechat' && channel !== 'qq') throw new Error(`未知通道：${String(channel)}`)
      const externalKey = String(args.externalKey ?? '').trim()
      if (externalKey === '') throw new Error('externalKey 不能为空')
      const chatType = args.chatType === 'group' ? 'group' : 'dm'
      const targetKind = args.targetKind === 'team' ? 'team' : 'employee'
      const targetId = String(args.targetId ?? '').trim()
      if (targetId === '') throw new Error('绑定目标（员工/团队 id）不能为空')
      const userId = typeof args.userId === 'string' && args.userId.trim() !== '' ? args.userId.trim() : null
      return store.upsertBinding({ channel, externalKey, chatType, targetKind, targetId, userId })
    },

    // 解绑（按绑定 id）
    'im/unbind': async (args) => {
      const store = deps.getBindingStore()
      if (store === undefined) throw new Error('绑定存储未就绪（dasep-employee 模块未装配）')
      const id = String(args?.id ?? '')
      if (id === '') throw new Error('缺少绑定 id')
      return { removed: await store.removeBinding(id) }
    },
  }
}

// ---------------------------------------------------------------------------
// S25 传输 API（挂 ctx.dasepImApi 供数字员工桥接使用）
// ---------------------------------------------------------------------------

/** 已建立连接的账号 id 集合（回环保护：入站 from 属于自己账号 → 丢弃）。 */
function selfAccountIds(): string[] {
  const ids: string[] = []
  for (const c of connections.values()) {
    if (c.state === 'connected' && c.accountId) ids.push(c.accountId)
  }
  return ids
}

/** 桥接传输面：按通道回发 + 自己账号集合（无连接 send 返回 false，不抛）。 */
export function imTransportApi(): ImBridgeTransportApi {
  return {
    async send(req) {
      const c = connections.get(req.channel)
      if (c === undefined || c.state !== 'connected') return false
      try {
        await c.send(req)
        return true
      } catch (err) {
        console.error(`[dasep-im] ${req.channel} 回发失败`, err instanceof Error ? err.message : String(err))
        return false
      }
    },
    selfAccountIds,
  }
}
