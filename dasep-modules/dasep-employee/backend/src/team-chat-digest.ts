/**
 * 群聊历史摘要服务（P0-2）——「滑动窗口原文 + 历史 LLM 摘要」投喂结构的组装器。
 *
 * ## 为什么（对照旧行为）
 * 旧 chatDigest = 最近 8 条 × 每条 200 字原文拼接：窗口**之外**的群聊历史完全不进提示词，
 * 模型只能看到最近片段。改造后：
 *   - 窗口 = 最近 8 条原文（对齐旧行为；单条 200 字截断不变）；
 *   - 窗口外历史 → LLM 摘要（按需生成 + 持久缓存，缓存按「已纳入摘要的最新消息 id」增量演进）；
 *   - summary.enabled=false → 完全等价旧行为（窗口原文拼接，无摘要段）。
 *
 * ## 配置消费（employeeModule.longConversation，双端独立，P0-1 已落配置面）
 *   - summary.enabled：总开关；关 → 旧行为（行为等价现状）。
 *   - summary.maxChars：摘要段渲染截断上限（默认 1200）。
 *   - dialog.slidingWindow.compactionThresholdRatio（默认 0.8）：摘要生成触发阈值 ——
 *     窗口外历史字符量 ≥ 该比例 × 窗口字符量 时，历史才值得一次 LLM 调用；否则历史量太小，
 *     原文直附（行为更接近现状、零模型成本）。
 *   - dialog.slidingWindow.retainRatio：本链路**不消费** —— 其语义是 DSH 压缩时保留原文尾部
 *     的比例（vendor compaction-basic 语义），群聊投喂的「窗口」= 固定 8 条原文，维度不同；
 *     消费点属单聊/主程序 DSH 会话层接线（下一步，含「是否覆盖 DSH 默认」的待确认决策）。
 *
 * ## 摘要生成与缓存（按需、可回退）
 *   - 摘要按团队一行持久缓存（dasep_team_digest；digest_until_id = 已摘要的最新历史消息 id）。
 *   - 投喂时：历史边界与缓存比对 → 命中直接用；新增历史 ≤ TEAM_DIGEST_RAW_APPEND_CHARS 字 →
 *     原文直附（零 LLM）；否则 LLM 合并（已有摘要 + 新增历史 → 新摘要，maxChars 截断）。
 *   - LLM 失败（未注入 / 超时 / 返回空）→ 回退「缓存摘要 + 新增原文直附」，投喂不丢、不阻断
 *     （与长期记忆蒸馏同一套 fail-open 口径）。
 *   - LLM 句柄 = getDistillLlm()（host 装配注入的 generateText 包装，与自动蒸馏同一条通道）。
 *
 * ## P0-2 接线点（P0-1 接口真实消费）
 *   - summarize(scope, messageIds) = P0-1 `IMemoryStore['summarize']` 的员工侧实现
 *     （source='summary' 的记忆条目），build() 在需要 LLM 合并时以它生成摘要 —— 群聊链路
 *     真实消费该扩展点（签名以 `IMemoryStore['summarize']` 标注，编译期即证明兼容）。
 *   - IDialogFlowPort.compact 在群聊链路无对应物：群聊消息不双写 DSH、没有可压缩的会话；
 *     消费点 = 单聊/主程序 DSH 会话层接线（下一步，待「是否覆盖 DSH 默认阈值」决策）。
 */
import { getDefaultLogger } from '@dasep-ai/common'
import type { IMemoryStore, LongConversationConfig, MemoryEntry, MemoryScope } from '@dasep-ai/common'
import type { ChatMessage, IChatMessageStore, ITeamDigestStore } from './domain/index.ts'
import { getDistillLlm, type DistillLlm } from './employee-memory-distill.ts'
import { getEmployeeModuleSettings } from './employee-settings-store.ts'

const log = () => getDefaultLogger('dasep-employee.team-digest')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/team-chat-digest.ts' }

/** 窗口条数（对齐旧 chatDigest 的 limit=8；「窗口」= 保留原文的最近消息数）。 */
export const TEAM_DIGEST_WINDOW_COUNT = 8
/** 窗口单条截断（对齐旧 slice(0, 200)）。 */
export const TEAM_DIGEST_WINDOW_LINE_CHARS = 200
/** 历史收集字符封顶：窗口外历史超过该量时仅取最近一段进摘要（防一次性拉全库/喂爆提示词）。 */
export const TEAM_DIGEST_HISTORY_CAP_CHARS = 4000
/** 新增历史 ≤ 该字数 → 原文直附（零 LLM）；超过才调用 LLM 合并（控成本）。 */
export const TEAM_DIGEST_RAW_APPEND_CHARS = 600
/** 摘要 LLM 调用超时（在线投喂路径，短于蒸馏的 90s；超时回退原文直附）。 */
export const TEAM_DIGEST_LLM_TIMEOUT_MS = 30_000
/**
 * 群消息投喂**同步等待摘要**的预算（2026-12-01 修正）。
 *
 * 背景：在线摘要 LLM 卡住时 30s 超时都不够（实测整条群消息 50s 才投进管家会话），
 * 真人这边看到的就是「发了消息半天没反应」。摘要只是提示词增强，不该卡住主链路：
 * 超时立即回退「缓存摘要 + 新增原文」，并**滚动缓存边界**，避免下一条消息再重试同一段历史。
 */
export const TEAM_DIGEST_FOREGROUND_BUDGET_MS = 3_000
/** 摘要 LLM maxTokens。 */
export const TEAM_DIGEST_LLM_MAX_TOKENS = 1024
/** 摘要记忆条目的段名（MemoryEntry.section）。 */
export const TEAM_DIGEST_MEMORY_SECTION = '群聊历史摘要'

/** 行渲染：HH:mm 发送者：文本（≤截断字数，超长加省略号；与旧 chatDigest 同款）。 */
function renderLine(m: ChatMessage, cap: number): string {
    const d = new Date(m.createdAt)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    const text = m.content.length > cap ? `${m.content.slice(0, cap)}…` : m.content
    return `${hh}:${mm} ${m.senderName}：${text}`
}

/** 清洗模型返回的摘要：去代码围栏 / 行尾空白；空 → ''。 */
function cleanDigest(raw: string): string {
    let t = raw.trim()
    t = t.replace(/^```(?:markdown|md)?\s*/i, '').replace(/```\s*$/i, '')
    return t
        .split('\n')
        .map((l) => l.trimEnd())
        .join('\n')
        .trim()
}

/** 摘要系统提示（真源；与长期记忆蒸馏同款「已有 + 新增合并」口径）。 */
const DIGEST_SYSTEM = [
    '你是团队群聊的历史摘要器。',
    '你会收到：①已有的群聊历史摘要（可为空）；②团队历史消息（从旧到新）。',
    '请输出合并后的更新摘要，覆盖：达成的决策与约定、进行中的任务与分工、用户/同事偏好、待办与阻塞点；丢弃寒暄、重复与噪声。',
    '输出为简洁中文 Markdown 无序列表，每条一行，以「- 」开头；不要标题、不要解释、不要代码围栏。',
    '若新增消息没有值得记录的新信息且已有摘要无需改动，就原样输出已有摘要。',
].join('\n')

/** 单条长消息摘要系统提示（P0-3b 长消息摘要兜底）：提炼要点，替代硬截断投喂。 */
const LONG_MESSAGE_SYSTEM = [
    '你是消息提炼器。',
    '你会收到一条较长的群聊消息（可能是粘贴的日志、长文、多段讨论）。',
    '请提炼为简洁中文要点（无序列表或短句），保留：关键事实与数字、决策与结论、请求与待办；丢弃客套与铺垫。',
    '若消息结构完整、无需提炼，原样输出即可。',
    '不要标题、不要代码围栏。',
].join('\n')

/**
 * 长消息摘要兜底（P0-3b）：单条消息超过 feedTruncateChars 时，由摘要 LLM 提炼要点
 * 替代硬截断投喂。与历史摘要同一条通道（getDistillLlm，host 装配注入的 generateText
 * 包装）；失败（未注入 / 超时 / 返回空）抛错，由调用方回落硬截断（fail-open，不阻断投喂）。
 * 触发线 = dialog.feedTruncateChars（调用方判定），输出上限 = summary.maxChars。
 */
export async function summarizeLongMessage(
    text: string,
    c: LongConversationConfig,
): Promise<string> {
    const llm = getDistillLlm()
    if (llm === null) throw new Error('摘要 LLM 未注入（host 未装配 generateText）')
    const out = await llm({
        system: LONG_MESSAGE_SYSTEM,
        prompt: `【长消息】\n${text}\n\n请输出要点：`,
        maxTokens: TEAM_DIGEST_LLM_MAX_TOKENS,
        timeoutMs: TEAM_DIGEST_LLM_TIMEOUT_MS,
    })
    const notes = cleanDigest(out)
    if (notes === '') throw new Error('长消息摘要 LLM 返回空')
    return notes.slice(0, c.summary.maxChars)
}

export interface TeamChatDigestService {
    /**
     * 组装「团队最近讨论」行块（历史摘要段 + 窗口原文段；关摘要 / 无历史 → 对齐旧行为）。
     * 失败 / 空 teamId → ''（调用方照旧投喂，不因摘要失败丢消息）。
     */
    build(teamId: string | undefined): Promise<string>
    /** P0-2 扩展点实现：把一段消息历史蒸馏为摘要记忆条目（build 内部消费；失败抛错由调用方回退）。 */
    summarize(scope: MemoryScope, messageIds: readonly string[]): Promise<MemoryEntry[]>
}

export function createTeamChatDigestService(deps: {
    chat: IChatMessageStore
    digest: ITeamDigestStore
    /** LLM 句柄（host 注入；与自动蒸馏同通道；未注入 → 摘要生成跳过，回退原文直附）。 */
    llm: () => DistillLlm | null
    /**
     * P0-5 计费归集（可选）：历史摘要 LLM 合并成功后回调，由调用方落 memory/summarize
     * 审计事件（复用 auditStore 通道；未注入 = 只摘要不记账）。
     */
    onBilling?: (b: { teamId: string; inputChars: number; outputChars: number }) => void
}): TeamChatDigestService {
    const cfg = (): LongConversationConfig => getEmployeeModuleSettings().longConversation

    /** 关摘要 / 降级路径的旧行为：最近 limit 条 × 200 字原文拼接。 */
    async function legacyDigest(teamId: string, limit: number): Promise<string> {
        const msgs = await deps.chat.listByTeam(teamId, { limit })
        return msgs.map((m) => renderLine(m, TEAM_DIGEST_WINDOW_LINE_CHARS)).join('\n')
    }

    /** 收集窗口之前的历史消息（before 游标分页，升序；字符封顶后丢弃更早部分）。 */
    async function collectHistory(teamId: string, beforeId: string, capChars: number): Promise<ChatMessage[]> {
        const out: ChatMessage[] = []
        let cursor: string | undefined = beforeId
        let chars = 0
        for (let page = 0; page < 40; page += 1) {
            const rows = await deps.chat.listByTeam(teamId, { before: cursor, limit: 200 })
            if (rows.length === 0) break
            for (const m of rows) {
                chars += m.content.length
                if (chars > capChars) return out
                out.push(m)
            }
            cursor = rows[0]!.id
        }
        return out
    }

    /** 收集缓存边界之后、窗口起点之前的「新增历史」（after 游标分页，升序）。 */
    async function collectAfter(teamId: string, afterId: string, untilTs: number, capChars: number): Promise<ChatMessage[]> {
        const out: ChatMessage[] = []
        let cursor: string | undefined = afterId
        let chars = 0
        for (let page = 0; page < 40; page += 1) {
            const rows = await deps.chat.listByTeam(teamId, { after: cursor, limit: 200 })
            if (rows.length === 0) break
            for (const m of rows) {
                if (m.createdAt >= untilTs) return out
                chars += m.content.length
                if (chars > capChars) return out
                out.push(m)
            }
            cursor = rows[rows.length - 1]!.id
        }
        return out
    }

    /** 组装分段行块（摘要段 / 更早消息段 / 窗口原文段）。 */
    function renderSections(
        summaryText: string,
        historyLines: readonly string[],
        windowMsgs: readonly ChatMessage[],
    ): string {
        const parts: string[] = []
        if (summaryText !== '') parts.push(`[历史摘要]\n${summaryText}`)
        if (historyLines.length > 0) parts.push(`[更早消息]\n${historyLines.join('\n')}`)
        if (windowMsgs.length > 0) {
            parts.push(`[最近消息]\n${windowMsgs.map((m) => renderLine(m, TEAM_DIGEST_WINDOW_LINE_CHARS)).join('\n')}`)
        }
        return parts.join('\n\n')
    }

    /** 增量摘要：缓存命中直接返回；新增小 → 原文直附；否则 LLM 合并并滚动缓存边界。 */
    async function digestForHistory(
        teamId: string,
        history: readonly ChatMessage[],
        windowStartTs: number,
        c: LongConversationConfig,
    ): Promise<string> {
        const newestHistory = history[history.length - 1]!
        const cached = await deps.digest.get(teamId)
        if (cached !== undefined && cached.digestUntilId === newestHistory.id) {
            // 边界未变：缓存已覆盖到最新一条历史 → 直接复用（窗口滑动不重复生成）。
            return cached.summary.slice(0, c.summary.maxChars)
        }
        // 需要重建 / 增量：已有缓存但边界前移 → 取「缓存之后、窗口之前」的新增历史。
        let base = ''
        let newMsgs: readonly ChatMessage[] = history
        if (cached !== undefined) {
            const coveredStillExists = (await deps.chat.getByIds(teamId, [cached.digestUntilId])).length > 0
            if (coveredStillExists) {
                base = cached.summary
                newMsgs = await collectAfter(teamId, cached.digestUntilId, windowStartTs, TEAM_DIGEST_HISTORY_CAP_CHARS)
            } else {
                base = '' // 覆盖消息被删 → 摘要残留已删内容，整体重来
            }
        }
        if (newMsgs.length === 0) {
            // 边界前移必有新增，理论不达；兜底滚动边界（用现有摘要）。
            const trimmed = base.slice(0, c.summary.maxChars)
            await deps.digest.upsert({ teamId, digestUntilId: newestHistory.id, summary: trimmed, updatedAt: Date.now() })
            return trimmed
        }
        const newChars = newMsgs.reduce((s, m) => s + m.content.length, 0)
        const appendRaw = (extra: readonly string[]): string =>
            [base, extra.join('\n')].filter((s) => s !== '').join('\n').slice(0, c.summary.maxChars)
        if (newChars <= TEAM_DIGEST_RAW_APPEND_CHARS) {
            // 新增量小：原文直附（零 LLM），只滚动缓存边界。
            const trimmed = appendRaw(newMsgs.map((m) => renderLine(m, TEAM_DIGEST_WINDOW_LINE_CHARS)))
            await deps.digest.upsert({ teamId, digestUntilId: newestHistory.id, summary: trimmed, updatedAt: Date.now() })
            return trimmed
        }
        // 新增量达标：LLM 合并（IMemoryStore.summarize 的员工侧实现）。
        // 只同步等 TEAM_DIGEST_FOREGROUND_BUDGET_MS：摘要是增强项，绝不能把真人消息
        // 堵在群聊门外。底层 LLM 调用继续自生自灭（自带 30s timeout），失败/超时都
        // 走同一条「缓存 + 原文」兜底，并且**必须滚动边界**（旧代码失败不 upsert，
        // 导致每来一条消息都重跑这段超长摘要 → 每次都卡 50s）。
        const rollback = (): string => appendRaw(newMsgs.map((m) => renderLine(m, TEAM_DIGEST_WINDOW_LINE_CHARS)))
        try {
            const entries = await summarizeWithForegroundBudget(teamId, newMsgs.map((m) => m.id))
            const trimmed = (entries.length > 0 ? entries[0]!.content : '').slice(0, c.summary.maxChars)
            await deps.digest.upsert({ teamId, digestUntilId: newestHistory.id, summary: trimmed, updatedAt: Date.now() })
            return trimmed
        } catch (err) {
            // fail-open：LLM 不可用 / 超时 / 返回空 → 缓存摘要 + 新增原文直附，投喂不丢。
            log().warn('群聊历史摘要 LLM 生成失败（回退缓存摘要+新增原文直附）', {
                where: `${WHERE.file}#digestForHistory`,
                fields: { teamId, error: String(err) },
            })
            const trimmed = rollback()
            await deps.digest.upsert({ teamId, digestUntilId: newestHistory.id, summary: trimmed, updatedAt: Date.now() }).catch((upsertErr) => {
                log().warn('群聊历史摘要兜底缓存写入失败（本轮仍按原文投喂）', {
                    where: `${WHERE.file}#digestForHistory.fallbackUpsert`,
                    fields: { teamId, error: String(upsertErr) },
                })
            })
            return trimmed
        }
    }

    /** summarize 内部实现 —— 以 P0-1 `IMemoryStore['summarize']` 签名标注，编译期证明接线兼容。 */
    const summarizeImpl: IMemoryStore['summarize'] = async (scope, messageIds) => {
        const teamId = scope.teamId
        if (typeof teamId !== 'string' || teamId === '') throw new Error('摘要作用域缺少 teamId')
        const llm = deps.llm()
        if (llm === null) throw new Error('摘要 LLM 未注入（host 未装配 generateText）')
        const msgs = await deps.chat.getByIds(teamId, messageIds)
        if (msgs.length === 0) throw new Error('摘要消息为空（可能已被删除）')
        const c = cfg()
        const existing = (await deps.digest.get(teamId))?.summary ?? ''
        const prompt = [
            '【已有群聊历史摘要】',
            existing === '' ? '（无）' : existing.slice(0, c.summary.maxChars),
            '',
            '【新增团队历史消息（从旧到新）】',
            msgs.map((m) => renderLine(m, TEAM_DIGEST_WINDOW_LINE_CHARS * 4)).join('\n'),
            '',
            '请输出合并后的历史摘要（仅无序列表）：',
        ].join('\n')
        const out = await llm({
            system: DIGEST_SYSTEM,
            prompt,
            maxTokens: TEAM_DIGEST_LLM_MAX_TOKENS,
            timeoutMs: TEAM_DIGEST_LLM_TIMEOUT_MS,
        })
        const notes = cleanDigest(out)
        if (notes === '') throw new Error('摘要 LLM 返回空')
        // P0-5：历史摘要 LLM 成本落 memory/summarize（估算口径；未注入 onBilling 则只摘要不记账）。
        if (typeof deps.onBilling === 'function') {
            deps.onBilling({ teamId, inputChars: DIGEST_SYSTEM.length + prompt.length, outputChars: notes.length })
        }
        return [
            {
                scope,
                section: TEAM_DIGEST_MEMORY_SECTION,
                content: notes.slice(0, c.summary.maxChars),
                source: 'summary',
                updatedAt: new Date().toISOString(),
            },
        ]
    }

    /** 前台摘要等待预算：到点就回退，底层 LLM 继续跑完但不再阻塞群消息派发。 */
    function summarizeWithForegroundBudget(teamId: string, messageIds: string[]): Promise<Awaited<ReturnType<typeof summarizeImpl>>> {
        const work = summarizeImpl({ level: 'team', teamId }, messageIds)
        // 超时后 work 才 reject 时不能变成 unhandled rejection（底层 llm 仍有自己的 30s 超时）。
        void work.catch(() => [])
        let timer: ReturnType<typeof setTimeout> | undefined
        const budget = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`群聊摘要前台等待超过 ${TEAM_DIGEST_FOREGROUND_BUDGET_MS}ms`)), TEAM_DIGEST_FOREGROUND_BUDGET_MS)
        })
        return Promise.race([work, budget]).finally(() => {
            if (timer !== undefined) clearTimeout(timer)
        })
    }

    /** 主组装：关摘要 → 旧行为；开摘要 → 窗口原文 +（触发时）历史摘要。 */
    async function buildWindowed(teamId: string, c: LongConversationConfig): Promise<string> {
        const windowMsgs = await deps.chat.listByTeam(teamId, { limit: TEAM_DIGEST_WINDOW_COUNT })
        if (windowMsgs.length === 0) return ''
        const windowStartTs = windowMsgs[0]!.createdAt
        const history = await collectHistory(teamId, windowMsgs[0]!.id, TEAM_DIGEST_HISTORY_CAP_CHARS)
        if (history.length === 0) {
            // 没有超窗历史：纯窗口原文（摘要段为空，与旧行为同构）。
            return renderSections('', [], windowMsgs)
        }
        const historyChars = history.reduce((s, m) => s + m.content.length, 0)
        const windowChars = windowMsgs.reduce(
            (s, m) => s + Math.min(m.content.length, TEAM_DIGEST_WINDOW_LINE_CHARS),
            0,
        )
        const triggerChars = c.dialog.slidingWindow.compactionThresholdRatio * Math.max(windowChars, 1)
        if (historyChars < triggerChars) {
            // 历史量小（未达触发阈值）：原文直附（行为更接近现状、零模型成本）。
            return renderSections('', history.map((m) => renderLine(m, TEAM_DIGEST_WINDOW_LINE_CHARS)), windowMsgs)
        }
        const summaryText = await digestForHistory(teamId, history, windowStartTs, c)
        return renderSections(summaryText, [], windowMsgs)
    }

    return {
        async build(teamId) {
            if (typeof teamId !== 'string' || teamId === '') return ''
            try {
                const c = cfg()
                if (!c.summary.enabled) return legacyDigest(teamId, TEAM_DIGEST_WINDOW_COUNT)
                return await buildWindowed(teamId, c)
            } catch (err) {
                // 摘要组装失败不影响投喂（群消息读不到就退化成「无前文」，与旧行为同口径）。
                log().warn('团队讨论摘要组装失败（投递照旧，退化为无前文）', {
                    where: `${WHERE.file}#build`,
                    teamId,
                    error: String(err),
                })
                return ''
            }
        },
        summarize: summarizeImpl,
    }
}
