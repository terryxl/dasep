/**
 * useTeamChat —— 团队聊天室状态 hook（S18，dasep-employee 模块内）。
 *
 * 纯状态管理：首屏加载最近消息（游标分页取更早）、发送追加、错误呈现。
 * 数据通过 transport 注入（模块/壳各自接自己的 RPC），组件不绑定任何渠道。
 *
 * ⚠️ 2026-10-30 修复「进入市场团队聊天窗口页面一直闪动」：
 *   旧实现里 `load` 的依赖数组含 `loading`，而「切团队重置」effect 的依赖含 `load` ——
 *   loading 一变 → load 换身份 → effect 重跑 → `setMessages([])` → 重新 load → loading 再变 …
 *   形成永不收敛的自我循环，表现为消息列表被反复清空/重填（页面一直闪）。
 *   现在：并发闸门全部走 ref（不进依赖），重置 effect 只认 `teamId`，通过 ref 取最新 load；
 *   同时 `transport` 身份抖动（父级每次渲染传新对象）也不会再触发重载。
 *   另：`messagesRef` 供 loadMore 取「当前最旧消息」而不把 messages 拉进依赖。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MockUiDefinition } from '@dasep-ai/component'
import type { TeamChatRunningWire } from '../services/employee.rpc'

/** 团队聊天消息（对齐 @dasep-ai/common ChatMessage）。 */
export interface TeamChatMessage {
    id: string
    teamId: string
    senderKind: 'employee' | 'human'
    senderId: string
    senderName: string
    content: string
    createdAt: number
    /** MCP-UI 预埋字段：团队消息目前落 SQLite 纯文本、无工具数据源，恒为 null 不渲染；
     *  后端补齐工具调用数据（写入 TeamChatMessageWire.mockUi）后，前端即直接亮起交互面板。 */
    mockUi?: MockUiDefinition | null
}

/** 聊天数据通道（由消费方注入：RPC / mock / 本地）。 */
export interface TeamChatTransport {
    /** 首屏不传 before = 最近消息；before = 消息 id 游标取更早（asc 时间线）。 */
    list(teamId: string, opts?: { before?: string; limit?: number }): Promise<TeamChatMessage[]>
    send(input: { teamId: string; content: string }): Promise<TeamChatMessage>
    /**
     * 执行中追加（2026-10-30，可选）：查团队当前运行中的员工（TTL 内最近一次投喂）。
     * 不实现 = 追加能力关闭（组件照常直发，不拦截）。
     */
    listRunning?(teamId: string): Promise<TeamChatRunningWire[]>
    /**
     * 执行中追加（可选）：把追加消息排队进目标员工的运行会话（session/prompt queue）。
     * `queued=false` = 目标已不在运行（组件回落常规发送路径）。
     */
    followup?(input: { teamId: string; content: string; targetEmployeeId: string }): Promise<{ queued: boolean }>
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

    /** 并发闸门（ref，不进依赖数组 —— 依赖数组里放 loading 会造成自我循环，见文件头注释）。 */
    const loadingRef = useRef(false)
    const loadingMoreRef = useRef(false)
    const sendingRef = useRef(false)
    /** 当前消息快照（loadMore 取游标用，避免把 messages 拉进依赖）。 */
    const messagesRef = useRef<TeamChatMessage[]>([])

    /** 团队当前运行中的员工（「执行中追加」数据源；transport 未实现 listRunning → 恒空 = 能力关闭）。 */
    const [running, setRunning] = useState<TeamChatRunningWire[]>([])
    const runningRef = useRef<TeamChatRunningWire[]>([])
    runningRef.current = running

    /** 拉一次运行中名单（失败静默 = 视为无人运行，追加能力自动退化为直发）。 */
    const refreshRunning = useCallback(() => {
        if (transport.listRunning === undefined) return
        transport.listRunning(teamId).then((rows) => setRunning(rows)).catch(() => setRunning([]))
    }, [teamId, transport])

    useEffect(() => {
        refreshRunning()
        // 5s 轮询：登记是后端 TTL 近似（10 分钟），前端低频刷新足够拦截判定用。
        const timer = window.setInterval(refreshRunning, 5000)
        return () => window.clearInterval(timer)
    }, [refreshRunning])

    useEffect(() => {
        messagesRef.current = messages
    }, [messages])

    /** 首屏：最近 N 条（asc 时间线）。 */
    const load = useCallback(async () => {
        if (loadingRef.current) return
        loadingRef.current = true
        setLoading(true)
        setError(null)
        try {
            const rows = await transport.list(teamId, { limit: TEAM_CHAT_PAGE })
            setMessages(rows)
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
        } finally {
            loadingRef.current = false
            setLoading(false)
        }
    }, [teamId, transport])

    /** 游标分页：取早于当前最旧消息的更早消息（追加到头部）。 */
    const loadMore = useCallback(async () => {
        const cur = messagesRef.current
        if (loadingMoreRef.current || cur.length === 0) return
        const before = cur[0]!.id
        loadingMoreRef.current = true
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
            loadingMoreRef.current = false
            setLoadingMore(false)
        }
    }, [teamId, transport])

    /** 发送：transport.send → 追加到时间线尾部（发送者由消费方注入 sender）。 */
    const send = useCallback(
        async (content: string) => {
            const text = content.trim()
            if (text === '' || sendingRef.current) return false
            sendingRef.current = true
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
                sendingRef.current = false
                setSending(false)
            }
        },
        [teamId, transport],
    )

    /** 最新 load 的引用：重置 effect 只认 teamId，靠它拿当前 transport 对应的 load。 */
    const loadRef = useRef(load)
    useEffect(() => {
        loadRef.current = load
    }, [load])

    /** 切换团队 → 重置并重载（只认 teamId，不允许因 transport/load 身份变化而重跑）。 */
    useEffect(() => {
        setMessages([])
        setDraft('')
        setError(null)
        setRunning([])
        void loadRef.current()
    }, [teamId])

    /** 新消息到达 → 自动滚底（仅条数变化时，避免流式更新时抖动）。 */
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
        /** 执行中追加（2026-10-30）：团队当前运行中的员工 + 手动刷新（确认追加后同步）。 */
        running,
        refreshRunning,
    }
}
