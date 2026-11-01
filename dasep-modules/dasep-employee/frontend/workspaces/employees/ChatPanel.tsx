/**
 * 单聊窗口（微信式：头像+名字 头部 / 消息气泡流 / 底部输入框）—— 从 Employees.tsx 拆出的独立组件。
 *
 * S8 冷恢复闭环：「单聊」→ chatOpen 幂等（复用可继续会话或新建）→ 发送 → 流式收到回复。
 *
 * **P0：会话流水正式接通。** 原先此处只有一个本地 `chatHistory` state 记录「已发送」的消息，
 * DSH 侧回复拿不到（旧注释直接写明「DSH 侧回复暂无法经 RPC 拉取」）—— 也就是「发了看不到回复」。现在改为：
 *  1. 挂载即 `rpc.chatOpen(employeeId)`：唯一的会话创建入口（后端负责幂等 open、写员工↔会话映射、
 *     员工模型装配；前端绝不自己 createSession —— 那会造出不在映射表里的孤儿会话）；
 *  2. 拿真实 `sessionId` 交给 `useChatSession`：follow `session/follow` 实时流拿到 assistant 流式输出，
 *     `session/page` 翻页拿更早历史，`session/prompt` 提交 —— 与壳 Chat 页**同一条链路**；
 *  3. 渲染交给模块内自研的 `EmployeeChatMessages`（微信式：左侧头像+名字、悬浮显隐内联按钮、
 *     「思考执行中…」瞬态）—— **不再复用壳 ChatHistory**，因为壳 ChatHistory 与「新建任务」共用，
 *     改它会波及新建任务；模块内自研组件只被数字员工侧引用，零波及。
 *
 * **P1：会话模型 =「永续主线 + 显式分叉」。**
 * 默认**接着聊**（同一条主线会话，人格/记忆连贯）；只有用户显式点「＋新建」才**归档旧会话、开一条新主线**。
 * 归档的会话不删，头部选择器可切回去查阅（只读）。
 *   - `chatOpen` 给我的那条 = **当前主线**（active），可收发；
 *   - `sessionList` 拉全部会话（含 closed），选择器按最近活跃倒序；
 *   - 选中某条历史 → `viewSessionId` 指向它，此时**只是查阅**：老的 DSH 会话仍能被 follow，
 *     所以历史能完整回放，但输入区禁用（归档会话继续投喂会把「主线」语义搞崩，也不该复活旧会话）。
 *
 * **为什么不再走 `rpc.chatSend`**：两条路最终同一个 `session/prompt`，但 `chatSend` 只回一张受理回执，
 * 回复必须靠 follow 流才看得见；`useChatSession.submit` 把「提交 + 乐观气泡 + 流订阅 + 超时重试 +
 * 并发闸门」打包好了。persona / 能力白名单是 **host 装配插件**在该会话装配链上注入的，与谁提交无关，
 * 换成直发没有语义损失。
 *
 * 自持状态：会话 open 结果、会话清单、当前查阅对象、输入草稿、打开/发送错误提示、待发送附件、链路视图切换。
 * 挂载即 chatOpen（父级以 employeeId 为 key 渲染，切换员工 = 重挂载 = 重新开会话）；
 * 附件暂存桶走全局 draftAttachments store（按员工 id 分桶）。
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import {
  // 附件通路（与壳 Chat 页同源）：拖拽容器 + 待发送横条 + 暂存/上传动作
  ChatDropZone,
  ComposerAttachments,
  useChatAttachments,
  composeFileRefs,
  // 模型调用链 / 会话流水：与「新建任务聊天窗口」同一套 hook（数据口径一致），
  // 但消息呈现改用模块内自研的 EmployeeChatMessages（微信式，避免改动共享 ChatHistory 波及新建任务）。
  useModelChainEnabled,
  useChatSession,
  ChainLog,
  ICONS,
  // 单聊 MCP-UI：复用任务对话页同款「事件投影 → AI 消息挂表单」逻辑
  useChatProjection,
  getMockUiForTool,
  // 任务列表卡片模板（Lead 拆完任务后在聊天流里渲染成表格，2026-10-31）
  buildTaskPlanHtml,
} from '@dasep-ai/component'
import type { MockUiDefinition, TaskPlanCardTask } from '@dasep-ai/component'
import { encodeQuotes, type QuoteRef } from '@dasep-ai/common'
import type { EmployeeDetail, EmployeeSession } from '@domain/index'
import type { EmployeeChatOpenResult, TeamTaskWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import { ChatComposer } from './ChatComposer'
import TaskListPanel from './TaskListPanel'
import NewSessionDialog from './NewSessionDialog'
import { avatarById, employeeAvatar } from './market/employeeAvatars'
import { buildMockEmployeeChat } from '../../data/mock-chat-history'
import type { QuoteJumpRequest } from './EmployeeChatMessages'
import styles from './employees.module.scss'

/** 最多同时携带 6 条引用（与新建任务 Chat 页同口径，超出截断）。 */
const MAX_QUOTES = 6

/**
 * Lead 批量派发任务用的协作工具名（与 `TASK_PLAN_TOOL_NAME` 同值）。
 * 用字面量而不是 import 常量：这里只做「该不该挂任务卡片」的判断，少一条跨包值导入就少一处
 * `keepExportsAtRuntime` 依赖（那条铁律的成本已经踩过）。
 */
const TASK_PLAN_TOOL = 'task_assign'

/**
 * 从 `task_assign` 的返回正文里抠出任务 id。
 *
 * 工具回执逐条形如 `- 标题 → 张三（taskId 3f2a… ）`，**失败项不写 id**，
 * 所以这串 id 恰好就是「这次真派成了什么」——卡片只认它，不猜。
 * 正则带 g，复用前必须把 lastIndex 归零（否则第二次调用会从上次位置继续扫）。
 */
const TASK_ID_IN_RESULT = /taskId\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi

function extractAssignedTaskIds(resultText: string): string[] {
  if (resultText === '') return []
  const out: string[] = []
  TASK_ID_IN_RESULT.lastIndex = 0
  for (let m = TASK_ID_IN_RESULT.exec(resultText); m !== null; m = TASK_ID_IN_RESULT.exec(resultText)) {
    const id = m[1]
    if (id !== undefined && !out.includes(id)) out.push(id)
  }
  return out
}

/** 两张「seq → html」表内容是否全等（全等就复用旧 Map，避免 iframe 每 10s 重写一次）。 */
function sameHtmlMap(a: Map<number, string>, b: Map<number, string>): boolean {
  if (a.size !== b.size) return false
  for (const [k, v] of b) if (a.get(k) !== v) return false
  return true
}

/** 引用条里显示的摘录：压成一行（换行/多空格折叠），超长交给 CSS 省略。 */
function quotePreview(q: QuoteRef): string {
  return q.text.replace(/\s+/g, ' ').trim()
}

/** 引用去重 key（同一引用重复点「引用回复」不叠加）。 */
function quoteKeyOf(q: QuoteRef): string {
  return q.from === 'external'
    ? `e|${q.sourceLabel ?? ''}|${q.text}`
    : `h|${q.seq ?? q.messageId ?? ''}`
}

/**
 * 「会话已归档重开」提示的已读标记（2026-10-31）。
 *
 * 后端把重构信息落了库（`dasep_employee_session.rebuild_info`），所以**每次打开**都会带
 * `rebuilt`；不记住「已看过」就会每次进对话都弹一遍。纯展示偏好 → localStorage，
 * 只留最近 30 条，避免无限增长（同「置顶」的处理口径）。
 */
const REBUILD_SEEN_KEY = 'dasep.employee-workspace.rebuild-seen'
const REBUILD_SEEN_MAX = 30

function readRebuildSeen(): Set<string> {
  try {
    const raw = window.localStorage.getItem(REBUILD_SEEN_KEY)
    if (raw === null) return new Set()
    const arr: unknown = JSON.parse(raw)
    if (!Array.isArray(arr)) return new Set()
    return new Set(arr.filter((x): x is string => typeof x === 'string'))
  } catch {
    // 损坏/被禁用（隐私模式）→ 当作没看过；不影响会话本身。
    return new Set()
  }
}

function markRebuildSeen(sessionId: string): Set<string> {
  const next = readRebuildSeen()
  next.add(sessionId)
  const trimmed = Array.from(next).slice(-REBUILD_SEEN_MAX)
  try {
    window.localStorage.setItem(REBUILD_SEEN_KEY, JSON.stringify(trimmed))
  } catch {
    // 存不进去也不阻断（当前这轮仍是「看过」，靠 state 生效）。
  }
  return new Set(trimmed)
}

/**
 * 消息流渲染层：数字员工专属的「微信式」消息组件（模块内自研，**新建任务不引用**）。
 * 单独成 chunk、首次进单聊才拉取 —— 与「面板全部懒加载」的口径一致。
 */
const EmployeeChatMessages = lazy(() => import('./EmployeeChatMessages'))

/** 会话条目标题：优先 dasep.db 的员工会话标题（隔离落地 userTitle），无标题回落「序号 + 时间戳」。 */
function sessionLabel(s: EmployeeSession, index: number): string {
  const t = s.userTitle?.trim()
  if (t !== undefined && t !== null && t !== '') return t
  const d = new Date(s.lastActiveAt || s.createdAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return `#${index + 1} · ${stamp}`
}

/** 会话条副标题：状态一目了然（进行中 / 已叫停 / 已归档只读）。 */
function sessionMeta(s: EmployeeSession): string {
  if (s.status === 'closed') return '已归档 · 只读'
  return s.interruptedAt !== null ? '已叫停' : '进行中'
}

export default function ChatPanel({ employeeId, employee, rpc, taskId, onClose, onRenameEmployee, mentionCandidates }: {
  employeeId: string
  /** 当前员工详情（头部展示名字/在线状态；查不到时降级显示 id）。 */
  employee: EmployeeDetail | null
  rpc: EmployeeRpc
  /** S37：任务会话模式（每任务一条独立会话，子键 = taskId）。不传 = 普通单聊主线。 */
  taskId?: string
  /** 任务模式下「返回」回调（关闭任务会话视图，回到任务板）。普通单聊不传。 */
  onClose?: () => void
  /** 头部名字旁「编辑笔」回调（父级弹重命名对话框）；不传则不渲染笔。 */
  onRenameEmployee?: () => void
  /**
   * 单聊输入框的「喊人」候选（2026-10-30）：全部数字员工（父级传入，已排除本人）。
   * 单聊里可以直接敲名字/昵称，不用打 `@` —— 打出前缀就弹层，选中即把名字整段补进输入框。
   */
  mentionCandidates?: ReadonlyArray<{ id: string; name: string; nickname?: string | null; role?: string | null }>
}) {
  /** chatOpen 结果（含真实 DSH sessionId）；null = 尚未就绪或打开失败。这是「当前主线」。 */
  const [chatSession, setChatSession] = useState<EmployeeChatOpenResult | null>(null)
  /**
   * 已经看过「会话已归档重开」提示的会话 id 集合（2026-10-31）。
   *
   * 后端把重构信息落库了，所以**每次打开**都会带 `rebuilt` —— 必须记住「用户按过知道了」，
   * 否则每次进对话都弹一遍。落 localStorage（纯展示偏好，不进 db；同「置顶」的做法），
   * 只留最近 30 个，避免无限增长。
   */
  const [rebuildSeen, setRebuildSeen] = useState<Set<string>>(() => readRebuildSeen())
  /** 会话打开阶段的错误（员工停用 / DSH 会话服务未装配等）；发送/流的错误由 hook 自己持有。 */
  const [chatError, setChatError] = useState<string | null>(null)
  /** P1：该员工的全部会话（含已归档），按最近活跃倒序 —— 选择器数据源。 */
  const [sessions, setSessions] = useState<EmployeeSession[]>([])
  /** P1：当前**查阅**的会话 id（null = 看主线）。归档会话可查阅但不可发。 */
  const [viewSessionId, setViewSessionId] = useState<string | null>(null)
  /** 选择器面板开合。 */
  const [menuOpen, setMenuOpen] = useState(false)
  /** 「新建会话」中的忙碌态（归档 + 重开两步，期间禁点）。 */
  const [forking, setForking] = useState(false)
  /**
   * 「新建会话」二次确认弹窗（2026-11-01）：新建会归档当前主线、上下文清零且不可逆，
   * 必须先把影响讲清楚再执行 —— 按钮只开这个弹窗，真正的动作在弹窗确认后走 `startNewSession`。
   */
  const [newSessionAsk, setNewSessionAsk] = useState(false)
  const [draft, setDraft] = useState('')
  /**
   * 待发送引用（2026-10-30，与「新建任务」Chat 页同一套做法）：
   * 点消息上的「引用回复」不是往输入框塞文本，而是把 `QuoteRef` 收集到这里，
   * 由 `ChatComposer` 的引用条**附着在输入盒上沿**显示（摘录 + ✕，点摘录可跳回原消息）；
   * 发送时才用 `encodeQuotes` 拼成 `<quote …>` 前缀 + 正文提交给 DSH。
   */
  const [quotes, setQuotes] = useState<QuoteRef[]>([])
  /** 引用条 → 原消息的定位请求（token 变一次触发一次滚动 + 高亮）。 */
  const [quoteJump, setQuoteJump] = useState<QuoteJumpRequest | null>(null)
  /**
   * 单聊输入框的「待发送附件」暂存桶（与壳 Chat 页同源的 store/composerDraft）。
   * 桶键 = 当前单聊的员工 id —— 窗口身份就是员工：切到另一个员工 → 换桶（不串窗）。
   * 和壳里一样**发送时才上传**：那时 chatOpen 已经把真实 sessionId 拿回来了。
   */
  const attachments = useChatAttachments(taskId ?? employeeId)

  /**
   * 模型调用链开关（设置 · 通用 · 模型调用链；真源 = config.yml 的 `modelChainEnabled`，
   * 由壳 main.tsx 启动时 initModelChain 读入 store，这里只订阅）。
   * 仅决定「推理链路 tab」显隐 —— **不再决定要不要 follow**（P0 之后消息流也吃这条流）。
   */
  const chainEnabled = useModelChainEnabled()
  /** 当前视图（开关关闭时恒按「对话」渲染）。 */
  const [view, setView] = useState<'chat' | 'chain'>('chat')

  /** P1：拉该员工的全部会话清单（含已归档）。清单失败不影响主流程：退化成「只有主线可选」。 */
  const reloadSessions = useCallback(() => {
    rpc.sessionList(employeeId)
      .then((list) => setSessions(list))
      .catch(() => setSessions([]))
  }, [employeeId, rpc])

  /**
   * 会话流水：follow 该会话的 DSH 事件流，增量投影出**消息列表 + 调用链 +流式尾帧**。
   *
   * ⚠️ 会话必须是 `chatOpen` / 会话清单里拿到的那些：这条映射是员工维度的锚点（存档、任务投递、审计都对它），
   * 让 hook 自己 createSession 会绕开映射。未拿到 sessionId 时传 null —— hook 停在 idle，不建流。
   */
  const followSessionId = viewSessionId ?? chatSession?.sessionId ?? null
  const chat = useChatSession(followSessionId, {
    // 发送前把暂存附件上传成 DSH content part（上传要用真实会话 id，由 hook 在提交时注入）
    attachmentParts: (sid) => attachments.serialize(sid),
    // 提交成功后清空暂存桶；失败则保留，用户可直接重试
    onAttachmentsConsumed: () => attachments.clear(),
  })

  /** 当前查阅的会话行（用于判断归档只读）。 */
  const viewingSession = sessions.find((s) => s.sessionId === followSessionId) ?? null
  /** 只读：正在看一条已归档的历史会话（不能往里发消息）。 */
  const readOnly = viewingSession !== null && viewingSession.status === 'closed'
  /**
   * 叫停（2026-10-31 调整）：顶栏「叫停/恢复」按钮移除，叫停入口挪进「任务列表」浮动面板
   * 每行的「⋮ → 叫停」（rpc.taskCancel：真打断该任务正在跑的轮次）。
   * 输入框上的停止按钮（chat.cancel）仍可打断当前流式回复。
   */
  /**
   * 重开会话（2026-10-29）：`workspace_path` 只影响**新建**会话 —— 群聊改过工作空间后，
   * 已在跑的会话 cwd 仍钉在旧目录（沙箱可写根因此不是群聊目录，越界写判定不准）。
   * 后端在打开会话时把「记录 cwd vs 群聊当前空间」算好返回（`workspaceDrifted`），
   * 这里只在漂移时提示，**绝不自动重开**（会丢上下文，得人点）。
   */
  const [restarting, setRestarting] = useState(false)

  /**
   * 空会话的演示历史（mock）：主线会话已就绪（ready）但一条消息都没有时展示。
   * 单聊历史走 DSH 会话流，没法像群聊那样直插 SQLite，所以在展示层兜底 ——
   * 数据在 frontend/data/mock-chat-history.ts；一旦发出真实消息（messages 非空）自动消失。
   * 任务对话（taskId 模式）不套 mock，保持真实空态。
   */
  const mockHistory = useMemo(
    () => buildMockEmployeeChat(employee?.name ?? '数字员工'),
    [employee?.name],
  )
  const showMockHistory = taskId === undefined
    && chat.status === 'ready'
    && chat.messages.length === 0
    && !chat.streaming
    && !chat.working

  /**
   * 单聊 MCP-UI 接入：复用任务对话页同款「事件投影 → AI 消息挂表单」逻辑。
   * 把会话事件投影成轮次，找出每个 AI 步骤（assistant-step）后面挂的工具调用，
   * 命中 mock 注册表（getMockUiForTool）就把对应 UI 定义挂到该 AI 消息上。
   * 群聊是 SQLite 纯文本、无工具数据源，这里只预埋管线、不渲染（见 TeamChat）。
   */
  const projection = useChatProjection(chat.events)

  /**
   * 「本次任务拆分」卡片锚点（2026-10-31 改：按**批次**，不按任务板全量）。
   *
   * 每条 `task_assign` 的返回正文里逐条带 `taskId <uuid>`，把它解析出来，于是
   * 「这张卡属于哪批任务」是确定的：**一次派发 = 一张卡 = 这几条任务**。
   * 派发失败的条目本来就不在返回里 → 卡片天然只反映「这次真派成了什么」。
   *
   * 同一会话里派了多次 → 多条 AI 消息各有一张卡，各看各的；同一轮里连派两次会合并成一张。
   */
  const planBatches = useMemo(() => {
    const m = new Map<number, string[]>()
    for (const pt of projection.turns) {
      let aiSeq: number | null = null
      for (const n of pt.nodes) {
        if (n.kind === 'assistant-step' && n.seq > 0) aiSeq = n.seq
        if (n.kind !== 'tool-call' || n.name !== TASK_PLAN_TOOL || aiSeq === null) continue
        const ids = extractAssignedTaskIds(n.resultText)
        if (ids.length === 0) continue
        const prev = m.get(aiSeq) ?? []
        m.set(aiSeq, [...prev, ...ids.filter((id) => !prev.includes(id))])
      }
    }
    return m
  }, [projection])

  /** 所有批次的任务 id 并集：一次 IN 查询就把所有卡片的数据拿齐。 */
  const planTaskIds = useMemo(() => {
    const out: string[] = []
    for (const ids of planBatches.values()) for (const id of ids) if (!out.includes(id)) out.push(id)
    return out
  }, [planBatches])

  const mockUiByAiSeq = useMemo(() => {
    const m = new Map<number, MockUiDefinition>()
    for (const pt of projection.turns) {
      // 把工具调用归到「触发它的那条 AI 消息」（最近一次 assistant-step 的 seq）
      let aiSeq: number | null = null
      for (const n of pt.nodes) {
        if (n.kind === 'assistant-step' && n.seq > 0) aiSeq = n.seq
        if (n.kind === 'tool-call') {
          const hit = getMockUiForTool(n.name)
          if (hit && aiSeq !== null && !m.has(aiSeq)) m.set(aiSeq, hit)
        }
      }
    }
    return m
  }, [projection])

  /** 有 `task_assign` 锚点才去拉任务/群聊数据：没拆过任务的会话不该多出请求。 */
  const hasPlanCard = planBatches.size > 0

  // ── 「本次拆分」卡片数据：只取该次派出的那几条任务，不看群聊全量 ────────────────────
  /** 批次任务的最新状态（轮询；一次 IN 查询覆盖所有卡片）。 */
  const [planTasks, setPlanTasks] = useState<TeamTaskWire[]>([])
  useEffect(() => {
    if (planTaskIds.length === 0) return
    let alive = true
    const load = () => {
      rpc.taskListByIds(planTaskIds)
        .then((list) => { if (alive) setPlanTasks(list) })
        .catch(() => { /* 拉取失败保留上一次快照，卡片不至于变空 */ })
    }
    load()
    // 10s：任务板是 15s，卡片在聊天窗口里被盯着看，稍快一点。
    const timer = setInterval(load, 10000)
    return () => { alive = false; clearInterval(timer) }
  }, [rpc, planTaskIds])

  /** 群聊 id → 名（卡片标题里的「· 增长群聊」）。 */
  const [teamNameById, setTeamNameById] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!hasPlanCard) return
    let alive = true
    rpc.teamList()
      .then((list) => {
        if (!alive) return
        const map: Record<string, string> = {}
        for (const t of list) map[t.id] = t.name
        setTeamNameById(map)
      })
      .catch(() => { /* 拿不到就只显示「任务拆分」，不影响表格 */ })
    return () => { alive = false }
  }, [rpc, hasPlanCard])

  /** 员工 id → 显示名（任务行的「负责人」列）。 */
  const [empNameById, setEmpNameById] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!hasPlanCard) return
    let alive = true
    rpc.employeeList()
      .then((list) => {
        if (!alive) return
        const map: Record<string, string> = {}
        for (const e of list) map[e.id] = e.name
        setEmpNameById(map)
      })
      .catch(() => { /* 名字拿不到就显示「未知员工」，不影响卡片渲染 */ })
    return () => { alive = false }
  }, [rpc, hasPlanCard])

  /**
   * 每个批次一张卡：AI 消息 seq → HTML。
   *
   * 模板要求数据**内联进 HTML**（静态 iframe 收不到 toolInput 增量通知，见 buildTaskPlanHtml 注释），
   * 而 html 换了会让 iframe 重写一次 —— 所以内容没变就复用旧 Map（`sameHtmlMap`），
   * 否则 10s 轮询会让卡片周期性闪一下。`updatedAt` 取任务自身的更新时间而非 Date.now()，
   * 正是为了「没变化 → 生成的 HTML 逐字相同」。
   */
  const [planHtmlBySeq, setPlanHtmlBySeq] = useState<Map<number, string>>(() => new Map())
  useEffect(() => {
    if (planBatches.size === 0 || planTasks.length === 0) return
    const byId = new Map(planTasks.map((t) => [t.id, t]))
    const next = new Map<number, string>()
    for (const [seq, ids] of planBatches) {
      const tasks: TaskPlanCardTask[] = []
      let teamId: string | null = null
      let updatedAt = 0
      for (const id of ids) {
        const t = byId.get(id)
        if (t === undefined) continue   // 任务查不到（脏 id / 已清库）：跳过，不编假行
        teamId ??= t.teamId
        updatedAt = Math.max(updatedAt, t.updatedAt)
        tasks.push({
          id: t.id,
          title: t.title,
          // 未分配 / 员工被删（列表里查不到名字）都给可直接展示的文案，模板不再兜底
          assignee: t.ownerId === null ? '未分配' : (empNameById[t.ownerId] ?? '未知员工'),
          // 叫停的任务 status 仍是 completed（DB CHECK 三态），靠 cancelledAt 区分
          status: t.cancelledAt !== null ? 'cancelled' : t.status,
        })
      }
      if (tasks.length === 0) continue
      next.set(seq, buildTaskPlanHtml({
        teamName: teamId === null ? '' : (teamNameById[teamId] ?? ''),
        tasks,
        updatedAt,
        limit: 12,
      }))
    }
    setPlanHtmlBySeq((prev) => (sameHtmlMap(prev, next) ? prev : next))
  }, [planBatches, planTasks, empNameById, teamNameById])

  /** 给每条消息附加 mockUi：仅命中 mock 注册表的 AI 消息建新对象，其余保持引用稳定（MessageRow memo 不失效）。 */
  const messageList = useMemo(() => {
    if (showMockHistory) return mockHistory
    if (mockUiByAiSeq.size === 0) return chat.messages
    return chat.messages.map((m) => {
      if (m.role === 'ai' && m.seq != null) {
        const mu = mockUiByAiSeq.get(m.seq) ?? null
        if (mu === null) return m
        // 任务拆分卡片：用**该次**派发的任务替换模板空态；数据没到 / 一条都查不到 → 不挂（不留空卡）
        if (mu.toolName === TASK_PLAN_TOOL) {
          const html = planHtmlBySeq.get(m.seq)
          return html === undefined ? m : { ...m, mockUi: { ...mu, html } }
        }
        return { ...m, mockUi: mu }
      }
      return m
    })
  }, [showMockHistory, mockHistory, chat.messages, mockUiByAiSeq, planHtmlBySeq])

  /**
   * 切到「推理链路」时补建历史链（loadChain 内部幂等：snapshot records 只构建一次）。
   *
   * ⚠️ 修复（issue 1）：原先只在 `view` 切到 chain 时触发一次。若那一刻 follow 的 snapshot
   * 还没送达（`snapshotRecordsRef` 为空），`loadChain` 会**早退且不烧 guard**（源码注释就是为了
   * 等数据到了再建），之后 snapshot 到达也不会再重触发 → 推理链路永远空。现在把触发条件放宽到
   * 「chain 视图 + 会话就绪/有新消息」：snapshot 到达、首条回复产出时都会再补一次，保证链路能
   * 从 snapshot（请求底座 / 注入上下文）与 live 事件（工具调用 / 思考）完整重建。
   */
  useEffect(() => {
    if (view === 'chain' && chainEnabled) chat.loadChain()
  }, [view, chainEnabled, chat.loadChain, chat.status, chat.messages.length])

  // 挂载即开会话：chatOpen / taskChatOpen 幂等（复用可继续会话 / 新建）。冷恢复 = 复用即继续。
  useEffect(() => {
    let alive = true
    setChatError(null)
    setChatSession(null)
    setDraft('')
    setViewSessionId(null)
    setMenuOpen(false)
    // S37：任务模式开「每任务独立会话」（子键 = taskId），与单聊主线隔离。
    const open$ = taskId !== undefined
      ? rpc.taskChatOpen(employeeId, taskId)
      : rpc.chatOpen(employeeId)
    open$
      .then((session) => {
        if (!alive) return
        setChatSession(session)
        // 任务模式每任务只有一条会话，无分叉清单；普通单聊才拉全量会话选择器。
        if (taskId === undefined) reloadSessions()
      })
      .catch((err) => { if (alive) setChatError(err instanceof Error ? err.message : String(err)) })
    return () => { alive = false }
  }, [employeeId, rpc, reloadSessions, taskId])

  /**
   * P1：「新建会话」= 归档当前主线 + 开一条新主线（**显式分叉**，默认仍是接着聊）。
   * 顺序不能反：先 chatClose（主线置 closed，后续 chatOpen 幂等才会真的新建而非复用），
   * 再 chatOpen（建新会话 + 写映射），最后回首线并刷新清单。
   */
  const startNewSession = async () => {
    if (forking || taskId !== undefined) return
    // 确认弹窗在这里收口：无论从哪儿触发，一旦真的开始执行就先关掉，避免「弹窗还在但已经归档了」。
    setNewSessionAsk(false)
    setForking(true)
    try {
      await rpc.chatClose(employeeId)
      const next = await rpc.chatOpen(employeeId)
      setViewSessionId(null)
      setMenuOpen(false)
      setChatSession(next)
      setDraft('')
      reloadSessions()
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err))
    } finally {
      setForking(false)
    }
  }

  /**
   * 重开会话（按当前群聊工作空间重建）：用在检测到 cwd 漂移时，或人主动想清空上下文。
   * 与「＋新建」的区别：这条会先打断旧会话的活跃轮、并按空间解析建 cwd；任务模式还会补投任务上下文。
   */
  const restartCurrentSession = async (): Promise<void> => {
    if (restarting || chatSession === null) return
    if (
      !window.confirm(
        '重开会话？\n\n当前对话上下文会丢失（任务与已产出的文件不受影响）。\n新会话会按群聊当前工作空间重建。',
      )
    ) {
      return
    }
    setRestarting(true)
    setChatError(null)
    try {
      const r = await rpc.sessionRestart(employeeId, chatSession.chatKind, taskId ?? '')
      setViewSessionId(null)
      setChatSession(r.session)
      reloadSessions()
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err))
    } finally {
      setRestarting(false)
    }
  }

  /** 会话打开中：既没结果也没报错（此时消息区显示骨架 / 输入框禁用）。 */
  const opening = chatSession === null && chatError === null

  // ── 「任务列表」浮动竖条（2026-10-31）：该员工在各群聊的当前任务 ─────────────────
  const [tasksOpen, setTasksOpen] = useState(false)
  const [empTasks, setEmpTasks] = useState<TeamTaskWire[]>([])
  const [stopBusyId, setStopBusyId] = useState<string | null>(null)
  /** 执行人 / 群聊显示名（面板打开时拉一次；员工改名低频，不轮询）。 */
  const [taskNames, setTaskNames] = useState<{ emp: Record<string, string>; team: Record<string, string> }>({ emp: {}, team: {} })
  useEffect(() => {
    if (!tasksOpen) return
    let alive = true
    const load = () => {
      rpc.taskListByOwner(employeeId).then((l) => { if (alive) setEmpTasks(l) }).catch(() => { /* 拉失败保留旧数据 */ })
    }
    load()
    const t = setInterval(load, 10000)
    return () => { alive = false; clearInterval(t) }
  }, [rpc, employeeId, tasksOpen])
  useEffect(() => {
    if (!tasksOpen) return
    let alive = true
    Promise.all([rpc.employeeList().catch(() => []), rpc.teamList().catch(() => [])])
      .then(([es, ts]) => {
        if (!alive) return
        const emp: Record<string, string> = {}
        for (const e of es) emp[e.id] = e.name
        const team: Record<string, string> = {}
        for (const t of ts) team[t.id] = t.name
        setTaskNames({ emp, team })
      })
    return () => { alive = false }
  }, [rpc, tasksOpen])
  /** 当前任务：未完成且未叫停；执行中在前、按开工时间倒序，排队按创建时间倒序。 */
  const activeEmpTasks = useMemo(() => {
    const run = empTasks.filter((t) => t.cancelledAt === null && t.status === 'in_progress')
      .sort((a, b) => (b.claimedAt ?? 0) - (a.claimedAt ?? 0))
    const wait = empTasks.filter((t) => t.cancelledAt === null && t.status === 'pending')
      .sort((a, b) => b.createdAt - a.createdAt)
    return [...run, ...wait]
  }, [empTasks])
  const stopTask = async (t: TeamTaskWire): Promise<void> => {
    if (stopBusyId !== null) return
    if (!window.confirm(`叫停任务「${t.title}」？\n\n负责人正在执行的一轮会被立即打断，任务置为已叫停。`)) return
    setStopBusyId(t.id)
    try {
      await rpc.taskCancel(t.id, t.revision, '真人从单聊任务列表叫停')
      const l = await rpc.taskListByOwner(employeeId)
      setEmpTasks(l)
    } catch (err) {
      window.alert(`叫停失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setStopBusyId(null)
    }
  }

  /** 输入框可否发送：会话已 open、不在只读态，且正文或附件至少一个非空。 */
  const hasPayload = draft.trim() !== '' || attachments.items.length > 0

  /**
   * 发送一条消息（可带附件）。
   *
   * 附件分两类，与壳 Chat 页完全同款：
   *  - **工作区文件引用**（`hostPath`）：宿主机上本来就有，**不上传**，由 composeFileRefs
   *    把路径原样拼成 `@路径` 加在正文前，模型自己用 read 去读；
   *  - **本地文件**（拖拽 / 「+」选择 / 粘贴）：此刻才上传（会话 id 已就绪）→ receiptId，
   *    作为 `file` 片与正文片一起进 content 数组。
   *
   * 先清输入框（乐观），`submit` 返回 false = 未受理（排队被取消 / 文本为空）→ 把正文放回输入框。
   * 附件不清：`onAttachmentsConsumed` 只在 DSH 受理成功后触发，失败的附件仍留在暂存桶里可直接重发。
   */
  const sendMessage = async () => {
    if (chatSession === null || readOnly) return
    const text = draft
    const body = composeFileRefs(attachments.fileRefs(), text.trim())
    if (body.trim() === '' && attachments.items.length === 0) return
    // 引用只在发送时并入 payload：`<quote …>` + 提示行 + 正文（与新建任务 Chat 页同一编解码器）
    const payload = quotes.length > 0 ? encodeQuotes(quotes, body) : body
    setDraft('')
    const accepted = await chat.submit(payload)
    if (!accepted) {
      setDraft(text)
    } else {
      // 受理成功才清引用条；失败则保留，用户可直接重发（引用不会丢）
      setQuotes([])
    }
  }

  /** 头像节点（头部与每条 AI 消息共用同一口径：自选 avatar → 同名模板 → 默认蓝人形）。 */
  const avatar = avatarById(employee?.avatar) ?? employeeAvatar(employee?.name ?? '')
  const avatarNode = (
    <span
      className={avatar.bg ? `${styles.chatAvatar} ${styles.empAvatarSolid}` : styles.chatAvatar}
      style={avatar.bg ? { background: avatar.bg } : undefined}
      aria-hidden="true"
    >
      {avatar.icon}
    </span>
  )

  /** 点名字/头像 →「@ 员工」追加到输入框（若已有正文且末尾非空白，先补一个空格）。 */
  /** `@`/裸名字提及候选（单聊 = 其他数字员工；「@」可省，直接敲名字也会弹）。 */
  const composerMentions = useMemo(
    () => (mentionCandidates ?? []).filter((e) => e.id !== employeeId).map((e) => (
      e.role !== null && e.role !== undefined && e.role !== ''
        ? { key: e.id, label: e.nickname !== null && e.nickname !== undefined && e.nickname !== '' ? e.nickname : e.name, hint: e.role }
        : { key: e.id, label: e.nickname !== null && e.nickname !== undefined && e.nickname !== '' ? e.nickname : e.name }
    )),
    [mentionCandidates, employeeId],
  )

  const mentionEmployee = useCallback((name: string) => {
    setDraft((d) => (d.length > 0 && !/\s$/.test(d) ? `${d} @${name} ` : `${d}@${name} `))
  }, [])

  /** 引用回复：把该条消息收进引用条（挂在输入盒上沿），重复引用不叠加、最多 6 条。 */
  const quoteReply = useCallback((q: QuoteRef) => {
    setQuotes((arr) => {
      const key = quoteKeyOf(q)
      if (arr.some((x) => quoteKeyOf(x) === key)) return arr
      if (arr.length >= MAX_QUOTES) return arr
      return [...arr, q]
    })
  }, [])

  /** 引用条里点摘录 → 定位回被引用的原消息（发给消息流，按 seq / messageId 找并闪一下）。 */
  const jumpToQuote = useCallback((q: QuoteRef) => {
    setQuoteJump({ seq: q.seq, messageId: q.messageId, token: Date.now() })
  }, [])

  return (
    /* ChatDropZone = 拖拽落区（与壳 Chat 页同款组件，落下的文件直接进待发送横条）。 */
    <ChatDropZone className={styles.chatPanel} onAddFiles={attachments.addFiles}>
      <div className={styles.chatHead}>
        {avatarNode}
        <span className={styles.chatTitle}>
          {/* 第一行：名字 + 在线状态 pill（紧跟名字，留 6px 间距） */}
          <span className={styles.chatNameRow}>
            <span className={styles.chatName}>{employee?.name ?? employeeId}</span>
            {taskId !== undefined ? (
              <span className={styles.chatSubOn}>任务对话</span>
            ) : (
              <span className={employee?.status === 'active' ? styles.empStatusOn : styles.empStatusOff}>
                {employee?.status === 'active' ? '在线' : '停用'}
              </span>
            )}
            {/* 编辑笔：点了弹重命名对话框（父级 RenameDialog，与左栏「…」菜单共用） */}
            {onRenameEmployee !== undefined && (
              <button
                type="button"
                className={styles.headPencil}
                aria-label="重命名员工"
                title="重命名"
                onClick={onRenameEmployee}
              >
                {ICONS['pencil']}
              </button>
            )}
          </span>
          {/* 第二行：职责描述副标题（超长单行省略，悬浮看全文） */}
          {employee?.role ? (
            <span className={styles.chatRole} title={employee.role}>{employee.role}</span>
          ) : null}
        </span>
        {/* 会话控制区（2026-10-31）：全部改「图标+文字」幽灵按钮，hover 出用途提示。
            任务列表 = 该员工进行中任务的浮动竖条（叫停挪进每行 ⋮ 菜单）；
            会话 = 弹层切换/查阅历史会话（含已归档只读）；新建 = 归档当前主线并开新主线。 */}
        {taskId !== undefined ? (
          <div className={styles.ssnWrap}>
            <button
              type="button"
              className={styles.ssnBtn}
              title="返回任务板"
              onClick={() => onClose?.()}
            >
              返回
            </button>
          </div>
        ) : (
          <div className={styles.ssnWrap}>
            <button
              type="button"
              className={tasksOpen ? `${styles.headGhost} ${styles.headGhostOn}` : styles.headGhost}
              title="查看该员工进行中的任务（标题 / 状态 / 执行耗时 / 执行人；行尾 ⋮ 可详细 / 叫停 / 引用回复）"
              onClick={() => setTasksOpen((v) => !v)}
            >
              {ICONS['filecheck']}
              任务列表
            </button>
            <button
              type="button"
              className={styles.headGhost}
              disabled={chatSession === null}
              title="切换会话：弹层列出他的全部会话（含已归档），选中可切回只读查阅"
              onClick={() => setMenuOpen((v) => !v)}
            >
              {ICONS['chat']}
              会话 {sessions.length}
            </button>
            <button
              type="button"
              className={styles.headGhost}
              disabled={chatSession === null || forking}
              title="新建会话：归档当前主线并开一条空白主线（会先弹确认，讲清归档的影响）"
              onClick={() => setNewSessionAsk(true)}
            >
              {ICONS['plus']}
              {forking ? '新建中…' : '新建'}
            </button>
            {menuOpen && (
              <div className={styles.ssnMenu}>
                {sessions.length === 0 && <div className={styles.ssnMeta}>暂无其它会话</div>}
                {sessions.map((s, i) => (
                  <button
                    key={s.sessionId}
                    type="button"
                    className={s.sessionId === followSessionId ? `${styles.ssnItem} ${styles.ssnItemActive}` : styles.ssnItem}
                    onClick={() => {
                      // active 的会话就是主线，回主线统一用 null 表示（避免「主线被当成查阅会话」）
                      setViewSessionId(s.status === 'active' ? null : s.sessionId)
                      setMenuOpen(false)
                    }}
                  >
                    <span className={styles.ssnName}>{sessionLabel(s, i)}</span>
                    <span className={styles.ssnMeta}>{sessionMeta(s)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      {/* 「新建会话」二次确认（2026-11-01）：说明归档的用途与影响，确认后才真正归档并新建。 */}
      {newSessionAsk && (
        <NewSessionDialog
          employeeName={employee?.name}
          onCancel={() => setNewSessionAsk(false)}
          onConfirm={() => void startNewSession()}
        />
      )}
      {readOnly && (
        <div className={styles.ssnNotice}>
          正在查阅已归档的历史会话（只读）。要继续对话请切回主线或新建会话。
        </div>
      )}
      {/* 自动重构提示（2026-10-31）：后端按「轮次 / 任务数」阈值重开了主线，上下文已交接。
          不提示的话用户会觉得「刚才聊的东西它怎么不记得了」——这是静默优化最容易踩的坑。 */}
      {viewSessionId === null && chatSession !== null && chatSession.rebuilt !== null && !rebuildSeen.has(chatSession.sessionId) && (
        <div className={styles.chatRebuildBar}>
          <span className={styles.chatDriftText}>
            会话已归档重开（
            {chatSession.rebuilt.trigger === 'tasks'
              ? `按任务数 ${chatSession.rebuilt.threshold} 个`
              : `按对话轮次 ${chatSession.rebuilt.threshold} 轮`}
            触发）：上下文已交接给新会话，原会话仍可在左侧「会话」里查看。
          </span>
          <button type="button" className={styles.ssnBtn} onClick={() => setRebuildSeen(markRebuildSeen(chatSession.sessionId))}>
            知道了
          </button>
        </div>
      )}
      {/* 工作空间漂移提示（2026-10-29）：群聊改过工作空间，但这条会话还钉在旧目录 ——
          沙箱可写根因此不是群聊目录，「只在群聊目录内写」这条策略实际无从判定。
          只提示、不自动重开：重开会丢上下文，得人来决定。 */}
      {chatSession !== null && chatSession.workspaceDrifted && (
        <div className={styles.chatDriftBar}>
          <span className={styles.chatDriftText}>
            会话仍在旧工作目录 <code>{chatSession.cwd}</code>，群聊现在是 <code>{chatSession.expectedCwd}</code>
          </span>
          <button type="button" className={styles.ssnBtn} disabled={restarting} onClick={() => void restartCurrentSession()}>
            {restarting ? '…' : '重开会话'}
          </button>
        </div>
      )}
      {/* 模型调用链入口（受「设置 · 通用 · 模型调用链」开关控制显隐；与新建任务聊天窗口
          同款两档 tab、同款文案）。开关关闭时整块不渲染，页面回到纯对话。 */}
      {chainEnabled && (
        <div className={styles.chatTabs}>
          <button
            type="button"
            className={view === 'chat' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
            onClick={() => setView('chat')}
          >
            对话
          </button>
          <button
            type="button"
            className={view === 'chain' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
            onClick={() => setView('chain')}
          >
            推理链路
          </button>
        </div>
      )}
      {chainEnabled && view === 'chain' ? (
        /* ChainLog 自带滚动（.chain 是 flex:1 + overflow-y:auto），这里给它一个
           高度确定的 flex 容器，否则面板会被内容撑开、不滚动。 */
        <div className={styles.chatChainWrap}>
          <ChainLog chain={chat.chain} />
        </div>
      ) : (
        /* 消息流：EmployeeChatMessages 自带「加载更早」/ 错误重试 / 空态 / 贴底 / 微信式头像+名字头行；
           这里只需把 hook 的状态面透传过去。任务模式与单聊同一套呈现。 */
        <div className={styles.chatHistoryWrap}>
          <Suspense fallback={<div className={styles.chatEmptyHint}>正在载入对话组件…</div>}>
            <EmployeeChatMessages
              // 会话切换 = 重挂载 = 重新走「打开 → 定位到底」（与壳 Chat 页同口径）
              key={followSessionId ?? 'opening'}
              messages={messageList}
              sessionId={chat.sessionId}
              working={chat.working}
              hasMore={showMockHistory ? false : chat.hasMore}
              loadingMore={chat.loadingMore}
              status={opening ? 'loading' : showMockHistory ? 'ready' : chat.status}
              error={chatError ?? chat.error}
              retryableText={chat.retryableText}
              onLoadMore={() => { void chat.loadMore() }}
              onRetryOpen={() => chat.retryOpen()}
              onRetryLastMessage={() => { void chat.retryLastMessage() }}
              executorName={employee?.name ?? employeeId}
              executorAvatar={avatarNode}
              onMention={mentionEmployee}
              onQuote={quoteReply}
              jump={quoteJump}
            />
          </Suspense>
        </div>
      )}
      {/* 输入框盒：与壳 Chat 页同一个盒型（共用 ChatComposer：--bg 底 + 同色 1px 占位边 +
          18px 圆角、内部无描边）—— 左侧 textarea，右侧竖排两颗圆钮（上回形针上传 / 下发送）。
          待发送附件横条悬浮在输入盒上沿之外（attachmentsSlot 由组件渲染在同一层级）。 */}
      <ChatComposer
        value={draft}
        onChange={setDraft}
        onSend={() => void sendMessage()}
        placeholder={readOnly ? '已归档会话为只读' : '给员工派活儿…（可把文件拖到这里，或点右侧回形针上传）'}
        disabled={readOnly}
        sendDisabled={chatSession === null || !hasPayload}
        busy={chat.working}
        onStop={() => chat.cancel()}
        onPickFiles={(files) => attachments.addFiles(files)}
        onPasteFiles={(files) => {
          if (files.length === 0) return false
          attachments.addFiles(files)
          return true
        }}
        attachmentsSlot={<ComposerAttachments items={attachments.items} onRemove={attachments.remove} />}
        // 引用条：附着在输入盒上沿（与新建任务同款 —— 摘录可点回原消息、✕ 取消引用）
        quote={quotes.map((q) => ({
          key: quoteKeyOf(q),
          text: quotePreview(q),
          onClose: () => setQuotes((arr) => arr.filter((x) => quoteKeyOf(x) !== quoteKeyOf(q))),
          onJump: q.seq !== null ? () => jumpToQuote(q) : undefined,
        }))}
        mentionItems={composerMentions}
      />
      {/* 任务列表浮动竖条（悬浮在聊天区右上；该员工跨群聊的当前任务） */}
      {tasksOpen && (
        <TaskListPanel
          title={`${employee?.name ?? '员工'} 的任务`}
          tasks={activeEmpTasks}
          empNameOf={(id) => (id === null ? '未分配' : (taskNames.emp[id] ?? '未知员工'))}
          teamNameOf={(id) => taskNames.team[id] ?? ''}
          stopBusyId={stopBusyId}
          onClose={() => setTasksOpen(false)}
          onStop={(t) => void stopTask(t)}
          onQuote={(t) => quoteReply({
            messageId: null,
            seq: null,
            role: 'ai',
            from: 'external',
            sourceLabel: `任务 · ${t.ownerId === null ? '未分配' : (taskNames.emp[t.ownerId] ?? '未知员工')}`,
            text: `[任务] ${t.title}`,
          })}
        />
      )}
    </ChatDropZone>
  )
}
