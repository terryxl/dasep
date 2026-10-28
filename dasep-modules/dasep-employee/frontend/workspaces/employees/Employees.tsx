/**
 * 数字员工工作台 —— 员工列表 / 团队管理 + 单聊入口（S6–S9）。
 *
 * 布局：左栏团队树（全部员工 / 按团队分组）+ 主区员工卡片网格 + 右侧面板（单聊 / 团队详情）。
 * 数据：employee/list + team/list + skill/listInstalled + roster（一次加载，只读）；
 *   写操作（S9 团队 CRUD / 启停）成功后重新加载。
 * 单聊（S8 冷恢复闭环）：「单聊」→ chatOpen 幂等（复用可继续会话或新建）→ 聊天面板
 *   （chatSend 投喂 + 已受理反馈；发送失败提示「重建会话」= chatClose → chatOpen 换新会话）。
 *   流式回复视图归 S16 团队聊天室，本面板只做投喂闭环。
 * 团队管理（S9）：「+ 新建团队」对话框（name + lead）；团队树点击 → 详情面板
 *   （roster 成员 + 拉人进组（员工/真人）+ 移出 + 删除团队）；员工卡片启停切换。
 * 空态：初始无员工 → 提示用「新建员工」（创建向导 S23 落地）。
 * 边界：本页只展示与投喂，不做任何判定（模块不变量）；员工创建/编辑随 S23 上线。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { EmployeeDetail, TeamDetail, RosterProjection } from '@dasep-ai/common'
import {
  TeamChat,
  type TeamChatTransport,
  MeetingRoom,
  type MeetingRoomTransport,
  IconDots,
  ConfirmDialog,
  MultiSelectDropdown,
  ICONS,
  // 附件通路（与壳 Chat 页同源）：拖拽容器 + 待发送横条 + 暂存/上传动作
  ChatDropZone,
  ComposerAttachments,
  useChatAttachments,
  composeFileRefs,
} from '@dasep-ai/component'
import { createPortal } from 'react-dom'
import {
  useEmployeeRpc,
  type EmployeeChatOpenResult,
  type TeamTaskWire,
  type ModelCatalogWire,
  type MeetingWire,
  type InstalledSkillWire,
  type AuditRecordWire,
  type EmployeeConversation,
} from './services/employee.rpc'
import { ImBindingPanel } from './ImBindingPanel'
import styles from './employees.module.scss'

/** 悬浮弹层与锚点、视口边缘的间隙（px，与壳 MoreMenu 同款）。 */
const MENU_GAP = 4
const MENU_EDGE = 8

/** 按锚点算弹层坐标（视口坐标系，配 position: fixed 用；贴锚点右缘向左伸，放不下上翻，夹进视口）。 */
function placeMenu(anchor: HTMLElement, menu: HTMLElement): { top: number; left: number } {
  const a = anchor.getBoundingClientRect()
  const w = menu.offsetWidth
  const h = menu.offsetHeight
  const roomBelow = window.innerHeight - a.bottom - MENU_GAP - MENU_EDGE
  const roomAbove = a.top - MENU_GAP - MENU_EDGE
  const flip = h > roomBelow && roomAbove > roomBelow
  const rawTop = flip ? a.top - MENU_GAP - h : a.bottom + MENU_GAP
  const top = Math.max(MENU_EDGE, Math.min(rawTop, window.innerHeight - MENU_EDGE - h))
  const rawLeft = a.right - w
  const left = Math.max(MENU_EDGE, Math.min(rawLeft, window.innerWidth - MENU_EDGE - w))
  return { top, left }
}

/** 聊天窗口时间：今天 → HH:mm；更早 → MM-DD。 */
function fmtTime(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return d.toDateString() === now.toDateString()
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * 员工行「…」弹层（需求：首行团队名、二行职责、随后每行一个操作按钮）。
 * fixed 定位 + Portal 到 body（抗侧栏滚动容器裁切与 transform 祖先），滚动/缩放跟随锚点。
 */
function EmployeeMenu({
  anchor,
  emp,
  teamNames,
  onAction,
}: {
  anchor: HTMLElement | null
  emp: EmployeeDetail
  teamNames: string[]
  onAction: (action: 'rename' | 'msg' | 'toggle' | 'delete' | 'settings') => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)

  useLayoutEffect(() => {
    if (!anchor) return
    const update = () => {
      const menu = ref.current
      if (!menu) return
      setPos(placeMenu(anchor, menu))
    }
    update()
    // capture=true：内层滚动容器滚动也能收到（与壳 MoreMenu 同款）
    window.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
    }
  }, [anchor])

  return createPortal(
    <div
      ref={ref}
      className={styles.empMenu}
      style={{
        position: 'fixed',
        right: 'auto',
        bottom: 'auto',
        top: pos ? pos.top : 0,
        left: pos ? pos.left : 0,
        visibility: pos ? 'visible' : 'hidden',
      }}
      data-emp-menu
      onClick={(e) => e.stopPropagation()}
    >
      <div className={styles.empMenuTeam} title={teamNames.join('、')}>
        {teamNames.length > 0 ? teamNames.join('、') : '未入组'}
      </div>
      <div className={styles.empMenuRole}>{emp.role ?? '（无角色描述）'}</div>
      <div className={styles.empMenuDivider} />
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('rename')}>
        重命名
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('msg')}>
        发消息
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('toggle')}>
        {emp.status === 'active' ? '禁用' : '启用'}
      </button>
      <button type="button" className={`${styles.empMenuBtn} ${styles.empMenuDanger}`} onClick={() => onAction('delete')}>
        删除
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('settings')}>
        设置
      </button>
    </div>,
    document.body,
  )
}

export default function Employees() {
  const rpc = useEmployeeRpc()
  const [employees, setEmployees] = useState<EmployeeDetail[] | null>(null)
  const [teams, setTeams] = useState<TeamDetail[] | null>(null)
  const [skills, setSkills] = useState<InstalledSkillWire[] | null>(null)
  const [roster, setRoster] = useState<RosterProjection | null>(null)
  const [error, setError] = useState<string | null>(null)
  // 团队管理（S9）
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null)
  // 群聊窗口：「群管理」（成员/会议/拉人/删除）折叠区开关（默认收起，聊天窗口优先）
  const [showTeamMgmt, setShowTeamMgmt] = useState(false)
  const [teamDialogOpen, setTeamDialogOpen] = useState(false)
  const [teamName, setTeamName] = useState('')
  const [teamLead, setTeamLead] = useState('')
  const [teamQuota, setTeamQuota] = useState('') // S24 团队配额 JSON（空 = 不限制）
  const [teamBusy, setTeamBusy] = useState(false)
  const [teamError, setTeamError] = useState<string | null>(null)
  // S24 审计报表（employeeId 维度；audit/list 前端视图）
  const [auditOpen, setAuditOpen] = useState(false)
  const [auditRows, setAuditRows] = useState<AuditRecordWire[] | null>(null)
  const [auditEmp, setAuditEmp] = useState('') // 空 = 全部员工（真人动作含 user:local）
  const [auditAction, setAuditAction] = useState('') // 空 = 全部动作
  const [auditBefore, setAuditBefore] = useState<number | null>(null)
  const [auditBusy, setAuditBusy] = useState(false)
  const [auditError, setAuditError] = useState<string | null>(null)
  // 拉人进组表单
  const [addKind, setAddKind] = useState<'employee' | 'human'>('employee')
  const [addEmployeeId, setAddEmployeeId] = useState('')
  const [addUserId, setAddUserId] = useState('')
  const [addRole, setAddRole] = useState('')
  // 发消息对话框（S12 员工间消息：以员工 A 名义发给员工 B，经 mailbox 转发）
  const [msgDialogFor, setMsgDialogFor] = useState<string | null>(null) // 目标员工 id
  const [msgFrom, setMsgFrom] = useState('')
  const [msgText, setMsgText] = useState('')
  const [msgBusy, setMsgBusy] = useState(false)
  const [msgResult, setMsgResult] = useState<string | null>(null)
  // 单聊面板（S8 冷恢复闭环）
  const [chatFor, setChatFor] = useState<string | null>(null)
  /** S25 IM 绑定弹窗：当前员工（null = 关闭）；团队绑定在团队详情面板内。 */
  const [bindingEmpId, setBindingEmpId] = useState<string | null>(null)
  const [chatSession, setChatSession] = useState<EmployeeChatOpenResult | null>(null)
  const [chatBusy, setChatBusy] = useState(false)
  const [chatError, setChatError] = useState<string | null>(null)
  const [chatSent, setChatSent] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  // 单聊窗口消息气泡流（本地记录已发送消息；DSH 侧回复暂无法经 RPC 拉取，发送状态见 chatSent）
  const [chatHistory, setChatHistory] = useState<{ id: string; text: string; at: number; files: string[] }[]>([])
  /**
   * 单聊输入框的「待发送附件」暂存桶（与壳 Chat 页同源的 store/composerDraft）。
   *
   * 桶键 = 当前单聊的员工 id —— 本页没有「会话窗口」概念，窗口身份就是员工：
   * 切到另一个员工 → 换桶（各自看各自的附件，不串窗），切回来 → 还在（含预览缩略图）。
   * 和壳里一样**发送时才上传**：那时 chatOpen 已经把真实 sessionId 拿回来了。
   */
  const attachments = useChatAttachments(chatFor ?? '')
  /** 「添加附件」按钮背后那个隐藏的系统文件选择器。 */
  const fileInputRef = useRef<HTMLInputElement>(null)
  // 单聊窗口底部工具条：修改员工运行设置（模型 / 权限 / 工作空间；创建时已默认，可改）
  const [empSetting, setEmpSetting] = useState<null | { employeeId: string; name: string; field: 'model' | 'sandbox' | 'memory' }>(null)
  const [empSettingVal, setEmpSettingVal] = useState('')
  const [empSettingBusy, setEmpSettingBusy] = useState(false)
  const [empSettingError, setEmpSettingError] = useState<string | null>(null)
  // 任务板（S14：团队详情面板内嵌；CAS 操作失败提示陈旧 revision 需刷新）
  const [tasks, setTasks] = useState<TeamTaskWire[] | null>(null)
  const [taskBusy, setTaskBusy] = useState(false)
  const [taskError, setTaskError] = useState<string | null>(null)
  const [taskTitle, setTaskTitle] = useState('')
  const [taskOwner, setTaskOwner] = useState('')
  const [claimFor, setClaimFor] = useState<Record<string, string>>({})
  // S15b：任务派发（主动指派给员工，from 默认团队 Lead）
  const [dispatchFor, setDispatchFor] = useState<Record<string, string>>({})
  const [dispatchNotice, setDispatchNotice] = useState<string | null>(null)
  // S16：任务进度记录（in_progress 任务行内草稿）
  const [progressNote, setProgressNote] = useState<Record<string, string>>({})
  // S20 会议室：团队会议列表 + 当前选中会议（null = 创建模式）
  const [meetings, setMeetings] = useState<MeetingWire[] | null>(null)
  const [meetingId, setMeetingId] = useState<string | null>(null)
  // S23 团队构建器：员工创建/编辑向导（5 步：基本信息 → Skill → 能力白名单 → 运行参数 → 确认/试聊）
  const [wizardOpen, setWizardOpen] = useState(false)
  const [wizardStep, setWizardStep] = useState(0)
  const [wizardBusy, setWizardBusy] = useState(false)
  const [wizardError, setWizardError] = useState<string | null>(null)
  const [wizardEdit, setWizardEdit] = useState<EmployeeDetail | null>(null) // null = 新建
  const [wName, setWName] = useState('')
  const [wRole, setWRole] = useState('')
  const [wPersona, setWPersona] = useState('')
  const [wSkills, setWSkills] = useState<string[]>([])
  const [wCaps, setWCaps] = useState<string[]>([])
  const [wModel, setWModel] = useState('')
  const [wCredential, setWCredential] = useState('')
  const [wSandbox, setWSandbox] = useState('workspace-write')
  const [wMemory, setWMemory] = useState('')
  const [wContext, setWContext] = useState('fresh')
  const [wStatus, setWStatus] = useState<'active' | 'disabled'>('active')
  // 左侧双 tab：任务（聊天窗口列表）/ 员工（数字员工列表）
  const [sideTab, setSideTab] = useState<'tasks' | 'employees'>('employees')
  const [conversations, setConversations] = useState<EmployeeConversation[] | null>(null)
  // 员工行「…」弹层（fixed 定位锚点 + 打开中的员工 id）
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  // 员工行悬浮（显示「…」三点按钮；弹层打开时保持显示）
  const [hoverEmp, setHoverEmp] = useState<string | null>(null)
  // 重命名对话框
  const [renameFor, setRenameFor] = useState<EmployeeDetail | null>(null)
  const [renameName, setRenameName] = useState('')
  const [renameBusy, setRenameBusy] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  // 删除员工确认（ConfirmDialog）
  const [confirmDelete, setConfirmDelete] = useState<EmployeeDetail | null>(null)

  /** S18 团队聊天室数据通道（接 employee RPC；sender 当前为本地用户占位 user:local，真实 userId 归 S21）。 */
  const teamChatTransport = useMemo<TeamChatTransport>(
    () => ({
      list: (teamId, opts) => rpc.teamChatList(teamId, opts),
      send: async (input) => {
        const msg = await rpc.teamChatSend(input.teamId, input.content, 'human', 'user:local', '我')
        return msg
      },
    }),
    [rpc],
  )
  /** S20 会议室数据通道（接 employee RPC；真人发言者当前为本地用户占位 user:local，真实 userId 归 S21）。 */
  const meetingTransport = useMemo<MeetingRoomTransport>(
    () => ({
      get: (id) => rpc.meetingGet(id),
      create: (input) => rpc.meetingCreate(input),
      respond: (input) => rpc.meetingRespond(input),
      vote: (input) => rpc.meetingVote(input),
      advanceRound: (id) => rpc.meetingRound(id),
      close: (id, summary) => rpc.meetingClose(id, summary),
    }),
    [rpc],
  )
  // S15 TaskRouter：目标 → 子任务 DAG 创建
  const [planGoal, setPlanGoal] = useState('')
  const [planAssign, setPlanAssign] = useState('')
  const [planBusy, setPlanBusy] = useState(false)
  const [planNotice, setPlanNotice] = useState<string | null>(null)

  /** S18b 员工模型下拉：直读 DSH 模型目录（session/modelCatalog；失败降级为空 → 仅显示默认）。 */
  const [modelCatalog, setModelCatalog] = useState<ModelCatalogWire | null>(null)
  useEffect(() => {
    let alive = true
    rpc.modelCatalog()
      .then((c) => { if (alive) setModelCatalog(c) })
      .catch(() => { /* 模型目录不可用：员工模型下拉只保留「默认」项 */ })
    return () => { alive = false }
  }, [rpc])

  /** S18b 模型选项：<provider>:<modelId> → 显示名。 */
  const modelOptions = useMemo(() => {
    const out: { key: string; label: string }[] = []
    for (const g of modelCatalog?.groups ?? []) {
      for (const m of g.models) {
        out.push({ key: `${g.id}:${m.id}`, label: `${m.name}（${g.name}）` })
      }
    }
    return out
  }, [modelCatalog])

  // ---------- S23 团队构建器：员工创建/编辑向导 ----------
  /** 常用能力白名单 chips（前端只收集，服务端装配 restrict 二次交集，不判定越权）。 */
  const COMMON_CAPS = ['write', 'edit', 'read', 'webFetch', 'tool-subagent'] as const

  /** 打开向导：新建（null）或编辑（预填 EmployeeDetail，含状态；设置入口复用）。 */
  const openWizard = (emp: EmployeeDetail | null) => {
    setWizardEdit(emp)
    setWizardStep(0)
    setWizardError(null)
    setWName(emp?.name ?? '')
    setWRole(emp?.role ?? '')
    setWPersona(emp?.persona ?? '')
    setWSkills(emp?.skills ?? [])
    setWCaps(emp?.capabilityAllowlist ?? [])
    setWModel(emp?.model ?? '')
    setWCredential(emp?.credentialScope ?? '')
    setWSandbox(emp?.sandboxMode ?? 'workspace-write')
    setWMemory(emp?.memoryScope ?? '')
    setWContext(emp?.contextMode ?? 'fresh')
    setWStatus(emp?.status ?? 'active')
    setWizardOpen(true)
  }

  /** 保存向导（upsert 服务端二次校验：skill 引用硬拒 / 名字复用 / model 格式）；tryChat=保存后立即试聊。 */
  const saveWizard = async (tryChat: boolean) => {
    if (wizardBusy) return
    setWizardBusy(true)
    setWizardError(null)
    try {
      const emp = await rpc.employeeUpsert({
        id: wizardEdit?.id,
        name: wName.trim(),
        role: wRole.trim() === '' ? null : wRole.trim(),
        persona: wPersona.trim() === '' ? null : wPersona.trim(),
        model: wModel,
        credentialScope: wCredential.trim() === '' ? null : wCredential.trim(),
        sandboxMode: wSandbox,
        memoryScope: wMemory.trim() === '' ? null : wMemory.trim(),
        contextMode: wContext,
        status: wStatus,
        skills: wSkills,
        capabilityAllowlist: wCaps,
      })
      await reload()
      setWizardOpen(false)
      // 试聊：立即打开该员工单聊（chatOpen 幂等新建会话 → 装配 persona/能力）
      if (tryChat) void openChatPanel(emp.id)
    } catch (err) {
      setWizardError(err instanceof Error ? err.message : String(err))
    } finally {
      setWizardBusy(false)
    }
  }

  /** 删除员工（DAO 级联删关联表 + 团队成员行；lead 引用 SET NULL；名字登记永久不复用）。
   *  入口为左侧「…」弹层 → ConfirmDialog 二次确认。 */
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

  /** 向导步骤文案（对齐文档 §3 新建向导 2 步：基本信息·Skill·能力 / 模型与运行参数）。 */
  const WIZARD_STEPS = ['基本信息 · Skill · 能力', '模型与运行参数'] as const

  // ---------- S24 审计报表（employeeId 维度；audit/list 前端视图） ----------
  /** 打开审计报表：默认加载最近 50 条。 */
  const openAudit = async () => {
    setAuditOpen(true)
    await loadAudit(null)
  }

  /** 加载审计（before=null 取最新页；否则取更早一页，严格不重复）。 */
  const loadAudit = async (before: number | null) => {
    if (auditBusy) return
    setAuditBusy(true)
    setAuditError(null)
    try {
      const rows = await rpc.auditList({
        employeeId: auditEmp === '' ? undefined : auditEmp,
        action: auditAction === '' ? undefined : auditAction,
        before: before ?? undefined,
      })
      setAuditRows((prev) => (before === null ? rows : [...(prev ?? []), ...rows]))
      setAuditBefore(rows.length > 0 ? rows[rows.length - 1]!.created_at : (before ?? null))
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : String(err))
    } finally {
      setAuditBusy(false)
    }
  }

  /** 重载全部数据（写操作成功后调用，roster 同步刷新；聊天窗口列表一并刷新）。 */
  const reload = () => {
    return Promise.all([rpc.employeeList(), rpc.teamList(), rpc.skillListInstalled(), rpc.roster(), rpc.conversations()])
      .then(([emp, team, skill, ros, conv]) => {
        setEmployees(emp)
        setTeams(team)
        setSkills(skill)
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
    reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---------- 左侧员工行「…」弹层 / 重命名 ----------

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

  /** 打开重命名对话框（预填原名）。 */
  const openRename = (emp: EmployeeDetail) => {
    setMenuFor(null)
    setRenameFor(emp)
    setRenameName(emp.name)
    setRenameError(null)
  }

  /** 保存重命名（employeeUpsert 合并更新：只传 id + name，其余字段保留）。 */
  const saveRename = async () => {
    if (renameFor === null || renameBusy) return
    const name = renameName.trim()
    if (name === '') return
    setRenameBusy(true)
    setRenameError(null)
    try {
      await rpc.employeeUpsert({ id: renameFor.id, name })
      setRenameFor(null)
      await reload()
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : String(err))
    } finally {
      setRenameBusy(false)
    }
  }

  /** 弹层动作分发：重命名 / 发消息 / 禁用·启用 / 删除（确认框）/ 设置（编辑向导）。 */
  const onEmpMenuAction = (emp: EmployeeDetail, action: 'rename' | 'msg' | 'toggle' | 'delete' | 'settings') => {
    setMenuFor(null)
    if (action === 'rename') openRename(emp)
    else if (action === 'msg') openMsgDialog(emp.id)
    else if (action === 'toggle') void toggleEmployeeStatus(emp)
    else if (action === 'delete') setConfirmDelete(emp)
    else if (action === 'settings') openWizard(emp)
  }

  // S14：切换团队详情 → 加载该团队任务板（无选中团队清空）。
  useEffect(() => {
    if (selectedTeamId !== null) {
      void loadTasks(selectedTeamId)
    } else {
      setTasks(null)
      setTaskError(null)
    }
  }, [selectedTeamId])

  // S20：切换团队详情 → 加载该团队会议列表（无选中团队清空）；选中会议默认最新一场。
  useEffect(() => {
    if (selectedTeamId === null) {
      setMeetings(null)
      setMeetingId(null)
      return
    }
    let cancelled = false
    rpc.meetingListByTeam(selectedTeamId)
      .then((rows) => {
        if (cancelled) return
        setMeetings(rows)
        setMeetingId((prev) => {
          if (prev !== null && rows.some((m) => m.id === prev)) return prev
          return rows.length > 0 ? rows[0]!.id : null
        })
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [selectedTeamId, rpc])

  /** 打开员工单聊：chatOpen 幂等（复用可继续会话 / 新建）。冷恢复 = 复用即继续。 */
  const openChatPanel = async (employeeId: string) => {
    setChatFor(employeeId)
    setChatSession(null)
    setChatError(null)
    setChatSent(null)
    setDraft('')
    setChatHistory([])
    setChatBusy(true)
    try {
      const session = await rpc.chatOpen(employeeId)
      setChatSession(session)
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err))
    } finally {
      setChatBusy(false)
    }
  }

  /**
   * 投喂一条消息（chat/send，可带附件）：persona / 能力白名单在该会话装配链上生效。
   *
   * 附件分两类，与壳 Chat 页完全同款：
   *  - **工作区文件引用**（`hostPath`）：宿主机上本来就有，**不上传**，由
   *    {@link composeFileRefs} 把路径原样拼成 `@路径` 加在正文前，模型自己用 read 去读；
   *  - **本地文件**（拖拽 / 「+」选择 / 粘贴）：此刻才上传（会话 id 已就绪）→ receiptId，
   *    作为 `file` 片与正文片一起进 content 数组。
   *
   * 上传失败不吞：serialize 会标记那一枚为 error 并抛出，这里把气泡留在输入框里让用户重试。
   */
  const sendMessage = async () => {
    if (chatFor === null || chatSession === null || chatBusy) return
    const text = draft.trim()
    // 允许「只发附件不打字」（正文可空），但正文与附件不能同时为空
    if (text === '' && attachments.items.length === 0) return
    setChatBusy(true)
    setChatError(null)
    setChatSent(null)
    try {
      const body = composeFileRefs(attachments.fileRefs(), text)
      const parts = await attachments.serialize(chatSession.sessionId)
      const out = await rpc.chatSend(chatFor, body, parts)
      // 本地记录消息气泡（DSH 回复不落 SQLite，聊天窗口先展示已发送消息 + 受理状态）
      setChatHistory((prev) => [
        ...prev,
        {
          id: `${Date.now()}:${chatFor}`,
          text: body,
          at: Date.now(),
          files: attachments.items.map((it) => it.name),
        },
      ])
      setChatSent(
        parts.length > 0
          ? `已受理（会话 ${out.sessionId}）· 附件 ${parts.length} 个已上传`
          : `已受理（会话 ${out.sessionId}）`,
      )
      setDraft('')
      attachments.clear()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setChatError(`发送失败：${msg}。会话可能已失效，可点「重建会话」换新会话后重试。`)
    } finally {
      setChatBusy(false)
    }
  }

  /** 「添加附件」：弹系统文件选择器；选完投进待发送横条。 */
  const pickFiles = () => fileInputRef.current?.click()

  /** 粘贴文件/图片 → 待发送附件（与拖拽同一条通路）。纯文本粘贴不接管。 */
  const onPasteFiles = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files ?? [])
    if (files.length === 0) return
    e.preventDefault()
    attachments.addFiles(files)
  }

  /** 保存员工运行设置：模型走 setModel，权限/工作空间走 employeeUpsert 增量合并。 */
  const saveEmpSetting = async () => {
    if (empSetting === null || empSettingBusy) return
    setEmpSettingBusy(true)
    setEmpSettingError(null)
    const { employeeId, name, field } = empSetting
    try {
      if (field === 'model') {
        await rpc.setModel(employeeId, empSettingVal.trim())
      } else if (field === 'sandbox') {
        await rpc.employeeUpsert({ id: employeeId, name, sandboxMode: empSettingVal as 'workspace-write' | 'read-only' | 'none' })
      } else {
        await rpc.employeeUpsert({ id: employeeId, name, memoryScope: empSettingVal.trim() === '' ? null : empSettingVal.trim() })
      }
      setEmpSetting(null)
      await reload()
    } catch (err) {
      setEmpSettingError(err instanceof Error ? err.message : String(err))
    } finally {
      setEmpSettingBusy(false)
    }
  }

  // ---------- S9 团队管理 ----------

  /** 新建团队（name + lead + 配额；名字永久不复用由 DAO 校验，撞占用会报错）。 */
  const createTeam = async () => {
    const name = teamName.trim()
    if (name === '' || teamBusy) return
    setTeamBusy(true)
    setTeamError(null)
    try {
      // S24 配额：文本 JSON 解析（脏输入 → 明确报错；空 = 不限制）
      let quota: Record<string, number> | undefined
      if (teamQuota.trim() !== '') {
        try {
          const v: unknown = JSON.parse(teamQuota)
          if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('配额必须为 JSON 对象')
          quota = v as Record<string, number>
        } catch (err) {
          setTeamError(err instanceof Error ? `配额 JSON 无效：${err.message}` : '配额 JSON 无效')
          return
        }
      }
      await rpc.teamUpsert({ name, leadEmployeeId: teamLead || null, quota })
      setTeamDialogOpen(false)
      setTeamName('')
      setTeamLead('')
      setTeamQuota('')
      await reload()
    } catch (err) {
      setTeamError(err instanceof Error ? err.message : String(err))
    } finally {
      setTeamBusy(false)
    }
  }

  /** 删除团队（名字登记占用，不可重建同名）。 */
  const deleteTeam = async (teamId: string) => {
    if (teamBusy) return
    setTeamBusy(true)
    setTeamError(null)
    try {
      await rpc.teamRemove(teamId)
      if (selectedTeamId === teamId) setSelectedTeamId(null)
      await reload()
    } catch (err) {
      setTeamError(err instanceof Error ? err.message : String(err))
    } finally {
      setTeamBusy(false)
    }
  }

  /** 拉人进组（employee → employeeId；human → userId）。 */
  const addMember = async (teamId: string) => {
    if (teamBusy) return
    if (addKind === 'employee' && addEmployeeId === '') return
    if (addKind === 'human' && addUserId.trim() === '') return
    setTeamBusy(true)
    setTeamError(null)
    try {
      await rpc.teamAddMember(teamId, {
        memberType: addKind,
        employeeId: addKind === 'employee' ? addEmployeeId : undefined,
        userId: addKind === 'human' ? addUserId.trim() : undefined,
        teamRole: addRole.trim() === '' ? undefined : addRole.trim(),
      })
      setAddEmployeeId('')
      setAddUserId('')
      setAddRole('')
      await reload()
    } catch (err) {
      setTeamError(err instanceof Error ? err.message : String(err))
    } finally {
      setTeamBusy(false)
    }
  }

  /** 移出成员（成员身份用 id 定位：employee → employeeId；human → userId）。 */
  const removeMember = async (teamId: string, memberType: 'employee' | 'human', refId: string) => {
    if (teamBusy) return
    setTeamBusy(true)
    setTeamError(null)
    try {
      await rpc.teamRemoveMember(teamId, memberType, refId)
      await reload()
    } catch (err) {
      setTeamError(err instanceof Error ? err.message : String(err))
    } finally {
      setTeamBusy(false)
    }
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

  // ---------- S14 任务板（团队详情面板内嵌：任务列表 + 新建 + claim/release/complete/删除） ----------
  /** 员工 id → 名字（任务 owner 显示）。 */
  const employeeName = (id: string): string =>
    employees?.find((e) => e.id === id)?.name ?? id

  /** 加载选中团队的任务板（CAS 操作成功后重载，陈旧 revision 由 backend 报错提示刷新）。 */
  const loadTasks = async (teamId: string) => {
    setTasks(null)
    setTaskError(null)
    try {
      setTasks(await rpc.taskList(teamId))
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : String(err))
      setTasks([])
    }
  }

  /** 任务操作包装：成功后重载任务板（CAS 陈旧 revision 错误直接呈现给用户）。 */
  const actTask = async (fn: () => Promise<unknown>) => {
    if (taskBusy || selectedTeamId === null) return
    setTaskBusy(true)
    setTaskError(null)
    try {
      await fn()
      await loadTasks(selectedTeamId)
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : String(err))
    } finally {
      setTaskBusy(false)
    }
  }

  const createTask = async () => {
    if (taskBusy || selectedTeamId === null || taskTitle.trim() === '') return
    setTaskBusy(true)
    setTaskError(null)
    try {
      await rpc.taskCreate({
        teamId: selectedTeamId,
        title: taskTitle.trim(),
        ownerId: taskOwner === '' ? null : taskOwner,
      })
      setTaskTitle('')
      setTaskOwner('')
      await loadTasks(selectedTeamId)
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : String(err))
    } finally {
      setTaskBusy(false)
    }
  }

  /** S15：目标文本 → 解析 → 串行子任务 DAG（taskPlan；AI 级拆解归 S17 端到端）。 */
  const planTasks = async () => {
    if (planBusy || selectedTeamId === null || planGoal.trim() === '') return
    setPlanBusy(true)
    setPlanNotice(null)
    try {
      const res = await rpc.taskPlan(selectedTeamId, planGoal.trim(), planAssign === '' ? null : planAssign)
      setPlanGoal('')
      setPlanAssign('')
      setPlanNotice(`已生成 ${res.planCount} 个子任务（串行依赖）`)
      await loadTasks(selectedTeamId)
    } catch (err) {
      setPlanNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setPlanBusy(false)
    }
  }

  /** S15b：任务派发给指定员工（mailbox kind='task' 进其会话；from 默认团队 Lead）。 */
  const dispatchTask = async (taskId: string, toEmployeeId: string) => {
    if (taskBusy) return
    setTaskBusy(true)
    setTaskError(null)
    setDispatchNotice(null)
    try {
      const res = await rpc.taskDispatch(taskId, toEmployeeId)
      setDispatchNotice(res.delivered ? `已派发（${toEmployeeId} 会话已收到）` : '已排队，恢复循环将重投')
      setDispatchFor((prev) => ({ ...prev, [taskId]: '' }))
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : String(err))
    } finally {
      setTaskBusy(false)
    }
  }

  /** 打开团队详情面板（与单聊互斥）。 */
  const openTeamPanel = (teamId: string) => {
    setChatFor(null)
    setSelectedTeamId(teamId)
  }

  // ---------- S12 员工间消息（mailbox 转发路由） ----------

  /** 打开「发消息」对话框：from 默认第一个其他 active 员工。 */
  const openMsgDialog = (toId: string) => {
    const others = (employees ?? []).filter((e) => e.id !== toId && e.status === 'active')
    setMsgDialogFor(toId)
    setMsgFrom(others[0]?.id ?? '')
    setMsgText('')
    setMsgResult(null)
  }

  /** 发送员工间消息（enqueue 落盘 → 投递收件员工会话 → markDelivered；失败留队列恢复重投）。 */
  const sendEmployeeMsg = async () => {
    if (msgDialogFor === null || msgFrom === '' || msgText.trim() === '' || msgBusy) return
    setMsgBusy(true)
    setMsgResult(null)
    try {
      const out = await rpc.mailboxSend(msgFrom, msgDialogFor, msgText.trim())
      setMsgResult(
        out.delivered
          ? `已送达（${out.messageId.slice(0, 12)}…）`
          : '已入队（收件会话暂不可达，恢复循环将重投）',
      )
    } catch (err) {
      setMsgResult(`发送失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setMsgBusy(false)
    }
  }

  // 员工 → 团队映射（展示徽章用；一名员工可在多个团队）
  const employeeTeamMap = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const team of teams ?? []) {
      for (const member of team.members) {
        if (member.memberType === 'employee' && member.employeeId) {
          const list = map.get(member.employeeId) ?? []
          list.push(team.name)
          map.set(member.employeeId, list)
        }
      }
    }
    return map
  }, [teams])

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

  /** 单聊窗口当前员工（工具条读取创建时默认的工作空间 / 权限 / 模型）。 */
  const chatEmp = useMemo(
    () => (chatFor !== null ? (employees ?? []).find((e) => e.id === chatFor) ?? null : null),
    [chatFor, employees],
  )

  if (error) {
    return <div className={styles.error}>加载失败：{error}</div>
  }

  if (employees === null || teams === null || skills === null || roster === null) {
    return <div className={styles.loading}>加载中…</div>
  }

  const selectedTeam = roster.teams.find((t) => t.id === selectedTeamId) ?? null
  // S26f：单聊对象若是某团队 Lead → 提供「进入团队聊天室协作」（窗口升级为多人聊天室）
  const chatLeadTeam = chatFor !== null ? (roster.teams.find((t) => t.lead !== null && t.lead.id === chatFor) ?? null) : null

  return (
    <div className={styles.wrap}>
      {/* 左栏：任务 / 员工 双 tab（样式参考左侧工作空间侧栏） */}
      <aside className={styles.sidebar}>
        <div className={styles.sideTabs}>
          <button
            type="button"
            className={sideTab === 'tasks' ? `${styles.sideTab} ${styles.sideTabOn}` : styles.sideTab}
            onClick={() => setSideTab('tasks')}
          >
            任务
          </button>
          <button
            type="button"
            className={sideTab === 'employees' ? `${styles.sideTab} ${styles.sideTabOn}` : styles.sideTab}
            onClick={() => setSideTab('employees')}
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
                      onClick={() => void openChatPanel(c.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void openChatPanel(c.id)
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
            {teams !== null && teams.length > 0 && (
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
                      onClick={() => openTeamPanel(t.id)}
                      onKeyDown={(e) => { if (e.key === 'Enter') openTeamPanel(t.id) }}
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
              onClick={() => void openAudit()}
              onKeyDown={(e) => { if (e.key === 'Enter') void openAudit() }}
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
              return (
                <div
                  key={emp.id}
                  className={showDots ? `${styles.empRow} ${styles.empRowHover}` : styles.empRow}
                  role="button"
                  tabIndex={0}
                  onClick={() => void openChatPanel(emp.id)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void openChatPanel(emp.id) }}
                  onMouseEnter={() => setHoverEmp(emp.id)}
                  onMouseLeave={() => setHoverEmp(null)}
                >
                  <div className={styles.empRow1}>
                    <span className={styles.empAvatar} aria-hidden="true">👤</span>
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
              <button type="button" className={styles.sideBtn} onClick={() => openWizard(null)}>
                + 新建员工
              </button>
              <button
                type="button"
                className={styles.sideBtn}
                onClick={() => { setTeamDialogOpen(true); setTeamError(null) }}
              >
                + 新建团队
              </button>
            </div>
          </div>
        )}
      </aside>


      {/* 单聊窗口（微信式：头像+名字 头部 / 消息气泡流 / 底部输入框）
          ChatDropZone = 拖拽落区（与壳 Chat 页同款组件，落下的文件直接进待发送横条）。 */}
      {chatFor !== null && (
        <ChatDropZone className={styles.chatPanel} onAddFiles={attachments.addFiles}>
          <div className={styles.chatHead}>
            <span className={styles.chatAvatar} aria-hidden="true">👤</span>
            <span className={styles.chatTitle}>
              {employees?.find((e) => e.id === chatFor)?.name ?? chatFor}
              <span className={employees?.find((e) => e.id === chatFor)?.status === 'active' ? styles.chatSubOn : styles.chatSubOff}>
                {employees?.find((e) => e.id === chatFor)?.status === 'active' ? '在线' : '已停用'}
              </span>
            </span>
          </div>
          <div className={styles.chatMsgList}>
            {chatHistory.length === 0 ? (
              <div className={styles.chatEmptyHint}>开始对话吧——给员工派活儿，persona 与能力白名单已注入该会话。</div>
            ) : (
              chatHistory.map((m) => (
                <div key={m.id} className={styles.chatMsgRow}>
                  <span className={styles.chatMsgTime}>{fmtTime(m.at)}</span>
                  <span className={styles.chatMsgBubble}>
                    {m.text}
                    {/* 本条带的附件：气泡底下列文件名（图片走缩略图，非图片只列名字，
                        与壳里待发送横条的 chip 语义保持一致）。 */}
                    {m.files.length > 0 && (
                      <span className={styles.chatMsgFiles}>
                        {m.files.map((n) => (
                          <span key={n} className={styles.chatMsgFile}>
                            📎 {n}
                          </span>
                        ))}
                      </span>
                    )}
                  </span>
                </div>
              ))
            )}
          </div>
          {chatError !== null && <div className={styles.chatError}>{chatError}</div>}
          {chatSent !== null && <div className={styles.chatSent}>{chatSent}</div>}
          {/* 输入框盒：与壳 Chat 页同一个盒型（--bg 底 + 同色 1px 占位边 + 18px 圆角、
                内部无描边）—— 左侧 textarea，右侧竖排两颗圆钮（上回形针上传 / 下发送）。 */}
          <div className={styles.chatComposerWrap}>
            {/* 待发送附件横条：悬浮在输入盒上沿之外（横条自身 absolute + bottom:100%）。
                ⚠️ 必须与下面有 overflow:hidden 的 .chatComposer 平级、不能塞进去，
                否则超出圆角盒的部分会被裁掉（壳里也是这个层级关系）。 */}
            <ComposerAttachments items={attachments.items} onRemove={attachments.remove} />
            <div className={styles.chatComposer}>
              <div className={styles.chatInputArea}>
                <textarea
                  className={styles.chatInput}
                  value={draft}
                  placeholder="给员工派活儿…（可把文件拖到这里，或点右侧回形针上传）"
                  onChange={(e) => setDraft(e.target.value)}
                  // 粘贴图片/文件 → 直接变待发送附件（与拖拽同一条通路）
                  onPaste={onPasteFiles}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void sendMessage()
                    }
                  }}
                />
                {/* 右侧竖排圆钮：上回形针（= 上传文件）、下发送（品牌渐变实心圆，与壳同尺寸）。 */}
                <div className={styles.chatSideActions}>
                  <button
                    type="button"
                    className={styles.chatPlusRound}
                    disabled={chatBusy}
                    aria-label="上传文件"
                    title="上传文件或图片（也可把文件直接拖到窗口里）"
                    onClick={pickFiles}
                  >
                    {ICONS['paperclip']}
                  </button>
                  <button
                    type="button"
                    className={styles.chatSendRound}
                    disabled={chatBusy || chatSession === null || (draft.trim() === '' && attachments.items.length === 0)}
                    aria-label="发送"
                    title="发送"
                    onClick={() => void sendMessage()}
                  >
                    {ICONS['send']}
                  </button>
                </div>
              </div>
            </div>
            {/* 系统文件选择器本体隐藏，只由回形针圆钮代为点击 */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className={styles.chatFileInput}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? [])
                if (files.length > 0) attachments.addFiles(files)
                e.target.value = '' // 复位，允许再次选择同一个文件
              }}
            />
          </div>
        </ChatDropZone>
      )}

      {/* 群聊窗口（微信式：群名头部 + 成员数 + 消息流 TeamChat；「群管理」折叠展开成员/会议/拉人/删除） */}
      {selectedTeam !== null && (
        <aside className={styles.chatPanel}>
          <div className={styles.chatHead}>
            <span className={styles.chatAvatar} aria-hidden="true">👥</span>
            <span className={styles.chatTitle}>
              {selectedTeam.name}
              <span className={styles.chatSubOn}>群聊 · {selectedTeam.members.length} 人</span>
            </span>
            <button
              className={styles.chatClose}
              type="button"
              aria-label="关闭群聊"
              onClick={() => setSelectedTeamId(null)}
            >
              ×
            </button>
          </div>
          <div className={styles.chatSession}>
            <span className={styles.chatHint}>
              {selectedTeam.lead !== null ? `Lead：${selectedTeam.lead.name}` : '未设置 Lead'}
            </span>
          </div>
          {teamError !== null && <div className={styles.chatError}>{teamError}</div>}
          {/* 聊天窗口主体：团队聊天室（共享组件，消息落 SQLite；员工侧拉取参与归 S19+） */}
          <div className={styles.teamChatBox}>
            <TeamChat
              teamId={selectedTeam.id}
              sender={{ kind: 'human', id: 'user:local', name: '我' }}
              transport={teamChatTransport}
            />
          </div>
          <button
            type="button"
            className={showTeamMgmt ? `${styles.chatManageBtn} ${styles.chatManageBtnOn}` : styles.chatManageBtn}
            onClick={() => setShowTeamMgmt((v) => !v)}
          >
            {showTeamMgmt ? '收起群管理' : `群管理 · 成员 ${selectedTeam.members.length} · 会议室`}
          </button>
          {showTeamMgmt && (
            <div className={styles.teamBody}>
              {/* S20 会议室（共享组件：多轮讨论 + 真人发言 + 推进轮次 + 收会纪要；员工发言由执行方回写） */}
              <div className={styles.teamSectionTitle}>会议室</div>
              <div className={styles.teamChatBox}>
                {meetings !== null && meetings.length > 0 && (
                  <div className={styles.meetingPicker}>
                    <span className={styles.meetingPickerLabel}>会议</span>
                    <select
                      className={styles.meetingPickerSelect}
                      value={meetingId ?? ''}
                      onChange={(e) => setMeetingId(e.target.value === '' ? null : e.target.value)}
                    >
                      {meetings.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.title}（{m.status === 'open' ? `进行中·第${m.round}轮` : '已结束'}）
                        </option>
                      ))}
                      <option value="">发起新会议…</option>
                    </select>
                  </div>
                )}
                <MeetingRoom
                  teamId={selectedTeam.id}
                  human={{ id: 'user:local', name: '我' }}
                  transport={meetingTransport}
                  meetingId={meetingId}
                />
              </div>
              <div className={styles.teamSectionTitle}>成员（{selectedTeam.members.length}）</div>
              {selectedTeam.members.length === 0 ? (
                <div className={styles.chatHint}>暂无成员，拉人进组后成员可参与讨论/会议。</div>
              ) : (
                <ul className={styles.teamMembers}>
                  {selectedTeam.members.map((m) => (
                    <li key={`${m.kind}:${m.id}`} className={styles.teamMember}>
                      <span className={styles.teamMemberName}>
                        {m.name}
                        <span className={m.kind === 'employee' ? styles.badgeActive : styles.badgeHuman}>
                          {m.kind === 'employee' ? '员工' : '真人'}
                        </span>
                      </span>
                      <span className={styles.teamMemberRole}>{m.role ?? '（无角色名）'}</span>
                      <button
                        className={styles.teamRemoveMember}
                        type="button"
                        disabled={teamBusy}
                        onClick={() => void removeMember(selectedTeam.id, m.kind, m.id)}
                      >
                        移出
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div className={styles.teamSectionTitle}>拉人进组</div>            <div className={styles.teamAdd}>
                <select
                  className={styles.teamAddSelect}
                  value={addKind}
                  onChange={(e) => setAddKind(e.target.value as 'employee' | 'human')}
                >
                  <option value="employee">数字员工</option>
                  <option value="human">真人（userId）</option>
                </select>
                {addKind === 'employee' ? (
                  <select
                    className={styles.teamAddSelect}
                    value={addEmployeeId}
                    onChange={(e) => setAddEmployeeId(e.target.value)}
                  >
                    <option value="">选择员工…</option>
                    {employees
                      .filter((e) => !selectedTeam.members.some((m) => m.kind === 'employee' && m.id === e.id))
                      .map((e) => (
                        <option key={e.id} value={e.id}>{e.name}（{e.id}）</option>
                      ))}
                  </select>
                ) : (
                  <input
                    className={styles.teamAddInput}
                    value={addUserId}
                    placeholder="真人 userId（通讯录解析随 S23）"
                    onChange={(e) => setAddUserId(e.target.value)}
                  />
                )}
                <input
                  className={styles.teamAddInput}
                  value={addRole}
                  placeholder="团队内角色名（可选）"
                  onChange={(e) => setAddRole(e.target.value)}
                />
                <button
                  className={styles.chatSend}
                  type="button"
                  disabled={
                    teamBusy ||
                    (addKind === 'employee' && addEmployeeId === '') ||
                    (addKind === 'human' && addUserId.trim() === '')
                  }
                  onClick={() => void addMember(selectedTeam.id)}
                >
                  加入
                </button>
              </div>

            <div className={styles.teamSectionTitle}>IM 绑定（S25）</div>
            <ImBindingPanel rpc={rpc} targetKind="team" targetId={selectedTeam.id} targetName={selectedTeam.name} />

            <div className={styles.teamSectionTitle}>任务板（{tasks === null ? '…' : tasks.length}）</div>
            {taskError !== null && <div className={styles.chatError}>{taskError}</div>}
            {/* S15：从目标生成任务（解析 → 串行子任务 DAG） */}
            <div className={styles.teamAdd}>
              <input
                className={styles.teamAddInput}
                value={planGoal}
                placeholder="目标（如：1. 准备物料\n2. 预约门店\n3. 现场推广）"
                onChange={(e) => setPlanGoal(e.target.value)}
              />
              <select className={styles.teamAddSelect} value={planAssign} onChange={(e) => setPlanAssign(e.target.value)}>
                <option value="">全部待认领</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>{e.name}</option>
                ))}
              </select>
              <button className={styles.chatSend} type="button" disabled={planBusy || planGoal.trim() === ''} onClick={() => void planTasks()}>
                规划任务
              </button>
            </div>
            {planNotice !== null && <div className={styles.chatHint}>{planNotice}</div>}
            {dispatchNotice !== null && <div className={styles.chatHint}>{dispatchNotice}</div>}
            {tasks !== null && tasks.length === 0 && <div className={styles.chatHint}>暂无任务，新建或从目标规划后员工可认领执行。</div>}
            <ul className={styles.teamMembers}>
              {tasks?.map((t) => (
                <li key={t.id} className={styles.teamMember}>
                  <span className={styles.teamMemberName}>
                    {t.title}
                    <span
                      className={
                        t.status === 'pending' ? styles.badgeDisabled : t.status === 'in_progress' ? styles.badgeActive : styles.badgeTaskDone
                      }
                    >
                      {t.status === 'pending' ? '待认领' : t.status === 'in_progress' ? '进行中' : '已完成'}
                    </span>
                  </span>
                  <span className={styles.teamMemberRole}>
                    {t.ownerId !== null ? `负责：${employeeName(t.ownerId)}` : '未分配'}
                    {t.checkpoint !== null ? ` · 进度：${t.checkpoint.note}` : ''}
                    {t.lastError !== null ? ` · 失败：${t.lastError}（重试 ${t.retryCount}）` : t.retryCount > 0 ? ` · 曾失败 ${t.retryCount} 次` : ''}
                    {t.blockedBy.length > 0 ? ` · 依赖 ${t.blockedBy.length}` : ''}
                    {' · rev '}
                    {t.revision}
                  </span>
                  {t.status === 'in_progress' && (
                    <>
                      <input
                        className={styles.teamAddInput}
                        value={progressNote[t.id] ?? ''}
                        placeholder="记录进度（断点续跑）"
                        onChange={(e) => setProgressNote((prev) => ({ ...prev, [t.id]: e.target.value }))}
                      />
                      <button
                        className={styles.chatSend}
                        type="button"
                        disabled={taskBusy || (progressNote[t.id] ?? '').trim() === ''}
                        onClick={() =>
                          void actTask(() =>
                            rpc.taskProgress(t.id, t.revision, {
                              checkpoint: { note: progressNote[t.id]!.trim(), at: Date.now() },
                            }),
                          )
                        }
                      >
                        记录
                      </button>
                    </>
                  )}
                  {t.status === 'pending' && (
                    <>
                      <select
                        className={styles.teamAddSelect}
                        value={claimFor[t.id] ?? ''}
                        onChange={(e) => setClaimFor((prev) => ({ ...prev, [t.id]: e.target.value }))}
                      >
                        <option value="">认领给…</option>
                        {employees.map((e) => (
                          <option key={e.id} value={e.id}>{e.name}</option>
                        ))}
                      </select>
                      <button
                        className={styles.chatSend}
                        type="button"
                        disabled={taskBusy || (claimFor[t.id] ?? '') === ''}
                        onClick={() => void actTask(() => rpc.taskClaim(t.id, t.revision, claimFor[t.id]!))}
                      >
                        认领
                      </button>
                      <select
                        className={styles.teamAddSelect}
                        value={dispatchFor[t.id] ?? ''}
                        onChange={(e) => setDispatchFor((prev) => ({ ...prev, [t.id]: e.target.value }))}
                      >
                        <option value="">派发给…</option>
                        {employees.map((e) => (
                          <option key={e.id} value={e.id}>{e.name}</option>
                        ))}
                      </select>
                      <button
                        className={styles.chatSend}
                        type="button"
                        disabled={taskBusy || (dispatchFor[t.id] ?? '') === ''}
                        onClick={() => void dispatchTask(t.id, dispatchFor[t.id]!)}
                      >
                        派发
                      </button>
                    </>
                  )}
                  {t.status === 'in_progress' && (
                    <>
                      <button className={styles.chatSend} type="button" disabled={taskBusy} onClick={() => void actTask(() => rpc.taskComplete(t.id, t.revision))}>
                        完成
                      </button>
                      <button className={styles.teamRemoveMember} type="button" disabled={taskBusy} onClick={() => void actTask(() => rpc.taskRelease(t.id, t.revision))}>
                        释放
                      </button>
                    </>
                  )}
                  <button className={styles.teamRemoveMember} type="button" disabled={taskBusy} onClick={() => void actTask(() => rpc.taskRemove(t.id))}>
                    删除
                  </button>
                </li>
              ))}
            </ul>
            <div className={styles.teamAdd}>
              <input
                className={styles.teamAddInput}
                value={taskTitle}
                placeholder="新任务标题"
                onChange={(e) => setTaskTitle(e.target.value)}
              />
              <select className={styles.teamAddSelect} value={taskOwner} onChange={(e) => setTaskOwner(e.target.value)}>
                <option value="">不指定 owner（待认领）</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>{e.name}</option>
                ))}
              </select>
              <button
                className={styles.chatSend}
                type="button"
                disabled={taskBusy || taskTitle.trim() === ''}
                onClick={() => void createTask()}
              >
                新建
              </button>
            </div>

            <div className={styles.teamDanger}>
              <button
                className={styles.teamDelete}
                type="button"
                disabled={teamBusy}
                onClick={() => void deleteTeam(selectedTeam.id)}
              >
                删除团队（名字永久不复用）
              </button>
            </div>
            </div>
          )}
        </aside>
      )}

      {/* S25 员工 IM 绑定弹窗（微信/QQ 私聊 → 员工；绑定关系落 dasep_im_binding） */}
      {bindingEmpId !== null && (() => {
        const emp = employees?.find((e) => e.id === bindingEmpId)
        return (
          <div className={styles.dialogOverlay} role="presentation">
            <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="IM 绑定">
              <div className={styles.dialogTitle}>
                IM 绑定 · {emp?.name ?? bindingEmpId}
                <span
                  className={styles.action}
                  role="button"
                  tabIndex={0}
                  aria-label="关闭"
                  onClick={() => setBindingEmpId(null)}
                  onKeyDown={(e) => { if (e.key === 'Enter') setBindingEmpId(null) }}
                >
                  ✕
                </span>
              </div>
              <ImBindingPanel rpc={rpc} targetKind="employee" targetId={bindingEmpId} targetName={emp?.name ?? bindingEmpId} />
            </div>
          </div>
        )
      })()}

      {/* S24 审计报告页面（右侧区域视图；任务 tab「审计报告」/ 主区「审计报表」入口） */}
      {auditOpen && (
        <aside className={styles.chatPanel}>
          <div className={styles.chatHead}>
            <span className={styles.chatAvatar} aria-hidden="true">📋</span>
            <span className={styles.chatTitle}>审计报告</span>
            <button
              className={styles.chatClose}
              type="button"
              aria-label="关闭审计报告"
              onClick={() => setAuditOpen(false)}
            >
              ×
            </button>
          </div>
          <div className={styles.chatSession}>
            <span className={styles.chatHint}>员工动作双记 employeeId + 发起人 userId · 只记元信息</span>
          </div>
          <div className={styles.auditFilters}>
            <label className={styles.dialogLabel}>
              员工维度
              <select
                className={styles.dialogInput}
                value={auditEmp}
                onChange={(e) => setAuditEmp(e.target.value)}
              >
                <option value="">全部（含真人动作）</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>{e.name}（{e.id}）</option>
                ))}
              </select>
            </label>
            <label className={styles.dialogLabel}>
              动作
              <select
                className={styles.dialogInput}
                value={auditAction}
                onChange={(e) => setAuditAction(e.target.value)}
              >
                <option value="">全部动作</option>
                {['chat/send', 'mailbox/send', 'task/create', 'task/claim', 'task/complete', 'task/progress', 'task/dispatch', 'teamChat/send', 'meeting/create', 'meeting/respond', 'meeting/vote', 'meeting/round', 'meeting/close', 'interrupt', 'resume', 'approval/respond'].map((a) => (
                  <option key={a} value={a}>{a}</option>
                ))}
              </select>
            </label>
            <button
              className={styles.chatSend}
              type="button"
              disabled={auditBusy}
              onClick={() => { setAuditRows(null); setAuditBefore(null); void loadAudit(null) }}
            >
              查询
            </button>
          </div>
          {auditError !== null && <div className={styles.chatError}>{auditError}</div>}
          <div className={styles.auditList}>
            {auditRows === null ? (
              <div className={styles.chatHint}>加载中…</div>
            ) : auditRows.length === 0 ? (
              <div className={styles.chatHint}>无审计记录。</div>
            ) : (
              auditRows.map((r) => (
                <div key={r.id} className={styles.auditRow}>
                  <span className={styles.auditTime}>{new Date(r.created_at).toLocaleString()}</span>
                  <span className={styles.auditAction}>{r.action}</span>
                  <span className={styles.auditTarget}>{r.target ?? '—'}</span>
                  <span className={styles.auditActor}>
                    {r.actorKind === 'employee' ? `员工 ${r.employeeId}` : '真人'}
                  </span>
                  <span className={styles.auditUser}>{r.userId}</span>
                </div>
              ))
            )}
          </div>
          {auditRows !== null && auditRows.length > 0 && (
            <button
              className={styles.chatRebuild}
              type="button"
              disabled={auditBusy || auditBefore === null}
              onClick={() => void loadAudit(auditBefore)}
            >
              加载更早
            </button>
          )}
        </aside>
      )}

      {/* 单聊工具条：修改员工运行设置（模型 / 权限 / 工作空间） */}
      {empSetting !== null && (
        <div className={styles.dialogOverlay} role="presentation">
          <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="修改员工设置">
            <div className={styles.dialogTitle}>
              <span className={styles.dlgDot} />
              <span className={styles.dlgTitleText}>
                {empSetting.field === 'model' ? '修改模型' : empSetting.field === 'sandbox' ? '修改权限（Sandbox）' : '修改工作空间（Memory Scope）'}
              </span>
              <button
                className={styles.dlgClose}
                type="button"
                aria-label="关闭"
                onClick={() => setEmpSetting(null)}
              >
                ✕
              </button>
            </div>
            <label className={styles.dialogLabel}>
              {empSetting.field === 'model' ? '模型（留空 = 默认，跟随全局设置）'
                : empSetting.field === 'sandbox' ? '权限模式（创建员工时已默认，可改）'
                : 'Memory Scope（创建员工时已默认，可改；空 = 不限定）'}
              {empSetting.field === 'model' ? (
                <select
                  className={styles.dialogInput}
                  value={empSettingVal}
                  onChange={(e) => setEmpSettingVal(e.target.value)}
                >
                  <option value="">默认（跟随设置）</option>
                  {modelOptions.map((o) => (
                    <option key={o.key} value={o.key}>{o.label}</option>
                  ))}
                </select>
              ) : empSetting.field === 'sandbox' ? (
                <select
                  className={styles.dialogInput}
                  value={empSettingVal}
                  onChange={(e) => setEmpSettingVal(e.target.value)}
                >
                  <option value="workspace-write">workspace-write（可写工作目录）</option>
                  <option value="read-only">read-only（只读）</option>
                  <option value="none">none（无权限）</option>
                </select>
              ) : (
                <input
                  className={styles.dialogInput}
                  value={empSettingVal}
                  placeholder="如：team-marketing（可留空）"
                  onChange={(e) => setEmpSettingVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void saveEmpSetting()
                  }}
                />
              )}
            </label>
            {empSettingError !== null && <div className={styles.chatError}>{empSettingError}</div>}
            <div className={styles.dialogActions}>
              <button className={styles.btnGhost} type="button" disabled={empSettingBusy} onClick={() => setEmpSetting(null)}>
                取消
              </button>
              <button className={styles.btnPrimary} type="button" disabled={empSettingBusy} onClick={() => void saveEmpSetting()}>
                {empSettingBusy ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* S23 团队构建器：员工创建/编辑向导（2 步：基本信息 / Skill·能力·运行参数；固定大窗） */}
      {wizardOpen && (
        <div className={styles.dialogOverlay} role="presentation">
          <div className={styles.dialogWizard} role="dialog" aria-modal="true" aria-label={wizardEdit === null ? '新建数字员工' : '编辑数字员工'}>
            <div className={styles.dialogTitle}>
              <span className={styles.dlgDot} />
              <span className={styles.dlgTitleText}>{wizardEdit === null ? '新建数字员工' : `编辑 · ${wizardEdit.name}`}</span>
              <span className={styles.wizardStepHint}>
                {wizardStep + 1}/{WIZARD_STEPS.length} · {WIZARD_STEPS[wizardStep]}
              </span>
              <button
                type="button"
                className={styles.dlgClose}
                aria-label="关闭"
                onClick={() => setWizardOpen(false)}
              >
                ✕
              </button>
            </div>

            {wizardStep === 0 && (
              <>
                <label className={styles.dialogLabel}>
                  名称（必填；团队/员工共用命名空间，删除后不复用）
                  <input className={styles.dialogInput} value={wName} placeholder="如：线下推广专员" onChange={(e) => setWName(e.target.value)} />
                </label>
                <label className={styles.dialogLabel}>
                  角色描述
                  <input className={styles.dialogInput} value={wRole} placeholder="如：负责线下活动落地、地推物料、门店对接" onChange={(e) => setWRole(e.target.value)} />
                </label>
                <label className={styles.dialogLabel}>
                  Persona（人设提示词，装配进员工会话）
                  <textarea
                    className={styles.wizardTextarea}
                    value={wPersona}
                    placeholder="你是市场团队里的线下推广专员，擅长把线上方案翻译成可落地的线下动作……"
                    onChange={(e) => setWPersona(e.target.value)}
                  />
                </label>
                <label className={styles.dialogLabel}>
                  状态
                  <select className={styles.dialogInput} value={wStatus} onChange={(e) => setWStatus(e.target.value as 'active' | 'disabled')}>
                    <option value="active">在线（可被注入/派单/开会）</option>
                    <option value="disabled">停用（不再参与执行，chatOpen 拒绝）</option>
                  </select>
                </label>
                {wizardEdit !== null && (
                  <div className={styles.wizardMeta}>
                    <div className={styles.wizardMetaRow}><span className={styles.wizardMetaLabel}>ID</span><span className={styles.wizardMetaValue}>{wizardEdit.id}</span></div>
                    <div className={styles.wizardMetaRow}><span className={styles.wizardMetaLabel}>创建时间</span><span className={styles.wizardMetaValue}>{new Date(wizardEdit.createdAt).toLocaleString()}</span></div>
                    <div className={styles.wizardMetaRow}><span className={styles.wizardMetaLabel}>所属团队</span><span className={styles.wizardMetaValue}>{(employeeTeamMap.get(wizardEdit.id) ?? []).join('、') || '未入组'}</span></div>
                    <div className={styles.wizardMetaRow}><span className={styles.wizardMetaLabel}>Skill</span><span className={styles.wizardMetaValue}>{wizardEdit.skills.length > 0 ? wizardEdit.skills.join('、') : '（无）'}</span></div>
                  </div>
                )}
                {/* Skill / 能力白名单：多选下拉（dasep-component 共享组件），随基本信息一页填完 */}
                <div className={styles.wizardSectionTitle}>Skill（勾选「Skill 市场」已安装项；未安装/未启用的引用会被服务端硬拒）</div>
                {skills.length === 0 ? (
                  <div className={styles.chatHint}>暂无已安装 Skill——先到 Skill 市场安装（选空可继续）。</div>
                ) : (
                  <MultiSelectDropdown
                    options={skills.map((s) => ({ value: s.name }))}
                    value={wSkills}
                    onChange={setWSkills}
                    placeholder="点选已安装 Skill…"
                  />
                )}
                <div className={styles.wizardSectionTitle}>能力白名单（工具名；装配时与权限矩阵二次交集，只收窄不放宽）</div>
                <MultiSelectDropdown
                  options={COMMON_CAPS.map((c) => ({ value: c }))}
                  value={wCaps}
                  onChange={setWCaps}
                  placeholder="点选常用能力，或输入自定义工具名…"
                  allowCustom
                />
              </>
            )}

            {wizardStep === 1 && (
              <div className={styles.wizardSection}>
                <div className={styles.wizardSectionTitle}>模型与运行参数</div>
                <label className={styles.dialogLabel}>
                  模型（空 = 默认，跟随「模型与智能 · 个人自定义模型」）
                  <select className={styles.dialogInput} value={wModel} onChange={(e) => setWModel(e.target.value)}>
                    <option value="">默认（跟随设置）</option>
                    {modelOptions.map((o) => (
                      <option key={o.key} value={o.key}>{o.label}</option>
                    ))}
                  </select>
                </label>
                <label className={styles.dialogLabel}>
                  Credential Scope（引用凭据 scope，最小权限）
                  <input className={styles.dialogInput} value={wCredential} placeholder="如：marketing-creds（可空）" onChange={(e) => setWCredential(e.target.value)} />
                </label>
                <label className={styles.dialogLabel}>
                  Sandbox 模式
                  <select className={styles.dialogInput} value={wSandbox} onChange={(e) => setWSandbox(e.target.value)}>
                    <option value="workspace-write">workspace-write</option>
                    <option value="read-only">read-only</option>
                    <option value="none">none</option>
                  </select>
                </label>
                <label className={styles.dialogLabel}>
                  Memory Scope
                  <input className={styles.dialogInput} value={wMemory} placeholder="如：team-marketing（可空）" onChange={(e) => setWMemory(e.target.value)} />
                </label>
                <label className={styles.dialogLabel}>
                  Context 模式
                  <select className={styles.dialogInput} value={wContext} onChange={(e) => setWContext(e.target.value)}>
                    <option value="fresh">fresh</option>
                    <option value="windowed">windowed</option>
                    <option value="full">full</option>
                  </select>
                </label>
              </div>
            )}

            {wizardError !== null && <div className={styles.chatError}>{wizardError}</div>}
            <div className={styles.dialogActions}>
              {wizardStep > 0 && (
                <button
                  className={styles.btnGhost}
                  type="button"
                  disabled={wizardBusy}
                  onClick={() => setWizardStep(wizardStep - 1)}
                >
                  上一步
                </button>
              )}
              {wizardStep < WIZARD_STEPS.length - 1 ? (
                <button
                  className={styles.btnPrimary}
                  type="button"
                  disabled={wizardStep === 0 && wName.trim() === ''}
                  onClick={() => setWizardStep(wizardStep + 1)}
                >
                  下一步
                </button>
              ) : (
                <button
                  className={styles.btnPrimary}
                  type="button"
                  disabled={wizardBusy}
                  onClick={() => void saveWizard(false)}
                >
                  保存
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 新建团队对话框（S9） */}
      {teamDialogOpen && (
        <div className={styles.dialogOverlay} role="presentation">
          <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="新建团队">
            <div className={styles.dialogTitle}>新建团队</div>
            <label className={styles.dialogLabel}>
              团队名称
              <input
                className={styles.dialogInput}
                value={teamName}
                placeholder="如：市场团队"
                onChange={(e) => setTeamName(e.target.value)}
              />
            </label>
            <label className={styles.dialogLabel}>
              Lead（协调者，可选）
              <select
                className={styles.dialogInput}
                value={teamLead}
                onChange={(e) => setTeamLead(e.target.value)}
              >
                <option value="">不设 Lead</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>{e.name}（{e.id}）</option>
                ))}
              </select>
            </label>
            <label className={styles.dialogLabel}>
              S24 配额（JSON，可空 = 不限制）
              <input
                className={styles.dialogInput}
                value={teamQuota}
                placeholder='{"maxMembers":5,"maxTasks":10,"maxMeetings":20}'
                onChange={(e) => setTeamQuota(e.target.value)}
              />
            </label>
            {teamError !== null && <div className={styles.chatError}>{teamError}</div>}
            <div className={styles.dialogActions}>
              <button
                className={styles.chatRebuild}
                type="button"
                disabled={teamBusy}
                onClick={() => { setTeamDialogOpen(false); setTeamError(null) }}
              >
                取消
              </button>
              <button
                className={styles.chatSend}
                type="button"
                disabled={teamBusy || teamName.trim() === ''}
                onClick={() => void createTeam()}
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 发消息对话框（S12 员工间消息：mailbox 转发路由） */}
      {msgDialogFor !== null && (
        <div className={styles.dialogOverlay} role="presentation">
          <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="发消息给员工">
            <div className={styles.dialogTitle}>
              发消息 · {employees?.find((e) => e.id === msgDialogFor)?.name ?? msgDialogFor}
            </div>
            <label className={styles.dialogLabel}>
              发送人（以谁的名义）
              <select
                className={styles.dialogInput}
                value={msgFrom}
                onChange={(e) => setMsgFrom(e.target.value)}
              >
                {(employees ?? [])
                  .filter((e) => e.id !== msgDialogFor && e.status === 'active')
                  .map((e) => (
                    <option key={e.id} value={e.id}>{e.name}（{e.id}）</option>
                  ))}
              </select>
            </label>
            <label className={styles.dialogLabel}>
              消息内容
              <textarea
                className={styles.dialogInput}
                rows={4}
                value={msgText}
                placeholder="经 mailbox 转发，收件员工会话将收到 [同事消息·发送人] 前缀的消息"
                onChange={(e) => setMsgText(e.target.value)}
              />
            </label>
            {msgResult !== null && <div className={msgResult.startsWith('发送失败') ? styles.chatError : styles.chatSent}>{msgResult}</div>}
            <div className={styles.dialogActions}>
              <button
                className={styles.chatRebuild}
                type="button"
                disabled={msgBusy}
                onClick={() => setMsgDialogFor(null)}
              >
                取消
              </button>
              <button
                className={styles.chatSend}
                type="button"
                disabled={msgBusy || msgFrom === '' || msgText.trim() === ''}
                onClick={() => void sendEmployeeMsg()}
              >
                发送
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 重命名对话框（自动化创建弹层风格） */}
      {renameFor !== null && (
        <div className={styles.dialogOverlay} role="presentation">
          <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="重命名数字员工">
            <div className={styles.dialogTitle}>
              <span className={styles.dlgDot} />
              <span className={styles.dlgTitleText}>重命名 · {renameFor.name}</span>
              <button
                type="button"
                className={styles.dlgClose}
                aria-label="关闭"
                onClick={() => setRenameFor(null)}
              >
                ✕
              </button>
            </div>
            <label className={styles.dialogLabel}>
              新名称（团队/员工共用命名空间，删除后不复用）
              <input
                className={styles.dialogInput}
                value={renameName}
                placeholder="如：线下推广专员"
                autoFocus
                onChange={(e) => setRenameName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void saveRename() }}
              />
            </label>
            {renameError !== null && <div className={styles.chatError}>{renameError}</div>}
            <div className={styles.dialogActions}>
              <button
                className={styles.btnGhost}
                type="button"
                disabled={renameBusy}
                onClick={() => setRenameFor(null)}
              >
                取消
              </button>
              <button
                className={styles.btnPrimary}
                type="button"
                disabled={renameBusy || renameName.trim() === ''}
                onClick={() => void saveRename()}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 删除员工二次确认（壳 ConfirmDialog 风格） */}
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
