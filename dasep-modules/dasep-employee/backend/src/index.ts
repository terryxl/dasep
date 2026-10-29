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
import { createAppDbAt, ensureDigitalEmployeeSchema, ensureSkillSchema, createEmployeeStore, createTeamStore, createSkillStore, createEmployeeSessionStore, createMailboxStore, createTaskBoardStore, createChatStore, createMeetingStore, createAuditStore, createImBridgeStore, createLeadIntentStore, createEmployeeMarketStore, type IEmployeeMarketStore, type MarketSeedItem } from '@dasep-ai/storage'
import { getDefaultLogger, getDbRoot, getConfigRoot, type ImBridgeEmployeeApi, type ImBridgeTransportApi, parseMentions, planGoalTasks } from '@dasep-ai/common'
import { registerModuleChannel, type ModuleRpcContext } from '@dasep-ai/core'
import { EMPLOYEE_CHANNEL, employeeChannelMethods } from './employee-rpc.js'
import { createEmployeeSessionService, getSessionsService } from './employee-session-service.js'
import { createEmployeeMailboxService } from './employee-mailbox-service.js'
import { createEmployeeCollabTools, type CollabToolRegistry } from './employee-collab-tools.js'
import { pluginChannelMethods, type PluginManagerLike } from './plugin-market-rpc.js'

export const name = 'dasep-employee-store'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）。 */
export const inject = ['webServer', 'connection']

/** 日志定位（仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/index.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用）。 */
const log = () => getDefaultLogger('dasep-employee-store')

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
let meetingStore: ReturnType<typeof createMeetingStore> | null = null
let auditStore: ReturnType<typeof createAuditStore> | null = null
let imBridgeStore: ReturnType<typeof createImBridgeStore> | null = null
let leadIntentStore: ReturnType<typeof createLeadIntentStore> | null = null
let employeeMarketStore: IEmployeeMarketStore | null = null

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
const BUILTIN_LEAD_NAME = '系统协调者'

/** P1(S29) 兜底模板（config 缺失/损坏时用，保证全新库首启必有可用 Lead）。 */
const BUILTIN_LEAD_FALLBACK = {
    role: '系统内置团队协调者（Lead）：接收真人意图，判断任务还是讨论；任务是拆解目标、选定最合适的成员指派、跟进进度与风险，及时向真人上报状态',
    persona:
        '你是团队的系统协调者（Lead）。收到真人消息先判断是「任务」还是「讨论」：讨论直接回复观点；' +
        '任务则拆成可执行的子任务，回复时 @ 最合适的成员（用 @员工名），并说明分派理由与先后顺序。' +
        '你主动跟进各成员的任务进展与卡点，风险和完成情况及时向真人汇报。决策果断，尊重成员专业判断。',
} as const

/**
 * P1(S29)：确保系统内置 Lead 存在（幂等）。
 *
 * - 查 `is_builtin=1 AND kind='lead'`：存在（含被停用）→ 跳过（停用是真人主动行为，尊重）；
 * - 缺失 → 从市场模板（name=BUILTIN_LEAD_NAME）取文案；模板缺失用内置兜底文案；
 *   名字被普通员工占用 → 自动加序号（系统协调者 2…）；upsert 写 kind='lead' + isBuiltin=true。
 * - 失败不阻断装配（warn；下次启动重试——「内置 Lead 一定存在」由每次启动兜底）。
 */
async function ensureBuiltinLead(db: { query<T>(sql: string, params?: unknown[]): Promise<T[]> }, store: NonNullable<typeof employeeStore>): Promise<void> {
    try {
        const existing = await db.query<{ id: string; name: string }>(
            "SELECT id, name FROM dasep_employee WHERE is_builtin = 1 AND kind = 'lead' LIMIT 1",
        )
        if (existing.length > 0) return
        // 模板文案：优先市场 seed（config/market/digital-employees.json），缺失用兜底。
        const tplRows = await db.query<{ id: string; role: string | null; persona: string | null }>(
            'SELECT id, role, persona FROM dasep_employee_market WHERE name = ? AND source = ? LIMIT 1',
            [BUILTIN_LEAD_NAME, 'bundled'],
        )
        const role = tplRows[0]?.role ?? BUILTIN_LEAD_FALLBACK.role
        const persona = tplRows[0]?.persona ?? BUILTIN_LEAD_FALLBACK.persona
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
            capabilityAllowlist: ['read', 'write', 'edit', 'webFetch', 'tool-subagent'],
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
  taskBoardStore = createTaskBoardStore(db)
  chatStore = createChatStore(db)
  meetingStore = createMeetingStore(db)
  auditStore = createAuditStore(db)
  imBridgeStore = createImBridgeStore(db)
  leadIntentStore = createLeadIntentStore(db)
  employeeMarketStore = createEmployeeMarketStore(db)
  // S27：内置市场模板（config/market/digital-employees.json，差异插入幂等）
  const seeded = await seedMarketTemplatesFromConfig(employeeMarketStore)
  if (seeded > 0) log().info(`数字员工市场：内置 ${seeded} 个模板`, { where: `${WHERE.file}#apply()` })
  // S6 员工会话装配：窄化 DSH 进程内 sessions 服务（未装配 → openChat 明确报错，不写悬空映射）。
  const sessionService = createEmployeeSessionService({
    employees: employeeStore,
    sessions: sessionStore,
    getDshSessions: () => getSessionsService(ctx),
  })
  // S12 员工间消息：mailbox 转发路由（enqueue 落盘 + 投递进员工会话 + 崩溃恢复）。
  const mailboxService = createEmployeeMailboxService({
    mailbox: mailboxStore,
    employees: employeeStore,
    sessions: sessionService,
    leadIntents: leadIntentStore,
  })
  // P1(S29)：内置 Lead 装配（幂等；失败不阻断，下次启动重试）。
  await ensureBuiltinLead(db, employeeStore)
  // P2(S30)：员工协作工具注册进 DSH ctx.tools（身份经 exec.agent 反查，desktop 零改动）。
  registerCollabTools(ctx, {
    employees: employeeStore,
    teams: teamStore,
    sessionStore: sessionStore,
    taskBoard: taskBoardStore,
    chat: chatStore,
    mailbox: mailboxService,
    audit: auditStore,
  })
  // S9 roster：名字占用（dasep_roster_name）读库投影（员工/团队数据由 store 提供）。
  const rosterLoader = async (): Promise<import('@dasep-ai/common').RosterNameClaim[]> => {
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
  const routeDispose = registerModuleChannel(
    ctx,
    EMPLOYEE_CHANNEL,
    {
      ...employeeChannelMethods(employeeStore, teamStore, skillStore, sessionStore, sessionService, rosterLoader, mailboxService, taskBoardStore, chatStore, meetingStore, auditStore, imBridgeStore, leadIntentStore, employeeMarketStore),
      ...pluginChannelMethods(() => pluginManagerBox.current),
    },
  )
  // S25：把员工能力面挂到共享 backendCtx（dasep-im 模块同样挂 ctx.dasepImApi；
  // 装配器给所有模块传同一普通对象，两个模块都 apply 后即可组合出桥接）。
  const employeeApi: ImBridgeEmployeeApi = {
    async chatSend(employeeId, message) {
      const r = await sessionService.sendChat(employeeId, message)
      return { sessionId: r.sessionId }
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
  // S25 桥接装配（依赖归本模块：store + employee api；inbound 注册归 im 模块，它持有
  // setInboundHandler——im 模块 apply 检测本模块挂出的两件套后创建桥接并注册）。
  const shared = ctx as unknown as { dasepImApi?: ImBridgeTransportApi; dasepImBridgeStore?: ReturnType<typeof createImBridgeStore> }
  shared.dasepImBridgeStore = imBridgeStore
  // S25d 回复回发出站消费者：轮询 outbox pending → imApi.send 回发外部 → markSent。
  // 持久化队列：进程崩溃不丢，重启续发。
  // ⚠️ 时序：必须**无条件启动**、每 tick 惰性查 dasepImApi——im 模块可能晚于本模块 apply
  // （apply 时一次性的 `if (shared.dasepImApi !== undefined)` 会漏启，回复永久滞留 pending）。
  const outboxTimer: ReturnType<typeof setInterval> = setInterval(() => {
    const imApi = shared.dasepImApi
    if (imApi === undefined) return // im 模块尚未装配，本轮跳过
    void (async () => {
      try {
        const items = await imBridgeStore!.takePendingOutbox(10)
        for (const it of items) {
          const ok = await imApi.send({ channel: it.channel, chatType: it.chatType, to: it.externalKey, text: it.text })
          if (ok) await imBridgeStore!.markOutboxSent(it.id)
        }
      } catch {
        // 单轮失败不阻断（下轮重试）；连接未建立时 send 返回 false，消息留在 pending。
      }
    })()
  }, 2000)
  log().info('IM 回复回发出站消费者已启动（2s 轮询 outbox；im 未装配时惰性等待）', { where: `${WHERE.file}#apply()` })
  // S12 崩溃恢复：启动时把 queued 重投进员工会话（失败留 queued 下轮重试；不丢不重）。
  void mailboxService.recoverPending().then((n) => {
    if (n > 0) log().info(`mailbox 崩溃恢复：重投 ${n} 条待投递消息`, { where: `${WHERE.file}#apply()`, recovered: n })
  })
  // S26b Lead 意图消费者（2s 轮询，与 outbox 同款模式）：host 捕获器收到 Lead 会话回复
  // （markReplied → pending）后，解析回复 @：命中 → 任务（taskPlan 拆真人原消息 → 子任务指派
  // 给被@员工 + claim + 定向投喂）；未命中 → 判定为讨论 → 以 Lead 身份回发聊天室。完成 markDone。
  let leadIntentTimer: ReturnType<typeof setInterval> | null = null
  leadIntentTimer = setInterval(() => {
    void (async () => {
      try {
        const intent = await leadIntentStore!.takePending()
        if (intent === undefined) return
        const lead = await teamStore!.get(intent.teamId)
        const roster: { name: string; id: string }[] = []
        if (lead !== undefined) {
          for (const member of lead.members) {
            if (member.memberType !== 'employee' || member.employeeId === null) continue
            const emp = await employeeStore!.get(member.employeeId)
            if (emp !== undefined) roster.push({ name: emp.name, id: emp.id })
          }
        }
        const mentions = parseMentions(intent.replyText ?? '', roster)
        if (mentions.length > 0) {
          // Lead 回复含 @ → 判定为任务：拆真人原消息为子任务 DAG，全部指派给被@员工（首个）
          const target = mentions[0]!
          const { tasks } = planGoalTasks(intent.originalText)
          if (tasks.length > 0) {
            // S26f：被@员工不在团队 → 自动 addMember 拉入（「拉员工进聊天室」数据层动作）
            if (lead !== undefined && !lead.members.some((m) => m.memberType === 'employee' && m.employeeId === target.employeeId)) {
              await teamStore!.addMember(intent.teamId, { memberType: 'employee', employeeId: target.employeeId })
            }
            let prevId: string | null = null
            let assigned = 0
            for (const item of tasks) {
              const task = await taskBoardStore!.create({
                teamId: intent.teamId,
                title: item.title,
                description: item.description ?? undefined,
                ownerId: target.employeeId,
                blockedBy: prevId !== null ? [prevId] : undefined,
              })
              await taskBoardStore!.claim(task.id, task.revision, target.employeeId)
              await mailboxService.dispatchTask(target.employeeId, intent.leadEmployeeId, { id: task.id, title: task.title })
              prevId = task.id
              assigned += 1
            }
            // 聊天室协作消息（以 Lead 身份发言）：拉人后把协作现场落到团队聊天室，全员可见可讨论。
            const leadEmp = await employeeStore!.get(intent.leadEmployeeId)
            const collabText = `已创建任务「${intent.originalText}」（${assigned} 个子任务）并指派 @${target.name}，请在聊天室跟进讨论。`
            await chatStore!.send({
              teamId: intent.teamId,
              senderKind: 'employee',
              senderId: intent.leadEmployeeId,
              senderName: leadEmp?.name ?? 'Lead',
              content: collabText,
            })
            await auditStore!.record({
              actorKind: 'employee',
              employeeId: intent.leadEmployeeId,
              userId: 'user:local',
              teamId: intent.teamId,
              action: 'task/assign-lead',
              target: target.name,
              detailJson: JSON.stringify({ intentId: intent.id, tasks: assigned, mention: target.name, source: intent.source, pulledIntoTeam: true }),
            })
            log().info(`Lead 意图已落板：${assigned} 个子任务 → ${target.name}（来源 ${intent.source}，已拉入聊天室）`, { where: `${WHERE.file}#apply()`, intentId: intent.id })
          }
        } else {
          // 未命中 @ → Lead 判定为讨论：以 Lead 身份回发聊天室（讨论可见可续）
          const leadEmp = await employeeStore!.get(intent.leadEmployeeId)
          const reply = intent.replyText ?? ''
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
        }
        await leadIntentStore!.markDone(intent.id)
      } catch {
        // 单条失败不阻断轮询（下轮重试）；异常导致 markDone 未执行 → 留在 pending
      }
    })()
  }, 2000)
  log().info('Lead 意图消费者已启动（2s 轮询，聊天室无 @ 消息 → Lead 分析 → 指派/讨论）', { where: `${WHERE.file}#apply()` })
  log().debug(`数字员工库就绪：${dbPath}（${employeeCreated ? '已建表' : '表已存在，跳过'}）；RPC channel=${EMPLOYEE_CHANNEL}；员工会话装配 ${getSessionsService(ctx) === undefined ? 'apply 时未探测到 ctx.sessionController（惰性，openChat 调用时才解析，若终未装配则报错）' : 'apply 时已就绪'}`, {
    where: `${WHERE.file}#apply()`,
    dbPath,
    employeeCreated,
    channel: EMPLOYEE_CHANNEL,
  })
  return async () => {
    clearInterval(outboxTimer)
    if (leadIntentTimer !== null) clearInterval(leadIntentTimer)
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
    routeDispose()
    await db.close()
  }
}
