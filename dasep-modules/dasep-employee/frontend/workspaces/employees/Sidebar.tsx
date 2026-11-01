/**
 * 左栏（数字员工工作台）：
 *  - 顶部「真人档案」头像卡（OwnerProfile）：机器人头像 + 昵称（双击改）+ 右上入口弹层
 *    （添加员工 / 创建群聊 / 会议室 / IM绑定 / 任务板，各自打开右侧独立页面）；
 *  - 下方员工列表：数字员工与群聊混排（父级排序：置顶在前 → 最近对话时间倒序）；
 *    行 = 头像 + 名字 / 描述（单行省略，空则隐藏）+ 悬浮「…」弹层（员工/群聊各自菜单）。
 *
 * ⚠️ 任务 tab 已整体移除（2026-10-31）：原本任务 tab 的「会话列表 + 快捷入口」不再显示，
 *    5 个快捷入口收进顶部入口弹层；tab 切换器也一并隐藏，左栏只保留员工列表。
 *
 * 自持状态：行悬浮、行弹层（锚点 + 打开中的员工/群聊 id）；
 * 数据、排序与动作全部由父级（Employees.tsx）下发，本组件不做 RPC。
 */
import { useEffect, useState } from 'react'
import { IconDots, ICONS } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import EmployeeMenu, { type EmployeeMenuAction } from './EmployeeMenu'
import TeamMenu, { type TeamMenuAction } from './TeamMenu'
import OwnerProfile, { type OwnerQuickEntry } from './OwnerProfile'
import { avatarById, groupAvatar, groupGlyph, employeeAvatar } from './market/employeeAvatars'
import styles from './employees.module.scss'

/* 入口弹层项：白色矢量线性图标（组件库 ICONS + 群 glyph）+ 文案，沿用原任务 tab 快捷入口。 */
const QUICK_ENTRIES: OwnerQuickEntry[] = [
  { key: 'newEmployee', icon: ICONS['user'], label: '添加员工', action: 'newEmployee' },
  { key: 'newTeam', icon: groupGlyph, label: '创建群聊', action: 'newTeam' },
  { key: 'meeting', icon: ICONS['window'], label: '会议室', action: 'meeting' },
  { key: 'im', icon: ICONS['link'], label: 'IM绑定', action: 'im' },
  { key: 'board', icon: ICONS['layers'], label: '任务板', action: 'board' },
]

/** 员工 tab 的混排行（父级排好序：置顶在前、按最近对话时间倒序）。 */
export type EmpTabRow =
  | { kind: 'employee'; emp: EmployeeDetail }
  | { kind: 'team'; team: TeamDetail }

export default function Sidebar({
  teams,
  sortedEmployees,
  employeeTeamMap,
  chatFor,
  selectedTeamId,
  onOpenChat,
  onOpenTeam,
  // 加号弹层：各自打开右侧独立页面
  onOpenNewEmployee,
  onOpenNewTeam,
  onOpenMeeting,
  onOpenIm,
  onOpenTaskBoard,
  onEmpMenuAction,
  onTeamMenuAction,
  // 置顶（员工 tab 混排的排序权重已由父级算好，这里只用来渲染菜单文案）
  isPinnedEmp,
  isPinnedTeam,
}: {
  teams: TeamDetail[]
  sortedEmployees: EmpTabRow[]
  employeeTeamMap: Map<string, string[]>
  /** 当前打开的单聊员工 id（列表高亮）。 */
  chatFor: string | null
  /** 当前打开的群聊 id（群聊行高亮）。 */
  selectedTeamId: string | null
  onOpenChat: (employeeId: string) => void
  onOpenTeam: (teamId: string) => void
  /** 新建员工页（右侧独立视图；编辑复用同一组件，由父级决定 editEmp）。 */
  onOpenNewEmployee: () => void
  /** 创建群聊页（右侧独立视图；与弹窗版共用 TeamCreateForm）。 */
  onOpenNewTeam: () => void
  /** 会议室页（右侧独立视图；顶部选群聊后查看/发起会议）。 */
  onOpenMeeting: () => void
  /** IM 绑定页（右侧独立视图；顶部选群聊/员工后管绑定）。 */
  onOpenIm: () => void
  /** 任务板页（右侧独立视图；顶部选群聊后管任务）。 */
  onOpenTaskBoard: () => void
  onEmpMenuAction: (emp: EmployeeDetail, action: EmployeeMenuAction) => void
  onTeamMenuAction: (team: TeamDetail, action: TeamMenuAction) => void
  isPinnedEmp: (id: string) => boolean
  isPinnedTeam: (id: string) => boolean
}) {
  // 员工/群聊行「…」弹层（fixed 定位锚点 + 打开中的 id）
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  // 行悬浮（显示「…」三点按钮；弹层打开时保持显示）
  const [hoverId, setHoverId] = useState<string | null>(null)

  /** 打开/切换行「…」弹层（记录锚点按钮，弹层 fixed 贴锚点，抗侧栏滚动裁切）。 */
  const toggleMenu = (id: string, anchor: HTMLElement) => {
    setMenuAnchor(anchor)
    setMenuFor((prev) => (prev === id ? null : id))
  }

  /** 点击弹层外关闭（与壳侧栏「…」同款）。 */
  useEffect(() => {
    if (!menuFor) return
    const onDoc = () => setMenuFor(null)
    document.addEventListener('click', onDoc)
    return () => document.removeEventListener('click', onDoc)
  }, [menuFor])

  // 行容器统一用「两列网格」（头像纵跨两行 + 右侧名字/描述）：
  // 之前借用 .convRow（flex column）会把头像顶到单独一行（2026-10-30 真机反馈「头像怎么一行显示了」）。
  const rowCls = (active: boolean, hover: boolean) =>
    (active ? `${styles.empRow} ${styles.convRowActive}` : styles.empRow) +
    (hover ? ` ${styles.empRowHover}` : '')

  return (
    <aside className={styles.sidebar}>
      {/* 左栏顶部「真人档案」头像卡：机器人图标 + 昵称（双击改）+ 右上入口弹层，参考 GrokBot 首页左上 */}
      <OwnerProfile
        entries={QUICK_ENTRIES}
        onPick={(action) => {
          if (action === 'newEmployee') onOpenNewEmployee()
          else if (action === 'newTeam') onOpenNewTeam()
          else if (action === 'meeting') onOpenMeeting()
          else if (action === 'im') onOpenIm()
          else if (action === 'board') onOpenTaskBoard()
        }}
      />

      {/* 员工列表：数字员工与群聊混排（父级排序：置顶在前 → 最近对话时间倒序）。
          行 = 头像 + 名字 / 描述（单行省略，空则隐藏）+ 悬浮「…」弹层（员工/群聊各自菜单）。 */}
      <div className={styles.empList}>
        {sortedEmployees.length === 0 && teams.length === 0 && (
          <div className={styles.sideHint}>暂无员工与群聊——点右上角入口创建。</div>
        )}
        {sortedEmployees.map((row) => {
          if (row.kind === 'team') {
            /* 群聊行：群头像 + 名字 / 描述 + 群聊「…」弹层 */
            const t = row.team
            const active = selectedTeamId === t.id
            const showDots = hoverId === `team:${t.id}` || menuFor === `team:${t.id}`
            const gAvatar = avatarById(t.avatar) ?? groupAvatar(t.name)
            return (
              <div
                key={`team:${t.id}`}
                className={rowCls(active, showDots)}
                role="button"
                tabIndex={0}
                onClick={() => onOpenTeam(t.id)}
                onKeyDown={(e) => { if (e.key === 'Enter') onOpenTeam(t.id) }}
                onMouseEnter={() => setHoverId(`team:${t.id}`)}
                onMouseLeave={() => setHoverId(null)}
              >
                <span
                  className={`${styles.empAvatar} ${styles.empAvatarSolid}`}
                  style={{ background: gAvatar.bg }}
                  aria-hidden="true"
                >
                  {gAvatar.icon}
                </span>
                <div className={styles.empRow1}>
                  <span className={styles.empName}>{t.name}</span>
                  {/* 群名后直接显示人数（2026-11-01 需求）：拉人/踢人后不必进设置就能看出规模变化 */}
                  <span className={styles.empNameMeta} title={`${t.members.length} 名成员`}>
                    {t.members.length} 人
                  </span>
                  {/* 「…」常驻渲染、靠 CSS opacity 显隐：条件渲染会让 22px 按钮在 hover 时
                      插入第一行 → 行高被撑大、第二行下移，视觉上「标题副标题间距变大 + 行晃一下」
                      （用户 2026-10-31 反馈）。常驻即布局恒定。 */}
                  <button
                    type="button"
                    className={styles.dotsBtn}
                    aria-label="更多操作"
                    aria-hidden={!showDots}
                    tabIndex={showDots ? 0 : -1}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleMenu(`team:${t.id}`, e.currentTarget)
                    }}
                  >
                    <IconDots />
                  </button>
                </div>
                {/* 第二行：群聊描述（这里用负责人名；空则整行隐藏） */}
                {t.leadName ? (
                  <div className={styles.empRow2}>
                    <span className={styles.empDesc}>{t.leadName}</span>
                  </div>
                ) : null}
                {menuFor === `team:${t.id}` && (
                  <TeamMenu
                    anchor={menuAnchor}
                    team={t}
                    pinned={isPinnedTeam(t.id)}
                    onAction={(action) => {
                      setMenuFor(null)
                      onTeamMenuAction(t, action)
                    }}
                  />
                )}
              </div>
            )
          }
          /* 员工行：头像 + 名字 / 描述 + 员工「…」弹层 */
          const emp = row.emp
          const teamNames = employeeTeamMap.get(emp.id) ?? []
          const showDots = hoverId === `emp:${emp.id}` || menuFor === `emp:${emp.id}`
          // 头像：员工自选（avatar 字段）优先；未设置/未命中 → 「市场 · 数字员工」同名模板映射；再未命中走默认蓝人形
          const avatar = avatarById(emp.avatar) ?? employeeAvatar(emp.name)
          return (
            <div
              key={`emp:${emp.id}`}
              className={rowCls(chatFor === emp.id, showDots)}
              role="button"
              tabIndex={0}
              onClick={() => onOpenChat(emp.id)}
              onKeyDown={(e) => { if (e.key === 'Enter') onOpenChat(emp.id) }}
              onMouseEnter={() => setHoverId(`emp:${emp.id}`)}
              onMouseLeave={() => setHoverId(null)}
            >
              <span
                className={avatar.bg ? `${styles.empAvatar} ${styles.empAvatarSolid}` : styles.empAvatar}
                style={avatar.bg ? { background: avatar.bg } : undefined}
                aria-hidden="true"
              >
                {avatar.icon}
              </span>
              <div className={styles.empRow1}>
                <span className={styles.empName}>{emp.name}</span>
                {/* 同上：常驻渲染，避免 hover 时撑高行导致跳动 */}
                <button
                  type="button"
                  className={styles.dotsBtn}
                  aria-label="更多操作"
                  aria-hidden={!showDots}
                  tabIndex={showDots ? 0 : -1}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleMenu(`emp:${emp.id}`, e.currentTarget)
                  }}
                >
                  <IconDots />
                </button>
              </div>
              {/* 第二行：员工描述（这里用角色 role；空则整行隐藏） */}
              {emp.role ? (
                <div className={styles.empRow2}>
                  <span className={styles.empDesc}>{emp.role}</span>
                </div>
              ) : null}
              {menuFor === `emp:${emp.id}` && (
                <EmployeeMenu
                  anchor={menuAnchor}
                  emp={emp}
                  teamNames={teamNames}
                  pinned={isPinnedEmp(emp.id)}
                  onAction={(action) => {
                    // 点了菜单项就关弹层（弹层根节点 stopPropagation 了 document click，
                    // 不在这里手动关会出现「点了没反应、弹层赖着不走」）
                    setMenuFor(null)
                    onEmpMenuAction(emp, action)
                  }}
                />
              )}
            </div>
          )
        })}
      </div>
    </aside>
  )
}
