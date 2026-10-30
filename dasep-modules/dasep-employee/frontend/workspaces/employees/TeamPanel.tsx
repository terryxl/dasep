/**
 * 群聊窗口（右侧区域页面；左栏选中团队打开）—— 从 Employees.tsx 拆出的独立组件。
 *
 * ⚠️ 变更：原「群管理」折叠区（会议室 / 成员 / 拉人进组 / IM 绑定 / 任务板 / 删除团队）
 * 已整块移除——会议室、IM绑定、任务板各自有左栏独立页入口（不必先开群聊页）。
 *
 * 2026-10-30 新增头部动作（都在 chatHead 内）：
 *  - 名字旁「编辑笔」：弹重命名对话框（父级 RenameDialog，与左栏团队「…」菜单共用）；
 *  - 右侧「编辑」：打开团队编辑页（TeamCreatePanel 预填该团队）；
 *  - 右侧「任务列表」：跳任务板并默认过滤该团队。
 */
import { useEffect, useMemo, useState } from 'react'
import { ICONS } from '@dasep-ai/component'
import { TeamChat } from './team-chat/TeamChat'
import type { TeamChatTransport } from './team-chat/useTeamChat'
import type { EmployeeDetail, RosterProjection } from '@domain/index'
import type { EmployeeRpc } from './shared'
import { avatarById, groupAvatar } from './market/employeeAvatars'
import styles from './employees.module.scss'

/** roster 里单个团队的投影（含 lead / members）。 */
export type RosterTeam = RosterProjection['teams'][number]

export default function TeamPanel({ team, rpc, onRenameTeam, onEditTeam, onOpenTeamTasks }: {
  team: RosterTeam
  rpc: EmployeeRpc
  /** 名字旁「编辑笔」：弹重命名对话框。 */
  onRenameTeam?: () => void
  /** 头部「编辑」：打开团队编辑页（预填）。 */
  onEditTeam?: () => void
  /** 头部「任务列表」：跳任务板并过滤该团队。 */
  onOpenTeamTasks?: () => void
}) {
  /** S18 团队聊天室数据通道（接 employee RPC）。
   *  2026-10-30 修复：发件人不再是占位 'user:local'（chatStore 强制 user:<uuid>，占位
   *  会被整条拒掉），改用与后端同源的本机真人身份 LOCAL_HUMAN_USER_ID（尾号 1，
   *  与系统回执的零 UUID 区分，避免系统回执被 isMine 判成自己发的）。 */
  const LOCAL_HUMAN_USER_ID = 'user:00000000-0000-4000-8000-000000000001'
  const teamChatTransport = useMemo<TeamChatTransport>(
    () => ({
      list: (id, opts) => rpc.teamChatList(id, opts),
      send: async (input) => rpc.teamChatSend(input.teamId, input.content, 'human', LOCAL_HUMAN_USER_ID, '我'),
      // 执行中追加（2026-10-30）：查运行中员工 / 把追加排队进运行会话（session/prompt queue）
      listRunning: (id) => rpc.teamChatRunning(id),
      followup: (input) =>
        rpc.teamChatFollowup(input.teamId, input.content, input.targetEmployeeId, '我').then((r) => ({ queued: r.queued })),
    }),
    [rpc],
  )

  /**
   * `@` 提及候选 = 团队里的数字员工（Lead + 成员）**∪ 全库在职员工**，按 id 去重。
   * 2026-10-30 用户反馈「弹层里有些人没显示」：此前只列团队成员，团队没显式加成员时
   * （或成员没同步）就会缺人 —— 现在和「新建任务」的 @ 弹层同口径，列全部在职员工，
   * 团队内的排在前面。左侧员工消息的描述副标题同样取自这里的 role。
   */
  const [allEmployees, setAllEmployees] = useState<EmployeeDetail[]>([])
  useEffect(() => {
    let alive = true
    rpc.employeeList()
      .then((list) => { if (alive) setAllEmployees(list) })
      .catch(() => { if (alive) setAllEmployees([]) })
    return () => { alive = false }
  }, [rpc])

  const mentionMembers = useMemo(() => {
    const out: Array<{ id: string; name: string; role: string | null; nickname: string | null; avatar: string | null }> = []
    const seen = new Set<string>()
    // 员工全局岗位（employee.role）= 左侧消息描述副标题的唯一来源（见下方注释）。
    // 员工全局昵称（employee.nickname）= 左侧消息名字后「（昵称）」的唯一来源。
    // 员工全局头像（employee.avatar）= 左侧消息头像的唯一来源（改名/换头像后历史消息也显示当前形态）。
    // ⚠️ 2026-10-30 修复：原先团队成员用 RosterMember.role（= 团队内角色 teamRole，多为空；
    //    Lead 更被硬编码为 null），导致 Lead / 未设团队角色的 member 在群聊里丢了副标题；
    //    而非团队成员走 allEmployees 分支反而能拿到全局 role，于是出现「只有某些人显示」的错位。
    //    现在一律以员工全局岗位 / 全局昵称 / 全局头像为准，团队内角色不再覆盖它。
    const globalRole = new Map<string, string | null>()
    const globalNick = new Map<string, string | null>()
    const globalAvatar = new Map<string, string | null>()
    for (const e of allEmployees) {
      globalRole.set(e.id, e.role ?? null)
      globalNick.set(e.id, e.nickname ?? null)
      globalAvatar.set(e.id, e.avatar ?? null)
    }
    const all = team.lead !== null ? [team.lead, ...team.members] : team.members
    for (const m of all) {
      if (m.kind !== 'employee' || seen.has(m.id)) continue
      seen.add(m.id)
      out.push({ id: m.id, name: m.name, role: globalRole.get(m.id) ?? null, nickname: globalNick.get(m.id) ?? null, avatar: globalAvatar.get(m.id) ?? null })
    }
    // 全库在职员工补齐（团队外的也能 @；团队内已在上面、不重复）
    for (const e of allEmployees) {
      if (e.status !== 'active' || seen.has(e.id)) continue
      seen.add(e.id)
      out.push({ id: e.id, name: e.name, role: e.role ?? null, nickname: e.nickname ?? null, avatar: e.avatar ?? null })
    }
    return out
  }, [team, allEmployees])

  return (
    <aside className={styles.chatPanel}>
      <div className={styles.chatHead}>
        <span
          className={styles.chatAvatar}
          style={{ background: (avatarById(team.avatar) ?? groupAvatar(team.name)).bg, color: 'var(--on-accent)' }}
          aria-hidden="true"
        >
          {(avatarById(team.avatar) ?? groupAvatar(team.name)).icon}
        </span>
        <span className={styles.chatTitle}>
          <span className={styles.chatNameRow}>
            {team.name}
            {/* 编辑笔：弹重命名对话框（与左栏团队「…」菜单共用同一弹窗） */}
            {onRenameTeam !== undefined && (
              <button
                type="button"
                className={styles.headPencil}
                aria-label="重命名团队"
                title="重命名"
                onClick={onRenameTeam}
              >
                {ICONS['pencil']}
              </button>
            )}
          </span>
          <span className={styles.chatSubOn}>群聊 · {team.members.length} 人</span>
        </span>
        {/* 头部右侧动作：编辑（打开团队编辑页）+ 任务列表（跳任务板并过滤该团队） */}
        <div className={styles.headActions}>
          {onEditTeam !== undefined && (
            <button
              type="button"
              className={styles.headAction}
              title="编辑团队成员 / Lead / 工作空间"
              onClick={onEditTeam}
            >
              编辑
            </button>
          )}
          {onOpenTeamTasks !== undefined && (
            <button
              type="button"
              className={styles.headAction}
              title="查看该团队的任务（任务板已按团队过滤）"
              onClick={onOpenTeamTasks}
            >
              任务列表
            </button>
          )}
        </div>
      </div>
      {/* 聊天主体：团队聊天室（共享组件，消息落 SQLite；员工侧拉取参与归 S19+） */}
      <div className={styles.teamChatBox}>
        <TeamChat
          teamId={team.id}
          sender={{ kind: 'human', id: LOCAL_HUMAN_USER_ID, name: '我' }}
          transport={teamChatTransport}
          members={mentionMembers}
        />
      </div>
    </aside>
  )
}
