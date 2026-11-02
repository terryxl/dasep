/**
 * 团队会议室 DAO —— `createMeetingStore`（S19）。
 *
 * 语义（照 docs/digital-employee.zh.md §1.3 会议室）：
 *   - Meeting = 团队内多轮讨论子过程；transcript 落 `dasep_meeting_transcript`（seq 单调）；
 *   - respond 校验：会议 open、发言者合法（employee 须 active 且是团队成员 / human 须
 *     `user:<uuid>` 且是团队成员——防无关人发言，成员含 team_member 真人 + lead）；
 *   - advanceRound：轮次 +1（open 且未达 maxRounds；已达 → 提示先 close）；
 *   - close：open→closed；纪要缺省由纯函数 buildMeetingSummary 确定性生成（结论行/表决统计/行动项）；
 *   - 主键 UUID；round 从 1 起；meeting_policy 创建时快照。
 */
import { randomUUID } from 'node:crypto'
import { buildMeetingSummary, quotaViolations } from '../domain/index.ts'
import { type IMeetingStore, type Meeting, type MeetingTranscript, type MeetingPolicy, type MeetingSummary, type MeetingSpeakerKind, type TeamQuota } from '../domain/index.ts'
import { type IAppDb, getDefaultLogger, logCatch } from '@dasep-ai/common'
import { getEmployeeModuleSettings } from '../employee-settings-store.ts'
// 零成本投影（2026-11-01）：会议收会后把任务板重投影进团队 TEAM.md（不是 LLM 总结）。
import { projectTeamStateFromBoard } from '../employee-state-projection.ts'
// G1（2026-11-01）：会议收会事件入队（常驻职责消费；内部 try/catch 不抛，旁路）。
import { enqueueRoutineEvent } from './routine-store.ts'

const log = () => getDefaultLogger('dasep-employee.store')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/meeting-store.ts' }

/** S24 团队配额 JSON 解析（脏配置防御：非对象回落空 quota）。 */
function parseTeamQuota(raw: string | undefined): TeamQuota {
    if (raw === undefined || raw === '') return {}
    try {
        const v: unknown = JSON.parse(raw)
        return v !== null && typeof v === 'object' ? (v as TeamQuota) : {}
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'parseTeamQuota' }, err)
        return {}
    }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const USER_ID_RE = /^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CONTENT_MAX = 2000
const DEFAULT_POLICY: MeetingPolicy = { maxRounds: 3, minAgree: 2, allowVote: false }

const MEETING_COLS = 'id, team_id, title, agenda, status, round, meeting_policy, summary, created_at, closed_at'
const TRANSCRIPT_COLS = 'id, meeting_id, seq, round, speaker_kind, speaker_id, speaker_name, content, created_at'

function assertValidMeetingId(id: string): void {
    if (!UUID_RE.test(id)) throw new Error(`[dasep-storage] 会议 id 非法（主键必须为 UUID）: ${id}`)
}

function parsePolicy(raw: string | null): MeetingPolicy {
    if (!raw) return { ...DEFAULT_POLICY }
    try {
        const v = JSON.parse(raw) as Partial<MeetingPolicy>
        return {
            maxRounds: typeof v.maxRounds === 'number' && v.maxRounds > 0 ? v.maxRounds : DEFAULT_POLICY.maxRounds,
            minAgree: typeof v.minAgree === 'number' && v.minAgree > 0 ? v.minAgree : DEFAULT_POLICY.minAgree,
            allowVote: v.allowVote === true,
        }
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'parsePolicy' }, err)
        return { ...DEFAULT_POLICY }
    }
}

function parseSummary(raw: string | null): MeetingSummary | null {
    if (!raw) return null
    try {
        const v = JSON.parse(raw) as Partial<MeetingSummary>
        if (typeof v.agenda !== 'string') return null
        return {
            agenda: v.agenda,
            conclusion: typeof v.conclusion === 'string' ? v.conclusion : null,
            actionItems: Array.isArray(v.actionItems)
                ? v.actionItems
                    .filter((a): a is { owner: string | null; task: string } =>
                        typeof a === 'object' && a !== null && typeof a.task === 'string')
                    .map((a) => ({ owner: typeof a.owner === 'string' ? a.owner : null, task: a.task }))
                : [],
        }
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'parseSummary' }, err)
        return null
    }
}

function rowToMeeting(r: Record<string, unknown>): Meeting {
    return {
        id: String(r.id),
        teamId: String(r.team_id),
        title: String(r.title),
        agenda: String(r.agenda),
        status: String(r.status) as Meeting['status'],
        round: Number(r.round),
        meetingPolicy: parsePolicy(r.meeting_policy == null ? null : String(r.meeting_policy)),
        summary: parseSummary(r.summary == null ? null : String(r.summary)),
        createdAt: Number(r.created_at),
        closedAt: r.closed_at == null ? null : Number(r.closed_at),
    }
}

function rowToTranscript(r: Record<string, unknown>): MeetingTranscript {
    return {
        id: String(r.id),
        meetingId: String(r.meeting_id),
        seq: Number(r.seq),
        round: Number(r.round),
        speakerKind: String(r.speaker_kind) as MeetingSpeakerKind,
        speakerId: String(r.speaker_id),
        speakerName: String(r.speaker_name),
        content: String(r.content),
        createdAt: Number(r.created_at),
    }
}

/** 创建会议 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createMeetingStore(db: IAppDb): IMeetingStore {
    async function readMeeting(id: string): Promise<Meeting | undefined> {
        const rows = await db.query<Record<string, unknown>>(`SELECT ${MEETING_COLS} FROM dasep_meeting WHERE id = ?`, [id])
        return rows.length > 0 ? rowToMeeting(rows[0]!) : undefined
    }

    /** 校验发言者是否团队有效成员（employee：active 且 member/lead；human：user:<uuid> 且 member）。 */
    async function assertTeamSpeaker(teamId: string, kind: MeetingSpeakerKind, speakerId: string): Promise<string> {
        if (kind === 'employee') {
            if (!UUID_RE.test(speakerId)) throw new Error(`[dasep-storage] 员工发言者必须为 UUID: ${speakerId}`)
            const emp = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM dasep_employee WHERE id = ? AND status = 'active'", [speakerId])
            if (emp.length === 0 || emp[0]!.n === 0) throw new Error(`[dasep-storage] 发言员工不存在或未启用: ${speakerId}`)
            // 团队成员或 Lead（lead_employee_id 也是成员语义）
            const member = await db.query<{ n: number }>(
                'SELECT COUNT(*) AS n FROM dasep_team_member WHERE team_id = ? AND employee_id = ?',
                [teamId, speakerId],
            )
            const lead = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_team WHERE id = ? AND lead_employee_id = ?', [teamId, speakerId])
            if ((member.length === 0 || member[0]!.n === 0) && (lead.length === 0 || lead[0]!.n === 0)) {
                throw new Error(`[dasep-storage] 发言员工不在该团队: ${speakerId}`)
            }
        } else {
            if (!USER_ID_RE.test(speakerId)) throw new Error(`[dasep-storage] 真人发言者必须为 user:<uuid>: ${speakerId}`)
            const member = await db.query<{ n: number }>(
                'SELECT COUNT(*) AS n FROM dasep_team_member WHERE team_id = ? AND user_id = ?',
                [teamId, speakerId],
            )
            if (member.length === 0 || member[0]!.n === 0) throw new Error(`[dasep-storage] 真人发言者不在该团队: ${speakerId}`)
        }
        return speakerId
    }

    return {
        async create(input) {
            if (!UUID_RE.test(input.teamId)) throw new Error(`[dasep-storage] 会议所属团队 id 非法（外键必须为 UUID）: ${input.teamId}`)
            const title = input.title.trim()
            const agenda = input.agenda.trim()
            if (title === '') throw new Error('[dasep-storage] 会议标题不能为空')
            if (agenda === '') throw new Error('[dasep-storage] 会议议题不能为空')
            const team = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_team WHERE id = ?', [input.teamId])
            if (team.length === 0 || team[0]!.n === 0) throw new Error(`[dasep-storage] 会议所属团队不存在: ${input.teamId}`)
            // S24 团队配额：历史会议总数上限（maxMeetings）
            const quotaRow = (await db.query<{ quota: string }>('SELECT quota FROM dasep_team WHERE id = ?', [input.teamId]))[0]
            const quota = parseTeamQuota(quotaRow?.quota)
            if (quota.maxMeetings !== undefined) {
                const existing = (await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_meeting WHERE team_id = ?', [input.teamId]))[0]
                const violations = quotaViolations(quota, { meetings: (existing?.n ?? 0) + 1 })
                if (violations.length > 0) {
                    throw new Error(`[dasep-storage] 团队配额超限: ${violations.join('; ')}`)
                }
            }
            // 会议默认策略可配（employeeModule.meeting，config.yml）：调用方未显式传
            // meetingPolicy 时用模块设置（代码默认仍在 domain/employee-settings.ts）。
            const meetingDefaults = getEmployeeModuleSettings().meeting
            const policy: MeetingPolicy = {
                maxRounds: input.meetingPolicy?.maxRounds ?? meetingDefaults.maxRounds,
                minAgree: input.meetingPolicy?.minAgree ?? meetingDefaults.minAgree,
                allowVote: input.meetingPolicy?.allowVote === true || (input.meetingPolicy?.allowVote === undefined && meetingDefaults.allowVote),
            }
            const id = randomUUID()
            await db.exec(
                `INSERT INTO dasep_meeting (id, team_id, title, agenda, meeting_policy, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
                [id, input.teamId, title, agenda, JSON.stringify(policy), Date.now()],
            )
            const meeting = await readMeeting(id)
            if (meeting === undefined) throw new Error(`[dasep-storage] 会议创建后读取失败: ${id}`)
            return meeting
        },

        async get(id) {
            assertValidMeetingId(id)
            const meeting = await readMeeting(id)
            if (meeting === undefined) return undefined
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TRANSCRIPT_COLS} FROM dasep_meeting_transcript WHERE meeting_id = ? ORDER BY seq ASC`,
                [id],
            )
            return { meeting, transcript: rows.map(rowToTranscript) }
        },

        async listByTeam(teamId) {
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${MEETING_COLS} FROM dasep_meeting WHERE team_id = ? ORDER BY created_at DESC, id ASC`,
                [teamId],
            )
            return rows.map(rowToMeeting)
        },

        async respond(input) {
            assertValidMeetingId(input.meetingId)
            const meeting = await readMeeting(input.meetingId)
            if (meeting === undefined) throw new Error(`[dasep-storage] 会议不存在: ${input.meetingId}`)
            if (meeting.status !== 'open') throw new Error(`[dasep-storage] 会议已收会（closed），不能再发言: ${input.meetingId}`)
            const content = input.content.trim()
            if (content === '') throw new Error('[dasep-storage] 发言不能为空')
            if (content.length > CONTENT_MAX) throw new Error(`[dasep-storage] 发言超长（上限 ${CONTENT_MAX} 字）`)
            if (input.speakerKind !== 'employee' && input.speakerKind !== 'human') throw new Error('[dasep-storage] speakerKind 必须为 employee/human')
            await assertTeamSpeaker(meeting.teamId, input.speakerKind, input.speakerId.trim())
            const speakerName = input.speakerName.trim() === '' ? input.speakerId.trim() : input.speakerName.trim()
            // seq：会议内单调（MAX+1；首个发言=1）
            const seqRows = await db.query<{ m: number | null }>(
                'SELECT MAX(seq) AS m FROM dasep_meeting_transcript WHERE meeting_id = ?',
                [input.meetingId],
            )
            const seq = (seqRows[0]?.m ?? 0) + 1
            const id = randomUUID()
            await db.exec(
                `INSERT INTO dasep_meeting_transcript (id, meeting_id, seq, round, speaker_kind, speaker_id, speaker_name, content)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [id, input.meetingId, seq, meeting.round, input.speakerKind, input.speakerId.trim(), speakerName, content],
            )
            const rows = await db.query<Record<string, unknown>>(`SELECT ${TRANSCRIPT_COLS} FROM dasep_meeting_transcript WHERE id = ?`, [id])
            const t = rows.length > 0 ? rowToTranscript(rows[0]!) : undefined
            if (t === undefined) throw new Error(`[dasep-storage] 发言写入后读取失败: ${id}`)
            return t
        },

        async advanceRound(id) {
            assertValidMeetingId(id)
            const meeting = await readMeeting(id)
            if (meeting === undefined) throw new Error(`[dasep-storage] 会议不存在: ${id}`)
            if (meeting.status !== 'open') throw new Error(`[dasep-storage] 会议已收会（closed），不能推进轮次: ${id}`)
            if (meeting.round >= (meeting.meetingPolicy.maxRounds ?? 3)) {
                throw new Error(`[dasep-storage] 已达轮次上限 ${meeting.meetingPolicy.maxRounds}，请先收会（close）`)
            }
            await db.exec('UPDATE dasep_meeting SET round = round + 1, created_at = created_at WHERE id = ?', [id])
            const updated = await readMeeting(id)
            if (updated === undefined) throw new Error(`[dasep-storage] 会议推进后读取失败: ${id}`)
            return updated
        },

        /** S21 表决：policy.allowVote 才允许；发言者校验同 respond；写「表决: <vote>」transcript 行。 */
        async vote(input) {
            assertValidMeetingId(input.meetingId)
            const meeting = await readMeeting(input.meetingId)
            if (meeting === undefined) throw new Error(`[dasep-storage] 会议不存在: ${input.meetingId}`)
            if (meeting.status !== 'open') throw new Error(`[dasep-storage] 会议已收会（closed），不能投票: ${input.meetingId}`)
            if (meeting.meetingPolicy.allowVote !== true) {
                throw new Error(`[dasep-storage] 会议未开启表决（meetingPolicy.allowVote=false），不能投票: ${input.meetingId}`)
            }
            if (input.vote !== 'agree' && input.vote !== 'disagree' && input.vote !== 'abstain') {
                throw new Error('[dasep-storage] 表决必须为 agree/disagree/abstain')
            }
            if (input.speakerKind !== 'employee' && input.speakerKind !== 'human') throw new Error('[dasep-storage] speakerKind 必须为 employee/human')
            await assertTeamSpeaker(meeting.teamId, input.speakerKind, input.speakerId.trim())
            const speakerName = input.speakerName.trim() === '' ? input.speakerId.trim() : input.speakerName.trim()
            const seqRows = await db.query<{ m: number | null }>(
                'SELECT MAX(seq) AS m FROM dasep_meeting_transcript WHERE meeting_id = ?',
                [input.meetingId],
            )
            const seq = (seqRows[0]?.m ?? 0) + 1
            const id = randomUUID()
            const label = input.vote === 'agree' ? '同意' : input.vote === 'disagree' ? '反对' : '弃权'
            await db.exec(
                `INSERT INTO dasep_meeting_transcript (id, meeting_id, seq, round, speaker_kind, speaker_id, speaker_name, content)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [id, input.meetingId, seq, meeting.round, input.speakerKind, input.speakerId.trim(), speakerName, `表决: ${label}`],
            )
            const rows = await db.query<Record<string, unknown>>(`SELECT ${TRANSCRIPT_COLS} FROM dasep_meeting_transcript WHERE id = ?`, [id])
            const t = rows.length > 0 ? rowToTranscript(rows[0]!) : undefined
            if (t === undefined) throw new Error(`[dasep-storage] 表决写入后读取失败: ${id}`)
            return t
        },

        async close(id, summary) {
            assertValidMeetingId(id)
            const meeting = await readMeeting(id)
            if (meeting === undefined) throw new Error(`[dasep-storage] 会议不存在: ${id}`)
            if (meeting.status !== 'open') throw new Error(`[dasep-storage] 会议已收会（closed），不能重复收会: ${id}`)
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TRANSCRIPT_COLS} FROM dasep_meeting_transcript WHERE meeting_id = ? ORDER BY seq ASC`,
                [id],
            )
            const transcript = rows.map(rowToTranscript)
            const final: MeetingSummary = summary ?? buildMeetingSummary(transcript)
            await db.exec(
                "UPDATE dasep_meeting SET status = 'closed', summary = ?, closed_at = strftime('%s','now')*1000 WHERE id = ?",
                [JSON.stringify(final), id],
            )
            const updated = await readMeeting(id)
            if (updated === undefined) throw new Error(`[dasep-storage] 会议收会后读取失败: ${id}`)
            // 零成本投影：会议结束可能改变任务板 → 重投影团队 TEAM.md（best-effort，不阻塞返回）。
            void projectTeamStateFromBoard(db, updated.teamId)
            // G1：收会 → 投一条事件（订阅 meeting.closed 的职责可据此整理纪要/派后续）。
            await enqueueRoutineEvent(db, {
                kind: 'meeting.closed',
                teamId: updated.teamId,
                refId: updated.id,
                title: updated.title,
            })
            return updated
        },
    }
}
