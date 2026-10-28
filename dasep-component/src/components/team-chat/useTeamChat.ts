/**
 * useTeamChat —— 团队聊天室状态 hook（S18，dasep-component 共享层）。
 *
 * 纯状态管理：首屏加载最近消息（游标分页取更早）、发送追加、错误呈现。
 * 数据通过 transport 注入（模块/壳各自接自己的 RPC），组件不绑定任何渠道。
 */
import { useCallback, useEffect, useRef, useState } from 'react'

/** 团队聊天消息（对齐 @dasep-ai/common ChatMessage）。 */
export interface TeamChatMessage {
    id: string
    teamId: string
    senderKind: 'employee' | 'human'
    senderId: string
    senderName: string
    content: string
    createdAt: number
}

/** 聊天数据通道（由消费方注入：RPC / mock / 本地）。 */
export interface TeamChatTransport {
    /** 首屏不传 before = 最近消息；before = 消息 id 游标取更早（asc 时间线）。 */
    list(teamId: string, opts?: { before?: string; limit?: number }): Promise<TeamChatMessage[]>
    send(input: { teamId: string; content: string }): Promise<TeamChatMessage>
}

/** 当前发送者标识（员工 UUID 或 user:<uuid>）。 */
export interface TeamChatSender {
    kind: 'employee' | 'human'
    id: string
    name: string
}

export const TEAM_CHAT_PAGE = 50

export function useTeamChat(
    teamId: string,
    _sender: TeamChatSender,
    transport: TeamChatTransport,
) {
    const [messages, setMessages] = useState<TeamChatMessage[]>([])
    const [loading, setLoading] = useState(false)
    const [loadingMore, setLoadingMore] = useState(false)
    const [sending, setSending] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [draft, setDraft] = useState('')
    const bottomRef = useRef<HTMLDivElement | null>(null)

    /** 首屏：最近 N 条（asc 时间线）。 */
    const load = useCallback(async () => {
        if (loading) return
        setLoading(true)
        setError(null)
        try {
            const rows = await transport.list(teamId, { limit: TEAM_CHAT_PAGE })
            setMessages(rows)
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
        } finally {
            setLoading(false)
        }
    }, [teamId, transport, loading])

    /** 游标分页：取早于当前最旧消息的更早消息（追加到头部）。 */
    const loadMore = useCallback(async () => {
        if (loadingMore || messages.length === 0) return
        const before = messages[0]!.id
        setLoadingMore(true)
        setError(null)
        try {
            const rows = await transport.list(teamId, { before, limit: TEAM_CHAT_PAGE })
            if (rows.length > 0) {
                setMessages((prev) => [...rows, ...prev])
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
        } finally {
            setLoadingMore(false)
        }
    }, [teamId, transport, loadingMore, messages])

    /** 发送：transport.send → 追加到时间线尾部（发送者由消费方注入 sender）。 */
    const send = useCallback(
        async (content: string) => {
            const text = content.trim()
            if (text === '' || sending) return false
            setSending(true)
            setError(null)
            try {
                const msg = await transport.send({ teamId, content: text })
                setMessages((prev) => [...prev, msg])
                return true
            } catch (err) {
                setError(err instanceof Error ? err.message : String(err))
                return false
            } finally {
                setSending(false)
            }
        },
        [teamId, transport, sending],
    )

    /** 切换团队 → 重置并重载。 */
    useEffect(() => {
        setMessages([])
        setDraft('')
        setError(null)
        void load()
    }, [teamId, load])

    /** 新消息到达 → 自动滚底（无历史滚动位置时）。 */
    useEffect(() => {
        const el = bottomRef.current
        if (el) el.scrollIntoView({ block: 'end' })
    }, [messages.length])

    return {
        messages,
        loading,
        loadingMore,
        sending,
        error,
        draft,
        setDraft,
        bottomRef,
        load,
        loadMore,
        send,
    }
}
