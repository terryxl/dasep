/**
 * 左栏（任务 / 员工 双 tab，样式参考左侧工作空间侧栏）—— 从 Employees.tsx 拆出的独立组件。
 *
 * 任务 tab：单聊会话列表（时间倒序）+ 团队区块 + 快捷入口（新建员工 / 创建团队 /
 *           会议室 / IM绑定 / 任务板）+ 审计报告；
 * 员工 tab：全部数字员工微信式列表（头像+名字/团队+状态），行悬浮出「…」弹层（EmployeeMenu）。
 *
 * ⚠️ 网页形态下右侧页面是常驻的，左栏入口只负责「切到哪个视图」，因此列表末尾的
 * 「新建员工 / 新建团队」按钮与页面右上角的 × 都已移除——新建统一走任务 tab 的快捷入口。
 *
 * 自持状态：当前 tab、行悬浮、行弹层（锚点 + 打开中的员工 id）；
 * 数据与动作全部由父级（Employees.tsx）下发，本组件不做 RPC。
 */
import { useEffect, useState } from 'react'
import { IconDots, ICONS } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@dasep-ai/common'
import type { EmployeeConversation } from './services/employee.rpc'
import EmployeeMenu, { type EmployeeMenuAction } from './EmployeeMenu'
import { employeeAvatar, avatarById, groupAvatar, employeeAvatarOf, groupGlyph } from './market/employeeAvatars'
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
  /** 右侧当前显示的入口（高亮对应行）；null = 显示的是单聊/群聊或什么都没有。 */
  activeEntry,
}: {
  sideTab: SideTab
  onSwitchTab: (tab: SideTab) => void
  conversations: EmployeeConversation[] | null
  teams: TeamDetail[]
  sortedEmployees: EmployeeDetail[]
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
  /** 右侧当前显示的入口（高亮对应行）；null = 显示的是单聊/群聊或什么都没有。 */
  activeEntry: SideEntry | null
}) {
  // 员工行「…」弹层（fixed 定位锚点 + 打开中的员工 id）
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  // 员工行悬浮（显示「…」三点按钮；弹层打开时保持显示）
  const [hoverEmp, setHoverEmp] = useState<string | null>(null)

  /** 打开/切换员工「…」弹层（记录锚点按钮，弹层 fixed 贴锚点，抗侧栏滚动裁切）。 */
  const toggleEmpMenu = (empId: string, anchor: HTMLElement) => {
    setMenuAnchor(anchor)
    setMenuFor((prev) => (prev === empId ? null : empId))
  }

  /** 点击弹层外关闭（与壳侧栏「…」同款）。 */
  useEffect(() => {
    if (!menuFor) return
    const onDoc = () => setMenuFor(null)
    document.addEventListener('click', onDoc)
    return () => document.removeEventListener('click', onDoc)
  }, [menuFor])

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
        /* 任务 tab：单聊列表（时间倒序）+ 团队区块 + 快捷入口 + 审计报告 */
        <div className={styles.convList}>
          {conversations === null ? (
            <div className={styles.sideHint}>加载中…</div>
          ) : conversations.filter((c) => c.kind === 'chat').length === 0 ? (
            <div className={styles.sideHint}>暂无单聊——点击员工发起单聊；团队见下方列表。</div>
          ) : (
            conversations
              .filter((c) => c.kind === 'chat')
              .map((c) => {
                const active = chatFor === c.id
                // 会话头像 = 对应数字员工的头像（与员工 tab 完全同款 36px 方块）；员工已删除 → 默认人形
                const avatar = employeeAvatarOf(sortedEmployees.find((e) => e.id === c.id))
                return (
                  <div
                    key={`chat:${c.id}`}
                    className={
                      (active ? `${styles.convRow} ${styles.convRowActive}` : styles.convRow) +
                      ` ${styles.convRowGrid}`
                    }
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenChat(c.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') onOpenChat(c.id)
                    }}
                  >
                    {/* 头像跨两行（grid 第一列，与员工 tab 的 empRow 同款版式） */}
                    <span
                      className={avatar.bg ? `${styles.empAvatar} ${styles.empAvatarSolid}` : styles.empAvatar}
                      style={avatar.bg ? { background: avatar.bg } : undefined}
                      aria-hidden="true"
                    >
                      {avatar.icon}
                    </span>
                    <div className={styles.convRow1}>
                      <span className={styles.convName}>{c.title}</span>
                      <span className={styles.convTime}>{fmtTime(c.lastActiveAt)}</span>
                    </div>
                    <div className={styles.convRow2}>
                      <span className={styles.convPreview}>
                        {c.status === 'active' ? '在线 · 可继续会话' : '已停用'}
                      </span>
                    </div>
                  </div>
                )
              })
          )}
          {/* 团队：所有团队列在快捷入口上方，点击本身打开团队聊天页 */}
          {teams.length > 0 && (
            <div className={styles.teamSection}>
              <div className={styles.teamSectionTitle}>团队</div>
              {teams.map((t) => {
                const active = selectedTeamId === t.id
                // 群头像：多人 glyph + 按团队名哈希固定配色（与员工头像同一套「渐变底 + 白图标」观感）
                const gAvatar = groupAvatar(t.name)
                return (
                  <div
                    key={t.id}
                    className={
                      (active ? `${styles.convRow} ${styles.convRowActive}` : styles.convRow) +
                      ` ${styles.convRowGrid}`
                    }
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenTeam(t.id)}
                    onKeyDown={(e) => { if (e.key === 'Enter') onOpenTeam(t.id) }}
                  >
                    {/* 群头像（多人 glyph）：36px 与员工 tab 头像同尺寸，渐变底 + 白图标 */}
                    <span
                      className={`${styles.empAvatar} ${styles.empAvatarSolid}`}
                      style={{ background: gAvatar.bg }}
                      aria-hidden="true"
                    >
                      {gAvatar.icon}
                    </span>
                    <div className={styles.convRow1}>
                      <span className={styles.convName}>{t.name}</span>
                      <span className={styles.convTime}>{t.members.length} 人</span>
                    </div>
                    <div className={styles.convRow2}>
                      <span className={styles.convPreview}>
                        {t.leadName ? `Lead ${t.leadName}` : '未设 Lead'} · 点此打开团队聊天
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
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
        /* 员工 tab：全部数字员工（微信式列表：头像 + 名字 / 团队 + 状态），按创建时间倒序 */
        <div className={styles.empList}>
          {sortedEmployees.map((emp) => {
            const teamNames = employeeTeamMap.get(emp.id) ?? []
            const showDots = hoverEmp === emp.id || menuFor === emp.id
            // 头像：员工自选（avatar 字段）优先；未设置/未命中 → 「市场 · 数字员工」同名模板映射；再未命中走默认蓝人形
            const avatar = avatarById(emp.avatar) ?? employeeAvatar(emp.name)
            return (
              <div
                key={emp.id}
                className={showDots ? `${styles.empRow} ${styles.empRowHover}` : styles.empRow}
                role="button"
                tabIndex={0}
                onClick={() => onOpenChat(emp.id)}
                onKeyDown={(e) => { if (e.key === 'Enter') onOpenChat(emp.id) }}
                onMouseEnter={() => setHoverEmp(emp.id)}
                onMouseLeave={() => setHoverEmp(null)}
              >
                {/* 头像跨两行（grid 第一列纵跨 row1/row2，与微信式列表一致） */}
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
                        toggleEmpMenu(emp.id, e.currentTarget)
                      }}
                    >
                      <IconDots />
                    </button>
                  )}
                </div>
                <div className={styles.empRow2}>
                  <span className={styles.empTeam} title={teamNames.join('、')}>
                    {teamNames.length > 0 ? teamNames.join('、') : '未入组'}
                  </span>
                  <span className={emp.status === 'active' ? styles.empStatusOn : styles.empStatusOff}>
                    {emp.status === 'active' ? '在线' : '停用'}
                  </span>
                </div>
                {menuFor === emp.id && (
                  <EmployeeMenu
                    anchor={menuAnchor}
                    emp={emp}
                    teamNames={teamNames}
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
