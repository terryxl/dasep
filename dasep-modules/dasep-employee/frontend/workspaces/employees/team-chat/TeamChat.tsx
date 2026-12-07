/**
 * TeamChat —— 群聊聊天室组件（S18，dasep-employee 模块内）。
 *
 * 可复用：壳 / 模块 / 插件经 props 注入 transport（RPC 通道）与 sender（当前发送者），
 * 组件只做 消息时间线 + 游标加载更早 + 发送 + 自动滚底 + 错误呈现。
 * 不绑定任何具体渠道（员工/真人同用；员工侧「拉取参与」归 S19+）。
 *
 * 版式与单聊 EmployeeChatMessages **完全一致**（2026-10-30 二次对齐）：
 *  - 直接复用 chat-messages.module.scss 的同一套类（.aiRow/.aiHead/.aiName/...），
 *    保证字号、基线、@ 悬浮、按钮显隐与员工聊天**逐像素同源**，不再各写一份漂移；
 *  - 左侧非真人（数字员工）消息：头像（点击=@）+ 名字头行（hover 后按钮：
 *    复制 / 引用回复 / 复制元数据 / 设置（跳员工编辑页）/ 删除，都带 tip；
 *    2026-11-08 与单聊同步，2026-11-09 群聊在删除前补「设置」）
 *    + 名字下描述副标题（岗位/角色）+ **无边框无背景**的正文（2026-10-30 去气泡）；
 *  - 左侧真人消息：同布局但不带 @ / 按钮 / 描述（名字不可点）；
 *  - 自己消息 = 右侧气泡 + 时间（与员工单聊的用户消息同款）；
 *  - 「回到底部」浮动圆钮：滚离底部 > 24px 出现，照抄壳 ChatHistory 口径。
 *
 * 引用回复：与员工单聊同一条链路 —— 点「引用回复」把该消息挂到输入盒上沿的引用条
 * （ChatComposer quote 属性），发送时 `encodeQuotes` 拼进正文；显示侧 `splitQuotes`
 * 把带引用的历史消息拆成「摘录行 + 正文」，气泡/正文里不露标签原文。
 * （群聊消息没有 seq/messageId 跳转通路，引用条只可移除、不可点回原消息。）
 *
 * ⚠️ 群聊消息**纯文本**：不套「思考执行中…」流式瞬态（那是 DSH 会话的流式能力，群聊消息落 SQLite）；
 * 但**唤醒占位**照出（2026-10-31）：群里 @/喊了某员工（或无 @ 投 Lead）→ 消息落库投喂后，
 * 该员工在时间线上「最后一条真人消息之后还没有发言」期间，聊天底部显示其头像+名字+
 * 「准备中…」占位行。
 * 快速识别（2026-11-08 用户口径）：占位**不等后端运行登记** —— 发送瞬间就用本地成员表
 * 做同样的点名预测（显式 @ > 句首昵称/名字 > 引用），先立即把头像+名字画出来（带渐入），
 * 后端 running 登记到位后无缝接管；无本地命中（如投 Lead）才等登记，不瞎猜。
 * 显隐节奏（2026-11-08）：员工回复落地后占位先保留（收尾），等内容全部渲染完 + 视口贴底
 * 再消失 —— 不再「回复一到占位瞬间蒸发」。
 *
 * 附件：与单聊同一条暂存通路（useChatAttachments 按群聊分桶 + ComposerAttachments 横条）。
 * ⚠️ 群聊消息落 SQLite 纯文本（无 DSH 会话上传通路），发送时附件转「📎 名称 (大小)」
 * 文本行并入 content；等后端开附件列后可升级为真文件传输。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChainLog, ComposerAttachments, ICONS, MarkdownTaskLinkContext, MarkdownText, McpUiRenderer, useAutoScrollbar, useChatAttachments, addDraftAttachments, UserQuestionLayer, ApprovalAskLayer, setUserQuestionWorking, SplitLayout, splitCss, useSplitWorkspace, ChatPaneIconSplit, type ChainEntry, type SplitWorkspaceApi, type SplitTarget } from '@dasep-ai/component'
import { encodeQuotes, splitQuotes, parseAgentStatus, type QuoteInfo, type QuoteRef, type AgentStatusMarker } from '@dasep-ai/common'
import type { TeamChatChainMessageWire, TeamChatChainWire, TeamChatRunningWire, TeamTaskWire } from '../services/employee.rpc'
import { useTeamChat, type TeamChatTransport, type TeamChatSender, type TeamChatMessage } from './useTeamChat'
import { useTeamTaskCards } from './useTeamTaskCards'
import { ChatComposer, type ComposerQuoteItem } from '../ChatComposer'
import { useEmployeeComposerDraft } from '../composerDraft'
import { encodeTaskRefs, taskRefsInText } from '../taskRef'
import { avatarById, employeeAvatar } from '../market/employeeAvatars'
import { employeeDisplayName, extractUnavailableOriginal, isSystemMessage, UNAVAILABLE_RECEIPT_MARK, useLeadProxyEnabled } from '../shared'
import { classifyIntent, isStatusQuery } from '@domain/index'
import { COPY_METADATA_TIP, writeClipboard } from '../lib/messageMetadata'
import styles from './team-chat.module.scss'
import shared from '../employees.module.scss'
import msg from '../chat-messages.module.scss'

/**
 * 多选 checkbox（纯外观；对齐主程序 MessageSelectCheckbox —— 16px 方框 + 内联 SVG 勾）。
 * 与单聊 EmployeeChatMessages 的 SelBox 同款（模块自包含：两处各持一份小组件，不为此跨文件加导出）。
 */
function SelBox({ on }: { on: boolean }) {
    return (
        <span className={on ? `${msg.selBox} ${msg.selBoxOn}` : msg.selBox} aria-hidden="true">
            {on ? (
                <svg viewBox="0 0 12 12" width="10" height="10">
                    <path
                        d="M2.5 6.5 5 9l4.5-5.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                </svg>
            ) : null}
        </span>
    )
}

/**
 * 收集一条群聊消息所在「整轮」的条目 id（多选模式自动预选，2026-11-01）。
 * 群聊没有 DSH 工具调用，但一条真人消息可能触发多条员工回复（@ 多人 / 任务播报 /
 * 推理过程等）：一轮 = 一条真人消息 + 其后全部员工消息（直到下一条真人消息）。
 * 员工消息点击时向前回溯到最近的真人消息再整轮收 —— 与单聊「删就删整轮」同口径。
 */
function collectTurnIds(
    messages: ReadonlyArray<{ id: string; senderKind: 'employee' | 'human' }>,
    clickedId: string,
): string[] {
    const idx = messages.findIndex((m) => m.id === clickedId)
    if (idx < 0) return [clickedId]
    let start = idx
    if (messages[idx]!.senderKind !== 'human') {
        for (let i = idx; i >= 0; i--) {
            if (messages[i]!.senderKind === 'human') {
                start = i
                break
            }
        }
    }
    const ids: string[] = []
    for (let i = start; i < messages.length; i++) {
        const m = messages[i]!
        if (i > start && m.senderKind === 'human') break
        ids.push(m.id)
    }
    return ids
}

/** 附件大小的人类可读形态（B/KB/MB）。 */
function fmtSize(n: number): string {
    if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`
    if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`
    return `${n}B`
}

/**
 * 推理过程消息的包裹标记（后端把 reasoning 聚合成 `<reasoning>…</reasoning>` 单独一条写群聊）。
 * 2026-11-04 口径：推理**不进对话时间线**（客户不该看到思考过程），只在「推理链路」tab 聚合展示；
 * 多选删除时同样不可见、不参与整轮预选（避免看不见的消息被顺手删掉，链路记录凭空丢历史）。
 */
const REASONING_RE = /^<reasoning>([\s\S]*?)<\/reasoning>$/

/**
 * Agent 终态（失败/停止/截断）在群聊里的呈现。
 *
 * 2026-11-26 改版：以前渲染成居中状态行，用户反馈「错误信息单独悬在时间线中间，
 * 不像这个员工的回复」。现在改成**回复位卡片**：左侧头像 + 名字 + 错误条，
 * 看起来就是「管家这条回复没成功」，而不是一条与对话割裂的系统提示。
 * 正文只显示 marker.message（已含「回复失败：…」），不再重复一遍名字。
 */
function AgentStatusRow({
    marker,
    name,
    avatarId,
    time,
    selected,
    selMode,
    onToggleSel,
}: {
    marker: AgentStatusMarker
    name: string
    avatarId: string | null
    time: number
    selected: boolean
    selMode: boolean
    onToggleSel: () => void
}) {
    const fallback =
        marker.kind === 'reply-stopped' ? '回复中断' : marker.kind === 'reply-truncated' ? '回复被截断' : '回复失败'
    const text = marker.message ?? fallback
    return (
        <div
            className={msg.aiRow}
            title={timeLabel(time)}
            onClick={selMode ? onToggleSel : undefined}
            style={selMode ? { cursor: 'pointer' } : undefined}
        >
            {selMode && <SelBox on={selected} />}
            <span className={msg.aiAvatar}>
                <SenderAvatar avatarId={avatarId} name={name} />
            </span>
            <div className={msg.aiMain}>
                <div className={msg.aiHead}>
                    <span className={msg.aiName}>{name}</span>
                    <span className={msg.aiTime}>{timeLabel(time)}</span>
                </div>
                {/* 与主程序 ChatHistory.noReplyTip 同款：小图标 + 灰色终态说明，
                    图标和文字同起始行，长原因自己折行（不再用红底 errBar）。 */}
                <div className={`${msg.noReplyTip} ${marker.kind === 'reply-error' ? msg.noReplyTipError : ''}`}>
                    {ICONS['stop']}
                    <span className={msg.noReplyTipText}>{text}</span>
                </div>
            </div>
        </div>
    )
}

/**
 * 镜像消息 → 调用链条目（2026-11-04）：群聊「推理链路」tab 复用单聊的 `ChainLog`
 * （轮次分组 / token 汇总 / 行展开）。条目结构与 ChainEntry 同构（chain/chainEntries.ts）：
 *  - user 投喂 → prompt（提问，标题=原文）；assistant → reply（标题「模型回复」，展开看全文）；
 *  - system → request（「请求底座 · 系统提示」，assemble 钩子镜像，内容去重）；
 *  - tool → request（「请求底座 · 工具 N 个」，assemble 钩子镜像，首行即标题）。
 *  - token 无真实 usage（镜像只有文本），按 CHARS_PER_TOKEN≈3.6 字符估算（与单聊估算口径一致，
 *    ChainLog 轮次头的「≈」前缀由 summarizeTurnTokens 自动判别）。
 *  inputTokens / outputTokens 是 TurnTokenEntry 口径的额外字段，ChainLog 内部汇总直接消费。
 *  （单聊链路里的「模型调用 attempt / 工具调用 tool/call / 工具结果 tool/result」来自 DSH
 *  逐事件日志，镜像没有这层数据 —— 群聊链路不含这三类，属已知口径差异。）
 */
const TEAM_CHAIN_CHARS_PER_TOKEN = 3.6
function teamChainEntriesOf(msgs: readonly TeamChatChainMessageWire[]) {
    return msgs.map((msg) => {
        const est = Math.ceil(msg.content.length / TEAM_CHAIN_CHARS_PER_TOKEN)
        const base = { type: `${msg.role}/message`, seq: msg.seq, at: msg.createdAt, callId: null }
        if (msg.role === 'assistant') {
            return { ...base, kind: 'reply' as const, title: '模型回复', detail: msg.content, outputTokens: est }
        }
        if (msg.role === 'system') {
            return {
                ...base,
                kind: 'request' as const,
                title: `请求底座 · 系统提示 · ${msg.content.length} 字 ≈ ${est >= 1000 ? `${(est / 1000).toFixed(2)}k` : est} tok`,
                detail: msg.content,
                inputTokens: est,
            }
        }
        if (msg.role === 'tool') {
            // 首行 = 后端写好的「请求底座 · 工具 N 个 · 定义 ≈X tok」；详情展开是逐工具清单。
            const nl = msg.content.indexOf('\n')
            return {
                ...base,
                kind: 'request' as const,
                title: nl === -1 ? msg.content : msg.content.slice(0, nl),
                detail: msg.content,
                inputTokens: est,
            }
        }
        return { ...base, kind: 'prompt' as const, title: msg.content, detail: msg.content, inputTokens: est }
    })
}

/** 待发送附件 → 附件文本行（📎 名称 (大小)；落 SQLite 纯文本的临时形态）。 */
function attachmentLines(names: readonly { name: string; size: number }[]): string {
    return names.map((a) => `📎 ${a.name} (${fmtSize(a.size)})`).join('\n')
}

/**
 * Lead 分派阶段文案（2026-11-26 用户口径）：状态行让真人知道「管家接住了、还在干、干了多久」。
 *
 * 只报**真值**：接手时刻（running.startedAt）+ 本轮真人消息里的事项数（圈号计数）。
 * 不按秒猜「读任务板 / 拆解 / 派给 N 人」——猜错比不猜更假：管家卡住或失败时，
 * 按秒推断会一直停在「派给 5 人…」，真人以为在正常推进。真实阶段由任务板/最终播报交付。
 */
function fmtElapsed(ms: number): string {
    const s = Math.max(0, Math.floor(ms / 1000))
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

function leadStageText(run: TeamChatRunningWire, messages: readonly TeamChatMessage[], now: number): string {
    const elapsed = Math.max(0, now - run.startedAt)
    // 本轮真人消息：取 startedAt 之前最近的一条（markRunning 发生在投喂时，消息只可能更早）。
    const human = [...messages]
        .reverse()
        .find((m) => m.senderKind === 'human' && m.createdAt <= run.startedAt + 1000)
    const itemCount = ((human?.content ?? '').match(/[①②③④⑤⑥⑦⑧⑨⑩]/g) ?? []).length
    const scope = itemCount > 0 ? ` · 共 ${itemCount} 项` : ''
    if (elapsed < 3_000) return '已接手…'
    // 2026-11-26 兜底：后端 running 是 10 分钟 TTL 近似、失败路径不清账，若超时/失败标记
    // 没能及时落库，状态行不能一直「处理中 4m20s」往下涨 —— 超过 TTL 就定格提示超时。
    // 真实终态由 pendingRuns 的失败标记抵扣（见该处），这里是最后一道视觉兜底。
    if (elapsed >= 10 * 60 * 1000) return `已接手${scope} · 处理超时，请重试`
    return `已接手${scope} · 处理中 ${fmtElapsed(elapsed)}`
}

/** 乐观唤醒预测的目标（点名唯一命中 / 无 @ 默认投管家时才有意义；多目标会被后端拦截，不预测）。 */
interface OptimisticWake {
    employeeId: string
    /** 预测时刻（毫秒）：回复晚于它 / 超时 / running 登记到位 → 撤掉乐观行。 */
    at: number
    /** 预测目标是管家（无 @ 主路径）→ 占位行走 leadStageText 的「已接手…」文案，不是「准备中…」。 */
    isLead?: boolean
}

/**
 * 唤醒目标的本地预测（2026-11-08「快速识别」口径）。
 *
 * 与后端 L0 判定链**同序同则**（domain/team-router.ts#resolveL0）：
 *   ① 显式 `@名字/@昵称`（正文任意位置）；② 句首裸称呼（昵称/名字，只认前面几个字，
 *   句中提及忽略）；③ 引用块的发送者命中成员表。
 *
 * 2026-12-02 补第 ④ 条：前三步全不中时，按后端 `resolveNoMentionDispatch` 同口径预测——
 * 后端非严格模式只有「纯问候」零唤醒，其余一律投管家（严格模式全部投管家），
 * 唯一成员则直接判给他。所以无命中且不是纯寒暄时，直接预测管家 / 唯一成员，
 * 让「已接手」占位行在发送瞬间就画出来，不再等后端 5 秒 running 登记（用户实报）。
 * 纯寒暄不预测：后端这条路径零唤醒，画了占位就是 45 秒假「处理中」。
 *
 * 多目标一律返回 null —— 后端会拦截（谁都不派），预测了反而说谎。
 * 注意 `body` 必须是**剥掉引用块后的正文**（与后端 mentionBody 同口径，摘录里的名字不参与）。
 */
function predictWakeTarget(
    body: string,
    quotes: readonly QuoteRef[],
    members: readonly { id: string; name: string; nickname?: string | null; avatar?: string | null }[],
    leadId: string | null,
    /** 引用历史任务的执行者 id（已分配才有，未分配传空）。2026-12-07 用户拍板同上。 */
    taskAssigneeIds: readonly string[] = [],
): OptimisticWake | null {
    if (members.length === 0) return null
    // 状态类消息（「代码写得怎么样了 / 进度如何」）后端 L0 ④ 一律由助理直答、**零唤醒**
    // （team-router.ts#resolveL0，带 @ 也一样走 answerStatus）。前端这里必须同步跳过：
    // 否则助理已经即时答完，群里还挂着一条假的「已接手 / 准备中」占位行，直到 45s 兜底才消失。
    if (isStatusQuery(body)) return null
    /** 别名（名字 + 昵称）→ 成员 id；最长名优先（与后端 parseMentions 同口径）。 */
    const aliasToId = new Map<string, string>()
    for (const m of members) {
        const name = m.name.trim()
        if (name !== '' && !aliasToId.has(name)) aliasToId.set(name, m.id)
        const nick = (m.nickname ?? '').trim()
        if (nick !== '' && !aliasToId.has(nick)) aliasToId.set(nick, m.id)
    }
    if (aliasToId.size === 0) return null
    const names = [...aliasToId.keys()].sort((a, b) => b.length - a.length)
    const hits = new Set<string>()
    const pushByAlias = (alias: string) => {
        const id = aliasToId.get(alias)
        if (id !== undefined) hits.add(id)
    }
    // ① 显式 @（与后端同一正则：@ 前不得是 @，@ 后至少一个词字符）
    for (const m of body.matchAll(/(?<!@)@([\p{L}\p{N}_-]+)/gu)) {
        const frag = m[1] as string
        for (const alias of names) {
            if (frag.startsWith(alias)) {
                pushByAlias(alias)
                break // 一个 @ 片段只认一个名字（避免前缀级联）
            }
        }
    }
    // ② 句首裸称呼（只认开头的字；`小丽在不在` 命中「小丽」）
    if (hits.size === 0) {
        const head = body.trimStart()
        for (const alias of names) {
            if (head.startsWith(alias)) pushByAlias(alias)
        }
    }
    // ③ 引用块的发送者命中成员表（引用卡记的是展示名快照：名字 / 昵称 / 昵称（名字）都能对上）
    if (hits.size === 0) {
        for (const q of quotes) {
            const src = (q.sourceLabel ?? '').trim()
            if (src === '') continue
            const hit = members.find(
                (m) => m.name === src || (m.nickname ?? '').trim() === src || employeeDisplayName(m, m.name) === src,
            )
            if (hit !== undefined) hits.add(hit.id)
        }
    }
    // ③b 引用的历史任务已分配 → 执行者接（2026-12-07 用户拍板）；排位在引用人之后、
    //  管家兜底之前，与后端 resolveL0 ③b 同口径。未分配传空，自然落到下面管家预测。
    if (hits.size === 0 && taskAssigneeIds.length > 0) {
        for (const id of taskAssigneeIds) {
            if (members.some((m) => m.id === id)) hits.add(id)
        }
    }
    // 多目标 = 后端会拦截（谁都不派），不做预测
    if (hits.size > 1) return null
    // ④ 前三步全不中：按后端无 @ 主路径预测（纯寒暄零唤醒，绝不画占位）
    if (hits.size === 0) {
        // 引用块带历史上下文 + 一句「继续/重试」≠ 纯寒暄：后端 classifyIntent 看整段文本，
        // 前端剥了引用只剩空指令，所以用 quotes 非空兜底，与后端 casual:false 对齐。
        const pureGreeting = quotes.length === 0 && classifyIntent(body).intent === 'greeting'
        if (pureGreeting) return null
        if (members.length === 1) return { employeeId: members[0]!.id, at: Date.now() }
        if (leadId !== null && members.some((m) => m.id === leadId)) {
            return { employeeId: leadId, at: Date.now(), isLead: true }
        }
        return null
    }
    return { employeeId: [...hits][0]!, at: Date.now() }
}

export interface TeamChatProps {
    teamId: string
    sender: TeamChatSender
    transport: TeamChatTransport
    title?: string
    /**
     * 群聊里的数字员工（`@` 提及候选 + 左侧消息描述副标题的数据源）：
     * 输入框里敲 `@` 时弹层列出这些名字，选中即把 `@名字 ` 写进正文。
     */
    members?: ReadonlyArray<{
        id: string
        name: string
        role?: string | null
        nickname?: string | null
        avatar?: string | null
        /** 不在本群聊（设置「花名册范围」= 群聊成员 ∪ 全库 时才可能出现）：弹层标「群外」，@ 他会被拉进群。 */
        outside?: boolean
    }>
    /**
     * 本群管家 employeeId（2026-12-02）：无 @ 的主路径消息后端固定投管家，
     * 传了它才能在发送瞬间画出「已接手」占位行，不等后端 5 秒 running 登记。
     */
    leadId?: string | null
    /**
     * 外部注入引用（2026-10-31）：聊天窗口头部「任务列表 → 引用回复」把任务压成引用条。
     * token 变一次注入一次；key 去重（同任务重复点不叠加）。
     */
    injectedQuote?: { key: string; label: string; text: string; token: number } | null
    /**
     * 群聊推理链路数据源（2026-11-04，可选）：按团队拉各成员群会话的镜像消息（投喂/回复）。
     * 未注入 = 链路 tab 只显示推理过程聚合（旧口径）。
     */
    loadChain?: (teamId: string) => Promise<TeamChatChainWire[]>
    /**
     * 任务标题 → 任务详情页（2026-11-04，可选）：带 `taskIds` 的系统播报（SLA 看门狗/派发），
     * 正文里的「任务标题」渲染成内链，点击回调（Employee 层跳任务板详情页）。未注入 = 标题纯文字。
     */
    onOpenTask?: (taskId: string, taskTitle: string) => void
    /**
     * 数字员工消息 hover 按钮组里的「设置」（2026-11-09）：按 senderId 跳该员工的
     * 编辑/设置页，与左栏员工「… → 设置」同一条链路（父级打开 EmployeeWizard 编辑态）。
     * 未注入 = 不渲染这颗按钮（组件可被其他宿主复用，不留点了没反应的入口）。
     */
    onOpenEmployeeSettings?: (employeeId: string) => void
    /**
     * 成员/团队发生变化（2026-12-02）：新建员工被即时派活、拉人入群后，后端 members 已更新
     * 但本页 members 快照还是旧的。running 里出现查不到的 employeeId 时回调一次，
     * 父级 reload 左栏名单 / 群人数 / @ 弹层。未注入 = 不自动刷新。
     */
    onMembersChanged?: () => void
    /**
     * 分屏 API 向上暴露（2026-12-02）：父级头部「工作目录 / 产物」按钮据此在右侧分屏打开目录。
     * 未注入 = 父级不主动开分屏（组件自用的文件 / 网址打开不受影响）。
     */
    onSplitApi?: (api: SplitWorkspaceApi) => void
    /**
     * 分屏自定义视图渲染器（2026-12-05）：父级头部「任务列表」按钮在分屏开 `kind:'custom'` tab，
     * 正文由此回调渲染（父级持有任务数据与叫停/引用等交互）。未注入 = 分屏只显示 url/file/folder。
     */
    renderSplitCustom?: (target: SplitTarget) => ReactNode
}

function timeLabel(at: number): string {
    const d = new Date(at)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 发送者头像节点：优先员工设置的头像（avatarById 实时解析，换头像后历史消息也显示新头像）；无则按名字哈希兜底。 */
function SenderAvatar({ avatarId, name }: { avatarId: string | null; name: string }): ReactNode {
    const av = avatarId !== null ? (avatarById(avatarId) ?? employeeAvatar(name)) : employeeAvatar(name)
    return (
        <span
            className={av.bg ? `${shared.chatAvatar} ${shared.empAvatarSolid}` : shared.chatAvatar}
            style={av.bg ? { background: av.bg } : undefined}
            aria-hidden="true"
        >
            {av.icon}
        </span>
    )
}

/** 系统通知头像：中性灰底 + 信息 glyph，不按名字哈希成员工配色，避免被看成一个数字员工。 */
function SystemAvatar(): ReactNode {
    return (
        <span
            className={`${shared.chatAvatar} ${shared.empAvatarSolid}`}
            style={{ background: 'linear-gradient(135deg,#94a3b8,#64748b)' }}
            aria-hidden="true"
        >
            {ICONS['info']}
        </span>
    )
}

/**
 * 推理过程折叠条组件已移除（2026-11-04）：对话时间线不再渲染 `<reasoning>` 消息
 * （客户不该看到思考过程），这些消息只在「推理链路」tab 里聚合展示。
 */

export function TeamChat(props: TeamChatProps) {
    const { teamId, sender, transport, title, members, leadId, injectedQuote, loadChain, onOpenTask, onOpenEmployeeSettings, onMembersChanged, onSplitApi, renderSplitCustom } = props
    const chat = useTeamChat(teamId, sender, transport)

    /**
     * 新建员工被即时派活 → running 里出现 members 查不到的 employeeId → 回调父级 reload。
     * 这是 chooser 建人闭环的必要补充：send() 的 onMembersChanged 在 RPC 返回时就跑了，
     * 但 chooser 是 send 之后异步建人+派活的，那一下刷新早了一步，左栏人数/@弹层停在旧快照。
     * 用 Set 去重：同一个新 id 只触发一次，避免每次轮询都 reload。
     */
    const onMembersChangedRef = useRef(onMembersChanged)
    onMembersChangedRef.current = onMembersChanged
    const refreshedMembersRef = useRef<Set<string>>(new Set())
    useEffect(() => {
      if (onMembersChangedRef.current === undefined) return
      const known = new Set((members ?? []).map((m) => m.id))
      const unknown = chat.running.filter((r) => !known.has(r.employeeId) && !refreshedMembersRef.current.has(r.employeeId))
      if (unknown.length === 0) return
      for (const r of unknown) refreshedMembersRef.current.add(r.employeeId)
      onMembersChangedRef.current?.()
    }, [chat.running, members])
    /**
     * 右侧分屏（与主程序 Chat 页 / 员工单聊共用同一个公共 hook）：
     * 展开态、多 tab、宽度、全屏、刷新、复制、window 上的 `__dasepOpenInSplit`
     * 与 `__dasepOpenFileInSplit` 钩子注册全在里面；本页只渲染 `<SplitLayout>` 与开关按钮。
     */
    const split = useSplitWorkspace()
    // 向上暴露分屏 API：父级头部按钮据此在右侧分屏打开工作目录 / 任务列表。
    // 2026-12-05：每次渲染都同步最新对象 —— split 里的 activeTarget/open 是普通 state，
    // 只在挂载时给一次快照会让父级读到过期的「tab 是否激活」（任务列表轮询据此开关）。
    // 父级用 ref 接收（不 setState），这里同步不会触发父级重渲染。
    useEffect(() => { onSplitApi?.(split) }) // eslint-disable-line react-hooks/exhaustive-deps
    // 模型任务中途询问确认：群聊没有稳定的 DSH sessionId，用 teamId + 运行中员工的
    // sessionId 一起做归属匹配；'global' 兜底显示无归属问询（本地 requestAsk 也走这里）。
    // 接入逻辑（轮询 / 挑选 / 提交 / 跳过）由共用 UserQuestionLayer 负责，本页只给 scopes。
    // 权限授权弹层：本群运行中员工的授权请求都在这块输入区弹；管家代批开关决定
    // 「代批成功后弹层自动消失」还是「一直挂着等真人」（后端按同一份配置决定能否代批）。
    const leadProxyEnabled = useLeadProxyEnabled()
    /** 链路加载器：props.loadChain 优先，回落 transport.chain（TeamPanel 走 transport 注入）。 */
    const chainLoader = useMemo(() => loadChain ?? transport.chain ?? undefined, [loadChain, transport])

    /**
     * 多选删除状态（2026-11-01，交互对齐主程序对话窗口 / 员工单聊）：
     * 点消息 hover 的「删除」按钮 → 进入多选并预选该消息所在整轮；checkbox 增删；
     * 底部操作条「删除」→ 确认弹窗 → transport.removeMessages 批量硬删。
     * transport 未实现删除通路（canDelete=false）→ 删除入口整体隐藏。
     */
    const [selMode, setSelMode] = useState(false)
    const [selIds, setSelIds] = useState<ReadonlySet<string>>(() => new Set())
    const [deleting, setDeleting] = useState(false)
    /** 折叠粘贴 chip 数（状态在 ChatComposer 内部，经 onFoldedChange 上报；发送时已并入 composed）。 */
    const [foldCount, setFoldCount] = useState(0)
    /** 确认弹窗开关（对齐主程序：点删除先弹确认，确认后才真正删）。 */
    const [confirmOpen, setConfirmOpen] = useState(false)
    const canDelete = chat.canRemoveMessages
    /**
     * 待确认派发（2026-12-01）：「真人 @ 指派的人明显不擅长」这类活会落成
     * `dispatch_state='proposed'` 停在任务板里，群里原先**一点提示都没有** ——
     * 真人只看到管家一句「请补人」，任务却静静躺在任务板。
     *
     * 这里读的和任务板是**同一行 DB**（`employee/taskPendingDispatch`），
     * 批准 / 驳回也走**同一个** `employee/taskDispatchReview`（revision CAS）。
     * 所以两处不需要任何同步机制：谁先处理，另一处下次拉取就消失。
     * transport 未实现（员工侧复用本组件）→ 整条不渲染。
     */
    const [pendingDispatch, setPendingDispatch] = useState<TeamTaskWire[]>([])
    /** 正在处理的草案 id（按钮转圈 + 防双击）。 */
    const [dispatchBusy, setDispatchBusy] = useState<string | null>(null)
    /** 处理失败提示（revision 冲突 = 别人刚处理过等）。 */
    const [dispatchError, setDispatchError] = useState<string | null>(null)
    /** 驳回中的草案 id（展开内联输入框写原因；不用 window.prompt —— 桌面端 WebView 不支持）。 */
    const [rejectingId, setRejectingId] = useState<string | null>(null)
    /** 建人确认中的草案 id（建员工是持久写入，必须先点一次确认，不搞一键建人）。 */
    const [creatingId, setCreatingId] = useState<string | null>(null)
    const [rejectNote, setRejectNote] = useState('')
    const reloadPendingDispatch = useCallback(async (): Promise<void> => {
        if (transport.pendingDispatch === undefined) return
        try {
            setPendingDispatch(await transport.pendingDispatch(teamId))
        } catch {
            // 拉取失败只是这条看不到；绝不能因此打断聊天（待确认条属可见性增强）。
        }
    }, [transport, teamId])
    // 首屏拉一次；之后靠「群消息条数变化」+ 20s 轮询（任务板那边也可能处理掉）。
    useEffect(() => {
        void reloadPendingDispatch()
    }, [reloadPendingDispatch, chat.messages.length])
    useEffect(() => {
        if (transport.pendingDispatch === undefined) return
        const t = window.setInterval(() => { void reloadPendingDispatch() }, 20_000)
        return () => window.clearInterval(t)
    }, [transport, reloadPendingDispatch])

    const reviewDispatch = useCallback(
        async (task: TeamTaskWire, decision: 'approve' | 'reject', note?: string): Promise<void> => {
            if (transport.dispatchReview === undefined) return
            setDispatchBusy(task.id)
            try {
                await transport.dispatchReview({
                    id: task.id,
                    expectedRevision: task.revision,
                    decision,
                    ...(note === undefined ? {} : { note }),
                })
                setRejectingId(null)
                setRejectNote('')
            } catch (err) {
                // 失败必须说清楚（revision 冲突 = 别人刚处理过，刷新即消失）。
                setDispatchError(err instanceof Error ? err.message : String(err))
            } finally {
                setDispatchBusy(null)
                void reloadPendingDispatch()
            }
        },
        [transport, reloadPendingDispatch],
    )
    /**
     * 待确认派发「建个人来干」：后端按任务标题预填岗位（H5/前端 → workspace-write），
     * 建人入群、改派、直接开工。**持久写入**，所以按钮先展开一行确认再执行。
     * 建完由后端在群里播报「已确认派发，请开工」，这里只负责把这条待确认刷新掉。
     */
    const createAssignee = useCallback(
        async (task: TeamTaskWire): Promise<void> => {
            if (transport.dispatchCreateAssignee === undefined) return
            setDispatchBusy(task.id)
            try {
                await transport.dispatchCreateAssignee({ id: task.id, expectedRevision: task.revision })
                setCreatingId(null)
                setDispatchError(null)
            } catch (err) {
                setDispatchError(err instanceof Error ? err.message : String(err))
            } finally {
                setDispatchBusy(null)
                void reloadPendingDispatch()
            }
        },
        [transport, reloadPendingDispatch],
    )
    const messagesRef = useRef(chat.messages)
    messagesRef.current = chat.messages
    /** 可勾选/可删除的消息：推理过程、compacted 静默状态消息不进选择范围（隐形消息不该被顺手删）。 */
    const selectableIds = useCallback((): string[] => {
        return messagesRef.current
            .filter((m) => !REASONING_RE.test(m.content) && parseAgentStatus(m.content)?.kind !== 'compacted')
            .map((m) => m.id)
    }, [])
    /** 进入多选：预选该消息所在整轮（点删除 ≠ 直接删）。
     *  推理过程消息不在预选范围（2026-11-04：它们已不在对话时间线渲染，隐形消息不该被顺手删掉）；
     *  Agent 终态标记现在是可见回复卡片（2026-11-26），和普通消息一样可勾选/可删除 ——
     *  仅 compacted 仍静默不渲染，继续排除。 */
    const enterSelect = useCallback((id: string) => {
        setSelMode(true)
        const turn = collectTurnIds(messagesRef.current, id)
        const visible = new Set(selectableIds())
        setSelIds(new Set(turn.filter((i) => visible.has(i) || i === id)))
    }, [selectableIds])
    /** 多选模式下切换单条选中。 */
    const toggleSel = useCallback((id: string) => {
        setSelIds((prev) => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })
    }, [])
    /** 全选 / 取消全选：只覆盖当前可见可勾选的消息。 */
    const allSelected = selectableIds().length > 0 && selectableIds().every((id) => selIds.has(id))
    const toggleAll = useCallback(() => {
        const ids = selectableIds()
        setSelIds((prev) => {
            const all = ids.length > 0 && ids.every((id) => prev.has(id))
            return all ? new Set<string>() : new Set(ids)
        })
    }, [selectableIds])
    /** 退出多选（清空选中 + 关确认窗）。 */
    const exitSelect = useCallback(() => {
        setSelMode(false)
        setSelIds(new Set())
        setConfirmOpen(false)
    }, [])
    /** 点「删除」：打开确认弹窗（对齐主程序 ConfirmDialog）。 */
    const requestDelete = (): void => {
        if (!canDelete || deleting || selIds.size === 0) return
        setConfirmOpen(true)
    }
    /** 确认后批量硬删 → 成功才退出多选（失败错误进 chat.error，选中保留可重试）。 */
    const doDelete = async (): Promise<void> => {
        if (!canDelete || deleting || selIds.size === 0) return
        setDeleting(true)
        try {
            const ok = await chat.removeMessages([...selIds])
            if (ok) exitSelect()
            else setConfirmOpen(false)
        } finally {
            setDeleting(false)
        }
    }
    /**
     * 「推理链路」tab（2026-11-04 平铺版）：上段 = 全员会话（群聊专用 + 本群任务会话）条目
     * 按时间归并的**一条**链路（与单聊链路 tab 同一套 ChainLog，条目带员工名徽标，不按人
     * 分组）；下段 = 推理过程原文聚合（聊天室里 `<reasoning>` 包裹的消息，正序）。
     * 对话时间线不再渲染推理消息（客户不可见），链路 tab 是它唯一的展示出口。
     */
    const [view, setView] = useState<'chat' | 'chain'>('chat')
    /** 「推理过程原文」默认折叠（2026-11-08）：正文卡片是次要信息，摊开会把模型调用链
     *  挤出首屏，看起来像「只有一堆文字、没有链路」。点标题才展开看原文。 */
    const [reasoningOpen, setReasoningOpen] = useState(false)
    /**
     * 工单问询的机器块（第 6 步）：正文里人可读的部分在前，`<ticket-ask>{json}</ticket-ask>`
     * 只给程序认（拿 askId 用）。群聊里把它剥掉 —— 人不需要看到那段 JSON。
     * 与 `<reasoning>` 同款「正文里内嵌标记」的约定，只是这块**不渲染卡片**、只隐藏。
     */
    const ASK_MARK_RE = /<ticket-ask>[\s\S]*?<\/ticket-ask>/
    const askBody = (content: string): string =>
        content.includes('<ticket-ask>') ? content.replace(ASK_MARK_RE, '').trimEnd() : content
    const reasoningMsgs = useMemo(
        () => chat.messages.filter((m) => REASONING_RE.test(m.content)),
        [chat.messages],
    )
    /**
     * 群聊推理链路真数据（2026-11-04）：各成员群会话的 DSH 逐事件回放（7 类条目）。
     * 每次切到「推理链路」tab 都重新拉一次快照 —— 新回复会产生新事件，只加载一次会让
     * 链路停在旧轮次（用户实报「群聊没改啊」的一部分原因）。并发请求用 alive 标记防串群。
     * 单会话拉失败静默回退镜像链（推理过程聚合仍可用，它来自聊天室消息本身）。
     */
    const [chainSessions, setChainSessions] = useState<TeamChatChainWire[] | null>(null)
    const [chainLoading, setChainLoading] = useState(false)
    useEffect(() => {
        if (view !== 'chain' || chainLoader === undefined) return
        let alive = true
        setChainLoading(true)
        chainLoader(teamId)
            .then((s) => { if (alive) setChainSessions(s) })
            .catch(() => { if (alive) setChainSessions([]) })
            .finally(() => { if (alive) setChainLoading(false) })
        return () => { alive = false }
    }, [view, chainLoader, teamId])
    /**
     * 下段「推理过程」每条对应的**模型调用明细**（2026-11-08 二次改版）。
     *
     * 为什么下段不能只是文本：上段 ChainLog 的 reply 条目只收 `type='text'` 块
     * （chainEntries.ts#textOfContent），thinking 全文压根不进明细 —— 下段是它在界面上的
     * 唯一出口。但每条 reasoning 消息又确实对应一次独立模型调用，只摊开 `<pre>` 会让人
     * 以为「这些没有调用链」（用户实报）。现在按「同一员工 + 落库时间窗 ±5min」把该次
     * 调用的 7 类条目找出来，每条推理直接挂一份 ChainLog；thinking 原文改收进折叠。
     * 取不到明细（DSH 快照超时 / 该历史轮次未接入）时写明原因，绝不伪造数据。
     */
    const reasoningChainOf = useMemo(() => {
        const byEmployee = new Map<string, ChainEntry[]>()
        for (const s of chainSessions ?? []) {
            // 与上段 merged 同源：优先逐事件回放的条目，快照失败才回退镜像链。
            const entries = s.entries ?? teamChainEntriesOf(s.messages)
            const list = byEmployee.get(s.employeeId) ?? []
            list.push(...entries)
            byEmployee.set(s.employeeId, list)
        }
        return (employeeId: string, at: number): ChainEntry[] =>
            (byEmployee.get(employeeId) ?? [])
                .filter((e) => Math.abs(e.at - at) <= 5 * 60 * 1000)
                .sort((a, b) => a.at - b.at || a.seq - b.seq)
                // 不同会话的 seq 各自从 0 起，ChainLog 拿它当 React key → 重编号防撞键。
                .map((e, i) => ({ ...e, seq: i + 1 }))
    }, [chainSessions])
    /** 卡片头摘要：provider/model + 模型回复次数 + 真实 usage 汇总 + 明细条数。 */
    const reasoningSummary = (entries: readonly ChainEntry[]): string => {
        const replies = entries.filter((e) => e.kind === 'reply')
        const inSum = replies.reduce((n, e) => n + (e.inputTokens ?? 0), 0)
        const outSum = replies.reduce((n, e) => n + (e.outputTokens ?? 0), 0)
        const fmt = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(2)}k` : String(n))
        // request/header 的 detail 首行是 `provider / model：X / Y`（chainEntries.ts 口径）。
        // 取不到就省略模型名，不影响其余摘要，也不猜。
        const model = entries
            .filter((e) => e.kind === 'request')
            .map((e) => /provider \/ model：\s*([^\n]+?)\s*\/\s*([^\n]+)/.exec(e.detail))
            .find((x) => x !== null)?.[2]?.trim() ?? ''
        const head = model !== '' ? `${model} · ` : ''
        if (replies.length === 0) return `${head}${entries.length} 条明细`
        return `${head}模型回复 ${replies.length} 次 · 输入 ${fmt(inSum)} / 输出 ${fmt(outSum)} tok · ${entries.length} 条明细`
    }
    /**
     * 「本次任务拆分」卡片（2026-10-31）：只给带 `taskIds` 的派发播报消息挂，一张卡 = 一次拆分。
     * 负责人名优先取群聊成员（派单会自动把被指派人拉进群聊，基本都能命中），取不到显示「未知员工」。
     */
    const teamMemberNames = useMemo(() => {
        const m = new Map<string, string>()
        for (const e of members ?? []) m.set(e.id, e.name)
        return m
    }, [members])
    const { cards: taskCards, titleById: taskTitleById } = useTeamTaskCards(transport, chat.messages, title ?? '', teamMemberNames)
    /** 任务内链回调（2026-11-04）：标题点击 → onOpenTask(taskId, 标题)。未注入 onOpenTask = 标题保持纯文字。 */
    const taskLinkCtx = useMemo(
        () => (onOpenTask === undefined ? null : { openTask: (taskId: string) => onOpenTask(taskId, taskTitleById.get(taskId) ?? '') }),
        [onOpenTask, taskTitleById],
    )
    /**
     * 正文里的任务标题转 Markdown 内链（2026-11-04）：带 `taskIds` 的播报（SLA 看门狗催办/
     * 回收/死信、task_assign 派发）把「任务标题」替换成 `[「标题」](dasep-task://id)`，
     * MarkdownText 行内链接解析后可点。只转标题与 taskIds 对得上的（防正文里偶然出现的
     * 同名字符串被误转）；标题快照未到/任务已清库 → 保持原文字。
     */
    const linkifyTaskTitles = useCallback(
        (body: string, m: { taskIds?: readonly string[] }): string => {
            const ids = m.taskIds
            if (ids === undefined || ids.length === 0 || taskTitleById.size === 0) return body
            let out = body
            for (const id of ids) {
                const t = taskTitleById.get(id)
                if (t === undefined || t === '' || !out.includes(`「${t}」`)) continue
                out = out.split(`「${t}」`).join(`[「${t}」](dasep-task://${encodeURIComponent(id)})`)
            }
            return out
        },
        [taskTitleById],
    )
    // 待发送附件（按群聊分桶；与单聊同一暂存 store，切群聊不串窗）
    const attachments = useChatAttachments(`team:${teamId}`)
    /**
     * 附件横条实测高度（2026-11-12）：公共 `ComposerAttachments` 的 onHeight 上报。
     * 交给 `ChatComposer` 给上方消息区让位、并把输入盒上两角改直角 → 与引用条同款附着观感。
     */
    const [attachRailH, setAttachRailH] = useState(0)
    /**
     * 待发送引用（附着输入盒上沿；发送时 encodeQuotes 拼进正文）。
     *
     * 2026-11-12：从组件内 `useState` 改成 composerDraft 桶（键与正文 / 附件同一个 `team:<teamId>`）——
     * 群聊页切走再回来（组件卸载重挂）时引用条也必须还在，与正文、附件同进同出。
     * 直接订阅同一份 store 即可：正文由 `useTeamChat` 用同一个键读写，两边共享同一桶。
     */
    const { quotes: draftQuotes, setQuotes } = useEmployeeComposerDraft(`team:${teamId}`)
    const quotes = draftQuotes
    /** 外部注入引用（任务列表「引用回复」）：token 变一次收一条进引用条。 */
    const quoteToken = injectedQuote?.token ?? 0
    useEffect(() => {
        if (injectedQuote === undefined || injectedQuote === null || quoteToken === 0) return
        setQuotes((cur) => {
            if (cur.some((x) => x.messageId === injectedQuote.key)) return cur
            return [...cur, {
                messageId: injectedQuote.key,
                seq: null,
                role: 'user',
                text: injectedQuote.text,
                sourceLabel: injectedQuote.label,
            } as QuoteRef].slice(-6)
        })
        // 只在 token 变化时注入；injectedQuote 对象本身每次渲染可能是新引用。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [quoteToken])
    /**
     * 执行中追加（2026-10-30 → 2026-11-03 改口径）：群聊**不再**在前端把消息拦成草稿条。
     * 「续轮 vs 排队」由后端 `teamChatSend` 判：引用 = 并入当前轮，纯 @ = 进该员工 FIFO。
     * 前端只负责直发与展示（见 sendNow 注释）。
     */
    /** 「回到底部」浮动钮显隐（滚离底部 > 24px，与壳 ChatHistory 同口径）。 */
    const [showDown, setShowDown] = useState(false)
    /** 「复制元数据」结果回显：按钮 tip 短暂切成「已复制元数据 / 复制失败」，1.4s 后复位。 */
    const [metaCopyResult, setMetaCopyResult] = useState<{ id: string; ok: boolean } | null>(null)
    /** 加载更早前的滚动锚点：头部插入后按高度差补回 scrollTop，别把用户甩到底部。 */
    const prependAnchorRef = useRef<{ height: number; top: number } | null>(null)
    const scrollRef = useRef<HTMLDivElement | null>(null)
    /** 右侧窄滚动条：滚动时显形，停手淡出（与主程序 ChatHistory 同款）。 */
    const sbRef = useAutoScrollbar<HTMLDivElement>()
    const attachScrollRef = useCallback((el: HTMLDivElement | null) => {
        scrollRef.current = el
        sbRef(el)
    }, [sbRef])
    const nearBottomRef = useRef(true)
    /** 上滑到顶自动加载更早的滚动互斥锁：一次加载完成前不重复请求同一页。 */
    const loadMoreGuardRef = useRef(false)
    // loadMore 结束（chat.loadingMore 翻转 false）才解锁，避免滚动事件风暴重复请求同一页。
    useEffect(() => { if (!chat.loadingMore) loadMoreGuardRef.current = false }, [chat.loadingMore])
    // 「用户真的上滑过」门禁（2026-11-14）：程序写 scrollTop（开屏滚底 / prepend 锚定 / RO 补底）
    // 同样派发 scroll 事件，只判 scrollTop<80 会在进页面时连锁翻页。armed 只由用户的
    // wheel / touchmove / pointerdown 置位，触发一次即消耗，需再次上滑才翻下一页。
    const userScrollArmedRef = useRef(false)
    const lastScrollTopRef = useRef(0)

    /** 名字 → 描述（岗位/角色）：左侧数字员工消息的副标题数据源。 */
    const descByName = useMemo(() => {
        const map = new Map<string, string>()
        for (const m of members ?? []) {
            if (m.role != null && m.role !== '') map.set(m.name, m.role)
        }
        return map
    }, [members])

    /** id → 当前名字：员工消息显示名实时解析（员工改名后历史消息也显示新名字；找不到回落快照名）。 */
    const nameById = useMemo(() => {
        const map = new Map<string, string>()
        for (const m of members ?? []) map.set(m.id, m.name)
        return map
    }, [members])

    /** id → 当前头像 id：员工消息头像实时解析（换头像后历史消息也显示新头像；无设置回落名字哈希）。 */
    const avatarIdOf = useMemo(() => {
        const map = new Map<string, string | null>()
        for (const m of members ?? []) map.set(m.id, m.avatar ?? null)
        return map
    }, [members])

    /** 名字 → 昵称：左侧数字员工消息名字后「（昵称）」的数据源；无昵称则不渲染括号。 */
    const nicknameByName = useMemo(() => {
        const map = new Map<string, string>()
        for (const m of members ?? []) {
            if (m.nickname != null && m.nickname !== '') map.set(m.name, m.nickname)
        }
        return map
    }, [members])

    /**
     * `@` 弹层候选：名字 + 副标题。
     *
     * 副标题优先「群外」标记（设置「花名册范围」= 群聊成员 ∪ 全库时，弹层里混着群外的人，
     * 不标一下会误以为已经入群），有岗位时再拼上岗位：`群外 · 前端工程师`。
     */
    const mentionItems = useMemo(
        () => (members ?? []).map((m) => {
            const role = m.role !== null && m.role !== undefined && m.role !== '' ? m.role : ''
            const hint = [m.outside === true ? '群外（自动加入本群）' : '', role].filter((x) => x !== '').join(' · ')
            // label = 插入正文的裸名字（下游按名字匹配）；display = 弹层展示的 昵称（名字）
            const display = employeeDisplayName(m, m.name)
            return hint !== '' ? { key: m.id, label: m.name, display, hint } : { key: m.id, label: m.name, display }
        }),
        [members],
    )

    /** 消息发送者归属（发送者 === 当前 sender → 右侧；否则左侧）。 */
    const senderKey = useMemo(() => `${sender.kind}:${sender.id}`, [sender])
    const isMine = (m: { senderKind: string; senderId: string }) => `${m.senderKind}:${m.senderId}` === senderKey

    /**
     * 「@ 名字」进输入框（头行名字/头像点击；与员工单聊 mention 同款追加）。
     * 2026-11-26：追加后把光标送到输入框末尾并聚焦 —— 点名字的人期待「立刻能接着打字」，
     * 只写进 value 不聚焦时看起来像没反应（占位行、已落库消息两条路径都走这里）。
     * token 每次 +1 触发 ChatComposer 的 `caretToEndToken`。
     */
    const [caretToEndToken, setCaretToEndToken] = useState(0)
    const mention = (name: string) => {
        chat.setDraft((d) => `${d}${d.length > 0 && !/\s$/.test(d) ? ' ' : ''}@${name} `)
        setCaretToEndToken((n) => n + 1)
    }

    /**
     * 「目标不可用」回执上的转交（2026-11-03）：@ 的对象停用/已删 → 助理回了回执并附原文，
     * 真人点「转交」把原文按「无 @」路径交给团队管家（Lead）判定。
     * 逐条独立 loading（同一时刻只有一条在转，避免连点重复投喂）。
     */
    const [transferringId, setTransferringId] = useState<string | null>(null)
    const [transferredIds, setTransferredIds] = useState<Set<string>>(() => new Set())
    const transferToLead = (messageId: string, receipt: string) => {
        const original = extractUnavailableOriginal(receipt)
        if (original === '' || transport.transfer === undefined) return
        setTransferringId(messageId)
        transport.transfer({ teamId, content: original })
            .then((r) => {
                if (r.transferred) setTransferredIds((cur) => new Set(cur).add(messageId))
            })
            .catch(() => {})
            .finally(() => setTransferringId(null))
    }

    /** 引用回复：把该消息压成一条 QuoteRef 挂到输入盒上沿（同一条消息重复点不叠加）。 */
    const quoteReply = (m: { id: string; senderId: string; senderName: string; content: string; senderKind: string }) => {
        // 引用卡上的说话人：员工走统一展示名 `昵称（名字）`（成员查不到时回落消息快照名）
        const sourceLabel = m.senderKind === 'employee'
            ? employeeDisplayName(members?.find((mm) => mm.id === m.senderId), m.senderName)
            : m.senderName
        const q: QuoteRef = {
            messageId: m.id,
            seq: null,
            role: m.senderKind === 'human' ? 'user' : 'ai',
            text: askBody(m.content),
            sourceLabel: sourceLabel !== '' ? sourceLabel : undefined,
        }
        setQuotes((cur) => (cur.some((x) => x.messageId === q.messageId) ? cur : [...cur, q].slice(-6)))
    }

    /**
     * 引用卡点回原消息（2026-12-01，对齐主程序「新建任务」的 .quoteCard 点击定位）：
     * 群聊消息没有 seq，按 `messageId` 找行上的 `[data-msgid]`，滚到居中再闪一下。
     * 跳转期间把用户拽离底部是预期的 —— 不这样，「贴底跟随」每次新消息都会把视口弹回底部。
     */
    const jumpToMessage = useCallback((messageId: string | null) => {
        if (messageId === null || messageId === '') return
        const el = scrollRef.current
        if (el === null) return
        const target = el.querySelector(`[data-msgid="${messageId}"]`)
        if (!(target instanceof HTMLElement)) return
        nearBottomRef.current = false
        chat.followRef.current = false
        target.scrollIntoView({ block: 'center', behavior: 'smooth' })
        const flash = styles.tmFlash
        target.classList.add(flash)
        window.setTimeout(() => target.classList.remove(flash), 1200)
    }, [chat.followRef])

    /**
     * 引用卡（2026-12-01）：样式对齐主程序「新建任务」对话的 `.quoteCard` ——
     * 抬头（回复图标 + 「引用 · 说话人」）+ 最多 3 行摘录；有 messageId 时整卡可点回原消息。
     * 原来的 `.tmQuote` 是气泡/正文里的小摘录块，既不好认也点不动。
     */
    const quoteCardOf = (q: QuoteInfo, key: string) => {
        const label = q.sourceLabel ?? (q.role === 'ai' ? '成员' : '我')
        // 任务引用（# 历史任务）：data 里带 taskId；点击直达任务详情页，而不是跳消息。
        const refData = q.data as { kind?: string; taskId?: string; title?: string } | null
        const taskRef = refData !== null && refData.kind === 'task-ref' && typeof refData.taskId === 'string'
            ? refData
            : null
        // 多选模式下行点击 = 切换选中，别让卡片跳转和它抢同一个点击
        const canJump = !selMode && q.messageId !== null && q.messageId !== ''
        const inner = (
            <>
                <span className={styles.tmQuoteHead}>
                    {ICONS['reply']}
                    引用 · {label}
                </span>
                <span className={styles.tmQuoteBody}>{q.excerpt}</span>
                {q.truncated && <span className={styles.tmQuoteMore}>原消息较长，此处仅保留首尾摘要</span>}
            </>
        )
        if (taskRef !== null && onOpenTask !== undefined) {
            return (
                <button
                    key={key}
                    type="button"
                    className={styles.tmQuote}
                    data-tip="查看任务详情"
                    aria-label="查看任务详情"
                    onClick={() => onOpenTask(taskRef.taskId!, taskRef.title ?? '')}
                >
                    {inner}
                </button>
            )
        }
        if (!canJump) {
            return (
                <div key={key} className={`${styles.tmQuote} ${styles.tmQuoteStatic}`}>
                    {inner}
                </div>
            )
        }
        return (
            <button
                key={key}
                type="button"
                className={styles.tmQuote}
                data-tip="跳转到被引用的消息"
                aria-label="跳转到被引用的消息"
                onClick={() => jumpToMessage(q.messageId)}
            >
                {inner}
            </button>
        )
    }

    /**
     * 「复制元数据」（2026-11-08）：把本条群聊消息在 SQLite / 视图里的定位信息打成 JSON。
     * 与单聊一样只带标识和统计量、**不带正文全文**（正文另有「复制」按钮）。
     */
    const copyMeta = (m: TeamChatMessage, displayName: string) => {
        const atMs = Number(m.createdAt)
        const hasTime = Number.isFinite(atMs)
        const payload = {
            scope: 'team-chat',
            teamId,
            messageId: m.id,
            senderKind: m.senderKind,
            senderId: m.senderId,
            senderName: m.senderName,
            displayName,
            createdAt: hasTime ? new Date(atMs).toISOString() : null,
            createdAtEpochMs: hasTime ? atMs : null,
            contentChars: m.content.length,
            quoteCount: splitQuotes(askBody(m.content)).quotes.length,
            taskIds: m.taskIds ?? [],
            isMine: isMine(m),
            mockUi: m.mockUi != null,
            // 本次模型请求的运行时事实（provider/model/token/耗时）；真人消息 / 老数据为 null。
            modelRequest: m.modelRequest ?? null,
        }
        void writeClipboard(JSON.stringify(payload, null, 2)).then((ok) => {
            setMetaCopyResult({ id: m.id, ok })
            window.setTimeout(() => setMetaCopyResult(null), 1400)
        })
    }
    /** 该条元数据按钮的 tip：结果回显优先，否则给说明文案。 */
    const metaTipOf = (id: string): string => {
        if (metaCopyResult === null || metaCopyResult.id !== id) return COPY_METADATA_TIP
        return metaCopyResult.ok ? '已复制元数据' : '复制失败'
    }

    /**
     * 「加载更早」（2026-11-08 修）：按钮此前无条件常驻，且 hook 的自动滚底会把视口
     * 拽回最底部 —— 就算真的加载到了历史消息，看起来也像「点了没反应」。
     * 现在：① 按钮只在 chat.hasMore 为真时渲染；② 点之前记高度，加载完按高度差补回
     * scrollTop（hook 侧 prependRef 同时跳过这次自动滚底），视口停在原来那条消息上。
     */
    const onLoadMore = () => {
        const el = scrollRef.current
        prependAnchorRef.current = el ? { height: el.scrollHeight, top: el.scrollTop } : null
        void chat.loadMore().then((added) => {
            if (added === 0) {
                prependAnchorRef.current = null
                return
            }
            requestAnimationFrame(() => {
                const cur = scrollRef.current
                const anchor = prependAnchorRef.current
                if (cur !== null && anchor !== null) cur.scrollTop = anchor.top + (cur.scrollHeight - anchor.height)
                prependAnchorRef.current = null
            })
        })
    }

    /** 引用条展示项：单行摘录 + 点击跳回原消息 + ✕。
        2026-12-01：群聊消息虽然没有 seq，但每条都带 messageId，能按行上的 `[data-msgid]` 定位 ——
        原注释「无跳转通路」已过时。 */
    const quoteItems = useMemo<ReadonlyArray<ComposerQuoteItem>>(
        () => quotes.map((q) => ({
            key: q.messageId ?? `${q.seq ?? 'q'}`,
            text: `${q.sourceLabel ?? ''}${q.sourceLabel ? '：' : ''}${q.text.replace(/\s+/g, ' ').trim()}`,
            onJump: q.messageId !== null && q.messageId !== '' ? () => jumpToMessage(q.messageId) : undefined,
            onClose: () => setQuotes((cur) => cur.filter((x) => x.messageId !== q.messageId)),
        })),
        [quotes, jumpToMessage],
    )

    /** 滚动：更新贴底标记 + 「回到底部」显隐 + 同步 hook 的自动跟随开关（翻历史时不被新消息拽走）。 */
    /** 只有用户主动滚动才「武装」：程序写 scrollTop 不经过这里。 */
    const armUserScroll = () => { userScrollArmedRef.current = true }
    const onScroll = () => {
        const el = scrollRef.current
        if (!el) return
        const prev = lastScrollTopRef.current
        lastScrollTopRef.current = el.scrollTop
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight
        nearBottomRef.current = dist < 60
        chat.followRef.current = nearBottomRef.current
        setShowDown(dist > 24)
        // 上滑到顶：分页读取更早历史。**必须用户主动上滑过**（armed）且这一帧 scrollTop
        // 确实在变小；程序写 scrollTop 不会置 armed，故进页面 / prepend 锚定 / RO 补底
        // 都不会连锁翻页。复用 onLoadMore（自带锚定补偿），互斥锁解锁由上方 effect 在
        // chat.loadingMore 翻转 false 时完成。触发后消耗 armed，需再次上滑才翻下一页。
        if (el.scrollTop < 80 && el.scrollTop < prev && userScrollArmedRef.current
            && chat.hasMore && !chat.loadingMore && !loadMoreGuardRef.current) {
            userScrollArmedRef.current = false
            loadMoreGuardRef.current = true
            onLoadMore()
        }
    }

    /** 回到底部：平滑滚动 + 恢复贴底跟随。 */
    const toBottom = () => {
        const el = scrollRef.current
        if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
        nearBottomRef.current = true
        chat.followRef.current = true
        setShowDown(false)
    }

    /** 贴底标记：滚回底部时恢复自动跟随（bottomRef effect 兜底）；仅写入，读取归并到 dist 判断。 */
    void nearBottomRef

    /**
     * 唤醒占位（2026-10-31）：群里 @/喊了某员工（或无 @ 投 Lead）→ 投喂后该员工进入
     * running 登记（TTL 10min）。在它「最后一条真人消息之后还没有发言」期间，
     * 聊天底部显示头像+名字+「准备中…」占位行；回复/完成播报一进群即消失。
     * 判定只看时间线（真人消息为基准），不猜会话状态：多员工同时被唤醒各占一行，
     * 员工的历史消息（真人消息之前的）不抵扣。
     *
     * ⚠️ 2026-11-03：这份名单同时也是「执行中追加」的拦截依据（见 resolveFollowupTarget）。
     * 后端 `teamChatRunning` 是 **10 分钟 TTL 近似**（本模块拿不到 turn/end 事件），
     * 员工答复完登记**不会立刻消失**；若直接拿 running 判拦截，就会出现
     * 「管家明明已经答完了，下一条消息还被塞进排队」的错误拦截。
     */
    const pendingRuns = useMemo(() => {
        if (chat.running.length === 0) return []
        /**
         * 收口判据必须以**每条登记自己的 startedAt**为基准，不能用「最后一条真人消息」。
         *
         * 旧版拿全局 lastHumanAt 一刀切：上一轮已经答完、只是 running TTL（10min）没过的
         * 登记，在新一轮真人消息进来时又被算成「还没答」，于是重新画一条假占位
         * （用户实报：@前端开发工程师问进度，助理已答，管家却还挂着「已接手 8m05s」）。
         *
         * 改成按登记的投喂时刻判定：该员工在这条登记开始之后发过言 = 这条登记已收口。
         * 仍按「员工已发言」算收口（含失败/中断/截断终态；compacted 是中途事件不算），
         * 与后端 runningTurns 的 10min TTL 近似互补，不误伤真正还在跑的续轮/排队场景。
         */
        const isClosing = (m: TeamChatMessage): boolean => {
            if (m.senderKind !== 'employee') return false
            const status = parseAgentStatus(m.content)
            if (status === null) return true
            return status.kind === 'reply-error' || status.kind === 'reply-stopped' || status.kind === 'reply-truncated'
        }
        return chat.running.filter(
            (r) => !chat.messages.some((m) => m.senderId === r.employeeId && m.createdAt >= r.startedAt && isClosing(m)),
        )
    }, [chat.running, chat.messages])

    // 问询轮询门禁（2026-11-14）：回报「本群有员工回合在跑」——群聊里员工回合可能调
    // ask_user_question，scopes 也带上了 running 的 sessionId。空闲时 store 停轮询，
    // running 出现时立即补拍；卸载回报 false 收口。
    useEffect(() => {
        setUserQuestionWorking(chat.running.length > 0)
        return () => setUserQuestionWorking(false)
    }, [chat.running.length])

    /**
     * 发送：引用（encodeQuotes）+ 正文 + 附件行拼进 content；成功后清空草稿 / 引用 / 暂存桶。
     *
     * ⚠️ 2026-11-03 定稿：**前端不再做「有人在跑就拦成追加草稿」的分流**。
     * 归属判定（@ / 引用 / 昵称 / 状态 / Router）与「续轮 vs 排队」全部在后端
     * `teamChatSend` 里一次判完 —— 前端拦一道会出现「消息没进群、后端什么都不知道」，
     * 且 10 分钟 TTL 的 running 近似值会把已答完的当成还在跑（用户提过的误拦 bug）。
     * 红线：群聊永不因「有人在跑」就拦截普通消息。
     */
    /**
     * 乐观唤醒行（2026-11-08「快速识别」）：发送瞬间就画头像+名字，不等后端运行登记
     * （登记要等 teamChatSend 走完路由/投喂全程，秒级延迟 = 用户看到的空白等待）。
     * 撤掉时机：员工已回复（时间线出现该 id 的消息）/ running 登记接管 / 45s 兜底 / 发送失败。
     */
    const [optimisticRuns, setOptimisticRuns] = useState<OptimisticWake[]>([])

    const sendNow = (composed?: string) => {
        const text = (composed ?? chat.draft).trim()
        const att = attachments.items
        if (text === '' && att.length === 0) return
        const attBlock = attachmentLines(att)
        const raw = text !== '' && attBlock !== '' ? `${text}\n${attBlock}` : (text !== '' ? text : attBlock)
        const body = encodeQuotes(quotes, encodeTaskRefs(raw))
        // 发送前先预测（正文剥引用块，与后端 mentionBody 同口径）；命中即画占位，零等待。
        // 2026-12-07：# 历史任务已分配 → 执行者接（与后端按 taskId 回查 owner 同口径）；
        // 未分配 / 多 owner 不在这里硬猜，交后端 L0 与多目标闸门。
        const taskAssigneeIds = taskRefsInText(raw)
            .map((r) => r.assigneeId)
            .filter((id): id is string => id !== null && id !== '')
        const wake = predictWakeTarget(splitQuotes(body).body, quotes, members ?? [], leadId ?? null, taskAssigneeIds)
        if (wake !== null) setOptimisticRuns((cur) => [...cur.filter((o) => o.employeeId !== wake.employeeId), wake])
        // 2026-11-25：点发送就立刻清空输入框 + 时间线出真人消息（useTeamChat 乐观行），
        // 不等后端路由/投喂跑完；失败才把正文还回输入框，避免「以为没发出去又发一遍」。
        // 2026-12-02：引用条 / 附件横条与正文**同一时刻**清（对齐主程序 Chat 页 onSend 里
        // `setQuotes([])` 的口径）。原来挂在 send().then(ok) 里，后端路由/落板/投喂秒级延迟
        // 甚至挂起时，消息已在时间线、输入盒上沿的引用条与附件 chip 却还挂着（用户实报）。
        const draftBefore = composed ?? chat.draft
        const quotesBefore = quotes
        chat.setDraft('')
        setQuotes([])
        attachments.clear()
        void chat.send(body).then((ok) => {
            if (ok) {
                // 投喂登记即时可见：send 返回时后端已完成落板/投喂（runningTurns 已登记），
                // 立刻刷新 running 让真实占位行接管乐观行（不等 3s 心跳）。
                chat.refreshRunning()
            } else {
                // 发送失败：后端根本没派活，正文 / 引用 / 附件都还给输入框，乐观行/唤醒占位行都撤，
                // 否则对着空气「准备中」。附件条目写回同桶：clear 已 revoke 预览 blob，
                // 故不带 previewUrl（chip 仍显示文件名；群聊附件本就只转文本行、不上传，无 File 依赖）。
                chat.setDraft(draftBefore)
                setQuotes(quotesBefore)
                if (att.length > 0) {
                    addDraftAttachments(
                        `team:${teamId}`,
                        att.map((it) => ({
                            id: it.id,
                            name: it.name,
                            size: it.size,
                            mediaType: it.mediaType,
                            status: it.status,
                            ...(it.hostPath !== undefined ? { hostPath: it.hostPath } : {}),
                            ...(it.error !== undefined ? { error: it.error } : {}),
                        })),
                    )
                }
                if (wake !== null) setOptimisticRuns((cur) => cur.filter((o) => o.employeeId !== wake.employeeId))
            }
        })
    }

    /**
     * 等待行 = 真实运行登记（pendingRuns）∪ 乐观预测行（optimisticRuns 未被接管的）。
     * 乐观行撤掉时机：员工已回复（时间线出现该 id 的晚于预测时刻的消息）/ running 登记接管 /
     * 45s 兜底超时（后端拦截、路由失败等都不会有回复，不能永远挂着）。
     */
    const waitRows = useMemo<TeamChatRunningWire[]>(() => {
        const realIds = new Set(pendingRuns.map((r) => r.employeeId))
        const now = Date.now()
        const extra = optimisticRuns
            .filter((o) => !realIds.has(o.employeeId) && now - o.at < 45_000)
            .map((o): TeamChatRunningWire => ({ teamId, employeeId: o.employeeId, sessionId: '', startedAt: o.at, isLead: o.isLead === true, queued: 0 }))
        return extra.length === 0 ? pendingRuns : [...pendingRuns, ...extra]
    }, [pendingRuns, optimisticRuns, teamId])

    /** 乐观行清账：回复落地 / 登记接管 / 超时的行从 optimisticRuns 里撤掉（waitRows 已过滤显示）。 */
    useEffect(() => {
        if (optimisticRuns.length === 0) return
        const realIds = new Set(pendingRuns.map((r) => r.employeeId))
        const now = Date.now()
        setOptimisticRuns((cur) => {
            const next = cur.filter(
                (o) =>
                    !realIds.has(o.employeeId) &&
                    now - o.at < 45_000 &&
                    !chat.messages.some((m) => m.senderKind === 'employee' && m.senderId === o.employeeId && m.createdAt >= o.at),
            )
            return next.length === cur.length ? cur : next
        })
    }, [pendingRuns, chat.messages])

    /**
     * 唤醒占位行显隐节奏（2026-11-08 二次定版，用户口径「先把头像名字显示出来」）：
     *  - **立即显示**：等待行一出现就渲染（PENDING_SHOW_DELAY_MS=0），不再空白等后端登记；
     *    渐入动画保留（.pendingRow 的 pendingIn keyframes），不「突然蹦出来」；
     *  - **延迟隐藏**：员工回复落进时间线（waitRows 清空）那一刻占位**不立刻消失** ——
     *    先保留原占位行（drainRows），等内容全部渲染完 + 视口贴底（ResizeObserver 贴底
     *    兜底 + 消息停变 500ms 结算），再收掉。这样回复长内容/图片加载期间不会出现
     *    「占位没了、新消息还在半屏外」的断层。
     */
    const PENDING_SHOW_DELAY_MS = 0
    const PENDING_HIDE_SETTLE_MS = 500

    const [pendingShown, setPendingShown] = useState(false)
    /** 等待收尾的占位行（回复落地后短暂保留的那几行）。 */
    const [drainRows, setDrainRows] = useState<TeamChatRunningWire[]>([])
    const shownPendingRef = useRef<TeamChatRunningWire[]>([])

    /** 占位 key：计时只认「谁在等待」的组合，不因轮询心跳刷新而重置。 */
    const pendingKey = waitRows.map((r) => r.employeeId).join(',')

    useEffect(() => {
        if (waitRows.length === 0) {
            setPendingShown(false)
            return
        }
        if (PENDING_SHOW_DELAY_MS <= 0) {
            setPendingShown(true)
            return
        }
        setPendingShown(false)
        const t = window.setTimeout(() => setPendingShown(true), PENDING_SHOW_DELAY_MS)
        return () => window.clearTimeout(t)
        // waitRows 每次心跳都换引用；这里只认员工组合。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pendingKey])

    /** 回复落地 → 占位转入收尾保留（drain）；新一轮等待开始 → 清掉残留。 */
    useEffect(() => {
        if (waitRows.length > 0) {
            shownPendingRef.current = waitRows
            setDrainRows([])
            return
        }
        if (shownPendingRef.current.length > 0) {
            // 用户贴底（在看最新消息）才做收尾保留；翻历史的场景直接收掉，不打扰。
            if (chat.followRef.current) setDrainRows(shownPendingRef.current)
            shownPendingRef.current = []
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [waitRows])

    /** 收尾结算：消息（内容）停变 PENDING_HIDE_SETTLE_MS 且期间已贴底 → 收掉占位。 */
    useEffect(() => {
        if (drainRows.length === 0) return
        const t = window.setTimeout(() => setDrainRows([]), PENDING_HIDE_SETTLE_MS)
        return () => window.clearTimeout(t)
    }, [drainRows, chat.messages])

    /**
     * 贴底跟随兜底（2026-11-08 修「点进来没有移动到最下面」）：
     * hook 的滚底 effect 在消息**条数**变化那一刻触发，但首屏进群时 Markdown 正文里的
     * 图片是异步加载的、字体/高亮也会让行高后续增长 —— 等内容真正长高时视口已停在中途。
     * 用 ResizeObserver 盯滚动区的直接子元素：任何子块长高时，只要用户仍贴底
     * （nearBottomRef），就把视口按回最底部；用户向上翻了就不打扰。
     * 子元素集合随消息/占位行增减，observe 在下一个 effect 里补挂。
     */
    const roRef = useRef<ResizeObserver | null>(null)
    useEffect(() => {
        if (typeof ResizeObserver === 'undefined') return
        const ro = new ResizeObserver(() => {
            const el = scrollRef.current
            if (el === null || !nearBottomRef.current) return
            el.scrollTop = el.scrollHeight
        })
        roRef.current = ro
        // 同时盯滚动容器自身（2026-11-13）：输入框随内容长到 12 行会把消息区压矮，
        // 容器尺寸变化**不发 scroll 事件**，只盯子元素会漏掉这次 → 表现为「滚不到最下面」。
        // 观察容器本身不会因写 scrollTop 而回环（改 scrollTop 不改变元素尺寸）。
        const box = scrollRef.current
        if (box !== null) ro.observe(box)
        return () => {
            ro.disconnect()
            roRef.current = null
        }
    }, [])
    useEffect(() => {
        const el = scrollRef.current
        const ro = roRef.current
        if (el === null || ro === null) return
        for (const child of Array.from(el.children)) ro.observe(child)
    }, [chat.messages.length, pendingShown, drainRows.length > 0])

    /** 占位行出现/收尾保留期间贴底一次（仅贴底跟随开启时；不打断用户翻历史）。 */
    useEffect(() => {
        if (!chat.followRef.current) return
        const el = chat.bottomRef.current
        if (el) el.scrollIntoView({ block: 'end' })
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pendingShown, drainRows.length > 0])

    /**
     * 切群重置贴底状态（2026-11-08 修「点进群聊还是不在最底部」）：
     * followRef / nearBottomRef 是**跨群存活**的 ref —— 在 A 群向上翻过历史（follow=false），
     * 切进 B 群后 hook 的滚底 effect 和 ResizeObserver 全被这组旧值拦住，进群就停在中途。
     * 点进一个群聊 = 一次全新的「看最新」，贴底状态必须归零。
     */
    useEffect(() => {
        nearBottomRef.current = true
        chat.followRef.current = true
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [teamId])

    /**
     * 首屏落地强制贴底（2026-11-08 二次修复，不看 followRef）：
     * load() 完成那刻消息一次性挂载，但 Markdown 里的图片是异步加载、字体/高亮还会让行高
     * 后续增长 —— hook 的滚底 effect 只在条数变化瞬间跑一次，之后全靠 ResizeObserver 兜底；
     * 而 RO 只在「nearBottom=true」时才动视口。这里在每次 load 完成（进群/切群）时直接把
     * 滚动区摁到最底部并重置贴底标记，保证「点进来 = 在最下面」。
     */
    const wasLoadingRef = useRef(false)
    useEffect(() => {
        if (wasLoadingRef.current && !chat.loading) {
            const el = scrollRef.current
            if (el !== null) {
                el.scrollTop = el.scrollHeight
                nearBottomRef.current = true
                chat.followRef.current = true
            }
        }
        wasLoadingRef.current = chat.loading
    }, [chat.loading])

    return (
        <div className={styles.chatWrap}>
            {/* 右侧分屏（与主程序 Chat 页同一份实现）：左列 = 整个群聊（tab / 消息流 / 输入区），
                右列 = 分屏横条 + 正文。左列被标成 `data-dasep-chat-messages`（SplitLayout 默认打），
                因此只有消息区里的网址 / 文件会在分屏打开，其余入口仍走系统程序。 */}
            <SplitLayout workspace={split} renderCustom={renderSplitCustom}>
            {title !== undefined && <div className={shared.msgTitle}>{title}</div>}
            {/* 对话 / 推理链路 双档 tab（与单聊 ChatPanel 同口径）；分屏开关贴右 */}
            <div className={styles.teamTabRow}>
            <div className={shared.chatTabs}>
                <button
                    type="button"
                    className={view === 'chat' ? `${shared.chatTab} ${shared.chatTabActive}` : shared.chatTab}
                    onClick={() => setView('chat')}
                >
                    对话
                </button>
                <button
                    type="button"
                    className={view === 'chain' ? `${shared.chatTab} ${shared.chatTabActive}` : shared.chatTab}
                    onClick={() => setView('chain')}
                >
                    推理链路
                </button>
            </div>
                {/* 右侧分屏开关：与主程序对话标题栏那颗同款（展开态高亮）。 */}
                <button
                    type="button"
                    className={split.open ? `${styles.splitToggle} ${splitCss.toggleOn}` : styles.splitToggle}
                    title={split.open ? '收起分屏' : '展开分屏（回复里的网址 / 文件在右侧打开）'}
                    aria-label={split.open ? '收起分屏' : '展开分屏'}
                    aria-pressed={split.open}
                    onClick={split.toggle}
                >
                    <ChatPaneIconSplit />
                </button>
            </div>
            {/* 待确认派发条（2026-12-01）：@ 指派的人明显不擅长时，任务会落成
                `dispatch_state='proposed'`。这条与任务板**读同一行、走同一个
                taskDispatchReview(revision CAS)** —— 谁先处理，另一处刷新即消失，
                不需要额外的状态同步。transport 不支持时不渲染（员工侧复用本组件）。 */}
            {view === 'chat' && pendingDispatch.length > 0 && (
                <div className={styles.pdBar}>
                    <div className={styles.pdHead}>
                        <span className={styles.pdTitle}>待确认派发 · {pendingDispatch.length}</span>
                        <span className={styles.pdSub}>与任务板同步；这里定了那边就消失</span>
                    </div>
                    {dispatchError !== null && (
                        <button type="button" className={styles.pdError} onClick={() => setDispatchError(null)}>
                            {dispatchError}（点此关闭）
                        </button>
                    )}
                    {pendingDispatch.map((t) => {
                        const ownerName = t.ownerId === null ? '未指定' : (members?.find((m) => m.id === t.ownerId)?.name ?? '成员')
                        const busy = dispatchBusy === t.id
                        return (
                            <div key={t.id} className={styles.pdItem}>
                                <div className={styles.pdItemMain}>
                                    <div className={styles.pdItemTitle} title={t.title}>{t.title}</div>
                                    <div className={styles.pdItemMeta}>
                                        拟派给 {ownerName} · 职责描述与任务不匹配，尚未叫醒他
                                    </div>
                                </div>
                                {rejectingId === t.id ? (
                                    <div className={styles.pdRejectRow}>
                                        <input
                                            className={styles.pdRejectInput}
                                            value={rejectNote}
                                            autoFocus
                                            placeholder="驳回原因（会原样告诉派活的人，别只写「不批」）"
                                            onChange={(e) => setRejectNote(e.target.value)}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter' && rejectNote.trim() !== '' && !busy) void reviewDispatch(t, 'reject', rejectNote.trim())
                                                if (e.key === 'Escape') { setRejectingId(null); setRejectNote('') }
                                            }}
                                        />
                                        <button
                                            type="button"
                                            className={styles.pdBtn}
                                            disabled={busy || rejectNote.trim() === ''}
                                            onClick={() => void reviewDispatch(t, 'reject', rejectNote.trim())}
                                        >
                                            {busy ? '提交中…' : '确认驳回'}
                                        </button>
                                        <button
                                            type="button"
                                            className={styles.pdBtnGhost}
                                            disabled={busy}
                                            onClick={() => { setRejectingId(null); setRejectNote('') }}
                                        >
                                            取消
                                        </button>
                                    </div>
                                ) : creatingId === t.id ? (
                                    /* 建人确认（持久写入必须先说清后果）：岗位由任务内容预填，
                                       沙箱固定可读写 —— 只读岗位正是这次派不动的根因。 */
                                    <div className={styles.pdRejectRow}>
                                        <span className={styles.pdConfirmText}>
                                            按任务预填岗位建一名可读写员工，加入本群并直接开工？
                                        </span>
                                        <button
                                            type="button"
                                            className={styles.pdBtn}
                                            disabled={busy}
                                            onClick={() => void createAssignee(t)}
                                        >
                                            {busy ? '创建中…' : '确认建人'}
                                        </button>
                                        <button
                                            type="button"
                                            className={styles.pdBtnGhost}
                                            disabled={busy}
                                            onClick={() => setCreatingId(null)}
                                        >
                                            取消
                                        </button>
                                    </div>
                                ) : (
                                    <div className={styles.pdActs}>
                                        <button type="button" className={styles.pdBtn} disabled={busy} onClick={() => void reviewDispatch(t, 'approve')}>
                                            {busy ? '处理中…' : '仍派给他'}
                                        </button>
                                        {/* 换人不在这里造第二套 UI：直接进任务详情页改派（同一个 taskReassign）。 */}
                                        {onOpenTask !== undefined && (
                                            <button type="button" className={styles.pdBtnGhost} onClick={() => onOpenTask(t.id, t.title)}>
                                                换人
                                            </button>
                                        )}
                                        {transport.dispatchCreateAssignee !== undefined && (
                                            <button
                                                type="button"
                                                className={styles.pdBtnGhost}
                                                disabled={busy}
                                                title="按任务内容新建一名能读写文件的员工，加入本群并直接承接这条任务"
                                                onClick={() => { setCreatingId(t.id); setRejectingId(null) }}
                                            >
                                                建人
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            className={styles.pdBtnGhost}
                                            disabled={busy}
                                            onClick={() => { setRejectingId(t.id); setRejectNote('') }}
                                        >
                                            驳回
                                        </button>
                                    </div>
                                )}
                            </div>
                        )
                    })}
                </div>
            )}
            {view === 'chain' ? (
                /* 推理链路（2026-11-04 平铺版）：上段 = 全员会话条目按时间归并的**一条**链路
                   （不按人分组，条目带员工名徽标）；下段 = 推理过程原文聚合。 */
                <div className={styles.chainWrap}>
                    {chainLoader !== undefined && (
                        chainLoading ? (
                            <div className={styles.hint}>加载链路中…</div>
                        ) : chainSessions !== null && chainSessions.length > 0 ? (
                            (() => {
                                /**
                                 * 平铺合并（2026-11-04 用户反馈「不要按人分组」）：把各成员会话
                                 * （群聊专用会话 + 本群任务会话 —— 后者回复经任务播报进群，
                                 * 不算进来小丽的群内回复就没有链路）的条目按发生时间归并成
                                 * **一条**时间线，交给同一个 ChainLog（prompt 自然切轮 + token 汇总）。
                                 * 每条带 `actor` 员工名徽标区分归属（ChainLog 标题行尾渲染）。
                                 */
                                const merged = chainSessions
                                    .flatMap((s) => {
                                        const mem = (members ?? []).find((m) => m.id === s.employeeId)
                                        const actor = employeeDisplayName(mem, mem?.name ?? s.employeeId.slice(0, 8))
                                        // DSH 逐事件回放（7 类条目齐全）优先；快照拉不到时回退镜像链。
                                        return (s.entries ?? teamChainEntriesOf(s.messages)).map((e) => ({ ...e, actor }))
                                    })
                                    // 各会话的 seq 独立从头计，ChainLog 拿 seq 当 React key —— 合并后必须重编号防撞键。
                                    .sort((a, b) => a.at - b.at || a.seq - b.seq)
                                    .map((e, i) => ({ ...e, seq: i + 1 }))
                                return merged.length === 0
                                    ? <div className={styles.hint}>暂无上下文链路记录</div>
                                    : /* embedded：外层 .chainWrap 已负责滚动，别再套一层固定高度+内部滚动条；
                                         defaultOpenTurn="last"：进 tab 直接摊开最新一轮的调用明细（主程序同款）。 */
                                      <ChainLog chain={merged} embedded defaultOpenTurn="last" />
                            })()
                        ) : (
                            <div className={styles.hint}>暂无上下文链路记录</div>
                        )
                    )}
                    {/* 推理过程与调用明细（2026-11-08 二次改版）：
                        每条 <reasoning> 消息对应一次**独立**模型调用。以前这里只平铺 thinking
                        原文（上段 ChainLog 的 reply 只收 type=text 块，不收 thinking），用户实报
                        「下面的那些没有模型调用链路」。现在每条按「同一员工 + 落库时间窗」把该次
                        调用的 7 类条目找出来挂一份 ChainLog；thinking 原文收进 <details>。
                        整块仍默认折叠，避免长正文把上段的轮次挤出首屏。 */}
                    <button
                        type="button"
                        className={styles.chainSectionToggle}
                        aria-expanded={reasoningOpen}
                        onClick={() => setReasoningOpen((v) => !v)}
                    >
                        <span className={styles.chainSectionCaret} data-open={reasoningOpen ? 'true' : undefined}>›</span>
                        <span className={styles.chainSectionHead}>推理过程与调用明细（不进对话时间线）</span>
                        <span className={styles.chainSectionCount}>{reasoningMsgs.length} 次调用</span>
                    </button>
                    {reasoningOpen && (
                        reasoningMsgs.length === 0 ? (
                            <div className={styles.hint}>暂无推理过程记录</div>
                        ) : (
                            reasoningMsgs.map((m) => {
                                const body = REASONING_RE.exec(m.content)?.[1] ?? ''
                                // 展示名统一 `昵称（名字）`；成员已退群/查不到 → 回落消息里的快照名
                                const author = m.senderKind === 'employee'
                                    ? employeeDisplayName(members?.find((mm) => mm.id === m.senderId), m.senderName !== '' ? m.senderName : '员工')
                                    : (m.senderName ?? '我')
                                // 真人消息 / 播报不产生模型调用；员工消息才去链数据里找该轮明细。
                                const entries = m.senderKind === 'employee' ? reasoningChainOf(m.senderId, m.createdAt) : []
                                return (
                                    <div key={m.id} className={styles.chainCard}>
                                        <div className={styles.chainCardHead}>
                                            <span className={styles.chainAuthor}>{author}</span>
                                            <span className={styles.chainTime}>{timeLabel(m.createdAt)}</span>
                                        </div>
                                        <div className={styles.chainCardSummary}>
                                            {entries.length > 0
                                                ? reasoningSummary(entries)
                                                : '调用明细未接入（该轮 DSH 快照未取到）'}
                                        </div>
                                        {entries.length > 0 && (
                                            <ChainLog chain={entries} embedded defaultOpenTurn="all" />
                                        )}
                                        <details className={styles.chainThinking}>
                                            <summary>思考原文 · {body.length} 字</summary>
                                            <pre className={styles.chainBody}>{body}</pre>
                                        </details>
                                    </div>
                                )
                            })
                        )
                    )}
                </div>
            ) : (
            <div className={styles.scroll} ref={attachScrollRef} onScroll={onScroll} onWheel={armUserScroll} onTouchMove={armUserScroll} onPointerDown={armUserScroll}>
                {chat.loading && chat.messages.length === 0 && <TeamHistorySkeletonBlock />}
                {/* {!chat.loading && chat.messages.length === 0 && (
                    <div className={styles.hint}>暂无消息，群聊讨论从这里开始。</div>
                )} */}
                {chat.hasMore && chat.messages.length > 0 && (
                    <button
                        type="button"
                        className={styles.more}
                        disabled={chat.loadingMore}
                        onClick={onLoadMore}
                    >
                        {chat.loadingMore ? '加载中…' : '加载更早'}
                    </button>
                )}
                {/* 任务内链回调（2026-11-04）：正文里 `[「标题」](dasep-task://id)` 点击 → onOpenTask 跳详情。 */}
                <MarkdownTaskLinkContext.Provider value={taskLinkCtx}>
                {chat.messages.map((m) => {
                    const card = taskCards.get(m.id) ?? m.mockUi ?? null
                    // 推理过程消息（2026-11-04）：对话时间线**不渲染**（客户不该看到思考过程），
                    // 只在「推理链路」tab 聚合。多选预选也已剔除（见 enterSelect）。
                    if (REASONING_RE.test(m.content)) return null
                    // Agent 状态标记（2026-11-06 方案 A）：终态/压缩 → 居中状态行（不进气泡）。
                    const agentStatus = parseAgentStatus(m.content)
                    if (agentStatus !== null) {
                        // 2026-11-07：压缩完全静默 —— 历史库里旧的 compacted 状态行也不再渲染。
                        if (agentStatus.kind === 'compacted') return null
                        const statusName =
                            m.senderKind === 'employee'
                                ? (members?.find((mm) => mm.id === m.senderId)?.name ?? (m.senderName !== '' ? m.senderName : '成员'))
                                : (m.senderName !== '' ? m.senderName : '成员')
                        const statusAvatarId = m.senderKind === 'employee' ? (avatarIdOf.get(m.senderId) ?? null) : null
                        return (
                            <AgentStatusRow
                                key={m.id}
                                marker={agentStatus}
                                name={statusName}
                                avatarId={statusAvatarId}
                                time={m.createdAt}
                                selected={selIds.has(m.id)}
                                selMode={selMode}
                                onToggleSel={() => toggleSel(m.id)}
                            />
                        )
                    }
                    if (isMine(m)) {
                        /* 自己：右侧气泡 + 时间 + 悬浮显隐的 复制/引用/删除（与左侧 AI 消息同一套交互，2026-11-01） */
                        const parsed = splitQuotes(askBody(m.content))
                        const mineSelected = selIds.has(m.id)
                        const copyMine = () => {
                            navigator.clipboard?.writeText(parsed.body !== '' ? parsed.body : askBody(m.content)).then(() => {}, () => {})
                        }
                        return (
                            <div
                                key={m.id}
                                data-msgid={m.id}
                                className={styles.tmRowMine}
                                onClick={selMode ? () => toggleSel(m.id) : undefined}
                                style={selMode ? { cursor: 'pointer' } : undefined}
                            >
                                {/* 引用卡搬到气泡**外面**、气泡上方（2026-12-01，与主程序同构）：
                                    品牌色气泡里塞浅色卡会糊成一片；引用是「这条消息在回什么」，
                                    不属于正文，点卡片可跳回被引用的原消息。 */}
                                {parsed.quotes.length > 0 && (
                                    <div className={styles.tmQuotesMine}>
                                        {parsed.quotes.map((q, i) => quoteCardOf(q, `${q.messageId ?? 'q'}-${i}`))}
                                    </div>
                                )}
                                {(parsed.body !== '' || parsed.quotes.length === 0) && (
                                    <div className={styles.tmBubbleMine}>
                                        {parsed.body !== '' ? <MarkdownText text={linkifyTaskTitles(parsed.body, m)} /> : null}
                                    </div>
                                )}
                                <div className={styles.tmMetaRow}>
                                    <div className={styles.tmTime}>{timeLabel(m.createdAt)}</div>
                                    {!selMode && (
                                        <div className={styles.tmActRow}>
                                            <button type="button" className={msg.aiAct} data-tip="复制" aria-label="复制" onClick={copyMine}>
                                                {ICONS['copy']}
                                            </button>
                                            {/* 2026-12-01：真人自己的消息也支持引用回复（原来只有数字员工有）。
                                                判据与左侧一致：剥掉引用块/ask 包装后没有正文就不给按钮。 */}
                                            {parsed.body.trim() !== '' && (
                                                <button
                                                    type="button"
                                                    className={msg.aiAct}
                                                    data-tip="引用回复"
                                                    aria-label="引用回复"
                                                    onClick={() => quoteReply(m)}
                                                >
                                                    {ICONS['reply']}
                                                </button>
                                            )}
                                            {canDelete && (
                                                <button
                                                    type="button"
                                                    className={msg.aiAct}
                                                    data-tip="删除"
                                                    aria-label="删除"
                                                    onClick={() => enterSelect(m.id)}
                                                >
                                                    {ICONS['trash']}
                                                </button>
                                            )}
                                        </div>
                                    )}
                                </div>
                                {selMode && (
                                    <div className={msg.meCheck}>
                                        <SelBox on={mineSelected} />
                                    </div>
                                )}
                            </div>
                        )
                    }
                    /* 他人：左侧头像 + 名字头行（与单聊 AI 消息同一套类，逐像素同源）。
                       数字员工 = @ 悬浮 + 复制/引用/元数据/设置/删除按钮 + 描述副标题；
                       真人/助理 = 同布局但只有复制/引用/删除（无 @/元数据/设置/描述）。 */
                    const isEmp = m.senderKind === 'employee'
                    // 系统侧发言（闭环通知 / 助理回执 / 看板调度…）挂系统零 UUID，不是在册员工 → 中性通知样式。
                    const isSys = !isEmp && isSystemMessage(m.senderKind, m.senderId)
                    const storedName = m.senderName !== '' ? m.senderName : '成员'
                    // 员工消息显示名实时解析：员工改名后历史消息也显示当前名字（快照名仅回落）。
                    const name = isEmp ? (nameById.get(m.senderId) ?? storedName) : storedName
                    const desc = isEmp ? (descByName.get(name) ?? null) : null
                    const nick = isEmp ? (nicknameByName.get(name) ?? null) : null
                    const avId = isEmp ? (avatarIdOf.get(m.senderId) ?? null) : null
                    const parsed = splitQuotes(askBody(m.content))
                    const copy = () => {
                        navigator.clipboard?.writeText(parsed.body !== '' ? parsed.body : askBody(m.content)).then(
                            () => {},
                            () => {},
                        )
                    }
                    return (
                        <div
                            key={m.id}
                            data-msgid={m.id}
                            className={msg.aiRow}
                            onClick={selMode ? () => toggleSel(m.id) : undefined}
                            style={selMode ? { cursor: 'pointer' } : undefined}
                        >
                            {selMode && <SelBox on={selIds.has(m.id)} />}
                            {/* 头像：数字员工点击 = @；真人不带点击 */}
                            {isEmp ? (
                                <span
                                    className={msg.aiAvatar}
                                    role="button"
                                    tabIndex={0}
                                    title={selMode ? undefined : '点击 @TA'}
                                    onClick={() => { if (selMode) { toggleSel(m.id); return } mention(name) }}
                                    onKeyDown={(e) => e.key === 'Enter' && mention(name)}
                                >
                                    <SenderAvatar avatarId={avId} name={name} />
                                </span>
                            ) : (
                                <span className={msg.aiAvatar}>{isSys ? <SystemAvatar /> : <SenderAvatar avatarId={avId} name={name} />}</span>
                            )}
                            <div className={msg.aiMain}>
                                <div className={msg.aiHead}>
                                    {/* 展示名统一 **昵称（名字）**（2026-11-02，与单聊/左栏/@ 候选同口径）：
                                        有昵称 → 主名显示昵称、括号补名字；没昵称 → 只显示名字。
                                        点击 @ 的仍是**裸名字**（下游按名字匹配），不是展示名。 */}
                                    {isEmp ? (
                                        <span
                                            className={msg.aiName}
                                            title={selMode ? undefined : '点击 @TA'}
                                            style={selMode ? undefined : { cursor: 'pointer' }}
                                            onClick={() => { if (!selMode) mention(name) }}
                                        >
                                            {nick !== null ? nick.trim() : name}
                                        </span>
                                    ) : isSys ? (
                                        <span className={styles.tmPlainName}>
                                            系统通知
                                            {name !== '' && name !== '系统通知' && (
                                                <span className={styles.tmSysSub}>（{name}）</span>
                                            )}
                                        </span>
                                    ) : (
                                        <span className={styles.tmPlainName}>{name}</span>
                                    )}
                                    {/* 名字后「（名字）」：员工设置了昵称（且与名字不同）才渲染。
                                        2026-11-26：括号里的名字同样可点 @（与主名同一动作）。 */}
                                    {nick !== null && nick.trim() !== '' && nick.trim() !== name && (
                                        <span
                                            className={msg.aiNick}
                                            title={selMode ? undefined : '点击 @TA'}
                                            style={selMode ? undefined : { cursor: 'pointer' }}
                                            onClick={() => { if (!selMode) mention(name) }}
                                        >（{name}）</span>
                                    )}
                                    <span className={msg.aiTime}>{timeLabel(m.createdAt)}</span>
                                    {isEmp && !selMode && (
                                        <div className={msg.aiActions}>
                                            <button
                                                type="button"
                                                className={msg.aiAct}
                                                data-tip="复制正文"
                                                aria-label="复制"
                                                onClick={copy}
                                            >
                                                {ICONS['copy']}
                                            </button>
                                            {/* 引用回复（2026-11-12）：没有正文的消息不渲染这颗按钮 ——
                                                引用空内容只会得到输入盒上沿一条空引用条。
                                                判据用 parse 后的正文（剥掉 ask 包装与引用块）。 */}
                                            {parsed.body.trim() !== '' && (
                                                <button
                                                    type="button"
                                                    className={msg.aiAct}
                                                    data-tip="引用回复"
                                                    aria-label="引用回复"
                                                    onClick={() => quoteReply(m)}
                                                >
                                                    {ICONS['reply']}
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                className={msg.aiAct}
                                                data-tip={metaTipOf(m.id)}
                                                aria-label="复制元数据"
                                                onClick={() => copyMeta(m, name)}
                                            >
                                                {ICONS['info']}
                                            </button>
                                            {/* 设置（2026-11-09）：与左栏员工「… → 设置」同一条链路，
                                                按消息 senderId 打开该员工的向导编辑页；父级未注入则不渲染。 */}
                                            {onOpenEmployeeSettings !== undefined && (
                                                <button
                                                    type="button"
                                                    className={msg.aiAct}
                                                    data-tip="设置员工"
                                                    aria-label="设置员工"
                                                    onClick={() => onOpenEmployeeSettings(m.senderId)}
                                                >
                                                    {ICONS['gear']}
                                                </button>
                                            )}
                                            {canDelete && (
                                                <button
                                                    type="button"
                                                    className={msg.aiAct}
                                                    data-tip="删除消息（多选）"
                                                    aria-label="删除"
                                                    onClick={() => enterSelect(m.id)}
                                                >
                                                    {ICONS['trash']}
                                                </button>
                                            )}
                                        </div>
                                    )}
                                    {/* 左侧真人/助理消息（2026-11-01）：hover 显隐 复制/引用/删除 —— 与数字员工行同一套交互。
                                        2026-12-01：补上引用回复（此前只有数字员工有）；多选模式下隐藏（checkbox 接管）。 */}
                                    {!isEmp && !selMode && (
                                        <div className={msg.aiActions}>
                                            <button
                                                type="button"
                                                className={msg.aiAct}
                                                data-tip="复制"
                                                aria-label="复制"
                                                onClick={copy}
                                            >
                                                {ICONS['copy']}
                                            </button>
                                            {/* 与数字员工同判据：剥掉引用块/ask 包装后没有正文不给按钮 */}
                                            {parsed.body.trim() !== '' && (
                                                <button
                                                    type="button"
                                                    className={msg.aiAct}
                                                    data-tip="引用回复"
                                                    aria-label="引用回复"
                                                    onClick={() => quoteReply(m)}
                                                >
                                                    {ICONS['reply']}
                                                </button>
                                            )}
                                            {canDelete && (
                                                <button
                                                    type="button"
                                                    className={msg.aiAct}
                                                    data-tip="删除"
                                                    aria-label="删除"
                                                    onClick={() => enterSelect(m.id)}
                                                >
                                                    {ICONS['trash']}
                                                </button>
                                            )}
                                        </div>
                                    )}
                                </div>
                                {/* 描述副标题：名字下方一行（数字员工的岗位/角色；空则不渲染） */}
                                {desc !== null && <span className={msg.aiDesc} title={desc}>{desc}</span>}
                                {/* 正文：无边框无背景，正常显示文本（历史消息带 <quote> 时先渲染摘录行） */}
                                <div className={styles.tmText}>
                                    {parsed.quotes.length > 0 && (
                                        <div className={styles.tmQuotes}>
                                            {parsed.quotes.map((q, i) => quoteCardOf(q, `${q.messageId ?? 'q'}-${i}`))}
                                        </div>
                                    )}
                                    {/* 正文：与单聊同一套 MarkdownText（2026-11-04，修「群里 markdown 没转化」）；带 taskIds 的播报标题转任务内链 */}
                                    {parsed.body !== '' ? <MarkdownText text={linkifyTaskTitles(parsed.body, m)} /> : null}
                                    {/* 「目标不可用」回执 → 转交按钮（2026-11-03）：
                                        @ 的人停用/已删时后端回执里附原文，这里给一键交给管家判定，
                                        省得真人重敲一遍。转交成功后按钮变灰（同一条不重复投喂）。 */}
                                    {!selMode && parsed.body.includes(UNAVAILABLE_RECEIPT_MARK) && transport.transfer !== undefined && (
                                        <div className={styles.tmTransferRow}>
                                            <button
                                                type="button"
                                                className={styles.tmTransferBtn}
                                                disabled={transferringId === m.id || transferredIds.has(m.id)}
                                                onClick={() => transferToLead(m.id, parsed.body)}
                                            >
                                                {transferredIds.has(m.id) ? '已转交' : transferringId === m.id ? '转交中…' : '转交给管家'}
                                            </button>
                                        </div>
                                    )}
                                    {/* MCP-UI 预埋：群聊消息目前是 SQLite 纯文本、无工具数据源，mockUi 恒为 null 不渲染；
                                        后端补齐工具调用数据后即可直接亮起，与单聊同一套组件（受「聊天页面表单展示模式」控制）。 */}
                                    {/* 任务拆分卡片（本次派发的那批任务 + 实时状态）优先；
                                        其余 MCP-UI 为预埋位（群聊消息无工具源，通常为 null）。 */}
                                    {card && (
                                        <div style={{ marginTop: 10 }}>
                                            <McpUiRenderer
                                                toolName={card.toolName}
                                                html={card.html}
                                                toolInput={card.toolInput}
                                                defaultExpanded={card.defaultExpanded}
                                            />
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    )
                })}
                {/* 唤醒占位行（2026-10-31 → 2026-11-08 快速识别）：与单聊 pendingRow 同款范式
                    （chat-messages.module.scss 同一套类，渐入动画 shared）。头像 + 名字（含昵称）+ 呼吸点 +
                    「准备中…」；数据源 = 本地点名预测（发送瞬间先画，零等待）∪ 后端 running 登记接管；
                    员工回复落地后先保留（收尾）等内容渲染完 + 贴底再消失。 */}
                {(pendingShown ? waitRows : drainRows).map((r) => {
                    const mem = (members ?? []).find((m) => m.id === r.employeeId)
                    // 2026-12-02：新建员工被即时派活时 members 快照未刷新，查不到会显示「成员」。
                    // running wire 带后端查到的权威名，优先用它；乐观行（无 employeeName）仍走成员表。
                    const name = r.employeeName?.trim() !== '' && r.employeeName !== undefined
                        ? r.employeeName
                        : (mem?.name ?? '成员')
                    const nick = mem?.nickname ?? null
                    const avId = mem?.avatar ?? null
                    return (
                        <div key={`pending-${r.employeeId}`} className={msg.pendingRow}>
                            {/* 占位行的头像 / 名字与已落库消息同一口径（2026-11-26）：
                                有成员记录才可点 —— 点了把「@名字」追加进输入框。
                                此前这里只有 hover 的 @ 前缀提示（.aiName::before），
                                却没绑 onClick，点了没反应。 */}
                            {mem !== undefined ? (
                                <span
                                    className={msg.aiAvatar}
                                    role="button"
                                    tabIndex={0}
                                    title="点击 @TA"
                                    onClick={() => mention(name)}
                                    onKeyDown={(e) => e.key === 'Enter' && mention(name)}
                                >
                                    <SenderAvatar avatarId={avId} name={name} />
                                </span>
                            ) : (
                                <span className={msg.aiAvatar}><SenderAvatar avatarId={avId} name={name} /></span>
                            )}
                            <div className={msg.aiMain}>
                                <div className={msg.aiHead}>
                                    {/* 同一口径：昵称（名字） */}
                                    {mem !== undefined ? (
                                        <span
                                            className={msg.aiName}
                                            title="点击 @TA"
                                            style={{ cursor: 'pointer' }}
                                            onClick={() => mention(name)}
                                        >
                                            {nick != null && nick.trim() !== '' ? nick.trim() : name}
                                        </span>
                                    ) : (
                                        <span className={msg.aiName}>{nick != null && nick.trim() !== '' ? nick.trim() : name}</span>
                                    )}
                                    {nick != null && nick.trim() !== '' && nick.trim() !== name && (
                                        <span className={msg.aiNick}>（{name}）</span>
                                    )}
                                </div>
                                <div className={msg.thinking}>
                                    <span className={msg.thinkingDot} />
                                    {/* 排队条数（2026-11-03 FIFO）：忙碌期间纯 @ 的新需求入队，
                                        这里直接说清「手上还有几条」，省得真人再问一遍进度。 */}
                                    {/* 执行阶段文案（2026-11-14 关键节点状态）：乐观预测行（还没登记到
                                        运行会话）=「准备中…」；已登记 =「思考执行中…」（投喂已受理、
                                        员工会话正在执行）；Lead 保持「分析分派中…」（它在做路由/分派，
                                        不是普通回复）。群聊消息落 SQLite、拿不到 turn 事件流，
                                        这是现有数据源下能区分的两档关键节点。
                                        2026-11-25：文案走 .thinkingText 动态扫光（与主程序执行块同一套），
                                        排队/停止等附属物仍静态。 */}
                                    <span className={msg.thinkingText}>
                                        {r.isLead ? leadStageText(r, chat.messages, Date.now()) : (r.sessionId !== '' ? '思考执行中…' : '准备中…')}
                                    </span>
                                    {r.queued > 0 && <span className={styles.tmQueueHint}>（还有 {r.queued} 条排队）</span>}
                                    {/* 群聊叫停（2026-11-06 方案 A·③）：打断该员工当前轮 ——
                                        部分已聚合回复照常进群 + turn/end aborted 落「回复中断」状态行。
                                        乐观预测行（sessionId 为空 = 后端还没登记）没有可打断的轮，不出停止钮。 */}
                                    {chat.canStopRunning && r.sessionId !== '' && (
                                        <button
                                            type="button"
                                            className={msg.aiAct}
                                            data-tip="停止"
                                            aria-label="停止"
                                            title="停止该员工的当前回复"
                                            onClick={() => void chat.stopRunning(r.employeeId)}
                                        >
                                            {ICONS['stop']}
                                        </button>
                                    )}
                                </div>
                            </div>
                        </div>
                    )
                })}
                </MarkdownTaskLinkContext.Provider>
                {/* 贴底锚点（useTeamChat 在消息数变化时 scrollIntoView） */}
                <div ref={chat.bottomRef} />
            </div>
            )}
            {chat.error !== null && <div className={shared.msgError}>{chat.error}</div>}
            {/* 输入盒锚点：回到底部按钮相对输入盒定位（bottom: calc(100% + 12px)），
                附件横条 / 引用条把输入盒撑高时按钮自动跟着上移，不再与输入框重叠。 */}
            <div className={styles.composerAnchor}>
                {/* 多选操作条（2026-11-01，对齐主程序 MessageSelectionBar）：左「已选 N 条」、
                    右红色胶囊「删除」、最右 ✕ 关闭。挂在输入盒上方（不遮挡输入）。 */}
                {selMode && (
                    <div className={msg.selBarStatic}>
                        <div className={msg.selAll}>
                        <button
                            type="button"
                            className={msg.selAllBox}
                            aria-label={allSelected ? '取消全选' : '全选'}
                            onClick={toggleAll}
                        >
                            <SelBox on={allSelected} />
                        </button>
                        <span className={msg.selAllLabel} onClick={toggleAll}>全选</span>
                    </div>
                    <span className={msg.selCount}>已选 <b>{selIds.size}</b> 条</span>
                        <div className={msg.selActions}>
                            <button
                                type="button"
                                className={`${msg.selBtn} ${msg.selBtnDanger}`}
                                disabled={selIds.size === 0 || deleting}
                                onClick={requestDelete}
                            >
                                <span className={msg.selBtnIcon}>{ICONS['trash']}</span>
                                {deleting ? '删除中…' : '删除'}
                            </button>
                        </div>
                        <button type="button" className={msg.selClose} aria-label="关闭" onClick={exitSelect}>✕</button>
                    </div>
                )}
                {/* 回到底部：相对输入盒定位（撑高自动上移），不再重叠 */}
                {showDown && chat.messages.length > 0 && (
                    <button type="button" className={styles.downBtn} title="回到底部" onClick={toBottom}>
                        {ICONS['down']}
                    </button>
                )}
            {/* 输入盒与单聊同款（共用 ChatComposer）：Enter 发送 / Shift+Enter 换行；
                回形针 + 附件横条 + 引用条 + @ 弹层与单聊同一套组件。
                **多选删除时整块收起**（2026-11-02）：输入区让位给「已选 N 条 / 取消 / 删除」操作条，
                与主程序对话窗口、员工单聊一致。 */}
            {!selMode && (
            <>
            {/* 2026-12-02：问询卡不再 absolute 悬浮盖住消息区，改成文档流卡片插在消息流与
                输入盒之间 —— 卡片多高，上面的聊天内容就被撑上去多少（真人不丢上下文）。 */}
            <UserQuestionLayer
                placement="inline"
                className={styles.askFlow}
                scopes={[teamId, ...chat.running.map((r) => r.sessionId), 'global']}
            />
            <ChatComposer
                value={chat.draft}
                onChange={chat.setDraft}
                caretToEndToken={caretToEndToken}
                onSend={(composed) => sendNow(composed)}
                placeholder="输入消息…（可点右侧回形针添加附件）"
                sendDisabled={chat.sending || (chat.draft.trim() === '' && attachments.items.length === 0 && foldCount === 0)}
                onFoldedChange={setFoldCount}
                busy={chat.sending}
                onPickFiles={attachments.addFiles}
                onPasteFiles={(files) => {
                    if (files.length === 0) return false
                    attachments.addFiles(files)
                    return true
                }}
                attachmentsSlot={
                    <ComposerAttachments
                        items={attachments.items}
                        onRemove={attachments.remove}
                        onHeight={setAttachRailH}
                    />
                }
                attachRailHeight={attachRailH}
                quote={quoteItems}
                // 输入 @ 弹数字员工层（本群聊成员），选中即写入 `@名字 `
                mentionItems={mentionItems}
                loadTaskRefs={transport.taskRefs === undefined ? undefined : (query) => transport.taskRefs!(teamId, query)}
                overlay={
                    <ApprovalAskLayer
                        scopes={chat.running.map((r) => r.sessionId)}
                        proxyEnabled={leadProxyEnabled}
                    />
                }
            />
            </>
            )}
            </div>
            {/* 确认删除弹窗（2026-11-01，对齐主程序 ConfirmDialog）：fixed 蒙层不受容器 overflow 裁剪 */}
            {confirmOpen && (
                <div
                    className={msg.confirmOverlay}
                    onClick={(e) => { if (e.target === e.currentTarget) setConfirmOpen(false) }}
                >
                    <div className={msg.confirmPanel} role="dialog" aria-modal="true" aria-label="确认删除">
                        <div className={msg.confirmHead}>
                            <span className={msg.confirmTitle}>确认删除</span>
                            <button type="button" className={msg.confirmClose} aria-label="关闭" onClick={() => setConfirmOpen(false)}>✕</button>
                        </div>
                        <div className={msg.confirmBody}>
                            即将删除选中<b>{selIds.size}</b>条消息，删除操作<strong>不可恢复</strong>。
                            <br />
                            同时会清掉这些消息留在员工模型上下文里的记录（群聊对应员工的 DSH 会话会被重建，
                            下次在群里发言重新建立上下文）。
                        </div>
                        <div className={msg.confirmFooter}>
                            <button type="button" className={msg.confirmGhost} onClick={() => setConfirmOpen(false)}>取消</button>
                            <button type="button" className={msg.confirmDanger} disabled={deleting} onClick={() => void doDelete()}>
                                {deleting ? '删除中…' : '确认'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
            </SplitLayout>
        </div>
    )
}

/**
 * 群聊群聊历史加载骨架块（纯展示、无状态）—— 2026-10-30 把「加载中…」一行字
 * 升级成与主程序/单聊同款的骨架屏（右侧提问气泡轮廓 + 名字条 + 三行渐短文本，
 * 呼吸动画）。样式落 team-chat.module.scss（.tmHistSkel 一族）。
 */
function TeamHistorySkeletonBlock() {
    return (
        <div className={styles.tmHistSkel} aria-hidden="true">
            {[0, 1].map((i) => (
                <div key={i} className={styles.tmHistSkelTurn}>
                    <div className={styles.tmHistSkelUser} />
                    <div className={styles.tmHistSkelAi}>
                        <span className={styles.tmHistSkelName} />
                        <span className={`${styles.tmHistSkelLine} ${styles.tmHistSkelW88}`} />
                        <span className={`${styles.tmHistSkelLine} ${styles.tmHistSkelW60}`} />
                        <span className={`${styles.tmHistSkelLine} ${styles.tmHistSkelW38}`} />
                    </div>
                </div>
            ))}
        </div>
    )
}
