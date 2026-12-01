/**
 * 群聊正文里的推理块清理（2026-12-01）。
 *
 * 模型的 `<reasoning>…</reasoning>` 有两条合法出口：
 * 1. `employee-reply.ts#rawReasoning` —— 显式包成 `<reasoning>` 消息，前端「推理链路」折叠展示；
 * 2. 模型误把推理当成最终回答写进 `rawText` / `team_chat_say.content` —— 这是**泄漏**，
 *    不能作为群正文落库，更不能拿它刷新任务 SLA 心跳。
 *
 * 这里只做纯文本剥离，不碰聊天表、不碰配置；故意保留未闭合标签之前的内容（若有），
 * 因为「`<reasoning>思考…</reasoning>结论`」里的结论是人真正要看的。
 */

const REASONING_BLOCK_RE = /<reasoning>[\s\S]*?(?:<\/reasoning>|$)/gi
const STRAY_TAG_RE = /<\/?reasoning\s*>/gi

/** 去掉正文里的推理块；没有推理块时原样返回（trim 后）。 */
export function stripReasoningBlocks(text: string): string {
    if (typeof text !== 'string') return ''
    return text.replace(REASONING_BLOCK_RE, '').replace(STRAY_TAG_RE, '').trim()
}

/** 正文除了推理块之外是否还有人可读内容。纯推理 = false。 */
export function hasChatBody(text: string): boolean {
    return stripReasoningBlocks(text).length > 0
}
