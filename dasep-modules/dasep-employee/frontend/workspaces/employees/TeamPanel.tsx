/**
 * 群聊窗口（微信式：群名头部 + 成员数 + 消息流 TeamChat）—— 从 Employees.tsx 拆出的独立组件。
 *
 * 「群管理」折叠区：会议室（S20 MeetingRoom）/ 成员（移出）/ 拉人进组 / IM 绑定（S25）/
 * 任务板（内嵌 TaskBoard）/ 删除团队。
 * 自持状态：群管理折叠、群级错误、会议列表与选中会议、拉人进组表单；
 * 数据通道（TeamChat / MeetingRoom transport）在此挂接 employee RPC；
 * 写操作成功后回调 onChanged（父级 reload 全量数据），删除团队成功后回调 onClosed。
 */
import { useEffect, useMemo, useState } from 'react'
import {
  TeamChat,
  type TeamChatTransport,
  MeetingRoom,
  type MeetingRoomTransport,
} from '@dasep-ai/component'
import type { EmployeeDetail, RosterProjection } from '@dasep-ai/common'
import type { MeetingWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import { ImBindingPanel } from './ImBindingPanel'
import TaskBoard from './TaskBoard'
import styles from './employees.module.scss'

/** roster 里单个团队的投影（含 lead / members）。 */
export type RosterTeam = RosterProjection['teams'][number]

export default function TeamPanel({ team, employees, rpc, onChanged, onClosed }: {
  team: RosterTeam
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  /** 群级写操作（拉人/移出）成功后：父级 reload（roster/员工/会话列表同步刷新）。 */
  onChanged: () => void
  /** 删除团队成功后：父级关闭本面板并 reload。 */
  onClosed: () => void
}) {
  // 群聊窗口：「群管理」（成员/会议/拉人/删除）折叠区开关（默认收起，聊天窗口优先）
  const [showTeamMgmt, setShowTeamMgmt] = useState(false)
  const [teamError, setTeamError] = useState<string | null>(null)
  // 群级写操作进行中（拉人 / 移出 / 删除团队；防重复提交）
  const [busy, setBusy] = useState(false)
  // 拉人进组表单
  const [addKind, setAddKind] = useState<'employee' | 'human'>('employee')
  const [addEmployeeId, setAddEmployeeId] = useState('')
  const [addUserId, setAddUserId] = useState('')
  const [addRole, setAddRole] = useState('')
  // S20 会议室：团队会议列表 + 当前选中会议（null = 创建模式）
  const [meetings, setMeetings] = useState<MeetingWire[] | null>(null)
  const [meetingId, setMeetingId] = useState<string | null>(null)

  /** S18 团队聊天室数据通道（接 employee RPC；sender 当前为本地用户占位 user:local，真实 userId 归 S21）。 */
  const teamChatTransport = useMemo<TeamChatTransport>(
    () => ({
      list: (id, opts) => rpc.teamChatList(id, opts),
      send: async (input) => rpc.teamChatSend(input.teamId, input.content, 'human', 'user:local', '我'),
    }),
    [rpc],
  )

  /** S20 会议室数据通道（接 employee RPC；真人发言者当前为本地用户占位 user:local，真实 userId 归 S21）。 */
  const meetingTransport = useMemo<MeetingRoomTransport>(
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

  // S20：挂载/换团队 → 加载该团队会议列表；选中会议默认最新一场。
  useEffect(() => {
    let cancelled = false
    rpc.meetingListByTeam(team.id)
      .then((rows) => {
        if (cancelled) return
        setMeetings(rows)
        setMeetingId((prev) => {
          if (prev !== null && rows.some((m) => m.id === prev)) return prev
          return rows.length > 0 ? rows[0]!.id : null
        })
      })
      .catch((err) => {
        if (!cancelled) setTeamError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [team.id, rpc])

  /** 删除团队（名字登记占用，不可重建同名）。 */
  const deleteTeam = async () => {
    if (busy) return
    setBusy(true)
    setTeamError(null)
    try {
      await rpc.teamRemove(team.id)
      onClosed()
    } catch (err) {
      setTeamError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /** 拉人进组（employee → employeeId；human → userId）。 */
  const addMember = async () => {
    if (busy) return
    if (addKind === 'employee' && addEmployeeId === '') return
    if (addKind === 'human' && addUserId.trim() === '') return
    setBusy(true)
    setTeamError(null)
    try {
      await rpc.teamAddMember(team.id, {
        memberType: addKind,
        employeeId: addKind === 'employee' ? addEmployeeId : undefined,
        userId: addKind === 'human' ? addUserId.trim() : undefined,
        teamRole: addRole.trim() === '' ? undefined : addRole.trim(),
      })
      setAddEmployeeId('')
      setAddUserId('')
      setAddRole('')
      onChanged()
    } catch (err) {
      setTeamError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /** 移出成员（成员身份用 id 定位：employee → employeeId；human → userId）。 */
  const removeMember = async (memberType: 'employee' | 'human', refId: string) => {
    if (busy) return
    setBusy(true)
    setTeamError(null)
    try {
      await rpc.teamRemoveMember(team.id, memberType, refId)
      onChanged()
    } catch (err) {
      setTeamError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside className={styles.chatPanel}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">👥</span>
        <span className={styles.chatTitle}>
          {team.name}
          <span className={styles.chatSubOn}>群聊 · {team.members.length} 人</span>
        </span>
        <button
          className={styles.chatClose}
          type="button"
          aria-label="关闭群聊"
          onClick={onClosed}
        >
          ×
        </button>
      </div>
      <div className={styles.chatSession}>
        <span className={styles.chatHint}>
          {team.lead !== null ? `Lead：${team.lead.name}` : '未设置 Lead'}
        </span>
      </div>
      {teamError !== null && <div className={styles.chatError}>{teamError}</div>}
      {/* 聊天窗口主体：团队聊天室（共享组件，消息落 SQLite；员工侧拉取参与归 S19+） */}
      <div className={styles.teamChatBox}>
        <TeamChat
          teamId={team.id}
          sender={{ kind: 'human', id: 'user:local', name: '我' }}
          transport={teamChatTransport}
        />
      </div>
      <button
        type="button"
        className={showTeamMgmt ? `${styles.chatManageBtn} ${styles.chatManageBtnOn}` : styles.chatManageBtn}
        onClick={() => setShowTeamMgmt((v) => !v)}
      >
        {showTeamMgmt ? '收起群管理' : `群管理 · 成员 ${team.members.length} · 会议室`}
      </button>
      {showTeamMgmt && (
        <div className={styles.teamBody}>
          {/* S20 会议室（共享组件：多轮讨论 + 真人发言 + 推进轮次 + 收会纪要；员工发言由执行方回写） */}
          <div className={styles.teamSectionTitle}>会议室</div>
          <div className={styles.teamChatBox}>
            {meetings !== null && meetings.length > 0 && (
              <div className={styles.meetingPicker}>
                <span className={styles.meetingPickerLabel}>会议</span>
                <select
                  className={styles.meetingPickerSelect}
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
              </div>
            )}
            <MeetingRoom
              teamId={team.id}
              human={{ id: 'user:local', name: '我' }}
              transport={meetingTransport}
              meetingId={meetingId}
            />
          </div>
          <div className={styles.teamSectionTitle}>成员（{team.members.length}）</div>
          {team.members.length === 0 ? (
            <div className={styles.chatHint}>暂无成员，拉人进组后成员可参与讨论/会议。</div>
          ) : (
            <ul className={styles.teamMembers}>
              {team.members.map((m) => (
                <li key={`${m.kind}:${m.id}`} className={styles.teamMember}>
                  <span className={styles.teamMemberName}>
                    {m.name}
                    <span className={m.kind === 'employee' ? styles.badgeActive : styles.badgeHuman}>
                      {m.kind === 'employee' ? '员工' : '真人'}
                    </span>
                  </span>
                  <span className={styles.teamMemberRole}>{m.role ?? '（无角色名）'}</span>
                  <button
                    className={styles.teamRemoveMember}
                    type="button"
                    disabled={busy}
                    onClick={() => void removeMember(m.kind, m.id)}
                  >
                    移出
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className={styles.teamSectionTitle}>拉人进组</div>
          <div className={styles.teamAdd}>
            <select
              className={styles.teamAddSelect}
              value={addKind}
              onChange={(e) => setAddKind(e.target.value as 'employee' | 'human')}
            >
              <option value="employee">数字员工</option>
              <option value="human">真人（userId）</option>
            </select>
            {addKind === 'employee' ? (
              <select
                className={styles.teamAddSelect}
                value={addEmployeeId}
                onChange={(e) => setAddEmployeeId(e.target.value)}
              >
                <option value="">选择员工…</option>
                {employees
                  .filter((e) => !team.members.some((m) => m.kind === 'employee' && m.id === e.id))
                  .map((e) => (
                    <option key={e.id} value={e.id}>{e.name}（{e.id}）</option>
                  ))}
              </select>
            ) : (
              <input
                className={styles.teamAddInput}
                value={addUserId}
                placeholder="真人 userId（通讯录解析随 S23）"
                onChange={(e) => setAddUserId(e.target.value)}
              />
            )}
            <input
              className={styles.teamAddInput}
              value={addRole}
              placeholder="团队内角色名（可选）"
              onChange={(e) => setAddRole(e.target.value)}
            />
            <button
              className={styles.chatSend}
              type="button"
              disabled={
                (addKind === 'employee' && addEmployeeId === '') ||
                (addKind === 'human' && addUserId.trim() === '')
              }
              onClick={() => void addMember()}
            >
              加入
            </button>
          </div>

          <div className={styles.teamSectionTitle}>IM 绑定（S25）</div>
          <ImBindingPanel rpc={rpc} targetKind="team" targetId={team.id} targetName={team.name} />

          <TaskBoard teamId={team.id} employees={employees} rpc={rpc} />

          <div className={styles.teamDanger}>
            <button className={styles.teamDelete} type="button" disabled={busy} onClick={() => void deleteTeam()}>
              删除团队（名字永久不复用）
            </button>
          </div>
        </div>
      )}
    </aside>
  )
}
