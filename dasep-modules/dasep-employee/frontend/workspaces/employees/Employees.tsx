/**
 * 数字员工工作台 —— 员工列表 / 团队管理 + 单聊入口（S6–S9）。编排层（薄壳）。
 *
 * 本页已按功能块拆分为独立组件（全部位于本目录，随 `React.lazy` 懒加载，用到才拉取分包）：
 *   - Sidebar            左栏（任务/员工双 tab；员工 tab = 员工+团队混排 + 行「…」弹层）
 *   - ChatPanel          单聊窗口（S8 冷恢复闭环 + 附件通路 + 模型调用链 tab）
 *   - TeamPanel          群聊窗口（团队聊天 TeamChat + 头部编辑笔 / 编辑 / 任务列表）
 *   - AuditPanel         审计报告（右侧区域视图）
 *   - TeamCreatePanel    创建/编辑团队（右侧独立页；复用 TeamCreateForm，编辑预填）
 *   - MeetingRoomPanel   会议室（右侧独立页；顶部选团队）
 *   - ImBindingPage      IM 绑定（右侧独立页；顶部选团队/员工）
 *   - TaskBoardPanel     任务板列表页（自取数据；可带初始过滤目标跳入）
 *   - TaskPublishPage / TaskDetailPage / TaskArtifactsPage（任务板子页，顶层切换）
 *   - EmployeeWizard     员工创建/编辑向导（右侧独立页，非弹窗）
 *   - EmpSettingDialog   单聊工具条：运行设置弹窗（模型/权限/工作空间）
 *   - MsgDialog          发消息对话框（mailbox 转发）
 *   - RenameDialog       重命名对话框（员工/团队共用同一弹窗形态）
 *   - ImBindingDialog    员工 IM 绑定弹窗（S25）
 * 删除员工/团队二次确认复用 dasep-component 共享的 ConfirmDialog（模块内无自研确认框）。
 *
 * 2026-10-30 编排层新增：
 *  - 员工 tab 混排：员工 + 团队按「置顶 → 最近对话时间」排序（置顶落 localStorage，usePins）；
 *  - 任务 tab 会话行主标题 = 该员工/团队最近的任务名（数据源 = 全团队 taskList）；
 *  - 团队「…」菜单：置顶 / 重命名 / 编辑（TeamCreatePanel 预填）/ 任务列表（跳任务板带过滤）
 *    / 删除（成员/聊天历史/任务/会议随 FK 级联清理，ConfirmDialog 二次确认）；
 *  - 员工「…」菜单新增：置顶 / 任务列表；聊天头部编辑笔 → RenameDialog。
 */
import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { ConfirmDialog } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail, RosterProjection } from '@domain/index'
import {
  useEmployeeRpc,
  type EmployeeConversation,
  type TeamTaskWire,
} from './services/employee.rpc'
import type { EmployeeMenuAction } from './EmployeeMenu'
import type { TeamMenuAction } from './TeamMenu'
import type { EmpTabRow, SideEntry, TaskChatRow } from './Sidebar'
import { buildEmployeeTeamMap, usePins, type EmpSettingTarget } from './shared'
import styles from './employees.module.scss'

// ── 拆分组件：全部懒加载（Vite 自动分包，弹窗/面板打开时才拉取）──
const Sidebar = lazy(() => import('./Sidebar'))
const ChatPanel = lazy(() => import('./ChatPanel'))
const TeamPanel = lazy(() => import('./TeamPanel'))
const TeamCreatePanel = lazy(() => import('./TeamCreatePanel'))
const MeetingRoomPanel = lazy(() => import('./MeetingRoomPanel'))
const ImBindingPage = lazy(() => import('./ImBindingPage'))
const TaskBoardPanel = lazy(() => import('./TaskBoardPanel'))
const TaskPublishPage = lazy(() => import('./TaskPublishPage'))
const TaskDetailPage = lazy(() => import('./TaskDetailPage'))
const TaskArtifactsPage = lazy(() => import('./TaskArtifactsPage'))
const TaskAuditPage = lazy(() => import('./TaskAuditPage'))
const EmployeeWizard = lazy(() => import('./EmployeeWizard'))
const EmpSettingDialog = lazy(() => import('./EmpSettingDialog'))
const MsgDialog = lazy(() => import('./MsgDialog'))
const RenameDialog = lazy(() => import('./RenameDialog'))
const ImBindingDialog = lazy(() => import('./ImBindingDialog'))

/** 主区面板（单聊/群聊/审计/会议室/IM绑定/任务板）加载中的占位（与页面初始加载同一文案）。 */
function panelFallback() {
  return <div className={styles.loading}>加载中…</div>
}

/** 右侧区域独立页（左栏任务 tab 快捷入口打开：新建员工 / 创建团队 / 会议室 / IM绑定 / 任务板）。 */
type SidePage = 'newTeam' | 'meeting' | 'im' | 'board' | 'newEmployee'


export default function Employees() {
  const rpc = useEmployeeRpc()
  const [employees, setEmployees] = useState<EmployeeDetail[] | null>(null)
  const [teams, setTeams] = useState<TeamDetail[] | null>(null)
  const [roster, setRoster] = useState<RosterProjection | null>(null)
  // 左侧任务 tab：单聊会话列表（聊天窗口聚合）
  const [conversations, setConversations] = useState<EmployeeConversation[] | null>(null)
  // 全团队任务（任务 tab 会话行「最近任务名」数据源；与任务板同一条取数口径）
  const [allTasks, setAllTasks] = useState<TeamTaskWire[]>([])
  const [error, setError] = useState<string | null>(null)
  // 左侧双 tab：任务（聊天窗口列表）/ 员工（员工+团队混排）；默认进「任务」
  const [sideTab, setSideTab] = useState<'tasks' | 'employees'>('tasks')
  // 置顶（员工 tab 混排的排序权重；localStorage 持久化）
  const pinCtl = usePins()
  // 会话窗口：单聊员工 id / 选中团队 id / 审计报告（三者互斥占据右侧区域）
  const [chatFor, setChatFor] = useState<string | null>(null)
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null)
  /** 右侧独立页（会议室 / IM绑定 / 任务板；null = 不占右侧区域）。 */
  const [page, setPage] = useState<SidePage | null>(null)
  // 弹窗开关（全部懒加载，关闭即卸载）
  const [msgDialogFor, setMsgDialogFor] = useState<string | null>(null)
  const [renameFor, setRenameFor] = useState<EmployeeDetail | null>(null)
  /** 团队重命名（RenameDialog 与员工共用同一弹窗形态）。 */
  const [renameTeamFor, setRenameTeamFor] = useState<TeamDetail | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<EmployeeDetail | null>(null)
  /** 团队删除二次确认（成员/聊天历史/任务/会议随 FK 级联清理）。 */
  const [confirmDeleteTeam, setConfirmDeleteTeam] = useState<TeamDetail | null>(null)
  /** S25 IM 绑定弹窗：当前员工（null = 关闭）。 */
  const [bindingEmpId, setBindingEmpId] = useState<string | null>(null)
  /** 单聊工具条：修改员工运行设置（模型 / 权限 / 工作空间）。 */
  const [empSetting, setEmpSetting] = useState<EmpSettingTarget | null>(null)
  /** S23 向导：以右侧独立页呈现（page='newEmployee'）；wizardEdit 为编辑目标（null = 新建）。 */
  const [wizardEdit, setWizardEdit] = useState<EmployeeDetail | null>(null)
  /** 团队编辑：TeamCreatePanel 的预填目标（null = 新建团队页）。 */
  const [teamEdit, setTeamEdit] = useState<TeamDetail | null>(null)
  /** 任务板的初始过滤目标（'team:<id>' / 'emp:<id>' / ''；「任务列表」菜单跳入时带上）。 */
  const [boardTarget, setBoardTarget] = useState('')
  /** S37：任务对话视图（每任务一条独立会话，与单聊主线隔离）。非 null 时右侧区域渲染
   *  ChatPanel(task 模式) 覆盖任务板；关闭（返回）即回到任务板。 */
  const [taskChat, setTaskChat] = useState<{ employeeId: string; taskId: string } | null>(null)
  /** 任务板子路由（2026-10-30 改版）：列表 / 发布 / 查看 / 产物 / 审计 —— **完全独立**的页
   *  （各自拉数据、各自渲染 aside，互不嵌套；这里只做顶层切换，不持有页面状态）。 */
  type BoardPage =
    | { name: 'list' }
    | { name: 'publish' }
    | { name: 'view'; taskId: string; taskTitle: string }
    | { name: 'artifacts'; taskId: string; taskTitle: string }
    | { name: 'audit'; taskId: string; taskTitle: string }
  const [boardPage, setBoardPage] = useState<BoardPage>({ name: 'list' })

  /** 重载全部数据（写操作成功后调用，roster 同步刷新；聊天窗口列表与任务名一并刷新）。 */
  const reload = () => {
    return Promise.all([rpc.employeeList(), rpc.teamList(), rpc.roster(), rpc.conversations()])
      .then(async ([emp, team, ros, conv]) => {
        setEmployees(emp)
        setTeams(team)
        setRoster(ros)
        setConversations(conv)
        // 任务名数据源：全团队任务一次拉回（团队量小；失败降级为空 → 行标题回落名字）
        const lists = await Promise.all(
          team.map((t) => rpc.taskList(t.id).catch(() => [] as TeamTaskWire[])),
        )
        setAllTasks(lists.flat())
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err))
      })
  }

  useEffect(() => {
    // 壳层 ModuleWorkspace 渲染模块页面时不传 active prop（其它模块 workspace 均为
    // 挂载即加载）；这里不设门控，挂载即拉取初始数据，避免页面永久停在「加载中…」。
    void reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 打开员工单聊：仅设置窗口身份，chatOpen 幂等开会话由 ChatPanel 挂载时完成。 */
  const openChatPanel = (employeeId: string) => {
    setSelectedTeamId(null)
    setPage(null)
    setChatFor(employeeId)
  }

  /** 打开团队详情面板（与单聊互斥）。 */
  const openTeamPanel = (teamId: string) => {
    setChatFor(null)
    setPage(null)
    setSelectedTeamId(teamId)
  }

  /** S37：打开某任务的独立会话（与单聊主线隔离）。覆盖在任务板之上，关闭即回到任务板。 */
  const openTaskChat = (employeeId: string, taskId: string) => {
    setChatFor(null)
    setSelectedTeamId(null)
    setPage('board')
    setTaskChat({ employeeId, taskId })
  }

  /** 打开任务板（可带初始过滤目标；员工/团队菜单「任务列表」都走这里）。 */
  const openBoard = (target = '') => {
    setChatFor(null)
    setSelectedTeamId(null)
    setTaskChat(null)
    setBoardPage({ name: 'list' })
    setBoardTarget(target)
    setPage('board')
  }

  /** 打开右侧独立页（会议室 / IM绑定）：与单聊 / 群聊 / 审计互斥。 */
  const openPage = (next: SidePage) => {
    setChatFor(null)
    setSelectedTeamId(null)
    setPage(next)
  }

  /** 打开团队编辑页（预填；团队「…→编辑」与聊天页「编辑」按钮共用）。 */
  const openTeamEdit = (team: TeamDetail) => {
    setChatFor(null)
    setSelectedTeamId(null)
    setTeamEdit(team)
    setPage('newTeam')
  }

  /** 员工启停切换（S9：disabled 员工不再被注入/派单，chatOpen 拒绝）。 */
  const toggleEmployeeStatus = async (emp: EmployeeDetail) => {
    const next = emp.status === 'active' ? 'disabled' : 'active'
    if (chatFor === emp.id) setChatFor(null)
    try {
      await rpc.employeeSetStatus(emp.id, next)
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  /** 删除员工（DAO 级联删关联表 + 团队成员行；lead 引用 SET NULL；名字登记永久不复用）。
   *  入口为左侧「…」弹层 → ConfirmDialog 二次确认（dasep-component 共享组件）。 */
  const removeEmployee = async (emp: EmployeeDetail) => {
    setConfirmDelete(null)
    try {
      await rpc.employeeRemove(emp.id)
      if (chatFor === emp.id) setChatFor(null)
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  /** 删除团队：dasep_team_member / dasep_chat_message / dasep_task / dasep_meeting 对 team_id
   *  全部 ON DELETE CASCADE —— 一次 teamRemove 即连带清掉成员、聊天历史、任务与会议数据。
   *  入口为团队「…」弹层 → ConfirmDialog 二次确认。 */
  const removeTeam = async (team: TeamDetail) => {
    setConfirmDeleteTeam(null)
    try {
      await rpc.teamRemove(team.id)
      if (selectedTeamId === team.id) setSelectedTeamId(null)
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  /** 打开向导（右侧独立页）：新建（null）或编辑（预填 EmployeeDetail；设置入口复用）。 */
  const openNewEmployee = (emp: EmployeeDetail | null) => {
    setChatFor(null)
    setSelectedTeamId(null)
    setPage('newEmployee')
    setWizardEdit(emp)
  }

  /** 弹层动作分发（员工）：置顶 / 任务列表 / 重命名 / 发消息 / 禁用·启用 / 删除（确认框）/ 设置。 */
  const onEmpMenuAction = (emp: EmployeeDetail, action: EmployeeMenuAction) => {
    if (action === 'rename') setRenameFor(emp)
    else if (action === 'msg') setMsgDialogFor(emp.id)
    else if (action === 'toggle') void toggleEmployeeStatus(emp)
    else if (action === 'delete') setConfirmDelete(emp)
    else if (action === 'settings') openNewEmployee(emp)
    else if (action === 'tasks') openBoard(`emp:${emp.id}`)
    else if (action === 'pin') pinCtl.toggleEmp(emp.id)
  }

  /** 弹层动作分发（团队）：置顶 / 重命名 / 编辑 / 任务列表 / 删除（确认框）。 */
  const onTeamMenuAction = (team: TeamDetail, action: TeamMenuAction) => {
    if (action === 'rename') setRenameTeamFor(team)
    else if (action === 'edit') openTeamEdit(team)
    else if (action === 'tasks') openBoard(`team:${team.id}`)
    else if (action === 'pin') pinCtl.toggleTeam(team.id)
    else if (action === 'delete') setConfirmDeleteTeam(team)
  }

  // 员工 → 团队映射（「…」弹层首行展示团队名用）
  const employeeTeamMap = useMemo(
    () => buildEmployeeTeamMap(teams ?? []),
    [teams],
  )

  /** 会话 id → 最近对话时间（员工 tab 行副标题 + 任务 tab 会话行时间）。 */
  const lastActiveMap = useMemo(
    () => new Map((conversations ?? []).map((c) => [c.id, c.lastActiveAt] as const)),
    [conversations],
  )

  /**
   * 会话 id → 最近任务名（任务 tab 会话行主标题）：员工会话取其名下（ownerId）最近一条任务，
   * 团队会话取该团队最近一条任务；没有任务的回落原名字（员工名 / 团队名）。
   */
  const taskTitleMap = useMemo(() => {
    const byOwner = new Map<string, TeamTaskWire>()
    const byTeam = new Map<string, TeamTaskWire>()
    for (const t of allTasks) {
      if (t.ownerId !== null) {
        const cur = byOwner.get(t.ownerId)
        if (cur === undefined || t.updatedAt > cur.updatedAt) byOwner.set(t.ownerId, t)
      }
      const curT = byTeam.get(t.teamId)
      if (curT === undefined || t.updatedAt > curT.updatedAt) byTeam.set(t.teamId, t)
    }
    const map = new Map<string, string>()
    for (const c of conversations ?? []) {
      const hit = c.kind === 'chat' ? byOwner.get(c.id) : byTeam.get(c.id)
      if (hit !== undefined) map.set(c.id, hit.title)
    }
    return map
  }, [allTasks, conversations])

  /**
   * 任务 tab 的任务行（2026-10-30 用户口径修正）：**主标题 = 任务名**（不是员工名），
   * 副标题 = 员工名 / 团队名。只列「有负责人」的任务（能开该任务的独立会话）；
   * 未认领任务点开只能进任务板，放进来反而误导，故不列。
   * 一行 = 一个任务（同一员工多任务就是多行），按最近更新倒序。
   */
  const taskChatRows = useMemo<TaskChatRow[]>(() => {
    const empName = new Map((employees ?? []).map((e) => [e.id, e.name] as const))
    const teamName = new Map((teams ?? []).map((t) => [t.id, t.name] as const))
    return allTasks
      .filter((t) => t.ownerId !== null)
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((t) => ({
        taskId: t.id,
        title: t.title,
        subtitle: empName.get(t.ownerId!) ?? teamName.get(t.teamId) ?? '',
        at: t.updatedAt,
        employeeId: t.ownerId,
      }))
  }, [allTasks, employees, teams])

  /**
   * 员工 tab 混排行：员工 + 团队合并，置顶在最前、其余按最近对话时间倒序。
   * （原来的「Lead 置顶」规则被置顶功能取代——想常驻就把谁置顶。）
   */
  const empTabRows = useMemo<EmpTabRow[]>(() => {
    const rows: EmpTabRow[] = [
      ...(employees ?? []).map((emp) => ({ kind: 'employee' as const, emp })),
      ...(teams ?? []).map((team) => ({ kind: 'team' as const, team })),
    ]
    const at = (r: EmpTabRow) => lastActiveMap.get(r.kind === 'employee' ? r.emp.id : r.team.id) ?? 0
    const pinned = (r: EmpTabRow) =>
      r.kind === 'employee' ? pinCtl.isPinnedEmp(r.emp.id) : pinCtl.isPinnedTeam(r.team.id)
    return rows.sort((a, b) => Number(pinned(b)) - Number(pinned(a)) || at(b) - at(a))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employees, teams, lastActiveMap, pinCtl.pins])

  if (error !== null) {
    return <div className={styles.error}>加载失败：{error}</div>
  }

  if (employees === null || teams === null || roster === null) {
    return <div className={styles.loading}>加载中…</div>
  }

  const selectedTeam = roster.teams.find((t) => t.id === selectedTeamId) ?? null
  const selectedTeamDetail = teams.find((t) => t.id === selectedTeamId) ?? null
  const chatEmp = chatFor !== null ? (employees.find((e) => e.id === chatFor) ?? null) : null
  /** 左栏快捷入口高亮项：右侧独立页优先，其次审计报告；单聊/群聊/空态都不高亮。 */
  const activeEntry: SideEntry | null = page

  return (
    <div className={styles.wrap}>
      {/* 左栏：任务 / 员工 双 tab（懒加载；员工 tab = 员工+团队混排 + 行「…」弹层） */}
      <Suspense fallback={panelFallback()}>
        <Sidebar
          sideTab={sideTab}
          onSwitchTab={setSideTab}
          conversations={conversations}
          teams={teams}
          sortedEmployees={empTabRows}
          employeeTeamMap={employeeTeamMap}
          chatFor={chatFor}
          selectedTeamId={selectedTeamId}
          onOpenChat={openChatPanel}
          onOpenTeam={openTeamPanel}
          onOpenNewTeam={() => { setTeamEdit(null); openPage('newTeam') }}
          onOpenMeeting={() => openPage('meeting')}
          onOpenIm={() => openPage('im')}
          onOpenTaskBoard={() => openBoard()}
          onOpenNewEmployee={() => openNewEmployee(null)}
          onEmpMenuAction={onEmpMenuAction}
          onTeamMenuAction={onTeamMenuAction}
          isPinnedEmp={pinCtl.isPinnedEmp}
          isPinnedTeam={pinCtl.isPinnedTeam}
          lastActiveMap={lastActiveMap}
          taskTitleMap={taskTitleMap}
          activeEntry={activeEntry}
          taskChatRows={taskChatRows}
          onOpenTaskChat={openTaskChat}
          taskChatOpen={taskChat !== null ? taskChat.taskId : null}
        />
      </Suspense>

      {/* 单聊窗口（懒加载；key=员工 id，切换即重挂载重开会话） */}
      {chatFor !== null && (
        <Suspense fallback={panelFallback()}>
          <ChatPanel
            key={chatFor}
            employeeId={chatFor}
            employee={chatEmp}
            rpc={rpc}
            onRenameEmployee={chatEmp !== null ? () => setRenameFor(chatEmp) : undefined}
            mentionCandidates={employees ?? []}
          />
        </Suspense>
      )}

      {/* 群聊窗口（懒加载：团队聊天 + 头部编辑笔 / 编辑 / 任务列表） */}
      {selectedTeam !== null && (
        <Suspense fallback={panelFallback()}>
          <TeamPanel
            team={selectedTeam}
            rpc={rpc}
            onRenameTeam={selectedTeamDetail !== null ? () => setRenameTeamFor(selectedTeamDetail) : undefined}
            onEditTeam={selectedTeamDetail !== null ? () => openTeamEdit(selectedTeamDetail) : undefined}
            onOpenTeamTasks={selectedTeamDetail !== null ? () => openBoard(`team:${selectedTeamDetail.id}`) : undefined}
          />
        </Suspense>
      )}

      {/* 审计报告（懒加载）：列表 / 审计详情两个**独立页**在顶层切换；任务「对话」把该任务的
          独立会话覆盖在审计页之上（关闭即回原页面，不切到任务板）。 */}
      {auditPage !== null && (
        taskChat !== null ? (
          <Suspense fallback={panelFallback()}>
            <ChatPanel
              key={`audit-task-${taskChat.employeeId}-${taskChat.taskId}`}
              employeeId={taskChat.employeeId}
              employee={employees?.find((e) => e.id === taskChat.employeeId) ?? null}
              rpc={rpc}
              taskId={taskChat.taskId}
              onClose={() => setTaskChat(null)}
              mentionCandidates={employees ?? []}
            />
          </Suspense>
        ) : auditPage.name === 'list' ? (
          <Suspense fallback={panelFallback()}>
            <AuditPanel
              rpc={rpc}
              onOpenTaskChat={(employeeId, taskId) => setTaskChat({ employeeId, taskId })}
              onViewTask={(taskId, taskTitle) => setAuditPage({ name: 'view', taskId, taskTitle })}
            />
          </Suspense>
        ) : (
          <Suspense fallback={panelFallback()}>
            <TaskAuditDetailPage
              taskId={auditPage.taskId}
              taskTitle={auditPage.taskTitle}
              rpc={rpc}
              onBack={() => setAuditPage({ name: 'list' })}
            />
          </Suspense>
        )
      )}

      {/* 创建/编辑团队（懒加载；右侧独立页——与弹窗版共用 TeamCreateForm，编辑预填） */}
      {page === 'newTeam' && (
        <Suspense fallback={panelFallback()}>
          <TeamCreatePanel
            employees={employees}
            rpc={rpc}
            editTeam={teamEdit}
            onCreated={() => { setPage(null); setTeamEdit(null); void reload() }}
          />
        </Suspense>
      )}

      {/* 会议室（懒加载；右侧独立页——顶部选团队后查看/发起会议，不必先开群聊页） */}
      {page === 'meeting' && (
        <Suspense fallback={panelFallback()}>
          <MeetingRoomPanel teams={teams} rpc={rpc} />
        </Suspense>
      )}

      {/* IM 绑定（懒加载；右侧独立页——顶部选团队/员工后管绑定） */}
      {page === 'im' && (
        <Suspense fallback={panelFallback()}>
          <ImBindingPage
            teams={teams}
            employees={employees}
            rpc={rpc}
          />
        </Suspense>
      )}

      {/* 任务板（懒加载；右侧独立页。列表/发布/查看/产物四个页完全独立、在此顶层切换；
          任务对话视图覆盖在之上，返回即回到切换前的那一页。可带初始过滤目标跳入）。 */}
      {page === 'board' && (
        taskChat !== null ? (
          <Suspense fallback={panelFallback()}>
            {/* S37：任务对话视图覆盖在任务板之上；返回即 setTaskChat(null) → 原页面重现。 */}
            <ChatPanel
              key={`task-${taskChat.employeeId}-${taskChat.taskId}`}
              employeeId={taskChat.employeeId}
              employee={employees.find((e) => e.id === taskChat.employeeId) ?? null}
              rpc={rpc}
              taskId={taskChat.taskId}
              onClose={() => setTaskChat(null)}
              mentionCandidates={employees ?? []}
            />
          </Suspense>
        ) : (
          <Suspense fallback={panelFallback()}>
            {boardPage.name === 'list' && (
              <TaskBoardPanel
                rpc={rpc}
                initialTarget={boardTarget}
                onOpenTaskChat={openTaskChat}
                onOpenPublish={() => setBoardPage({ name: 'publish' })}
                onOpenView={(taskId, taskTitle) => setBoardPage({ name: 'view', taskId, taskTitle })}
                onOpenArtifacts={(taskId, taskTitle) => setBoardPage({ name: 'artifacts', taskId, taskTitle })}
              />
            )}
            {boardPage.name === 'publish' && (
              <TaskPublishPage
                rpc={rpc}
                onBack={() => setBoardPage({ name: 'list' })}
                onPublished={() => setBoardPage({ name: 'list' })}
              />
            )}
            {boardPage.name === 'view' && (
              <TaskDetailPage
                taskId={boardPage.taskId}
                taskTitle={boardPage.taskTitle}
                rpc={rpc}
                onBack={() => setBoardPage({ name: 'list' })}
                onOpenTaskChat={openTaskChat}
                onOpenArtifacts={(taskId, taskTitle) => setBoardPage({ name: 'artifacts', taskId, taskTitle })}
              />
            )}
            {boardPage.name === 'artifacts' && (
              <TaskArtifactsPage
                taskId={boardPage.taskId}
                taskTitle={boardPage.taskTitle}
                rpc={rpc}
                onBack={() => setBoardPage({ name: 'list' })}
              />
            )}
          </Suspense>
        )
      )}

      {/* S25 员工 IM 绑定弹窗（懒加载） */}
      {bindingEmpId !== null && (
        <Suspense fallback={null}>
          <ImBindingDialog
            employeeId={bindingEmpId}
            employeeName={employees.find((e) => e.id === bindingEmpId)?.name ?? bindingEmpId}
            rpc={rpc}
            onClose={() => setBindingEmpId(null)}
          />
        </Suspense>
      )}

      {/* 单聊工具条：修改员工运行设置（懒加载） */}
      {empSetting !== null && (
        <Suspense fallback={null}>
          <EmpSettingDialog
            setting={empSetting}
            rpc={rpc}
            onClose={() => setEmpSetting(null)}
            onSaved={() => { setEmpSetting(null); void reload() }}
          />
        </Suspense>
      )}

      {/* S23 团队构建器：员工创建/编辑向导（右侧独立页；保存后 reload，试聊则立即开单聊） */}
      {page === 'newEmployee' && (
        <Suspense fallback={null}>
          <EmployeeWizard
            editEmp={wizardEdit}
            rpc={rpc}
            onSaved={(emp, tryChat) => {
              // 编辑（「设置」入口）：留在当前页，只把编辑目标换成最新落库快照（头部名字/头像跟着更新）
              // + 刷新左栏数据；新建：回列表页，便于确认新员工已就位。
              if (wizardEdit !== null) {
                setWizardEdit(emp)
                void reload()
              } else {
                setPage(null)
                void reload()
              }
              // 试聊：立即打开该员工单聊（chatOpen 幂等新建会话 → 装配 persona/能力）
              if (tryChat) openChatPanel(emp.id)
            }}
          />
        </Suspense>
      )}

      {/* 发消息对话框（S12 mailbox 转发，懒加载） */}
      {msgDialogFor !== null && (
        <Suspense fallback={null}>
          <MsgDialog
            toId={msgDialogFor}
            employees={employees}
            rpc={rpc}
            onClose={() => setMsgDialogFor(null)}
          />
        </Suspense>
      )}

      {/* 重命名对话框（懒加载；员工 / 团队共用同一弹窗形态） */}
      {(renameFor !== null || renameTeamFor !== null) && (
        <Suspense fallback={null}>
          <RenameDialog
            emp={renameFor}
            team={renameTeamFor}
            rpc={rpc}
            onClose={() => { setRenameFor(null); setRenameTeamFor(null) }}
            onSaved={() => { setRenameFor(null); setRenameTeamFor(null); void reload() }}
          />
        </Suspense>
      )}

      {/* 删除员工二次确认（dasep-component 共享 ConfirmDialog） */}
      {confirmDelete !== null && (
        <ConfirmDialog
          title="删除数字员工"
          description={
            <>
              确定要删除员工「
              <strong>{confirmDelete.name}</strong>
              」吗？其 skill / 能力关联与团队内成员行将级联清理，名字登记后不再复用。
            </>
          }
          confirmText="删除"
          danger
          onConfirm={() => void removeEmployee(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}

      {/* 删除团队二次确认：成员 / 聊天历史 / 任务 / 会议全部随 FK 级联清理，不可恢复 */}
      {confirmDeleteTeam !== null && (
        <ConfirmDialog
          title="删除团队"
          description={
            <>
              确定要删除团队「
              <strong>{confirmDeleteTeam.name}</strong>
              」吗？团队的全部成员、聊天历史、任务与会议数据将一并删除，删除后不可恢复。
            </>
          }
          confirmText="删除"
          danger
          onConfirm={() => void removeTeam(confirmDeleteTeam)}
          onCancel={() => setConfirmDeleteTeam(null)}
        />
      )}
    </div>
  )
}
