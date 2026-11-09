/**
 * IM 通道（微信 / QQ）跨前后端共用契约层。
 *
 * 定位：纯类型 + 常量（无 runtime 实现、无 node / 浏览器依赖），前后端各取所需：
 *   - 前端（浏览器，经 @dasep-ai/common 的 ui 入口）取通道常量与 DTO 渲染助理页；
 *   - 后端（node，经 common 的 main 入口）取同一份常量挂 RPC channel 与适配器。
 *
 * 这里只放**通道无关**的传输契约（ChannelId / QrPayload / 连接状态 / RPC 方法常量 +
 * 两通道元信息）。具体适配器实现（微信 iLink）在 dasep-im 模块内，参考
 * Hermes `plugins/platforms/weixin`（main 可见，Python→TS 移植）。
 *
 * QQ 通道（S28 起）：**不再自研协议层**。协议 / 扫码 / 富媒体 / 访问控制全部由
 * DSH 官方插件 `@tencent-connect/dsh-qqbot` 提供（用户经市场「插件」tab 或 DSH
 * 侧栏「插件」页自行安装；安装/加载走 DSH 内置闭环）。dasep 侧保留 qq 通道
 * 类型与绑定概念（dasep_im_binding 仍按 channel='qq' 建立），消息经官方插件
 * 会话事件桥接进数字员工体系。
 *
 * 通道连接模型：
 *   - 微信（iLink）：connectMode='qr'。qrStart 调 iLink `get_bot_qrcode` 拿真实二维码串，
 *     前端渲染后用户用微信扫码；qrPoll 推进 pending→scanned→confirmed；确认后建立长连接。
 *   - QQ：connectMode='external'。无自研连接；由官方插件在 DSH「设置→QQ 机器人」扫码。
 */
export type ImChannelId = 'wechat' | 'qq'

/** IM RPC channel（与 dasep-im 模块 plugin.manifest.yml 的 backend.rpc.channel 同源）。 */
export const DASEP_IM_CHANNEL = 'dasep-im' as const

/** 方法命名空间（信封 method 形如 `<channel>/<namespace>/<method>`）。 */
export const IM_NS = 'im' as const

/** 方法常量（前端 createDshRpc().call(...) 与后端 registerModuleChannel 同源）。 */
export const IM_METHODS = {
  /** 通道列表（助理页卡片数据源）。 */
  channels: `${DASEP_IM_CHANNEL}/${IM_NS}/channels`,
  /** 启动某通道二维码 / 凭证会话，返回 ImQrPayload。 */
  qrStart: `${DASEP_IM_CHANNEL}/${IM_NS}/qrStart`,
  /** 轮询二维码状态（按 sessionId）。 */
  qrPoll: `${DASEP_IM_CHANNEL}/${IM_NS}/qrPoll`,
  /** 取消二维码会话。 */
  qrCancel: `${DASEP_IM_CHANNEL}/${IM_NS}/qrCancel`,
  /** 列出已建立的连接。 */
  connections: `${DASEP_IM_CHANNEL}/${IM_NS}/connections`,
  /** 列会话绑定（channel 可选）。 */
  bindings: `${DASEP_IM_CHANNEL}/${IM_NS}/bindings`,
  /** 新建/覆盖绑定：外部会话键 → 员工/团队。 */
  bind: `${DASEP_IM_CHANNEL}/${IM_NS}/bind`,
  /** 解绑（按绑定 id）。 */
  unbind: `${DASEP_IM_CHANNEL}/${IM_NS}/unbind`,
  /** 断开某通道连接。 */
  disconnect: `${DASEP_IM_CHANNEL}/${IM_NS}/disconnect`,
} as const

/** 二维码会话状态机（微信 qr 模式推进）。 */
export type ImQrStatus =
  | 'pending'
  | 'scanned'
  | 'confirmed'
  | 'connected'
  | 'expired'
  | 'cancelled'

/** 通道连接引导方式：qr=扫码；external=外部插件提供（QQ 官方插件，无自研连接）。 */
export type ImConnectMode = 'qr' | 'external'

/** 二维码载荷（后端生成、前端展示；qr 模式 content 为扫码目标串，前端渲染成二维码）。 */
export interface ImQrPayload {
  /** 会话标识（轮询用）。 */
  sessionId: string
  channel: ImChannelId
  /** qr 模式：扫码目标串（微信 iLink 登录令牌 / 扫码内容），前端据此渲染二维码。 */
  content: string
  /** 过期时间戳（ms）。 */
  expiresAt: number
  status: ImQrStatus
  /** 连接引导方式：qr=扫码；external=外部插件引导（无内容渲染）。 */
  connectMode: ImConnectMode
  /** 面向用户的提示文案。 */
  hint?: string
}

/** QQ 凭证（S28 弃用：协议层归官方插件；类型保留兼容旧引用，不再产出）。 */
export interface ImQqCredentials {
  appId: string
  clientSecret: string
}

/** 连接状态。 */
export type ImConnectionState = 'connecting' | 'connected' | 'disconnected' | 'error'

/** 一条已建立的 IM 连接（助理页连接列表数据源）。 */
export interface ImConnection {
  channel: ImChannelId
  state: ImConnectionState
  /** 微信 accountId。 */
  accountId?: string
  /** 面向用户的提示。 */
  hint?: string
  /** 错误详情。 */
  error?: string
  /** 最后更新时间戳（ms）。 */
  updatedAt: number
}

/** 通道元信息（助理页卡片数据源）。 */
export interface ImChannelMeta {
  id: ImChannelId
  /** 卡片标题（如「微信」）。 */
  name: string
  /** 卡片副标题。 */
  desc: string
  /** 该通道的连接引导方式。 */
  connectMode: ImConnectMode
  /** external 模式：引导文案（如「请先安装 DSH 官方 QQ 机器人插件」）。 */
  externalHint?: string
}

/** 两个内置通道（助理页固定展示）。 */
export const IM_CHANNELS: ImChannelMeta[] = [
  { id: 'wechat', name: '微信', desc: 'iLink 扫码登录，仅私聊', connectMode: 'qr' },
  {
    id: 'qq',
    name: 'QQ',
    desc: 'QQ 机器人直连（填 AppID / AppSecret）',
    connectMode: 'qr',
    externalHint:
      '在 QQ 开放平台创建机器人拿 AppID / AppSecret，填到「数字员工 → IM 绑定 → QQ」；' +
      '若装了 @tencent-connect/dsh-qqbot，请先停用它（它会用自己的 agent 抢同一条消息）',
  },
]

// ---------------------------------------------------------------------------
// IM ↔ 数字员工桥接契约（S25：外部用户/会话 ↔ dasep 员工/团队）
// 定义在 common（纯类型 + 常量），实现分三层：
//   - 映射存储：dasep-storage im-bridge-store（dasep_im_user / dasep_im_binding，UUID 主键）
//   - 路由与装配：dasep-core src/im-bridge（路由纯函数 + createImBridge 装配器）
//   - 宿主注册：dasep-im 模块挂 ctx.dasepImApi；dasep-employee 模块挂 ctx.dasepEmployeeApi
//     + 在 apply 末尾装配桥接（两者共享装配器传入的同一 backendCtx 普通对象）
// ---------------------------------------------------------------------------

/** 统一入站消息（适配器归一后交给桥接；wechat/qq 各自 raw 保留在 raw 字段）。 */
export interface ImBridgeInboundMessage {
  /** 通道 id。 */
  channel: ImChannelId
  /** 会话类型：dm=私聊；group=群聊（微信群 / QQ 群 @）。 */
  chatType: 'dm' | 'group'
  /**
   * 会话外部键：dm = 对端用户 id（微信 from_user_id / QQ openid）；
   * group = 群标识（微信 room_id / QQ channel_id）。绑定表 external_key 据此匹配。
   */
  chatId: string
  /** 对端用户 id（dm 时与 chatId 相同；group 时是发言者 id）。 */
  fromUserId: string
  /** 文本内容（媒体消息由适配器降级为占位文本或空）。 */
  text: string
  /** 平台消息 id。 */
  messageId: string
  /** 适配器原始消息（诊断 / 审计用）。 */
  raw: Record<string, unknown>
}

/** 出站发送请求（桥接回发 / 宿主手发）。 */
export interface ImOutboundRequest {
  channel: ImChannelId
  chatType: 'dm' | 'group'
  /** 发送目标：dm = 对端用户 id；group = 群标识（微信 room_id / QQ channel_id）。 */
  to: string
  /** group 发消息需要的发言者/频道补充（QQ 群消息直接发事件 channel_id，无需 recipient）。 */
  recipientId?: string
  text: string
}

/** 桥接路由目标（dasep_im_binding.target_kind）。 */
export type ImBindingTargetKind = 'employee' | 'team'

/** 一条外部会话绑定（dasep_im_binding wire 形态）。 */
export interface ImBindingWire {
  id: string
  channel: ImChannelId
  /** 外部会话键：dm=对端用户 id；group=群标识。 */
  externalKey: string
  chatType: 'dm' | 'group'
  targetKind: ImBindingTargetKind
  /** 目标员工/团队 UUID。 */
  targetId: string
  /** 绑定创建人 dasep 用户 id（user:<uuid>；空=未关联真人）。 */
  userId: string | null
  createdAt: number
}

/** 外部真人身份（dasep_im_user wire 形态；dasep 侧 user:<uuid> 由桥接自动生成）。 */
export interface ImUserWire {
  id: string
  channel: ImChannelId
  /** 平台用户 id（微信 from_user_id / QQ openid）。 */
  platformUserId: string
  /** dasep 真人身份 user:<uuid>。 */
  dasepUserId: string
  /** 显示名（平台昵称或占位）。 */
  name: string
  createdAt: number
}

/** IM 私聊消息的上文（可选）：只用于审计留痕 / 显示名 / 剥路由前缀，不改变业务判定。 */
export interface ImChatSendContext {
  /** dasep 真人身份 user:<uuid>（由 dasep_im_user 映射得到）。 */
  userId?: string
  /** 平台昵称，用于 Lead dm 意图登记的发送者显示名。 */
  senderName?: string
  /** 渠道 id（qq / …），仅日志与审计留痕。 */
  channel?: string
  /** 剥掉 `@名字` 临时路由前缀后的正文，用于意图判定与任务标题；缺省 = message。 */
  intentText?: string
}

/** dasep-employee 模块经 ctx.dasepEmployeeApi 暴露给桥接的最小能力面。 */
export interface ImBridgeEmployeeApi {
  /** 员工单聊投喂（对齐 RPC employee/chatSend；返回会话 id）。
   *  2026-11-07 起与桌面单聊共用同一份意图分流 + 共享任务板；context 可选，
   *  老调用方只传两参仍然是合法实现（不破坏既有桥接模块）。 */
  chatSend(employeeId: string, message: string, context?: ImChatSendContext): Promise<{ sessionId: string; replyText?: string }>
  /** 团队聊天室发言（对齐 RPC employee/teamChatSend；真人身份 userId 走 dasep_im_user 映射）。 */
  teamChatSend(input: { teamId: string; senderId: string; senderName: string; content: string }): Promise<{ id: string }>
}

/** dasep-im 模块经 ctx.dasepImApi 暴露给桥接的最小能力面。 */
export interface ImBridgeTransportApi {
  /** 按通道回发一条消息（无连接 → false）。 */
  send(req: ImOutboundRequest): Promise<boolean>
  /** 已建立连接的账号 id 集合（回环保护：入站 from 属于自己账号 → 丢弃）。 */
  selfAccountIds(): string[]
}

