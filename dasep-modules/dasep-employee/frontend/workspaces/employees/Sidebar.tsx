/**
 * 左栏（任务 / 员工 双 tab，样式参考左侧工作空间侧栏）—— 从 Employees.tsx 拆出的独立组件。
 *
 * 任务 tab：单聊会话列表（时间倒序）+ 团队区块 + 审计报告入口；
 * 员工 tab：全部数字员工微信式列表（头像+名字/团队+状态），行悬浮出「…」弹层（EmployeeMenu），
 *           列表末尾「新建员工 / 新建团队」按钮。
 *
 * 自持状态：当前 tab、行悬浮、行弹层（锚点 + 打开中的员工 id）；
 * 数据与动作全部由父级（Employees.tsx）下发，本组件不做 RPC。
 */
import { useEffect, useState } from 'react'
import { IconDots } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@dasep-ai/common'
import type { EmployeeConversation } from './services/employee.rpc'
import EmployeeMenu, { type EmployeeMenuAction } from './EmployeeMenu'
import { employeeAvatar } from './market/employeeAvatars'
import { fmtTime } from './shared'
import styles from './employees.module.scss'

export type SideTab = 'tasks' | 'employees'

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
  onNewEmployee,
  onNewTeam,
  onEmpMenuAction,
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
  onNewEmployee: () => void
  onNewTeam: () => void
  onEmpMenuAction: (emp: EmployeeDetail, action: EmployeeMenuAction) => void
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
        /* 任务 tab：单聊列表（时间倒序）+ 团队区块（放审计报告上方，点击打开团队聊天页）+ 审计报告 */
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
                return (
                  <div
                    key={`chat:${c.id}`}
                    className={active ? `${styles.convRow} ${styles.convRowActive}` : styles.convRow}
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenChat(c.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') onOpenChat(c.id)
                    }}
                  >
                    <div className={styles.convRow1}>
                      <span className={styles.convIcon} aria-hidden="true">👤</span>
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
          {/* 团队：所有团队列在审计报告上方，点击本身打开团队聊天页 */}
          {teams.length > 0 && (
            <div className={styles.teamSection}>
              <div className={styles.teamSectionTitle}>团队</div>
              {teams.map((t) => {
                const active = selectedTeamId === t.id
                return (
                  <div
                    key={t.id}
                    className={active ? `${styles.convRow} ${styles.convRowActive}` : styles.convRow}
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenTeam(t.id)}
                    onKeyDown={(e) => { if (e.key === 'Enter') onOpenTeam(t.id) }}
                  >
                    <div className={styles.convRow1}>
                      <span className={styles.convIcon} aria-hidden="true">👥</span>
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
          {/* 审计报告：右侧页面视图（非弹窗） */}
          <div
            className={styles.auditEntry}
            role="button"
            tabIndex={0}
            onClick={onOpenAudit}
            onKeyDown={(e) => { if (e.key === 'Enter') onOpenAudit() }}
          >
            <span className={styles.convIcon} aria-hidden="true">📋</span>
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
            // 头像与「市场 · 数字员工」卡片同源（同名模板同配色/图标；未命中走默认蓝人形）
            const avatar = employeeAvatar(emp.name)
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
                    onAction={(action) => onEmpMenuAction(emp, action)}
                  />
                )}
              </div>
            )
          })}
          {/* 新建员工 / 新建团队（员工 tab 内列表末尾） */}
          <div className={styles.sideFoot}>
            <button type="button" className={styles.sideBtn} onClick={onNewEmployee}>
              + 新建员工
            </button>
            <button type="button" className={styles.sideBtn} onClick={onNewTeam}>
              + 新建团队
            </button>
          </div>
        </div>
      )}
    </aside>
  )
}
