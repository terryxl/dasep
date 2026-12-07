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
 * **会话模型（2026-11-01 定稿）：一条永续主线，不再分叉。**
 * 数字员工的用法是「在同一条会话里持续派活」—— 人格、记忆、任务上下文都在这一条上累积。
 * 因此原先的「会话（切换/查阅归档）」与「＋新建（归档主线、开新主线）」两个入口
 * **连同它们的状态与逻辑一起删除**：
 *   - 不再拉 `sessionList`、不再有归档只读态、不再有 `viewSessionId`；
 *   - `chatOpen` 返回的那条就是唯一会话，接着聊即冷恢复（DSH 侧会话本就持久化）；
 *   - 真需要换上下文时，DSH 自己的自动重构会按轮次/任务阈值重开主线，并在头部提示（见 rebuilt 条）。
 * 唯一保留的「重开」是群聊工作空间漂移时的修复入口（cwd 不一致会让沙箱可写根判错）。
 *
 * **为什么不再走 `rpc.chatSend`**：两条路最终同一个 `session/prompt`，但 `chatSend` 只回一张受理回执，
 * 回复必须靠 follow 流才看得见；`useChatSession.submit` 把「提交 + 乐观气泡 + 流订阅 + 超时重试 +
 * 并发闸门」打包好了。persona / 能力白名单是 **host 装配插件**在该会话装配链上注入的，与谁提交无关，
 * 换成直发没有语义损失。
 *
 * 自持状态：会话 open 结果、输入草稿、打开/发送错误提示、待发送附件、链路视图切换。
 * 挂载即 chatOpen（父级以 employeeId 为 key 渲染，切换员工 = 重挂载 = 重新开会话）；
 * 附件暂存桶走全局 draftAttachments store（按员工 id 分桶）。
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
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
  toast,
  // 单聊 MCP-UI：复用任务对话页同款「事件投影 → AI 消息挂表单」逻辑
  useChatProjection,
  getMockUiForTool,
  // 任务列表卡片模板（Lead 拆完任务后在聊天流里渲染成表格，2026-10-31）
  buildTaskPlanHtml,
  // 单聊消息多选删除（2026-11-01）：复用壳同一条 host 桥（dasep-message/removeMany，
  // DSH surface replace —— 用户消息 + 模型回答 + 工具调用从模型上下文一并移除）
  createRpcClient,
  // 模型任务中途询问确认 / 权限授权弹层（与主程序 Chat / 群聊共用同一套接入层）
  UserQuestionLayer,
  ApprovalAskLayer,
  setUserQuestionWorking,
  // 右侧分屏（与主程序 Chat 页同一份实现：布局 + 横条 + 正文 + 状态 hook）
  SplitLayout,
  splitCss,
  useSplitWorkspace,
  ChatPaneIconSplit,
} from '@dasep-ai/component'
import type { ChatMessage, MockUiDefinition, TaskPlanCardTask } from '@dasep-ai/component'
import { encodeQuotes, getDefaultLogger, logCatch, modelRequestIndexBySeq, type QuoteRef } from '@dasep-ai/common'
import { parseEmployeeModuleSettings, classifyIntent, GREETING_REPLY } from '@domain/index'
import type { EmployeeDetail, TeamDraft, TeamProvisionResult } from '@domain/index'
import type { EmployeeChatOpenResult, TeamTaskWire } from './services/employee.rpc'
import { taskPhase, isTerminalPhase } from './task-status'
import { TeamDraftCard } from './TeamDraftCard'
import { useDmJobTurns, type DmTurn } from './useDmJobTurns'
import { employeeDisplayName, type EmployeeRpc } from './shared'
import { useEmployeeComposerDraft } from './composerDraft'
import { encodeTaskRefs } from './taskRef'
import { ChatComposer } from './ChatComposer'
import TaskListPanel from './TaskListPanel'
import { avatarById, employeeAvatar } from './market/employeeAvatars'
import type { QuoteJumpRequest } from './EmployeeChatMessages'
import { turnPhaseOf } from './turnPhase'
import styles from './employees.module.scss'

/** 最多同时携带 6 条引用（与新建任务 Chat 页同口径，超出截断）。 */
const MAX_QUOTES = 6

/**
 * 单聊输入框占位文案（2026-11-09）。
 *
 * 内置管家（`kind === 'lead'`）是「一句话建数字员工团队」的入口，把这项能力写进
 * placeholder 让用户一眼看见；普通员工单聊与任务会话沿用原来的「派活儿」口径，
 * 不误导用户跑去别的员工窗口建团队。文案压在两行内（textarea 高 62px）。
 */
const CHAT_PLACEHOLDER = '给员工派活儿…（可把文件拖到这里，或点右侧回形针上传）'
const LEAD_CHAT_PLACEHOLDER =
  '我可以帮你创建员工与团队，也能给员工派活儿…（可拖文件到这里，或点右侧回形针上传）'

/**
 * 结果卡「确认创建」阶段的异常归一化（2026-11-13）。
 * 与后端 domain/dm-jobs/errors.ts 同口径：能识别的错误给明确描述（发生了什么 + 下一步），
 * 其余一律给通用描述；原始异常只在卡片内展示，不进管家气泡，也不把技术黑话糊给用户。
 * 草案生成阶段的异常已由后台任务框架归一化，这里只管「点确认之后」这一段。
 */
const PROVISION_GENERIC_ERROR = '创建团队失败，遇到未预期的错误。请稍后重试；若反复失败，请查看日志或检查数字员工模块配置。'
const PROVISION_KNOWN_ERRORS: ReadonlyArray<{ test: RegExp; message: string }> = [
  { test: /内置管家尚未装配|请重启后再试/, message: '内置管家还没装配好，暂时无法创建团队。请重启应用后再试。' },
  { test: /名称.*(重复|已存在)|already exists|UNIQUE constraint/i, message: '团队或员工名称与现有的重复了。请在卡片里改一个团队名，再点确认创建。' },
  { test: /权限|permission|denied|danger-full-access/i, message: '当前权限不足以创建团队或写入数据。请检查「设置 · 权限」的档位后重试。' },
  { test: /校验|不合格|草案.*过期|缺少团队|缺少员工/i, message: '这份草案没能通过服务端校验。请重新发送一次业务描述，生成一份新草案再确认。' },
  { test: /数据库|database|sqlite|SQLITE_/i, message: '写入数据时出错，团队没有建成。请稍后重试；若反复失败请检查本地数据目录是否可写。' },
]
function normalizeProvisionError(raw: string): string {
  for (const rule of PROVISION_KNOWN_ERRORS) {
    if (rule.test.test(raw)) return `创建团队失败：${rule.message}`
  }
  return PROVISION_GENERIC_ERROR
}

/**
 * 同一段业务描述上一次「真正建成」的团队名（2026-11-26）。
 *
 * 只认 done/consumed 且能拿到团队名的轮次：done 的结果 JSON 里有 draft.teamName；
 * consumed 会把 resultJson 清掉，但收尾回执里写着「团队「X」已创建」。
 * 拿不到名字就不拦 —— 宁可少判一次重复，也不能挡住正常创建。
 */
function createdTeamNameForText(turns: readonly DmTurn[], userText: string): string | null {
  const prior = [...turns].reverse().find((t) =>
    t.userText === userText && (t.jobStatus === 'done' || t.jobStatus === 'consumed'))
  if (prior === undefined) return null
  if (prior.resultJson !== null && prior.resultJson !== '') {
    try {
      const draft = JSON.parse(prior.resultJson) as Record<string, unknown>
      if (typeof draft.teamName === 'string' && draft.teamName.trim() !== '') return draft.teamName.trim()
    } catch {
      // 脏 JSON 不阻断：继续从收尾回执里找团队名
    }
  }
  const match = /团队「([^」]+)」已创建/.exec(prior.replyText)
  return match?.[1] ?? null
}

/** 重复团队确认卡：沿用草案卡的配色，明暗主题都可读。 */
const duplicateCardStyle: CSSProperties = {
  border: '1px solid rgba(128,128,128,.35)',
  background: 'rgba(128,128,128,.07)',
  borderRadius: 10,
  padding: '12px 14px',
  margin: '0 0 10px',
  fontSize: 13,
  lineHeight: 1.6,
  color: 'inherit',
}
const duplicateButtonStyle: CSSProperties = {
  border: '1px solid rgba(128,128,128,.4)',
  background: 'transparent',
  color: 'inherit',
  borderRadius: 6,
  padding: '5px 14px',
  cursor: 'pointer',
  fontSize: 13,
}

/**
 * 桌面配置桥（读 config.yml 的 employeeModule.chat.followupMode，见 sendMessage）。
 * 模块级单例，与壳侧 store 的 createRpcClient() 同一条桥。
 */
const configClient = createRpcClient()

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
const log = () => getDefaultLogger('dasep-employee.chat-panel')

const REBUILD_SEEN_KEY = 'dasep.employee-workspace.rebuild-seen'
const REBUILD_SEEN_MAX = 30

function readRebuildSeen(): Set<string> {
  try {
    const raw = window.localStorage.getItem(REBUILD_SEEN_KEY)
    if (raw === null) return new Set()
    const arr: unknown = JSON.parse(raw)
    if (!Array.isArray(arr)) return new Set()
    return new Set(arr.filter((x): x is string => typeof x === 'string'))
  } catch (err) {
    // 损坏/被禁用（隐私模式）→ 当作没看过；不影响会话本身。
    logCatch(log(), { file: 'dasep-modules/dasep-employee/frontend/workspaces/employees/ChatPanel.tsx', fn: 'readRebuildSeen' }, err)
    return new Set()
  }
}

function markRebuildSeen(sessionId: string): Set<string> {
  const next = readRebuildSeen()
  next.add(sessionId)
  const trimmed = Array.from(next).slice(-REBUILD_SEEN_MAX)
  try {
    window.localStorage.setItem(REBUILD_SEEN_KEY, JSON.stringify(trimmed))
  } catch (err) {
    // 存不进去也不阻断（当前这轮仍是「看过」，靠 state 生效）。
    logCatch(log(), { file: 'dasep-modules/dasep-employee/frontend/workspaces/employees/ChatPanel.tsx', fn: 'markRebuildSeen' }, err, { sessionId })
  }
  return new Set(trimmed)
}

/**
 * 消息流渲染层：数字员工专属的「微信式」消息组件（模块内自研，**新建任务不引用**）。
 * 单独成 chunk、首次进单聊才拉取 —— 与「面板全部懒加载」的口径一致。
 */
const EmployeeChatMessages = lazy(() => import('./EmployeeChatMessages'))

export default function ChatPanel({ employeeId, employee, rpc, taskId, onClose, onRenameEmployee, initialSend, onInitialSendConsumed, onOpenTask }: {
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
  /** 历史任务引用默认 @ 执行者：切到执行者单聊（任务会话不传）。 */
  onOpenEmployee?: (employeeId: string) => void
  /** 切会话后待发送 payload（仅内部任务引用链路使用）。 */
  initialSend?: string
  onInitialSendConsumed?: () => void
  /** 行点击直达任务详情页（任务列表 / 任务引用卡片）；未注入 = 不可点。 */
  onOpenTask?: (taskId: string, taskTitle: string) => void
}) {
  /**
   * 右侧分屏（打开回复里的网址 / 本地文件）：与主程序 Chat 页共用同一个公共 hook。
   * 展开态、多 tab、拖拽宽度、全屏、刷新、复制、以及 window 上的
   * `__dasepOpenInSplit` / `__dasepOpenFileInSplit` 钩子注册都在它里面；
   * 本面板只负责渲染 `<SplitLayout>` 与头部那个开关按钮。
   */
  const split = useSplitWorkspace()
  /** 最新分屏对象镜像（split 每次渲染新对象；给下方 200ms 同步定时器读最新态，避免闭包捕获旧快照）。 */
  const splitRef = useRef(split)
  splitRef.current = split
  /** 打开当前员工单聊工作目录：取后端解析后的员工根目录，在右侧分屏目录浏览视图打开。 */
  const openWorkspaceDir = async (): Promise<void> => {
    try {
      const res = await rpc.workspaceArtifacts(`emp:${employeeId}`)
      const root = res.groups[0]?.root
      if (!root) {
        window.alert('未找到该员工的工作目录。')
        return
      }
      split.openTab({ kind: 'folder', path: root })
    } catch (err) {
      window.alert(`打开工作目录失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }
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
  /**
   * 输入框草稿窗口键（2026-11-12）：文本 + 引用条 + 待发送附件**同一个桶**。
   *
   * 为什么不按 sessionId 分桶：单聊主线会话会被 DSH 按轮次阈值重建、会话 id 会变；
   * 这里按「聊天窗口的身份」分 —— 单聊 = 员工，任务会话 = 员工 + 任务子键。切页/切员工回来
   * 都能读回同一份草稿（store 活在模块作用域，与组件挂不挂载无关；重启即丢，符合主程序口径）。
   */
  const draftKey = taskId !== undefined ? `employee-task:${employeeId}:${taskId}` : `employee:${employeeId}`
  const { text: draft, quotes, setText: setDraft, setQuotes } = useEmployeeComposerDraft(draftKey)
  /**
   * 多选删除进行中（2026-11-02）：由 EmployeeChatMessages 上抛。
   * 为 true 时**整个底部输入框收起** —— 与主程序对话窗口一致（输入区让位给
   * 「已选 N 条 / 取消 / 删除」操作条），避免两套操作条上下叠着、也防误触发送。
   */
  const [multiSelect, setMultiSelect] = useState(false)
  /**
   * 待发送引用（2026-10-30，与「新建任务」Chat 页同一套做法）：
   * 点消息上的「引用回复」不是往输入框塞文本，而是把 `QuoteRef` 收集到这里，
   * 由 `ChatComposer` 的引用条**附着在输入盒上沿**显示（摘录 + ✕，点摘录可跳回原消息）；
   * 发送时才用 `encodeQuotes` 拼成 `<quote …>` 前缀 + 正文提交给 DSH。
   * 状态在 composerDraft 的同一个桶里（上面 draftKey），所以切页回来引用条也还在。
   */
  /** 引用条 → 原消息的定位请求（token 变一次触发一次滚动 + 高亮）。 */
  const [quoteJump, setQuoteJump] = useState<QuoteJumpRequest | null>(null)
  /**
   * 单聊输入框的「待发送附件」暂存桶（与壳 Chat 页同源的 store/composerDraft）。
   * **必须与上面的 draftKey 同键**：composerDraft 是文本 / 引用 / 附件同一个桶，
   * 键不一致就会把附件挂到另一个桶里（切页回来 chip 还在、正文却没了）。
   * 和壳里一样**发送时才上传**：那时 chatOpen 已经把真实 sessionId 拿回来了。
   */
  const attachments = useChatAttachments(draftKey)
  /**
   * 附件横条实测高度（2026-11-12）：由公共 `ComposerAttachments` 的 onHeight 上报。
   * 横条悬浮在输入盒上沿、不占布局高度，交给 `ChatComposer` 用它给上方消息区让位，
   * 并把输入盒上两角改直角 —— 与引用条「附着在输入盒上沿」的观感一致。无附件时回到 0。
   */
  const [attachRailH, setAttachRailH] = useState(0)
  /**
   * 发送瞬间把附件横条**视觉收起**（2026-12-02）：数据仍留在暂存桶里，
   * `useChatSession` 提交时要拿它上传（onAttachmentsConsumed 在 prompt 受理成功后才真 clear）。
   * 这样点发送的同一帧，正文 / 引用条 / 附件 chip 一起消失；提交失败再原样放回。
   */
  const [attachmentsHidden, setAttachmentsHidden] = useState(false)

  /**
   * 模型调用链开关（设置 · 通用 · 模型调用链；真源 = config.yml 的 `modelChainEnabled`，
   * 由壳 main.tsx 启动时 initModelChain 读入 store，这里只订阅）。
   * 仅决定「推理链路 tab」显隐 —— **不再决定要不要 follow**（P0 之后消息流也吃这条流）。
   */
  const chainEnabled = useModelChainEnabled()
  /** 当前视图（开关关闭时恒按「对话」渲染）。 */
  const [view, setView] = useState<'chat' | 'chain'>('chat')

  /**
   * 会话流水：follow 该会话的 DSH 事件流，增量投影出**消息列表 + 调用链 +流式尾帧**。
   *
   * ⚠️ 会话必须是 `chatOpen` / 会话清单里拿到的那些：这条映射是员工维度的锚点（存档、任务投递、审计都对它），
   * 让 hook 自己 createSession 会绕开映射。未拿到 sessionId 时传 null —— hook 停在 idle，不建流。
   */
  const followSessionId = chatSession?.sessionId ?? null
  // 单聊会话 id 就是 DSH agent.id，问询按它精确归属；'global' 兜底本地 requestAsk。
  // 接入逻辑（轮询 / 挑选 / 提交 / 跳过）由共用 UserQuestionLayer 负责，本页只给 scopes。
  const chat = useChatSession(followSessionId, {
    // ★ 会话状态实例归属：单聊与主任务对话分开（scope:id 分桶），共用组件不串窗。
    //   dm 窗口没有会话级 meta UI，故不额外发 sessionMeta/get / session/projections，
    //   排队项投影直接取 follow 快照帧自带的那份。
    scope: 'dm',
    // 发送前把暂存附件上传成 DSH content part（上传要用真实会话 id，由 hook 在提交时注入）
    attachmentParts: (sid) => attachments.serialize(sid),
    // 提交成功后清空暂存桶；失败则保留，用户可直接重试
    onAttachmentsConsumed: () => attachments.clear(),
  })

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
   * 演示用的 mock 历史已删除（2026-11-02）：空会话就是真空态。
   * 之前的 `buildMockEmployeeChat` 会在「会话就绪但零消息」时铺一段假对话，
   * 导致清空聊天后仍看到气泡、也无法判断数据到底清干净没有 —— 用户明确要求去掉。
   */

  /**
   * 单聊 MCP-UI 接入：复用任务对话页同款「事件投影 → AI 消息挂表单」逻辑。
   * 把会话事件投影成轮次，找出每个 AI 步骤（assistant-step）后面挂的工具调用，
   * 命中 mock 注册表（getMockUiForTool）就把对应 UI 定义挂到该 AI 消息上。
   * 群聊是 SQLite 纯文本、无工具数据源，这里只预埋管线、不渲染（见 TeamChat）。
   */
  const projection = useChatProjection(chat.events)

  /**
   * 回合进行中（2026-11-02）：**含外部触发的轮次**。`chat.working` 只在**本界面自己
   * submit** 后为 true —— 手机 QQ 给员工发消息时，桌面端只随 follow 流收到
   * turn/start / turn/end，界面此前毫无反应（用户看到的「卡死」一半是这个）。
   * 扫事件流：最后一个 turn/start 之后没有 turn/end ⇒ 有轮次在跑。
   */
  const turnRunning = useMemo(() => {
    for (let i = chat.events.length - 1; i >= 0; i--) {
      const t = chat.events[i]?.type
      if (t === 'turn/start') return true
      if (t === 'turn/end') return false
    }
    return false
  }, [chat.events])

  // 问询轮询门禁（2026-11-14）：回报「本页有回合在跑」（含外部触发的轮次，同 turnRunning
  // 口径 —— QQ 通道进来的轮次也可能调 ask_user_question）。空闲时 userQuestionStore 停轮询，
  // working 跃迁 true 时立即补拍；卸载回报 false 收口。
  useEffect(() => {
    setUserQuestionWorking(turnRunning || chat.working)
    return () => setUserQuestionWorking(false)
  }, [turnRunning, chat.working])

  /**
   * 执行阶段（2026-11-14 关键节点状态）：从投影运行轮的末端活动判定当前阶段
   * （上下文准备中 / 思考中 / 工具执行中 · 动作 / 上下文压缩中 / 结果整理中），
   * 语义对齐主程序「思考执行」执行块，只显示关键节点（判定逻辑见 turnPhase.ts）。
   * 传给 EmployeeChatMessages：替代原来一成不变的「回复中… / 思考执行中…」。
   */
  const runningTurn = projection.runningIndex !== null ? projection.turns[projection.runningIndex] ?? null : null
  const turnPhase = useMemo(
    () => turnPhaseOf({ turn: runningTurn, streaming: chat.streaming, working: chat.working || turnRunning }),
    [runningTurn, chat.streaming, chat.working, turnRunning],
  )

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
          // 2026-11-07：status 已是独立终态；cancelledAt 兼容旧库，两者都认。
          // 卡片是概览（组件包 TaskPlanCardStatus 只有 4 值），死信降级成「已叫停」；
          // 独立文案「已转死信」在任务板 / 详情页按 TaskPhase 显示。
          status: t.status === 'cancelled' || t.status === 'dead_letter' || t.cancelledAt !== null ? 'cancelled' : t.status,
          // 协办 / 转派关系：协办反查原任务标题，转派反查转出方姓名。
          delegateKind: t.delegateKind,
          parentTitle: t.delegateKind === 'assist' && t.parentTaskId !== null ? (byId.get(t.parentTaskId)?.title ?? undefined) : undefined,
          delegateFromName: t.delegateKind === 'forward' && t.delegatedFromOwnerId !== null ? (empNameById[t.delegatedFromOwnerId] ?? undefined) : undefined,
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

  /**
   * 2026-11-13：所有「不进 DSH 事件流」的本地轮次统一交给 `useDmJobTurns` 管理。
   * 真源是后端 `dasep_dm_reply`：问候类即时回执、一句话建团队的后台任务（pending → done/failed）
   * 都落库；切页/刷新/换设备回来读回，管家回复（含明确/通用报错）与结果卡都还在。
   * 原来这里放着 `zeroModelReplies` / `teamEcho`（瞬态，切走即丢）与 `teamDraftBusy`，已全部移除。
   * 声明置于 messageList 之前，供下面的 useMemo 依赖引用。
   */
  const dm = useDmJobTurns(rpc, employeeId, taskId)
  /** 待确认的团队草案：从库里 done 且未消费的任务行恢复，不再是组件内瞬态 state。 */
  const teamDraft = dm.restoredDraft === null ? null : (dm.restoredDraft.draft as TeamDraft)
  const teamDraftOrigin = dm.restoredDraft?.userText ?? ''
  const teamDraftJobId = dm.restoredDraft?.jobId ?? null
  /**
   * 2026-11-26：同一段业务重复发送时，先看「上次建成的团队还在不在」。
   * 已删 → 直接重跑草案；还在 → 弹确认卡，由真人选继续创建 / 取消创建。
   * 判据是库里现存团队，不再只看「文本相同」——否则删掉的团队永远建不回来。
   */
  const [duplicateTeam, setDuplicateTeam] = useState<{ name: string; userText: string } | null>(null)

  /** 给每条消息附加 mockUi：仅命中 mock 注册表的 AI 消息建新对象，其余保持引用稳定（MessageRow memo 不失效）。 */
  const messageList = useMemo(() => {
    const base = mockUiByAiSeq.size === 0
      ? chat.messages
      : chat.messages.map((m) => {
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
    // 本地轮次（问候回执 / 后台任务）：全部来自后端 dasep_dm_reply，切页/刷新回来也在其中。
    // 后台任务失败时 r.replyText 就是给真人看的明确/通用报错，直接作为管家气泡渲染 ——
    // 报错绝不只落在卡片或日志里。卡片/工具事件挂在 DSH 消息上，这里只补 user + ai 两条。
    const echoes: ChatMessage[] = []
    for (const r of dm.turns) {
      echoes.push({ id: `zm-${r.id}-u`, messageId: null, role: 'user' as const, text: r.userText, reasoning: null, at: new Date(r.at), seq: null, attachments: [] })
      // 2026-11-25：任务仍在跑（pending）时的 reply_text 是占位文案 ⇒ 标 liveText，
      // 渲染层走动态扫光行；done/failed 后同一条自然回落成普通正文（不用改文案）。
      // 2026-11-30：超过前端等待阈值仍未终态时换成「仍在后台处理」软提示——
      // 不再冒充失败（后端可能还在跑），轮询照常继续，成功后回合成本地真实 reply。
      const echoText = dm.stalePending && r.jobStatus === 'pending'
        ? '仍在后台处理，完成后会自动显示结果；也可稍后刷新页面'
        : r.replyText
      echoes.push({
        id: `zm-${r.id}-a`, messageId: null, role: 'ai' as const, text: echoText, reasoning: null,
        at: new Date(r.at + 1), seq: null, attachments: [],
        ...(r.jobStatus === 'pending' ? { liveText: true } : {}),
      })
    }
    if (echoes.length === 0) return base
    const merged = [...base]
    for (let e = 0; e < echoes.length; e += 2) {
      const userRow = echoes[e]!
      const aiRow = echoes[e + 1]!
      let insertAt = merged.length
      for (let i = 0; i < merged.length; i++) {
        if (merged[i]!.at.getTime() > userRow.at.getTime()) {
          insertAt = i
          break
        }
      }
      merged.splice(insertAt, 0, userRow, aiRow)
    }
    return merged
  }, [chat.messages, mockUiByAiSeq, planHtmlBySeq, dm.turns])

  /**
   * 「复制元数据」的本次模型请求摘要（2026-11-08）：单聊直接从 DSH 会话事件流里
   * `assistant/message` 定稿帧按 seq 索引，**不落库**（取的是本次实际调用的模型与用量）。
   * `chat.events` 只在 durable 事件 / snapshot / 翻页提交时换引用，流式帧不会触发重算。
   */
  const modelRequestBySeq = useMemo(() => modelRequestIndexBySeq(chat.events), [chat.events])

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
  // ⚠️ 不再在这里清空输入框（2026-11-12）：草稿活在 composerDraft 的窗口桶里，切页回来必须原样还在
  // （文本 / 引用条 / 待发送附件）。原来那行 `setDraft('')` 是组件内 state 时代「换员工别串窗」的补丁，
  // 现在换窗口本身就换桶键，不需要也不应该清。
  useEffect(() => {
    let alive = true
    setChatError(null)
    setChatSession(null)
    // 本地轮次 / 后台任务的历史由 useDmJobTurns 自己读回（后端 dasep_dm_reply 为真源），
    // 这里**不清空**：切页回来必须接着显示，且不能干扰仍在 DSH 后台跑的任务。
    // S37：任务模式开「每任务独立会话」（子键 = taskId），与单聊主线隔离。
    const open$ = taskId !== undefined
      ? rpc.taskChatOpen(employeeId, taskId)
      : rpc.chatOpen(employeeId)
    open$
      .then((session) => {
        if (!alive) return
        setChatSession(session)
      })
      .catch((err) => { if (alive) setChatError(err instanceof Error ? err.message : String(err)) })
    return () => { alive = false }
  }, [employeeId, rpc, taskId])

  /**
   * 重开会话（按当前群聊工作空间重建）：只在检测到 cwd 漂移时给人点。
   * 这是「会话管理」功能里**唯一**保留的入口 —— 不是给用户换话题用的（换话题请直接聊，
   * DSH 会按轮次阈值自己重构主线并提示）。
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
      setChatSession(r.session)
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err))
    } finally {
      setRestarting(false)
    }
  }

  /** 会话打开中：既没结果也没报错（此时消息区显示骨架 / 输入框禁用）。 */
  const opening = chatSession === null && chatError === null

  // ── 「任务列表」右侧分屏视图（2026-12-05：从浮动竖条改到分屏，主子表展示）──────
  const TASK_LIST_TAB_KEY = 'employee-task-list'
  const TASK_LIST_TAB_LABEL = `任务列表 · ${employeeDisplayName(employee, employeeId)}`
  /** 任务列表 tab 是否激活（决定数据轮询：只有真正在看才拉）。 */
  const [tasksTabActive, setTasksTabActive] = useState(false)
  const [empTasks, setEmpTasks] = useState<TeamTaskWire[]>([])
  const [stopBusyId, setStopBusyId] = useState<string | null>(null)
  /** 执行人 / 群聊显示名（面板打开时拉一次；员工改名低频，不轮询）。 */
  const [taskNames, setTaskNames] = useState<{ emp: Record<string, string>; team: Record<string, string> }>({ emp: {}, team: {} })
  /** 打开任务列表：在右侧分屏开自定义 tab（已存在则激活）。 */
  const openTaskListTab = (): void => {
    split.openTab({ kind: 'custom', key: TASK_LIST_TAB_KEY, label: TASK_LIST_TAB_LABEL })
    setTasksTabActive(true)
  }
  /** 同步 tab 激活态（切 tab / 关闭 / 收起分屏都停轮询）。 */
  useEffect(() => {
    const sync = () => {
      const s = splitRef.current
      setTasksTabActive(s.open && s.activeTarget?.kind === 'custom' && s.activeTarget.key === TASK_LIST_TAB_KEY)
    }
    sync()
    const t = window.setInterval(sync, 200)
    return () => window.clearInterval(t)
  }, [])
  useEffect(() => {
    if (!tasksTabActive) return
    let alive = true
    const load = () => {
      // 任务↔会话隔离（2026-11-04）：单聊任务列表只显示「本单聊里派出来的任务」
      // （originKind='chat' && originKey=本员工），群聊/任务会话里的任务不串进来。
      rpc.taskListByOwner(employeeId, { originChatEmployeeId: employeeId }).then((l) => { if (alive) setEmpTasks(l) }).catch(() => { /* 拉失败保留旧数据 */ })
    }
    load()
    const t = setInterval(load, 10000)
    return () => { alive = false; clearInterval(t) }
  }, [rpc, employeeId, tasksTabActive])
  useEffect(() => {
    if (!tasksTabActive) return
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
  }, [rpc, tasksTabActive])
  /** 执行中（非终态）+ 历史任务（终态）；执行中按开工时间倒序，历史按创建时间倒序。 */
  const { activeEmpTasks, historyEmpTasks } = useMemo(() => {
    const active: TeamTaskWire[] = []
    const history: TeamTaskWire[] = []
    for (const t of empTasks) (isTerminalPhase(taskPhase(t)) ? history : active).push(t)
    active.sort((a, b) => (b.claimedAt ?? 0) - (a.claimedAt ?? 0))
    history.sort((a, b) => b.createdAt - a.createdAt)
    return { activeEmpTasks: active, historyEmpTasks: history }
  }, [empTasks])
  const stopTask = async (t: TeamTaskWire): Promise<void> => {
    if (stopBusyId !== null) return
    if (!window.confirm(`叫停任务「${t.title}」？\n\n负责人正在执行的一轮会被立即打断，任务置为已叫停。`)) return
    setStopBusyId(t.id)
    try {
      await rpc.taskCancel(t.id, t.revision, '真人从单聊任务列表叫停')
      const l = await rpc.taskListByOwner(employeeId, { originChatEmployeeId: employeeId })
      setEmpTasks(l)
    } catch (err) {
      window.alert(`叫停失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setStopBusyId(null)
    }
  }

  /** 输入框可否发送：会话已 open、不在只读态，且正文或附件至少一个非空。
   *  foldCount = 折叠粘贴 chip 数（chip 状态在 ChatComposer 内部，经 onFoldedChange 上报）。 */
  const [foldCount, setFoldCount] = useState(0)
  const hasPayload = draft.trim() !== '' || (!attachmentsHidden && attachments.items.length > 0) || foldCount > 0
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
  const sendMessage = async (explicit?: string) => {
    const text = explicit ?? draft
    /**
     * 2026-11-13：建团队意图仍是**本地**拦截（不投喂 DSH 员工会话、不改任务板），
     * 但不再是「await 一次 RPC + 瞬态 state」——改成提交一个本地后台任务：
     *   - dmJobStart 立刻落一条 pending 轮次（用户原话 + 「正在按你的业务生成团队方案…」）并返回；
     *   - DSH 后台跑草案生成，成功回写 done + 草案 JSON，失败回写 failed + 明确/通用报错；
     *   - 前端切页/刷新都不影响后台执行，回来从库里读回终态并恢复确认卡。
     * 报错一律进管家回复气泡（reply_text），不吞、不只留在日志或卡片里。
     */
    if (classifyIntent(text.trim()).intent === 'createTeam') {
      const business = text.trim()
      // 执行中 / 草案还没确认：沿用原有拦截，避免同参起两个后台任务。
      const active = dm.turns.find((t) => t.userText === business && t.jobStatus === 'pending')
      if (active !== undefined || dm.hasPending) {
        setDraft('')
        toast(active === undefined ? '上一条还在处理中，请等它结束' : '这条内容正在处理中，已跳过重复提交', { kind: 'info' })
        return
      }
      const waitingConfirm = dm.turns.find((t) => t.userText === business && t.jobStatus === 'done')
      if (waitingConfirm !== undefined) {
        setDraft('')
        toast('上一条团队草案还在等你确认，先在确认卡里处理它', { kind: 'info' })
        return
      }
      // 2026-11-26 重复创建改判：以「上次建成的团队是否还在库里」为准。
      // 已删除 → 正常重跑；仍存在 → 弹确认卡，由真人决定继续还是取消。
      const priorTeamName = createdTeamNameForText(dm.turns, business)
      if (priorTeamName !== null) {
        try {
          const teams = await rpc.teamList()
          if (teams.some((t) => t.name === priorTeamName)) {
            setDraft('')
            setDuplicateTeam({ name: priorTeamName, userText: business })
            return
          }
        } catch (err) {
          // 查询失败不卡住创建：后端 teamProvision 还有同名加后缀兜底，顶多多建一个。
          logCatch(log(), {
            file: 'dasep-modules/dasep-employee/frontend/workspaces/employees/ChatPanel.tsx',
            fn: 'sendMessage.duplicateCheck',
          }, err)
        }
      }
      setDraft('')
      await dm.startJob({ jobKind: 'team-draft', userText: business })
      return
    }
    /**
     * 2026-11-30：状态追问（「创建好了吗？」等）走本地轻量回执，不投喂 DSH、不启新 agent 轮次。
     * 这类短问句走 chat.submit 时，30s 首帧超时会残留 retryableText → 误报「上次发送未收到回复」；
     * 而答案本来就在 dm.turns 里，根本不用问模型。
     */
    const compact = text.trim().replace(/[\s，,。！!？?~～]/g, '')
    if (compact.length > 0 && compact.length <= 12
      && /(创建好|建好|做好|搞定|完成)/.test(compact) && /(吗|没)$/.test(compact)) {
      const pending = dm.turns.find((t) => t.jobStatus === 'pending')
      const lastDraft = [...dm.turns].reverse().find((t) => t.jobKind === 'team-draft' && t.jobStatus === 'done')
      const teamName = lastDraft?.replyText.match(/团队「([^」]+)」已创建/)?.[1]
      const reply = pending !== undefined
        ? '还在生成中，这项任务在后台执行，完成后会自动显示结果，先不用重复发。'
        : teamName !== undefined
          ? `已经建好了：团队「${teamName}」已创建。刷新左栏或重新打开工作台就能看到。`
          : '目前没有正在生成的团队任务。要建团队的话，把业务描述发给我就行。'
      dm.appendGreeting(text.trim(), reply)
      return
    }
    if (chatSession === null) return
    /** 问候类（零模型）：通用话术 + 落库，切页回来照样在（详见 useDmJobTurns）。 */
    if (classifyIntent(text.trim()).intent === 'greeting') {
      setDraft('')
      dm.appendGreeting(text.trim(), GREETING_REPLY)
      return
    }
    const body = composeFileRefs(attachments.fileRefs(), text.trim())
    if (body.trim() === '' && attachments.items.length === 0) return
    // 引用只在发送时并入 payload：`<quote …>` + 提示行 + 正文（与新建任务 Chat 页同一编解码器）
    const payload = quotes.length > 0 ? encodeQuotes(quotes, encodeTaskRefs(body)) : encodeTaskRefs(body)
    // # 历史任务只作上下文材料，不再自动切到任务执行者的单聊；要找谁，正文显式 @ / 点名。
    // 2026-12-02：点发送即清「正文 / 引用条 / 附件横条」三件套（对齐主程序 Chat 页
    // onSend 里 setQuotes([]) 的口径）。附件只做视觉收起：单聊是发送时才上传，
    // 暂存桶要留到 useChatSession#onAttachmentsConsumed（prompt 受理成功）才真清。
    // 提交失败时正文 / 引用 / 附件一起原样放回，用户可直接重发。
    const quotesBefore = quotes
    setDraft('')
    setQuotes([])
    setAttachmentsHidden(true)
    // 执行中追加消息模式（2026-11-04 配置化）：真源 = config.yml `employeeModule` 键的
    // chat.followupMode（默认 steer=打断）。与后端 sendChat 同读同一份配置（现读，改完即生效）；
    // 传显式 mode 覆盖 useChatSession.submit 的全局默认（壳 Chat 页走它自己的 followupMode 配置）。
    let followupMode: 'steer' | 'queue' = 'steer'
    try {
      const cfg = (await configClient.getDesktopConfig()) as Record<string, unknown>
      followupMode = parseEmployeeModuleSettings(cfg.employeeModule).chat.followupMode
    } catch (err) {
      // config 桥抖动 → 用默认打断（人发消息的语义），与后端回落一致，不阻断发送。
      logCatch(log(), { file: 'dasep-modules/dasep-employee/frontend/workspaces/employees/ChatPanel.tsx', fn: 'sendMessage.followupMode' }, err)
    }
    let accepted = false
    try {
      accepted = await chat.submit(payload, { mode: followupMode })
    } catch (err) {
      logCatch(log(), { file: 'dasep-modules/dasep-employee/frontend/workspaces/employees/ChatPanel.tsx', fn: 'sendMessage.submit' }, err)
    } finally {
      // 无论受理成功 / 失败 / 抛错都解除视觉收起：成功时 onAttachmentsConsumed 已清桶，
      // 失败时桶里附件还在，横条自然重现。
      setAttachmentsHidden(false)
    }
    if (!accepted) {
      setDraft(text)
      setQuotes(quotesBefore)
    }
  }

  // 任务引用把会话切到执行者后：等目标主线 open 完成，只自动发送一次。
  const initialSendConsumedRef = useRef(false)
  useEffect(() => {
    if (initialSend === undefined || chatSession === null || initialSendConsumedRef.current) return
    initialSendConsumedRef.current = true
    onInitialSendConsumed?.()
    void sendMessage(initialSend)
  }, [initialSend, chatSession]) // eslint-disable-line react-hooks/exhaustive-deps -- sendMessage 闭包随会话就绪固定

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

  /**
   * 单聊消息批量删除（2026-11-01）：复用主程序对话窗口同一条 host 桥
   * `dasep-message/removeMany` —— 按 messageId 定位 surface 节点，逐个替换为空
   * `system/message`（surface replace）：**用户消息、模型回答、工具调用**从模型上下文
   * 与视图一并移除（原始事件仍留在 DSH 追加式日志里，可审计不物理抹除）。
   * 视图更新由 useChatSession 对 surfaceOp=replace 的原生处理完成，无需手工改列表。
   * 失败直接 throw，由 EmployeeChatMessages 的确认删除流程统一 alert。
   */
  const messageDeleteClient = useMemo(() => createRpcClient(), [])
  const handleDeleteMessages = useCallback(async (ids: string[]) => {
    if (followSessionId === null || ids.length === 0) return
    await messageDeleteClient.removeMessages(followSessionId, ids)
  }, [followSessionId, messageDeleteClient])

  return (
    /* ChatDropZone = 拖拽落区（与壳 Chat 页同款组件，落下的文件直接进待发送横条）。 */
    <ChatDropZone className={styles.chatPanel} onAddFiles={attachments.addFiles}>
      {/* 右侧分屏（与主程序 Chat 页同一份实现）：
          左列仍是整块对话面板（头部 / tab / 消息流 / 输入框），右列是分屏横条 + 正文。
          左列被标成 `data-dasep-chat-messages`（SplitLayout 默认打），
          因此只有「消息区里的网址 / 文件」会在分屏打开，头部按钮、任务面板等仍走系统程序。 */}
      <SplitLayout workspace={split} renderCustom={(target) =>
        target.kind === 'custom' && target.key === TASK_LIST_TAB_KEY ? (
          <TaskListPanel
            title={`${employee?.name ?? '员工'} 的任务`}
            activeTasks={activeEmpTasks}
            historyTasks={historyEmpTasks}
            empNameOf={(id) => (id === null ? '未分配' : (taskNames.emp[id] ?? '未知员工'))}
            teamNameOf={(id) => taskNames.team[id] ?? ''}
            stopBusyId={stopBusyId}
            embedded
            onClose={() => split.closeTab(split.activeTabId ?? '')}
            onStop={(t) => void stopTask(t)}
            onOpenTask={onOpenTask}
            onQuote={(t) => quoteReply({
              messageId: null,
              seq: null,
              role: 'ai',
              from: 'external',
              sourceLabel: `任务 · ${t.ownerId === null ? '未分配' : (taskNames.emp[t.ownerId] ?? '未知员工')}`,
              text: `[任务] ${t.title}`,
            })}
          />
        ) : null
      }>
      <div className={styles.chatHead}>
        {avatarNode}
        <span className={styles.chatTitle}>
          {/* 第一行：**昵称（名字）** + 在线状态 pill（紧跟名字，留 6px 间距）。
              展示口径统一走 employeeDisplayName（2026-11-02）：没设昵称就只显示名字。
              笔仍改的是**名字**字段（RenameDialog → name），昵称在设置弹窗里改。 */}
          <span className={styles.chatNameRow}>
            <span className={styles.chatName}>{employeeDisplayName(employee, employeeId)}</span>
            {taskId !== undefined ? (
              <span className={styles.chatSubOn}>任务对话</span>
            ) : (
              /**
               * 2026-11-27 文案纠正：这里显示的是**启停状态**（`status==='active'` = 启用，
               * 可被派单/注入/开会），不是「此刻在线」的实时心跳 —— 写成「在线」会让用户误以为
               * 员工真在运行（实报：显示在线、点进去却什么都没有）。改口径为「启用中 / 已停用」。
               */
              <span className={employee?.status === 'active' ? styles.empStatusOn : styles.empStatusOff}>
                {employee?.status === 'active' ? '启用中' : '已停用'}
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
        {/* 会话控制区（2026-11-01 精简）：只留「任务列表」。
            「会话 / 新建」两个入口连同它们的逻辑（会话清单、归档只读查阅、归档后重开主线）
            一起删掉 —— 数字员工的实际用法是**在同一条主线会话里持续派活**，
            分叉/归档只会制造「刚聊过的它怎么不记得了」的困惑，没有真实收益。
            只有一个例外保留：群聊工作空间漂移时的「重开会话」提示条（见下），
            那是修 cwd 不一致的必要操作，不是会话管理功能。 */}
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
              className={styles.headGhost}
              title="打开当前员工工作目录（在右侧浏览文件 / 子文件夹）"
              onClick={() => void openWorkspaceDir()}
            >
              {ICONS['folder']}
              工作目录
            </button>
            <button
              type="button"
              className={tasksTabActive ? `${styles.headGhost} ${styles.headGhostOn}` : styles.headGhost}
              title="在右侧分屏打开该员工的任务列表（主子表：标题 / 状态 / 执行耗时 / 执行人）"
              onClick={openTaskListTab}
            >
              {ICONS['filecheck']}
              任务列表
            </button>
          </div>
        )}
        {/* 右侧分屏开关：与主程序对话标题栏那颗同款（展开态高亮）。 */}
        <div className={styles.ssnWrap}>
          <button
            type="button"
            className={split.open ? `${styles.headGhost} ${splitCss.toggleOn}` : styles.headGhost}
            title={split.open ? '收起分屏' : '展开分屏（回复里的网址 / 文件在右侧打开）'}
            aria-label={split.open ? '收起分屏' : '展开分屏'}
            aria-pressed={split.open}
            onClick={split.toggle}
          >
            <ChatPaneIconSplit />
          </button>
        </div>
      </div>
      {/* 自动重构提示（2026-10-31）：后端按「轮次 / 任务数」阈值重开了主线，上下文已交接。
          不提示的话用户会觉得「刚才聊的东西它怎么不记得了」——这是静默优化最容易踩的坑。 */}
      {chatSession !== null && chatSession.rebuilt !== null && !rebuildSeen.has(chatSession.sessionId) && (
        <div className={styles.chatRebuildBar}>
          <span className={styles.chatDriftText}>
            会话已自动归档重开（
            {chatSession.rebuilt.trigger === 'tasks'
              ? `按任务数 ${chatSession.rebuilt.threshold} 个`
              : `按对话轮次 ${chatSession.rebuilt.threshold} 轮`}
            触发）：上下文已交接给新会话，可以接着派活。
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
              modelRequestBySeq={modelRequestBySeq}
              compactions={projection.compactions}
              sessionId={chat.sessionId}
              working={chat.working}
              turnRunning={turnRunning}
              phase={turnPhase}
              stopped={chat.stopped}
              hardStopped={chat.hardStopped}
              retryFailure={chat.retryFailure}
              hasMore={chat.hasMore}
              loadingMore={chat.loadingMore}
              status={opening ? 'loading' : chat.status}
              error={chatError ?? chat.error}
              retryableText={chat.retryableText}
              onLoadMore={() => { void chat.loadMore() }}
              onRetryOpen={() => chat.retryOpen()}
              onRetryLastMessage={() => { void chat.retryLastMessage() }}
              executorName={employeeDisplayName(employee, employeeId)}
              // @ 提及仍插**原始名字**（不是展示名）：输入框里 `@小明（人事助理）` 会让
              // 下游按名字匹配的地方对不上，展示与提及键必须分开。
              executorMentionName={employee?.name ?? employeeId}
              executorAvatar={avatarNode}
              onQuote={quoteReply}
              onOpenTask={onOpenTask}
              jump={quoteJump}
              onDelete={handleDeleteMessages}
              // 多选进行中 → 父级收起输入框（让位给「已选 N 条 / 取消 / 删除」操作条）
              onSelectionChange={setMultiSelect}
            />
          </Suspense>
        </div>
      )}
      {duplicateTeam !== null && (
        <div style={duplicateCardStyle} data-testid="team-duplicate-confirm">
          <div style={{ fontWeight: 500, marginBottom: 6 }}>这个团队还在</div>
          <div style={{ opacity: .75, marginBottom: 10, wordBreak: 'break-all' }}>
            之前按这段业务创建的「{duplicateTeam.name}」目前还没有删除。要再创建一份吗？
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button
              type="button"
              style={duplicateButtonStyle}
              onClick={() => {
                const original = duplicateTeam.userText
                setDuplicateTeam(null)
                setDraft(original)
                toast('已取消创建，原话已放回输入框', { kind: 'info' })
              }}
            >
              取消创建
            </button>
            <button
              type="button"
              style={{ ...duplicateButtonStyle, borderColor: 'rgba(128,128,128,.7)' }}
              onClick={() => {
                const original = duplicateTeam.userText
                setDuplicateTeam(null)
                setDraft('')
                void dm.startJob({ jobKind: 'team-draft', userText: original })
              }}
            >
              继续创建
            </button>
          </div>
        </div>
      )}
      {teamDraft !== null && (
        <TeamDraftCard
          draft={teamDraft}
          onCancel={() => {
            setDraft(teamDraftOrigin)
            // 标 consumed + 写收尾文案：确认卡消失（不再恢复），且这一轮的历史气泡留下最终答复。
            if (teamDraftJobId !== null) {
              void dm.updateJob(teamDraftJobId, {
                jobStatus: 'consumed',
                resultJson: null,
                replyText: '已取消创建。把需求改一改再发一次就行，团队和员工都还没建。',
              })
            }
          }}
          onConfirmed={(result: TeamProvisionResult) => {
            if (teamDraftJobId !== null) {
              void dm.updateJob(teamDraftJobId, {
                jobStatus: 'consumed',
                resultJson: null,
                replyText: `团队「${result.teamName}」已创建：${result.employees.length} 名员工 + 内置管家，共 ${result.memberCount} 名成员（团队 id=${result.teamId}）。左栏列表在下次打开工作台或刷新页面后可见；群聊会话与 TEAM.md 会在首次群聊时自动生成。`,
              })
            }
          }}
          onError={(message) => {
            // 提交失败：保留 done + resultJson（卡片还在可重试），但把报错写进管家回复气泡。
            // 能识别的给明确描述，其余统一兜底；原始文本只留卡片内 + 日志，绝不静默。
            log().warn('团队草案确认创建失败', {
              where: 'dasep-modules/dasep-employee/frontend/workspaces/employees/ChatPanel.tsx#teamDraft.onError',
              fields: { raw: message },
            })
            if (teamDraftJobId !== null) {
              void dm.updateJob(teamDraftJobId, { replyText: normalizeProvisionError(message) })
            }
          }}
        />
      )}
      {/* 输入框盒：与壳 Chat 页同一个盒型（共用 ChatComposer：--bg 底 + 同色 1px 占位边 +
          18px 圆角、内部无描边）—— 左侧 textarea，右侧竖排两颗圆钮（上回形针上传 / 下发送）。
          待发送附件横条悬浮在输入盒上沿之外（attachmentsSlot 由组件渲染在同一层级）。
          **多选删除时整块收起**（multiSelect）：输入区让位给操作条，与主程序一致。 */}
      {!multiSelect && (
      <>
      {/* 2026-12-02：问询卡走文档流，插在消息流与输入盒之间，把内容撑上去而非悬浮覆盖。 */}
      <UserQuestionLayer
        placement="inline"
        className={styles.askFlow}
        scopes={[followSessionId ?? '', 'global']}
      />
      <ChatComposer
        value={draft}
        onChange={setDraft}
        onSend={(composed) => void sendMessage(composed)}
        placeholder={employee?.kind === 'lead' ? LEAD_CHAT_PLACEHOLDER : CHAT_PLACEHOLDER}
        sendDisabled={chatSession === null || !hasPayload}
        onFoldedChange={setFoldCount}
        loadTaskRefs={(query) => rpc.taskRefs({ employeeId }, query)}
        busy={chat.working}
        onStop={() => chat.cancel()}
        onPickFiles={(files) => attachments.addFiles(files)}
        onPasteFiles={(files) => {
          if (files.length === 0) return false
          attachments.addFiles(files)
          return true
        }}
        attachmentsSlot={
          <ComposerAttachments
            items={attachmentsHidden ? [] : attachments.items}
            onRemove={attachments.remove}
            onHeight={setAttachRailH}
          />
        }
        attachRailHeight={attachRailH}
        // 引用条：附着在输入盒上沿（与新建任务同款 —— 摘录可点回原消息、✕ 取消引用）
        quote={quotes.map((q) => ({
          key: quoteKeyOf(q),
          text: quotePreview(q),
          onClose: () => setQuotes((arr) => arr.filter((x) => quoteKeyOf(x) !== quoteKeyOf(q))),
          onJump: q.seq !== null ? () => jumpToQuote(q) : undefined,
        }))}
        overlay={
          <ApprovalAskLayer scopes={followSessionId === null ? [] : [followSessionId]} />
        }
      />
      </>
      )}
      </SplitLayout>
    </ChatDropZone>
  )
}
