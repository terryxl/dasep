/**
 * 数字员工后台装配（DSH 进程侧，cordis 插件）—— 参考 dasep-automation 模块。
 *
 * 职责：打开**应用业务库**（`~/.dasep/storage/dasep.db`，getDbRoot()，与 dasep_skill /
 * dasep_automation 同文件），幂等建 `dasep_employee` 等五张表（并确保 dasep_skill 存在——
 * 员工 skill 引用硬拒依赖它），创建并持有 `EmployeeStore` / `TeamStore` / `SkillStore` 单例，
 * 挂载模块 RPC channel `dasep-employee`（走 dasepRPC，前端经
 * `createDshRpc().call('dasep-employee/employee/…')`）。
 *
 * F1 阶段只读：不装配 DSH agent scope（S6 起）、不实现任何业务决策（模块不变量：
 * 能力交集/引用硬拒归 dasep-common 纯函数与 DAO，授权/审批归各自能力插件）。
 */
import { dirname, join } from 'node:path'
import { mkdirSync, readFileSync, existsSync } from 'node:fs'
import { ensureDigitalEmployeeSchema, createEmployeeStore, createTeamStore, createEmployeeSessionStore, createMailboxStore, createTaskBoardStore, createChatStore, createMeetingStore, createAuditStore, createImBridgeStore, createLeadIntentStore, createEmployeeMarketStore, createRoutineStore, createTeamDigestStore, createSessionMessageStore, createInboxQueueStore, createDmReplyStore } from './db/index.ts'
import { stripEmptyCodeFences } from './domain/chat-fence.ts'
import { skillOwnedToolsSnapshot } from './domain/skill-owned-tools.ts'
import { type IEmployeeMarketStore, type MarketSeedItem } from './db/index.ts'
// P1-0（方案 A 员工侧先行）：长会话统一存储实现（IMessageStore / ISessionMapStore）。
import { createEmployeeMessageStore, createEmployeeSessionMapStore } from './long-conversation-store.ts'
import type { IMessageStore, ISessionMapStore, SessionMapKey } from '@dasep-ai/common/long-conversation'
import { createAppDbAt, ensureSkillSchema, createSkillStore, patchDesktopConfig } from '@dasep-ai/storage'
import { parseMentions, unresolvedMentionLabels, planGoalTasks, classifyTaskFault, MAX_TASK_RETRY, shouldReclaimTask, shouldRetryTaskTurn, normalizeCapabilityAllowlist, looksLikeTask, isNonTaskDirective } from './domain/index.ts'
// 2026-12-04：Lead 意图派活前的「是不是找错人」闸门（能力域判据与真人@直派共用同一份词表）。
import { isImplementationMismatch } from './domain/capability-domain.ts'
import { DEFAULT_LEAD_COLLAB_CAPABILITIES, DEFAULT_COLLAB_CAPABILITIES } from './domain/collab-capabilities.ts'
// 2026-11-26：汇总容器（一次派 ≥2 条时建的父任务）在巡检里要豁免 —— 它不开工、无交付物。
import { isContainerTask } from './domain/task-container.ts'
import { getEmployeeModuleSettings } from './employee-settings-store.ts'
import { buildTeamRoster } from './employee-roster.ts'
import { EMPLOYEE_COLLAB_TOOL_ALL } from './collab-contract.ts'
import { getDefaultLogger, logCatch, evaluateWatchLevel, getDbRoot, getConfigRoot, markHeadlessSession, loadPermissionMatrix, stripQuote, askUserQuestion, didUserChooseCreateEmployee, getUserQuestionStoreDiagnostics, type ImBridgeEmployeeApi, type ImBridgeTransportApi, type WatchLevel, type WatchThresholds } from '@dasep-ai/common'
import { goalFromIntentText } from './lead-intent-assignee-chooser.ts'
import { registerModuleChannel, type ModuleRpcContext } from '@dasep-ai/core'
import { EMPLOYEE_CHANNEL, employeeChannelMethods } from './employee-rpc.js'
import { createDmChatService } from './dm-chat-service.ts'
import { createEmployeeSessionService, createWorkspaceResolver, getSessionsService } from './employee-session-service.js'
import { cleanWorkspacePath, defaultTeamWorkspace, ensureDir } from './workspace-defaults.js'
import { createEmployeeMailboxService } from './employee-mailbox-service.js'
import { getEmployeeRunningTurns } from './employee-running-turns.js'
// 2026-11-26 任务执行闭环：员工轮次结束后收口执行历史 / 失败自动重试 / 耗尽退回待认领。
// 终态信号由 employee-assembly 产生（那边的 deps 里转发到本注册表）。
import { setTaskTurnEndHook } from './employee-task-attempt-hook.ts'
// 2026-12-08：引用已收回任务 +「重试」→ 弹「复用原任务」的负责人选择框（信号由 employee-rpc 转发）。
import { setTaskRetryChooserHook } from './employee-task-retry-chooser-hook.ts'
import { installCapabilityAskHook } from './employee-capability-ask-hook.ts'
// 2026-12-01：员工明确拒接任务 → 立即回收 + 真人选人/建人问询（信号由 employee-reply 转发）。
import { setTaskDeclineHook } from './employee-task-decline-hook.ts'
import { createTaskDeclineReclaimer } from './task-decline-reclaim.ts'
// 2026-12-02：Lead「只回纯文本、没派活」时的确定性补挂选择框（讨论分支 + 超时兜底共用）。
import { createLeadIntentAssigneeChooser, shouldOfferAssigneeChoice, hasAssignedTaskRefInText, findSettledTaskId, findToolAssignedTaskId, isLeadAssignedOwner } from './lead-intent-assignee-chooser.ts'
import { isReadonlySandbox, taskNeedsWritableOutput } from './domain/employee-sandbox.ts'
// P0-5：记忆面计费归集（复用既有 auditStore 通道落 memory/* 事件）。
import { recordMemoryBilling, MEMORY_BILLING_ACTIONS } from './memory-billing.ts'
// 群聊 Router L1（2026-11-03）：极简模型判归属（走壳注入的 generateText，可指定便宜模型）。
import { createTeamChatRouterService } from './team-chat-router-service.js'
import { createEmployeeApprovalService } from './employee-approvals.js'
import { createEmployeeCollabTools, type CollabToolRegistry } from './employee-collab-tools.js'
import { afterAccept, approveAndStart, cancelDependentsOf, notifyLeadCollect, rejectDispatchWithNote, type TaskSettleDeps } from './employee-task-settle.ts'
import { recoverExpiredAsks, type TaskAskDeps } from './employee-task-ask.ts'
// G1（2026-11-01）：常驻职责（对标 Grok Bot 的 routine）—— 定时闹钟 + 业务事件唤醒。
import { createRoutineScheduler } from './employee-routine-scheduler.js'
import { runRoutine } from './employee-routine-runner.js'
import { registerTicketTick, runTicketTick } from './ticket-runtime.js'
// T10（2026-11-01）：事件工单运行时装配（前九步的零件在这里接成一台机器）。
import { createTicketService, type TicketService } from './ticket-service.js'
import { pluginChannelMethods, type PluginManagerLike } from './plugin-market-rpc.js'
// 2026-11-09：一句话建数字员工团队（内置技能双注册 / 草案生成 / 校验 / 单事务落地）。
import { ensureTeamBuilderSkill } from './domain/team-provision/builtin-skill.ts'
import { buildTeamDraft, type TeamBuilderSkillBrief } from './domain/team-provision/draft-generator.ts'
import {
  TEAM_BUILDER_SKILL_NAME,
  businessExcerpt,
  errorContext,
} from './domain/team-provision/contract.ts'
import { validateTeamDraft } from './domain/team-provision/validate.ts'
import { provisionEmployeesIntoTeam, provisionTeam } from './db/team-provision-store.ts'
// 2026-12-01：待确认派发「建个人来干」按任务标题预填岗位（与拒接回收、task_assign 选人共用一份）。
import { draftAssigneeForTask } from './domain/assignee-draft.ts'
// 2026-11-13：单聊本地后台任务（持久化 + 切页续跑 + 统一异常归一化）；建团队是第一个 handler。
import { createDmJobRunner } from './domain/dm-jobs/runner.ts'
import { createTeamDraftJobSpec } from './domain/dm-jobs/team-draft-job.ts'
// 2026-11-13：后台 LLM 一律按「当前员工生效模型」取句柄（员工设置 > 设置页主模型）。
import { distillLlmForEmployee } from './employee-memory-distill.ts'
// IM 通道（QQ）：手机 QQ ↔ 员工/团队。零第三方依赖（Node 内置 fetch / WebSocket）。
import { createQqChannel, type QqChannel } from './im/qq-channel.js'
// 扫码接入（2026-11-01 晚）：模块自带，不依赖官方插件的路由 —— 插件停用也能出码。
import { initQqScan, qqScanState, resetQqScanState, startQqScan, stopQqScan } from './im/qq-scan-bind.js'
// 团队聊天室镜像：员工在群里说的话顺带回发到绑定过的 QQ 群（装饰 chatStore，业务侧零改动）。
import { withTeamImMirror } from './im/team-mirror.js'
// 2026-11-14：删除级联清理（员工/群/任务 → 会话 jsonl + 投影缓存 + workspace 目录 + 悬浮表）
import { createEmployeePurge } from './employee-purge.ts'
// 2026-12-04：以 DB 活体 id 为白名单的孤儿目录 GC（DB 重置/绕过删除 RPC 的历史残留自动收敛）。
import { runEmployeeOrphanGc } from './employee-orphan-gc.ts'

export const name = 'dasep-employee-store'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）。 */
export const inject = ['webServer', 'connection']

/** 日志定位（仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/index.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用）。 */
const log = () => getDefaultLogger('dasep-employee-store')

/**
 * 2026-12-09：后端确定性 chooser / 拒接回收都经本函数挂问询卡。
 *
 * 事故背景：DSH 用 tsx loader 加载 host/*.ts 源码，而本模块是 tsc 编译的 dist/*.js
 * 经 `import(fileURL)` 原生 ESM 加载，再叠加 pnpm 软链 + preserve-symlinks，
 * `@dasep-ai/common` 会被加载成多份实例 —— 本模块挂的卡进了 A 表，前端轮询的
 * dasep-tools 读的却是 B 表，卡永不显示。修复落在 common 的 globalThis 单例上；
 * 这里在挂卡后立刻打一份快照（askUserQuestion 同步挂卡、返回 Promise），带上
 * instanceTag / storeTag，与 dasep-tools 侧日志比对即可确认两侧是否同一份 pending。
 */
const askUserQuestionWithDiagnostics: typeof askUserQuestion = (input) => {
  const promise = askUserQuestion(input)
  log().info('后端确定性问询挂起后的共享表快照', {
    where: `${WHERE.file}#apply().askUserQuestion`,
    fields: { sessionId: input.sessionId, ifIdle: input.ifIdle === true, diag: getUserQuestionStoreDiagnostics() },
  })
  return promise
}

/** 空工具集常量（技能工具剔除的缺省值，避免每轮 new）。 */
const EMPTY_TOOL_SET: ReadonlySet<string> = new Set<string>()

/**
 * 系统回执发件人（2026-10-31 修正）。
 *
 * `chatStore.send` 对 `senderKind='human'` 强制 `user:<uuid>` 正则 —— 此前看门狗/容错闭环
 * 一律传 `senderId: 'system'`，**必然抛错**，而外层 try/catch 把它吞了：催办/回收/升级这些
 * 通知从来没进过群聊（任务状态变了，人什么都没看到）。这里统一换成合法的系统零 UUID，
 * 与 `employee-rpc.ts` 的 `SYSTEM_USER_ID` 同值（前端按 id 区分系统消息与「我发的」）。
 */
const SYSTEM_SENDER_ID = 'user:00000000-0000-4000-8000-000000000000'

/** 应用业务库路径：`~/.dasep/storage/dasep.db`（与本地向量库/自动化/skill 同文件）。 */
function resolveDbPath(): string {
  return join(getDbRoot(), 'dasep.db')
}

/** 模块级 DAO 单例（连接由 IAppDb 维持；未初始化返回 null）。 */
let employeeStore: ReturnType<typeof createEmployeeStore> | null = null
let teamStore: ReturnType<typeof createTeamStore> | null = null
let skillStore: ReturnType<typeof createSkillStore> | null = null
let sessionStore: ReturnType<typeof createEmployeeSessionStore> | null = null
let mailboxStore: ReturnType<typeof createMailboxStore> | null = null
let taskBoardStore: ReturnType<typeof createTaskBoardStore> | null = null
let chatStore: ReturnType<typeof createChatStore> | null = null
// P0-2：群聊历史摘要缓存（超窗历史 LLM 摘要的持久缓存；mailbox 投喂与删消息失效共用）。
let teamDigestStore: ReturnType<typeof createTeamDigestStore> | null = null
let meetingStore: ReturnType<typeof createMeetingStore> | null = null
let auditStore: ReturnType<typeof createAuditStore> | null = null
let imBridgeStore: ReturnType<typeof createImBridgeStore> | null = null
let leadIntentStore: ReturnType<typeof createLeadIntentStore> | null = null
let employeeMarketStore: IEmployeeMarketStore | null = null
let routineStore: ReturnType<typeof createRoutineStore> | null = null
// P1-0（方案 A 员工侧先行）：会话维度消息镜像 DAO 与长会话统一存储（IMessageStore / ISessionMapStore）。
let sessionMessageStore: ReturnType<typeof createSessionMessageStore> | null = null
// 2026-11-12：单聊「零模型本地应答」记录 DAO（问候类回执切页/刷新要能回显）。
let dmReplyStore: ReturnType<typeof createDmReplyStore> | null = null
let longConvMessageStore: IMessageStore | null = null
let longConvSessionMapStore: ISessionMapStore | null = null
/** QQ 通道（无凭据时不创建连接；module 级持有便于 60s 巡检 sync 与卸载 stop）。 */
let qqChannel: QqChannel | null = null

/** 取员工 DAO（未初始化返回 null —— 调用方惰性处理，不抛）。 */
export function getEmployeeStore() { return employeeStore }
/** 取团队 DAO（未初始化返回 null）。 */
export function getTeamStore() { return teamStore }
/** 取 skill DAO（未初始化返回 null）。 */
export function getSkillStore() { return skillStore }
/** 取员工会话映射 DAO（未初始化返回 null；S6 装配）。 */
export function getEmployeeSessionStore() { return sessionStore }
/** 取 mailbox DAO（未初始化返回 null；S11 装配）。 */
export function getMailboxStore() { return mailboxStore }
/** 取共享任务板 DAO（未初始化返回 null；S14 装配）。 */
export function getTaskBoardStore() { return taskBoardStore }
/** 取团队聊天室 DAO（未初始化返回 null；S18 装配）。 */
export function getChatStore() { return chatStore }
/** 取会议室 DAO（未初始化返回 null；S19 装配）。 */
export function getMeetingStore() { return meetingStore }
/** 取审计 DAO（未初始化返回 null；S22 装配；employeeId + userId 双记留痕）。 */
export function getAuditStore() { return auditStore }
/** 取 IM 桥接映射 DAO（未初始化返回 null；S25 装配）。 */
export function getImBridgeStore() { return imBridgeStore }
/** 取 Lead 意图 DAO（未初始化返回 null；S26b 装配）。 */
export function getLeadIntentStore() { return leadIntentStore }
/** 取员工市场 DAO（未初始化返回 null；S27 装配）。 */
export function getEmployeeMarketStore() { return employeeMarketStore }
/** P1-0：取会话维度消息镜像 DAO（未初始化返回 null；方案 A 双写/读权威）。 */
export function getSessionMessageStore() { return sessionMessageStore }
/** P1-0：取长会话统一消息存储（IMessageStore 员工实现；未初始化返回 null）。 */
export function getLongConversationMessageStore() { return longConvMessageStore }
/** P1-0：取长会话统一会话映射存储（ISessionMapStore 员工实现；未初始化返回 null）。 */
export function getLongConversationSessionMapStore() { return longConvSessionMapStore }

/** S27：读 market/digital-employees.json（正式配置）→ seed 差异插入内置模板。
 *  配置缺失/损坏不阻断装配（warn 跳过，市场页空列表可接受）。
 *  路径：优先运行时配置目录 `~/.dasep/config/market/`（生产安装器 / dev-all
 *  ensureRuntimeConfig 统一拷贝；DSH 进程 cwd 在 vendor/deepseek-harness，
 *  cwd 相对路径解析成 vendor 下必 miss —— 2026-10-28 修复），老 cwd 路径仅作兜底。 */
export function seedMarketTemplatesFromConfig(store: IEmployeeMarketStore): Promise<number> {
  const runtimePath = join(getConfigRoot(), 'market', 'digital-employees.json')
  const configPath = existsSync(runtimePath)
    ? runtimePath
    : join(process.cwd(), 'config', 'market', 'digital-employees.json')
  if (!existsSync(configPath)) {
    log().warn(`数字员工市场配置缺失，跳过内置模板：${configPath}`, { where: `${WHERE.file}#seedMarketTemplatesFromConfig()` })
    return Promise.resolve(0)
  }
  let raw: string
  try {
    raw = readFileSync(configPath, 'utf8')
  } catch (err) {
    log().warn(`数字员工市场配置读取失败：${String(err)}`, { where: `${WHERE.file}#seedMarketTemplatesFromConfig()` })
    return Promise.resolve(0)
  }
  let parsed: { employees?: MarketSeedItem[] }
  try {
    parsed = JSON.parse(raw) as { employees?: MarketSeedItem[] }
  } catch (err) {
    log().warn(`数字员工市场配置 JSON 解析失败：${String(err)}`, { where: `${WHERE.file}#seedMarketTemplatesFromConfig()` })
    return Promise.resolve(0)
  }
  if (!Array.isArray(parsed.employees) || parsed.employees.length === 0) return Promise.resolve(0)
  return store.seedTemplates(parsed.employees)
}

/**
 * 订阅可选的 `pluginManager` 服务（插件市场的列表 / 启停用）。
 *
 * 为什么不放进顶层 `export const inject`：cordis 的 inject 只有 required 语义，缺服务会让
 * 整个 fiber 停在 PENDING —— 数字员工的库都会起不来。这里用 `ctx.inject` 开内层 fiber：
 * 服务就绪时回调；未就绪则静默（plugin/* 方法返回「未就绪」，不影响员工其它能力）。
 */
function subscribePluginManager(ctx: ModuleRpcContext, onReady: (m: PluginManagerLike) => void): void {
  const injectFn = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (child: unknown) => void) => unknown
  }).inject
  if (typeof injectFn !== 'function') return
  try {
    void injectFn.call(ctx, ['pluginManager'], (child: unknown) => {
      const manager = (child as { pluginManager?: PluginManagerLike }).pluginManager
      if (manager !== undefined) onReady(manager)
    })
  } catch (err) {
    log().warn(`pluginManager 订阅失败，插件市场保持未就绪：${String(err)}`, { where: `${WHERE.file}#subscribePluginManager()` })
  }
}

/** P1(S29) 内置 Lead 模板名（与 config/market/digital-employees.json 的 builtin 条目一致；兜底文案在下方）。 */
const BUILTIN_LEAD_NAME = '管家'

/**
 * 内置管家的**初始默认配置**（2026-11-12 用户口径：内置即可用、可写入、权限相关能力配齐）。
 *
 * 管家是随软件安装自动装配的系统员工，用户没机会在向导里勾能力，因此默认值必须一次给够：
 *  - 文件读写沿用普通员工默认（fsRead + fsWrite 两组）；
 *  - **shell / codeExec 必给**：harness 的 fs 工具集没有 delete，删文件只能走命令行；
 *    之前只读档 + 无 pwsh ⇒ 越界/危险操作连工具都调不出来，审批条自然弹不出（见当日记忆）；
 *  - 委派/协作与交互常备：管家要分派任务、向真人提问。
 * 权限档给 `workspace-write` 而非 `read-only`：read-only 矩阵 `approval:never`/`shell:hide`，
 * 该档设计上就不弹审批；工作区可写档才会把危险动作交给真人裁决。
 * ⚠️ 这里只列**真实工具名**（装配按名裁剪），不要写 toolGroups 组名——组名只有 RPC 保存时才展开。
 */
const BUILTIN_LEAD_DEFAULT_SANDBOX_MODE = 'workspace-write'
const BUILTIN_LEAD_DEFAULT_CAPABILITIES: readonly string[] = [
    // 文件系统 · 读 / 写
    'read', 'read_image', 'grep', 'glob', 'write', 'edit', 'str_replace_editor',
    // 命令 / 代码执行（权限相关：删文件、越界写、危险命令都从这里发起，由闸门决定要不要审批）
    'pwsh', 'bash', 'run_code',
    // 联网
    'web_fetch',
    // 委派与协作
    'subagent', 'subagent_fork', 'send_message', 'interrupt_agent', 'list_agents',
    // 交互
    'ask_user_question', 'present',
    // 2026-11-26 用户口径：协作工具不再靠代码无条件豁免 —— 管家首次安装就把 18 项协作/派活
    // 工具全部勾进白名单（真源 DEFAULT_LEAD_COLLAB_CAPABILITIES = collab-contract 全集）。
    ...DEFAULT_LEAD_COLLAB_CAPABILITIES,
]

/**
 * 旧版内置管家默认（11-12 之前）。只用于识别「真人从未改过配置」的老库并做**一次性**升级：
 * 能力白名单恰好是这 5 项、且权限档仍是 read-only ⇒ 判为旧默认；改过任一项就完全不动，
 * 避免把用户手工收紧/放宽过的配置覆盖回去。
 */
const LEGACY_BUILTIN_LEAD_CAPABILITIES: readonly string[] = ['read', 'write', 'edit', 'web_fetch', 'subagent']

/** P1(S29) 兜底模板（config 缺失/损坏时用，保证全新库首启必有可用 Lead）。 */
const BUILTIN_LEAD_FALLBACK = {
    role: '系统内置团队管家（Lead）：接收真人意图，判断任务还是讨论；任务是拆解目标、选定最合适的成员指派、跟进进度与风险，及时向真人上报状态',
    persona:
        '你是团队的系统管家（Lead）。收到真人消息先判断是「任务」还是「讨论」：讨论直接回复观点；' +
        '任务则拆成可执行的子任务，回复时 @ 最合适的成员（用 @员工名），并说明分派理由与先后顺序。' +
        '你主动跟进各成员的任务进展与卡点，风险和完成情况及时向真人汇报。' +
        '你只做意图判定、拆解、选人指派与跟进上报，绝不自己读文档、写代码、产出交付文件或替成员完成任务，' +
        '也绝不把自己的名字填进 task_assign 的 assignee；缺人就 employee_create 建新员工再派活。决策果断，尊重成员专业判断。',
    /** P4(S32)：兜底语义标签（config 模板缺失时，保证内置 Lead 也有选人标签）。 */
    tags: ['团队协调', '任务分派', '进度管理'],
} as const

/** JSON 数组字符串 → 语义标签（解析失败/空 → undefined，交由调用方兜底）。 */
function parseTags(raw: string | null | undefined): string[] | undefined {
    if (raw === null || raw === undefined || raw === '') return undefined
    try {
        const v: unknown = JSON.parse(raw)
        if (!Array.isArray(v)) return undefined
        const tags = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
        return tags.length > 0 ? tags : undefined
    } catch (err) {
        // 标签 JSON 解析失败 → 调用方退回兜底标签（不阻断 Lead 装配）。
        log().warn(`数字员工市场模板标签解析失败，退回兜底标签：${String(err)}`, { where: `${WHERE.file}#parseTags()` })
        return undefined
    }
}

/**
 * 把老库里「仍是旧默认」的内置管家升级到 11-12 新默认（能力白名单 + 可写权限档）。
 *
 * 为什么需要：ensureBuiltinLead 只在管家缺失时创建，已装用户重启不会重写配置；只改新建分支
 * 的话老用户永远拿不到新默认。判据刻意保守——能力清单恰好等于旧 5 项且权限档仍是 read-only
 * 才动，用户手工改过任一项就完全跳过（被停用的也只改配置、不改 status）。
 * 升级后条件不再成立 ⇒ 天然幂等，不会每次启动重复写库。
 */
async function upgradeBuiltinLeadDefaults(
    db: { query<T>(sql: string, params?: unknown[]): Promise<T[]> },
    store: NonNullable<typeof employeeStore>,
    row: { id: string; name: string; sandbox_mode: string | null },
): Promise<void> {
    if (row.sandbox_mode !== 'read-only') return
    const capRows = await db.query<{ tool_name: string }>(
        'SELECT tool_name FROM dasep_employee_capability WHERE employee_id = ?', [row.id],
    )
    const caps = capRows.map((r) => r.tool_name)
    const isLegacy = caps.length === LEGACY_BUILTIN_LEAD_CAPABILITIES.length
        && LEGACY_BUILTIN_LEAD_CAPABILITIES.every((c) => caps.includes(c))
    if (!isLegacy) return
    try {
        await store.upsert({
            id: row.id,
            name: row.name,
            capabilityAllowlist: [...BUILTIN_LEAD_DEFAULT_CAPABILITIES],
            sandboxMode: BUILTIN_LEAD_DEFAULT_SANDBOX_MODE,
        })
        log().info('内置管家默认配置已升级（能力白名单 + 可写权限档）', {
            where: `${WHERE.file}#upgradeBuiltinLeadDefaults()`,
            fields: { employeeId: row.id, caps: BUILTIN_LEAD_DEFAULT_CAPABILITIES.length, sandboxMode: BUILTIN_LEAD_DEFAULT_SANDBOX_MODE },
        })
    } catch (err) {
        // 名称/昵称查重等偶发冲突不该被外层误报成「内置 Lead 装配失败」，也不阻断启动。
        log().warn(`内置管家默认配置升级失败（不影响启动，下次重试）：${String(err)}`, {
            where: `${WHERE.file}#upgradeBuiltinLeadDefaults()`,
            fields: { employeeId: row.id },
        })
    }
}

/**
 * 2026-11-26 一次性迁移：给存量员工补齐协作/派活工具白名单。
 *
 * 背景：协作工具此前不在设置页下拉里、由装配层无条件豁免注入 —— 于是存量员工的
 * `dasep_employee_capability` 里**一项都没有**。取消豁免后若不迁移，所有存量员工瞬间失去
 * 汇报/查单/群聊能力。本迁移按「缺什么补什么、绝不动用户已选的项」追加：
 *  - Lead（kind='lead'）：补 18 项（8 协作 + 10 派活）；
 *  - 普通员工：补 8 项协作面（不含 Lead 专属，执行层本来也会拒）。
 *
 * 只跑一次：marker 落在自建表 dasep_employee_collab_migration（INSERT OR IGNORE 幂等）。
 * 之后用户手工取消某个勾选 → 下次启动**不会**被加回来（尊重「完全按当前设置来」）。
 */
async function migrateCollabCapabilities(
    db: { query<T>(sql: string, params?: unknown[]): Promise<T[]>; exec(sql: string, params?: unknown[]): Promise<void> },
    store: NonNullable<typeof employeeStore>,
): Promise<void> {
    const MARKER = 'collab-capabilities-v1-20261126'
    // 2026-11-27：新协作工具铺开。v1 marker 已 applied 的存量员工不会再跑 v1 补齐，
    // 所以「新建员工默认勾选」改动对老员工不生效 —— 员工会话里调 routine_manage 直接
    // 被 employee-assembly 白名单 deny（协作面实测 0 条职责的根因）。
    // 这里只补**显式列出的新工具**，不重跑整份 DEFAULT_* （否则用户手工取消的旧工具会被加回来）。
    const NEW_TOOLS_SINCE_V1 = ['routine_manage']
    const MARKER_NEW = 'collab-capabilities-v2-routine-20261127'
    // v3（2026-12-03）：Lead 能力表新增 employee_create（建人/补录）。v1 marker 已 applied 的存量
    // 内置管家不会重跑全量默认，后加的 Lead 工具因此一直缺；这里按「缺什么补什么」单独回填，
    // 绝不动用户已取消勾选的项（与 v2 同款，独立 marker，失败下次启动重试）。
    const NEW_TOOLS_SINCE_V3 = ['employee_create']
    const MARKER_V3 = 'collab-capabilities-v3-employee-create-20261203'
    try {
        await db.exec('CREATE TABLE IF NOT EXISTS dasep_employee_collab_migration (marker TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
        const rows = await db.query<{ id: string; kind: string | null }>('SELECT id, kind FROM dasep_employee')
        const done = await db.query<{ marker: string }>('SELECT marker FROM dasep_employee_collab_migration WHERE marker = ?', [MARKER])
        if (done.length === 0) {
            let changed = 0
            for (const row of rows) {
                const wanted = row.kind === 'lead' ? DEFAULT_LEAD_COLLAB_CAPABILITIES : DEFAULT_COLLAB_CAPABILITIES
                const detail = await store.get(row.id)
                if (detail === undefined) continue
                const have = new Set<string>(detail.capabilityAllowlist)
                const add = wanted.filter((tool) => !have.has(tool))
                if (add.length === 0) continue
                try {
                    await store.upsert({ id: row.id, name: detail.name, capabilityAllowlist: [...have, ...add] })
                    changed += 1
                } catch (err) {
                    log().warn(`员工协作白名单迁移：单个员工补齐失败，跳过（不影响启动）：${String(err)}`, {
                        where: `${WHERE.file}#migrateCollabCapabilities()`,
                        fields: { employeeId: row.id },
                    })
                }
            }
            await db.exec('INSERT OR IGNORE INTO dasep_employee_collab_migration (marker, applied_at) VALUES (?, ?)', [MARKER, Date.now()])
            log().info('员工协作/派活工具白名单迁移完成（一次性）', {
                where: `${WHERE.file}#migrateCollabCapabilities()`,
                fields: { employees: rows.length, changed },
            })
        }

        // v2：只给存量员工补新增工具（含内置 Lead），各自独立 marker，失败下次启动重试。
        const doneNew = await db.query<{ marker: string }>('SELECT marker FROM dasep_employee_collab_migration WHERE marker = ?', [MARKER_NEW])
        if (doneNew.length === 0) {
            let changed = 0
            for (const row of rows) {
                const detail = await store.get(row.id)
                if (detail === undefined) continue
                const have = new Set<string>(detail.capabilityAllowlist)
                const add = NEW_TOOLS_SINCE_V1.filter((tool) => !have.has(tool))
                if (add.length === 0) continue
                try {
                    await store.upsert({ id: row.id, name: detail.name, capabilityAllowlist: [...have, ...add] })
                    changed += 1
                } catch (err) {
                    log().warn(`员工新工具白名单迁移：单个员工补齐失败，跳过（不影响启动）：${String(err)}`, {
                        where: `${WHERE.file}#migrateCollabCapabilities.v2()`,
                        fields: { employeeId: row.id },
                    })
                }
            }
            await db.exec('INSERT OR IGNORE INTO dasep_employee_collab_migration (marker, applied_at) VALUES (?, ?)', [MARKER_NEW, Date.now()])
            log().info('员工新协作工具白名单迁移完成（一次性）', {
                where: `${WHERE.file}#migrateCollabCapabilities.v2()`,
                fields: { employees: rows.length, changed, added: NEW_TOOLS_SINCE_V1 },
            })
        }

        // v3：补 Lead 专属的 employee_create（建人/补录）。只给 kind='lead' 回填，普通员工不挂。
        const doneV3 = await db.query<{ marker: string }>('SELECT marker FROM dasep_employee_collab_migration WHERE marker = ?', [MARKER_V3])
        if (doneV3.length === 0) {
            let changed = 0
            for (const row of rows) {
                if (row.kind !== 'lead') continue
                const detail = await store.get(row.id)
                if (detail === undefined) continue
                const have = new Set<string>(detail.capabilityAllowlist)
                const add = NEW_TOOLS_SINCE_V3.filter((tool) => !have.has(tool))
                if (add.length === 0) continue
                try {
                    await store.upsert({ id: row.id, name: detail.name, capabilityAllowlist: [...have, ...add] })
                    changed += 1
                } catch (err) {
                    log().warn(`员工 Lead 建人工具白名单迁移：单个员工补齐失败，跳过（不影响启动）：${String(err)}`, {
                        where: `${WHERE.file}#migrateCollabCapabilities.v3()`,
                        fields: { employeeId: row.id },
                    })
                }
            }
            await db.exec('INSERT OR IGNORE INTO dasep_employee_collab_migration (marker, applied_at) VALUES (?, ?)', [MARKER_V3, Date.now()])
            log().info('员工 Lead 建人工具白名单迁移完成（一次性）', {
                where: `${WHERE.file}#migrateCollabCapabilities.v3()`,
                fields: { employees: rows.length, changed, added: NEW_TOOLS_SINCE_V3 },
            })
        }
    } catch (err) {
        // 迁移失败不阻断启动；marker 未写入 → 下次启动重试。
        log().warn(`员工协作白名单迁移失败（下次启动重试）：${String(err)}`, {
            where: `${WHERE.file}#migrateCollabCapabilities()`,
        })
    }
}

/**
 * P1(S29)：确保系统内置 Lead 存在（幂等）。
 *
 * - 查 `is_builtin=1 AND kind='lead'`：存在（含被停用）→ 不重建；仅当配置仍是旧默认时
 *   做一次能力/权限档升级（11-12），停用状态等真人设置一律尊重；
 * - 缺失 → 从市场模板（name=BUILTIN_LEAD_NAME）取文案；模板缺失用内置兜底文案；
 *   名字被普通员工占用 → 自动加序号（系统协调者 2…）；upsert 写 kind='lead' + isBuiltin=true，
 *   并一次性落好「能力白名单 + workspace-write 权限档」，初始安装即开箱可用。
 * - 失败不阻断装配（warn；下次启动重试——「内置 Lead 一定存在」由每次启动兜底）。
 */
async function ensureBuiltinLead(db: { query<T>(sql: string, params?: unknown[]): Promise<T[]> }, store: NonNullable<typeof employeeStore>): Promise<void> {
    try {
        const existing = await db.query<{ id: string; name: string; sandbox_mode: string | null }>(
            "SELECT id, name, sandbox_mode FROM dasep_employee WHERE is_builtin = 1 AND kind = 'lead' LIMIT 1",
        )
        const found = existing[0]
        if (found !== undefined) {
            await upgradeBuiltinLeadDefaults(db, store, found)
            return
        }
        // 模板文案：优先市场 seed（config/market/digital-employees.json），缺失用兜底。
        const tplRows = await db.query<{ id: string; role: string | null; persona: string | null; capability_tags: string | null }>(
            'SELECT id, role, persona, capability_tags FROM dasep_employee_market WHERE name = ? AND source = ? LIMIT 1',
            [BUILTIN_LEAD_NAME, 'bundled'],
        )
        const role = tplRows[0]?.role ?? BUILTIN_LEAD_FALLBACK.role
        const persona = tplRows[0]?.persona ?? BUILTIN_LEAD_FALLBACK.persona
        // P4(S32)：模板语义标签（选人匹配用）。老库缺列 → undefined，解析回落兜底标签。
        const tags = parseTags(tplRows[0]?.capability_tags) ?? BUILTIN_LEAD_FALLBACK.tags
        // 名字占用（普通员工先占了「系统协调者」）→ 加序号，保证内置 Lead 必建。
        const taken = new Set((await db.query<{ name: string }>('SELECT name FROM dasep_employee')).map((r) => r.name))
        let name = BUILTIN_LEAD_NAME
        let suffix = 2
        while (taken.has(name)) {
            name = `${BUILTIN_LEAD_NAME} ${suffix}`
            suffix += 1
        }
        const created = await store.upsert({
            name,
            role,
            persona,
            model: '',
            capabilityAllowlist: [...BUILTIN_LEAD_DEFAULT_CAPABILITIES],
            sandboxMode: BUILTIN_LEAD_DEFAULT_SANDBOX_MODE,
            capabilityTags: [...tags],
            kind: 'lead',
            isBuiltin: true,
            marketTemplateId: tplRows[0]?.id ?? null,
        })
        log().info(`内置 Lead 已装配：「${created.name}」（id=${created.id}）`, { where: `${WHERE.file}#ensureBuiltinLead()` })
    } catch (err) {
        log().warn(`内置 Lead 装配失败（下次启动重试）：${String(err)}`, { where: `${WHERE.file}#ensureBuiltinLead()` })
    }
}

/** P2(S30)：把员工协作工具注册进 DSH ctx.tools（tools 未透传 → 跳过并 warn，员工会话退化）。 */
function registerCollabTools(ctx: ModuleRpcContext, deps: Parameters<typeof createEmployeeCollabTools>[0]): void {
    const registry = (ctx as unknown as { tools?: CollabToolRegistry }).tools
    if (registry === undefined || typeof registry.register !== 'function') {
        log().warn('DSH tools 服务未透传，员工协作工具未注册（员工无法回报进度/发言）', { where: `${WHERE.file}#registerCollabTools()` })
        return
    }
    const tools = createEmployeeCollabTools(deps)
    for (const tool of tools) {
        try {
            registry.register(tool)
        } catch (err) {
            // 单工具注册失败（如重名）不阻断其余：员工少一个工具优于整体退化。
            log().warn(`协作工具注册失败：${tool.name}（${String(err)}）`, { where: `${WHERE.file}#registerCollabTools()` })
        }
    }
    log().info(`员工协作工具已注册：${tools.map((t) => t.name).join(', ')}`, { where: `${WHERE.file}#registerCollabTools()` })
}

/** 装配：打开库 → 幂等建表 → 创建 DAO 单例 → 挂载 RPC channel。
 * @returns 卸载函数（卸路由 + 关连接 + 置空单例）。生命周期由装配器（dasep-module-backend
 *  host 插件）收集，不在 apply 内自行接入 cordis effect。 */
export async function apply(ctx: ModuleRpcContext): Promise<() => Promise<void>> {
  log().info('数字员工模块 activate 开始', { where: `${WHERE.file}#apply()` })
  const dbPath = resolveDbPath()
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = createAppDbAt(dbPath)
  await db.open()
  const employeeCreated = await ensureDigitalEmployeeSchema(db)
  // 员工 skill 引用硬拒读 dasep_skill：确保表存在（幂等，宿主 skill 安装器已 ensure 过则跳过）。
  await ensureSkillSchema(db)
  employeeStore = createEmployeeStore(db)
  teamStore = createTeamStore(db)
  skillStore = createSkillStore(db)
  sessionStore = createEmployeeSessionStore(db)
  mailboxStore = createMailboxStore(db)
  // F5（2026-10-31）：回收冷却时长现读设置（改配置下一轮巡检/认领即生效，无需重启）。
  taskBoardStore = createTaskBoardStore(db, {
    reclaimCooldownMs: () => getEmployeeModuleSettings().sla.reclaimCooldownMinutes * 60_000,
  })
  // P1-1：聊天室消息入库上限参数化（现读配置，改配置下一轮即生效；缺省 2000 等价现状）。
  chatStore = withTeamImMirror(createChatStore(db, { contentMaxChars: () => getEmployeeModuleSettings().longConversation.dialog.chatMessageMaxChars }), () => qqChannel)
  // P0-2：群聊历史摘要缓存 DAO（摘要组件注入 mailbox 投喂链路；删消息时由 RPC 置失效）。
  teamDigestStore = createTeamDigestStore(db)
  // 群聊 FIFO 待办队列（2026-11-03 Router）：员工忙时纯 @ 新需求入队（可见性层）。
  const inboxQueueStore = createInboxQueueStore(db)
  // 群聊 Router L1：便宜模型判归属（模型取团队 Lead 的 routerModel，空则壳侧全局默认）。
  const teamChatRouter = createTeamChatRouterService()
  // 2026-11-07：SLA 催办的意图缓存（按 taskId，判过一次不重复烧模型）。
  // 只用来拦「不是真任务」的催办，不改任何任务数据 —— 历史僵尸任务保持原状。
  const slaTitleIntent = new Map<string, 'task' | 'chat'>()
  // 2026-11-09：标题判定失败后的**下次重试时刻**（按 taskId，10 分钟）。
  // 判不出来 ≠ 不是任务，也 ≠ 是任务：本轮跳过且不写结论缓存，等模型恢复后重新判定；
  // 节流只为不重复烧模型，不改任何任务数据。
  const SLA_PROBE_RETRY_MS = 10 * 60_000
  const slaProbeNextAt = new Map<string, number>()
  // P1-0（方案 A 员工侧先行）：会话维度消息镜像 DAO + 长会话统一存储（IMessageStore / ISessionMapStore）。
  sessionMessageStore = createSessionMessageStore(db)
  // 2026-11-12：单聊零模型本地应答记录（问候类不落 DSH，必须自有一份可查询记录）。
  // 2026-11-13 升级：同一张表承载「本地后台任务」的状态与结果，runner 与 DAO 共用一份实例。
  const dmReplyDao = createDmReplyStore(db)
  dmReplyStore = dmReplyDao
  const dmJobRunner = createDmJobRunner(dmReplyDao)
  longConvMessageStore = createEmployeeMessageStore({
    chat: chatStore,
    sessionMessages: sessionMessageStore,
    sessions: sessionStore,
  })
  meetingStore = createMeetingStore(db)
  auditStore = createAuditStore(db)
  imBridgeStore = createImBridgeStore(db)
  leadIntentStore = createLeadIntentStore(db)
  employeeMarketStore = createEmployeeMarketStore(db)
  // 2026-11-07：dasep_personal_task 停止写入。单聊派活统一落共享任务板 dasep_task
  // （originKind='chat'），复用 SLA / 终态 / 交付物校验 / 单聊任务列表。旧表与 DAO 保留，
  // 历史数据不删不改；本模块不再装配 personalTaskStore 实例。
  // S27：内置市场模板（config/market/digital-employees.json，差异插入幂等）
  const seeded = await seedMarketTemplatesFromConfig(employeeMarketStore)
  if (seeded > 0) log().info(`数字员工市场：内置 ${seeded} 个模板`, { where: `${WHERE.file}#apply()` })
  // 默认工作空间迁移（2026-10-30）：存量团队 workspace_path 为空 → 补 `~/.dasep/workspaces/team-<名slug>/`
  // 并落库（用户口径「没有就取默认位置」）。异步执行不阻塞 apply；失败只 warn（resolver 里还有
  // 同构的兜底计算，新会话仍能拿到默认空间）。手动配过空间的团队永远不动。
  void (async () => {
    try {
      const teams = await teamStore.list()
      let fixed = 0
      for (const t of teams) {
        if (cleanWorkspacePath(t.workspacePath) !== undefined) continue
        const dir = defaultTeamWorkspace(t.name)
        if (!ensureDir(dir)) continue
        // 不走 teamStore.upsert：它是全字段覆盖语义（会把 lead/routing_policy 等未传字段抹成空），
        // 迁移只动 workspace_path 一列。
        await db.exec('UPDATE dasep_team SET workspace_path = ?, updated_at = ? WHERE id = ?', [dir, Date.now(), t.id])
        fixed += 1
        log().info('团队补默认工作空间', { where: `${WHERE.file}#apply()`, teamId: t.id, name: t.name, dir })
      }
      if (fixed > 0) log().info(`默认工作空间迁移完成：补了 ${fixed} 个团队`, { where: `${WHERE.file}#apply()` })
    } catch (err) {
      log().warn('默认工作空间迁移失败（新会话仍走 resolver 兜底默认值）', { where: `${WHERE.file}#apply()`, error: String(err) })
    }
  })()
  // S6 员工会话装配：窄化 DSH 进程内 sessions 服务（未装配 → openChat 明确报错，不写悬空映射）。
  // 会话工作空间（2026-11-27 口径）：群里 = 群级工作空间 —— 任务会话与团队群聊都用**团队根**
  // （任务会话此前用 tasks/<taskId8>-<标题>/ 子目录，与 prompt 的群工作空间打架 → 写群根弹审批）；
  // 员工单聊用 `~/.dasep/workspaces/employee-<员工UUID>/` 个人空间。
  const resolveWorkspaceCwd = createWorkspaceResolver({ teams: teamStore, taskBoard: taskBoardStore })
  const sessionService = createEmployeeSessionService({
    employees: employeeStore,
    sessions: sessionStore,
    getDshSessions: () => getSessionsService(ctx),
    // 员工会话落沙箱档时要读团队档（「只收窄」上限）。
    teams: teamStore,
    resolveWorkspaceCwd,
    // 重开会话时读任务卡片给新会话补课（2026-10-29）。
    taskBoard: taskBoardStore,
    // P1-0 双写镜像：DSH 受理成功 → SQLite（IMessageStore.append；fail-open）。
    messages: longConvMessageStore ?? undefined,
    // P1-2b 真摘要交接：按旧 sessionId 读档案消息（开关默认关，不开零行为变化）+ LLM 成本记账。
    sessionMessages: sessionMessageStore ?? undefined,
    onRebuildSummaryBilling: (b) =>
      recordMemoryBilling(auditStore, {
        action: MEMORY_BILLING_ACTIONS.summarize,
        actorKind: 'employee',
        employeeId: b.employeeId,
        userId: 'user:local',
        kind: 'rebuild-handover',
        inputChars: b.inputChars,
        outputChars: b.outputChars,
      }),
  })
  // P1-0（方案 A 员工侧先行）：ISessionMapStore 员工实现 —— 未登记会话经既有打开链路幂等建会话。
  // team 维度（群维度子会话）无公共打开入口，resolve 时若未登记抛错（经 sendTeamChat 建立）。
  longConvSessionMapStore = createEmployeeSessionMapStore({
    sessions: sessionStore,
    sessionMessages: sessionMessageStore,
    open: async (mapKey: SessionMapKey) => {
      if (mapKey.scenario === 'task') {
        const opened = await sessionService.openTaskChat(mapKey.owner, mapKey.contextKey)
        return { sessionId: opened.sessionId, mapKey }
      }
      if (mapKey.scenario === 'chat') {
        const opened = await sessionService.openChat(mapKey.owner)
        return { sessionId: opened.sessionId, mapKey }
      }
      throw new Error('[dasep-storage] ISessionMapStore.resolve：team 维度会话请经 sendTeamChat 建立（无独立打开入口）')
    },
  })
  // G1（2026-11-01）常驻职责：store + 调度器。
  // 调度器**不另建 timer**，挂在下面 60s 巡检的同一个 tick 上（与 SLA / 容错闭环同款纪律：
  // 多 timer 竞态是这个模块踩过的坑）。总开关在 employeeModule.routine，tick 里按开关短路。
  routineStore = createRoutineStore(db)
  const routineScheduler = createRoutineScheduler({
    routines: routineStore,
    // 唤醒 = 以该员工身份往它自己的主线会话投一条排队消息（不打断正在跑的那一轮）。
    run: (routine, trigger, event) =>
      runRoutine({ employees: employeeStore!, sessions: sessionService }, routine, trigger, event),
    // 现读设置：改 config.yml 下一轮即生效，与其它 tick 消费点同口径（不缓存）。
    settings: () => getEmployeeModuleSettings().routine,
  })
  // 员工授权聚合（2026-10-29）：任务板「等待授权」区块 + Lead 代批共用同一套策略判定。
  const approvalService = createEmployeeApprovalService({    sessions: sessionStore,
    employees: employeeStore,
    teams: teamStore,
    taskBoard: taskBoardStore,
    // T4（2026-10-31）：授权超时不再静默 —— 落审计 + 团队聊天室回执，让人知道「谁因没及时点授权而失败」。
    // 员工侧无需额外回执：超时会解除工具调用的等待，DSH 会把「被拒绝」直接返回给那一轮（员工看得见原因）。
    onExpired: async (item, waitedMs) => {
      const waitedMin = Math.max(1, Math.round(waitedMs / 60_000))
      await auditStore?.record({
        actorKind: 'human',
        employeeId: item.employeeId,
        userId: 'user:local',
        teamId: item.teamId,
        action: 'approval/timeout-reject',
        target: item.toolName,
        detailJson: JSON.stringify({
          askId: item.id,
          sessionId: item.sessionId,
          taskId: item.taskId,
          escalation: item.escalation,
          waitedMinutes: waitedMin,
        }),
      })
      if (item.teamId === null || item.teamId === '') return
      const who = item.employeeName ?? '员工'
      const where = item.taskTitle === null ? '' : `（任务「${item.taskTitle}」）`
      try {
        await chatStore?.send({
          teamId: item.teamId,
          senderKind: 'human',
          senderId: SYSTEM_SENDER_ID,
          senderName: '授权中枢',
          content: `⏱ ${who}${where}申请的「${item.toolName}」授权等待 ${waitedMin} 分钟无人处理，已按拒绝处理。若该操作确实需要，请在任务板重新发起授权。`,
        })
      } catch (err) {
        // 回执失败属可见性降级，不影响已有审计（审计是追责底稿）。
        log().warn(`授权超时回执发送失败（可见性降级，审计已落）：${String(err)}`, { where: `${WHERE.file}#apply()` })
      }
    },
  })
  // 员工会话没有聊天窗 → 全部登记为「无 UI 会话」，授权请求存活 30 分钟而不是 120s
  // （否则任务板还没轮询到就被静默判拒）。启动预热：库里已有的会话（含历史）一并登记。
  try {
    for (const sid of await sessionStore.listAllSessionIds()) markHeadlessSession(sid, true)
  } catch (err) {
    log().warn(`无 UI 会话预热失败（授权将按默认 120s 超时）：${String(err)}`, { where: `${WHERE.file}#apply()` })
  }
  // S12 员工间消息：mailbox 转发路由（enqueue 落盘 + 投递进员工会话 + 崩溃恢复）。
  // 运行中轮次登记（2026-10-30）：mailbox 投喂成功即记 `(teamId, 员工, 会话)`，
  // 群聊「执行中追加」（teamChatRunning/teamChatFollowup）读它定位正在执行的会话。
  // 进程内唯一实例：清账发生在另一个插件实例（employee-assembly 的终态监听），
  // 必须共享同一份登记表，否则「清掉」只是清了本实例的副本。
  const runningTurns = getEmployeeRunningTurns()
  const mailboxService = createEmployeeMailboxService({
    mailbox: mailboxStore,
    employees: employeeStore,
    sessions: sessionService,
    leadIntents: leadIntentStore,
    // 投喂任务/意图时附「团队最近讨论」摘要（员工被 @ 进来时唯一的前文来源）。
    chat: chatStore,
    // P0-2：群聊历史摘要缓存 → 投喂走「滑动窗口原文 + 历史 LLM 摘要」（配置 summary.enabled 可关）。
    digest: teamDigestStore,
    runningTurns,
    // P0-5：历史摘要 LLM 成本落 dasep_audit（memory/summarize；按团队归属，估算口径）。
    onDigestBilling: (b) =>
      recordMemoryBilling(auditStore, {
        action: MEMORY_BILLING_ACTIONS.summarize,
        actorKind: 'employee',
        employeeId: null,
        userId: 'user:local',
        teamId: b.teamId,
        kind: 'team-history',
        inputChars: b.inputChars,
        outputChars: b.outputChars,
      }),
  })
  // P1(S29)：内置 Lead 装配（幂等；失败不阻断，下次启动重试）。
  await ensureBuiltinLead(db, employeeStore)
  // 2026-12-04：孤儿目录 GC —— 必须排在 ensureBuiltinLead 之后（白名单要含内置 Lead），
  // 且 fire-and-forget：几秒的目录扫描不该拖慢 apply；内部全程 fail-open，任何异常只 warn。
  // 以 dasep_team / dasep_employee 的活体 id 为白名单，回收 teams/<id> / employees/<id> /
  // workspaces/employee-<id> 里「DB 已无此 id」的历史残留（DB 重置、绕过删除 RPC 都会留下）。
  // 开关：DASEP_EMPLOYEE_ORPHAN_GC=off 关闭 / =report 只报告不删；默认 clean。
  void (async () => {
    try {
      const gc = await runEmployeeOrphanGc(db)
      log().info('孤儿目录 GC 启动巡检完成', {
        where: `${WHERE.file}#apply()`,
        fields: { mode: gc.mode, aborted: gc.aborted, abortReason: gc.abortReason, deleted: gc.deleted, warnings: gc.warnings.length },
      })
    } catch (err) {
      log().warn('孤儿目录 GC 启动巡检失败（不阻断启动，下轮重启重试）', { where: `${WHERE.file}#apply()`, error: String(err) })
    }
  })()
  // 2026-11-26：存量员工协作/派活工具白名单一次性补齐（取消装配层无条件豁免的配套迁移）。
  await migrateCollabCapabilities(db, employeeStore)
  // 2026-11-09：内置「团队构建助手」技能：DB 种子 + 给管家补绑（含存量库）。
  // 必须排在 ensureBuiltinLead 之后，补绑才查得到管家行；内部 fail-open，不阻断启动。
  await ensureTeamBuilderSkill(skillStore, db)
  // P2(S30)：员工协作工具注册进 DSH ctx.tools（身份经 exec.agent 反查，desktop 零改动）。
  /**
   * 2026-11-09：一句话建团队的执行面。RPC 确认卡与 Lead 工具共用**同一份实现**：
   * preview 纯生成不写库；commit 先服务端校验，再在单个事务里落库。
   *
   * 能力清单来自权限矩阵、技能清单来自当前 dasep_skill 表，每次请求现读注入提示词；
   * 岗位与团队名一律由模型从用户自述推导，代码里没有任何行业词表或岗位模板。
   */
  /** 建团队链路独立 logger：与生成器 / 事务 / 种子同名，一次过滤即可拿到整条链路。 */
  const teamLog = () => getDefaultLogger('dasep-employee.team-provision')
  const listTeamBuilderSkills = async (): Promise<TeamBuilderSkillBrief[]> => {
    const store = skillStore
    if (store === null) return []
    try {
      const rows = await store.list()
      return rows
        .filter((s) => s.enabled && s.name !== TEAM_BUILDER_SKILL_NAME)
        .map((s) => ({ name: s.name, description: s.description }))
    } catch (err) {
      teamLog().warn('团队草案读取可用技能清单失败（本次按无技能生成）', {
        where: 'dasep-modules/dasep-employee/backend/src/index.ts#listTeamBuilderSkills',
        ...errorContext(err),
      })
      return []
    }
  }
  /**
   * 草案生成 + 服务端校验的唯一入口：确认卡、Lead 预览工具、RPC 都收敛到这里。
   * 每个出口都留一条结构化日志（开始 / 成功 / 失败 + 耗时 + 业务原文摘要），
   * 异常统一带 `errorContext`（错误文案 + stack）；模型链路黑盒时靠它取证。
   */
  const draftPreview = async (business: string, employeeId = '') => {
    const started = Date.now()
    const skills = await listTeamBuilderSkills()
    const where = 'dasep-modules/dasep-employee/backend/src/index.ts#draftPreview'
    /**
     * 2026-11-13 口径：草案生成是「当前员工的操作」（管家也是员工），模型按该员工设置；
     * 员工没设置 / 查不到 / 调用方没传 id → resolveEffectiveModel 回落「设置·模型与智能」
     * 主模型。过去这里直接用 getDistillLlm() 打桥默认，换员工模型完全不影响后台草案。
     */
    let employeeModel = ''
    if (employeeId !== '' && employeeStore !== null) {
      try {
        employeeModel = (await employeeStore.get(employeeId))?.model ?? ''
      } catch (err) {
        teamLog().warn('团队草案读取员工模型失败（回落主模型）', {
          where, employeeId, ...errorContext(err),
        })
      }
    }
    const llm = distillLlmForEmployee(employeeModel)
    const context = {
      businessChars: business.length,
      business: businessExcerpt(business),
      availableSkills: skills.length,
      llmReady: llm != null,
      employeeId,
      employeeModel: employeeModel === '' ? '(未设置→主模型)' : employeeModel,
    }
    teamLog().info('团队草案生成开始', { where, ...context })
    try {
      const draft = await buildTeamDraft(business, { llm, availableSkills: skills })
      teamLog().info('团队草案生成成功', {
        where,
        ...context, teamName: draft.teamName, employees: draft.employees.length,
        elapsedMs: Date.now() - started,
      })
      return draft
    } catch (err) {
      teamLog().error('团队草案生成失败', {
        where,
        ...context, elapsedMs: Date.now() - started, ...errorContext(err),
      })
      throw err
    }
  }
  /**
   * 2026-11-26 用户口径：**技能声明的工具不落库、不进工具下拉**。
   *
   * 唯一真源是壳侧技能包（`dasep-desktop/assets/skill-pack.json`）：host 在 apply 时用
   * `registerSkillOwnedTools`（globalThis + Symbol.for，与蒸馏 LLM 句柄同一通道）注册
   * 「所有技能声明的工具并集」解析函数。这里每次调用现取 ——
   * 两个插件的装配顺序不保证，apply 时一次性取快照若落空就永远落空。
   *
   * 为什么不用 ctx：ctx 不可写，往它上面加属性会抛
   * `cannot set property ... without provided setter`，把 host 的整个装配带崩
   * （2026-11-26 事故：员工会话退化成普通会话 + 团队草案报「当前没有可用模型」）。
   *
   * 取不到（未装壳桩 / pack 读失败）→ 空集 = 不剔除，写库照旧（不因缺这份清单挡住业务）。
   */
  const skillOwnedTools = (): ReadonlySet<string> => {
    const got = skillOwnedToolsSnapshot()
    return got.size === 0 ? EMPTY_TOOL_SET : got
  }
  const teamProvision = {
    preview: draftPreview,
    commit: async (draft: unknown) => {
      const started = Date.now()
      const where = 'dasep-modules/dasep-employee/backend/src/index.ts#teamProvision.commit'
      const raw = (typeof draft === 'object' && draft !== null && !Array.isArray(draft))
        ? draft as Record<string, unknown>
        : {}
      const context = {
        teamName: typeof raw.teamName === 'string' ? raw.teamName : '',
        employees: Array.isArray(raw.employees) ? raw.employees.length : 0,
        business: businessExcerpt(typeof raw.business === 'string' ? raw.business : ''),
      }
      teamLog().info('团队草案提交开始', { where, ...context })
      const v = validateTeamDraft(draft)
      if (!v.ok || v.draft === undefined) {
        teamLog().warn('团队草案校验拒绝（未写库）', {
          where,
          ...context, errors: v.errors, elapsedMs: Date.now() - started,
        })
        throw new Error(`团队草案不合法：${v.errors.join('；')}`)
      }
      try {
        const result = await provisionTeam(db, v.draft, skillOwnedTools)
        teamLog().info('团队创建落库成功', {
          where,
          ...context,
          teamId: result.teamId, teamName: result.teamName,
          employees: result.employees.length, memberCount: result.memberCount,
          elapsedMs: Date.now() - started,
        })
        // auditStore 是模块级可空单例，闭包里 TS 不保持收窄 → 先接成局部常量再判空。
        const audit = auditStore
        if (audit !== null) {
          void audit.record({
            actorKind: 'human', employeeId: null, userId: 'user:local',
            action: 'team-provision/commit', target: result.teamName, teamId: result.teamId,
            detailJson: JSON.stringify({
              teamId: result.teamId,
              employees: result.employees.length,
              memberCount: result.memberCount,
              business: v.draft.business.slice(0, 200),
            }),
          }).catch((err: unknown) => {
            teamLog().warn('团队创建审计落库失败（不阻断）', {
              where,
              ...context, teamId: result.teamId, ...errorContext(err),
            })
          })
        }
        return result
      } catch (err) {
        teamLog().error('团队创建落库失败（事务已回滚）', {
          where,
          ...context,
          teamName: v.draft.teamName, employees: v.draft.employees.length,
          elapsedMs: Date.now() - started,
          ...errorContext(err),
        })
        throw err
      }
    },
  }
  /**
   * 2026-11-13：把「一句话建团队」注册为本地后台任务。
   * 草案生成仍走 draftPreview（模型不可用/超时都会抛），但异常由 runner 统一归一化成
   * 管家回复文案落库；前端不再 await 一次 RPC，切页/刷新都不影响这一轮。
   */
  dmJobRunner.register(createTeamDraftJobSpec(draftPreview))
  // DSH 重启后接管上一轮没跑完的 pending：标失败终态，前端不会永远显示「正在生成…」。
  void dmJobRunner.recoverPending().catch((err) => {
    log().warn(`遗留本地任务接管失败：${String(err)}`, { where: `${WHERE.file}#apply()` })
  })
  registerCollabTools(ctx, {
    employees: employeeStore,
    teams: teamStore,
    sessionStore: sessionStore,
    taskBoard: taskBoardStore,
    chat: chatStore,
    mailbox: mailboxService,
    audit: auditStore,
    approvals: approvalService,
    // routine_manage：员工自管常驻职责（归属强制 = 调用者本人）。
    routines: routineStore,
    // `task_cancel` 要真的打断负责人的活跃轮（只置任务状态 = 只到状态层）。
    sessions: sessionService,
    // 一句话建团队（Lead 专属两个工具的执行体）。
    teamProvision,
    // 2026-12-01：往现有团队加人（employee_create / task_assign 找不到人时用）。
    // 不新建团队、不动 Lead；默认能力/技能过滤与 teamProvision 共用同一套准备逻辑。
    employeeProvision: {
        create: async ({ teamId, employees }) => provisionEmployeesIntoTeam(db, employees, teamId, skillOwnedTools),
    },
  })
  // S9 roster：名字占用（dasep_roster_name）读库投影（员工/团队数据由 store 提供）。
  const rosterLoader = async (): Promise<import('./domain/index.ts').RosterNameClaim[]> => {
    const rows = await db.query<{ kind: 'employee' | 'team'; name: string; id: string }>(
      'SELECT kind, name, id FROM dasep_roster_name ORDER BY kind, name',
    )
    return rows.map((r) => ({ kind: r.kind, name: r.name, id: r.id }))
  }
  // 插件市场（plugin/*）：DSH pluginManager 是**可选**、且**晚到**的服务（见下面
  // subscribePluginManager）——不可写进顶层 inject，否则 fiber 卡 PENDING 连库都起不来。
  // 真正「卸载」由本模块自己 exec pnpm（见 plugin-market-rpc.ts 文件头）。
  const pluginManagerBox: { current: PluginManagerLike | null } = { current: null }
  subscribePluginManager(ctx, (m) => { pluginManagerBox.current = m })
  /**
   * T10（2026-11-01）事件工单运行时：把前九步的零件（仓储 / Policy / 判定 / 执行 / 问询 /
   * 来源 / 订阅 / 看门狗）接成进程内单例。
   *
   * **默认不出流量**：`employeeModule.ticket` 默认 `acceptMode: observe` + `enabledRules: []`
   * ⇒ 任何 inferred 都接不了；而「@员工 → 工单」这条流量本轮**没有**接
   * （仍走任务板，方案 §19 的取舍未做）。真正能产生工单的只有 webhook / IM / RPC 显式推送。
   *
   * **fail-open**：装配失败只记 warn，`ticketService` 保持 undefined —— 四个 ticket RPC
   * 会明确报「未装配」，其余功能完全不受影响。工单层是增量能力，不能拖垮数字员工模块。
   */
  let ticketService: TicketService | undefined
  try {
    ticketService = createTicketService({
      dbPath: resolveDbPath(),
      employees: employeeStore,
      teams: teamStore,
      taskBoard: taskBoardStore,
      chat: chatStore,
      sessions: sessionService,
      settings: () => getEmployeeModuleSettings(),
      log: (event, fields) => log().info(event, { where: `${WHERE.file}#ticket`, ...fields }),
    })
    // tick 是 async（先刷策略再评估）：这里自己接住异常，runTicketTick 的同步契约不变。
    const running = ticketService
    registerTicketTick(() => {
      void running.tick().catch((err) => {
        log().warn(`工单巡检本轮失败：${String(err)}`, { where: `${WHERE.file}#apply()` })
      })
    })
    log().info('工单运行时已装配', {
      where: `${WHERE.file}#apply()`,
      policyVersion: ticketService.policyVersion(),
      note: '默认不出流量（observe + 无启用规则）；产生工单需 webhook / IM / ticketIngest 显式推送',
    })
  } catch (err) {
    log().warn(`工单运行时装配失败（ticket RPC 将报未装配，其余功能不受影响）：${String(err)}`, { where: `${WHERE.file}#apply()` })
  }
  // 2026-11-14：删除级联清理器（员工/群/任务）。
  // 会话落盘数据（DSH jsonl / 投影缓存 / meta）只有宿主拿得到，走宿主桥 `dasepSessionPurge`
  // （dasep-session-delete 插件 provide）。**必须惰性读**：两个插件的装配顺序不保证，
  // apply 时一次性取值若落空就永远落空（与 sessionController 同一个坑）。
  const purgeHost = ctx as unknown as { dasepSessionPurge?: import('@dasep-ai/core').DasepSessionPurgePort }
  const employeePurge = createEmployeePurge({
    db,
    get sessionPurge() {
      return purgeHost.dasepSessionPurge
    },
  })
  log().info('删除级联清理器已装配', {
    where: `${WHERE.file}#apply()`,
    fields: { sessionBridge: purgeHost.dasepSessionPurge === undefined ? 'MISSING（会话落盘数据将残留，需重启 DSH）' : 'ok' },
  })
  const routeDispose = registerModuleChannel(
    ctx,
    EMPLOYEE_CHANNEL,
    {
      ...employeeChannelMethods(employeeStore, teamStore, skillStore, sessionStore, sessionService, rosterLoader, mailboxService, taskBoardStore, chatStore, meetingStore, auditStore, imBridgeStore, leadIntentStore, employeeMarketStore, approvalService, runningTurns, routineStore, ticketService, teamDigestStore, teamChatRouter, inboxQueueStore, sessionMessageStore, dmReplyStore, employeePurge, skillOwnedTools),
      ...pluginChannelMethods(() => pluginManagerBox.current),
      /**
       * 2026-11-09：一句话建团队。
       * 挂在装配层而不是 `employeeChannelMethods` —— 后者是 22 个位置参数的长函数，
       * 这里能直接闭包拿到 db / store 单例，不必为两个方法改它的签名。
       * teamDraft 只生成草案（零写库）；teamProvision 是**唯一写库入口**，
       * 前端确认卡与 Lead 工具都收敛到 `teamProvision.commit` 同一份校验 + 事务。
       */
      'employee/teamDraft': async (args: Record<string, unknown>) => {
        const business = typeof args.business === 'string' ? args.business : ''
        // 前端（含 Lead 工具链路）传当前员工 id；缺省时 draftPreview 回落全局主模型。
        const employeeId = typeof args.employeeId === 'string' ? args.employeeId.trim() : ''
        return draftPreview(business, employeeId)
      },
      'employee/teamProvision': async (args: Record<string, unknown>) => teamProvision.commit(args.draft),
      /**
       * 2026-12-01：待确认派发「建个人来干」。
       *
       * 真人 @ 指派的人明显不对口时，任务停在 `dispatch_state='proposed'`，群聊顶部与任务板
       * 同时出现这条待确认。两边除「仍派给他 / 换人 / 驳回」，还要能直接建人 —— 否则用户得
       * 先跳到员工页建一个、再回来改派，而多数人根本不记得回来。
       *
       * 三道口径：
       *   · 只受理 `proposed`：revision CAS 在 reassign / approveDispatch 里各校验一次，
       *     别人刚处理过（批准/驳回）就报错让人刷新，绝不覆盖；
       *   · 建人是**持久写入**，前端按钮前必须先过一次明确确认（写明岗位与沙箱）；
       *   · 建完即改派并直接开工 —— 真人点名要这个人干，不该再回待派发里转一圈。
       *
       * 与 `teamProvision` 一样挂在装配层：需要 db + 技能工具并集，闭包拿比给
       * `employeeChannelMethods` 加第 25 个位置参数干净。
       */
      'employee/taskDispatchCreateAssignee': async (args: Record<string, unknown>) => {
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        const expectedRevision = typeof args.expectedRevision === 'number' ? args.expectedRevision : Number.NaN
        if (id === '' || !Number.isFinite(expectedRevision)) throw new Error('缺少任务 id 或 revision')
        const before = await taskBoardStore!.get(id)
        if (before === undefined) throw new Error(`任务不存在：${id}`)
        if (before.dispatchState !== 'proposed') {
          throw new Error(`任务「${before.title}」不在待派发（当前 ${before.dispatchState ?? '已放行'}），可能已被处理，请刷新。`)
        }
        const team = await teamStore!.get(before.teamId)
        if (team === undefined) throw new Error('任务所属团队不存在')
        const draft = draftAssigneeForTask([before.title], team.name, '')
        const rows = await provisionEmployeesIntoTeam(db, [draft], team.id, skillOwnedTools)
        const created = rows[0]
        if (created === undefined) throw new Error('创建员工失败（未返回员工）')
        // 改派 + 开工：reassign 用调用方给的 revision（并发已被上面 dispatchState 判过一次，
        // 真正的并发保护在 CAS 里 —— 失败就抛，前端提示刷新）。
        const moved = await taskBoardStore!.reassign(before.id, expectedRevision, created.id, 'human-board')
        const settle = settleDepsOf()
        // 播报里的署名用「真人」：这句会原样出现在群里，'human' 这种内部枚举不能露出去。
        if (settle !== null) await approveAndStart(settle, moved, team.leadEmployeeId ?? created.id, '真人')
        const userId = typeof args.userId === 'string' && args.userId.trim() !== '' ? args.userId.trim() : 'user:local'
        auditStore?.record({
          actorKind: 'human',
          employeeId: created.id,
          userId,
          teamId: team.id,
          action: 'task/dispatch-create-assignee',
          target: before.id,
          detailJson: JSON.stringify({ taskId: before.id, title: before.title, employeeId: created.id, employeeName: created.name, sandboxMode: draft.sandboxMode }),
        }).catch((err) => log().warn('建人改派审计写入失败', { where: `${WHERE.file}#taskDispatchCreateAssignee`, error: String(err) }))
        log().info('待确认派发：已按任务建人并改派开工', {
          where: `${WHERE.file}#taskDispatchCreateAssignee`,
          fields: { taskId: before.id, employeeId: created.id, employeeName: created.name, sandboxMode: draft.sandboxMode },
        })
        return { task: moved, employee: { id: created.id, name: created.name, sandboxMode: draft.sandboxMode } }
      },
      /**
       * 2026-11-26：技能包声明的工具名清单（只读）。
       *
       * 前端「能力白名单」下拉与已选 chip 用它过滤 —— 技能工具由员工选的技能在装配时动态
       * 带入（不落库、不可手勾），下拉里出现会让人以为那是员工自己的权限。
       * 真源在壳侧 skill-pack.json；取不到 → 空数组（下拉退化为「不额外过滤」，历史行为）。
       */
      'employee/skillOwnedTools': async () => [...skillOwnedTools()].sort(),
      /**
       * 2026-11-13：本地后台任务的通用入口（与 employeeChannelMethods 分开挂，是为了闭包拿到
       * dmJobRunner）。start 同步落 pending 行后立刻返回，DSH 后台继续跑 handler；
       * update 供前端在「确认创建 / 取消 / 结果卡提交失败」时回写状态与管家回复。
       * 两者都只做参数收敛，业务与异常归一化全在 domain/dm-jobs/。
       */
      'employee/dmJobStart': async (args: Record<string, unknown>) => {
        const employeeId = typeof args.employeeId === 'string' ? args.employeeId.trim() : ''
        const jobKind = typeof args.jobKind === 'string' ? args.jobKind.trim() : ''
        const userText = typeof args.userText === 'string' ? args.userText : ''
        if (employeeId === '' || jobKind === '' || userText.trim() === '') {
          throw new Error('启动本地任务缺少 employeeId / jobKind / userText')
        }
        return dmJobRunner.start({
          employeeId,
          chatKind: args.chatKind === 'task' ? 'task' : 'dm',
          taskId: typeof args.taskId === 'string' ? args.taskId : '',
          jobKind,
          userText,
        })
      },
      'employee/dmJobUpdate': async (args: Record<string, unknown>) => {
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        if (id === '') throw new Error('更新本地任务缺少 id')
        const patch: {
          replyText?: string
          jobStatus?: 'pending' | 'done' | 'failed' | 'consumed'
          resultJson?: string | null
          errorDetail?: string | null
        } = {}
        if (typeof args.replyText === 'string') patch.replyText = args.replyText
        if (args.jobStatus === 'pending' || args.jobStatus === 'done' || args.jobStatus === 'failed' || args.jobStatus === 'consumed') {
          patch.jobStatus = args.jobStatus
        }
        if (args.resultJson === null || typeof args.resultJson === 'string') patch.resultJson = args.resultJson
        if (args.errorDetail === null || typeof args.errorDetail === 'string') patch.errorDetail = args.errorDetail
        return dmJobRunner.update(id, patch)
      },
      // IM 通道状态与「立即对齐」（2026-11-01）：通道实例活在 apply 里、不在 employee-rpc 的
      // 依赖里，所以这两个方法只能在这里挂（闭包读 module 级 qqChannel，调用时才是最新值）。
      // 设置页保存凭据后调 sync 就能立刻连上，不必等 60s 巡检。
      'employee/imChannelStatus': async () => qqChannel?.status() ?? {
        enabled: false,
        configured: false,
        connected: false,
        appId: '',
        detail: 'idle',
        source: 'none' as const,
      },
      'employee/imChannelSync': async () => {
        qqChannel?.sync()
        return qqChannel?.status() ?? null
      },
      // 扫码接入（2026-11-01 晚）：二维码由**本模块**用官方 SDK 自己出，
      // 不再借插件 `/qqbot/im-qqbot/bind` 路由 —— 所以插件开着/停着都能扫码。
      'employee/imScanStart': async () => startQqScan(),
      'employee/imScanState': async () => qqScanState(),
      'employee/imScanReset': async () => {
        // 解绑机器人：清凭据（空串覆盖、键保留）→ 通道停 → 扫码状态回 idle。
        const cur = getEmployeeModuleSettings()
        patchDesktopConfig({
          employeeModule: { im: { ...cur.im, qqAppId: '', qqAppSecret: '', qqEnabled: false } },
        })
        qqChannel?.sync()
        resetQqScanState()
        return qqChannel?.status() ?? null
      },
      // 离开绑定页 / 切通道时停掉后端扫码 SDK 循环（对应前端 imScanStop；避免后台空转 + 打日志）
      'employee/imScanStop': async () => {
        stopQqScan()
        return qqScanState()
      },
    },
  )
  // S25：把员工能力面挂到共享 backendCtx（dasep-im 模块同样挂 ctx.dasepImApi；
  // 装配器给所有模块传同一普通对象，两个模块都 apply 后即可组合出桥接）。
  // 2026-11-07：IM 私聊与桌面单聊共用**同一份**意图分流 + 共享任务板（dm-chat-service.ts）。
  // 旧实现直通 sessionService.sendChat，导致 IM 里「在不在」之类闲聊只回话、真派活却从不落板，
  // 与桌面口径不一致。source='im' 只影响日志 / 审计留痕，不改变任何业务判定。
  const dmChat = createDmChatService({
    sessionService,
    teamStore: teamStore!,
    taskBoardStore: taskBoardStore!,
    auditStore: auditStore!,
    teamChatRouter,
    leadIntentStore: leadIntentStore ?? undefined,
  })
  const employeeApi: ImBridgeEmployeeApi = {
    async chatSend(employeeId, message, context) {
      const r = await dmChat.send({
        employeeId,
        message,
        source: 'im',
        userId: context?.userId ?? 'user:local',
        senderName: context?.senderName,
        channel: context?.channel ?? 'qq',
        intentText: context?.intentText,
      })
      return { sessionId: r.sessionId, replyText: r.replyText }
    },
    async teamChatSend(input) {
      const m = await chatStore!.send({
        teamId: input.teamId,
        senderKind: 'human',
        senderId: input.senderId,
        senderName: input.senderName,
        content: input.content,
      })
      return { id: m.id }
    },
  }
  ;(ctx as unknown as { dasepEmployeeApi?: ImBridgeEmployeeApi }).dasepEmployeeApi = employeeApi
  // 方案 B：向 host 暴露员工协作工具名集 + 员工会话判定 resolver，避免 host 静态 import 员工模块后端
  // 源码（可选模块不付成本：客户端不装员工模块 → 这两个属性 undefined → host 降级）。host 缓存 ctx 引用，
  // 模块晚于本插件 apply 也能立即生效（规避「服务晚到」陷阱）。dao 复用本模块已持有的单例。
  ;(ctx as unknown as { dasepEmployeeCollabToolIds?: readonly string[] }).dasepEmployeeCollabToolIds =
    EMPLOYEE_COLLAB_TOOL_ALL
  ;(ctx as unknown as { dasepEmployeeSessionResolver?: (sid: string) => Promise<boolean> }).dasepEmployeeSessionResolver =
    async (sessionId: string): Promise<boolean> => {
      if (sessionId === '') return false
      try {
        const sess = await sessionStore!.getBySession(sessionId)
        if (sess !== undefined) {
          const emp = await employeeStore!.get(sess.employeeId)
          return emp !== undefined && emp.status === 'active'
        }
      } catch (err) {
        // 库不可达 → 非员工路径（fail-open）：查询失败一律视为非员工，不阻断调用方。
        log().warn(`员工会话判定查询失败（fail-open 视为非员工路径）：${String(err)}`, { where: `${WHERE.file}#apply()` })
      }
      return false
    }
  // 员工能力白名单（归一后的真实工具名）→ host 的 light 工具档据此豁免，避免「配了 web_fetch
  // 却被当非核心工具摘掉」。返回空数组 = 非员工 / 查库失败（host 侧只是不豁免）。
  ;(ctx as unknown as { dasepEmployeeAllowToolsResolver?: (sid: string) => Promise<readonly string[]> })
    .dasepEmployeeAllowToolsResolver = async (sessionId: string): Promise<readonly string[]> => {
    if (sessionId === '') return []
    try {
      const sess = await sessionStore!.getBySession(sessionId)
      if (sess === undefined) return []
      const emp = await employeeStore!.get(sess.employeeId)
      if (emp === undefined || emp.status !== 'active') return []
      return normalizeCapabilityAllowlist(emp.capabilityAllowlist, loadPermissionMatrix().toolGroups)
    } catch (err) {
      // 库不可达 → 工具白名单 fail-open 返回空（host 侧不豁免），不阻断调用方。
      log().warn(`员工工具白名单查询失败（fail-open 返回空）：${String(err)}`, { where: `${WHERE.file}#apply()` })
      return []
    }
  }
  // S25 桥接装配（依赖归本模块：store + employee api；inbound 注册归 im 模块，它持有
  // setInboundHandler——im 模块 apply 检测本模块挂出的两件套后创建桥接并注册）。
  const shared = ctx as unknown as { dasepImApi?: ImBridgeTransportApi; dasepImBridgeStore?: ReturnType<typeof createImBridgeStore> }
  shared.dasepImBridgeStore = imBridgeStore
  // ── QQ 通道（2026-11-01）：手机 QQ ↔ 员工/团队 ───────────────────────────
  // 为什么通道放在本模块而不是独立的 dasep-im：它要按 dasep_im_binding 路由到员工/团队，
  // 依赖的仓储与会话服务全在这里；而「没配 AppID/Secret 就不启动」等于零成本。
  //
  // 与官方插件的关系（2026-11-01 用户口径）：**两套并存、各用各的机器人**。
  //   · 主程序里用插件扫码 → 消息进它自己的 agent（走「新建任务对话」）；
  //   · 数字员工「IM 绑定」页扫码 → 消息进本通道（员工 / 团队）。
  // 唯一红线：**同一个机器人 AppID 不能两边都收**（会双回）；不同 appId 互不影响。
  // 本页二维码由本模块自己出（`im/qq-scan-bind.ts`），插件开着还是停着都不影响出码。
  qqChannel = createQqChannel({
    store: imBridgeStore!,
    employeeApi,
    listEmployees: () => employeeStore!.list(),
    getEmployee: async (id) => {
      const emp = await employeeStore!.get(id)
      return emp === undefined ? undefined : { id: emp.id, name: emp.name, status: emp.status }
    },
    getTeam: async (id) => {
      const team = await teamStore!.get(id)
      return team === undefined ? undefined : { id: team.id, name: team.name }
    },
    listTeams: async () => (await teamStore!.list()).map((t) => ({ id: t.id, name: t.name })),
  })
  // 出站半条链（员工回合结束 → outbox → 本通道）靠这个属性把通道交给 outbox 消费者；
  // 消费者每 tick 惰性读取，所以晚到这里赋值也不影响。
  shared.dasepImApi = qqChannel.api
  qqChannel.sync()
  // 扫码接入：授权成功 → 凭据写进 `employeeModule.im`（与设置页写同一份 config.yml）→ 立刻重连。
  // 写盘失败会抛回扫码状态机（前端显示"保存凭据失败：…"），不会静默丢凭据。
  initQqScan({
    onBound: async ({ appId, appSecret }) => {
      const cur = getEmployeeModuleSettings()
      patchDesktopConfig({
        employeeModule: { im: { ...cur.im, qqAppId: appId, qqAppSecret: appSecret, qqEnabled: true } },
      })
      qqChannel?.sync()
    },
    log: (message) => log().info(message, { where: `${WHERE.file}#initQqScan` }),
  })
  // S25d 回复回发出站消费者：轮询 outbox pending → imApi.send 回发外部 → markSent。
  // 持久化队列：进程崩溃不丢，重启续发。
  // ⚠️ 时序：必须**无条件启动**、每 tick 惰性查 dasepImApi——im 模块可能晚于本模块 apply
  // （apply 时一次性的 `if (shared.dasepImApi !== undefined)` 会漏启，回复永久滞留 pending）。
  // P0-2：定时器防重入 —— 单例 in-flight 锁，避免回调未结束时下一 tick 又进入（与 recoverPending 并发重投）。
  const outboxBusy = { v: false }
  const outboxTimer: ReturnType<typeof setInterval> = setInterval(() => {
    if (outboxBusy.v) return
    outboxBusy.v = true
    void (async () => {
      try {
        const imApi = shared.dasepImApi
        if (imApi === undefined) return // im 模块尚未装配，本轮跳过
        // 被动回复窗口早过的回复再试也不会成功（员工跑太久 / 连接断了）：直接退役并留痕，
        // 否则它们会永远 pending，每 2 秒被重扫一次。
        const expired = await imBridgeStore!.expireOutbox(15 * 60_000)
        if (expired > 0) {
          log().warn(`IM 回复有 ${expired} 条超出被动回复窗口未送达（可在 dasep 内查看原文）`, {
            where: `${WHERE.file}#outbox`,
          })
        }
        const items = await imBridgeStore!.takePendingOutbox(10)
        for (const it of items) {
          const ok = await imApi.send({ channel: it.channel, chatType: it.chatType, to: it.externalKey, text: it.text })
          if (ok) await imBridgeStore!.markOutboxSent(it.id)
        }
      } catch (err) {
        // 单轮失败不阻断（下轮重试）；连接未建立时 send 返回 false，消息留在 pending。
        log().warn(`IM 出站回复轮询本轮失败（下轮重试）：${String(err)}`, { where: `${WHERE.file}#apply()` })
      } finally {
        outboxBusy.v = false
      }
    })()
  }, 2000)
  log().info('IM 回复回发出站消费者已启动（2s 轮询 outbox；im 未装配时惰性等待）', { where: `${WHERE.file}#apply()` })
  // S12 崩溃恢复：启动时把 queued 重投进员工会话（失败留 queued 下轮重试；不丢不重）。
  void mailboxService.recoverPending().then((n) => {
    if (n > 0) log().info(`mailbox 崩溃恢复：重投 ${n} 条待投递消息`, { where: `${WHERE.file}#apply()`, recovered: n })
  })
  // ---------------------------------------------------------------------------
  // 任务执行闭环（2026-11-26 起；2026-12-08 按用户口径调整「失败归属」）
  //
  // 2026-12-08 用户口径（本次调整，核心）：
  //   · 「模型 / 网络 / 限流 / 超时」等**非员工问题**（turn-end 的 reply-error 全部属于这类）
  //     → **绝不收回任务**：保留负责人不动，退避 30s/60s 重新投喂。现实里绝大多数失败是这一类。
  //   · 只有「**员工做不了**」才收回：明确拒接走 task-decline（立即收回 + 弹选人框），
  //     主动回报的业务失败由 S35 巡检收回（留原负责人）。守卫这里不掺和这两类。
  //   · 每个任务**累计最多 MAX_TASK_RETRY 次执行**（含初次；按 dasep_task_attempt 行数计，
  //     「收回 → 重新认领」后仍然累计）；上限用尽仍失败 → **终止（转死信）**，不再收回。
  //
  // 口径：**叫停不是失败** —— `reply-stopped`（真人主动停止）只收口历史，不重试、不退池。
  // 2026-12-10：`reply-truncated`（模型输出撞 max-tokens、正文为空）**不是叫停**，是模型侧
  //   临时问题，与 `reply-error` 同走失败闭环（保留负责人 + 退避重投喂 + 累计上限兜底）。
  //   此前把它当「叫停」静默丢弃：不写 last_error、不重试、不播报，任务静默挂到 SLA 45 分钟
  //   才被回收，连续 3 次转死信 —— 用户看到的就是「员工回复完就再没后续动作」。
  //   判据统一收在 shouldRetryTaskTurn（domain/task-fault.ts），避免各处对终态口径漂移。
  // ---------------------------------------------------------------------------
  const TASK_RETRY_BACKOFF_MS = 30_000 // 第 n 次重试前等 n×30s（给上游限流一点恢复时间）
  // 守卫正在管的任务（安排退避重试后登记「到期时间」）：S35 巡检见到未到期的不再插手，
  // 避免它抢在守卫前把任务 release 收回 / 按 business 直接死信（这正是「429 后被收回」的根因）。
  // 进程重启后本表为空 → S35 按「无未结束 retry attempt」自行兜底重投喂，不会丢单。
  const retryGuard = new Map<string, number>()
  setTaskTurnEndHook(async (ev) => {
    const board = taskBoardStore
    if (board === undefined || board === null) return
    // 这一轮已经有终态 → 上一轮安排的重试已生效，撤销守卫标记（S35 可重新接管后续轮次）。
    retryGuard.delete(ev.taskId)
    const outcome =
      ev.markerKind === null ? 'ok' : ev.markerKind === 'reply-stopped' ? 'stopped' : ev.markerKind === 'reply-truncated' ? 'truncated' : 'error'
    const reason = ev.markerKind === null ? null : (ev.message ?? '本轮执行失败（未给出原因）')
    // ① 收口这一轮执行历史（ok / stopped / truncated / error）。
    try {
      await board.finishAttempt({ taskId: ev.taskId, outcome, error: reason, sessionId: ev.sessionId })
    } catch (err) {
      log().warn('收口任务执行历史失败（继续失败闭环）', {
        where: `${WHERE.file}#apply().taskAttempt`,
        fields: { taskId: ev.taskId, outcome, error: String(err) },
      })
    }
    // 2026-12-10：只有「叫停 / 跑通」不进失败闭环；模型报错与输出截断都要退避重投喂。
    if (!shouldRetryTaskTurn(ev.markerKind)) return
    // ② 只有「仍是这条任务、仍是这个负责人、仍在进行中」才动它（可能已被验收/驳回/换人）。
    const task = await board.get(ev.taskId).catch(() => undefined)
    if (task === undefined || task.status !== 'in_progress' || task.ownerId !== ev.employeeId) return
    let failed
    try {
      failed = await board.progress(task.id, task.revision, { failed: { reason: reason ?? '本轮执行失败' } })
    } catch (err) {
      // revision 变了（真人刚好在改任务）→ 这一轮不追，交给 S35/看板。
      log().warn('任务失败记账跳过（revision 冲突）', {
        where: `${WHERE.file}#apply().taskAttempt.progress`,
        fields: { taskId: ev.taskId, error: String(err) },
      })
      return
    }
    // ③ 累计执行次数（含初次、跨收回累计）：达到上限 → 终止；否则保留负责人退避重试。
    let execCount = failed.retryCount
    try {
      const counted = await board.countAttempts([task.id])
      const n = counted[task.id]
      if (typeof n === 'number' && n > 0) execCount = n
    } catch (err) {
      log().warn('统计执行次数失败（退回 retry_count 口径）', {
        where: `${WHERE.file}#apply().taskAttempt.countAttempts`,
        fields: { taskId: ev.taskId, error: String(err) },
      })
    }
    const leadId = (await teamStore!.get(task.teamId).catch(() => undefined))?.leadEmployeeId ?? ev.employeeId
    if (execCount < MAX_TASK_RETRY) {
      // ④ 非员工问题（模型/网络/限流/超时）→ **不收回**，保留负责人，退避后重新投喂。
      const delayMs = TASK_RETRY_BACKOFF_MS * execCount
      try {
        await board.startAttempt({ taskId: task.id, employeeId: ev.employeeId, source: 'retry' })
      } catch (err) {
        log().warn('登记重试执行历史失败（不影响重试）', {
          where: `${WHERE.file}#apply().taskAttempt.retry`,
          fields: { taskId: ev.taskId, error: String(err) },
        })
      }
      // 守卫接管窗口：退避时长 + 2 分钟容差（投喂后员工还要跑一轮，期间 S35 不该插手）。
      retryGuard.set(task.id, Date.now() + delayMs + 120_000)
      await chatStore!.send({
        teamId: task.teamId,
        senderKind: 'human',
        senderId: SYSTEM_SENDER_ID,
        senderName: '任务看板',
        content: ev.markerKind === 'reply-truncated'
          ? `任务「${task.title}」本轮模型输出撞上限被截断（思考过长、正文为空），属于模型侧临时问题，**已保留负责人不收回**，安排第 ${execCount} 次延迟重试（${Math.round(delayMs / 1000)}s 后重新投喂，累计上限 ${MAX_TASK_RETRY} 次）。若反复截断，建议给该员工换响应更快 / 非推理模型。`
          : `任务「${task.title}」本轮执行失败（${reason ?? '未知原因'}），属于模型/网络等临时问题，**已保留负责人不收回**，安排第 ${execCount} 次延迟重试（${Math.round(delayMs / 1000)}s 后重新投喂，累计上限 ${MAX_TASK_RETRY} 次）。`,
      })
      setTimeout(() => {
        void (async () => {
          try {
            const cur = await board.get(task.id)
            if (cur === undefined || cur.status !== 'in_progress' || cur.ownerId !== ev.employeeId) return
            await mailboxService.dispatchTask(ev.employeeId, leadId, { id: cur.id, title: cur.title, teamId: cur.teamId })
            log().info('任务失败后自动重试已投喂（保留负责人）', {
              where: `${WHERE.file}#apply().taskAttempt.retryFeed`,
              fields: { taskId: cur.id, employeeId: ev.employeeId, attempt: execCount },
            })
          } catch (err) {
            // 投喂失败 = 这条 retry 历史会悬着（ended_at 为空）→ 收口成 error 并撤销守卫标记，交 S35 兜底。
            await board.finishAttempt({ taskId: task.id, outcome: 'error', error: `自动重试投喂失败：${String(err)}` }).catch(() => undefined)
            retryGuard.delete(task.id)
            log().warn('任务失败后自动重试投喂失败（交 S35 兜底）', {
              where: `${WHERE.file}#apply().taskAttempt.retryFeed`,
              fields: { taskId: task.id, error: String(err) },
            })
          }
        })()
      }, delayMs)
      return
    }
    // ⑤ 累计执行已达上限 → **终止（死信）**，不再退回待认领（用户口径：重试失败任务就终止）。
    let terminated = false
    try {
      terminated = await board.markDeadLetter(task.id, reason ?? `累计执行 ${execCount} 次均失败`)
    } catch (err) {
      log().warn('任务达执行上限后转死信失败（下一轮 S35 兜底）', {
        where: `${WHERE.file}#apply().taskAttempt.deadLetter`,
        fields: { taskId: task.id, error: String(err) },
      })
      return
    }
    retryGuard.delete(task.id)
    if (!terminated) return // 任务刚被真人结算/改派 → 不再播报
    await chatStore!.send({
      teamId: task.teamId,
      senderKind: 'human',
      senderId: SYSTEM_SENDER_ID,
      senderName: '任务看板',
      content: `任务「${task.title}」累计执行 ${execCount} 次仍失败（最后原因：${reason ?? '未知原因'}），已达上限 ${MAX_TASK_RETRY} 次，**任务已终止**（不再自动重试）。请人工介入处理或重新派发。`,
    })
    log().info('任务达执行上限已终止（死信）', {
      where: `${WHERE.file}#apply().taskAttempt.deadLetter`,
      fields: { taskId: task.id, employeeId: ev.employeeId, execCount },
    })
    // 死信是终态：后继永远解不开（unblockDependents 只认 completed）→ 连带叫停并叫醒管家收口，
    // 与 S35 死信分支同口径（否则这批活会剩一串永远 pending 的尾巴）。
    const settleOnDead = settleDepsOf()
    if (settleOnDead !== null) {
      await cancelDependentsOf(settleOnDead, task, '任务失败已转死信').catch((err: unknown) => {
        log().warn(`守卫终止：死信后继连带叫停失败（不阻断）：${String(err)}`, { where: `${WHERE.file}#apply()`, taskId: task.id })
      })
      await notifyLeadCollect(settleOnDead, task, 'dead-letter').catch((err: unknown) => {
        log().warn(`守卫终止：死信管家收口失败（不阻断）：${String(err)}`, { where: `${WHERE.file}#apply()`, taskId: task.id })
      })
    }
  })
  // 2026-12-01：员工在任务会话里明确「接不了 / 需要重新指派」→ **立即**回收 + 弹真人选人框，
  // 不再干等 SLA 阈值（此前只做到「不刷心跳」，任务是等几十分钟才被兜底回收的）。
  // 信号来自 employee-reply（回写链路），处置在这里（有任务板 / 投喂 / 建人 / 问询全套依赖）。
  // fire-and-forget：问询最长 60s，绝不能拖住那条回复的落库（返回值是 void，由 createTaskDeclineReclaimer 内部吞异常）。
  setTaskDeclineHook((ev) => {
    if (taskBoardStore === undefined || chatStore === undefined || employeeStore === undefined || teamStore === undefined) return
    const reclaim = createTaskDeclineReclaimer({
      getTask: (taskId) => taskBoardStore!.get(taskId).then((t) => (t === undefined ? undefined : {
        id: t.id, title: t.title, status: t.status, ownerId: t.ownerId, revision: t.revision, teamId: t.teamId,
        // 2026-12-01：拒接闸门看它 —— 真人指派的活不许拒接改派。
        assignSource: t.assignSource,
      })).catch(() => undefined),
      releaseTask: async (taskId, revision) => {
        const released = await taskBoardStore!.release(taskId, revision)
        return { revision: released.revision }
      },
      claimTask: (taskId, revision, ownerId) => taskBoardStore!.claim(taskId, revision, ownerId),
      dispatchTask: (ownerId, fromId, task) => mailboxService.dispatchTask(ownerId, fromId, task),
      getEmployee: (id) => employeeStore!.get(id),
      listCandidates: async (teamId) => {
        const team = await teamStore!.get(teamId)
        if (team === undefined) return []
        const memberIds = new Set(
          team.members.filter((m) => m.memberType === 'employee' && m.employeeId !== null).map((m) => m.employeeId as string),
        )
        const all = await employeeStore!.list()
        return all
          .filter((e) => e.kind === 'worker' && e.status === 'active' && memberIds.has(e.id))
          .map((e) => ({ id: e.id, name: e.name, role: e.role ?? '成员', readonly: isReadonlySandbox(e) }))
      },
      teamName: async (teamId) => (await teamStore!.get(teamId))?.name ?? '团队',
      teamLeadId: async (teamId) => (await teamStore!.get(teamId))?.leadEmployeeId ?? null,
      // 播报身份（2026-12-01 用户口径）：这一族处置本质是「管家在问人」—— 有 Lead 就用管家
      // 身份发言（senderKind='employee'）。用「助理」会让人读成系统告警，不知道这句要不要回。
      // 团队没配 Lead 才退助理（真人身份，保证一定发得出去）。
      sendMessage: async (teamId, content) => {
        const team = await teamStore!.get(teamId)
        const leadId = team?.leadEmployeeId ?? null
        const lead = leadId === null ? undefined : await employeeStore!.get(leadId)
        if (lead !== undefined) {
          return chatStore!.send({ teamId, senderKind: 'employee', senderId: lead.id, senderName: lead.name, content })
        }
        return chatStore!.send({ teamId, senderKind: 'human', senderId: SYSTEM_SENDER_ID, senderName: '助理', content })
      },
      provision: (teamId, draft) => provisionEmployeesIntoTeam(db, [draft], teamId, skillOwnedTools).then(
        (rows) => (rows[0] === undefined ? undefined : { id: rows[0].id, name: rows[0].name }),
      ),
      ask: askUserQuestionWithDiagnostics,
      log: (event, fields) => log().info(event, { where: `${WHERE.file}#apply().taskDecline`, ...fields }),
    })
    void reclaim(ev).catch((err) => {
      log().warn('拒接处置异常（已吞，不影响回复落库）', {
        where: `${WHERE.file}#apply().taskDecline`,
        taskId: ev.taskId,
        error: String(err),
      })
    })
  })
  // 2026-12-02：Lead 讨论分支 / 超时兜底共用的「补挂选择框」处置器（fire-and-forget 调用）。
  // 单实例共享 → 进程内按 teamId 去重（同团队同时只挂一个框，避免一批相似消息叠出多个）。
  // 依赖沿用 setTaskDeclineHook 的同款装配口径：store 用非空断言（调用时已就绪）、
  // 播报有 Lead 用管家身份、无 Lead 退助理，建人复用 provisionEmployeesIntoTeam（不新建团队）。
  const offerAssigneeChoice = createLeadIntentAssigneeChooser({
    listCandidates: async (teamId) => {
      const team = await teamStore!.get(teamId)
      if (team === undefined) return []
      const memberIds = new Set(
        team.members.filter((m) => m.memberType === 'employee' && m.employeeId !== null).map((m) => m.employeeId as string),
      )
      const all = await employeeStore!.list()
      return all
        .filter((e) => e.kind === 'worker' && e.status === 'active' && memberIds.has(e.id))
        .map((e) => ({ id: e.id, name: e.name, role: e.role ?? '成员', readonly: isReadonlySandbox(e) }))
    },
    teamName: async (teamId) => (await teamStore!.get(teamId))?.name ?? '团队',
    teamLeadId: async (teamId) => (await teamStore!.get(teamId))?.leadEmployeeId ?? null,
    // 2026-12-04：leadProfile 装配删除 —— 超时/未作答不再回退管家承接（见 chooser）。
    sendMessage: async (teamId, content) => {
      const team = await teamStore!.get(teamId)
      const leadId = team?.leadEmployeeId ?? null
      const lead = leadId === null ? undefined : await employeeStore!.get(leadId)
      if (lead !== undefined) {
        return chatStore!.send({ teamId, senderKind: 'employee', senderId: lead.id, senderName: lead.name, content })
      }
      return chatStore!.send({ teamId, senderKind: 'human', senderId: SYSTEM_SENDER_ID, senderName: '助理', content })
    },
    createTask: async (input) => {
      // 2026-12-04：确定性建单也不许把任务派给 Lead 本人（管家只拆解/派发/跟进）。
      // 选择框超时回退曾把 ownerId 填成管家，绕过 task_assign 自派闸门，管家因此
      // 收到「[任务派发·管家]」投喂开始自己读文档写码。这里落库前硬拦，全链路单一真源。
      const team = await teamStore!.get(input.teamId)
      if (isLeadAssignedOwner(team?.leadEmployeeId, input.ownerId)) {
        throw new Error('[dasep-employee] 任务不能指派给团队管家（Lead）：Lead 只负责拆解与派发')
      }
      // 2026-12-08（用户口径「这样的就不要创建任务」）：建单唯一确定性入口的最后一道闸。
      // 无论从哪条链路过来（task_assign / 选择框 / 兜底拆单），标题是「1」「收到」「嗯」
      // 这类选项号或寒暄都不许落成任务 —— 那不是活，是对话。报错让调用方如实回执，
      // 绝不用「静默丢弃」换取干净看板（静默丢会让人以为活派下去了）。
      if (isNonTaskDirective(input.title)) {
        throw new Error(
          `[dasep-employee] 这段内容不是任务，不能建单：「${input.title}」。` +
            '若它是真人对选项的回答，请按对应项直接执行（需要建岗位就调 employee_create），不要为它建任务。',
        )
      }
      const t = await taskBoardStore!.create({
        teamId: input.teamId,
        title: input.title,
        ownerId: input.ownerId,
        assignSource: input.assignSource,
        sourceKey: input.sourceKey,
        // 与群聊直派同口径：任务绑定团队会话（originKind='team' / originKey=teamId）。
        originKind: 'team',
        originKey: input.teamId,
      })
      return { id: t.id, title: t.title, revision: t.revision, status: t.status, ownerId: t.ownerId }
    },
    claimTask: (taskId, revision, ownerId) => taskBoardStore!.claim(taskId, revision, ownerId),
    dispatchTask: (ownerId, fromId, task) => mailboxService.dispatchTask(ownerId, fromId, task),
    // 2026-12-08（用户口径）：收回后重试 → 复用原任务（不新建）。只在 pending 待认领时生效；
    // 并发被他人认领/结算 → 返回 null，chooser 如实播报收口，绝不重复建单。
    reuseTask: async (taskId, ownerId) => {
      const cur = await taskBoardStore!.get(taskId).catch(() => undefined)
      if (cur === undefined || cur.status !== 'pending' || cur.cancelledAt !== null) return null
      const team = await teamStore!.get(cur.teamId)
      if (isLeadAssignedOwner(team?.leadEmployeeId, ownerId)) {
        throw new Error('[dasep-employee] 任务不能指派给团队管家（Lead）：Lead 只负责拆解与派发')
      }
      const claimed = await taskBoardStore!.claim(cur.id, cur.revision, ownerId)
      return { id: claimed.id, title: claimed.title, revision: claimed.revision, status: claimed.status, ownerId: claimed.ownerId }
    },
    // 2026-12-08（用户口径）：选择框超时未作答 → 原任务自动退回原负责人（lastReclaimOwnerId 留痕），
    // 豁免「刚被超时回收」冷却；原负责人不在职则返回 null（任务保持待认领）。
    fallbackToPreviousOwner: async (taskId) => {
      const rt = await taskBoardStore!.get(taskId).catch(() => undefined)
      if (rt === undefined || rt.status !== 'pending' || rt.cancelledAt !== null) return null
      const prevOwnerId = rt.lastReclaimOwnerId
      if (prevOwnerId === null) return null
      const prevOwner = await employeeStore!.get(prevOwnerId).catch(() => undefined)
      if (prevOwner === undefined || prevOwner.status !== 'active') return null
      const claimed = await taskBoardStore!.claim(rt.id, rt.revision, prevOwnerId, { bypassReclaimCooldown: true })
      const fromId = (await teamStore!.get(rt.teamId))?.leadEmployeeId ?? prevOwnerId
      await mailboxService.dispatchTask(prevOwnerId, fromId, { id: claimed.id, title: claimed.title, teamId: claimed.teamId })
      log().info('选择框超时 → 任务已自动退回原负责人', {
        where: `${WHERE.file}#apply().retryChooserFallback`,
        fields: { taskId: claimed.id, ownerId: prevOwnerId },
      })
      return prevOwner.name
    },
    provision: (teamId, draft) => provisionEmployeesIntoTeam(db, [draft], teamId, skillOwnedTools).then(
      (rows) => (rows[0] === undefined ? undefined : { id: rows[0].id, name: rows[0].name }),
    ),
    ask: askUserQuestionWithDiagnostics,
    // 真人已在模型自己的问询里拍板建人 → 不再就同一件事弹第二张卡。
    alreadyDecided: didUserChooseCreateEmployee,
    // 闭环后收口意图：done/failed 都能幂等改成 done 并记下落成任务（否则按状态统计会误判）。
    settleIntent: (intentId, taskId) => leadIntentStore!.markSettledByChooser(intentId, taskId),
    // 闭环后给 Lead 的**任务会话**投喂回执：不投喂会按旧计划重复拆派、
    // 误报「花册里没有前端工程师」。2026-12-04：绝不进个人私聊，失败只记日志。
    notifyLead: (leadId, _teamId, taskId, message) => sessionService.sendTaskChat(leadId, taskId, message),
    log: (event, fields) => log().info(event, { where: `${WHERE.file}#apply().assigneeChooser`, ...fields }),
  })
  // 2026-12-08（用户口径）：引用「已收回任务」+「重试/继续」空指令 → 弹负责人选择框，
  // 选中谁就**复用原任务**派给谁（不新建重复任务）；超时未作答自动退回原负责人。
  // 信号由 employee-rpc 在群聊消息落库后转发（那边只有任务板 store，装配不到问询通道）。
  // fire-and-forget：问询最长 60s，绝不能拖住群聊消息落库。
  setTaskRetryChooserHook((ev) => {
    void offerAssigneeChoice({
      teamId: ev.teamId,
      leadEmployeeId: ev.leadEmployeeId,
      goal: ev.taskTitle,
      intentId: `retry:${ev.taskId}:${Date.now()}`,
      senderName: ev.senderName,
      trigger: 'retry',
      reuseTaskId: ev.taskId,
      fallbackOwnerId: ev.previousOwnerId,
    }).catch((err) => {
      log().warn('收回任务重试弹选择框异常（已吞）', {
        where: `${WHERE.file}#apply().retryChooser`,
        fields: { teamId: ev.teamId, taskId: ev.taskId, error: String(err) },
      })
    })
  })
  // 2026-12-08（用户口径）：模型在群里弹「补 Shell 权限」确认框，真人点「添加权限（Shell）」
  // 或超时未答 → 自动把 shell 工具并入该员工白名单写库（此前只有模型脑补的播报，没落库）。
  // 挂在 common 的问询 settle hook 上（回答/超时/abort 三条路径统一触发）。
  installCapabilityAskHook({
    employees: employeeStore!,
    chat: chatStore!,
    audit: (entry) => auditStore!.record(entry),
    teamIdOf: async (sessionId) => {
      try {
        const sess = await sessionStore!.getBySession(sessionId)
        if (sess === undefined) return null
        const teams = await teamStore!.list()
        const mine = teams.find(
          (t) => t.leadEmployeeId === sess.employeeId ||
            t.members.some((m) => m.memberType === 'employee' && m.employeeId === sess.employeeId),
        )
        return mine?.id ?? null
      } catch {
        return null
      }
    },
    log: (event, fields) => log().info(event, { where: `${WHERE.file}#apply().capabilityAsk`, ...fields }),
  })
  // S26b Lead 意图消费者（2s 轮询，与 outbox 同款模式）：host 捕获器收到 Lead 会话回复
  // （markReplied → pending）后，解析回复 @：命中 → 任务（taskPlan 拆真人原消息 → 子任务指派
  // 给被@员工 + claim + 定向投喂）；未命中 → 判定为讨论 → 以 Lead 身份回发聊天室。完成 markDone。
  let leadIntentTimer: ReturnType<typeof setInterval> | null = null
  // P0-2：防重入 in-flight 锁（与 outbox 同款）—— 回调未结束时下一 tick 不进入，避免两轮并发取同一条意图。
  const leadIntentBusy = { v: false }
  leadIntentTimer = setInterval(() => {
    if (leadIntentBusy.v) return
    leadIntentBusy.v = true
    void (async () => {
      // U2：attempts/intentId 声明在 try 外——catch 需要它们判定是否置 failed 终态。
      let intentId = ''
      let intentTeamId = ''
      let intentSender = ''
      let attempts = 0
      try {
        // 模块设置现读（config.yml 的 employeeModule 键）：本 tick 的重试上限、花名册
        // 范围、拆分阈值全部用它——设置页改完即生效（读取器每次现读文件，无缓存）。
        const mod = getEmployeeModuleSettings()
        const intent = await leadIntentStore!.takePending(mod.assign.intentMaxAttempts)
        if (intent === undefined) return
        intentId = intent.id
        intentTeamId = intent.teamId
        intentSender = intent.senderName
        // 取到即已计入 attempts（takePending 内部原子 attempts+1）；不再重复 incAttempt，否则翻倍。
        attempts = intent.attempts
        const lead = await teamStore!.get(intent.teamId)
        // P4/U1：roster 从「团队成员」扩到「团队成员 ∪ 全库在职员工」（
        // employeeModule.assign.intentRosterMode 可配；team-only=仅本团队成员）。
        // 此前 roster 只含成员 → parseMentions 命中者必然已是成员 → 下方「非成员自动拉入」
        // 永远 false（死代码）。扩池后「@ 一个不在本团队的员工 → 真实 addMember」才可达。
        // O1（2026-11-09）：与 teamChatSend / teamChatRoute 共用 employee-roster.ts 的实现
        // （三份重复逻辑合并，且内部批量取员工，不再逐成员 get()）。
        const roster = employeeStore === null || employeeStore === undefined
          ? []
          : await buildTeamRoster({
              team: lead,
              employeeStore,
              mode: mod.assign.intentRosterMode,
            })
        const mentions = parseMentions(intent.replyText ?? '', roster)
        // 收口 / 授权意图（L1/L6，2026-11-09）：任务批次结束后请管家汇总、授权请求请管家判断。
        // **只回发结论，绝不建任务/改派** —— 哪怕它回复里 @ 了人（可能是「@某某 这条还没做完」这类说明），
        // 也不能把汇总发言变成新任务。
        // 这条分支必须放在派活解析之前，否则「请汇总」的回复一 @ 人就会凭空再派一套活。
        if (intent.intentKind !== 'task') {
          const leadEmp = await employeeStore!.get(intent.leadEmployeeId)
          const reply = stripEmptyCodeFences((intent.replyText ?? '').trim())
          if (reply !== '') {
            await chatStore!.send({
              teamId: intent.teamId,
              senderKind: 'employee',
              senderId: intent.leadEmployeeId,
              senderName: leadEmp?.name ?? '管家',
              content: reply,
            })
            await auditStore!.record({
              actorKind: 'employee',
              employeeId: intent.leadEmployeeId,
              userId: 'user:local',
              teamId: intent.teamId,
              action: intent.intentKind === 'approval' ? 'approval/lead-reply' : 'task/collect-summary',
              target: intent.senderName,
              detailJson: JSON.stringify({ intentId: intent.id, kind: intent.intentKind, chars: reply.length, mentions: mentions.length }),
            })
          }
          await leadIntentStore!.markDone(intent.id)
          log().info('管家收口/授权回复已完成（结论已回发群聊，不建任务）', {
            where: `${WHERE.file}#apply()`,
            intentId: intent.id,
            kind: intent.intentKind,
            chars: reply.length,
          })
          return
        }
        // 改派支线（2026-11-04）：SLA 回收唤醒的意图带 reassignTaskId —— Lead @ 谁，就把**该任务**
        // 直接 claim + 投喂给谁（不新建）。走普通分支会按原文 planGoalTasks 新建一套任务，
        // 被回收的旧任务留在待认领里永远没人接 = 重复派活。
        if (intent.reassignTaskId !== null && intent.reassignTaskId !== '') {
          const leadEmp = await employeeStore!.get(intent.leadEmployeeId)
          const task = await taskBoardStore!.get(intent.reassignTaskId).catch(() => undefined)
          const target = mentions[0]
          if (target === undefined) {
            // Lead 没点人（讨论/反问）：回执说明改派姿势，意图闭环（不重试 —— 文案已说清，重试只会刷屏）。
            await chatStore!.send({
              teamId: intent.teamId,
              senderKind: 'employee',
              senderId: intent.leadEmployeeId,
              senderName: leadEmp?.name ?? '管家',
              content: `收到改派请求，但回复里没有 @ 具体成员；请直接 @ 一位成员，我会把任务「${intent.originalText}」改派给它。`,
            }).catch((err) => {
              log().warn('改派回执播报失败（无 @ 成员，意图照旧闭环）', {
                where: `${WHERE.file}#leadIntentTimer.reassign`,
                fields: { teamId: intent.teamId, intentId: intent.id, error: String(err) },
              })
            })
            await leadIntentStore!.markDone(intent.id)
            return
          }
          if (task === undefined || task.status !== 'pending' || task.cancelledAt !== null) {
            // 任务已不待认领（中途被员工自己认领/被取消）：如实回执，不改派。
            await chatStore!.send({
              teamId: intent.teamId,
              senderKind: 'employee',
              senderId: intent.leadEmployeeId,
              senderName: leadEmp?.name ?? '管家',
              content: `任务「${intent.originalText}」当前已不在待认领状态（${task === undefined ? '已不存在' : task.status}），本次不改派。`,
            }).catch((err) => {
              log().warn('改派回执播报失败（任务已不在待认领，意图照旧闭环）', {
                where: `${WHERE.file}#leadIntentTimer.reassign`,
                fields: { teamId: intent.teamId, intentId: intent.id, taskId: intent.reassignTaskId, error: String(err) },
              })
            })
            await leadIntentStore!.markDone(intent.id)
            return
          }
          // 2026-12-01：只读目标不承接写活 —— 直接 claim + 投喂只会换回一句「接不了」，
          // 然后任务永久 in_progress（H5 实现任务就是这么循环的）。这里不 claim、不投喂，
          // 任务保持「待认领」，群里说清原因并给出下一步（改派可写成员 / 创建新员工）。
          // 不放问询：本支线在 2s 轮询的意图消费者里，挂 60s 弹层会把后续意图一起堵住。
          const reassignTargetEmp = await employeeStore!.get(target.employeeId)
          // 2026-12-04：只读岗位只是不能干「写代码/产文件」的活；审查/核查类派给它本就是
          // 合理分工（与 task_assign 选人框共用 taskNeedsWritableOutput，避免一处拦一处漏）。
          if (isReadonlySandbox(reassignTargetEmp) && taskNeedsWritableOutput(task.title, task.description)) {
            await chatStore!.send({
              teamId: intent.teamId,
              senderKind: 'employee',
              senderId: intent.leadEmployeeId,
              senderName: leadEmp?.name ?? '管家',
              content: `任务「${task.title}」不能派给 @${target.name}：该成员是只读岗位，写不出代码/文件。任务已留在「待认领」，请改派可写成员或创建新员工后再派。`,
            }).catch((err) => {
              log().warn('改派拒绝只读目标播报失败（任务仍待认领）', {
                where: `${WHERE.file}#leadIntentTimer.reassign.readonly`,
                fields: { teamId: intent.teamId, intentId: intent.id, taskId: task.id, employeeId: target.employeeId, error: String(err) },
              })
            })
            await leadIntentStore!.markDone(intent.id)
            log().info('改派支线拒绝只读目标（任务保持待认领）', {
              where: `${WHERE.file}#leadIntentTimer.reassign.readonly`,
              fields: { teamId: intent.teamId, taskId: task.id, employeeId: target.employeeId, intentId: intent.id },
            })
            return
          }
          // 非团队成员先拉入（改派对象必须在本群，回复才回得来 —— 与普通分支同口径）。
          const leadTeam = await teamStore!.get(intent.teamId)
          if (leadTeam !== undefined && !leadTeam.members.some((m) => m.memberType === 'employee' && m.employeeId === target.employeeId)) {
            await teamStore!.addMember(intent.teamId, { memberType: 'employee', employeeId: target.employeeId }).catch((err) => {
              // 拉人失败不阻断改派：投喂不看成员表，但群消息 @ 可能点不到人 → 必须留痕。
              log().warn('改派前拉员工进团队失败（继续改派，群里可能 @ 不到）', {
                where: `${WHERE.file}#leadIntentTimer.reassign`,
                fields: { teamId: intent.teamId, intentId: intent.id, employeeId: target.employeeId, error: String(err) },
              })
            })
          }
          // 2026-12-07：Lead 主动改派是明确决策，豁免回收冷却 —— 否则管家把任务改派回
          // 原负责人（团队里唯一能干这活的人）会被冷却闸门拦死，任务永远挂待认领。
          const claimed = await taskBoardStore!.claim(task.id, task.revision, target.employeeId, { bypassReclaimCooldown: true })
          await mailboxService!.dispatchTask(target.employeeId, intent.leadEmployeeId, {
            id: claimed.id,
            title: claimed.title,
            teamId: intent.teamId,
          })
          // 改派播报（以 Lead 身份）：群里全员可见「这活归谁了」。
          await chatStore!.send({
            teamId: intent.teamId,
            senderKind: 'employee',
            senderId: intent.leadEmployeeId,
            senderName: leadEmp?.name ?? '管家',
            content: `已把超时回收的任务「${claimed.title}」重新指派给 @${target.name}，请用 task_report 回报进展。`,
          }).catch((err) => {
            log().warn('改派播报失败（库已改派，群里没看见归属变化）', {
              where: `${WHERE.file}#leadIntentTimer.reassign`,
              fields: { teamId: intent.teamId, intentId: intent.id, taskId: claimed.id, ownerId: target.employeeId, error: String(err) },
            })
          })
          await auditStore!.record({
            actorKind: 'employee',
            employeeId: intent.leadEmployeeId,
            userId: 'user:local',
            teamId: intent.teamId,
            action: 'task/reassign-lead',
            target: claimed.title,
            detailJson: JSON.stringify({ taskId: claimed.id, ownerId: target.employeeId, ownerName: target.name, intentId: intent.id }),
          })
          await leadIntentStore!.markDone(intent.id)
          log().info('Lead 改派已落地（SLA 回收唤醒）', {
            where: `${WHERE.file}#leadIntentTimer.reassign`,
            fields: { teamId: intent.teamId, taskId: claimed.id, ownerId: target.employeeId, intentId: intent.id },
          })
          return
        }
        /**
         * 2026-12-04：Lead 点名了花名册里没有的岗位（如「@前端开发工程师」尚未入职）。
         * parseMentions 会忽略它；此前直接取 mentions[0] 派活 → 同一句里被顺带 @ 的
         * 「回归用例整理员」成了 H5 开发的负责人。这种时候必须交真人选人/建人，
         * 绝不能顺位抓在册的第一个人。
         */
        const unresolvedMentions = unresolvedMentionLabels(intent.replyText ?? '', roster)
        if (unresolvedMentions.length > 0) {
          const leadEmp = await employeeStore!.get(intent.leadEmployeeId)
          const wanted = unresolvedMentions[0] as string
          await chatStore!.send({
            teamId: intent.teamId,
            senderKind: 'employee',
            senderId: intent.leadEmployeeId,
            senderName: leadEmp?.name ?? '管家',
            content: `任务需要 @${wanted}，但团队里还没有这个岗位，已暂停自动指派；请在下面的选择框里选现有成员，或创建这位员工后再派活。`,
          }).catch((err) => {
            log().warn('未入职岗位提示播报失败', {
              where: `${WHERE.file}#apply().unresolvedMention`,
              fields: { teamId: intent.teamId, intentId: intent.id, error: String(err) },
            })
          })
          void offerAssigneeChoice({
            teamId: intent.teamId,
            leadEmployeeId: intent.leadEmployeeId,
            goal: goalFromIntentText(intent.originalText),
            intentId: intent.id,
            senderName: intent.senderName,
            trigger: 'discussion',
          }).catch((err) => {
            log().warn('未入职岗位转选择框异常（已吞，意图照常闭环）', {
              where: `${WHERE.file}#apply().unresolvedMention`,
              fields: { teamId: intent.teamId, intentId: intent.id, error: String(err) },
            })
          })
          await auditStore!.record({
            actorKind: 'employee',
            employeeId: intent.leadEmployeeId,
            userId: 'user:local',
            teamId: intent.teamId,
            action: 'lead-intent/unresolved-mention',
            target: wanted,
            detailJson: JSON.stringify({ intentId: intent.id, mentions: mentions.map((m) => m.name) }),
          })
          await leadIntentStore!.markDone(intent.id)
          return
        }
        // 2026-12-05 去重闸：同一条真人消息，Lead 会话轮次里可能已经调 task_assign 派过活
        // （sourceKey 为 `assign:` 前缀），兜底定时器随后又按原文拆一遍 → 一件事建两张任务
        // （实证：2e290b5c 详细版 + a0299276 笼统版）。本路径只认 LLM 派活产物，绝不把兜底
        // 自己上一轮建的 `lead-intent:` 任务算成「已派活」（否则自证循环、永远跳过）。
        // 命中就把意图收口到已派的那张任务，不再建单/播报，避免群里再冒一条「已创建任务」。
        const toolAssignedId = findToolAssignedTaskId(await taskBoardStore!.listByTeam(intent.teamId), intent.createdAt)
        if (toolAssignedId !== null) {
          await leadIntentStore!.markSettledByChooser(intent.id, toolAssignedId)
          log().info('Lead 意图兜底建单跳过：本轮已由 task_assign 派活', {
            where: `${WHERE.file}#apply()`,
            fields: { teamId: intent.teamId, intentId: intent.id, taskId: toolAssignedId },
          })
          return
        }
        if (mentions.length > 0) {
          // Lead 回复含 @ → 判定为任务：拆真人原消息为子任务 DAG，全部指派给被@员工（首个）
          const target = mentions[0]!
          // 2026-12-01：真人原消息可能带「引用回复」编码块（<quote>…</quote> + 提示行）。
          // planGoalTasks 只按换行 / 分号 / 顿号拆，不剥就会把标签、提示行、引用正文各拆成一条
          // 任务并串成永不收口的 DAG（实证：一条引用回复被拆成 5 条垃圾任务，首条还是 HTML 标签）。
          // 直接复用 dasep-common 的编解码器，别在这里另写一套正则。
          const goalText = stripQuote(intent.originalText).trim()
          // 2026-12-08（用户口径「这样的就不要创建任务」）——
          // 这条兜底拆单此前只判「管家回复里有没有 @」，没判「这句话配不配当任务」。
          // 真人在回答管家的 1/2/3 选项时回一句「1」，管家回复里带了 @，
          // 于是「1」被 `planGoalTasks` 原样拆成标题为 `1` 的空壳任务派给员工
          //（16:44 实证 ddd34224，员工只能回「缺少需求说明，无法开工」，永久挂看板）。
          // 判据收敛到 domain/task-worthiness（只拦确定不是任务的文本，不误杀真活）：
          // 命中 → 不建任何任务，只把管家那句回话发到群里（真人得看到回应），意图收口。
          if (isNonTaskDirective(goalText)) {
            const skipLead = await employeeStore!.get(intent.leadEmployeeId)
            const skipReply = stripEmptyCodeFences((intent.replyText ?? '').trim())
            if (skipReply !== '') {
              await chatStore!.send({
                teamId: intent.teamId,
                senderKind: 'employee',
                senderId: intent.leadEmployeeId,
                senderName: skipLead?.name ?? 'Lead',
                content: skipReply,
              })
            }
            await auditStore!.record({
              actorKind: 'employee',
              employeeId: intent.leadEmployeeId,
              userId: 'user:local',
              teamId: intent.teamId,
              action: 'task/assign-skipped',
              target: target.name,
              detailJson: JSON.stringify({ intentId: intent.id, reason: 'non-task-text', chars: goalText.length, mention: target.name }),
            })
            log().info('Lead 兜底拆单已拦下：正文不是任务（选项/寒暄），不建任务', {
              where: `${WHERE.file}#apply().nonTaskGuard`,
              fields: { teamId: intent.teamId, intentId: intent.id, chars: goalText.length, mention: target.name },
            })
            await leadIntentStore!.markDone(intent.id)
            return
          }
          const { tasks } = planGoalTasks(goalText, mod.assign.goalSplitMaxChars)
          // 只读沙箱员工写不出代码/文件：自动认领 + 投喂只会换来一句纯文本「接不了」，
          // 然后任务永久 in_progress。改成强制停在「待真人确认派发」，由真人改派或建人。
          const targetEmp = await employeeStore!.get(target.employeeId)
          // 判据收敛到 domain/employee-sandbox（与改派支线、成员选择框共用，避免一处拦一处漏）。
          // 2026-12-04：只读岗位接审查/核查类任务不该被强制「待真人确认」，只有需要写代码/
          // 产文件的活才落 proposed（否则真人会被无意义的确认卡反复打断）。
          const readonlyTarget = isReadonlySandbox(targetEmp) && taskNeedsWritableOutput(goalText)
          // 2026-12-04：@ 到在册但明显不对口的岗位（如 H5 开发 @ 回归用例整理员）→ 强制待确认，
          // 不自动认领投喂。真人仍可在任务板确认后派给他，只是不会被系统默默派错。
          const goalMismatch = isImplementationMismatch(goalText, {
            role: targetEmp?.role ?? null,
            capabilityTags: targetEmp?.capabilityTags ?? [],
          })
          if (tasks.length === 0) {
            // 纯引用 + @ 但没有新指令：不该凭空建任务，也不该让人以为系统「没反应」。
            log().info('Lead 意图未落板：剥掉引用块后没有可执行正文', {
              where: `${WHERE.file}#apply()`,
              fields: { teamId: intent.teamId, intentId: intent.id, quoteOnly: goalText === '', mention: target.name },
            })
          }
          if (tasks.length > 0) {
            // S26f：被@员工不在团队 → 自动 addMember 拉入（「拉员工进聊天室」数据层动作）
            if (lead !== undefined && !lead.members.some((m) => m.memberType === 'employee' && m.employeeId === target.employeeId)) {
              await teamStore!.addMember(intent.teamId, { memberType: 'employee', employeeId: target.employeeId })
            }
            let prevId: string | null = null
            let assigned = 0
            // L3（2026-11-09）：派发确认闸必须覆盖**群聊主路径**。此前只有 Lead 的 `task_assign` 工具
            // 会落 proposed，而「真人发消息 → 管家回 @ 谁」这条最常用的路直接 claim + 投喂 ——
            // 设置页里开着「派发前需真人确认」，实际只有管家主动调工具才拦得住，比没有闸更危险。
            // 只读目标强制确认（2026-12-01）：配置默认关，但派给 read-only 员工是确定性挂死，
            // 不受配置取舍影响 —— 落成 proposed，真人在任务板点头后才叫醒员工。
            const reviewGate = mod.assign.assignReviewEnabled || readonlyTarget || goalMismatch
            let proposed = 0
            // 幂等键：同一条意图的同一个子任务只建一次。消费者在 markDone 之前抛异常会整段
            // 重跑（attempts<3），此前每跑一次就多一套子任务 → 任务板翻倍/重复派活。
            for (const [index, item] of tasks.entries()) {
              const sourceKey = `lead-intent:${intent.id}:${index}`
              const existed = await taskBoardStore!.findBySourceKey(intent.teamId, sourceKey)
              // 显式两步（不用 `existed ?? await create(...)`：TS 会因 create 的参数引用
              // 循环推断成 any，TS7022）。
              let task = existed
              if (task === undefined) {
                task = await taskBoardStore!.create({
                  teamId: intent.teamId,
                  title: item.title,
                  description: item.description ?? undefined,
                  ownerId: target.employeeId,
                  blockedBy: prevId !== null ? [prevId] : undefined,
                  sourceKey,
                  // 2026-12-01：管家（Lead）在群里 @ 某人派的活 = 数字员工指派 → 员工可拒接，
                  // 拒接会回收并弹「换人 / 建新员工」选择框（见 task-decline-reclaim.ts）。
                  // 真人 @ 派的是 human-direct，必须执行，不走拒接回收。
                  assignSource: 'employee' as const,
                  // 草案也要写清「打算给谁」：批准的人才有依据（claim 的守卫会拦住它）。
                  ...(reviewGate ? { dispatchState: 'proposed' as const } : {}),
                })
              }
              // 只有本次真的新建才 claim + 投喂（既有任务说明上一轮已经派过了）。
              if (existed === undefined) {
                if (reviewGate) {
                  // 停在「待派发」：不认领、不投喂，等真人在任务板点头（approveAndStart 会接着做）。
                  proposed += 1
                } else if ((task.blockedBy ?? []).length === 0) {
                  // 串行依赖任务（blockedBy 非空）暂不认领/投喂，等前置完成由「完成钩子」自动解锁；
                  // 否则串行 DAG 会同时开工。首任务（无 blockedBy）立即认领+投喂。
                  await taskBoardStore!.claim(task.id, task.revision, target.employeeId)
                  await mailboxService.dispatchTask(target.employeeId, intent.leadEmployeeId, {
                    id: task.id,
                    title: task.title,
                    teamId: intent.teamId,
                  })
                  // 群聊入口 → 派活的关键一跳：任务号 / 负责人 / 意图号三者可互相反查。
                  log().info('群聊任务已认领并投喂（首任务立即开工）', {
                    where: `${WHERE.file}#apply().assign`,
                    fields: { teamId: intent.teamId, intentId: intent.id, taskId: task.id, ownerId: target.employeeId, index },
                  })
                } else {
                  log().info('群聊任务落板但暂不投喂（等前置完成再解锁）', {
                    where: `${WHERE.file}#apply().assign`,
                    fields: { teamId: intent.teamId, intentId: intent.id, taskId: task.id, blockedBy: task.blockedBy ?? [] },
                  })
                }
                assigned += 1
              }
              prevId = task.id
            }
            // 聊天室协作消息（以 Lead 身份发言）：拉人后把协作现场落到团队聊天室，全员可见可讨论。
            // 重试且全部命中既有任务时**不再播报**（否则同一批任务被重复刷屏）。
            if (assigned > 0) {
              const leadEmp = await employeeStore!.get(intent.leadEmployeeId)
              // 派发确认开着时口径必须改：说「已派发/请在群里跟进」而员工其实没收到，是最容易出的假象。
              // 播报也必须剥掉 <quote> 标签：整段 originalText 塞进群消息会把编码标签直接露给用户。
              const displayGoal = goalText.length > 120 ? `${goalText.slice(0, 120)}…` : goalText
              const readonlyNote = readonlyTarget
                ? `（@${target.name} 是只读岗位，写不出代码/文件，建议改派可写成员或创建新员工）`
                : goalMismatch
                  ? `（@${target.name} 的岗位与这条任务不对口，已停在待确认；请核对后再放行）`
                  : ''
              const collabText =
                proposed > 0
                  ? `已创建任务「${displayGoal}」（${assigned} 个子任务），其中 ${proposed} 条**待真人确认派发**${readonlyNote}，确认后才会叫醒 @${target.name}。`
                  : `已创建任务「${displayGoal}」（${assigned} 个子任务）并指派 @${target.name}，请在聊天室跟进讨论。`
              await chatStore!.send({
                teamId: intent.teamId,
                senderKind: 'employee',
                senderId: intent.leadEmployeeId,
                senderName: leadEmp?.name ?? 'Lead',
                content: collabText,
              })
            }
            await auditStore!.record({
              actorKind: 'employee',
              employeeId: intent.leadEmployeeId,
              userId: 'user:local',
              teamId: intent.teamId,
              action: 'task/assign-lead',
              target: target.name,
              detailJson: JSON.stringify({ intentId: intent.id, tasks: assigned, proposed, mention: target.name, source: intent.source, pulledIntoTeam: true }),
            })
            log().info(`Lead 意图已落板：${assigned} 个子任务 → ${target.name}（来源 ${intent.source}，已拉入聊天室）`, {
              where: `${WHERE.file}#apply()`,
              fields: { intentId: intent.id, assigned, proposed, gate: reviewGate },
            })
          }
        } else {
          // 未命中 @ → Lead 判定为讨论：以 Lead 身份回发聊天室（讨论可见可续）
          const leadEmp = await employeeStore!.get(intent.leadEmployeeId)
          // 2026-11-08：模型偶尔在回复末尾多吐一个孤立的 ```，落库后前端会渲染成空代码块；
          // 清洗后若整条只剩空围栏 → 视为无有效回复，不进群（也别让 DAO 抛「消息不能为空」）。
          const reply = stripEmptyCodeFences((intent.replyText ?? '').trim())
          if (reply !== '') {
            await chatStore!.send({
              teamId: intent.teamId,
              senderKind: 'employee',
              senderId: intent.leadEmployeeId,
              senderName: leadEmp?.name ?? 'Lead',
              content: reply,
            })
            await auditStore!.record({
              actorKind: 'employee',
              employeeId: intent.leadEmployeeId,
              userId: 'user:local',
              teamId: intent.teamId,
              action: 'chat/lead-reply',
              target: intent.senderName,
              detailJson: JSON.stringify({ intentId: intent.id, chars: reply.length }),
            })
          }
          // 2026-12-02 确定性补挂（用户拍板口径 1「宽松关键词确认」）：Lead 只回纯文本、
          // 没 @、没建任务 —— 这正是模型「只说话不动作」导致「没弹框」的根因。命中关键词就
          // fire-and-forget 挂一张成员选择框（现有成员 / 创建新员工 / 跳过），选完由系统
          // 现场建任务并派活（一步闭环，见 lead-intent-assignee-chooser.ts）。
          // **绝不 await**：本分支在 2s 轮询的意图消费者里，await 60s 弹层会把后续意图全堵住。
          // 2026-12-07 短路：引用材料块里已有已分配任务的执行者 → 这条活已经挂着人，
          // 再弹「选负责人」是误判（管家汇报阻塞点时「前端开发 / 无法 / 补充」会命中缺人关键词）。
          if (!hasAssignedTaskRefInText(intent.originalText) && shouldOfferAssigneeChoice(intent.originalText, intent.replyText)) {
            void offerAssigneeChoice({
              teamId: intent.teamId,
              leadEmployeeId: intent.leadEmployeeId,
              // 2026-12-02：引用块里的真实目标优先（「引用旧播报 + 重试」不能只用「重试」建人建单）。
              goal: goalFromIntentText(intent.originalText),
              intentId: intent.id,
              senderName: intent.senderName,
              trigger: 'discussion',
            }).catch((err) => {
              log().warn('讨论分支补挂选择框异常（已吞，意图照常闭环）', {
                where: `${WHERE.file}#apply().assigneeChooser`,
                fields: { teamId: intent.teamId, intentId: intent.id, error: String(err) },
              })
            })
          }
        }
        await leadIntentStore!.markDone(intent.id)
      } catch (err) {
        // U2：异常不再导致「markDone 缺失 → 该条永久 pending 阻塞后续意图」。
        // attempts 已 +1；<3 下轮重试，≥3 置 failed 终态（takePending 同步排除 attempts≥3）。
        log().warn(`Lead 意图消费失败（attempts=${attempts}）：${String(err)}`, {
          where: `${WHERE.file}#apply()`,
          intentId,
        })
        // 毒丸上限现读（catch 块拿不到 try 里的 mod —— 设置读失败也不能拖垮异常路径）。
        const maxAttempts = getEmployeeModuleSettings().assign.intentMaxAttempts
        if (attempts >= maxAttempts && intentId !== '') {
          try {
            await leadIntentStore!.markFailed(intentId)
            await auditStore!.record({
              actorKind: 'human',
              employeeId: null,
              userId: 'user:local',
              teamId: intentTeamId === '' ? undefined : intentTeamId,
              action: 'lead-intent/failed',
              target: intentSender,
              detailJson: JSON.stringify({ intentId, attempts, maxAttempts, reason: 'consume-retry-exhausted' }),
            })
            log().warn(`Lead 意图重试 ${maxAttempts} 次仍失败 → 置 failed 终态（毒丸已隔离，队列继续消费）`, {
              where: `${WHERE.file}#apply()`,
              intentId,
            })
          } catch (err) {
            // 置终态失败不影响队列（takePending 已排除 attempts≥3）
            log().warn(`Lead 意图置 failed 终态失败（队列继续消费）：${String(err)}`, { where: `${WHERE.file}#apply()`, intentId })
          }
        } else if (intentId !== '') {
          // P1-5：未达重试上限 → 回退 claimed_at，下轮 takePending 可正常重取（避免卡「已认领」永久不动）。
          await leadIntentStore!.releaseClaim(intentId).catch((err) => {
            // 释放认领失败不影响队列（takePending 已排除 attempts≥3，下轮可重取）。
            log().warn(`Lead 意图释放认领失败（下轮仍可重取）：${String(err)}`, { where: `${WHERE.file}#apply()`, intentId })
          })
        }
      } finally {
        leadIntentBusy.v = false
      }
    })()
  }, 2000)
  log().info('Lead 意图消费者已启动（2s 轮询，聊天室无 @ 消息 → Lead 分析 → 指派/讨论）', { where: `${WHERE.file}#apply()` })
  // S34：数字员工任务 SLA 阈值 —— **可配**（employeeModule.sla，config.yml），每 tick 现读
  //（设置页改完即生效，无需重启；读取失败回落代码默认，见 domain/employee-settings.ts）。
  const slaThresholds = (): WatchThresholds => {
    const s = getEmployeeModuleSettings().sla
    return {
      outputStallMs: s.outputStallMinutes * 60_000,
      progressStallMs: s.progressStallMinutes * 60_000,
      escalateMs: s.escalateMinutes * 60_000,
      deadlineMs: s.deadlineMinutes * 60_000,
    }
  }
  // ---------- P3/U3 巡检器骨架（60s）：Lead 不回复兜底 ----------
  // ⚠️ 这是「与 P5 同一 timer」的落地：P5 的 SLA 看门狗（heartbeat 超时催办/改派/回收）与
  // 容错闭环（mailbox 运行期重投）都直接挂在本 tick 上，不另建 timer（避免多 timer 竞态）。
  // awaiting 兜底超时可配（employeeModule.assign.intentAwaitingTimeoutSeconds，秒 → ms）。
  const awaitingTimeoutMs = () => getEmployeeModuleSettings().assign.intentAwaitingTimeoutSeconds * 1000
  /**
   * 验收收尾的依赖（超时自动通过用）。任一 store 未装配 → null，本 tick 跳过验收兜底。
   *
   * 用局部 const 收窄：这几个是模块级 `let ... | null`，直接塞进对象会让类型一直是
   * `| null`（TS 不会为可变捕获变量保持收窄）。
   */
  const settleDepsOf = (): TaskSettleDeps | null => {
    const tb = taskBoardStore
    const cs = chatStore
    const ts = teamStore
    const es = employeeStore
    if (tb === null || cs === null || ts === null || es === null) return null
    return {
        taskBoard: tb, chat: cs, teams: ts, employees: es, mailbox: mailboxService,
    }
  }
  /**
   * 求助超时兜底的依赖（同 settleDepsOf 的收窄理由）。
   *
   * 比工具侧多一个 `sendToTaskChat`：兜底是**替无人答复的求助收尾**，
   * 员工必须收到「没人答你，你自己决定」这句话，否则任务恢复了但他不知道。
   */
  const askDepsOf = (): TaskAskDeps | null => {
    const tb = taskBoardStore
    const cs = chatStore
    const ts = teamStore
    const es = employeeStore
    if (tb === null || cs === null || ts === null || es === null) return null
    return {
      taskBoard: tb,
      chat: cs,
      teams: ts,
      employees: es,
      mailbox: mailboxService,
      sendToTaskChat: (employeeId: string, taskId: string, text: string) => sessionService.sendTaskChat(employeeId, taskId, text),
    }
  }
  let supervisorTimer: ReturnType<typeof setInterval> | null = null
  // L8（2026-11-09）：四类定时扫描共用一个上限。取满 = 本轮可能被截断（排在后面的任务本轮
  // 完全没被评估），所以到顶要告警一次——此前上限 50 且无声截断，积压超过 50 就等于「越忙越看不见」。
  const SUPERVISOR_SCAN_LIMIT = 200
  const saturatedScans = new Set<string>()
  const checkScanSaturation = (label: string, rows: number): void => {
    if (rows < SUPERVISOR_SCAN_LIMIT) {
      saturatedScans.delete(label)
      return
    }
    if (saturatedScans.has(label)) return
    saturatedScans.add(label)
    log().warn(`定时扫描「${label}」已取满 ${rows} 条，可能有未评估的积压（按最旧优先，下轮继续）`, { where: `${WHERE.file}#supervisor` })
  }
  // L6（2026-11-09）：上一轮「待授权请求 id」快照（null = 尚未建快照，首轮只记录不播报）。
  let approvalSnapshot: Set<string> | null = null
  // P0-2：防重入 in-flight 锁（与 outbox / leadIntent 同款）—— 60s 一轮重活，回调未结束时下一 tick 不进入。
  const supervisorBusy = { v: false }
  supervisorTimer = setInterval(() => {
    if (supervisorBusy.v) return
    supervisorBusy.v = true
    void (async () => {
      try {
        // T4（2026-10-31）：授权超时主动清扫。此前只在「有人来查授权列表」时才结案，
        // 没人看任务板 = 员工干等到数据源 30min 硬超时，且人永远不知道错过了什么。
        try {
          const expired = await approvalService.sweepTimeouts()
          if (expired > 0) {
            log().info('授权超时清扫完成（已 fail-closed 拒绝并回执）', {
              where: `${WHERE.file}#apply()`,
              expired,
            })
          }
        } catch (err) {
          log().warn('授权超时清扫失败（下轮重试）', { where: `${WHERE.file}#apply()`, error: String(err) })
        }
        // U3：awaiting 超过兜底时限（Lead 未回复）→ 以 Lead 身份回聊天室 + 置终态，不再永久挂起。
        const mod = getEmployeeModuleSettings()
        const waitMin = mod.assign.intentAwaitingTimeoutSeconds / 60
        const waitLabel = Number.isInteger(waitMin) && waitMin >= 1 ? `${waitMin} 分钟` : `${mod.assign.intentAwaitingTimeoutSeconds} 秒`
        const stale = await leadIntentStore!.listAwaitingOlderThan(Date.now() - awaitingTimeoutMs(), 20, mod.assign.intentMaxAttempts)
        for (const intent of stale) {
          try {
            // 2026-12-04：派活链路（task_assign / 选择框闭环）不回写 lead_intent 状态，
            // 巡检只看 wall-clock + awaiting 会误报。Lead 其实已判定并派了任务后，到点
            // 仍会发「未在 N 分钟内给出判定」，还触发 timeout 选择框把任务 handOff 给管家
            // 自己（管家随即「这个任务由我直接承接」读文档写码）。发回执前先复查同团队、
            // 本意图创建后窗口内是否已产出任务：有 = 已判定，直接收口，跳过回执与补挂。
            if (intent.intentKind === 'task') {
              const settledTaskId = findSettledTaskId(
                await taskBoardStore!.listByTeam(intent.teamId),
                intent.createdAt,
              )
              if (settledTaskId !== null) {
                await leadIntentStore!.markSettledByChooser(intent.id, settledTaskId)
                log().info('awaiting 超时巡检：已产出任务 → 判定已完成，跳过超时回执与补挂选择框', {
                  where: `${WHERE.file}#apply()`,
                  intentId: intent.id,
                  taskId: settledTaskId,
                })
                continue
              }
            }
            // 2026-12-07 改派意图超时兜底（用户拍板）：这是 SLA 回收唤醒的**改派**意图（reassignTaskId
            // 非空），任务已存在且待认领 —— 走通用回执会说「未创建任何任务，请重新发起」（事实错误），
            // 补挂选择框也是「新建任务」语义的错位。确定性兜底：Lead 4 分钟没判定（如连续 429）时，
            // ① 任务仍待认领且原负责人（lastReclaimOwnerId）仍在职 → 直接 claim（豁免冷却）+ 投喂 +
            //    播报「已退回原负责人」；② 否则如实播报「待认领，请到任务板指派」。绝不弹建任务选择框。
            if (intent.intentKind === 'task' && intent.reassignTaskId !== null && intent.reassignTaskId !== '') {
              const rt = await taskBoardStore!.get(intent.reassignTaskId).catch(() => undefined)
              if (rt !== undefined && rt.status === 'pending' && rt.cancelledAt === null) {
                const prevOwnerId = rt.lastReclaimOwnerId
                const prevOwner = prevOwnerId === null ? undefined : await employeeStore!.get(prevOwnerId).catch(() => undefined)
                if (prevOwnerId !== null && prevOwner !== undefined && prevOwner.status === 'active') {
                  try {
                    const claimed = await taskBoardStore!.claim(rt.id, rt.revision, prevOwnerId, { bypassReclaimCooldown: true })
                    await mailboxService!.dispatchTask(prevOwnerId, intent.leadEmployeeId, {
                      id: claimed.id,
                      title: claimed.title,
                      teamId: intent.teamId,
                    })
                    await chatStore!.send({
                      teamId: intent.teamId,
                      senderKind: 'human',
                      senderId: SYSTEM_SENDER_ID,
                      senderName: '助理',
                      content: `↩️ 管家未在时限内改派，任务「${claimed.title}」已自动退回原负责人 @${prevOwner.name} 继续；如需换人，请到任务板改派。`,
                      taskIds: [claimed.id],
                    })
                    await leadIntentStore!.markSettledByChooser(intent.id, claimed.id)
                    await auditStore!.record({
                      actorKind: 'human',
                      employeeId: null,
                      userId: 'user:local',
                      teamId: intent.teamId,
                      action: 'lead-intent/reassign-timeout-fallback',
                      target: claimed.title,
                      detailJson: JSON.stringify({ intentId: intent.id, taskId: claimed.id, ownerId: prevOwnerId }),
                    })
                    log().info('改派意图超时 → 已自动退回原负责人', {
                      where: `${WHERE.file}#apply()`,
                      intentId: intent.id,
                      taskId: claimed.id,
                      ownerId: prevOwnerId,
                    })
                  } catch (err) {
                    // 兜底失败（并发被认领 / 版本变更 / 投喂失败）：如实回执收口，不重试不弹框。
                    await chatStore!.send({
                      teamId: intent.teamId,
                      senderKind: 'human',
                      senderId: SYSTEM_SENDER_ID,
                      senderName: '助理',
                      content: `任务「${rt.title}」已超时回收、待认领；管家未按时改派，自动退回原负责人也失败了（${err instanceof Error ? err.message : String(err)}）。请到任务板手动指派。`,
                      taskIds: [rt.id],
                    }).catch(() => undefined)
                    await leadIntentStore!.incAttempt(intent.id)
                    await leadIntentStore!.markFailed(intent.id)
                    log().warn('改派意图超时兜底失败 → 已如实回执并置终态', {
                      where: `${WHERE.file}#apply()`,
                      intentId: intent.id,
                      taskId: rt.id,
                      error: String(err),
                    })
                  }
                } else {
                  await chatStore!.send({
                    teamId: intent.teamId,
                    senderKind: 'human',
                    senderId: SYSTEM_SENDER_ID,
                    senderName: '助理',
                    content: `任务「${rt.title}」已超时回收、待认领，管家未按时改派。请到任务板手动指派，或稍后再 @ 管家。`,
                    taskIds: [rt.id],
                  }).catch(() => undefined)
                  await leadIntentStore!.incAttempt(intent.id)
                  await leadIntentStore!.markFailed(intent.id)
                  log().info('改派意图超时且无原负责人可退 → 已如实回执并置终态', {
                    where: `${WHERE.file}#apply()`,
                    intentId: intent.id,
                    taskId: rt.id,
                  })
                }
              } else {
                // 任务已不在待认领（中途被认领/取消/不存在）：改派已无意义，如实回执闭环。
                await chatStore!.send({
                  teamId: intent.teamId,
                  senderKind: 'human',
                  senderId: SYSTEM_SENDER_ID,
                  senderName: '助理',
                  content: `任务「${rt === undefined ? intent.reassignTaskId : rt.title}」当前已不在待认领状态（${rt === undefined ? '已不存在' : rt.status}），无需改派。`,
                  taskIds: rt === undefined ? undefined : [rt.id],
                }).catch(() => undefined)
                await leadIntentStore!.markDone(intent.id)
                log().info('改派意图超时时任务已不在待认领 → 如实回执闭环', {
                  where: `${WHERE.file}#apply()`,
                  intentId: intent.id,
                  taskId: intent.reassignTaskId,
                })
              }
              continue
            }
            // L1/L6：收口/授权意图超时的回执不能说「请 @ 指定员工」—— 那会把「汇总失败」
            // 引导成再派一份活；按意图种类给各自的下一步。
            const content =
              intent.intentKind === 'collect'
                ? `这条汇总请求管家未在 ${waitLabel}内处理完；各任务的小结已由助理直接发在群里，也可到任务板查看，无需再 @ 管家汇总。`
                : intent.intentKind === 'approval'
                ? `管家未在 ${waitLabel}内对授权请求给出回复，请直接到授权面板批准或拒绝（超时按拒绝执行）。`
                : `暂无处理结果（Lead 未在 ${waitLabel}内给出判定），请稍后重试或直接 @ 指定员工。`
            // 2026-12-01：超时兜底改由**助理（系统回执）**发出，不再用管家身份。
            // 旧实现 senderKind='employee'/senderId=leadEmployeeId，让这条「管家没能给出结论」
            // 的播报看起来像管家本人答非所问（与真人同一时刻的状态询问并排出现，极易误读）。
            // 助理 = human + 固定零 UUID（与 employee-rpc 的 say/answerStatus 同一口径），
            // 前端渲染成系统助理气泡，不与管家本人的回复混淆。
            await chatStore!.send({
              teamId: intent.teamId,
              senderKind: 'human',
              senderId: SYSTEM_SENDER_ID,
              senderName: '助理',
              content,
            })
            await leadIntentStore!.incAttempt(intent.id)
            await leadIntentStore!.markFailed(intent.id)
            await auditStore!.record({
              actorKind: 'human',
              employeeId: null,
              userId: 'user:local',
              teamId: intent.teamId,
              action: 'lead-intent/timeout',
              target: intent.senderName,
              detailJson: JSON.stringify({ intentId: intent.id, kind: intent.intentKind, waitedMs: Date.now() - intent.createdAt }),
            })
            log().info(`Lead 未在 ${waitLabel}内判定 → 已回执聊天室并置终态`, {
              where: `${WHERE.file}#apply()`,
              intentId: intent.id,
            })
            // 2026-12-02 双保险：Lead 超过时限压根没给判定 —— 这是「没弹框」的另一类确定性失败，
            // 与讨论分支的关键词判据互补（那条可能漏判，这条无条件）。只对 task 类补挂：
            // collect/approval 是汇总/授权，不该被引导成再派一份活。
            // fire-and-forget：本循环在 60s 巡检里，await 60s 弹层会拖慢整轮巡检。
            // 2026-12-07 短路同讨论分支：引用已分配任务时不该让真人重新选负责人。
            if (intent.intentKind === 'task' && !hasAssignedTaskRefInText(intent.originalText)) {
              void offerAssigneeChoice({
                teamId: intent.teamId,
                leadEmployeeId: intent.leadEmployeeId,
                // 2026-12-02：同上，引用块里的真实目标优先。
                goal: goalFromIntentText(intent.originalText),
                intentId: intent.id,
                senderName: intent.senderName,
                trigger: 'timeout',
              }).catch((err) => {
                log().warn('超时兜底补挂选择框异常（已吞）', {
                  where: `${WHERE.file}#apply().assigneeChooser`,
                  fields: { teamId: intent.teamId, intentId: intent.id, error: String(err) },
                })
              })
            }
          } catch (err) {
            // 单条兜底失败不阻断其余。但**必须保证这条意图最终能收口**，否则它会每分钟重进这个
            // stale 列表、永远不终态（2026-11-09 实测：团队被删后 `chatStore.send` 报「消息所属团队
            // 不存在」，send 在 markFailed 之前 → attempts 不涨 → 无限重试）。
            // 两种情况走终态：① 团队没了（回执永远发不出去）② 失败次数到顶。
            const missingTeam = String(err).includes('团队不存在') || String(err).includes('团队已删除')
            const nextAttempts = (typeof intent.attempts === 'number' ? intent.attempts : 0) + 1
            const capped = nextAttempts >= mod.assign.intentMaxAttempts
            log().warn('单条 awaiting 超时兜底失败', {
              where: `${WHERE.file}#apply()`,
              fields: { intentId: intent.id, kind: intent.intentKind, missingTeam, nextAttempts, error: String(err) },
            })
            if (missingTeam || capped) {
              try {
                await leadIntentStore!.incAttempt(intent.id)
                await leadIntentStore!.markFailed(intent.id)
                await auditStore!.record({
                  actorKind: 'human',
                  employeeId: null,
                  userId: 'user:local',
                  teamId: intent.teamId,
                  action: missingTeam ? 'lead-intent/timeout-orphan' : 'lead-intent/timeout-unreplied',
                  target: intent.senderName,
                  detailJson: JSON.stringify({
                    intentId: intent.id,
                    kind: intent.intentKind,
                    missingTeam,
                    attempts: nextAttempts,
                    error: String(err).slice(0, 200),
                  }),
                })
                log().info('awaiting 超时兜底：回执发不出 → 直接置终态（不再重试）', {
                  where: `${WHERE.file}#apply()`,
                  fields: { intentId: intent.id, missingTeam, nextAttempts },
                })
              } catch (err2) {
                log().warn('awaiting 超时兜底：置终态也失败（下轮再试）', {
                  where: `${WHERE.file}#apply()`,
                  fields: { intentId: intent.id, error: String(err2) },
                })
              }
            }
          }
        }
        // 交付验收超时自动通过（2026-11-01）：验收是**人的动作**，人一忙就忘。没有兜底时
        // 任务会永久挂在「待验收」，看板越堆越多，最后没人再看它。
        // 留痕：`reviewed_by = 'system:timeout'` —— 面板上能与「人工点头」区分开，不假装是真人验的。
        try {
          const autoHours = getEmployeeModuleSettings().task.autoAcceptHours
          if (autoHours > 0) {
            const deadline = Date.now() - autoHours * 3_600_000
            const settle = settleDepsOf()
            const pendingReview = await taskBoardStore!.listPendingReview(SUPERVISOR_SCAN_LIMIT)
            checkScanSaturation('待验收', pendingReview.length)
            for (const waiting of pendingReview) {
              if (waiting.submittedAt === null || waiting.submittedAt > deadline) continue
              try {
                const note = `超时 ${autoHours} 小时未验收，自动通过`
                const settled = await taskBoardStore!.acceptReview(waiting.id, waiting.revision, 'system:timeout', note)
                if (settle !== null) {
                  await afterAccept(settle, settled, settled.ownerId ?? 'system:timeout', 'system:timeout', note)
                }
                log().info('待验收超时 → 自动通过', {
                  where: `${WHERE.file}#apply()`,
                  taskId: settled.id,
                  ownerId: settled.ownerId,
                  waitedMs: Date.now() - (waiting.submittedAt ?? Date.now()),
                })
              } catch (err) {
                // 单条失败（并发被人工抢先验收 / revision 变了）不阻断其余
                log().warn(`单条验收超时自动通过失败（下轮重试）：${String(err)}`, { where: `${WHERE.file}#apply()`, taskId: waiting.id })
              }
            }
          }
        } catch (err) {
          log().warn('验收超时兜底失败（下轮重试）', { where: `${WHERE.file}#apply()`, error: String(err) })
        }
        // 待派发超时兜底（2026-11-01）：默认 escalate = **什么都不做**（一直等人）——
        // 把「该不该派这活」替人决定，比让任务多等两天糟糕得多。只有显式选了
        // auto-approve / reject 的部署才在这里动作，且一律留痕（操作人 system:timeout）。
        try {
          const assignPolicy = getEmployeeModuleSettings().assign
          if (assignPolicy.assignReviewEnabled && assignPolicy.reviewTimeoutAction !== 'escalate' && assignPolicy.reviewTimeoutMinutes > 0) {
            const deadline = Date.now() - assignPolicy.reviewTimeoutMinutes * 60_000
            const settle = settleDepsOf()
            const pendingDispatch = await taskBoardStore!.listPendingDispatch(SUPERVISOR_SCAN_LIMIT)
            checkScanSaturation('待派发确认', pendingDispatch.length)
            for (const draft of pendingDispatch) {
              if (draft.createdAt > deadline) continue
              try {
                if (settle === null) break
                if (assignPolicy.reviewTimeoutAction === 'auto-approve') {
                  const leadId = (await teamStore!.get(draft.teamId))?.leadEmployeeId ?? draft.ownerId ?? 'system:timeout'
                  await approveAndStart(settle, draft, leadId, 'system:timeout')
                } else {
                  await rejectDispatchWithNote(
                    settle,
                    draft,
                    'system:timeout',
                    `超时 ${assignPolicy.reviewTimeoutMinutes} 分钟未确认，按设置自动驳回`,
                  )
                }
                log().info('待派发超时 → 按设置处理', {
                  where: `${WHERE.file}#apply()`,
                  taskId: draft.id,
                  action: assignPolicy.reviewTimeoutAction,
                  waitedMs: Date.now() - draft.createdAt,
                })
              } catch (err) {
                // 单条失败（并发被真人抢先处理 / revision 变了）不阻断其余
                log().warn(`单条派发超时兜底失败（下轮重试）：${String(err)}`, { where: `${WHERE.file}#apply()`, taskId: draft.id })
              }
            }
          }
        } catch (err) {
          log().warn('派发确认超时兜底失败（下轮重试）', { where: `${WHERE.file}#apply()`, error: String(err) })
        }
        // 待授权（L6，2026-11-09）：审批请求**创建时一点动静都没有** —— 唯一主动出群的是
        // 120min 超时后的拒绝回执（fail-closed 关得对，但员工白等了两小时）。这里按「上轮 id 快照」
        // 做差集：新增请求立刻落群播报；管家在场时同时叫醒它（可代批，或催真人去面板点）。
        // 首轮只建快照不播报（否则重启后历史 pending 会被一次性刷屏）。
        try {
          const approvals = await approvalService.list({})
          const prev = approvalSnapshot
          approvalSnapshot = new Set(approvals.map((a) => a.id))
          if (prev !== null) {
            for (const a of approvals) {
              if (prev.has(a.id) || a.teamId === null) continue
              try {
                await chatStore!.send({
                  teamId: a.teamId,
                  senderKind: 'human',
                  senderId: SYSTEM_SENDER_ID,
                  senderName: '授权看板',
                  content: `⏳ 员工「${a.employeeName ?? '未知'}」请求授权：${a.toolName}（${a.reason}）。请在授权面板批准或拒绝；超时未处理按拒绝执行。`,
                  ...(a.taskId === null ? {} : { taskIds: [a.taskId] }),
                })
                const leadId = (await teamStore!.get(a.teamId))?.leadEmployeeId ?? null
                if (leadId !== null) {
                  await mailboxService.notifyTaskIntent({
                    toLeadId: leadId,
                    fromId: leadId,
                    teamId: a.teamId,
                    originalText: `员工「${a.employeeName ?? '未知'}」请求授权执行「${a.toolName}」，原因：${a.reason}。请在授权面板批准或拒绝；符合策略时你也可以直接代批并说明依据。`,
                    senderName: '授权看板',
                    kind: 'approval',
                  })
                }
                await auditStore!.record({
                  actorKind: 'human',
                  employeeId: a.employeeId,
                  userId: 'user:local',
                  teamId: a.teamId,
                  action: 'approval/request-announced',
                  target: a.employeeName ?? '',
                  detailJson: JSON.stringify({ askId: a.id, toolName: a.toolName, taskId: a.taskId, leadId }),
                })
                log().info('新增授权请求 → 已播报（并按需叫醒管家）', {
                  where: `${WHERE.file}#apply()`,
                  askId: a.id,
                  teamId: a.teamId,
                  leadId,
                })
              } catch (err) {
                log().warn(`单条授权请求播报失败（下轮不再重试，面板仍可见）：${String(err)}`, { where: `${WHERE.file}#apply()`, askId: a.id })
              }
            }
          }
        } catch (err) {
          log().warn('授权请求快照扫描失败（下轮重试）', { where: `${WHERE.file}#apply()`, error: String(err) })
        }
        // 求助超时兜底（2026-11-01）：`task_ask` 会暂停 SLA 计时（不催正在等人回话的员工），
        // 代价是「没人答就永远停在那儿」。所以必须有这条到点唤醒。
        // 动作**不是替人拍板**：恢复任务 + 明确告诉他没人回复、请自行按最合理方式推进并写清判断。
        // 最坏结果是员工自己做了个决定（可复盘），而不是任务静默死掉。
        try {
          const askTimeout = getEmployeeModuleSettings().task.askTimeoutHours
          if (askTimeout > 0) {
            const deps = askDepsOf()
            if (deps !== null) {
              const handled = await recoverExpiredAsks(deps, askTimeout)
              if (handled > 0) {
                log().info('求助超时 → 恢复执行', { where: `${WHERE.file}#apply()`, handled, hours: askTimeout })
              }
            }
          }
        } catch (err) {
          log().warn('求助超时兜底失败（下轮重试）', { where: `${WHERE.file}#apply()`, error: String(err) })
        }
        // 待开工老化（L5，2026-11-09）：pending 是**唯一没有任何扫描覆盖**的状态 ——
        // SLA 只看 in_progress，验收/答复/派发各有兜底，而「派下去了却没人动手」既不催员工、
        // 也不提醒人，任务就静静烂在任务板里。这里按 pending_nudge_at 节流催办：
        //   proposed（等人点头）→ 群里提醒一次（催的不是员工，是真人）；
        //   已批准却仍是 pending → 说明投喂失败/员工没接到，重新 claim + 投喂（幂等）；
        //   无 owner → 不归这里管（属于待派发/待认领的人工动作）。
        try {
          const nudgeMin = getEmployeeModuleSettings().task.pendingNudgeMinutes
          if (nudgeMin > 0) {
            const threshold = Date.now() - nudgeMin * 60_000
            const stalePending = await taskBoardStore!.listStalePending(threshold, SUPERVISOR_SCAN_LIMIT)
            checkScanSaturation('待开工', stalePending.length)
            const due = stalePending.filter(
              (t) => t.pendingNudgeAt === null || Date.now() - t.pendingNudgeAt >= nudgeMin * 60_000,
            )
            let reminded = 0
            let redispatched = 0
            for (const stale of due) {
              try {
                // 2026-11-26 汇总容器豁免：容器本身不开工（正常会被立即认领成 in_progress），
                // 万一认领那一步失败而留在 pending，也不能按「派下去了没人接」重新投喂给 Lead。
                if (isContainerTask(stale)) continue
                if (stale.dispatchState === 'proposed') {
                  await chatStore!.send({
                    teamId: stale.teamId,
                    senderKind: 'human',
                    senderId: SYSTEM_SENDER_ID,
                    senderName: '任务看板',
                    content: `任务「${stale.title}」已停在「待派发确认」超过 ${nudgeMin} 分钟，请到任务板确认或驳回。`,
                  })
                  reminded += 1
                } else if (stale.ownerId !== null) {
                  const claimed = await taskBoardStore!.claim(stale.id, stale.revision, stale.ownerId)
                  const leadId = (await teamStore!.get(stale.teamId))?.leadEmployeeId ?? stale.ownerId
                  // 带 teamId：投喂成功即登记运行轮次（后续 @ 走排队而不是再建并行任务）。
                  await mailboxService.dispatchTask(stale.ownerId, leadId, {
                    id: claimed.id,
                    title: claimed.title,
                    teamId: stale.teamId,
                  })
                  await chatStore!.send({
                    teamId: stale.teamId,
                    senderKind: 'human',
                    senderId: SYSTEM_SENDER_ID,
                    senderName: '任务看板',
                    content: `任务「${stale.title}」派下去 ${nudgeMin} 分钟仍未开工，已再次叫醒负责人；如持续无响应，请在任务板换人。`,
                  })
                  redispatched += 1
                } else {
                  continue
                }
                await taskBoardStore!.markPendingNudge(stale.id, Date.now())
              } catch (err) {
                // 单条失败（并发被真人抢先处理 / revision 变了 / 串行依赖还没满足）不阻断其余。
                // 投喂失败时任务已被 claim 成 in_progress：不回退就既不在 pending 扫描里、也不在
                // SLA 视野里（它还没开工，activity_at 刚被 claim 刷新），等于把任务从「有人盯」变成「没人盯」。
                // 只回退我们自己 claim 的那条（owner 相同），别人刚接手的不能动。
                const cur = await taskBoardStore!.get(stale.id).catch(() => null)
                if (cur && cur.status === 'in_progress' && cur.ownerId === stale.ownerId) {
                  await taskBoardStore!.release(cur.id, cur.revision).catch((err2) => {
                    // 回退失败 = 任务卡在 in_progress 但没人投喂（既不在 pending 扫描、也不在 SLA）→ 必须显眼。
                    log().warn('待开工催办失败回退 release 也失败（任务可能卡在进行中但无人知晓）', {
                      where: `${WHERE.file}#apply().pendingNudge`,
                      fields: { taskId: cur.id, revision: cur.revision, ownerId: cur.ownerId, error: String(err2) },
                    })
                  })
                  // 2026-12-05：这次「重新认领」已经写过一条 attempt，投喂失败回退时必须收口，
                  // 否则执行历史里是一条永不结束的假「执行中」。
                  await taskBoardStore!.finishAttempt({
                    taskId: cur.id,
                    outcome: 'error',
                    error: '待开工催办：已认领但投喂失败，自动回退待认领',
                  }).catch(() => undefined)
                }
                // 仍写节流戳：串行链的 pending 会被误命中（前置没完成 claim 必然失败），
                // 不写就会每 60s 重试+刷日志；写了下轮只在 N 分钟后再试。
                await taskBoardStore!.markPendingNudge(stale.id, Date.now()).catch((err2) => {
                  log().warn('待开工催办失败后写节流戳失败（下轮可能重复催办）', {
                    where: `${WHERE.file}#apply().pendingNudge`,
                    fields: { taskId: stale.id, error: String(err2) },
                  })
                })
                log().warn(`单条待开工催办失败（下轮重试）：${String(err)}`, {
                  where: `${WHERE.file}#apply().pendingNudge`,
                  fields: { taskId: stale.id, ownerId: stale.ownerId, dispatchState: stale.dispatchState ?? null },
                })
              }
            }
            if (reminded + redispatched > 0) {
              log().info('待开工老化 → 已催办', {
                where: `${WHERE.file}#apply()`,
                fields: { reminded, redispatched, scanned: due.length, minutes: nudgeMin },
              })
            }
          }
        } catch (err) {
          log().warn('待开工老化扫描失败（下轮重试）', { where: `${WHERE.file}#apply()`, error: String(err) })
        }
        // P5 / S34 SLA 看门狗（助理）：扫描 in_progress 任务，用 common 的 evaluateWatchLevel 做三段式分类，        // 仅在本轮评级相对上轮「翻转」时动作一次（写 sla_state + 通知），避免每 60s 刷屏。
        // stale → 聊天室催办（不回收）；overdue → release 回 pending 退回待认领 + 通知 Lead 重派。
        const slaTasks = await taskBoardStore!.listInProgressForSla(SUPERVISOR_SCAN_LIMIT)
        checkScanSaturation('SLA 在飞', slaTasks.length)
        for (const task of slaTasks) {
          if (task.claimedAt == null) continue
          // 2026-11-26 汇总容器豁免：父任务没有可交付的东西，进度由子任务决定。
          // 让它进 SLA = 每隔一个阈值就往 Lead 单聊推一条「你负责的任务停滞」——
          // 催的不是「他该干活」，而是「他本来就干不了的那件事」，纯噪音。
          if (isContainerTask(task)) continue
          // 2026-11-07：催办只发给真任务。历史遗留的「@X 在不在」这类僵尸任务
          // 数据不动（用户口径：只防新增），但不再往群里发误导性的催办。
          // 放在任何 setSlaState / release 之前，保证全程不碰历史数据。
          let titleIntent = slaTitleIntent.get(task.id)
          /**
           * 结构化快通道（2026-11-26 实修）：
           * `looksLikeTask` 的判据是**群聊消息**里的派活动词（帮我/整理/生成/派给…），
           * 而任务标题天然是名词短语（「每日闭店前次日采购单（每日20:00前交付）」一个动词都不含）
           * → 几乎每条真任务都会掉进「请模型确认」。模型一抖（429 / aborted / router.model 为空），
           * 整批 SLA 直接停摆：任务永远 in_progress、没人催、没人回收。
           * 今天 16:41 派下去的 6 条就是这么卡死的（日志里每 10 分钟一轮「标题判定模型不可用」）。
           *
           * 有系统派发来源（originKey / sourceKey）的任务，本身就是"从会话里派出来的活"，
           * 不需要再问模型像不像任务；仅对人工手建、来源不明的老数据保留模型判定
           * （用户口径：历史僵尸任务数据一字不动）。
           */
          const hasSystemOrigin = task.originKind !== null
          if (titleIntent === undefined && hasSystemOrigin) {
            titleIntent = 'task'
            slaTitleIntent.set(task.id, titleIntent)
          }
          if (titleIntent === undefined) {
            // 确定性快速筛：含明确派活动词的标题直接认定为任务 —— 不烧模型，也不给真任务
            // 引入「模型误判成闲聊就再也没人看护」的风险。只有「看起来不像活」的标题
            // （历史遗留的 @X 在不在 之类）才花一次模型确认。
            if (looksLikeTask(task.title)) {
              titleIntent = 'task'
            } else {
              // 模型失败后按任务级节流再试（默认 10 分钟），避免每 60s 对同一批任务重复烧模型。
              const nextProbeAt = slaProbeNextAt.get(task.id)
              if (nextProbeAt !== undefined && Date.now() < nextProbeAt) continue
              const probed = await teamChatRouter.classifyIntent({
                teamId: task.teamId,
                text: task.title,
                routerModel: getEmployeeModuleSettings().router.model,
              })
              if (probed === null) {
                // 2026-11-09 修（第二次）：**判不出来 ≠ 不是任务，也不能急着判成任务**。
                // 此前 `probed ?? 'chat'` 会把模型抖动永久缓存成「chat」，一次失败就永久停催；
                // 改成「连续 3 次失败按任务处理」又走到了另一半错：模型长期不可用（实测
                // `router.model:''` 时每条都 abort）会去催/动历史僵尸任务，违反用户「历史数据一字不动」。
                // 最终口径：判不出来 → 本轮跳过、**不写结论缓存**，按任务级节流下轮再试；
                // 模型恢复后自动回到正常判定。宁可这段时间不催，也不改历史数据。
                slaProbeNextAt.set(task.id, Date.now() + SLA_PROBE_RETRY_MS)
                log().warn('SLA：标题判定模型不可用（本轮跳过，不写缓存，稍后重试）', {
                  where: `${WHERE.file}#apply().slaNonTask`,
                  fields: { taskId: task.id, title: task.title, retryInMs: SLA_PROBE_RETRY_MS },
                })
                continue
              }
              slaProbeNextAt.delete(task.id)
              titleIntent = probed
              log().info('SLA：非任务型标题判定', {
                where: `${WHERE.file}#apply().slaNonTask`,
                fields: { taskId: task.id, title: task.title, intent: titleIntent, source: 'llm' },
              })
            }
            slaTitleIntent.set(task.id, titleIntent)
            if (titleIntent === 'chat') {
              log().info('SLA：标题不是任务 → 跳过催办（历史数据不改）', {
                where: `${WHERE.file}#apply().slaNonTask`,
                fields: { taskId: task.id, title: task.title },
              })
            }
          }
          if (titleIntent === 'chat') continue
          const res = evaluateWatchLevel(
            {
              startedAt: task.claimedAt,
              // 2026-11-07：两个信号不再共用 updated_at（那列只在任务表状态变更时写）。
              // activity_at 由员工回话 / task_report / 交付 / 状态变更刷新 —— 人回了话就不再被催。
              lastProgressAt: task.activityAt,
              lastOutputAt: task.activityAt,
              hasProgress: true,
            },
            slaThresholds(),
            Date.now(),
            false,
          )
          const level = res.level
          if (level === 'ok') {
            if (task.slaState !== 'ok') await taskBoardStore!.setSlaState(task.id, 'ok')
            continue
          }
          // stale/overdue：仅在评级翻转时动作（已通知过则跳过，直到恢复 ok 或进一步恶化）。
          if (task.slaState === level) continue
          await taskBoardStore!.setSlaState(task.id, level)
          // 2026-11-07：单聊派出的任务（originKind='chat'）沿用任务↔会话隔离口径 ——
          // 催办只发到该员工的单聊主线，不往团队聊天室插话、不 @ 管家重派。
          // 也不做自动回收：单聊任务没有群里的待认领池，release 回 pending 只会悬空。
          if (task.originKind === 'chat') {
            if (task.ownerId !== null) {
              const notice = level === 'stale'
                ? `⏰ [任务催办·助理] 你负责的任务「${task.title}」停滞 ${res.reason}，请尽快推进、回报进展，或明确说明需要释放该任务。这是一条催办，用一两句话回应即可，不要重开新任务。`
                : `⚠️ [任务超时·助理] 任务「${task.title}」已超时未推进（${res.reason}）。请尽快收尾并提交交付物，或在任务板里明确叫停。`
              try {
                await sessionService.sendChat(task.ownerId, notice)
                log().info('SLA：单聊任务已定向催办（不进群）', {
                  where: `${WHERE.file}#apply().slaDmNudge`,
                  fields: { taskId: task.id, ownerId: task.ownerId, level },
                })
              } catch (err) {
                logCatch(log(), { ...WHERE, fn: 'apply().slaDmNudge' }, err, { taskId: task.id, ownerId: task.ownerId })
              }
            }
            await auditStore!.record({
              actorKind: 'human',
              employeeId: null,
              userId: 'user:local',
              teamId: task.teamId,
              action: level === 'stale' ? 'task/sla-stale-dm' : 'task/sla-overdue-dm',
              target: task.title,
              detailJson: JSON.stringify({ taskId: task.id, ownerId: task.ownerId, reason: res.reason, channel: 'dm' }),
            })
            continue
          }
          const team = await teamStore!.get(task.teamId)
          const leadId = team?.leadEmployeeId ?? null
          const leadDisplayName = (team?.leadName ?? '').trim() || '管家'
          if (level === 'stale') {
            const owner = task.ownerId === null ? undefined : await employeeStore!.get(task.ownerId)
            const ownerName = owner?.name ?? '负责人'
            await chatStore!.send({
              teamId: task.teamId,
              senderKind: 'human',
              senderId: SYSTEM_SENDER_ID,
              senderName: '助理',
              content: `⏰ @${ownerName} 任务「${task.title}」停滞 ${res.reason}，请尽快推进或主动释放，避免被自动回收。`,
              // 带 taskIds（2026-11-04）：前端把正文里的任务标题转成任务详情页内链。
              taskIds: [task.id],
            })
            // 2026-11-07 用户口径：催办发出来就必须是真任务，且必须真把负责人唤起（启用 @）。
            // 群维度会话（chatKind='team'）的回复会回群；员工发言 senderKind=employee 不派活，
            // 不会反向触发新一轮 @；再叠加「评级翻转只动作一次」的节流，无死循环。
            if (task.ownerId !== null) {
              try {
                await sessionService.sendTeamChat(
                  task.ownerId,
                  task.teamId,
                  `[任务催办·助理] @${ownerName}：你负责的任务「${task.title}」停滞 ${res.reason}。请回报当前进展、继续推进，或明确说明需要释放该任务。这是一条催办，用一两句话回应即可，不要重开新任务。`,
                )
                log().info('SLA 停滞 → 已定向唤醒负责人', {
                  where: `${WHERE.file}#apply().slaWakeOwner`,
                  fields: { taskId: task.id, ownerId: task.ownerId, ownerName },
                })
              } catch (err) {
                logCatch(log(), { ...WHERE, fn: 'apply().slaWakeOwner' }, err, { taskId: task.id, ownerId: task.ownerId })
                // 唤醒失败必须以回复的形式在群里可见（不能只落日志）。
                await chatStore!.send({
                  teamId: task.teamId,
                  senderKind: 'human',
                  senderId: SYSTEM_SENDER_ID,
                  senderName: '助理',
                  content: `⚠️ 任务「${task.title}」的催办没能送达「${ownerName}」（${err instanceof Error ? err.message : String(err)}），请在任务板里手动跟进或重派。`,
                  taskIds: [task.id],
                })
              }
            }
            await auditStore!.record({
              actorKind: 'human',
              employeeId: null,
              userId: 'user:local',
              teamId: task.teamId,
              action: 'task/sla-stale',
              target: task.title,
              detailJson: JSON.stringify({ taskId: task.id, ownerId: task.ownerId, reason: res.reason }),
            })
            log().info('助理：任务停滞 → 催办', { where: `${WHERE.file}#apply()`, taskId: task.id, ownerId: task.ownerId, reason: res.reason })
          } else {
            // overdue → 回收（release 回 pending）+ 通知 Lead 重新指派。
            // 回收开关可配（employeeModule.sla.autoRecycle）：关闭后只通知不动任务（催办语义）。
            const slaCfg = getEmployeeModuleSettings().sla
            const recycle = slaCfg.autoRecycle
            const cur = await taskBoardStore!.get(task.id)
            // 显式初始化为 undefined：后续分支只在「真的回收了」时才有值，
            // 声明为 `typeof cur` 而不初始化会触发 TS「used before assigned」。
            let reclaimed: typeof cur = undefined
            if (recycle && cur && cur.status === 'in_progress') {
              // 2026-12-07 用户拍板「收回去没人接就是白折腾」：收回前先判断团队里除负责人外
              // 有没有其他在职可承接成员（任务需可写输出时还须非只读；Lead 不算 —— 他不接执行活）。
              // 一个都没有时，收回 = 待认领池空转（没别人可改派，兜底只会退回原负责人）。
              // 此时**不收回**：保持 in_progress，群播报 + 定向唤醒原负责人重试。
              // 评级翻转制（slaState 已置 overdue）保证这段只动作一次，不会每 60s 刷屏。
              const others = (team?.members ?? []).filter(
                (m) => m.memberType === 'employee' && m.employeeId !== null && m.employeeId !== task.ownerId && m.employeeId !== leadId,
              )
              let reassignable = false
              for (const m of others) {
                const empId = m.employeeId
                if (empId === null) continue
                const emp = await employeeStore!.get(empId).catch(() => undefined)
                if (emp === undefined || emp.status !== 'active') continue
                if (isReadonlySandbox(emp) && taskNeedsWritableOutput(cur.title, cur.description)) continue
                reassignable = true
                break
              }
              if (!reassignable) {
                const owner = cur.ownerId === null ? undefined : await employeeStore!.get(cur.ownerId)
                const ownerName = owner?.name ?? '负责人'
                await chatStore!.send({
                  teamId: task.teamId,
                  senderKind: 'human',
                  senderId: SYSTEM_SENDER_ID,
                  senderName: '助理',
                  content: `⏰ 任务「${cur.title}」停滞 ${res.reason}，但团队内暂无其他可改派成员，暂不收回。已请 @${ownerName} 重试推进；如确实无法完成，请到任务板转人工处理。`,
                  taskIds: [cur.id],
                })
                if (cur.ownerId !== null) {
                  try {
                    await sessionService.sendTeamChat(
                      cur.ownerId,
                      task.teamId,
                      `[任务超时·助理] 你负责的任务「${cur.title}」停滞 ${res.reason}。团队内暂无其他可改派成员，任务暂不收回 —— 请重试推进并回报进展；如确实无法完成，请明确说明原因。`,
                    )
                  } catch (err) {
                    logCatch(log(), { ...WHERE, fn: 'apply().slaOverdueKeep' }, err, { taskId: cur.id, ownerId: cur.ownerId })
                  }
                }
                await auditStore!.record({
                  actorKind: 'human',
                  employeeId: null,
                  userId: 'user:local',
                  teamId: task.teamId,
                  action: 'task/sla-overdue-keep',
                  target: cur.title,
                  detailJson: JSON.stringify({ taskId: cur.id, ownerId: cur.ownerId, reason: res.reason }),
                })
                log().info('助理：任务超时但无可改派成员 → 不收回，唤醒原负责人重试', {
                  where: `${WHERE.file}#apply()`,
                  taskId: cur.id,
                  ownerId: cur.ownerId,
                  reason: res.reason,
                })
                continue
              }
              // F5（2026-10-31）：回收走记账版（reclaim_count+1 + 记录原负责人与时刻），
              // 供「原负责人冷却」与「连续回收升级人工」判定 —— 纯 release 不计账，冷却就无从判断。
              reclaimed = await taskBoardStore!.recordReclaim(task.id, cur.revision)
              // 2026-12-05：回收 = 这一轮执行结束（一直没产出，被看门狗收回去）。
              // 以前只 release 不收口，执行历史里会留一条永远「执行中」的悬挂记录 ——
              // 次数对但状态骗人，排障时看不出这轮是被超时收回的。
              await taskBoardStore!.finishAttempt({
                taskId: task.id,
                outcome: 'error',
                error: `SLA 超时回收：${res.reason}`,
              }).catch((err) => {
                log().warn('SLA 回收收口执行历史失败（不影响回收）', {
                  where: `${WHERE.file}#apply().slaReclaim.attempt`,
                  fields: { taskId: task.id, error: String(err) },
                })
              })
            }
            // F5：同一任务被回收达上限 → 升级人工（置死信停止自动重派），避免无限「回收-重认领」。
            let escalated = false
            const maxReclaims = slaCfg.maxReclaims
            if (reclaimed !== undefined && maxReclaims > 0 && reclaimed.reclaimCount >= maxReclaims) {
              try {
                escalated = await taskBoardStore!.markDeadLetter(
                  task.id,
                  `SLA 连续回收 ${reclaimed.reclaimCount} 次仍未完成，已升级人工处理（自动重派停止）`,
                )
              } catch (err) {
                escalated = false
                log().warn(`S35 任务置死信失败（继续回收流程）：${String(err)}`, { where: `${WHERE.file}#apply()`, taskId: task.id })
              }
            }
            await chatStore!.send({
              teamId: task.teamId,
              senderKind: 'human',
              senderId: SYSTEM_SENDER_ID,
              senderName: '助理',
              content: escalated
                ? `🚨 @${leadDisplayName} 任务「${task.title}」已连续 ${reclaimed?.reclaimCount ?? maxReclaims} 次超时回收，已停止自动重派并转人工处理（任务板标记为投递/执行异常）。请 ${leadDisplayName} 或真人接手。`
                : recycle
                  ? `⚠️ @${leadDisplayName} 任务「${task.title}」已超时（${res.reason}），已自动回收并退回待认领，请重新指派。`
                  : `⚠️ @${leadDisplayName} 任务「${task.title}」已超时（${res.reason}），请尽快跟进（自动回收已关闭，任务保持原状）。`,
              taskIds: [task.id],
            })
            // 唤醒 Lead 改派（2026-11-04 用户拍板「群里 @管家 唤醒」）：上面的播报只落聊天室，
            // Lead（数字员工）收不到、也不走唤醒路由 —— 这里给 Lead 投喂一条**改派意图**
            //（落 Lead 群会话 + 登记 awaiting），Lead 在群里 @ 谁就把该任务直接改派给谁。
            // escalated（连续回收转人工）不唤醒 —— 已升级人工，Lead 不该再自动指派。
            if (!escalated && leadId !== null) {
              try {
                const wake = await mailboxService!.notifyTaskIntent({
                  toLeadId: leadId,
                  fromId: leadId,
                  teamId: task.teamId,
                  originalText: `任务「${task.title}」已超时被自动回收并退回待认领，请重新指派。`,
                  senderName: 'SLA 看门狗',
                  reassign: { taskId: task.id, reason: `任务「${task.title}」已超时被自动回收并退回待认领（${res.reason}）。` },
                })
                log().info('SLA 回收 → 已投喂 Lead 改派意图', {
                  where: `${WHERE.file}#apply().slaWake`,
                  fields: { taskId: task.id, leadId, delivered: wake.delivered, sessionId: wake.sessionId },
                })
              } catch (err) {
                // 唤醒失败（Lead 停用/会话装配失败等）：播报已提示真人，改派仍可走任务板，不重试。
                log().warn(`SLA 回收唤醒 Lead 失败（改派回落任务板人工指派）：${String(err)}`, { where: `${WHERE.file}#apply().slaWake`, taskId: task.id, leadId })
              }
            }
            await auditStore!.record({
              actorKind: 'human',
              employeeId: null,
              userId: 'user:local',
              teamId: task.teamId,
              action: 'task/sla-overdue-release',
              target: task.title,
              detailJson: JSON.stringify({
                taskId: task.id,
                ownerId: task.ownerId,
                leadId,
                reason: res.reason,
                reclaimCount: reclaimed?.reclaimCount ?? task.reclaimCount,
                escalated,
              }),
            })
            log().info('助理：任务超时 → 回收并退回待认领', { where: `${WHERE.file}#apply()`, taskId: task.id, ownerId: task.ownerId, leadId })
          }
        }

        // ---------- S35 容错闭环（与 S34 同一 tick） ----------
        // S35-a：owner 失效回收 —— in_progress 任务的 owner 员工已停用/不存在 → 自动 release 退回待认领 + 通知 Lead。
        for (const task of slaTasks) {
          if (task.claimedAt == null || task.ownerId == null || task.deadLetter !== 0) continue
          let ownerActive = false
          try {
            const owner = await employeeStore!.get(task.ownerId)
            ownerActive = owner !== undefined && owner.status === 'active'
          } catch (err) {
            ownerActive = false
            log().warn(`owner 员工查询失败（fail-open 视作失效，将回收任务）：${String(err)}`, { where: `${WHERE.file}#apply()`, taskId: task.id })
          }
          if (ownerActive) continue
          const cur = await taskBoardStore!.get(task.id)
          if (cur && cur.status === 'in_progress') {
            await taskBoardStore!.release(task.id, cur.revision)
          }
          const team = await teamStore!.get(task.teamId)
          const leadId = team?.leadEmployeeId ?? null
          await chatStore!.send({
            teamId: task.teamId,
            senderKind: 'human',
            senderId: SYSTEM_SENDER_ID,
            senderName: '容错闭环',
            content: `⚠️ 任务「${task.title}」的负责员工已停用/不存在，已自动回收并退回待认领，已通知管家重新指派。`,
            taskIds: [task.id],
          })
          // 唤醒 Lead 改派（与 SLA 超时回收同款，2026-11-04）：Lead @ 成员即完成改派。
          if (leadId !== null) {
            try {
              const wake = await mailboxService!.notifyTaskIntent({
                toLeadId: leadId,
                fromId: leadId,
                teamId: task.teamId,
                originalText: `任务「${task.title}」的原负责人已停用/不存在，任务已自动回收退回待认领，请重新指派。`,
                senderName: '容错闭环',
                reassign: { taskId: task.id, reason: `任务「${task.title}」的原负责人已停用/不存在，任务已自动回收退回待认领。` },
              })
              log().info('owner 失效回收 → 已投喂 Lead 改派意图', {
                where: `${WHERE.file}#apply().ownerFailWake`,
                fields: { taskId: task.id, leadId, delivered: wake.delivered, sessionId: wake.sessionId },
              })
            } catch (err) {
              log().warn(`owner 失效唤醒 Lead 失败（改派回落任务板人工指派）：${String(err)}`, { where: `${WHERE.file}#apply().ownerFailWake`, taskId: task.id, leadId })
            }
          }
          await auditStore!.record({
            actorKind: 'human',
            employeeId: null,
            userId: 'user:local',
            teamId: task.teamId,
            action: 'task/owner-disabled-release',
            target: task.title,
            detailJson: JSON.stringify({ taskId: task.id, ownerId: task.ownerId, leadId }),
          })
          log().info('S35 容错：owner 失效 → 自动回收任务', { where: `${WHERE.file}#apply()`, taskId: task.id, ownerId: task.ownerId })
        }
        // S35-c：失败闭环（2026-12-08 按用户口径重写「失败归属」）
        //
        //   · transient / unknown（模型 / 网络 / 限流 / 超时 / 无信息 = **非员工问题**）
        //     → **绝不收回任务**。守卫已接管（retryGuard 未到期 / 有未结束 retry attempt）就跳过；
        //       否则（守卫失联 / 进程重启 / 员工 task_report 回报的瞬态失败）保留负责人补一次重试投喂。
        //   · business（**员工做不了**）→ 收回（recordReclaim 留原负责人），**不转死信**：
        //       真人重试时可弹负责人选择框，超时自动退回原负责人。
        //   · overCap（累计执行达 MAX_TASK_RETRY）→ **终止（死信）** + 连带走后继。
        const faultTasks = await taskBoardStore!.listForFaultLoop(SUPERVISOR_SCAN_LIMIT)
        checkScanSaturation('失败回收', faultTasks.length)
        for (const task of faultTasks) {
          const fault = classifyTaskFault(task.lastError)
          // 累计执行次数（含初次、跨收回累计）—— 与守卫同一口径（dasep_task_attempt 行数）。
          let execCount = task.retryCount
          try {
            const counted = await taskBoardStore!.countAttempts([task.id])
            const n = counted[task.id]
            if (typeof n === 'number' && n > 0) execCount = n
          } catch {
            /* 统计失败退回 retry_count 口径，不阻断 */
          }
          const overCap = execCount >= MAX_TASK_RETRY
          const team = await teamStore!.get(task.teamId)
          const leadId = team?.leadEmployeeId ?? null
          // 被前置依赖卡住：上游产物 / 前置任务还没交付，当前任务不是做错、也不是瞬态抖动 ——
          // 挂起等待前置完成（由完成钩子解锁后继），不转死信、不烧重试次数、不连带叫停后继。
          if (fault === 'blocked') {
            log().info('S35 容错：任务被前置依赖卡住，挂起等待前置完成', {
              where: `${WHERE.file}#apply().fault-loop`,
              fields: { taskId: task.id, reason: task.lastError },
            })
            continue
          }
          if (overCap) {
            // 累计执行达上限 → 终止（死信），需人工介入。
            await taskBoardStore!.markDeadLetter(task.id, task.lastError ?? 'failed')
            await chatStore!.send({
              teamId: task.teamId,
              senderKind: 'human',
              senderId: SYSTEM_SENDER_ID,
              senderName: '容错闭环',
              content: `🔴 任务「${task.title}」累计执行 ${execCount} 次仍失败，已达上限 ${MAX_TASK_RETRY} 次，**任务已终止**（不再自动重试），需人工介入处理。`,
              taskIds: [task.id],
            })
            await auditStore!.record({
              actorKind: 'human',
              employeeId: null,
              userId: 'user:local',
              teamId: task.teamId,
              action: 'task/dead-letter',
              target: task.title,
              detailJson: JSON.stringify({ taskId: task.id, ownerId: task.ownerId, execCount, fault, leadId, reason: task.lastError }),
            })
            log().info('S35 容错：任务达执行上限转死信', { where: `${WHERE.file}#apply()`, taskId: task.id, execCount, fault })
            // L4（2026-11-09）：死信是终态 —— 它的后继永远解不开（unblockDependents 只认 completed），
            // 必须连带叫停并叫醒管家收口，否则这批活会剩一串永远 pending 的尾巴。
            const settle = settleDepsOf()
            if (settle !== null) {
              await cancelDependentsOf(settle, task, '任务失败已转死信').catch((err: unknown) => {
                log().warn(`死信后继连带叫停失败（不阻断）：${String(err)}`, { where: `${WHERE.file}#apply()`, taskId: task.id })
              })
              await notifyLeadCollect(settle, task, 'dead-letter').catch((err: unknown) => {
                log().warn(`死信管家收口失败（不阻断）：${String(err)}`, { where: `${WHERE.file}#apply()`, taskId: task.id })
              })
            }
            continue
          }
          if (shouldReclaimTask(task.lastError)) {
            // 「员工做不了」→ 收回（留原负责人），**不转死信**：
            // 真人重试时可弹负责人选择框（复用原任务），超时自动退回原负责人。
            const cur = await taskBoardStore!.get(task.id)
            let reclaimedOk = false
            if (cur && cur.status === 'in_progress') {
              try {
                await taskBoardStore!.recordReclaim(task.id, cur.revision)
                reclaimedOk = true
              } catch (err) {
                // 待验收 / 已打回（review_state 非空）时 recordReclaim 不收 → 退回普通 release，
                // 至少不把任务卡死在进行中；代价是留不下原负责人（超时回落退化为「保持待认领」）。
                log().warn(`业务失败 recordReclaim 失败，退回落 release：${String(err)}`, { where: `${WHERE.file}#apply()`, taskId: task.id })
                await taskBoardStore!.release(task.id, cur.revision).catch(() => undefined)
              }
            }
            await chatStore!.send({
              teamId: task.teamId,
              senderKind: 'human',
              senderId: SYSTEM_SENDER_ID,
              senderName: '容错闭环',
              content: task.ownerId === null
                ? `↩️ 任务「${task.title}」员工反馈做不了（${task.lastError ?? '未说明原因'}），已收回「待认领」。请选择负责人重试。`
                : `↩️ 任务「${task.title}」员工反馈做不了（${task.lastError ?? '未说明原因'}），已收回「待认领」。请选择负责人重试；60s 内未选，系统会自动退回原负责人继续。`,
              taskIds: [task.id],
            })
            await auditStore!.record({
              actorKind: 'human',
              employeeId: null,
              userId: 'user:local',
              teamId: task.teamId,
              action: 'task/reclaim-incapable',
              target: task.title,
              detailJson: JSON.stringify({ taskId: task.id, ownerId: task.ownerId, execCount, leadId, reason: task.lastError }),
            })
            log().info('S35 容错：员工做不了 → 收回待认领（不转死信）', { where: `${WHERE.file}#apply()`, taskId: task.id, execCount })
            // 收回成功 → 立刻挂一张「选择负责人重试」的框（复用原任务，不新建）；
            // 60s 未作答自动退回原负责人（用户口径）。fire-and-forget，绝不拖住巡检。
            if (reclaimedOk) {
              void offerAssigneeChoice({
                teamId: task.teamId,
                leadEmployeeId: leadId ?? '',
                goal: task.title,
                intentId: `reclaim:${task.id}:${Date.now()}`,
                senderName: '容错闭环',
                trigger: 'retry',
                reuseTaskId: task.id,
                fallbackOwnerId: task.ownerId,
              }).catch((err) => {
                log().warn('业务失败收回后弹选择框异常（已吞）', {
                  where: `${WHERE.file}#apply().reclaimChooser`,
                  fields: { taskId: task.id, error: String(err) },
                })
              })
            }
            continue
          }
          // transient / unknown：非员工问题 → **不收回**。
          // 守卫在管（退避窗口内 / 有未结束 retry attempt）→ 跳过，别重复投喂。
          if ((retryGuard.get(task.id) ?? 0) > Date.now()) continue
          let openRetry = false
          try {
            const attempts = await taskBoardStore!.listAttempts(task.id)
            openRetry = attempts.some((a) => a.endedAt === null && a.source === 'retry')
          } catch {
            /* 查不到就当没有 → 走兜底重投喂 */
          }
          if (openRetry) continue
          // 守卫失联 / 进程重启 / 员工回报的瞬态失败 → 保留负责人补一次重试投喂（不收回）。
          try {
            const cur = await taskBoardStore!.get(task.id)
            if (cur === undefined || cur.status !== 'in_progress' || cur.ownerId === null) continue
            await taskBoardStore!.startAttempt({ taskId: cur.id, employeeId: cur.ownerId, source: 'retry' })
            await mailboxService.dispatchTask(cur.ownerId, leadId ?? cur.ownerId, { id: cur.id, title: cur.title, teamId: cur.teamId })
            retryGuard.set(cur.id, Date.now() + 180_000)
            log().info('S35 容错：瞬态失败 → 保留负责人补投喂（不收回）', {
              where: `${WHERE.file}#apply()`,
              taskId: cur.id,
              execCount,
              ownerId: cur.ownerId,
            })
          } catch (err) {
            log().warn(`瞬态失败补投喂失败（下轮再试）：${String(err)}`, { where: `${WHERE.file}#apply()`, taskId: task.id })
          }
        }
        // U8：mailbox 运行期周期重试（弥补 recoverPending 仅 apply 跑一次的缺口；幂等：已 delivered 不再投）。
        try {
          await mailboxService?.recoverPending()
        } catch (err) {
          log().warn(`U8 mailbox 周期重投失败：${String(err)}`, { where: `${WHERE.file}#apply()` })
        }
        // G1（2026-11-01）常驻职责：定时到点 + 事件队列消费。
        // 总开关在设置里（scheduleEnabled / eventEnabled），关掉时 tick 内部直接返回；
        // 单条失败只在调度器内部记日志，不阻断同 tick 的 SLA / 容错闭环。
        try {
          await routineScheduler.tick()
        } catch (err) {
          log().warn(`常驻职责本轮失败：${String(err)}`, { where: `${WHERE.file}#apply()` })
        }
        // G2（2026-11-01）工单看门狗 + 过期问询收尸：**同一个 60s tick**（方案 §8 禁止另开定时器）。
        // 工单运行时在第 10 步装配；未装配时 `runTicketTick()` 直接返回 false（零副作用）。
        // 独立 try/catch：工单层出问题绝不能拖垮 SLA / 容错闭环。
        try {
          runTicketTick()
        } catch (err) {
          log().warn(`工单看门狗本轮失败：${String(err)}`, { where: `${WHERE.file}#apply()` })
        }
        // IM 通道：设置页刚改了 AppID/开关（或连接断了）时靠这一轮兜底对齐。
        // sync 是幂等的：配置未变且已有连接 → 直接返回，不发任何网络请求。
        try {
          qqChannel?.sync()
        } catch (err) {
          log().warn(`QQ 通道同步失败：${String(err)}`, { where: `${WHERE.file}#apply()` })
        }

    } catch (err) {
      // 单轮巡检失败不阻断（下轮重试）
      logCatch(log(), { ...WHERE, fn: 'supervisorTick' }, err)
    } finally {
      supervisorBusy.v = false
    }
  })()
  }, 60_000)
  log().info('巡检器已启动（60s；U3 awaiting 超时兜底，P5 的 SLA/容错挂同一 tick）', { where: `${WHERE.file}#apply()` })
  log().debug(`数字员工库就绪：${dbPath}（${employeeCreated ? '已建表' : '表已存在，跳过'}）；RPC channel=${EMPLOYEE_CHANNEL}；员工会话装配 ${getSessionsService(ctx) === undefined ? 'apply 时未探测到 ctx.sessionController（惰性，openChat 调用时才解析，若终未装配则报错）' : 'apply 时已就绪'}`, {
    where: `${WHERE.file}#apply()`,
    dbPath,
    employeeCreated,
    channel: EMPLOYEE_CHANNEL,
  })
  log().info('数字员工模块 activate 完成', { where: `${WHERE.file}#apply()` })
  return async () => {
    clearInterval(outboxTimer)
    if (leadIntentTimer !== null) clearInterval(leadIntentTimer)
    if (supervisorTimer !== null) clearInterval(supervisorTimer)
    // IM 通道先停（会关 ws + 摘心跳 + 重连定时器），再清仓储引用。
    try {
      qqChannel?.stop()
    } catch (err) {
      /* 已停 */
      log().warn(`QQ 通道停止失败（可能已停）：${String(err)}`, { where: `${WHERE.file}#apply()` })
    }
    qqChannel = null
    employeeStore = null
    teamStore = null
    skillStore = null
    sessionStore = null
    mailboxStore = null
    taskBoardStore = null
    chatStore = null
    meetingStore = null
    auditStore = null
    imBridgeStore = null
    leadIntentStore = null
    employeeMarketStore = null
    routineStore = null
    // 工单运行时：先摘 tick（避免关库之后还被巡检撞上），再关三条独立连接。
    registerTicketTick(undefined)
    try {
      ticketService?.close()
    } catch (err) {
      /* 已关或从未打开 */
      log().warn(`工单运行时关闭失败（可能已关或从未打开）：${String(err)}`, { where: `${WHERE.file}#apply()` })
    }
    ticketService = undefined
    routeDispose()
    await db.close()
  }
}
