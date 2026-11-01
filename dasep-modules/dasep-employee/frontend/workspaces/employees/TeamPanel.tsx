/**
 * 群聊窗口（右侧区域页面；左栏选中群聊打开）—— 从 Employees.tsx 拆出的独立组件。
 *
 * ⚠️ 变更：原「群管理」折叠区（会议室 / 成员 / 拉人进组 / IM 绑定 / 任务板 / 删除群聊）
 * 已整块移除——会议室、IM绑定、任务板各自有左栏独立页入口（不必先开群聊页）。
 *
 * 2026-10-30 新增头部动作（都在 chatHead 内）：
 *  - 名字旁「编辑笔」：弹重命名对话框（父级 RenameDialog，与左栏群聊「…」菜单共用）；
 *
 * 2026-10-31 头部动作改版：
 *  - 右上「编辑」按钮移除（群聊编辑走左栏群聊「…」菜单，聊天窗口不再放第二入口）；
 *  - 右上「任务列表」改为图标+文字幽灵按钮：不再跳任务板，而是**右侧浮动竖条**就地展示
 *    该群聊进行中的任务（标题/状态/执行耗时/执行人），行「⋮」→ 详细 / 叫停 / 引用回复。
 */
import { useEffect, useMemo, useState } from 'react'
import { ICONS } from '@dasep-ai/component'
import { TeamChat } from './team-chat/TeamChat'
import TaskListPanel from './TaskListPanel'
import type { TeamChatTransport } from './team-chat/useTeamChat'
import type { EmployeeDetail, RosterProjection } from '@domain/index'
import type { TeamTaskWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import { useOwnerNickname } from './lib/ownerProfile'
import { avatarById, groupAvatar } from './market/employeeAvatars'
import styles from './employees.module.scss'

/** roster 里单个群聊的投影（含 lead / members）。 */
export type RosterTeam = RosterProjection['teams'][number]

export default function TeamPanel({ team, rpc, onRenameTeam }: {
  team: RosterTeam
  rpc: EmployeeRpc
  /** 名字旁「编辑笔」：弹重命名对话框。 */
  onRenameTeam?: () => void
}) {
  /** S18 群聊聊天室数据通道（接 employee RPC）。
   *  2026-10-30 修复：发件人不再是占位 'user:local'（chatStore 强制 user:<uuid>，占位
   *  会被整条拒掉），改用与后端同源的本机真人身份 LOCAL_HUMAN_USER_ID（尾号 1，
   *  与系统回执的零 UUID 区分，避免系统回执被 isMine 判成自己发的）。 */
  const LOCAL_HUMAN_USER_ID = 'user:00000000-0000-4000-8000-000000000001'
  // 真人昵称（左栏「我」双击修改）：作为群聊发送者显示名，替换原先硬编码的「我」。
  const ownerNick = useOwnerNickname()
  const teamChatTransport = useMemo<TeamChatTransport>(
    () => ({
      list: (id, opts) => rpc.teamChatList(id, opts),
      send: async (input) => rpc.teamChatSend(input.teamId, input.content, 'human', LOCAL_HUMAN_USER_ID, ownerNick),
      // 执行中追加（2026-10-30）：查运行中员工 / 把追加排队进运行会话（session/prompt queue）
      listRunning: (id) => rpc.teamChatRunning(id),
      followup: (input) =>
        rpc.teamChatFollowup(input.teamId, input.content, input.targetEmployeeId, ownerNick).then((r) => ({ queued: r.queued })),
      // 「本次任务拆分」卡片的数据源：按播报消息带的 taskIds 批量取最新状态
      taskStatus: (ids) => rpc.taskListByIds(ids),
    }),
    [rpc, ownerNick],
  )

  /**
   * `@` 提及候选 = 群聊里的数字员工（Lead + 成员）**∪ 全库在职员工**，按 id 去重。
   * 2026-10-30 用户反馈「弹层里有些人没显示」：此前只列群聊成员，群聊没显式加成员时
   * （或成员没同步）就会缺人 —— 现在和「新建任务」的 @ 弹层同口径，列全部在职员工，
   * 群聊内的排在前面。左侧员工消息的描述副标题同样取自这里的 role。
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
    // ⚠️ 2026-10-30 修复：原先群聊成员用 RosterMember.role（= 群聊内角色 teamRole，多为空；
    //    Lead 更被硬编码为 null），导致 Lead / 未设群聊角色的 member 在群聊里丢了副标题；
    //    而非群聊成员走 allEmployees 分支反而能拿到全局 role，于是出现「只有某些人显示」的错位。
    //    现在一律以员工全局岗位 / 全局昵称 / 全局头像为准，群聊内角色不再覆盖它。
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
    // 全库在职员工补齐（群聊外的也能 @；群聊内已在上面、不重复）
    for (const e of allEmployees) {
      if (e.status !== 'active' || seen.has(e.id)) continue
      seen.add(e.id)
      out.push({ id: e.id, name: e.name, role: e.role ?? null, nickname: e.nickname ?? null, avatar: e.avatar ?? null })
    }
    return out
  }, [team, allEmployees])

  // ── 「任务列表」浮动竖条（2026-10-31）─────────────────────────────────────────
  const [tasksOpen, setTasksOpen] = useState(false)
  const [teamTasks, setTeamTasks] = useState<TeamTaskWire[]>([])
  const [stopBusyId, setStopBusyId] = useState<string | null>(null)
  /** 注入 TeamChat 输入盒的引用（任务列表「引用回复」）。 */
  const [injectedQuote, setInjectedQuote] = useState<{ key: string; label: string; text: string; token: number } | null>(null)
  /** 面板开着才拉：10s 轮询群聊任务。 */
  useEffect(() => {
    if (!tasksOpen) return
    let alive = true
    const load = () => {
      rpc.taskList(team.id).then((l) => { if (alive) setTeamTasks(l) }).catch(() => { /* 拉失败保留旧数据 */ })
    }
    load()
    const t = setInterval(load, 10000)
    return () => { alive = false; clearInterval(t) }
  }, [rpc, team.id, tasksOpen])
  /** 当前任务：未完成且未叫停；执行中在前、按开工时间倒序，排队按创建时间倒序。 */
  const activeTasks = useMemo(() => {
    const run = teamTasks.filter((t) => t.cancelledAt === null && t.status === 'in_progress')
      .sort((a, b) => (b.claimedAt ?? 0) - (a.claimedAt ?? 0))
    const wait = teamTasks.filter((t) => t.cancelledAt === null && t.status === 'pending')
      .sort((a, b) => b.createdAt - a.createdAt)
    return [...run, ...wait]
  }, [teamTasks])
  const empNameOf = (id: string | null): string =>
    id === null ? '未分配' : (allEmployees.find((e) => e.id === id)?.name ?? '未知员工')
  const stopTask = async (t: TeamTaskWire): Promise<void> => {
    if (stopBusyId !== null) return
    if (!window.confirm(`叫停任务「${t.title}」？\n\n负责人正在执行的一轮会被立即打断，任务置为已叫停。`)) return
    setStopBusyId(t.id)
    try {
      await rpc.taskCancel(t.id, t.revision, '真人从群聊任务列表叫停')
      const l = await rpc.taskList(team.id)
      setTeamTasks(l)
    } catch (err) {
      window.alert(`叫停失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setStopBusyId(null)
    }
  }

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
            {/* 编辑笔：弹重命名对话框（与左栏群聊「…」菜单共用同一弹窗） */}
            {onRenameTeam !== undefined && (
              <button
                type="button"
                className={styles.headPencil}
                aria-label="重命名群聊"
                title="重命名"
                onClick={onRenameTeam}
              >
                {ICONS['pencil']}
              </button>
            )}
          </span>
          <span className={styles.chatSubOn}>群聊 · {team.members.length} 人</span>
        </span>
        {/* 头部右侧动作：任务列表（图标+文字幽灵按钮，点击右侧浮动竖条就地展示） */}
        <div className={styles.headActions}>
          <button
            type="button"
            className={tasksOpen ? `${styles.headGhost} ${styles.headGhostOn}` : styles.headGhost}
            title="查看该群聊进行中的任务（标题 / 状态 / 执行耗时 / 执行人）"
            onClick={() => setTasksOpen((v) => !v)}
          >
            {ICONS['filecheck']}
            任务列表
          </button>
        </div>
      </div>
      {/* 聊天主体：群聊聊天室（共享组件，消息落 SQLite；员工侧拉取参与归 S19+） */}
      <div className={styles.teamChatBox}>
        <TeamChat
          teamId={team.id}
          sender={{ kind: 'human', id: LOCAL_HUMAN_USER_ID, name: ownerNick }}
          transport={teamChatTransport}
          members={mentionMembers}
          injectedQuote={injectedQuote}
        />
      </div>
      {/* 任务列表浮动竖条（悬浮在聊天区右上；就地看/叫停/引用，不跳任务板） */}
      {tasksOpen && (
        <TaskListPanel
          title="群聊任务"
          tasks={activeTasks}
          empNameOf={empNameOf}
          stopBusyId={stopBusyId}
          onClose={() => setTasksOpen(false)}
          onStop={(t) => void stopTask(t)}
          onQuote={(t) => setInjectedQuote({
            key: `task:${t.id}`,
            label: `任务 · ${empNameOf(t.ownerId)}`,
            text: `[任务] ${t.title}`,
            token: Date.now(),
          })}
        />
      )}
    </aside>
  )
}
