/**
 * IM ↔ 数字员工桥接（S25）—— 路由纯函数。
 *
 * 职责：把适配器归一后的入站消息（ImBridgeInboundMessage）映射到 dasep 目标
 * （员工 UUID / 团队 UUID / 无绑定），并决定回发目标。不碰存储与传输（由
 * createImBridge 装配器组合 DAO + 传输 API）。
 *
 * 路由规则（对外部用户 / 外部群）：
 *   - dm 私聊：externalKey = fromUserId → binding.targetKind=employee → 员工单聊；
 *   - group 群聊：externalKey = chatId（微信 room_id / QQ channel_id）→
 *     binding.targetKind=team → 团队聊天室（发言人身份走 dasep_im_user 映射）；
 *   - 无绑定：不路由到任何目标——返回 guidance（装配器回引导文案，防未授权调用）。
 * 回环保护：入站 fromUserId / chatId 属于本 bot 自己的账号（微信 ilink_bot_id /
 * QQ appId）→ 直接丢弃（机器人互聊死循环防护，参照 OpenClaw 循环保护）。
 */
import type { ImBindingWire, ImBridgeInboundMessage } from '@dasep-ai/common'

/** 路由判定结果。 */
export type ImRouteDecision =
    | { kind: 'drop' }                                             // 回环/自己账号 → 静默丢弃
    | { kind: 'employee'; employeeId: string; externalKey: string; chatType: 'dm' }  // 私聊 → 员工单聊
    | { kind: 'team'; teamId: string; externalKey: string; chatType: 'group' }       // 群聊 → 团队聊天室
    | { kind: 'guidance'; externalKey: string; chatType: 'dm' | 'group'; reason: 'no-binding' }

/** 回环判定：入站消息是否来自本 bot 自己的账号（channel 无关，仅比对 id）。 */
export function isSelfAccount(msg: ImBridgeInboundMessage, selfAccountIds: readonly string[]): boolean {
    if (selfAccountIds.length === 0) return false
    return selfAccountIds.includes(msg.fromUserId) || selfAccountIds.includes(msg.chatId)
}

/**
 * 路由一条入站消息。
 * @param msg - 归一入站消息。
 * @param binding - 该会话键的绑定（无 → 无绑定路径）。
 * @param selfAccountIds - 本 bot 账号 id 集合（回环保护）。
 */
export function routeImMessage(
    msg: ImBridgeInboundMessage,
    binding: ImBindingWire | undefined,
    selfAccountIds: readonly string[],
): ImRouteDecision {
    if (isSelfAccount(msg, selfAccountIds)) return { kind: 'drop' }
    const externalKey = msg.chatType === 'group' ? msg.chatId : msg.fromUserId
    if (binding === undefined) return { kind: 'guidance', externalKey, chatType: msg.chatType, reason: 'no-binding' }
    if (binding.targetKind === 'employee' && msg.chatType === 'dm') {
        return { kind: 'employee', employeeId: binding.targetId, externalKey, chatType: 'dm' }
    }
    if (binding.targetKind === 'team' && msg.chatType === 'group') {
        return { kind: 'team', teamId: binding.targetId, externalKey, chatType: 'group' }
    }
    // 绑定类型与会话形态不匹配（如 dm 绑到团队 / group 绑到员工）→ 回落引导。
    return { kind: 'guidance', externalKey, chatType: msg.chatType, reason: 'no-binding' }
}

/** 无绑定引导文案（面向外部用户）。 */
export function guidanceText(channel: string, chatType: 'dm' | 'group'): string {
    void channel
    if (chatType === 'group') return '我还没有加入这个群，请先在 dasep 桌面端「助理」页把本群绑定到一个数字员工团队。'
    return '我是 dasep 数字员工团队的接入机器人。请先在 dasep 桌面端「助理」页把我绑定到一个数字员工或团队，之后就可以直接对话。'
}
