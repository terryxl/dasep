/**
 * 左栏（任务 / 员工 双 tab，样式参考左侧工作空间侧栏）—— 从 Employees.tsx 拆出的独立组件。
 *
 * 任务 tab：单聊会话列表（时间倒序；主标题=该员工最近的任务名，副标题=员工名）
 *           + 快捷入口（新建员工 / 创建团队 / 会议室 / IM绑定 / 任务板）+ 审计报告；
 * 员工 tab：数字员工**与团队**混在一起（2026-10-30 团队区块从任务 tab 挪过来），
 *           置顶在最前、其余按最近对话时间倒序；行悬浮出「…」弹层
 *           （员工 = EmployeeMenu，团队 = TeamMenu，都带「置顶」）。
 *
 * ⚠️ 网页形态下右侧页面是常驻的，左栏入口只负责「切到哪个视图」，因此列表末尾的
 * 「新建员工 / 新建团队」按钮与页面右上角的 × 都已移除——新建统一走任务 tab 的快捷入口。
 *
 * 自持状态：当前 tab、行悬浮、行弹层（锚点 + 打开中的员工/团队 id）；
 * 数据、排序与动作全部由父级（Employees.tsx）下发，本组件不做 RPC。
 */
import { useEffect, useState } from 'react'
import { IconDots, ICONS } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { EmployeeConversation } from './services/employee.rpc'
import EmployeeMenu, { type EmployeeMenuAction } from './EmployeeMenu'
import TeamMenu, { type TeamMenuAction } from './TeamMenu'
import { employeeAvatarOf, avatarById, groupAvatar, groupGlyph, employeeAvatar } from './market/employeeAvatars'
import { fmtTime } from './shared'
import styles from './employees.module.scss'

export type SideTab = 'tasks' | 'employees'

/**
 * 任务 tab 的快捷入口（排在「审计报告」上方）—— **全部**打开右侧独立页面（不弹窗）：
 *   - newEmployee 新建员工：EmployeeWizard（页面载体；编辑走员工行「…」→ 设置，同一组件）；
 *   - newTeam    创建团队：TeamCreatePanel（与弹窗版共用 TeamCreateForm）；
 *   - meeting / im / board：右侧独立视图，页面顶部选团队（IM 绑定还可切员工维度）。
 *
 * activeEntry = 右侧当前正在显示的入口（该行高亮，与会话行选中态同款底色），
 * 由父级编排层下发——本组件不持有「哪个页面开着」的判断。
 */
export type SideEntry = 'newEmployee' | 'newTeam' | 'meeting' | 'im' | 'board' | 'audit'

/* 快捷入口图标：白色矢量线性图标（组件库 ICONS + 群 glyph），替代原 emoji */
const QUICK_ENTRIES = [
  { key: 'newEmployee', icon: ICONS['user'], label: '新建员工', action: 'newEmployee' },
  { key: 'newTeam', icon: groupGlyph, label: '创建团队', action: 'newTeam' },
  { key: 'meeting', icon: ICONS['window'], label: '会议室', action: 'meeting' },
  { key: 'im', icon: ICONS['link'], label: 'IM绑定', action: 'im' },
  { key: 'board', icon: ICONS['layers'], label: '任务板', action: 'board' },
] as const

/** 员工 tab 的混排行（父级排好序：置顶在前、按最近对话时间倒序）。 */
export type EmpTabRow =
  | { kind: 'employee'; emp: EmployeeDetail }
  | { kind: 'team'; team: TeamDetail }

/** 任务 tab 的任务行（2026-10-30）：主标题 = 任务名，副标题 = 员工/团队名。 */
export interface TaskChatRow {
  taskId: string
  /** 任务名（行主标题）。 */
  title: string
  /** 员工名 / 团队名（行副标题）。 */
  subtitle: string
  /** 最近更新时间（行右侧时间）。 */
  at: number
  /** 负责人（员工 UUID）；null = 未认领 → 点行退到任务板。 */
  employeeId: string | null
}

export default function Sidebar({
  sideTab,
  onSwitchTab,
  conversations,
  teams,
  sortedEmployees,
  employeeTeamMap,
  chatFor,
  selectedTeamId,
  onOpenChat,
  onOpenTeam,
  onOpenAudit,
  // 快捷入口（审计报告上方）：各自打开右侧独立页面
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
  // 最近对话时间（员工 tab 行副标题 + 任务 tab 会话行时间）：key = 会话 id
  lastActiveMap,
  // 任务名（任务 tab 会话行主标题）：key = 会话 id（该员工/团队最近的任务；无任务回落名字）
  taskTitleMap,
  /** 右侧当前显示的入口（高亮对应行）；null = 显示的是单聊/群聊或什么都没有。 */
  activeEntry,
  /** 任务 tab 的任务行（主标题=任务名、副标题=员工/团队名；空则回落到会话行）。 */
  taskChatRows,
  /** 点任务行 → 打开该任务的独立会话。 */
  onOpenTaskChat,
  /** 当前打开的任务会话 taskId（任务行高亮用）。 */
  taskChatOpen,
}: {
  sideTab: SideTab
  onSwitchTab: (tab: SideTab) => void
  conversations: EmployeeConversation[] | null
  teams: TeamDetail[]
  sortedEmployees: EmpTabRow[]
  employeeTeamMap: Map<string, string[]>
  /** 当前打开的单聊员工 id（列表高亮）。 */
  chatFor: string | null
  /** 当前打开的团队 id（团队行高亮）。 */
  selectedTeamId: string | null
  onOpenChat: (employeeId: string) => void
  onOpenTeam: (teamId: string) => void
  onOpenAudit: () => void
  /** 新建员工页（右侧独立视图；编辑复用同一组件，由父级决定 editEmp）。 */
  onOpenNewEmployee: () => void
  /** 创建团队页（右侧独立视图；与弹窗版共用 TeamCreateForm）。 */
  onOpenNewTeam: () => void
  /** 会议室页（右侧独立视图；顶部选团队后查看/发起会议）。 */
  onOpenMeeting: () => void
  /** IM 绑定页（右侧独立视图；顶部选团队/员工后管绑定）。 */
  onOpenIm: () => void
  /** 任务板页（右侧独立视图；顶部选团队后管任务）。 */
  onOpenTaskBoard: () => void
  onEmpMenuAction: (emp: EmployeeDetail, action: EmployeeMenuAction) => void
  onTeamMenuAction: (team: TeamDetail, action: TeamMenuAction) => void
  isPinnedEmp: (id: string) => boolean
  isPinnedTeam: (id: string) => boolean
  /** 会话 id → 最近对话时间戳。 */
  lastActiveMap: Map<string, number>
  /** 会话 id → 最近任务名。 */
  taskTitleMap: Map<string, string>
  /** 右侧当前显示的入口（高亮对应行）；null = 显示的是单聊/群聊或什么都没有。 */
  activeEntry: SideEntry | null
  /** 任务 tab 的任务行（主标题=任务名；空数组 = 回落成会话行）。 */
  taskChatRows: TaskChatRow[]
  /** 点任务行 → 打开该任务的独立会话（S37）。 */
  onOpenTaskChat: (employeeId: string, taskId: string) => void
  /** 当前打开的任务会话 taskId（任务行高亮）。 */
  taskChatOpen: string | null
}) {
  // 员工/团队行「…」弹层（fixed 定位锚点 + 打开中的 id）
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

  // 行容器统一用「两列网格」（头像纵跨两行 + 右侧名字/副标题）：
  // 之前借用 .convRow（flex column）会把头像顶到单独一行（2026-10-30 真机反馈「头像怎么一行显示了」）。
  const rowCls = (active: boolean, hover: boolean) =>
    (active ? `${styles.empRow} ${styles.convRowActive}` : styles.empRow) +
    (hover ? ` ${styles.empRowHover}` : '')

  return (
    <aside className={styles.sidebar}>
      <div className={styles.sideTabs}>
        <button
          type="button"
          className={sideTab === 'tasks' ? `${styles.sideTab} ${styles.sideTabOn}` : styles.sideTab}
          onClick={() => onSwitchTab('tasks')}
        >
          任务
        </button>
        <button
          type="button"
          className={sideTab === 'employees' ? `${styles.sideTab} ${styles.sideTabOn}` : styles.sideTab}
          onClick={() => onSwitchTab('employees')}
        >
          员工
        </button>
      </div>

      {sideTab === 'tasks' ? (
        /* 任务 tab：单聊会话列表（主标题=最近任务名，副标题=员工名）+ 快捷入口 + 审计报告。
           （团队已挪到员工 tab，不再在此显示。） */
        <div className={styles.convList}>
          {/* ① 任务行（2026-10-30 用户口径）：主标题 = **任务名**（不是员工名），副标题 = 员工/团队名。
              点进去是该任务的独立会话（S37「每任务一条会话」）；没有负责人时退到任务板。 */}
          {taskChatRows.length > 0 ? (
            taskChatRows.map((r) => {
              const emp = r.employeeId !== null
                ? sortedEmployees.find((x) => x.kind === 'employee' && x.emp.id === r.employeeId)
                : undefined
              const avatar = employeeAvatarOf(emp !== undefined && emp.kind === 'employee' ? emp.emp : undefined)
              const active = taskChatOpen === r.taskId
              const hover = hoverId === `task:${r.taskId}`
              const open = () => {
                if (r.employeeId !== null) onOpenTaskChat(r.employeeId, r.taskId)
                else onOpenTaskBoard()
              }
              return (
                <div
                  key={`task:${r.taskId}`}
                  className={rowCls(active, hover)}
                  role="button"
                  tabIndex={0}
                  onClick={open}
                  onKeyDown={(e) => { if (e.key === 'Enter') open() }}
                  onMouseEnter={() => setHoverId(`task:${r.taskId}`)}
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
                    <span className={styles.convName} title={r.title}>{r.title}</span>
                    <span className={styles.convTime}>{r.at > 0 ? fmtTime(r.at) : ''}</span>
                  </div>
                  <div className={styles.empRow2}>
                    <span className={styles.empTeam}>{r.subtitle}</span>
                  </div>
                </div>
              )
            })
          ) : conversations === null ? (
            <div className={styles.sideHint}>加载中…</div>
          ) : conversations.filter((c) => c.kind === 'chat').length === 0 ? (
            <div className={styles.sideHint}>暂无单聊——到员工 tab 点击员工发起。</div>
          ) : (
            conversations
              .filter((c) => c.kind === 'chat')
              .map((c) => {
                const active = chatFor === c.id
                const hover = hoverId === c.id
                // 会话头像 = 对应数字员工的头像（与员工 tab 完全同款 36px 方块）；员工已删除 → 默认人形
                const empRow = sortedEmployees.find((r) => r.kind === 'employee' && r.emp.id === c.id)
                const avatar = employeeAvatarOf(empRow !== undefined && empRow.kind === 'employee' ? empRow.emp : undefined)                // 主标题 = 该员工最近的任务名（无任务回落员工名）；副标题 = 员工名
                const mainTitle = taskTitleMap.get(c.id) ?? c.title
                const last = lastActiveMap.get(c.id)
                return (
                  <div
                    key={`chat:${c.id}`}
                    className={rowCls(active, hover)}
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenChat(c.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') onOpenChat(c.id)
                    }}
                    onMouseEnter={() => setHoverId(c.id)}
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
                      <span className={styles.convName} title={mainTitle}>{mainTitle}</span>
                      <span className={styles.convTime}>{last !== undefined ? fmtTime(last) : ''}</span>
                    </div>
                    <div className={styles.empRow2}>
                      <span className={styles.convPreview}>{c.title}</span>
                    </div>
                  </div>
                )
              })
          )}
          {/* 快捷入口：新建员工 / 创建团队 / 会议室 / IM绑定 / 任务板 —— 各自打开右侧独立页面。
              行样式与「审计报告」同款（图标 + 名称 + 尾部 ›）。 */}
          {QUICK_ENTRIES.map((e) => {
            const onClick =
              e.action === 'newEmployee' ? onOpenNewEmployee
                : e.action === 'newTeam' ? onOpenNewTeam
                  : e.action === 'meeting' ? onOpenMeeting
                    : e.action === 'im' ? onOpenIm
                      : onOpenTaskBoard
            // 选中态：右侧正显示该入口对应的页面 → 该行高亮（与会话行同款底色）
            const active = activeEntry === e.action
            return (
              <div
                key={e.key}
                className={
                  active
                    ? `${styles.auditEntry} ${styles.auditEntryActive}`
                    : styles.auditEntry
                }
                role="button"
                aria-current={active ? 'true' : undefined}
                tabIndex={0}
                onClick={onClick}
                onKeyDown={(ev) => { if (ev.key === 'Enter') onClick() }}
              >
                <span className={styles.entryIcon} aria-hidden="true">{e.icon}</span>
                <span className={styles.convName}>{e.label}</span>
                <span className={styles.auditEntryArrow} aria-hidden="true">›</span>
              </div>
            )
          })}
          {/* 审计报告：右侧页面视图（非弹窗） */}
          <div
            className={
              activeEntry === 'audit'
                ? `${styles.auditEntry} ${styles.auditEntryActive}`
                : styles.auditEntry
            }
            role="button"
            aria-current={activeEntry === 'audit' ? 'true' : undefined}
            tabIndex={0}
            onClick={onOpenAudit}
            onKeyDown={(e) => { if (e.key === 'Enter') onOpenAudit() }}
          >
            <span className={styles.entryIcon} aria-hidden="true">{ICONS['shield']}</span>
            <span className={styles.convName}>审计报告</span>
            <span className={styles.auditEntryArrow} aria-hidden="true">›</span>
          </div>
        </div>
      ) : (
        /* 员工 tab：数字员工与团队混排（父级排序：置顶在前 → 最近对话时间倒序）。
           行 = 头像 + 名字/最近对话时间 + 悬浮「…」弹层（员工/团队各自的菜单）。 */
        <div className={styles.empList}>
          {sortedEmployees.length === 0 && teams.length === 0 && (
            <div className={styles.sideHint}>暂无员工与团队——先在任务 tab 创建。</div>
          )}
          {sortedEmployees.map((row) => {
            if (row.kind === 'team') {
              /* 团队行：群头像 + 名字 / 最近对话时间 + 团队「…」弹层 */
              const t = row.team
              const active = selectedTeamId === t.id
              const showDots = hoverId === `team:${t.id}` || menuFor === `team:${t.id}`
              const gAvatar = groupAvatar(t.name)
              const last = lastActiveMap.get(t.id)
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
                    {showDots && (
                      <button
                        type="button"
                        className={styles.dotsBtn}
                        aria-label="更多操作"
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleMenu(`team:${t.id}`, e.currentTarget)
                        }}
                      >
                        <IconDots />
                      </button>
                    )}
                  </div>
                  <div className={styles.empRow2}>
                    <span className={styles.empTeam}>{last !== undefined ? fmtTime(last) : '暂无对话'}</span>
                    <span className={styles.empStatusOn}>{t.members.length} 人</span>
                  </div>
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
            /* 员工行：头像 + 名字 / 最近对话时间 + 员工「…」弹层 */
            const emp = row.emp
            const teamNames = employeeTeamMap.get(emp.id) ?? []
            const showDots = hoverId === `emp:${emp.id}` || menuFor === `emp:${emp.id}`
            // 头像：员工自选（avatar 字段）优先；未设置/未命中 → 「市场 · 数字员工」同名模板映射；再未命中走默认蓝人形
            const avatar = avatarById(emp.avatar) ?? employeeAvatar(emp.name)
            const last = lastActiveMap.get(emp.id)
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
                  {showDots && (
                    <button
                      type="button"
                      className={styles.dotsBtn}
                      aria-label="更多操作"
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleMenu(`emp:${emp.id}`, e.currentTarget)
                      }}
                    >
                      <IconDots />
                    </button>
                  )}
                </div>
                <div className={styles.empRow2}>
                  <span className={styles.empTeam}>{last !== undefined ? fmtTime(last) : '暂无对话'}</span>
                  <span className={emp.status === 'active' ? styles.empStatusOn : styles.empStatusOff}>
                    {emp.status === 'active' ? '在线' : '停用'}
                  </span>
                </div>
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
      )}
    </aside>
  )
}
