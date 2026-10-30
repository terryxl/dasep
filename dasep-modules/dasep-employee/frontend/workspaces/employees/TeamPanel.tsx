/**
 * 群聊窗口（右侧区域页面；左栏选中团队打开）—— 从 Employees.tsx 拆出的独立组件。
 *
 * ⚠️ 变更：原「群管理」折叠区（会议室 / 成员 / 拉人进组 / IM 绑定 / 任务板 / 删除团队）
 * 已整块移除——会议室、IM绑定、任务板各自有左栏独立页入口（不必先开群聊页），
 * 成员增删与删除团队不再在此暴露。本组件只保留团队聊天本身（TeamChat，消息落 SQLite）。
 */
import { useMemo } from 'react'
import { TeamChat } from './team-chat/TeamChat'
import type { TeamChatTransport } from './team-chat/useTeamChat'
import type { RosterProjection } from '@domain/index'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

/** roster 里单个团队的投影（含 lead / members）。 */
export type RosterTeam = RosterProjection['teams'][number]

export default function TeamPanel({ team, rpc }: {
  team: RosterTeam
  rpc: EmployeeRpc
}) {
  /** S18 团队聊天室数据通道（接 employee RPC；sender 当前为本地用户占位 user:local，真实 userId 归 S21）。 */
  const teamChatTransport = useMemo<TeamChatTransport>(
    () => ({
      list: (id, opts) => rpc.teamChatList(id, opts),
      send: async (input) => rpc.teamChatSend(input.teamId, input.content, 'human', 'user:local', '我'),
    }),
    [rpc],
  )

  /**
   * `@` 提及候选 = 团队里的**数字员工**（Lead + 成员，按 id 去重；真人成员不进弹层）。
   * 群聊输入框里敲 `@` 就列这批人，选中把 `@名字 ` 写进正文。
   */
  const mentionMembers = useMemo(() => {
    const out: Array<{ id: string; name: string; role: string | null }> = []
    const seen = new Set<string>()
    const all = team.lead !== null ? [team.lead, ...team.members] : team.members
    for (const m of all) {
      if (m.kind !== 'employee' || seen.has(m.id)) continue
      seen.add(m.id)
      out.push({ id: m.id, name: m.name, role: m.role })
    }
    return out
  }, [team])

  return (
    <aside className={styles.chatPanel}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">👥</span>
        <span className={styles.chatTitle}>
          {team.name}
          <span className={styles.chatSubOn}>群聊 · {team.members.length} 人</span>
        </span>
      </div>
      <div className={styles.chatSession}>
        <span className={styles.chatHint}>
          {team.lead !== null ? `Lead：${team.lead.name}` : '未设置 Lead'}
        </span>
      </div>
      {/* 聊天主体：团队聊天室（共享组件，消息落 SQLite；员工侧拉取参与归 S19+） */}
      <div className={styles.teamChatBox}>
        <TeamChat
          teamId={team.id}
          sender={{ kind: 'human', id: 'user:local', name: '我' }}
          transport={teamChatTransport}
          members={mentionMembers}
        />
      </div>
    </aside>
  )
}
