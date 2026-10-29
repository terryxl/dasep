/**
 * 数字员工工作台 —— 员工列表 / 团队管理 + 单聊入口（S6–S9）。编排层（薄壳）。
 *
 * 本页已按功能块拆分为独立组件（全部位于本目录，随 `React.lazy` 懒加载，用到才拉取分包）：
 *   - Sidebar            左栏（任务/员工双 tab + 员工行「…」弹层 EmployeeMenu）
 *   - ChatPanel          单聊窗口（S8 冷恢复闭环 + 附件通路 + 模型调用链 tab）
 *   - TeamPanel          群聊窗口（仅团队聊天 TeamChat；会议室/成员/IM绑定/任务板均已拆为独立页）
 *   - AuditPanel         审计报告（右侧区域视图）
 *   - TeamCreatePanel    创建团队（右侧独立页；复用 TeamCreateForm）
 *   - MeetingRoomPanel   会议室（右侧独立页；顶部选团队）
 *   - ImBindingPage      IM 绑定（右侧独立页；顶部选团队/员工）
 *   - TaskBoardPanel     任务板（右侧独立页；顶部选团队）
 *   - EmployeeWizard     员工创建/编辑向导（右侧独立页，非弹窗）
 *   - EmpSettingDialog   单聊工具条：运行设置弹窗（模型/权限/工作空间）
 *   - MsgDialog          发消息对话框（mailbox 转发）
 *   - RenameDialog       重命名对话框
 *   - ImBindingDialog    员工 IM 绑定弹窗（S25）
 * 删除员工二次确认复用 dasep-component 共享的 ConfirmDialog（模块内无自研确认框）。
 *
 * 右侧区域同一时刻只占一个视图：单聊 / 群聊 / 审计 / 新建员工 / 会议室 / IM绑定 / 任务板（互斥）。
 *
 * 本组件只负责：数据加载（employee/list + team/list + roster + conversations，
 * 写操作成功后 reload）与各组件/弹窗的开关编排，不做任何 UI 细节。
 */
import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { ConfirmDialog } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail, RosterProjection } from '@dasep-ai/common'
import {
  useEmployeeRpc,
  type EmployeeConversation,
} from './services/employee.rpc'
import type { EmployeeMenuAction } from './EmployeeMenu'
import type { SideEntry } from './Sidebar'
import { buildEmployeeTeamMap, type EmpSettingTarget } from './shared'
import styles from './employees.module.scss'

// ── 拆分组件：全部懒加载（Vite 自动分包，弹窗/面板打开时才拉取）──
const Sidebar = lazy(() => import('./Sidebar'))
const ChatPanel = lazy(() => import('./ChatPanel'))
const TeamPanel = lazy(() => import('./TeamPanel'))
const AuditPanel = lazy(() => import('./AuditPanel'))
const TeamCreatePanel = lazy(() => import('./TeamCreatePanel'))
const MeetingRoomPanel = lazy(() => import('./MeetingRoomPanel'))
const ImBindingPage = lazy(() => import('./ImBindingPage'))
const TaskBoardPanel = lazy(() => import('./TaskBoardPanel'))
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
  const [error, setError] = useState<string | null>(null)
  // 左侧双 tab：任务（聊天窗口列表）/ 员工（数字员工列表）；默认进「任务」
  const [sideTab, setSideTab] = useState<'tasks' | 'employees'>('tasks')
  // 会话窗口：单聊员工 id / 选中团队 id / 审计报告（三者互斥占据右侧区域）
  const [chatFor, setChatFor] = useState<string | null>(null)
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null)
  const [auditOpen, setAuditOpen] = useState(false)
  /** 右侧独立页（会议室 / IM绑定 / 任务板；null = 不占右侧区域）。 */
  const [page, setPage] = useState<SidePage | null>(null)
  // 弹窗开关（全部懒加载，关闭即卸载）
  const [msgDialogFor, setMsgDialogFor] = useState<string | null>(null)
  const [renameFor, setRenameFor] = useState<EmployeeDetail | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<EmployeeDetail | null>(null)
  /** S25 IM 绑定弹窗：当前员工（null = 关闭）。 */
  const [bindingEmpId, setBindingEmpId] = useState<string | null>(null)
  /** 单聊工具条：修改员工运行设置（模型 / 权限 / 工作空间）。 */
  const [empSetting, setEmpSetting] = useState<EmpSettingTarget | null>(null)
  /** S23 向导：以右侧独立页呈现（page='newEmployee'）；wizardEdit 为编辑目标（null = 新建）。 */
  const [wizardEdit, setWizardEdit] = useState<EmployeeDetail | null>(null)
  /** S37：任务对话视图（每任务一条独立会话，与单聊主线隔离）。非 null 时右侧区域渲染
   *  ChatPanel(task 模式) 覆盖任务板；关闭（返回）即回到任务板。 */
  const [taskChat, setTaskChat] = useState<{ employeeId: string; taskId: string } | null>(null)

  /** 重载全部数据（写操作成功后调用，roster 同步刷新；聊天窗口列表一并刷新）。 */
  const reload = () => {
    // Skill 清单不再由此处加载：员工向导改走 dasep-component 的 useSlashSkills，
    // 与聊天输入框「/」弹出层同源（DB dasep_skill + 本机 .agents，含三层过滤）。
    return Promise.all([rpc.employeeList(), rpc.teamList(), rpc.roster(), rpc.conversations()])
      .then(([emp, team, ros, conv]) => {
        setEmployees(emp)
        setTeams(team)
        setRoster(ros)
        setConversations(conv)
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
    setAuditOpen(false)
    setSelectedTeamId(null)
    setPage(null)
    setChatFor(employeeId)
  }

  /** 打开团队详情面板（与单聊互斥）。 */
  const openTeamPanel = (teamId: string) => {
    setChatFor(null)
    setAuditOpen(false)
    setPage(null)
    setSelectedTeamId(teamId)
  }

  /** S37：打开某任务的独立会话（与单聊主线隔离）。覆盖在任务板之上，关闭即回到任务板。 */
  const openTaskChat = (employeeId: string, taskId: string) => {
    setChatFor(null)
    setSelectedTeamId(null)
    setAuditOpen(false)
    setPage('board')
    setTaskChat({ employeeId, taskId })
  }

  /** 打开右侧独立页（会议室 / IM绑定 / 任务板）：与单聊 / 群聊 / 审计互斥。 */
  const openPage = (next: SidePage) => {
    setChatFor(null)
    setSelectedTeamId(null)
    setAuditOpen(false)
    setPage(next)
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

  /** 打开向导（右侧独立页）：新建（null）或编辑（预填 EmployeeDetail；设置入口复用）。 */
  const openNewEmployee = (emp: EmployeeDetail | null) => {
    setChatFor(null)
    setSelectedTeamId(null)
    setAuditOpen(false)
    setPage('newEmployee')
    setWizardEdit(emp)
  }

  /** 弹层动作分发：重命名 / 发消息 / 禁用·启用 / 删除（确认框）/ 设置（编辑向导）。 */
  const onEmpMenuAction = (emp: EmployeeDetail, action: EmployeeMenuAction) => {
    if (action === 'rename') setRenameFor(emp)
    else if (action === 'msg') setMsgDialogFor(emp.id)
    else if (action === 'toggle') void toggleEmployeeStatus(emp)
    else if (action === 'delete') setConfirmDelete(emp)
    else if (action === 'settings') openNewEmployee(emp)
  }

  // 员工 → 团队映射（展示徽章 / 向导「所属团队」用）
  const employeeTeamMap = useMemo(
    () => buildEmployeeTeamMap(teams ?? []),
    [teams],
  )

  /** 员工 tab 列表：任一团队 Lead 的员工置顶，其余按创建时间倒序。 */
  const sortedEmployees = useMemo(() => {
    const leadIds = new Set(
      (roster?.teams ?? [])
        .map((t) => t.lead)
        .filter((lead): lead is NonNullable<typeof lead> => lead !== null)
        .map((lead) => lead.id),
    )
    return [...(employees ?? [])]
      .sort((a, b) => b.createdAt - a.createdAt)
      .sort((a, b) => Number(leadIds.has(a.id)) - Number(leadIds.has(b.id)))
  }, [employees, roster])

  if (error !== null) {
    return <div className={styles.error}>加载失败：{error}</div>
  }

  if (employees === null || teams === null || roster === null) {
    return <div className={styles.loading}>加载中…</div>
  }

  const selectedTeam = roster.teams.find((t) => t.id === selectedTeamId) ?? null
  const chatEmp = chatFor !== null ? (employees.find((e) => e.id === chatFor) ?? null) : null
  /** 左栏快捷入口高亮项：右侧独立页优先，其次审计报告；单聊/群聊/空态都不高亮。 */
  const activeEntry: SideEntry | null = page ?? (auditOpen ? 'audit' : null)

  return (
    <div className={styles.wrap}>
      {/* 左栏：任务 / 员工 双 tab（懒加载；含员工行「…」弹层） */}
      <Suspense fallback={panelFallback()}>
        <Sidebar
          sideTab={sideTab}
          onSwitchTab={setSideTab}
          conversations={conversations}
          teams={teams}
          sortedEmployees={sortedEmployees}
          employeeTeamMap={employeeTeamMap}
          chatFor={chatFor}
          selectedTeamId={selectedTeamId}
          onOpenChat={openChatPanel}
          onOpenTeam={openTeamPanel}
          onOpenAudit={() => { setChatFor(null); setSelectedTeamId(null); setPage(null); setAuditOpen(true) }}
          onOpenNewTeam={() => openPage('newTeam')}
          onOpenMeeting={() => openPage('meeting')}
          onOpenIm={() => openPage('im')}
          onOpenTaskBoard={() => openPage('board')}
          onOpenNewEmployee={() => openNewEmployee(null)}
          onEmpMenuAction={onEmpMenuAction}
          activeEntry={activeEntry}
        />
      </Suspense>

      {/* 单聊窗口（懒加载；key=员工 id，切换即重挂载重开会话） */}
      {chatFor !== null && (
        <Suspense fallback={panelFallback()}>
          <ChatPanel key={chatFor} employeeId={chatFor} employee={chatEmp} rpc={rpc} />
        </Suspense>
      )}

      {/* 群聊窗口（懒加载；仅团队聊天 TeamChat） */}
      {selectedTeam !== null && (
        <Suspense fallback={panelFallback()}>
          <TeamPanel
            team={selectedTeam}
            rpc={rpc}
          />
        </Suspense>
      )}

      {/* S24 审计报告（懒加载；右侧区域视图） */}
      {auditOpen && (
        <Suspense fallback={panelFallback()}>
          <AuditPanel employees={employees} rpc={rpc} />
        </Suspense>
      )}

      {/* 创建团队（懒加载；右侧独立页——与弹窗版共用 TeamCreateForm，不再弹窗） */}
      {page === 'newTeam' && (
        <Suspense fallback={panelFallback()}>
          <TeamCreatePanel
            employees={employees}
            rpc={rpc}
            onCreated={() => { setPage(null); void reload() }}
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

      {/* 任务板（懒加载；右侧独立页——顶部选团队后管任务） */}
      {page === 'board' && (
        taskChat !== null ? (
          <Suspense fallback={panelFallback()}>
            {/* S37：任务对话视图覆盖在任务板之上；返回即 setTaskChat(null) → 任务板重现。 */}
            <ChatPanel
              key={`task-${taskChat.employeeId}-${taskChat.taskId}`}
              employeeId={taskChat.employeeId}
              employee={employees.find((e) => e.id === taskChat.employeeId) ?? null}
              rpc={rpc}
              taskId={taskChat.taskId}
              onClose={() => setTaskChat(null)}
            />
          </Suspense>
        ) : (
          <Suspense fallback={panelFallback()}>
            <TaskBoardPanel
              teams={teams}
              employees={employees}
              rpc={rpc}
              onOpenTaskChat={openTaskChat}
            />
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

      {/* 重命名对话框（懒加载） */}
      {renameFor !== null && (
        <Suspense fallback={null}>
          <RenameDialog
            emp={renameFor}
            rpc={rpc}
            onClose={() => setRenameFor(null)}
            onSaved={() => { setRenameFor(null); void reload() }}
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
    </div>
  )
}
