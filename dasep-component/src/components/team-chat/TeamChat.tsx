/**
 * TeamChat —— 团队聊天室组件（S18，dasep-component 共享层）。
 *
 * 可复用：壳 / 模块 / 插件经 props 注入 transport（RPC 通道）与 sender（当前发送者），
 * 组件只做 消息时间线 + 游标加载更早 + 发送 + 自动滚底 + 错误呈现。
 * 不绑定任何具体渠道（员工/真人同用；员工侧「拉取参与」归 S19+）。
 */
import { useMemo } from 'react'
import { useTeamChat, type TeamChatTransport, type TeamChatSender } from './useTeamChat'
import styles from './team-chat.module.scss'

export interface TeamChatProps {
    teamId: string
    sender: TeamChatSender
    transport: TeamChatTransport
    title?: string
}

function timeLabel(at: number): string {
    const d = new Date(at)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function TeamChat(props: TeamChatProps) {
    const { teamId, sender, transport, title } = props
    const chat = useTeamChat(teamId, sender, transport)

    /** 消息发送者归属（发送者 === 当前 sender → 右侧；否则左侧）。 */
    const senderKey = useMemo(() => `${sender.kind}:${sender.id}`, [sender])
    const isMine = (m: { senderKind: string; senderId: string }) => `${m.senderKind}:${m.senderId}` === senderKey

    return (
        <div className={styles.chatWrap}>
            {title !== undefined && <div className={styles.chatTitle}>{title}</div>}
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
                {chat.messages.map((m) => (
                    <div
                        key={m.id}
                        className={isMine(m) ? `${styles.row} ${styles.mine}` : styles.row}
                    >
                        <div className={styles.meta}>
                            <span className={styles.name}>{isMine(m) ? '我' : m.senderName}</span>
                            <span className={styles.time}>{timeLabel(m.createdAt)}</span>
                        </div>
                        <div className={styles.bubble}>{m.content}</div>
                    </div>
                ))}
                <div ref={chat.bottomRef} />
            </div>
            {chat.error !== null && <div className={styles.error}>{chat.error}</div>}
            <form
                className={styles.inputBar}
                onSubmit={(e) => {
                    e.preventDefault()
                    void chat.send(chat.draft).then((ok) => {
                        if (ok) chat.setDraft('')
                    })
                }}
            >
                <input
                    className={styles.input}
                    value={chat.draft}
                    placeholder="输入消息…"
                    onChange={(e) => chat.setDraft(e.target.value)}
                />
                <button
                    type="submit"
                    className={styles.sendBtn}
                    disabled={chat.sending || chat.draft.trim() === ''}
                >
                    {chat.sending ? '发送中…' : '发送'}
                </button>
            </form>
        </div>
    )
}
