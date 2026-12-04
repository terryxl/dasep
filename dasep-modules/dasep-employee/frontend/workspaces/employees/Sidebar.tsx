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
import type { SessionRowState } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import EmployeeMenu, { type EmployeeMenuAction } from './EmployeeMenu'
import TeamMenu, { type TeamMenuAction } from './TeamMenu'
import OwnerProfile, { type OwnerQuickEntry } from './OwnerProfile'
import { avatarById, groupAvatar, groupGlyph, employeeAvatar } from './market/employeeAvatars'
import { employeeDisplayName, teamDisplayName } from './shared'
import type { ActivityKey } from './useEmployeeActivity'
import styles from './employees.module.scss'

/* 入口弹层项：白色矢量线性图标（组件库 ICONS + 群 glyph）+ 文案，沿用原任务 tab 快捷入口。 */
const QUICK_ENTRIES: OwnerQuickEntry[] = [
  { key: 'newEmployee', icon: ICONS['user'], label: '添加员工', action: 'newEmployee' },
  { key: 'newTeam', icon: groupGlyph, label: '创建群聊', action: 'newTeam' },
  // 会议室入口（2026-12-01 暂时下线）：这是全局唯一的用户可达入口，注释后 onPick('meeting') /
  // onOpenMeeting / openPage('meeting') / MeetingRoomPanel 整条链即不可达，但代码全部保留。
  // 恢复会议室只需取消下一行注释，其余无需改动。
  // { key: 'meeting', icon: ICONS['window'], label: '会议室', action: 'meeting' },
  { key: 'im', icon: ICONS['link'], label: 'IM绑定', action: 'im' },
  { key: 'board', icon: ICONS['layers'], label: '任务板', action: 'board' },
  { key: 'memoryCost', icon: ICONS['chart'], label: '记忆成本', action: 'memoryCost' },
]

/** 员工 tab 的混排行（父级排好序：置顶在前、按最近对话时间倒序）。 */
export type EmpTabRow =
  | { kind: 'employee'; emp: EmployeeDetail }
  | { kind: 'team'; team: TeamDetail }

/**
 * 行活动标志（2026-11-01）：与主程序左侧会话行**同一套口径**
 * （`@dasep-ai/component` 的 sessionActivityStore）。
 *
 * 为什么不在侧栏里自己算：running / 已读水位 / 当前会话豁免这三件事一旦分头实现就会漂移，
 * 用户看到的是「主程序有转圈，员工这里没有」这种难以解释的不一致。
 */
function RowStateMark({ state }: { state: SessionRowState | undefined }) {
  if (state === undefined) return null
  const running = state === 'running'
  return (
    <span
      className={running ? `${styles.empState} ${styles.empStateRunning}` : `${styles.empState} ${styles.empStateUnread}`}
      title={running ? '正在回复中' : '未查看消息'}
      aria-label={running ? '正在回复中' : '未查看消息'}
      role="img"
    />
  )
}

export default function Sidebar({
  teams,
  sortedEmployees,
  employees,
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
  onOpenMemoryCost,
  pendingReviewCount,
  pendingDispatchCount,
  pendingApprovalCount,
  pendingAskCount,
  onEmpMenuAction,
  onTeamMenuAction,
  // 置顶（员工 tab 混排的排序权重已由父级算好，这里只用来渲染菜单文案）
  isPinnedEmp,
  isPinnedTeam,
  activityState,
}: {
  teams: TeamDetail[]
  sortedEmployees: EmpTabRow[]
  /** 全量员工（未命名群的展示名要用成员昵称拼；null/undefined = 尚未加载）。 */
  employees: EmployeeDetail[] | null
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
  /** P0-5 记忆面月度成本页（右侧独立视图；dasep_audit 里 memory/* 事件按月聚合的只读展示）。 */
  onOpenMemoryCost: () => void
  /**
   * 待验收条数（任务板入口角标）。验收默认开着 —— 员工交完活停在「待验收」，
   * 这个数字是「现在有活等我点头」的唯一外部提示；入口藏在九宫格弹层里时人根本不会去看。
   */
  pendingReviewCount: number
  /** 待派发数（Lead 提了草案、等真人点头）。与待验收合并成一个角标数字。 */
  pendingDispatchCount: number
  /**
   * 待授权数（员工执行中卡在工具授权上）。
   *
   * 与「派发确认」是**两件事**（详见 docs/super-agent-integration-plan.md §23）：
   * 派发确认是开工前（这活要不要派人），授权是执行中（这一步要不要允许）。
   * 但两者的后果一样 —— 人不点头，活儿停在那儿，所以并进同一枚角标。
   */
  pendingApprovalCount: number
  /** 待答复的求助数（员工卡住、等真人回话）。 */
  pendingAskCount: number
  onEmpMenuAction: (emp: EmployeeDetail, action: EmployeeMenuAction) => void
  onTeamMenuAction: (team: TeamDetail, action: TeamMenuAction) => void
  isPinnedEmp: (id: string) => boolean
  isPinnedTeam: (id: string) => boolean
  /** 该行的活动状态（正在回复中 / 未查看消息）；undefined = 不显示标志。 */
  activityState: (key: ActivityKey) => SessionRowState | undefined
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
      {/* 左栏顶部「真人档案」头像卡：机器人图标 + 昵称（双击改）+ 右上入口弹层，参考 GrokBot 首页左上。
          2026-11-30：头像右下角任务板角标已整块删除，入口只留右上九宫格；
          待办小红点改挂九宫格按钮 + 弹层里的任务板项。 */}
      <OwnerProfile
        entries={QUICK_ENTRIES}
        onPick={(action) => {
          if (action === 'newEmployee') onOpenNewEmployee()
          else if (action === 'newTeam') onOpenNewTeam()
          else if (action === 'meeting') onOpenMeeting()
          else if (action === 'im') onOpenIm()
          else if (action === 'board') onOpenTaskBoard()
          else if (action === 'memoryCost') onOpenMemoryCost()
        }}
        pendingReviewCount={pendingReviewCount}
        pendingDispatchCount={pendingDispatchCount}
        pendingApprovalCount={pendingApprovalCount}
        pendingAskCount={pendingAskCount}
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
            // 未命名群（2026-11-02）：展示名 = 成员「昵称/名字」中文逗号拼接（不落库，动态派生）。
            const teamName = teamDisplayName(t, employees)
            const gAvatar = avatarById(t.avatar) ?? groupAvatar(teamName)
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
                  <span className={styles.empName}>{teamName}</span>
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
                  {/* 状态位（running 转圈 / unread 绿点）：行最右（2026-11-02，照主程序会话行——
                      状态位与时间同位靠右，hover 时让位给操作按钮）。 */}
                  <RowStateMark state={activityState(`team:${t.id}`)} />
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
          const showDots = hoverId === `emp:${emp.id}` || menuFor === `emp:${emp.id}`
          const empDisabled = emp.status !== 'active'
          // 头像：员工自选（avatar 字段）优先；未设置/未命中 → 「市场 · 数字员工」同名模板映射；再未命中走默认蓝人形
          const avatar = avatarById(emp.avatar) ?? employeeAvatar(emp.name)
          return (
            <div
              key={`emp:${emp.id}`}
              className={rowCls(chatFor === emp.id, showDots) + (empDisabled ? ` ${styles.empRowDisabled}` : '')}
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
                {/* 展示名统一为 **昵称（名字）**（2026-11-02）：与单聊头、消息头行、@ 候选同口径；
                    没设昵称就只显示名字。title 留全名，防窄栏省略后看不全。 */}
                <span className={styles.empName} title={employeeDisplayName(emp)}>
                  {employeeDisplayName(emp)}
                </span>
                {empDisabled && <span className={styles.empDisabledTag}>停用</span>}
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
                  {/* 状态位（running 转圈 / unread 绿点）：行最右（2026-11-02，照主程序会话行）。 */}
                  <RowStateMark state={activityState(`emp:${emp.id}`)} />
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
