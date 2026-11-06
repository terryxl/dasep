/**
 * 群聊 Agent 状态标记（纯函数编解码，与 UI 解耦）。
 *
 * ## 为什么需要
 * 数字员工群聊时间线落 SQLite（`dasep_chat_message`）纯文本，没有独立的「系统事件」列。
 * 但模型调用链的终态需要在群里可见（用户口径：错误 / 停止 / 截断 / 压缩 100% 呈现）：
 * 后端把 DSH 会话的 `turn/end` reason、compact-checkpoint 等事件转成**一条标记消息**写进
 * 聊天室，前端解析后渲染成居中状态行（不进气泡、不进多选）。
 *
 * ## 编码格式（后端写入 / 前端解析 / 多选删除三处依赖，改之前先想清楚）
 *
 *     <agent-status>{"kind":"reply-error","message":"模型限流（429）…"}</agent-status>
 *
 * - 外层标签与 `<reasoning>`（推理过程原文）同款思路：纯文本列 + 标签识别，零 schema 变更；
 * - 内层 JSON：`kind` 驱动图标/配色，`message` 为已组装好的可读文案（前端不再二次拼接）；
 * - 解析失败（历史脏数据 / 手改库）一律当普通消息回落渲染，绝不抛。
 */

/** 标记种类（驱动前端图标与配色；新增种类必须同步前端渲染分支）。 */
export type AgentStatusKind =
    /** 上下文已压缩（compact-checkpoint 的可见投影；不显示用量数字）。 */
    | 'compacted'
    /** 本轮回复失败（turn/end reason.kind === 'error'，含限流重试耗尽）。 */
    | 'reply-error'
    /** 本轮回复被停止（turn/end reason.kind === 'aborted'）。 */
    | 'reply-stopped'
    /** 本轮回复被截断（turn/end reason.kind === 'max-tokens'）。 */
    | 'reply-truncated'

/** 一条标记的载荷。 */
export interface AgentStatusMarker {
    readonly kind: AgentStatusKind
    /** 可读文案（后端组装完成；compacted/reply-stopped 可省略走前端默认文案）。 */
    readonly message?: string
}

/** 外层标签（与 `<reasoning>` 同款约定：全匹配才识别，避免误伤正文里偶然出现的同名词）。 */
export const AGENT_STATUS_TAG = 'agent-status'

const AGENT_STATUS_RE = /^<agent-status>([\s\S]*?)<\/agent-status>$/

/**
 * 编码为聊天室消息正文。消息长度上限与聊天室一致（默认 2000），这里不做截断 ——
 * 上游（后端落库前）负责把 message 控制在限内。
 */
export function encodeAgentStatus(marker: AgentStatusMarker): string {
    const payload: Record<string, string> = { kind: marker.kind }
    if (marker.message !== undefined && marker.message !== '') payload.message = marker.message
    return `<${AGENT_STATUS_TAG}>${JSON.stringify(payload)}</${AGENT_STATUS_TAG}>`
}

/**
 * 解析消息正文里的标记；不是标记（或载荷坏了）返回 null。
 * 纯函数、不抛：坏 JSON / 未知 kind 都按「不是标记」处理，正文原样回落普通渲染。
 */
export function parseAgentStatus(content: string): AgentStatusMarker | null {
    if (typeof content !== 'string' || content.length > 40 + 2048) return null
    const m = AGENT_STATUS_RE.exec(content.trim())
    if (m === null) return null
    try {
        const raw: unknown = JSON.parse(m[1] ?? '')
        if (typeof raw !== 'object' || raw === null) return null
        const kind = (raw as { kind?: unknown }).kind
        if (kind !== 'compacted' && kind !== 'reply-error' && kind !== 'reply-stopped' && kind !== 'reply-truncated') {
            return null
        }
        const message = (raw as { message?: unknown }).message
        return {
            kind,
            message: typeof message === 'string' && message !== '' ? message : undefined,
        }
    } catch {
        return null
    }
}

/** 快速判别（多选预筛等热路径用；等价于 parseAgentStatus(x) !== null 但零分配）。 */
export function isAgentStatusMessage(content: string): boolean {
    if (typeof content !== 'string') return false
    const t = content.trim()
    return t.startsWith(`<${AGENT_STATUS_TAG}>`) && t.endsWith(`</${AGENT_STATUS_TAG}>`)
}
