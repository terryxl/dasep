/**
 * useMeetingRoom —— 团队会议室状态 hook（S20，dasep-employee 模块内）。
 *
 * 纯状态管理：加载会议 + transcript、真人发言、推进轮次、收会、创建会议。
 * 数据通过 transport 注入（模块/壳各自接自己的 RPC），组件不绑定任何渠道。
 * transcript 按轮次分组展示；员工发言由执行方回写（UI 只读呈现，发言人代录归后端）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'

/** S19 会议室 wire（对齐 @dasep-ai/common Meeting / MeetingTranscript）。 */
export interface MeetingRoomMeeting {
    id: string
    teamId: string
    title: string
    agenda: string
    status: 'open' | 'closed'
    round: number
    meetingPolicy: { maxRounds: number; minAgree: number; allowVote: boolean }
    summary: { agenda: string; conclusion: string | null; actionItems: { owner: string | null; task: string }[] } | null
    createdAt: number
    closedAt: number | null
}

export interface MeetingRoomTranscript {
    id: string
    meetingId: string
    seq: number
    round: number
    speakerKind: 'employee' | 'human'
    speakerId: string
    speakerName: string
    content: string
    createdAt: number
}

export interface MeetingRoomDetail {
    meeting: MeetingRoomMeeting
    transcript: MeetingRoomTranscript[]
}

/** 会议室数据通道（由消费方注入：RPC / mock / 本地）。 */
export interface MeetingRoomTransport {
    get(meetingId: string): Promise<MeetingRoomDetail>
    create(input: { teamId: string; title: string; agenda: string; meetingPolicy?: { maxRounds?: number; minAgree?: number; allowVote?: boolean } }): Promise<MeetingRoomMeeting>
    respond(input: { meetingId: string; speakerKind: 'employee' | 'human'; speakerId: string; speakerName?: string; content: string }): Promise<MeetingRoomTranscript>
    /** S21 会议投票：meetingPolicy.allowVote=true 时成员投 同意/反对/弃权（落 transcript 表决行）。 */
    vote(input: { meetingId: string; speakerKind: 'employee' | 'human'; speakerId: string; speakerName?: string; vote: 'agree' | 'disagree' | 'abstain' }): Promise<MeetingRoomTranscript>
    advanceRound(meetingId: string): Promise<{ meeting: MeetingRoomMeeting; notified: number }>
    close(meetingId: string, summary?: { agenda: string; conclusion: string | null; actionItems: { owner: string | null; task: string }[] } | null): Promise<MeetingRoomMeeting>
}

/** 当前真人发言者（dasep 账号，user:<uuid>）。 */
export interface MeetingRoomHuman {
    id: string
    name: string
}

export function useMeetingRoom(
    teamId: string,
    human: MeetingRoomHuman,
    transport: MeetingRoomTransport,
    meetingId: string | null,
) {
    const [detail, setDetail] = useState<MeetingRoomDetail | null>(null)
    const [loading, setLoading] = useState(false)
    const [creating, setCreating] = useState(false)
    const [responding, setResponding] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [draft, setDraft] = useState('')
    const [creatingDraft, setCreatingDraft] = useState<{ title: string; agenda: string }>({ title: '', agenda: '' })
    const bottomRef = useRef<HTMLDivElement | null>(null)

    /** 加载指定会议（meetingId 变化 / 显式刷新）。 */
    const load = useCallback(async () => {
        if (meetingId === null) {
            setDetail(null)
            return
        }
        setLoading(true)
        setError(null)
        try {
            const d = await transport.get(meetingId)
            setDetail(d)
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
        } finally {
            setLoading(false)
        }
    }, [meetingId, transport])

    useEffect(() => {
        void load()
    }, [load])

    /** 创建会议（团队内）；成功后切到新会议。 */
    const create = useCallback(async () => {
        const title = creatingDraft.title.trim()
        const agenda = creatingDraft.agenda.trim()
        if (title === '' || agenda === '' || creating) return false
        setCreating(true)
        setError(null)
        try {
            const m = await transport.create({ teamId, title, agenda })
            setCreatingDraft({ title: '', agenda: '' })
            const d = await transport.get(m.id)
            setDetail(d)
            return true
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
            return false
        } finally {
            setCreating(false)
        }
    }, [teamId, creatingDraft, creating, transport])

    /** 真人发言（追加 transcript）；contentOverride 传入时用其替代草稿（附件拼行场景）。 */
    const respond = useCallback(async (contentOverride?: string) => {
        if (detail === null || detail.meeting.status !== 'open') return false
        const content = (contentOverride ?? draft).trim()
        if (content === '' || responding) return false
        setResponding(true)
        setError(null)
        try {
            const t = await transport.respond({
                meetingId: detail.meeting.id,
                speakerKind: 'human',
                speakerId: human.id,
                speakerName: human.name,
                content,
            })
            setDetail((prev) => (prev === null ? prev : { meeting: prev.meeting, transcript: [...prev.transcript, t] }))
            setDraft('')
            return true
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
            return false
        } finally {
            setResponding(false)
        }
    }, [detail, draft, responding, transport, human])

    /** 推进轮次（第 N 轮 → 向成员投喂会议提醒）。 */
    const advanceRound = useCallback(async () => {
        if (detail === null || detail.meeting.status !== 'open') return
        setError(null)
        try {
            const r = await transport.advanceRound(detail.meeting.id)
            setDetail((prev) => (prev === null ? prev : { meeting: r.meeting, transcript: prev.transcript }))
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
        }
    }, [detail, transport])

    /** 收会：open → closed + 纪要（缺省确定性生成）；收会后展示 summary。 */
    const close = useCallback(async () => {
        if (detail === null || detail.meeting.status !== 'open') return
        setError(null)
        try {
            const m = await transport.close(detail.meeting.id)
            setDetail((prev) => (prev === null ? prev : { meeting: m, transcript: prev.transcript }))
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
        }
    }, [detail, transport])

    /** S21 表决：真人投 同意/反对/弃权（追加 transcript 表决行）。 */
    const vote = useCallback(async (vote: 'agree' | 'disagree' | 'abstain') => {
        if (detail === null || detail.meeting.status !== 'open' || detail.meeting.meetingPolicy.allowVote !== true) return false
        if (responding) return false
        setResponding(true)
        setError(null)
        try {
            const t = await transport.vote({
                meetingId: detail.meeting.id,
                speakerKind: 'human',
                speakerId: human.id,
                speakerName: human.name,
                vote,
            })
            setDetail((prev) => (prev === null ? prev : { meeting: prev.meeting, transcript: [...prev.transcript, t] }))
            return true
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
            return false
        } finally {
            setResponding(false)
        }
    }, [detail, responding, transport, human])

    /** 新发言到达 → 自动滚底。 */
    useEffect(() => {
        const el = bottomRef.current
        if (el) el.scrollIntoView({ block: 'end' })
    }, [detail?.transcript.length])

    return {
        detail,
        loading,
        creating,
        responding,
        error,
        draft,
        setDraft,
        creatingDraft,
        setCreatingDraft,
        bottomRef,
        load,
        create,
        respond,
        vote,
        advanceRound,
        close,
    }
}
