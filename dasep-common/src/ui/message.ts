/**
 * UI 上抛统一契约（dasep 后端 → 桌面 UI）。
 *
 * ## 定位
 * 所有需要"往 UI 抛"的数据（命令拦截结果 / 待审数据 / 审批结果 / 平台通知 / 未来更多）
 * 统一成 {@link UiMessageDto}、经 `ctx.dasepUi.push()`（{@link UiMessageBridge}）发送，
 * UI 侧（自研 React，dasep-desktop）按 `kind` 渲染、按 `channel` 定位展示位置。
 *
 * ## 设计要点
 *  - **kind = 点分业务域**（如 `command.preference` / `approval.pending` / `notify.platform`），
 *    不再设单独 `type`（kind 已表达域 + 子类；与 ws 下行 type 统一）。
 *  - **channel** 控 UI 展示位：`chat`（聊天窗口系统消息气泡）/ `notification`（通知中心）/
 *    `inbox`（待办收件箱）/ `system`（系统状态）。
 *  - **发侧先落地**：`push` 当前发到进程内事件 {@link UI_MESSAGE_EVENT}（供订阅/日志），
 *    真实 UI 传输（本地 WS，接收端阶段）作为预留通道后续接线。
 */

/** UI 展示位置（channel）。 */
export const UI_CHANNELS = {
    /** 聊天窗口内的一条系统 / 命令消息气泡。 */
    chat: 'chat',
    /** 通知中心（平台通知、审批结果等主动提醒）。 */
    notification: 'notification',
    /** 待办收件箱（待审数据列表等）。 */
    inbox: 'inbox',
    /** 系统状态 / 诊断类（低打扰）。 */
    system: 'system',
} as const
export type UiChannel = (typeof UI_CHANNELS)[keyof typeof UI_CHANNELS] | (string & {})

/** UI 消息级别（level）。 */
export type UiLevel = 'info' | 'success' | 'warn' | 'error'

/** 已知 UI 上抛 kind（点分业务域）。后续新增业务往 UI 抛时追加。 */
export const UI_KIND = {
    /** 命令拦截结果（/preference 等 action 命令执行后的反馈）。 */
    COMMAND_PREFERENCE: 'command.preference',
    /** 待审数据下发（入待办收件箱）。 */
    APPROVAL_PENDING: 'approval.pending',
    /** 审批结果通知。 */
    APPROVAL_RESULT: 'approval.result',
    /** 平台级通知（会员快到期等）。 */
    PLATFORM_NOTICE: 'notify.platform',
    /** 断网（网络统一检测状态变化上抛）。 */
    NETWORK_OFFLINE: 'network.offline',
    /** 联网恢复（网络统一检测状态变化上抛）。 */
    NETWORK_ONLINE: 'network.online',
    /**
     * 云链接状态（连上 / 断开 SaaS 管控面，`channel: 'system'`）。
     *
     * 与 `network.*` **不是一回事**：那是网卡通不通，这是登录态 + 全局 HTTP 客户端是否就位
     * （判据见 `session/cloud-link.ts`）。单机未配 `saas.baseUrl` 时网络照样 online，
     * 但永远不会「连云」。
     */
    CLOUD_LINK: 'cloud.link',
    /** 内部 error（ErrorReporter 分级上抛，见 log/sanitize 脱敏）。 */
    SYSTEM_ERROR: 'system.error',
} as const
export type UiKind = (typeof UI_KIND)[keyof typeof UI_KIND] | (string & {})

/** 统一的 UI 上抛报文。 */
export interface UiMessageDto {
    /** 点分业务域（如 `command.preference`），UI 据此渲染。 */
    kind: UiKind
    /** 级别（可选，默认 info）。 */
    level?: UiLevel
    /** 标题（可选，如"会员即将到期"）。 */
    title?: string
    /** 展示文本（如"已添加偏好：中文"）。 */
    message?: string
    /** 结构化 payload（待审列表 / 通知详情等，结构由具体 kind 约束）。 */
    data?: unknown
    /** UI 展示位置（可选，默认按 kind 映射；显式指定优先）。 */
    channel?: UiChannel
    /** 事件时间（epoch ms）。 */
    ts?: number
}

/**
 * UI 上抛桥：插件调 `push(dto)` 把消息发到 UI 通道。
 * 由宿主装配挂 `ctx.dasepUi`；未装配（单机无 UI 桥）时消费方判空跳过。
 */
export interface UiMessageBridge {
    push(dto: UiMessageDto): void
}

/** 进程内 UI 上抛事件名：`ctx.dasepUi` 当前把消息 emit 到此（发侧），订阅方 / 后续真实传输接线。 */
export const UI_MESSAGE_EVENT = 'dasep/ui/message'
