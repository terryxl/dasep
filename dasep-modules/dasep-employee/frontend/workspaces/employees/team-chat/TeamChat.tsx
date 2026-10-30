/**
 * TeamChat —— 团队聊天室组件（S18，dasep-employee 模块内）。
 *
 * 可复用：壳 / 模块 / 插件经 props 注入 transport（RPC 通道）与 sender（当前发送者），
 * 组件只做 消息时间线 + 游标加载更早 + 发送 + 自动滚底 + 错误呈现。
 * 不绑定任何具体渠道（员工/真人同用；员工侧「拉取参与」归 S19+）。
 *
 * 版式与单聊 ChatPanel **完全一致**（2026-10-30 对齐）：
 *  - 他人消息 = 左侧头像 + 名字头行 + 气泡（微信群式，与 EmployeeChatMessages 的 AI 消息同款观感）；
 *  - 自己消息 = 右侧气泡 + 时间（与员工单聊的用户消息同款）；
 *  - 头像节点复用 employees.module.scss 的 .chatAvatar（36px 圆角 + 分色底），与员工聊天窗口头像同尺寸；
 *  - 颜色一律走主题变量，跟随员工聊天窗口同一套深/浅色。
 *
 * ⚠️ 团队消息**纯文本**：不套「思考执行中…」瞬态、不带点赞/收藏/重新生成等 AI 按钮
 * （那是单聊 DSH 会话的消息元数据能力，团队消息落 SQLite 纯文本，没有对应通路）。
 *
 * 附件：与单聊同一条暂存通路（useChatAttachments 按团队分桶 + ComposerAttachments 横条）。
 * ⚠️ 团队消息落 SQLite 纯文本（无 DSH 会话上传通路），发送时附件转「📎 名称 (大小)」
 * 文本行并入 content；等后端开附件列后可升级为真文件传输。
 */
import { useMemo, type ReactNode } from 'react'
import { ComposerAttachments, useChatAttachments } from '@dasep-ai/component'
import { useTeamChat, type TeamChatTransport, type TeamChatSender } from './useTeamChat'
import { ChatComposer } from '../ChatComposer'
import { employeeAvatar } from '../market/employeeAvatars'
import styles from './team-chat.module.scss'
import shared from '../employees.module.scss'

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
     * 团队里的数字员工（`@` 提及候选）：输入框里敲 `@` 时弹层列出这些名字，
     * 选中即把 `@名字 ` 写进正文。不传 = 不启用弹层。
     */
    members?: ReadonlyArray<{ id: string; name: string; role?: string | null }>
}

function timeLabel(at: number): string {
    const d = new Date(at)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 发送者头像节点：复用 .chatAvatar（36px，与员工聊天窗口同尺寸）；名字命中的模板给分色底。 */
function SenderAvatar({ name }: { name: string }): ReactNode {
    const av = employeeAvatar(name)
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

    /** 发送：正文 + 附件行（📎 名称 (大小)）拼进 content；成功后清空草稿与暂存桶。 */
    const sendNow = () => {
        const text = chat.draft.trim()
        const att = attachments.items
        if (text === '' && att.length === 0) return
        const attBlock = attachmentLines(att)
        const body = text !== '' && attBlock !== '' ? `${text}\n${attBlock}` : (text !== '' ? text : attBlock)
        void chat.send(body).then((ok) => {
            if (ok) {
                chat.setDraft('')
                attachments.clear()
            }
        })
    }

    return (
        <div className={styles.chatWrap}>
            {title !== undefined && <div className={shared.msgTitle}>{title}</div>}
            <div className={styles.scroll}>
                {chat.loading && <div className={styles.hint}>加载中…</div>}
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
                        return (
                            <div key={m.id} className={styles.tmRowMine}>
                                <div className={styles.tmBubbleMine}>{m.content}</div>
                                <div className={styles.tmTime}>{timeLabel(m.createdAt)}</div>
                            </div>
                        )
                    }
                    /* 他人：左侧头像 + 名字头行（名字 → 时间）+ 气泡（微信群式，与单聊 AI 消息同款布局） */
                    return (
                        <div key={m.id} className={styles.tmRow}>
                            <span className={styles.tmAvatar}>
                                <SenderAvatar name={m.senderName !== '' ? m.senderName : '成员'} />
                            </span>
                            <div className={styles.tmMain}>
                                <div className={styles.tmHead}>
                                    <span className={styles.tmName}>{m.senderName !== '' ? m.senderName : '成员'}</span>
                                    <span className={styles.tmTime}>{timeLabel(m.createdAt)}</span>
                                </div>
                                <div className={styles.tmBubble}>{m.content}</div>
                            </div>
                        </div>
                    )
                })}
                <div ref={chat.bottomRef} />
            </div>
            {chat.error !== null && <div className={shared.msgError}>{chat.error}</div>}
            {/* 输入盒与单聊同款（共用 ChatComposer）：Enter 发送 / Shift+Enter 换行；
                回形针 + 附件横条与单聊同一套组件 */}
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
                // 输入 @ 弹数字员工层（本团队成员），选中即写入 `@名字 `
                mentionItems={mentionItems}
            />
        </div>
    )
}
