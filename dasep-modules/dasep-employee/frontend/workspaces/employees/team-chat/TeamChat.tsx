/**
 * TeamChat —— 团队聊天室组件（S18，dasep-employee 模块内）。
 *
 * 可复用：壳 / 模块 / 插件经 props 注入 transport（RPC 通道）与 sender（当前发送者），
 * 组件只做 消息时间线 + 游标加载更早 + 发送 + 自动滚底 + 错误呈现。
 * 不绑定任何具体渠道（员工/真人同用；员工侧「拉取参与」归 S19+）。
 *
 * 版式与单聊 EmployeeChatMessages **完全一致**（2026-10-30 二次对齐）：
 *  - 直接复用 chat-messages.module.scss 的同一套类（.aiRow/.aiHead/.aiName/...），
 *    保证字号、基线、@ 悬浮、按钮显隐与员工聊天**逐像素同源**，不再各写一份漂移；
 *  - 左侧非真人（数字员工）消息：头像（点击=@）+ 名字头行（hover 前 @ 后按钮：复制/引用回复）
 *    + 名字下描述副标题（岗位/角色）+ **无边框无背景**的正文（2026-10-30 去气泡）；
 *  - 左侧真人消息：同布局但不带 @ / 按钮 / 描述（名字不可点）；
 *  - 自己消息 = 右侧气泡 + 时间（与员工单聊的用户消息同款）；
 *  - 「回到底部」浮动圆钮：滚离底部 > 24px 出现，照抄壳 ChatHistory 口径。
 *
 * 引用回复：与员工单聊同一条链路 —— 点「引用回复」把该消息挂到输入盒上沿的引用条
 * （ChatComposer quote 属性），发送时 `encodeQuotes` 拼进正文；显示侧 `splitQuotes`
 * 把带引用的历史消息拆成「摘录行 + 正文」，气泡/正文里不露标签原文。
 * （团队消息没有 seq/messageId 跳转通路，引用条只可移除、不可点回原消息。）
 *
 * ⚠️ 团队消息**纯文本**：不套「思考执行中…」瞬态（那是 DSH 会话的流式能力，团队消息落 SQLite）。
 *
 * 附件：与单聊同一条暂存通路（useChatAttachments 按团队分桶 + ComposerAttachments 横条）。
 * ⚠️ 团队消息落 SQLite 纯文本（无 DSH 会话上传通路），发送时附件转「📎 名称 (大小)」
 * 文本行并入 content；等后端开附件列后可升级为真文件传输。
 */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { ComposerAttachments, ICONS, McpUiRenderer, useChatAttachments } from '@dasep-ai/component'
import { encodeQuotes, splitQuotes, type QuoteRef } from '@dasep-ai/common'
import { useTeamChat, type TeamChatTransport, type TeamChatSender } from './useTeamChat'
import { ChatComposer, type ComposerQuoteItem } from '../ChatComposer'
import { avatarById, employeeAvatar } from '../market/employeeAvatars'
import styles from './team-chat.module.scss'
import shared from '../employees.module.scss'
import msg from '../chat-messages.module.scss'

/** 附件大小的人类可读形态（B/KB/MB）。 */
function fmtSize(n: number): string {
    if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`
    if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`
    return `${n}B`
}

/** 待发送附件 → 附件文本行（📎 名称 (大小)；落 SQLite 纯文本的临时形态）。 */
function attachmentLines(names: readonly { name: string; size: number }[]): string {
    return names.map((a) => `📎 ${a.name} (${fmtSize(a.size)})`).join('\n')
}

export interface TeamChatProps {
    teamId: string
    sender: TeamChatSender
    transport: TeamChatTransport
    title?: string
    /**
     * 团队里的数字员工（`@` 提及候选 + 左侧消息描述副标题的数据源）：
     * 输入框里敲 `@` 时弹层列出这些名字，选中即把 `@名字 ` 写进正文。
     */
    members?: ReadonlyArray<{ id: string; name: string; role?: string | null; nickname?: string | null; avatar?: string | null }>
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

export function TeamChat(props: TeamChatProps) {
    const { teamId, sender, transport, title, members } = props
    const chat = useTeamChat(teamId, sender, transport)
    // 待发送附件（按团队分桶；与单聊同一暂存 store，切团队不串窗）
    const attachments = useChatAttachments(`team:${teamId}`)
    /** 待发送引用（附着输入盒上沿；发送时 encodeQuotes 拼进正文）。 */
    const [quotes, setQuotes] = useState<QuoteRef[]>([])
    /** 「回到底部」浮动钮显隐（滚离底部 > 24px，与壳 ChatHistory 同口径）。 */
    const [showDown, setShowDown] = useState(false)
    const scrollRef = useRef<HTMLDivElement | null>(null)
    const nearBottomRef = useRef(true)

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

    /** `@` 弹层候选：团队成员（员工）名字 + 岗位作为副标题。 */
    const mentionItems = useMemo(
        () => (members ?? []).map((m) => (
            m.role !== null && m.role !== undefined && m.role !== ''
                ? { key: m.id, label: m.name, hint: m.role }
                : { key: m.id, label: m.name }
        )),
        [members],
    )

    /** 消息发送者归属（发送者 === 当前 sender → 右侧；否则左侧）。 */
    const senderKey = useMemo(() => `${sender.kind}:${sender.id}`, [sender])
    const isMine = (m: { senderKind: string; senderId: string }) => `${m.senderKind}:${m.senderId}` === senderKey

    /** 「@ 名字」进输入框（头行名字/头像点击；与员工单聊 mention 同款追加）。 */
    const mention = (name: string) => {
        chat.setDraft((d) => `${d}${d.length > 0 && !/\s$/.test(d) ? ' ' : ''}@${name} `)
    }

    /** 引用回复：把该消息压成一条 QuoteRef 挂到输入盒上沿（同一条消息重复点不叠加）。 */
    const quoteReply = (m: { id: string; senderName: string; content: string; senderKind: string }) => {
        const q: QuoteRef = {
            messageId: m.id,
            seq: null,
            role: m.senderKind === 'human' ? 'user' : 'ai',
            text: m.content,
            sourceLabel: m.senderName !== '' ? m.senderName : undefined,
        }
        setQuotes((cur) => (cur.some((x) => x.messageId === q.messageId) ? cur : [...cur, q].slice(-6)))
    }

    /** 引用条展示项：单行摘录 + ✕（无跳转通路：团队消息没有 seq/messageId 定位）。 */
    const quoteItems = useMemo<ReadonlyArray<ComposerQuoteItem>>(
        () => quotes.map((q) => ({
            key: q.messageId ?? `${q.seq ?? 'q'}`,
            text: `${q.sourceLabel ?? ''}${q.sourceLabel ? '：' : ''}${q.text.replace(/\s+/g, ' ').trim()}`,
            onClose: () => setQuotes((cur) => cur.filter((x) => x.messageId !== q.messageId)),
        })),
        [quotes],
    )

    /** 滚动：更新贴底标记 + 「回到底部」显隐。 */
    const onScroll = () => {
        const el = scrollRef.current
        if (!el) return
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight
        nearBottomRef.current = dist < 60
        setShowDown(dist > 24)
    }

    /** 回到底部：平滑滚动 + 恢复贴底跟随。 */
    const toBottom = () => {
        const el = scrollRef.current
        if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
        nearBottomRef.current = true
        setShowDown(false)
    }

    /** 贴底标记：滚回底部时恢复自动跟随（bottomRef effect 兜底）；仅写入，读取归并到 dist 判断。 */
    void nearBottomRef

    /** 发送：引用（encodeQuotes）+ 正文 + 附件行拼进 content；成功后清空草稿 / 引用 / 暂存桶。 */
    const sendNow = () => {
        const text = chat.draft.trim()
        const att = attachments.items
        if (text === '' && att.length === 0) return
        const attBlock = attachmentLines(att)
        const raw = text !== '' && attBlock !== '' ? `${text}\n${attBlock}` : (text !== '' ? text : attBlock)
        const body = encodeQuotes(quotes, raw)
        void chat.send(body).then((ok) => {
            if (ok) {
                chat.setDraft('')
                setQuotes([])
                attachments.clear()
            }
        })
    }

    return (
        <div className={styles.chatWrap}>
            {title !== undefined && <div className={shared.msgTitle}>{title}</div>}
            <div className={styles.scroll} ref={scrollRef} onScroll={onScroll}>
                {chat.loading && chat.messages.length === 0 && <TeamHistorySkeletonBlock />}
                {!chat.loading && chat.messages.length === 0 && (
                    <div className={styles.hint}>暂无消息，团队讨论从这里开始。</div>
                )}
                {chat.messages.length > 0 && (
                    <button
                        type="button"
                        className={styles.more}
                        disabled={chat.loadingMore}
                        onClick={() => void chat.loadMore()}
                    >
                        {chat.loadingMore ? '加载中…' : '加载更早'}
                    </button>
                )}
                {chat.messages.map((m) => {
                    if (isMine(m)) {
                        /* 自己：右侧气泡 + 时间（与单聊的用户消息同款） */
                        const parsed = splitQuotes(m.content)
                        return (
                            <div key={m.id} className={styles.tmRowMine}>
                                <div className={styles.tmBubbleMine}>
                                    {parsed.quotes.length > 0 && (
                                        <div className={styles.tmQuotesMine}>
                                            {parsed.quotes.map((q, i) => (
                                                <div key={`${q.messageId ?? 'q'}-${i}`} className={styles.tmQuoteMine}>
                                                    <span className={styles.tmQuoteName}>
                                                        {q.sourceLabel ?? (q.role === 'ai' ? '对方' : '我')}
                                                    </span>
                                                    <span className={styles.tmQuoteText}>{q.excerpt}</span>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                    {parsed.body}
                                </div>
                                <div className={styles.tmTime}>{timeLabel(m.createdAt)}</div>
                            </div>
                        )
                    }
                    /* 他人：左侧头像 + 名字头行（与单聊 AI 消息同一套类，逐像素同源）。
                       数字员工 = @ 悬浮 + 复制/引用按钮 + 描述副标题；真人 = 同布局但无 @/按钮/描述。 */
                    const isEmp = m.senderKind === 'employee'
                    const storedName = m.senderName !== '' ? m.senderName : '成员'
                    // 员工消息显示名实时解析：员工改名后历史消息也显示当前名字（快照名仅回落）。
                    const name = isEmp ? (nameById.get(m.senderId) ?? storedName) : storedName
                    const desc = isEmp ? (descByName.get(name) ?? null) : null
                    const nick = isEmp ? (nicknameByName.get(name) ?? null) : null
                    const avId = isEmp ? (avatarIdOf.get(m.senderId) ?? null) : null
                    const parsed = splitQuotes(m.content)
                    const copy = () => {
                        navigator.clipboard?.writeText(parsed.body !== '' ? parsed.body : m.content).then(
                            () => {},
                            () => {},
                        )
                    }
                    return (
                        <div key={m.id} className={msg.aiRow}>
                            {/* 头像：数字员工点击 = @；真人不带点击 */}
                            {isEmp ? (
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
                                    {isEmp ? (
                                        <span
                                            className={msg.aiName}
                                            title="点击 @TA"
                                            onClick={() => mention(name)}
                                        >
                                            {name}
                                        </span>
                                    ) : (
                                        <span className={styles.tmPlainName}>{name}</span>
                                    )}
                                    {/* 名字后「（昵称）」：员工设置了昵称才渲染，无昵称连括号都不显示 */}
                                    {nick !== null && <span className={msg.aiNick}>（{nick}）</span>}
                                    <span className={msg.aiTime}>{timeLabel(m.createdAt)}</span>
                                    {isEmp && (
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
                                            <button
                                                type="button"
                                                className={msg.aiAct}
                                                data-tip="引用回复"
                                                aria-label="引用回复"
                                                onClick={() => quoteReply(m)}
                                            >
                                                {ICONS['reply']}
                                            </button>
                                        </div>
                                    )}
                                </div>
                                {/* 描述副标题：名字下方一行（数字员工的岗位/角色；空则不渲染） */}
                                {desc !== null && <span className={msg.aiDesc} title={desc}>{desc}</span>}
                                {/* 正文：无边框无背景，正常显示文本（历史消息带 <quote> 时先渲染摘录行） */}
                                <div className={styles.tmText}>
                                    {parsed.quotes.length > 0 && (
                                        <div className={styles.tmQuotes}>
                                            {parsed.quotes.map((q, i) => (
                                                <div key={`${q.messageId ?? 'q'}-${i}`} className={styles.tmQuote}>
                                                    <span className={styles.tmQuoteName}>
                                                        {q.sourceLabel ?? (q.role === 'ai' ? '对方' : '我')}
                                                    </span>
                                                    <span className={styles.tmQuoteText}>{q.excerpt}</span>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                    {parsed.body}
                                    {/* MCP-UI 预埋：团队消息目前是 SQLite 纯文本、无工具数据源，mockUi 恒为 null 不渲染；
                                        后端补齐工具调用数据后即可直接亮起，与单聊同一套组件（受「聊天页面表单展示模式」控制）。 */}
                                    {m.mockUi && (
                                        <div style={{ marginTop: 10 }}>
                                            <McpUiRenderer toolName={m.mockUi.toolName} html={m.mockUi.html} toolInput={m.mockUi.toolInput} />
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    )
                })}
                {/* 贴底锚点（useTeamChat 在消息数变化时 scrollIntoView） */}
                <div ref={chat.bottomRef} />
            </div>
            {chat.error !== null && <div className={shared.msgError}>{chat.error}</div>}
            {/* 输入盒锚点：回到底部按钮相对输入盒定位（bottom: calc(100% + 12px)），
                附件横条 / 引用条把输入盒撑高时按钮自动跟着上移，不再与输入框重叠。 */}
            <div className={styles.composerAnchor}>
                {/* 回到底部：相对输入盒定位（撑高自动上移），不再重叠 */}
                {showDown && chat.messages.length > 0 && (
                    <button type="button" className={styles.downBtn} title="回到底部" onClick={toBottom}>
                        {ICONS['down']}
                    </button>
                )}
            {/* 输入盒与单聊同款（共用 ChatComposer）：Enter 发送 / Shift+Enter 换行；
                回形针 + 附件横条 + 引用条 + @ 弹层与单聊同一套组件 */}
            <ChatComposer
                value={chat.draft}
                onChange={chat.setDraft}
                onSend={sendNow}
                placeholder="输入消息…（可点右侧回形针添加附件）"
                sendDisabled={chat.sending || (chat.draft.trim() === '' && attachments.items.length === 0)}
                busy={chat.sending}
                onPickFiles={attachments.addFiles}
                onPasteFiles={(files) => {
                    if (files.length === 0) return false
                    attachments.addFiles(files)
                    return true
                }}
                attachmentsSlot={<ComposerAttachments items={attachments.items} onRemove={attachments.remove} />}
                quote={quoteItems}
                // 输入 @ 弹数字员工层（本团队成员），选中即写入 `@名字 `
                mentionItems={mentionItems}
            />
            </div>
        </div>
    )
}

/**
 * 团队群聊历史加载骨架块（纯展示、无状态）—— 2026-10-30 把「加载中…」一行字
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
