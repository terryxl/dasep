/**
 * 数字员工工作台 —— 员工列表 / 群聊管理 + 单聊入口（S6–S9）。编排层（薄壳）。
 *
 * 本页已按功能块拆分为独立组件（全部位于本目录，随 `React.lazy` 懒加载，用到才拉取分包）：
 *   - Sidebar            左栏（任务/员工双 tab；员工 tab = 员工+群聊混排 + 行「…」弹层）
 *   - ChatPanel          单聊窗口（S8 冷恢复闭环 + 附件通路 + 模型调用链 tab）
 *   - TeamPanel          群聊窗口（群聊聊天 TeamChat + 头部编辑笔 / 编辑 / 任务列表）
 *   - AuditPanel         审计报告（右侧区域视图）
 *   - TeamCreatePanel    创建/编辑群聊（右侧独立页；复用 TeamCreateForm，编辑预填）
 *   - MeetingRoomPanel   会议室（右侧独立页；顶部选群聊）
 *   - ImBindingPage      IM 绑定（右侧独立页；顶部选群聊/员工）
 *   - TaskBoardPanel     任务板列表页（自取数据；可带初始过滤目标跳入）
 *   - TaskPublishPage / TaskDetailPage / TaskArtifactsPage（任务板子页，顶层切换）
 *   - EmployeeWizard     员工创建/编辑向导（右侧独立页，非弹窗）
 *   - EmpSettingDialog   单聊工具条：运行设置弹窗（模型/权限/工作空间）
 *   - MsgDialog          发消息对话框（mailbox 转发）
 *   - RenameDialog       重命名对话框（员工/群聊共用同一弹窗形态）
 *   - ImBindingDialog    员工 IM 绑定弹窗（S25）
 * 删除员工/群聊二次确认复用 dasep-component 共享的 ConfirmDialog（模块内无自研确认框）。
 *
 * 2026-10-30 编排层新增：
 *  - 员工 tab 混排：员工 + 群聊按「置顶 → 最近对话时间」排序（置顶落 localStorage，usePins）；
 *  - 任务 tab 会话行主标题 = 该员工/群聊最近的任务名（数据源 = 全群聊 taskList）；
 *  - 群聊「…」菜单：置顶 / 重命名 / 编辑（TeamCreatePanel 预填）/ 任务列表（跳任务板带过滤）
 *    / 删除（成员/聊天历史/任务/会议随 FK 级联清理，ConfirmDialog 二次确认）；
 *  - 员工「…」菜单新增：置顶 / 任务列表；聊天头部编辑笔 → RenameDialog。
 */
import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { ConfirmDialog, toast } from '@dasep-ai/component'
import type { EmployeeDetail, PurgePreview, TeamDetail, RosterProjection } from '@domain/index'
import {
  useEmployeeRpc,
  type EmployeeConversation,
  type RoutineWire,
} from './services/employee.rpc'
import type { EmployeeMenuAction } from './EmployeeMenu'
import type { TeamMenuAction } from './TeamMenu'
import type { EmpTabRow } from './Sidebar'
import { useEmployeeActivity } from './useEmployeeActivity'
import { errText, usePins, type EmpSettingTarget } from './shared'
import { startPendingWatch } from '../../lib/pending-watch'
import { consumePendingTaskRefSend } from './taskRef'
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
// 历史产物 = 目录浏览版（2026-12-07）；taskId 模式的「产物」仍走 TaskArtifactsPage。
const HistoryArtifactsPage = lazy(() => import('./HistoryArtifactsPage'))
const TaskAuditPage = lazy(() => import('./TaskAuditPage'))
const EmployeeWizard = lazy(() => import('./EmployeeWizard'))
const EmpSettingDialog = lazy(() => import('./EmpSettingDialog'))
const MsgDialog = lazy(() => import('./MsgDialog'))
const RenameDialog = lazy(() => import('./RenameDialog'))
const TeamMemberDialog = lazy(() => import('./TeamMemberDialog'))
const ImBindingDialog = lazy(() => import('./ImBindingDialog'))
// G1（2026-11-01）常驻职责：列表页 + 新建/编辑页（懒加载：不进首屏包）
const RoutineListPage = lazy(() => import('./RoutineListPage'))
const RoutineEditPage = lazy(() => import('./RoutineEditPage'))
// P0-5（2026-11-03）记忆面月度成本页：dasep_audit 里 memory/* 事件按月聚合的只读展示
const MemoryCostPage = lazy(() => import('./MemoryCostPage'))

/** 主区面板（单聊/群聊/审计/会议室/IM绑定/任务板）加载中的占位（与页面初始加载同一文案）。 */
function panelFallback() {
  return <div className={styles.loading}>加载中…</div>
}

/** 右侧区域独立页（左栏任务 tab 快捷入口打开：新建员工 / 创建群聊 / 会议室 / IM绑定 / 任务板 / 常驻职责 / 记忆成本）。 */
type SidePage = 'newTeam' | 'meeting' | 'im' | 'board' | 'newEmployee' | 'routine' | 'memoryCost'


export default function Employees() {
  const rpc = useEmployeeRpc()
  const [employees, setEmployees] = useState<EmployeeDetail[] | null>(null)
  const [teams, setTeams] = useState<TeamDetail[] | null>(null)
  const [roster, setRoster] = useState<RosterProjection | null>(null)
  // 左侧会话（员工 tab 行最近对话时间、置顶排序用）
  const [conversations, setConversations] = useState<EmployeeConversation[] | null>(null)
  /**
   * **首屏**拉取失败才占整页（此时没有可渲染的数据，只能整页说一句）。
   * 写操作（删除/启停/刷新）失败一律走顶部 toast —— 原来这些错误共用这个 state，
   * 一删失败整页被替换成「加载失败：…」，等于把用户从当前页面踢走，且要手动刷新才能回来。
   */
  const [loadError, setLoadError] = useState<string | null>(null)
  // 置顶（员工 tab 混排的排序权重；localStorage 持久化）
  const pinCtl = usePins()
  /**
   * 待验收条数（侧栏任务板入口的角标）。
   *
   * 为什么单独取：任务板的入口原本只藏在右上九宫格弹层里 —— 验收默认是开的，
   * 员工交完活停在那儿，人不主动点进去就**永远不知道有活等着自己点头**。
   * 这个数字是「该我动手」的唯一外部提示。
   */
  const [pendingReview, setPendingReview] = useState(0)
  /** 待派发数（Lead 拆出、等真人点头的草案）：与待验收同源语义 —— 都是「人该动手」。 */
  const [pendingDispatch, setPendingDispatch] = useState(0)
  /**
   * 待授权数（员工执行中卡在 tool 授权上）。
   *
   * 为什么并进同一枚角标：这**不是**派发确认那件事（详见 docs §23），但它是同一类后果 ——
   * 「人不点头，活儿就停在那儿」。此前它只挂在任务板「进行中」tab 顶部的一块区块里，
   * 人不开那个 tab 就永远看不到；而授权请求只活 30 分钟，超时按拒绝处理，员工的任务
   * 就无故失败。所以计数也必须上到角标。
   */
  const [pendingApproval, setPendingApproval] = useState(0)
  /**
   * 待答复数（员工 `task_ask` 挂起、明确在等**真人**回话的那部分）。
   *
   * 只数 `askedTo === 'human'`：投给 Lead 的求助由 Lead 自己回（它会被叫醒起一轮），
   * 全算进来会让人天天看到一个「其实不归我点头」的数字，久了就学会忽略这枚角标。
   * 真正没人管的那些（联系不上 Lead、降级成等真人）才该亮。
   */
  const [pendingAsk, setPendingAsk] = useState(0)
  // 会话窗口：单聊员工 id / 选中群聊 id / 审计报告（三者互斥占据右侧区域）
  const [chatFor, setChatFor] = useState<string | null>(null)
  const [chatInitialSend, setChatInitialSend] = useState<string | undefined>(undefined)
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null)
  /** 右侧独立页（会议室 / IM绑定 / 任务板；null = 不占右侧区域）。 */
  const [page, setPage] = useState<SidePage | null>(null)
  // 弹窗开关（全部懒加载，关闭即卸载）
  const [msgDialogFor, setMsgDialogFor] = useState<string | null>(null)
  const [renameFor, setRenameFor] = useState<EmployeeDetail | null>(null)
  /** G1（2026-11-01 改版）：常驻职责子路由 —— 列表 / 新建 / 编辑（各为独立页，无弹窗）。 */
  type RoutinePage =
    | { name: 'list' }
    | { name: 'create'; employeeId: string | null }
    | { name: 'edit'; routine: RoutineWire }
  const [routinePage, setRoutinePage] = useState<RoutinePage>({ name: 'list' })
  /** 职责列表的预筛员工（从某个员工「…」跳进来时带上，'' = 全部）。 */
  const [routineTarget, setRoutineTarget] = useState('')
  /** 群聊重命名（RenameDialog 与员工共用同一弹窗形态）。 */
  const [renameTeamFor, setRenameTeamFor] = useState<TeamDetail | null>(null)
  /**
   * 侧栏头像行的活动标志（正在回复中 / 未查看消息）。
   *
   * 判定与主程序左侧会话行同源（`@dasep-ai/component` 的 sessionActivityStore），本 hook 只负责
   * 「员工/群聊 → sessionId」这张表与「当前打开的是哪一行」的上报。
   */
  const activity = useEmployeeActivity(rpc)
  const [confirmDelete, setConfirmDelete] = useState<EmployeeDetail | null>(null)
  /** 群聊删除二次确认（成员/聊天历史/任务/会议随 FK 级联清理）。 */
  const [confirmDeleteTeam, setConfirmDeleteTeam] = useState<TeamDetail | null>(null)
  /**
   * 删除影响预览（2026-11-14）：打开确认框时向后台要一份「会删什么 / 留什么」的快照，
   * 在弹框里逐项摊开（会话条数、工作空间绝对路径、群内记忆文件…）。只读，不改任何数据。
   */
  const [deletePreview, setDeletePreview] = useState<
    | { kind: 'employee' | 'team'; id: string; loading: boolean; data: PurgePreview | null; error: string | null }
    | null
  >(null)
  /** 群聊成员弹框（加人 / 移出；2026-11-01）。 */
  const [memberTeamFor, setMemberTeamFor] = useState<TeamDetail | null>(null)
  /** S25 IM 绑定弹窗：当前员工（null = 关闭）。 */
  const [bindingEmpId, setBindingEmpId] = useState<string | null>(null)
  /** 单聊工具条：修改员工运行设置（模型 / 权限 / 工作空间）。 */
  const [empSetting, setEmpSetting] = useState<EmpSettingTarget | null>(null)
  /** S23 向导：以右侧独立页呈现（page='newEmployee'）；wizardEdit 为编辑目标（null = 新建）。 */
  const [wizardEdit, setWizardEdit] = useState<EmployeeDetail | null>(null)
  /** 群聊编辑：TeamCreatePanel 的预填目标（null = 新建群聊页）。 */
  const [teamEdit, setTeamEdit] = useState<TeamDetail | null>(null)
  /** 任务板的初始过滤目标（'team:<id>' / 'emp:<id>' / ''；「任务列表」菜单跳入时带上）。 */
  const [boardTarget, setBoardTarget] = useState('')
  /** 任务板打开时落在哪个 tab（侧栏角标点进来 → 直接落到「待验收」）。 */
  const [boardTab, setBoardTab] = useState<'active' | 'dispatch' | 'ask' | 'review' | 'history'>('active')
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
    /** 历史产物（任务板头部）：按筛选目标=群/员工/全部，扫对应工作空间全量文件。 */
    | { name: 'historyArtifacts'; target: string; targetName: string }
    | { name: 'audit'; taskId: string; taskTitle: string }
  const [boardPage, setBoardPage] = useState<BoardPage>({ name: 'list' })

  /**
   * 右侧「新建 / 编辑」页的返回快照（2026-11-09）。
   * 这些页的入口不止一个（左栏加号、员工「…→设置」、群聊消息 hover「设置」、
   * 群聊「…→编辑」…），进来前可能开着群聊 / 单聊 / 任务板子页 / 职责页。
   * `page` 是单值状态，一进编辑页就把来源覆盖掉了 —— 所以进入前把整份视图存下来，
   * 「← 返回」时原样恢复，而不是写死回空态。
   */
  type ViewSnapshot = {
    page: SidePage | null
    chatFor: string | null
    selectedTeamId: string | null
    taskChat: { employeeId: string; taskId: string } | null
    boardPage: BoardPage
    boardTarget: string
    boardTab: 'active' | 'dispatch' | 'ask' | 'review' | 'history'
    routinePage: RoutinePage
    routineTarget: string
    teamEdit: TeamDetail | null
    wizardEdit: EmployeeDetail | null
  }
  const [returnTo, setReturnTo] = useState<ViewSnapshot | null>(null)

  /** 抓当前视图快照：必须在任何 setXxx 之前同步调用（读的是本次渲染的值）。 */
  const captureView = (): ViewSnapshot => ({
    page, chatFor, selectedTeamId, taskChat, boardPage, boardTarget, boardTab,
    routinePage, routineTarget, teamEdit, wizardEdit,
  })

  /** 「← 返回」：恢复进新建/编辑页之前的视图；没有快照（兜底）则退回空态。 */
  const goBack = () => {
    const s = returnTo
    setReturnTo(null)
    if (s === null) {
      setPage(null)
      setWizardEdit(null)
      setTeamEdit(null)
      return
    }
    setPage(s.page)
    setChatFor(s.chatFor)
    setSelectedTeamId(s.selectedTeamId)
    setTaskChat(s.taskChat)
    setBoardPage(s.boardPage)
    setBoardTarget(s.boardTarget)
    setBoardTab(s.boardTab)
    setRoutinePage(s.routinePage)
    setRoutineTarget(s.routineTarget)
    setTeamEdit(s.teamEdit)
    setWizardEdit(s.wizardEdit)
  }

  /** 重载全部数据（写操作成功后调用，roster 同步刷新；聊天窗口列表与任务名一并刷新）。
   *  `initial=true`（首屏）失败 → 整页错误；后续静默刷新失败 → 顶部 toast，页面数据保持旧值。 */
  const reload = (initial = false) => {
    // 待办计数单独兜底（`.catch`）：它们只是角标，取不到不该把整个工作区拖成「加载失败」。
    // 两类合并统计（待派发 + 待验收）：都是「人不点就卡住」的态，分开做两个角标反而看不清总数。
    const pendingOf = (): Promise<number> => rpc.taskPendingReview().then((list) => list.length).catch(() => 0)
    const pendingDispatchOf = (): Promise<number> => rpc.taskPendingDispatch().then((list) => list.length).catch(() => 0)
    // 待授权：不传 filter = 全量（管理台汇总口径）。员工跑在无 UI 会话里，
    // 这条计数是人唯一能在侧栏看到「有人卡在授权上」的地方。
    const pendingApprovalOf = (): Promise<number> => rpc.approvalPending({}).then((list) => list.length).catch(() => 0)
    // 待答复：只数「在等真人」那部分（Lead 自己的求助由它回，见 state 注释）。
    const pendingAskOf = (): Promise<number> =>
      rpc
        .taskPendingAsk()
        .then((list) => list.filter((t) => t.askedTo === 'human').length)
        .catch(() => 0)
    return Promise.all([
      rpc.employeeList(),
      rpc.teamList(),
      rpc.roster(),
      rpc.conversations(),
      pendingOf(),
      pendingDispatchOf(),
      pendingApprovalOf(),
      pendingAskOf(),
    ])
      .then(async ([emp, team, ros, conv, pending, dispatch, approval, ask]) => {
        setEmployees(emp)
        setTeams(team)
        setRoster(ros)
        setConversations(conv)
        setPendingReview(pending)
        setPendingDispatch(dispatch)
        setPendingApproval(approval)
        setPendingAsk(ask)
      })
      .catch((err: unknown) => {
        if (initial) setLoadError(errText(err))
        else toast(`刷新失败：${errText(err)}`, { kind: 'error' })
      })
  }

  useEffect(() => {
    // 待办巡检（taskPendingSummary）**只在数字员工主页挂载期间运行，离开立即销毁**
    // （2026-11-14 用户口径）。原先挂在 bundle activate 上，与用户在哪页无关，导致
    // 主程序/其它页面停留时也每 60s 打一拍。startPendingWatch 幂等（先停上一轮），
    // 返回的 stop 清 timer + window 单例句柄。
    let stop: (() => void) | null = null
    try {
      stop = startPendingWatch()
    } catch {
      /* 提醒是旁路：失败不影响工作台 */
    }
    return () => {
      stop?.()
      stop = null
    }
  }, [])

  /**
   * 删除确认框打开时拉一份「影响预览」（只读 RPC）。
   *
   * 为什么要拉：删除不可逆，固定文案说不清「这个群的工作空间在你手配的 D 盘项目目录里，
   * 磁盘文件其实不会删」这种事。预览与后台真正的 purge 走同一套判定，弹框里显示什么就删什么。
   */
  useEffect(() => {
    const target =
      confirmDelete !== null
        ? ({ kind: 'employee', id: confirmDelete.id } as const)
        : confirmDeleteTeam !== null
          ? ({ kind: 'team', id: confirmDeleteTeam.id } as const)
          : null
    if (target === null) {
      setDeletePreview(null)
      return
    }
    let alive = true
    setDeletePreview({ ...target, loading: true, data: null, error: null })
    const run =
      target.kind === 'employee' ? rpc.employeeRemovePreview(target.id) : rpc.teamRemovePreview(target.id)
    void run
      .then((data) => {
        if (alive) setDeletePreview({ ...target, loading: false, data, error: null })
      })
      .catch((err: unknown) => {
        if (alive) setDeletePreview({ ...target, loading: false, data: null, error: errText(err) })
      })
    return () => {
      alive = false
    }
    // rpc 是 useMemo 稳定对象（useEmployeeRpc），不进依赖避免重复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmDelete, confirmDeleteTeam])

  useEffect(() => {
    // 壳层 ModuleWorkspace 渲染模块页面时不传 active prop（其它模块 workspace 均为
    // 挂载即加载）；这里不设门控，挂载即拉取初始数据，避免页面永久停在「加载中…」。
    void reload(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /**
   * 待办角标每 60 秒自刷一轮：员工交付 / Lead 提草案都是**后台发生**的，
   * 不会触发这个页面的任何回调。不轮询的话，数字只在下次手动刷新时才变 —— 等于没有提示。
   * 60s 与任务板 SLA 巡检同频，不多打库。
   */
  useEffect(() => {
    const timer = window.setInterval(() => {
      void rpc
        .taskPendingReview()
        .then((list) => setPendingReview(list.length))
        .catch(() => undefined)
      void rpc
        .taskPendingDispatch()
        .then((list) => setPendingDispatch(list.length))
        .catch(() => undefined)
      void rpc
        .approvalPending({})
        .then((list) => setPendingApproval(list.length))
        .catch(() => undefined)
      void rpc
        .taskPendingAsk()
        .then((list) => setPendingAsk(list.filter((t) => t.askedTo === 'human').length))
        .catch(() => undefined)
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [rpc])

  /** 打开员工单聊：仅设置窗口身份，chatOpen 幂等开会话由 ChatPanel 挂载时完成。 */
  const openChatPanel = (employeeId: string) => {
    setSelectedTeamId(null)
    setPage(null)
    setChatFor(employeeId)
  }

  /** 打开群聊详情面板（与单聊互斥）。 */
  const openTeamPanel = (teamId: string) => {
    setChatFor(null)
    setPage(null)
    setSelectedTeamId(teamId)
  }

  /**
   * 当前打开的单聊 / 群聊 → 上报给共享活动 store（= 已读 + 不显示转圈）。
   *
   * 只在这两处「有会话视图」时上报；打开任务板 / 会议室等页面时清掉，
   * 否则用户离开后那行会一直被当成「正在看」而永远不提示新消息。
   */
  const { markActive: markRowActive, clearActive: clearRowActive } = activity
  useEffect(() => {
    if (chatFor !== null) markRowActive(`emp:${chatFor}`)
    else if (selectedTeamId !== null) markRowActive(`team:${selectedTeamId}`)
    else clearRowActive()
  }, [chatFor, selectedTeamId, markRowActive, clearRowActive])

  /** S37：打开某任务的独立会话（与单聊主线隔离）。覆盖在任务板之上，关闭即回到任务板。 */
  const openTaskChat = (employeeId: string, taskId: string) => {
    setChatFor(null)
    setSelectedTeamId(null)
    setPage('board')
    setTaskChat({ employeeId, taskId })
  }

  /** 打开任务板（可带初始过滤目标；员工/群聊菜单「任务列表」都走这里）。 */
  const openBoard = (target = '', tab: 'active' | 'dispatch' | 'ask' | 'review' | 'history' = 'active') => {
    setChatFor(null)
    setSelectedTeamId(null)
    setTaskChat(null)
    setBoardPage({ name: 'list' })
    setBoardTarget(target)
    setBoardTab(tab)
    setPage('board')
  }

  /** 直达任务详情页（2026-11-04）：群聊播报里的任务标题点击跳转。与 openBoard 同一套
   *  顶层切换（清聊天/群聊窗），但 boardPage 直接落 view —— 不经过任务板列表中转。 */
  const openTaskDetail = (taskId: string, taskTitle: string) => {
    setChatFor(null)
    setSelectedTeamId(null)
    setTaskChat(null)
    setBoardTarget('')
    setBoardTab('active')
    setBoardPage({ name: 'view', taskId, taskTitle })
    setPage('board')
  }

  /** 打开常驻职责**列表页**（可带预筛员工；员工「…→常驻职责」走这里）。
   *  一个员工可以有多条职责 → 一律先进列表，不进表单。 */
  const openRoutine = (employeeId = '') => {
    setChatFor(null)
    setSelectedTeamId(null)
    setRoutinePage({ name: 'list' })
    setRoutineTarget(employeeId)
    setPage('routine')
  }

  /** 打开右侧独立页（会议室 / IM绑定）：与单聊 / 群聊 / 审计互斥。 */
  const openPage = (next: SidePage) => {
    setChatFor(null)
    setSelectedTeamId(null)
    setPage(next)
  }

  /** 打开群聊编辑页（预填；群聊「…→编辑」与聊天页「编辑」按钮共用）。 */
  const openTeamEdit = (team: TeamDetail) => {
    setReturnTo(captureView())
    setChatFor(null)
    setSelectedTeamId(null)
    setTeamEdit(team)
    setPage('newTeam')
  }

  /** 员工「…→设置群聊」：跳到**群聊编辑页**（不是重命名）。
   *  员工可能在多个群里 → 取「以他为 Lead 的群」优先，否则取第一个成员所在的群；
   *  多群时用 toast 说明打开的是哪一个（否则用户以为点错了）。没群则提示先建群。 */
  const openEmpTeamSettings = (emp: EmployeeDetail) => {
    const joined = (teams ?? []).filter(
      (t) => t.leadEmployeeId === emp.id || t.members.some((m) => m.employeeId === emp.id),
    )
    const lead = joined.find((t) => t.leadEmployeeId === emp.id)
    const target = lead ?? joined[0]
    if (target === undefined) {
      toast(`「${emp.name}」还没有加入群聊，先创建群聊并把他拉进去`, { kind: 'info' })
      return
    }
    if (joined.length > 1) {
      toast(`「${emp.name}」在 ${String(joined.length)} 个群聊里，已打开「${target.name}」`, { kind: 'info' })
    }
    openTeamEdit(target)
  }

  /** 员工启停切换（S9：disabled 员工不再被注入/派单，chatOpen 拒绝）。 */
  const toggleEmployeeStatus = async (emp: EmployeeDetail) => {
    const next = emp.status === 'active' ? 'disabled' : 'active'
    if (chatFor === emp.id) setChatFor(null)
    try {
      await rpc.employeeSetStatus(emp.id, next)
      await reload()
      // 成功也给一条可见回执：行状态位变化很轻，用户需要明确知道「停用/启用已生效」
      toast(`「${emp.name}」已${next === 'active' ? '启用' : '停用'}`, { kind: 'success' })
    } catch (err) {
      toast(`「${emp.name}」${next === 'active' ? '启用' : '停用'}失败：${errText(err)}`, { kind: 'error' })
    }
  }

  /** 删除员工（DAO 级联删关联表 + 群聊成员行；lead 引用 SET NULL；名字登记永久不复用）。
   *  入口为左侧「…」弹层 → ConfirmDialog 二次确认（dasep-component 共享组件）。 */
  const removeEmployee = async (emp: EmployeeDetail) => {
    setConfirmDelete(null)
    try {
      await rpc.employeeRemove(emp.id)
      if (chatFor === emp.id) setChatFor(null)
      await reload()
    } catch (err) {
      // 后端会挡「在职员工直接删除」（提示先停用），属于可操作反馈：顶部 toast 5 秒自动消失，
      // 不再整页替换成错误页。
      toast(`删除「${emp.name}」失败：${errText(err)}`, { kind: 'error' })
    }
  }

  /** 删除群聊：dasep_team_member / dasep_chat_message / dasep_task / dasep_meeting 对 team_id
   *  全部 ON DELETE CASCADE —— 一次 teamRemove 即连带清掉成员、聊天历史、任务与会议数据。
   *  入口为群聊「…」弹层 → ConfirmDialog 二次确认。 */
  const removeTeam = async (team: TeamDetail) => {
    setConfirmDeleteTeam(null)
    try {
      await rpc.teamRemove(team.id)
      if (selectedTeamId === team.id) setSelectedTeamId(null)
      await reload()
    } catch (err) {
      toast(`删除「${team.name}」失败：${errText(err)}`, { kind: 'error' })
    }
  }

  /** 打开向导（右侧独立页）：新建（null）或编辑（预填 EmployeeDetail；设置入口复用）。 */
  const openNewEmployee = (emp: EmployeeDetail | null) => {
    setReturnTo(captureView())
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
    else if (action === 'teamSettings') openEmpTeamSettings(emp)
    else if (action === 'tasks') openBoard(`emp:${emp.id}`)
    else if (action === 'routine') openRoutine(emp.id)
    else if (action === 'pin') pinCtl.toggleEmp(emp.id)
  }

  /** 弹层动作分发（群聊）：置顶 / 重命名 / 编辑 / 任务列表 / 删除（确认框）。 */
  const onTeamMenuAction = (team: TeamDetail, action: TeamMenuAction) => {
    if (action === 'rename') setRenameTeamFor(team)
    else if (action === 'addMember') setMemberTeamFor(team)
    else if (action === 'edit') openTeamEdit(team)
    else if (action === 'tasks') openBoard(`team:${team.id}`)
    else if (action === 'pin') pinCtl.toggleTeam(team.id)
    else if (action === 'delete') setConfirmDeleteTeam(team)
  }

  /** 会话 id → 最近对话时间（员工 tab 行副标题 + 任务 tab 会话行时间）。 */
  const lastActiveMap = useMemo(
    () => new Map((conversations ?? []).map((c) => [c.id, c.lastActiveAt] as const)),
    [conversations],
  )

  /**
   * 员工 tab 混排行：员工 + 群聊合并，三档排序。
   *
   * 1) 手动置顶（pin）—— 用户自己钉的最优先；
   * 2) **内置管家默认置顶**（2026-11-25 用户定版）：`isBuiltin` 的员工即使没手动置顶、
   *    近期也没有对话，也排在普通条目之前 —— 它是系统级协调者，翻历史找不到它很费劲；
   *    想让它让位就给别的条目手动置顶（手动 > 默认）。
   * 3) **其余按最新问答倒序**（2026-11-25 用户定版）：时间取「conversations 最后一次活动」
   *    与「会话活动水位」的较大值 —— 后者由 session activity 事件流 + focus/markActive 补拉驱动，
   *    发完消息/收到回复立刻变，不必等重开面板（conversations 只在初始化拉一次，靠它排会停在旧序）。
   */
  const empTabRows = useMemo<EmpTabRow[]>(() => {
    const rows: EmpTabRow[] = [
      ...(employees ?? []).map((emp) => ({ kind: 'employee' as const, emp })),
      ...(teams ?? []).map((team) => ({ kind: 'team' as const, team })),
    ]
    const keyOf = (r: EmpTabRow): `emp:${string}` | `team:${string}` =>
      r.kind === 'employee' ? `emp:${r.emp.id}` : `team:${r.team.id}`
    const at = (r: EmpTabRow): number =>
      Math.max(lastActiveMap.get(r.kind === 'employee' ? r.emp.id : r.team.id) ?? 0, activity.lastActiveAtOf(keyOf(r)) ?? 0)
    const pinned = (r: EmpTabRow) =>
      r.kind === 'employee' ? pinCtl.isPinnedEmp(r.emp.id) : pinCtl.isPinnedTeam(r.team.id)
    /** 2 = 手动置顶，1 = 内置管家（默认置顶），0 = 普通。 */
    const rank = (r: EmpTabRow): number =>
      pinned(r) ? 2 : r.kind === 'employee' && r.emp.isBuiltin === true ? 1 : 0
    return rows.sort((a, b) => rank(b) - rank(a) || at(b) - at(a))
    // activity.revision 是刷新触发器（值本身不用）：不加它排序不会随新问答重算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employees, teams, lastActiveMap, pinCtl.pins, activity.revision])

  /** 预览里的阻断原因（内置员工 / 还在职）；有值时确认按钮禁用。 */
  const previewBlockers = deletePreview?.data?.blockers ?? []
  /** 弹框已打开但预览还没回来（含首帧未发请求）—— 此时禁止确认，避免「没看清就点删」。 */
  const previewPending =
    confirmDelete !== null || confirmDeleteTeam !== null
      ? deletePreview === null || deletePreview.loading
      : false

  /**
   * 删除影响清单（ConfirmDialog 的 children）：顶部摘要标签 → 阻断提示 → 「将删除」分组 → 「保留」分组。
   *
   * 排版由 ConfirmDialog 的 `.details` 容器统一提供（h4 / ul / li / code 后代规则），
   * 这里只用语义标签 + `data-tone` 给删除/保留标色点，不引入模块内新样式。
   */
  const renderDeletePreview = () => {
    if (deletePreview === null || deletePreview.loading) {
      return <p className={styles.delPreviewHint}>正在统计将被删除的数据…</p>
    }
    if (deletePreview.error !== null) {
      return (
        <p className={styles.delPreviewHint}>
          影响预览加载失败：{deletePreview.error}
          <br />
          仍可删除，但这里只剩通用说明，请谨慎确认。
        </p>
      )
    }
    const data = deletePreview.data
    if (data === null) return null
    return (
      <>
        {data.highlights.length > 0 && (
          <div className={styles.delPreviewChips}>
            {data.highlights.map((h) => (
              <span key={h} className={styles.delPreviewChip}>
                {h}
              </span>
            ))}
          </div>
        )}
        {data.blockers.length > 0 && (
          <ul className={styles.delPreviewBlockers}>
            {data.blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        )}
        {data.removes.map((group) => (
          <div key={`rm-${group.label}`}>
            <h4>将删除 · {group.label}</h4>
            <ul>
              {group.items.map((item, i) => (
                <li key={`rm-${group.label}-${String(i)}`} data-tone="drop">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        ))}
        {data.keeps.map((group) => (
          <div key={`kp-${group.label}`}>
            <h4>保留 · {group.label}</h4>
            <ul>
              {group.items.map((item, i) => (
                <li key={`kp-${group.label}-${String(i)}`} data-tone="keep">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </>
    )
  }

  if (loadError !== null) {
    return <div className={styles.error}>加载失败：{loadError}</div>
  }

  if (employees === null || teams === null || roster === null) {
    return <div className={styles.loading}>加载中…</div>
  }

  const selectedTeam = roster.teams.find((t) => t.id === selectedTeamId) ?? null
  const selectedTeamDetail = teams.find((t) => t.id === selectedTeamId) ?? null
  const chatEmp = chatFor !== null ? (employees.find((e) => e.id === chatFor) ?? null) : null

  return (
    <div className={styles.wrap}>
      {/* 左栏：员工列表（懒加载；员工+群聊混排 + 行「…」弹层；任务 tab 已移除，入口收进顶部加号弹层） */}
      <Suspense fallback={panelFallback()}>
        <Sidebar
          teams={teams}
          sortedEmployees={empTabRows}
          employees={employees}
          chatFor={chatFor}
          selectedTeamId={selectedTeamId}
          onOpenChat={openChatPanel}
          onOpenTeam={openTeamPanel}
          onOpenNewTeam={() => { setReturnTo(captureView()); setTeamEdit(null); openPage('newTeam') }}
          onOpenMeeting={() => openPage('meeting')}
          onOpenIm={() => openPage('im')}
          onOpenMemoryCost={() => openPage('memoryCost')}
          onOpenTaskBoard={() =>
            // 落哪个 tab 按「流程先后」选：待派发卡在最前面（不点头谁也别想开工），
            // 其次是等真人答复的求助（员工停在那儿，不答就白等），
            // 然后是卡在执行中的授权（只有「进行中」tab 顶部那块能看到），最后是待验收。
            // 全空才回「进行中」。
            openBoard(
              '',
              pendingDispatch > 0
                ? 'dispatch'
                : pendingAsk > 0
                  ? 'ask'
                  : pendingApproval > 0
                    ? 'active'
                    : pendingReview > 0
                      ? 'review'
                      : 'active',
            )
          }
          pendingReviewCount={pendingReview}
          pendingDispatchCount={pendingDispatch}
          pendingApprovalCount={pendingApproval}
          pendingAskCount={pendingAsk}
          onOpenNewEmployee={() => openNewEmployee(null)}
          onEmpMenuAction={onEmpMenuAction}
          onTeamMenuAction={onTeamMenuAction}
          isPinnedEmp={pinCtl.isPinnedEmp}
          isPinnedTeam={pinCtl.isPinnedTeam}
          activityState={activity.stateOf}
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
            onOpenEmployee={(id) => {
              setChatInitialSend(consumePendingTaskRefSend(id))
              openChatPanel(id)
            }}
            initialSend={chatInitialSend}
            onInitialSendConsumed={() => setChatInitialSend(undefined)}
            onOpenTask={openTaskDetail}
          />
        </Suspense>
      )}

      {/* 群聊窗口（懒加载：群聊聊天 + 头部编辑笔 / 编辑 / 任务列表） */}
      {selectedTeam !== null && (
        <Suspense fallback={panelFallback()}>
          <TeamPanel
            team={selectedTeam}
            rpc={rpc}
            onRenameTeam={selectedTeamDetail !== null ? () => setRenameTeamFor(selectedTeamDetail) : undefined}
            onOpenTask={openTaskDetail}
            onMembersChanged={() => { void reload() }}
            onOpenEmployeeSettings={(id) => {
              // 与左栏员工「… → 设置」完全同一条链路：拿最新落库快照打开向导编辑态。
              const emp = employees?.find((e) => e.id === id)
              if (emp !== undefined) openNewEmployee(emp)
            }}
          />
        </Suspense>
      )}

      {/* 创建/编辑群聊（懒加载；右侧独立页——与弹窗版共用 TeamCreateForm，编辑预填） */}
      {page === 'newTeam' && (
        <Suspense fallback={panelFallback()}>
          <TeamCreatePanel
            employees={employees}
            rpc={rpc}
            editTeam={teamEdit}
            onBack={goBack}
            onCreated={(team) => {
              void reload()
              // 新建群聊：创建成功后直接跳到该群聊窗口（req：创建完群自动进入聊天）。
              // 编辑保存成功后**留在当前页**（用户口径：看到顶部 5 秒成功 toast 与已保存的值，不跳回）。
              if (teamEdit === null && team) {
                setReturnTo(null)
                openTeamPanel(team.id)
              }
            }}
          />
        </Suspense>
      )}

      {/* 会议室（懒加载；右侧独立页——顶部选群聊后查看/发起会议，不必先开群聊页） */}
      {page === 'meeting' && (
        <Suspense fallback={panelFallback()}>
          <MeetingRoomPanel teams={teams} rpc={rpc} />
        </Suspense>
      )}

      {/* IM 绑定（懒加载；右侧独立页——顶部选群聊/员工后管绑定） */}
      {page === 'im' && (
        <Suspense fallback={panelFallback()}>
          <ImBindingPage
            teams={teams}
            employees={employees}
            rpc={rpc}
          />
        </Suspense>
      )}

      {/* P0-5 记忆面月度成本（懒加载；右侧独立页——dasep_audit 里 memory/* 事件按月聚合的只读展示） */}
      {page === 'memoryCost' && (
        <Suspense fallback={panelFallback()}>
          <MemoryCostPage
            rpc={rpc}
            employees={employees ?? []}
            teams={teams}
            onBack={() => setPage(null)}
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
              onOpenTask={openTaskDetail}
            />
          </Suspense>
        ) : (
          <Suspense fallback={panelFallback()}>
            {boardPage.name === 'list' && (
              <TaskBoardPanel
                rpc={rpc}
                initialTarget={boardTarget}
                initialTab={boardTab}
                onPendingReviewCount={setPendingReview}
                onPendingDispatchCount={setPendingDispatch}
                onOpenTaskChat={openTaskChat}
                onOpenPublish={() => setBoardPage({ name: 'publish' })}
                onOpenHistoryArtifacts={(target, targetName) => setBoardPage({ name: 'historyArtifacts', target, targetName })}
                onOpenView={(taskId, taskTitle) => setBoardPage({ name: 'view', taskId, taskTitle })}
                onOpenArtifacts={(taskId, taskTitle) => setBoardPage({ name: 'artifacts', taskId, taskTitle })}
                onOpenAudit={(taskId, taskTitle) => setBoardPage({ name: 'audit', taskId, taskTitle })}
                onOpenRoutine={openRoutine}
              />
            )}
            {boardPage.name === 'publish' && (
              <TaskPublishPage
                rpc={rpc}
                onBack={() => setBoardPage({ name: 'list' })}
                onPublished={(message) => {
                  // 发布成功后必须给可见回执：页面会直接跳回任务板，用户看不到「刚才那一步成没成」
                  toast(message, { kind: 'success' })
                  setBoardPage({ name: 'list' })
                }}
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
                onOpenRoutine={openRoutine}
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
            {boardPage.name === 'historyArtifacts' && (
              <HistoryArtifactsPage
                initialTarget={boardPage.target}
                rpc={rpc}
                onBack={() => setBoardPage({ name: 'list' })}
              />
            )}
            {boardPage.name === 'audit' && (
              <TaskAuditPage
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

      {/* S23 群聊构建器：员工创建/编辑向导（右侧独立页；保存后 reload，试聊则立即开单聊） */}
      {page === 'newEmployee' && (
        <Suspense fallback={null}>
          {/* 2026-11-26 修复：编辑页点「添加员工」时 page 仍是 newEmployee，组件不卸载，
              EmployeeWizard 内部 useState(editEmp) 不会重置 → 停留旧员工。用 key 强制按目标重建：
              新建=固定 'new'，编辑=员工 id（编辑后保存 setWizardEdit(emp) id 不变，不重建，符合预期）。 */}
          <EmployeeWizard
            key={wizardEdit?.id ?? '__new_employee__'}
            editEmp={wizardEdit}
            rpc={rpc}
            employees={employees ?? []}
            onBack={goBack}
            onSaved={(emp, tryChat) => {
              // 编辑（「设置」入口）：留在当前页，只把编辑目标换成最新落库快照（头部名字/头像跟着更新）
              // + 刷新左栏数据；快照保留，用户仍可「← 返回」回进来的那一页。
              // 新建：创建成功后直接跳到该员工单聊窗口（req：创建完数字员工自动进入聊天），
              // 此时已经离开向导页，来源快照作废。
              if (wizardEdit !== null) {
                setWizardEdit(emp)
                void reload()
              } else {
                setReturnTo(null)
                void reload()
                openChatPanel(emp.id)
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

      {/* G1 常驻职责（2026-11-01 改版）：列表页 / 新建页 / 编辑页三个互不嵌套的独立页，
          与任务板同一套导航口径（顶层切换，各自拉数据、各自渲染 aside）。 */}
      {page === 'routine' && (
        <Suspense fallback={panelFallback()}>
          {routinePage.name === 'list' && (
            <RoutineListPage
              rpc={rpc}
              employees={employees}
              initialEmployeeId={routineTarget}
              onOpenCreate={(employeeId) => setRoutinePage({ name: 'create', employeeId })}
              onOpenEdit={(routine) => setRoutinePage({ name: 'edit', routine })}
            />
          )}
          {routinePage.name === 'create' && (
            <RoutineEditPage
              rpc={rpc}
              employees={employees}
              edit={null}
              presetEmployeeId={routinePage.employeeId}
              onBack={() => setRoutinePage({ name: 'list' })}
              onSaved={(message) => {
                toast(message, { kind: 'success' })
                setRoutinePage({ name: 'list' })
              }}
            />
          )}
          {routinePage.name === 'edit' && (
            <RoutineEditPage
              rpc={rpc}
              employees={employees}
              edit={routinePage.routine}
              onBack={() => setRoutinePage({ name: 'list' })}
              onSaved={(message) => {
                toast(message, { kind: 'success' })
                setRoutinePage({ name: 'list' })
              }}
            />
          )}
        </Suspense>
      )}

      {/* 重命名对话框（懒加载；员工 / 群聊共用同一弹窗形态） */}      {(renameFor !== null || renameTeamFor !== null) && (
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

      {/* 群聊成员弹框（加人下拉多选 / 现有成员逐个移除；懒加载） */}
      {memberTeamFor !== null && (
        <Suspense fallback={null}>
          <TeamMemberDialog
            team={teams.find((t) => t.id === memberTeamFor.id) ?? memberTeamFor}
            employees={employees ?? []}
            rpc={rpc}
            onClose={() => setMemberTeamFor(null)}
            onChanged={() => void reload()}
          />
        </Suspense>
      )}

      {/* 删除员工二次确认（dasep-component 共享 ConfirmDialog；清单来自 removePreview） */}
      {confirmDelete !== null && (
        <ConfirmDialog
          title="删除数字员工"
          width={580}
          description={
            <>
              确定要删除员工「
              <strong>{confirmDelete.name}</strong>
              」吗？下面是这次删除的完整影响，<strong>确认后不可恢复</strong>。
            </>
          }
          confirmText="确认删除"
          danger
          confirmDisabled={previewPending || previewBlockers.length > 0}
          confirmDisabledReason={previewPending ? '正在统计删除影响，请稍候…' : previewBlockers.join('；')}
          onConfirm={() => void removeEmployee(confirmDelete)}
          onCancel={() => {
            setConfirmDelete(null)
            setDeletePreview(null)
          }}
        >
          {renderDeletePreview()}
        </ConfirmDialog>
      )}

      {/* 删除群聊二次确认：成员 / 聊天历史 / 任务 / 会议 / 群工作空间，清单来自 teamRemovePreview */}
      {confirmDeleteTeam !== null && (
        <ConfirmDialog
          title="删除群聊"
          width={580}
          description={
            <>
              确定要删除群聊「
              <strong>{confirmDeleteTeam.name}</strong>
              」吗？下面是这次删除的完整影响，<strong>确认后不可恢复</strong>。
            </>
          }
          confirmText="确认删除"
          danger
          confirmDisabled={previewPending || previewBlockers.length > 0}
          confirmDisabledReason={previewPending ? '正在统计删除影响，请稍候…' : previewBlockers.join('；')}
          onConfirm={() => void removeTeam(confirmDeleteTeam)}
          onCancel={() => {
            setConfirmDeleteTeam(null)
            setDeletePreview(null)
          }}
        >
          {renderDeletePreview()}
        </ConfirmDialog>
      )}
    </div>
  )
}
