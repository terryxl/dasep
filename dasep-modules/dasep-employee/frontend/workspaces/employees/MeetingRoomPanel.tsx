/**
 * 会议室（右侧区域独立视图；任务 tab「会议室」入口打开）—— 从群聊页里独立出来的直达页。
 *
 * 与 TeamPanel「群管理 · 会议室」用的是**同一个共享组件**（component 的 MeetingRoom）与
 * 同一条 transport（employee RPC），差别只在：群聊/会议选择提到页面顶部，
 * 不用先打开某个群聊页、也不用展开群管理，就能查看/发起任意群聊的会议。
 *
 * 自持状态：当前群聊、会议列表与选中会议；换群聊即重载（选中默认最新一场）。
 */
import { useEffect, useMemo, useState } from 'react'
import { ICONS } from '@dasep-ai/component'
import { MeetingRoom } from './meeting-room/MeetingRoom'
import type { MeetingRoomTransport } from './meeting-room/useMeetingRoom'
import type { TeamDetail } from '@domain/index'
import type { MeetingWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function MeetingRoomPanel({ teams, rpc }: {
  /** 全部群聊（页面顶部选择器的数据源）。 */
  teams: TeamDetail[]
  rpc: EmployeeRpc
}) {
  const [teamId, setTeamId] = useState<string>(teams[0]?.id ?? '')
  const [meetings, setMeetings] = useState<MeetingWire[] | null>(null)
  /** null = 创建模式（发起新会议）。 */
  const [meetingId, setMeetingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  /** S20 会议室数据通道（与 TeamPanel 完全同款；真人发言者当前为本地用户占位 user:local）。 */
  const transport = useMemo<MeetingRoomTransport>(
    () => ({
      get: (id) => rpc.meetingGet(id),
      create: (input) => rpc.meetingCreate(input),
      respond: (input) => rpc.meetingRespond(input),
      vote: (input) => rpc.meetingVote(input),
      advanceRound: (id) => rpc.meetingRound(id),
      close: (id, summary) => rpc.meetingClose(id, summary),
    }),
    [rpc],
  )

  /** 换群聊 → 拉该群聊会议列表；选中会议默认最新一场（无会议则进创建模式）。 */
  useEffect(() => {
    if (teamId === '') {
      setMeetings(null)
      setMeetingId(null)
      return
    }
    let cancelled = false
    setMeetings(null)
    setError(null)
    rpc
      .meetingListByTeam(teamId)
      .then((rows) => {
        if (cancelled) return
        setMeetings(rows)
        setMeetingId(rows.length > 0 ? rows[0]!.id : null)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [teamId, rpc])

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">{ICONS['window']}</span>
        <span className={styles.chatTitle}>会议室</span>
      </div>
      <div className={styles.chatSession}>
        <span className={styles.chatHint}>
          多轮讨论 + 真人发言 + 推进轮次 + 收会纪要（员工发言由执行方回写）
        </span>
      </div>
      <div className={styles.auditFilters}>
        <label className={styles.dialogLabel}>
          群聊
          <select
            className={styles.dialogInput}
            value={teamId}
            onChange={(e) => setTeamId(e.target.value)}
          >
            <option value="">选择群聊…</option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
          </select>
        </label>
        {meetings !== null && meetings.length > 0 && (
          <label className={styles.dialogLabel}>
            会议
            <select
              className={styles.dialogInput}
              value={meetingId ?? ''}
              onChange={(e) => setMeetingId(e.target.value === '' ? null : e.target.value)}
            >
              {meetings.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}（{m.status === 'open' ? `进行中·第${m.round}轮` : '已结束'}）
                </option>
              ))}
              <option value="">发起新会议…</option>
            </select>
          </label>
        )}
      </div>
      {error !== null && <div className={styles.chatError}>{error}</div>}
      {teamId === '' ? (
        <div className={styles.chatHint}>请先在上方选一个群聊——会议室以群聊为单位。</div>
      ) : (
        <div className={styles.teamChatBox}>
          <MeetingRoom
            teamId={teamId}
            human={{ id: 'user:local', name: '我' }}
            transport={transport}
            meetingId={meetingId}
          />
        </div>
      )}
    </aside>
  )
}
