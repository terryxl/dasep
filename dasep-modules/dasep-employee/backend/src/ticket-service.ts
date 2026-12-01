/**
 * 工单运行时装配（第 10 步）—— 把前九步的零件接成一台能跑（但默认不接流量）的机器。
 *
 * ## 这台机器的边界
 *
 * 只做装配：谁跟谁插在一起、初始策略是什么、tick 里按什么顺序走。**不做**任何业务判断：
 * 准入在 `domain/ticket-policy.ts`、判定在 `domain/ticket-assessor.ts`、执行在
 * `domain/ticket-executor.ts`、看门狗在 `domain/ticket-watchdog.ts`。所以这里出问题，
 * 一定是「接错了」或「策略快照是旧的」，不会是「规则写错了」。
 *
 * ## 为什么默认不出流量
 *
 * `employeeModule.ticket` 的默认值是 `acceptMode: observe` + `enabledRules: []`
 * ⇒ 任何 `inferred` 都接不了；`explicit` 只来自「有人显式派活」，而本轮**没有**把
 * 「@员工 → 工单」接上（那条链路仍走任务板，见方案 §19 的取舍）。
 * 于是装上之后：webhook / IM / RPC 手动推来的事件才会产生工单，主程序对话零变化。
 *
 * ## Policy 的粒度（对上游模型的一处适配）
 *
 * 上游 core 的 `Policy` 是**一个引擎一份**（`policy: () => Policy`，没有员工参数），
 * 而 DASEP 的事实里带「员工在岗 / 团队名单」。严格照搬会变成「一个员工一个引擎」，
 * 但 `repo` 是共享的、`evaluateDue()` 是全量的 —— 多引擎共享一张表只会互相把
 * Eval 判成 `policyChanged` 重排。
 *
 * 所以这里造**一份平台级策略**：
 * - `employee.active` 恒 `true`：在岗判定下移到候选池（`buildCandidatePool` 已过滤
 *   `status === 'active'`）与执行器的 fail-closed（未指派 → 不派人）；
 * - `membership` 取**所有团队真人成员的并集**：数据层已保证「只有团队成员能往该团队
 *   聊天室发言」，并集不会放宽实际可达范围，但让策略与线程解耦；
 * - `acceptMode` 取模块默认（员工覆盖留给后续在判定层按 owner 收窄）。
 *
 * 这条适配的代价写在 §20「已知限制」里：等上游 core 支持按 owner 取策略时再拆。
 *
 * ## 失败姿态
 *
 * 全部构造在 `createTicketService()` 里一次完成；任何一步抛错都由调用方（`index.ts`）
 * 包在 `try/catch` 里 fail-open —— 工单层挂了不能拖垮数字员工模块。
 * 单轮 tick 抛错同样只记日志，不影响 SLA / 容错闭环。
 */
import {
    Engine,
    ticketStage,
    type ChannelRef,
    type DomainEvent,
    type OutboundMessage,
    type Outbox,
    type Policy,
    type PolicyEffect,
    type ReplyStatus,
    type SourceScope,
    type Ticket,
} from './domain/ticket-core/index.ts'
import {
    DEFAULT_TICKET_ADMISSION,
    DEFAULT_TICKET_EVAL_TIMEOUT_MS,
    buildTicketPolicy,
    type TicketAdmissionRow,
    type TicketMembership,
    type TicketPolicyFacts,
} from './domain/ticket-policy.ts'
import type { AskRecord } from './domain/ticket-ask.ts'
import { SqliteTicketRepositories } from './db/ticket-sql-repo.ts'
import { SqliteTicketAskStore } from './db/ticket-ask-store.ts'
import { SqliteTicketCursorStore } from './db/ticket-cursor-store.ts'
import { buildCandidatePool, matchBaseline, matchRank } from './employee-matcher.ts'
import { createTicketAssessor } from './ticket-assessor-ports.ts'
import { createTicketExecutor, reportTurnToTicket } from './ticket-executor-ports.ts'
import { createChatAskDeliverer, createTicketAskService, type TicketAnswerResult } from './ticket-ask-ports.ts'
import { createTicketSources, type IngestResult } from './ticket-source-ports.ts'
import type { SourceEventInput } from './domain/ticket-source.ts'
import { createTicketSubscriptions, type TicketSubscriptions } from './ticket-subscription-ports.ts'
import { createTicketWatchdog, type WatchdogSurveyRow, type WatchdogTickResult } from './ticket-watchdog-ports.ts'
import type {
    EmployeeModuleSettings,
    IChatMessageStore,
    IEmployeeStore,
    ITaskBoardStore,
    ITeamStore,
} from './domain/index.ts'
import type { EmployeeSessionService } from './employee-session-service.ts'

/** 系统回执发件人（与 index.ts 的 `SYSTEM_SENDER_ID` 同值：`chatStore.send` 只认 `user:<uuid>`）。 */
const SYSTEM_SENDER_ID = 'user:00000000-0000-4000-8000-000000000000'

export interface TicketServiceLog {
    (event: string, fields: Record<string, unknown>): void
}

export interface TicketServiceDeps {
    /** 业务库路径（与 `dasep_employee` 等表同文件：WAL 下每连接独立，互不阻塞）。 */
    dbPath: string
    employees: IEmployeeStore
    teams: ITeamStore
    taskBoard: ITaskBoardStore
    /** 群聊投递（问询 / 回执）。只取 `send`，不拿整个 store。 */
    chat: Pick<IChatMessageStore, 'send'>
    sessions: EmployeeSessionService
    /** 现读模块设置（每次刷新策略、每轮 tick 都重读，改 config.yml 下一轮生效）。 */
    settings: () => EmployeeModuleSettings
    now?: () => string
    log?: TicketServiceLog
}

/** 工单面板一行（只读投影，不触发任何动作）。 */
export interface TicketRow {
    id: string
    title: string
    stage: string
    owner?: string
    strength: string
    createdAt: string
    updatedAt: string
    /** 本轮是否有派工在跑（面板据此区分「等人的」与「在干的」）。 */
    running: boolean
}

export interface TicketService {
    engine: Engine
    repo: SqliteTicketRepositories
    /** 订阅层（话题跟随/退订）：RPC 面板与外部来源共用同一份判定。 */
    subscriptions: TicketSubscriptions
    /** 摄取一条来源事件（同步：策略快照须先由 `refreshPolicy()` 备好）。 */
    ingest(input: SourceEventInput): IngestResult
    ingestAll(inputs: readonly SourceEventInput[]): IngestResult[]
    evaluateDue(): void
    /** 重读设置与团队名单，重建策略快照。返回新版本号。 */
    refreshPolicy(): Promise<string>
    policyVersion(): string
    /** 待答问询（`threadKey` 缺省 = 全部）。 */
    askPending(threadKey?: string): AskRecord[]
    askAnswer(input: { askId: string; raw: string; by?: string }): Promise<TicketAnswerResult>
    /** 2026-12-01：交付小结里的【待确认】→ 结构化补问（幂等，答复不建工单）。 */
    askDocConfirm(input: { taskId: string; teamId: string; question: string }): void
    survey(): WatchdogSurveyRow[]
    tickets(): TicketRow[]
    /** 一轮巡检（挂在 supervisor 的 60s tick 上）：刷策略 → 评估到期 → 看门狗。 */
    tick(): Promise<WatchdogTickResult>
    /** 员工回合结束回写（抠汇报标记 → report → turnEnded）。 */
    reportTurn(sessionId: string, rawText: string): { text: string; reported: boolean }
    /**
     * 等所有在途异步工作结束（判定 / 问询投递 / 回执投递）。
     *
     * 只给测试与优雅退出用 —— 生产路径永远不 await：引擎是同步的，异步部分
     * 只是「判定」和「投递」，等它们会把 RPC 变成秒级阻塞。
     */
    settle(): Promise<void>
    close(): void
}

/** `TicketStage` 压成面板可读的短标签（`person:review` / `working` / `idle` / `ended`）。 */
function stageLabel(ticket: Ticket): string {
    const stage = ticketStage(ticket)
    if (stage.stage === 'person') return `person:${stage.action}`
    if (stage.stage === 'working' && stage.action !== undefined) return `working:${stage.action}`
    return stage.stage
}

/* ── Outbox：引擎排队的回执/回复真正发到群里 ──────────────────────────── */

interface SettledOutbox extends Outbox {
    /** 等当前在途投递结束（测试与优雅退出用；生产别 await）。 */
    settle(): Promise<void>
}

/**
 * 群聊 Outbox。
 *
 * 上游契约要求 `send` 幂等（同 id 只保留第一条）且**同步**返回，所以这里：
 * 立即登记状态（`pending`），投递放后台跑，失败改 `dropped`。
 *
 * 为什么不落库：回执的价值只在「这一轮」——进程重启后，人和员工都已经换了上下文，
 * 补发一条三天前的「收到」比不发更糟。真正的持久可见性由工单表 + 面板承担。
 */
function createChatOutbox(input: {
    send: TicketServiceDeps['chat']['send']
    now: () => string
    log: TicketServiceLog
}): SettledOutbox {
    const messages = new Map<string, { message: OutboundMessage; status: ReplyStatus; at: string }>()
    const inFlight = new Set<Promise<void>>()

    /** 登记在途投递，结束后自动摘除（`SettledOutbox.settle` 只等还没结束的）。 */
    const track = (task: Promise<void>): Promise<void> => {
        const wrapped = task.finally(() => {
            inFlight.delete(wrapped)
        })
        inFlight.add(wrapped)
        return wrapped
    }

    const deliver = (message: OutboundMessage, status: () => ReplyStatus): void => {
        const teamId = teamIdOf(message.channel)
        if (teamId === undefined) {
            status()
            messages.set(message.id, { message, status: 'dropped', at: input.now() })
            input.log('工单回执投递不到：渠道没有团队地址', { id: message.id, source: message.channel.source })
            return
        }
        const task = track((async () => {
            try {
                await input.send({
                    teamId,
                    senderKind: 'human',
                    senderId: SYSTEM_SENDER_ID,
                    senderName: '工单调度',
                    content: message.text,
                })
                messages.set(message.id, { message, status: 'sent', at: input.now() })
            } catch (error) {
                messages.set(message.id, { message, status: 'dropped', at: input.now() })
                input.log('工单回执投递失败', { id: message.id, teamId, error: String(error) })
            }
        })())
    }

    return {
        send(message) {
            if (messages.has(message.id)) return
            messages.set(message.id, { message, status: 'pending', at: input.now() })
            deliver(message, () => 'pending')
        },
        status(id) {
            return messages.get(id)?.status
        },
        withdraw(id) {
            const current = messages.get(id)
            if (current !== undefined && current.status === 'pending') messages.delete(id)
        },
        async settle() {
            await Promise.allSettled([...inFlight])
        },
    }
}

/** 渠道 → 团队 id（`chat` 来源的 address 里带；其它来源本步不投递）。 */
function teamIdOf(channel: ChannelRef): string | undefined {
    const raw = channel.address['teamId']
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

/* ── 策略快照 ──────────────────────────────────────────────────────────── */

/** 未刷新前的保守策略：一条都不接（`paused` 优先级最高）。 */
function conservativePolicy(): Policy {
    return buildTicketPolicy({
        paused: true,
        acceptMode: 'off',
        enabledRules: [],
        evalTimeoutMs: DEFAULT_TICKET_EVAL_TIMEOUT_MS,
        employee: { id: 'platform', name: '平台', active: true },
        sources: {},
        membership: {},
    })
}

/** 设置里的准入行 → 领域准入行（结构一致，但配置侧允许缺省，这里补齐默认）。 */
function admissionOf(rows: Readonly<Record<string, TicketAdmissionRow>>): Record<string, TicketAdmissionRow> {
    return { ...DEFAULT_TICKET_ADMISSION, ...rows }
}

/**
 * 名单：所有团队的真人成员并集。
 *
 * 团队读库失败 → 空名单（fail-closed：宁可全员算名单外，也不放开一个空的「都算自己人」）。
 */
async function listedHumansOf(teams: ITeamStore, log: TicketServiceLog): Promise<string[]> {
    const humans = new Set<string>()
    try {
        for (const team of await teams.list()) {
            for (const member of team.members) {
                if (member.memberType !== 'human') continue
                const userId = member.userId
                if (typeof userId === 'string' && userId !== '') humans.add(userId)
            }
        }
    } catch (error) {
        log('工单名单读取失败（按空名单处理，本轮一条都不接）', { error: String(error) })
        return []
    }
    return [...humans]
}

/** 每个我们认识的来源都给一份同样的名单（理由见文件头「Policy 的粒度」）。 */
function membershipOf(sources: Readonly<Record<string, TicketAdmissionRow>>, humans: readonly string[]): Record<string, TicketMembership> {
    const membership: Record<string, TicketMembership> = {}
    for (const source of Object.keys(sources)) membership[source] = { humans: [...humans], bots: [] }
    return membership
}

/* ── 装配 ──────────────────────────────────────────────────────────────── */

export function createTicketService(deps: TicketServiceDeps): TicketService {
    const now = deps.now ?? (() => new Date().toISOString())
    const log: TicketServiceLog = deps.log ?? (() => {})

    const repo = new SqliteTicketRepositories(deps.dbPath)
    const askStore = new SqliteTicketAskStore(deps.dbPath)
    const cursorStore = new SqliteTicketCursorStore(deps.dbPath)

    /** 当前策略快照。引擎同步读它，刷新在 tick / RPC 入口异步完成。 */
    let policy: Policy = conservativePolicy()
    /** 是否已经做过第一次真实刷新（首次刷新不投递 `policyChanged`：那会把全表 Eval 打回重排）。 */
    let primed = false

    /**
     * 延迟绑定代理：assessor / executor 在构造时要拿引擎，而引擎要拿它们。
     *
     * 只转发**方法**（取到就 bind），不做别的魔法 —— 读不存在的属性直接抛，
     * 免得把「拼错方法名」变成运行期静默 undefined。
     */
    const engineRef: { current: Engine | undefined } = { current: undefined }
    const late = new Proxy({} as Engine, {
        get(_target, key): unknown {
            const engine = engineRef.current
            if (engine === undefined) throw new Error('ticket engine 尚未装配')
            const value = Reflect.get(engine, key) as unknown
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(engine) : value
        },
    })

    const outbox = createChatOutbox({ send: deps.chat.send.bind(deps.chat), now, log })

    const scope: SourceScope = {
        // DASEP 的「听不听」由 Policy 准入表回答，来源层不做二次筛选：
        // 这里若先裁一遍，准入表里 `ignore` 的格子就永远看不到，审计也无从解释。
        scope: () => ({ listened: true, observed: false }),
    }

    const assessor = createTicketAssessor({
        engine: late,
        pool: () => buildCandidatePool({ employees: deps.employees, teams: deps.teams, taskBoard: deps.taskBoard }),
        // 与引擎共用同一个 provider：两处版本不一致会把 Eval 判成 policyChanged 重排（死循环）。
        policy: () => ({ admitsInferred: policy.admitsInferred.bind(policy), version: policy.version }),
        acceptMode: () => deps.settings().ticket.acceptMode,
        ask: { ask: (request) => askService.port.ask(request) },
        owners: { setOwner: (ticketId, employeeId) => repo.setOwner(ticketId, employeeId) },
        baseline: () => matchBaseline(),
        rank: matchRank,
        now,
        log: (event, fields) => log(event, fields),
    })

    const executor = createTicketExecutor({
        engine: late,
        sessions: deps.sessions,
        owners: { ownerOf: (ticketId) => repo.ownerOf(ticketId), setOwner: (ticketId, employeeId) => repo.setOwner(ticketId, employeeId) },
        triggers: { get: (id) => repo.triggers.get(id) },
        log: (event, fields) => log(event, fields),
    })

    const emit = (event: DomainEvent): void => {
        // 只记「改变状态」的几类：全量打点会把 60s tick 淹成噪音，而这几条是排查的骨架。
        if (event.type === 'ticket.created' || event.type === 'ticket.ended' || event.type === 'decision.recorded') {
            log(`工单事件：${event.type}`, { at: event.at, data: event.data })
        }
    }

    const engine = new Engine({
        repo,
        policy: () => policy,
        scope,
        assessor: assessor.assessor,
        executor,
        outbox,
        now,
        emit,
    })
    engineRef.current = engine

    /** 问询投递：群聊优先（人在 DASEP 里最可能看到）。 */
    const deliverers = [
        createChatAskDeliverer({
            send: (message) => deps.chat.send(message),
            teamIdOf: (threadKey) => teamIdOfKey(threadKey),
        }),
    ]

    const askService = createTicketAskService({
        store: askStore,
        engine: { receive: (trigger) => late.receive(trigger), evaluateDue: () => late.evaluateDue() },
        deliverers,
        // 交付材料补问的答复只在群里留一条回执，不喂回工单引擎（否则会被当成新派活）。
        onDocAnswer: async ({ ask, answer }) => {
            const teamId = teamIdOfKey(ask.threadKey)
            if (teamId === undefined) return
            const text = answer.text?.trim() ?? ''
            await deps.chat.send({
                teamId,
                senderKind: 'human',
                senderId: SYSTEM_SENDER_ID,
                senderName: '助理',
                content: `📝 已记录材料待确认补充：${text === '' ? '（无补充说明）' : text}`,
            })
        },
        now,
        log: (event, fields) => log(event, fields),
    })

    const sources = createTicketSources({
        engine: { receive: (trigger) => late.receive(trigger), evaluateDue: () => late.evaluateDue() },
        cursors: cursorStore,
        storedTrigger: (triggerId) => repo.triggers.get(triggerId) !== undefined,
        log: (event, fields) => log(event, fields),
    })

    const watchdog = createTicketWatchdog({
        repo,
        engine: {
            note: (ticketId, text) => late.note(ticketId, text),
            requestStatus: (ticketId) => late.requestStatus(ticketId),
            report,
            retryTicket: (ticketId) => late.retryTicket(ticketId),
        },
        options: {},
        now,
        sweepAsks: () => askService.sweep(),
        log: (event, fields) => log(event, fields),
    })

    const subscriptions = createTicketSubscriptions({
        engine: {
            bindThread: (ticketId, thread, own) => late.bindThread(ticketId, thread, own),
            followForContext: (ticketId, thread) => late.followForContext(ticketId, thread),
            attach: (ticketId, triggerId, note) => late.attach(ticketId, triggerId, note),
            markUnrelated: (ticketId, thread, reason) => late.markUnrelated(ticketId, thread, reason),
            threadClosed: (thread, outcome, at) => late.threadClosed(thread, outcome, at),
            unsubscribe: (thread) => late.unsubscribe(thread),
        },
        repo,
        policy: () => policy,
        log: (event, fields) => log(event, fields),
    })

    /** 引擎 `report` 的窄包（看门狗与本文件的 `reportTurn` 共用同一入口）。 */
    function report(ticketId: string, value: Parameters<Engine['report']>[1]): Ticket {
        return late.report(ticketId, value)
    }

    /* ── 策略刷新 ───────────────────────────────────────────────────────── */

    const refreshPolicy = async (): Promise<string> => {
        const settings = deps.settings()
        const ticket = settings.ticket
        const sourcesRows = admissionOf(ticket.sources as Readonly<Record<string, TicketAdmissionRow>>)
        const humans = await listedHumansOf(deps.teams, log)
        const facts: TicketPolicyFacts = {
            paused: ticket.paused,
            acceptMode: ticket.acceptMode,
            enabledRules: ticket.enabledRules,
            evalTimeoutMs: ticket.evalTimeoutSeconds * 1000 || DEFAULT_TICKET_EVAL_TIMEOUT_MS,
            // 在岗判定下移到候选池与执行器（见文件头「Policy 的粒度」）。
            employee: { id: 'platform', name: '平台', active: true },
            sources: sourcesRows,
            membership: membershipOf(sourcesRows, humans),
        }
        const next = buildTicketPolicy(facts)
        const from = policy.version
        policy = next
        if (primed && next.version !== from) {
            // 策略真变了才投递：改了必须让在跑的派工知道（上游语义），启动时则不必。
            try {
                engine.policyChanged(from, next.version, effectsFor(next.version))
            } catch (error) {
                log('策略变更投递失败（在跑的派工按旧策略继续）', { from, to: next.version, error: String(error) })
            }
            log('工单策略已更新', { from, to: next.version })
        }
        primed = true
        return next.version
    }

    /** 策略变更的处置：只对「暂停」做结论，其余留给引擎默认（重启派工）。 */
    const effectsFor = (_to: string): ReadonlyMap<string, PolicyEffect> => new Map()

    /* ── tick ──────────────────────────────────────────────────────────── */

    const tick = async (): Promise<WatchdogTickResult> => {
        // ① 先刷策略：设置改了，这一轮就该按新策略判「该不该续命 / 该不该接」。
        await refreshPolicy()
        // ② 评估到期 + 启动排队中的 Eval（assessor 内部异步判定，结论自己落库）。
        engine.evaluateDue()
        // ③ 看门狗：只处理「没人通知到的静默」，人该动的态一律不碰。
        return watchdog.tick()
    }

    /* ── 对外 ──────────────────────────────────────────────────────────── */

    return {
        engine,
        repo,
        subscriptions,
        ingest: (input) => sources.ingest(input),
        ingestAll: (inputs) => sources.ingestAll(inputs),
        evaluateDue: () => engine.evaluateDue(),
        refreshPolicy,
        policyVersion: () => policy.version,
        askPending: (threadKey) => askService.pending(threadKey),
        askAnswer: (input) => askService.answer({ askId: input.askId, raw: input.raw, ...(input.by === undefined ? {} : { by: input.by }) }),
        askDocConfirm: (input) => askService.askDocConfirm(input),
        survey: () => watchdog.survey(),
        tickets(): TicketRow[] {
            return repo.tickets
                .list()
                .map((ticket) => {
                    const owner = repo.ownerOf(ticket.id)
                    const latest = ticket.assignments.at(-1)
                    return {
                        id: ticket.id,
                        title: ticket.title,
                        stage: stageLabel(ticket),
                        ...(owner === undefined ? {} : { owner }),
                        strength: ticket.mandate.strength,
                        createdAt: ticket.createdAt,
                        updatedAt: ticket.updatedAt,
                        running: latest !== undefined && latest.state === 'running',
                    }
                })
                .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
        },
        tick,
        settle: async () => {
            await Promise.allSettled([assessor.settle(), askService.settle(), outbox.settle()])
        },
        reportTurn: (sessionId, rawText) => {
            const result = reportTurnToTicket(executor, sessionId, rawText)
            return { text: result.text, reported: result.reported }
        },
        close(): void {
            try {
                repo.close()
            } catch (error) {
                log('工单仓储关闭失败', { error: String(error) })
            }
            try {
                askStore.close()
            } catch {
                /* 已关或从未打开 */
            }
            try {
                cursorStore.close()
            } catch {
                /* 同上 */
            }
        },
    }
}

/** `chat:<teamId>` / `chat:<teamId>#doc:<taskId>` → `teamId`；其它来源没有群聊地址 → undefined。 */
function teamIdOfKey(threadKey: string): string | undefined {
    const index = threadKey.indexOf(':')
    if (index <= 0) return undefined
    if (threadKey.slice(0, index) !== 'chat') return undefined
    // 2026-12-01：交付材料补问用 `#doc:` 后缀区分任务，团队 id 仍在冒号与 # 之间。
    const tail = threadKey.slice(index + 1)
    const hash = tail.indexOf('#')
    const teamId = (hash < 0 ? tail : tail.slice(0, hash)).trim()
    return teamId === '' ? undefined : teamId
}
