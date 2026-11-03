/**
 * P1-2b：员工单聊「会话重建」真摘要交接（2026-11-03）—— 旧会话档案消息 → LLM 中文摘要。
 *
 * ## 为什么单独成文件
 * `employee-session-service.ts` 的 `buildChatHandover` 是纯锚点（你是谁/触发原因/近期任务/
 * 请这样继续/工作目录），不读旧消息。本模块把「读旧会话档案 + 调摘要 LLM」这步拆出来：
 *   - 开关 `session.rebuildSummaryEnabled`（默认 false）关着时，重建链路根本不进这里，
 *     行为与 P1-2 前完全一致（纯锚点交接）；
 *   - 开着时：按**旧 sessionId** 从 `dasep_session_message`（P1-0 双写镜像，删除联动才清）
 *     读出时间序消息 → `getDistillLlm()`（host 装配的 generateText 包装，与群聊历史摘要 /
 *     长期记忆蒸馏同一条通道）生成中文交接摘要。
 *
 * ## 失败口径（fail-open，与群聊摘要 / 蒸馏同款）
 * LLM 未注入（host 未装配 generateText）/ 调用超时 / 返回空 / 读消息失败 → 一律返回 null，
 * 由调用方回退纯锚点交接。摘要只是增强项，**绝不阻断会话重建**。
 *
 * ## 计费（可选）
 * LLM 无 usage，按 system+prompt / 摘要文本字符数估算，经 `onBilling` 回调由装配方落
 * `memory/summarize`（kind='rebuild-handover'）审计事件；未注入回调 = 只摘要不记账。
 */
import { getDefaultLogger } from '@dasep-ai/common'
import { getDistillLlm } from './employee-memory-distill.ts'
import { TEAM_DIGEST_LLM_MAX_TOKENS, TEAM_DIGEST_LLM_TIMEOUT_MS } from './team-chat-digest.ts'
import type { SessionMessageRow } from './db/session-message-store.ts'

const log = () => getDefaultLogger('dasep-employee.handover-summary')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/session-handover-summary.ts' }

/** 喂给 LLM 的旧消息总字符预算：超出后只保留最近一段（防超长会话一次喂爆提示词）。 */
const HANDOVER_INPUT_CHAR_CAP = 12_000
/** 单条消息渲染截断（一条超长工具输出/粘贴不能撑爆提示词）。 */
const HANDOVER_LINE_CHARS = 500
/** 向后翻页上限（防极端长会话无限分页；每页 200 条 → 最多回溯 2000 条）。 */
const HANDOVER_MAX_PAGES = 10
/** 单页拉取条数（对齐 SessionMessageStore 的 MAX_LIMIT）。 */
const HANDOVER_PAGE_LIMIT = 200

/** 摘要系统提示词（真源）。 */
const HANDOVER_SYSTEM = [
    '你是员工会话交接摘要器。',
    '你会收到员工旧主线会话的历史消息（按时间从旧到新；user = 真人/外部投喂进来的消息，assistant = 员工本人的回复）。',
    '请输出这段旧会话的交接摘要，让重开后的新会话能快速接上上下文，必须覆盖：',
    '- 这段时间在做什么（目标/主题）；',
    '- 已达成的决策、约定与结论；',
    '- 进行中的事情、当前进度与下一步打算；',
    '- 待办、阻塞点与需要人注意的事项；',
    '- 重要的文件路径、数字、命名等硬事实。',
    '丢弃寒暄、重复与噪声；不要逐句复述对话。',
    '输出为简洁中文 Markdown 无序列表，每条一行、以「- 」开头；不要标题、不要解释、不要代码围栏。',
].join('\n')

/** 把一条镜像行渲染成提示词里的一行（role 归一为中文发件人；超长截断）。 */
function renderLine(m: SessionMessageRow): string {
    const who = m.role === 'assistant' ? '员工' : m.role === 'user' ? '用户' : m.role
    const text = m.content.length > HANDOVER_LINE_CHARS ? `${m.content.slice(0, HANDOVER_LINE_CHARS)}…` : m.content
    return `${who}：${text}`
}

/** 清洗模型返回：去代码围栏 / 行尾空白；空 → ''（与群聊摘要同款）。 */
function cleanSummary(raw: string): string {
    let t = raw.trim()
    t = t.replace(/^```(?:markdown|md)?\s*/i, '').replace(/```\s*$/i, '')
    return t
        .split('\n')
        .map((l) => l.trimEnd())
        .join('\n')
        .trim()
}

/** 读旧会话消息所需的窄面（只依赖 listBySession，按 sessionId 直读档案）。 */
export interface HandoverSummaryMessageSource {
    listBySession: (
        sessionId: string,
        opts?: { before?: string; after?: string; limit?: number },
    ) => Promise<SessionMessageRow[]>
}

/**
 * 生成重建交接摘要。任何失败返回 null（调用方回退锚点）。
 *
 * @param maxChars 摘要输出字符预算（来自配置 `session.rebuildSummaryMaxChars`）：模型返回截断到该长度。
 */
export async function generateRebuildHandoverSummary(args: {
    previousSessionId: string
    source: HandoverSummaryMessageSource
    maxChars: number
    /** 计费回调（可选）：LLM 成功后按字符估算上报（input=system+prompt，output=摘要文本）。 */
    onBilling?: (b: { inputChars: number; outputChars: number }) => void
}): Promise<string | null> {
    try {
        const llm = getDistillLlm()
        if (llm === null) return null
        // 收集旧会话消息：先取最近一页，再用 before 游标向前翻（越翻越早）；
        // 页序「新页在前」，最后 reverse 展平成整体时间正序。字符预算超了就停（保留最近上下文）。
        const pages: SessionMessageRow[][] = []
        let cursor: string | undefined
        let chars = 0
        for (let page = 0; page < HANDOVER_MAX_PAGES; page += 1) {
            const rows =
                cursor === undefined
                    ? await args.source.listBySession(args.previousSessionId, { limit: HANDOVER_PAGE_LIMIT })
                    : await args.source.listBySession(args.previousSessionId, { before: cursor, limit: HANDOVER_PAGE_LIMIT })
            if (rows.length === 0) break
            pages.push(rows)
            chars += rows.reduce((sum, m) => sum + m.content.length, 0)
            if (rows.length < HANDOVER_PAGE_LIMIT || chars > HANDOVER_INPUT_CHAR_CAP) break
            cursor = rows[0]!.id
        }
        if (pages.length === 0) return null
        const timeline = pages.reverse().flat()
        if (timeline.length === 0) return null
        const prompt = [
            '【旧会话历史消息（从旧到新）】',
            timeline.map(renderLine).join('\n').slice(0, HANDOVER_INPUT_CHAR_CAP),
            '',
            '请输出交接摘要（仅无序列表）：',
        ].join('\n')
        const out = await llm({
            system: HANDOVER_SYSTEM,
            prompt,
            maxTokens: TEAM_DIGEST_LLM_MAX_TOKENS,
            timeoutMs: TEAM_DIGEST_LLM_TIMEOUT_MS,
        })
        const notes = cleanSummary(out)
        if (notes === '') return null
        const budget = Math.max(200, Math.round(args.maxChars))
        const trimmed = notes.slice(0, budget)
        if (typeof args.onBilling === 'function') {
            args.onBilling({ inputChars: HANDOVER_SYSTEM.length + prompt.length, outputChars: trimmed.length })
        }
        log().info('重建交接摘要已生成', {
            where: `${WHERE.file}#generateRebuildHandoverSummary`,
            fields: { previousSessionId: args.previousSessionId, messages: timeline.length, chars: trimmed.length },
        })
        return trimmed
    } catch (err) {
        // fail-open：摘要失败只回退锚点，绝不阻断会话重建。
        log().warn('重建交接摘要生成失败（回退纯锚点交接）', {
            where: `${WHERE.file}#generateRebuildHandoverSummary`,
            fields: { previousSessionId: args.previousSessionId, error: String(err) },
        })
        return null
    }
}
