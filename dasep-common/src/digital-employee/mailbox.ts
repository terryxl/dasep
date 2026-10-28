/**
 * 持久 mailbox 纯函数（S11）—— 不丢不重判定与入队校验（无 IO，可单测）。
 *
 * 语义对齐 DSH agent-team 0.1.7「持久 mailbox」：
 *   - queued 先落盘再投递（不丢：enqueue 事务返回前已持久）；
 *   - queued − delivered = 待重投（崩溃恢复：重启后 queued 重投，delivered 不重投）；
 *   - 投递幂等（不重：markDelivered 已 delivered 返回 false，调用方不再投）。
 * 限制照抄：maxPendingMessagesPerMember=64、maxMessageBytes=65536。
 */
import type { MailboxMessage, MailboxEnqueueInput, MailboxKind } from './types.ts'

/** 每收件方待投递上限（照抄 agent-team maxPendingMessagesPerMember=64） */
export const MAILBOX_MAX_PENDING = 64
/** 消息体字节上限（照抄 agent-team maxMessageBytes=65536） */
export const MAILBOX_MAX_BYTES = 65536

const KINDS: ReadonlySet<string> = new Set(['chat', 'task', 'notice'])

/** 崩溃恢复候选：queued 且未投递（= 待重投）。 */
export function selectUndelivered(messages: readonly MailboxMessage[]): MailboxMessage[] {
    return messages
        .filter((m) => m.state === 'queued')
        .sort((a, b) => a.createdAt - b.createdAt)
}

/** 某收件方最早的待投递消息（无 → undefined）。 */
export function nextPending(messages: readonly MailboxMessage[], mailbox: string): MailboxMessage | undefined {
    return selectUndelivered(messages).find((m) => m.mailbox === mailbox)
}

/** 某收件方待投递数（上限校验用）。 */
export function countPending(messages: readonly MailboxMessage[], mailbox: string): number {
    return messages.filter((m) => m.mailbox === mailbox && m.state === 'queued').length
}

/** 消息体字节数（UTF-8；与 SQLite TEXT 存储口径一致）。 */
export function payloadBytes(payload: string): number {
    return new TextEncoder().encode(payload).byteLength
}

/** 入队校验（错误带原因）：收/发非空、kind 枚举、payload JSON 可解析、字节≤65536。
 *  @returns 错误消息；校验通过返回 null */
export function validateEnqueue(input: MailboxEnqueueInput): string | null {
    if (input.mailbox.trim() === '') return 'mailbox（收件方）不能为空'
    if (input.sender.trim() === '') return 'sender（发件方）不能为空'
    if (input.kind !== undefined && !KINDS.has(input.kind)) {
        return `kind 必须为 ${[...KINDS].join(' / ')}`
    }
    if (payloadBytes(input.payload) > MAILBOX_MAX_BYTES) {
        return `消息体超过上限 ${MAILBOX_MAX_BYTES} 字节`
    }
    try {
        JSON.parse(input.payload)
    } catch {
        return 'payload 必须是合法 JSON'
    }
    return null
}

/** kind 归一（undefined → chat）。 */
export function normalizeMailboxKind(kind: MailboxKind | undefined): MailboxKind {
    return kind === undefined ? 'chat' : kind
}
