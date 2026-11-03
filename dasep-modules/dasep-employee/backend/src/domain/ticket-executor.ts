/**
 * Executor 端口实现：把「派工（Assignment）」翻译成「数字员工会话」。
 *
 * ## 为什么必须有这一层
 *
 * 上游 `Executor` 的契约是**同步、只排队**：
 * ```ts
 * start(ticket, assignment): void
 * deliver(ticket, assignment): void
 * stop(ticket, assignment, reason): void
 * ```
 * 它自己不做 I/O —— 因为引擎在 `atomic()` 里调它，任何 await 都会把事务拉长。
 * 真实开会话是异步的（DSH `session/create` → `session/prompt`），所以这里用
 * **同步入队 + 串行出队**：同一派工的 op 严格按 start → deliver → stop 的顺序执行。
 *
 * 漏了这层会怎样（本方案的已知最隐蔽失效模式）：引擎能派工出去，但永远收不到
 * 执行结果 —— `assignmentStarted` 没人回、`report` 没人调，工单永远停在「执行中」，
 * 看门狗只能靠超时猜。所以本文件把**回报**也一并定义清楚：
 *  - `start` 成功 → `engine.assignmentStarted`
 *  - 投递 inputs 成功 / 失败 → `engine.inputsDelivered` / `engine.deliveryFailed`
 *  - 会话回合结束 → `engine.turnEnded`（空闲时刻，看门狗判定「卡死」的依据）
 *  - 员工显式汇报 → `engine.report`（唯一能推进工单状态的入口）
 *
 * ## 汇报协议
 *
 * 员工不会天生「会汇报」。派工提示词里明确要求它在回复末尾输出一条标记行：
 * ```
 * [TICKET_REPORT]{"state":"ready","summary":"已更换冷却泵并复测，温度回到 78℃"}
 * ```
 * 解析在 `extractTicketReport()`：**拿不到合法标记就不猜**。宁可停在「执行中」等
 * 看门狗/人工介入，也绝不从自由文本里推断 `ready` —— 那会静默把工单收尾，
 * 比卡住危险得多（fail-safe 而非 fail-silent）。
 *
 * ## 边界
 *
 * 本文件零 I/O：`TicketSessionPort` 由装配层（`ticket-executor-ports.ts`）实现，
 * 测试里用内存假实现。不 import DSH、不 import 数据库。
 */
import type { Assignment, EngineForExecutor, Executor, Ticket, TicketInput, WorkerReport } from './ticket-core/index.ts'
import { getDefaultLogger } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.ticket-executor')

/** 三种汇报状态里「可以带开放问题」的那些（`ready` 带问题会被引擎拒：questionWithResult）。 */
const ASKING_STATES: ReadonlySet<WorkerReport['state']> = new Set(['progress', 'waiting', 'blocked', 'failed'])

const REPORT_STATES: ReadonlySet<WorkerReport['state']> = new Set(['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'])

/** 派工提示词里要求员工输出的标记行前缀。 */
export const TICKET_REPORT_MARKER = '[TICKET_REPORT]'

/**
 * 一次派工对应的员工会话 key。
 *
 * 用 `assignments` 数组**下标 + 1** 而不是 assignmentId：DSH 员工任务会话键只接受
 * `[\w-]{1,64}`（见 `employee-session-service#requireTaskId`），而两个 32 位 hex id
 * 拼起来是 65 位、且冒号非法。数组是 append-only 的，下标稳定。
 */
export function assignmentSessionKey(ticket: Pick<Ticket, 'id' | 'assignments'>, assignment: Pick<Assignment, 'id'>): string {
    const index = ticket.assignments.findIndex((item) => item.id === assignment.id)
    const seq = index >= 0 ? index + 1 : 1
    return `${ticket.id}-a${seq}`
}

/**
 * 员工会话能力（由装配层实现：模块的 `openTaskChat` / `sendTaskChat` / `interruptTaskChat`）。
 *
 * `open` 带 `prompt`（首条派工提示词）而不要求调用方再发一次：DSH 开会话后必须立刻投喂，
 * 否则会话空转、员工不知道要干什么。
 */
export interface TicketSessionPort {
    open(input: { employeeId: string; sessionKey: string; prompt: string }): Promise<{ sessionId: string }>
    deliver(sessionId: string, text: string): Promise<boolean>
    stop(sessionId: string, reason: string): Promise<void>
}

interface ExecutorLog {
    (event: string, fields: Record<string, unknown>): void
}

export interface TicketExecutorDeps {
    /** 引擎的窄接口（`EngineForExecutor`）：只允许调 Executor 该调的那几个回调。 */
    engine: EngineForExecutor
    sessions: TicketSessionPort
    /**
     * 该工单由哪个员工执行。**fail-closed**：返回 undefined 就不派工，直接记 `failed` 报告 ——
     * 绝不「随便挑一个员工」或「用默认员工」，那会让工单跑到不该跑的人名下。
     */
    workerOf(ticket: Ticket): string | undefined
    /**
     * 回查 trigger 的原文。
     *
     * 领域层 `TicketInput`（trigger 分支）只存 `triggerId` + 可选 `note` —— 上游刻意不把外部
     * 原文塞进工单（原文是不可信文本，且可能很长）。但员工要看的正是那句话，所以执行器
     * 需要回查一次。**同步**：`Repositories.triggers.get` 本来就是同步的。
     */
    triggerText?(triggerId: string): string | undefined
    log?: ExecutorLog
}

type ExecutorOp =
    | { kind: 'start'; ticket: Ticket; assignment: Assignment }
    | { kind: 'deliver'; ticket: Ticket; assignment: Assignment }
    | { kind: 'stop'; ticket: Ticket; assignment: Assignment; reason: string }

/**
 * 工单执行器：同步入队、串行出队，回报给引擎。
 *
 * 同一个派工的所有操作走**一条顺序链**（`chains`），不同派工互不阻塞；
 * `deliver` 因此永远不会抢在 `start` 前面 —— 引擎会在 `assignmentStarted` 之后
 * 立刻回调 `deliver`，而那时 `start` 的会话可能还没建好。
 */
export class TicketExecutor implements Executor {
    private readonly queue = new Map<string, ExecutorOp[]>()
    private readonly draining = new Set<string>()
    private readonly chains = new Map<string, Promise<void>>()
    /** assignmentId → DSH sessionId。 */
    private readonly sessionByAssignment = new Map<string, string>()
    /** DSH sessionId → 派工归属（回合结束、汇报回填时反查）。 */
    private readonly assignmentBySession = new Map<string, { ticketId: string; assignmentId: string }>()
    /** 已投递过的 input id（`assignmentId:inputId`），防重复投喂。 */
    private readonly deliveredInputs = new Set<string>()

    constructor(private readonly deps: TicketExecutorDeps) {}

    // ---------------------------------------------------------------- 端口三件套

    start(ticket: Ticket, assignment: Assignment): void {
        this.enqueue(assignment.id, { kind: 'start', ticket, assignment })
    }

    deliver(ticket: Ticket, assignment: Assignment): void {
        this.enqueue(assignment.id, { kind: 'deliver', ticket, assignment })
    }

    stop(ticket: Ticket, assignment: Assignment, reason: string): void {
        this.enqueue(assignment.id, { kind: 'stop', ticket, assignment, reason })
    }

    // ---------------------------------------------------------------- 回报桥（宿主事件 → 引擎）

    /** 该派工当前的 DSH 会话（没有 → undefined）。 */
    sessionOf(assignmentId: string): string | undefined {
        return this.sessionByAssignment.get(assignmentId)
    }

    /** 该 DSH 会话属于哪个派工（非工单会话 → undefined，宿主事件里绝大多数帧走这条路）。 */
    assignmentOf(sessionId: string): { ticketId: string; assignmentId: string } | undefined {
        return this.assignmentBySession.get(sessionId)
    }

    /**
     * 会话的某个回合结束了。
     *
     * 只记 `turnEnded`（空闲时刻），**不推断任何报告状态**。空闲时刻是看门狗判定
     * 「这个派工多久没动静」的唯一依据，也是「人已跟进而 worker 还没消化」的判据。
     */
    turnEnded(sessionId: string): void {
        const owner = this.assignmentBySession.get(sessionId)
        if (owner === undefined) return
        this.safely('turnEnded', owner, () => { this.deps.engine.turnEnded(owner.ticketId, owner.assignmentId) })
    }

    /** 会话开始跑一轮 → 之前投给它的 inputs 算「已被读入」（`readAt` 不再是 null）。 */
    inputsRead(sessionId: string, inputIds: readonly string[]): void {
        const owner = this.assignmentBySession.get(sessionId)
        if (owner === undefined || inputIds.length === 0) return
        this.safely('inputsRead', owner, () => { this.deps.engine.inputsRead(owner.ticketId, [...inputIds]) })
    }

    /**
     * 员工显式汇报（由解析器从回合文本里抠出来，或工具直调）。
     * @returns 是否被引擎接受（工单已结束 / 派工已结束 → false，不抛）
     */
    submitReport(sessionId: string, report: WorkerReport): boolean {
        const owner = this.assignmentBySession.get(sessionId)
        if (owner === undefined) return false
        return this.safely('report', owner, () => { this.deps.engine.report(owner.ticketId, report) })
    }

    /** 等所有队列排空（测试用；生产不要 await 它）。 */
    async settle(): Promise<void> {
        while (this.chains.size > 0) {
            const pending = [...this.chains.values()]
            await Promise.all(pending)
            // 排空过程中可能有新 op 入队，再等一轮；两次无变化才退出。
            if ([...this.chains.values()].every((chain) => pending.includes(chain))) break
        }
    }

    // ---------------------------------------------------------------- 队列

    private enqueue(key: string, op: ExecutorOp): void {
        const list = this.queue.get(key)
        if (list === undefined) this.queue.set(key, [op])
        else list.push(op)
        if (this.draining.has(key)) return
        this.draining.add(key)
        const previous = this.chains.get(key) ?? Promise.resolve()
        const chain: Promise<void> = previous
            .then(() => this.drain(key))
            .catch((err: unknown) => {
                log().warn('执行队列链异常（已吞掉避免未处理拒绝；drain 抛错不会被看门狗看到）', {
                    where: 'dasep-employee/domain/ticket-executor#enqueue',
                    fields: { key, error: String(err) },
                })
            })
            .finally(() => {
                this.draining.delete(key)
                // 自己就是最后一条链才摘，否则会把后来者挤掉。
                if (this.chains.get(key) === chain) this.chains.delete(key)
            })
        this.chains.set(key, chain)
    }

    private async drain(key: string): Promise<void> {
        for (;;) {
            const list = this.queue.get(key)
            if (list === undefined || list.length === 0) {
                this.queue.delete(key)
                return
            }
            const op = list.shift()
            if (op === undefined) return
            await this.run(op)
        }
    }

    private async run(op: ExecutorOp): Promise<void> {
        const key = op.assignment.id
        try {
            if (op.kind === 'stop') return await this.runStop(key, op)
            if (op.kind === 'start') return await this.runStart(key, op)
            return await this.runDeliver(key, op)
        } catch (err) {
            // 队列绝不因为单项失败而停：这一项已尽力，后续 op 继续（投递失败会显式记 deliveryFailed）。
            this.deps.log?.('执行队列单项失败', { assignmentId: key, kind: op.kind, error: String(err) })
        }
    }

    /** 开会话 + 首条派工提示词。成功后回报 `assignmentStarted`。 */
    private async runStart(key: string, op: Extract<ExecutorOp, { kind: 'start' }>): Promise<void> {
        if (this.sessionByAssignment.has(key)) return
        const employeeId = this.deps.workerOf(op.ticket)
        if (employeeId === undefined || employeeId === '') {
            this.failReport(op.ticket.id, key, '该工单未指定执行员工，无法派工')
            return
        }
        let sessionId = ''
        try {
            const opened = await this.deps.sessions.open({
                employeeId,
                sessionKey: assignmentSessionKey(op.ticket, op.assignment),
                prompt: buildAssignmentPrompt(op.ticket, op.assignment, this.deps.triggerText),
            })
            sessionId = opened.sessionId
        } catch (err) {
            this.deps.log?.('派工会话打开失败', { assignmentId: key, employeeId, error: String(err) })
            this.failReport(op.ticket.id, key, `员工会话打开失败：${String(err)}`)
            return
        }
        if (sessionId === '') {
            this.failReport(op.ticket.id, key, '员工会话打开失败：DSH 未返回 sessionId')
            return
        }
        this.sessionByAssignment.set(key, sessionId)
        this.assignmentBySession.set(sessionId, { ticketId: op.ticket.id, assignmentId: key })
        this.safely('assignmentStarted', { ticketId: op.ticket.id, assignmentId: key }, () => {
            this.deps.engine.assignmentStarted(op.ticket.id, key)
        })
    }

    /** 把还没投给该派工的 inputs 投进去。 */
    private async runDeliver(key: string, op: Extract<ExecutorOp, { kind: 'deliver' }>): Promise<void> {
        const sessionId = this.sessionByAssignment.get(key)
        if (sessionId === undefined) {
            // 会话没建起来（start 失败了）→ 显式记投递失败，工单上会显示「投递失败」，不静默吞。
            this.failDelivery(op.ticket.id, key, '派工会话尚未建立（派工未能启动）')
            return
        }
        const fresh = undeliveredOf(op.ticket).filter((input) => !this.deliveredInputs.has(`${key}:${input.id}`))
        if (fresh.length === 0) return
        let ok = false
        try {
            ok = await this.deps.sessions.deliver(sessionId, buildInputsPrompt(op.ticket, fresh, this.deps.triggerText))
        } catch (err) {
            this.failDelivery(op.ticket.id, key, `投递异常：${String(err)}`)
            return
        }
        if (!ok) {
            this.failDelivery(op.ticket.id, key, '会话拒绝受理追加消息')
            return
        }
        for (const input of fresh) this.deliveredInputs.add(`${key}:${input.id}`)
        this.safely('inputsDelivered', { ticketId: op.ticket.id, assignmentId: key }, () => {
            this.deps.engine.inputsDelivered(op.ticket.id, key, fresh.map((input) => input.id))
        })
    }

    /** 叫停该派工的会话轮次（不关会话：上游语义只是「结束这次工作」）。 */
    private async runStop(key: string, op: Extract<ExecutorOp, { kind: 'stop' }>): Promise<void> {
        const sessionId = this.sessionByAssignment.get(key)
        if (sessionId === undefined) return
        try {
            await this.deps.sessions.stop(sessionId, op.reason)
        } catch (err) {
            // 叫停失败不重试：会话可能已自行结束（DSH 侧正常）。只记一笔。
            this.deps.log?.('派工会话叫停失败（会话可能已结束）', { assignmentId: key, sessionId, error: String(err) })
        }
        this.sessionByAssignment.delete(key)
        this.assignmentBySession.delete(sessionId)
        for (const id of [...this.deliveredInputs]) {
            if (id.startsWith(`${key}:`)) this.deliveredInputs.delete(id)
        }
    }

    // ---------------------------------------------------------------- 回报小工具（都不抛）

    private failReport(ticketId: string, assignmentId: string, summary: string): void {
        this.safely('report', { ticketId, assignmentId }, () => {
            this.deps.engine.report(ticketId, { state: 'failed', summary })
        })
    }

    private failDelivery(ticketId: string, assignmentId: string, error: string): void {
        this.safely('deliveryFailed', { ticketId, assignmentId }, () => {
            this.deps.engine.deliveryFailed(ticketId, assignmentId, error)
        })
    }

    /** 引擎回调一律「已结束就抛 UserError」，这里统一吞掉并返回是否成功。 */
    private safely(kind: string, owner: { ticketId: string; assignmentId: string }, work: () => void): boolean {
        try {
            work()
            return true
        } catch (err) {
            this.deps.log?.(`引擎拒绝了 ${kind}（工单/派工可能已结束）`, {
                ticketId: owner.ticketId,
                assignmentId: owner.assignmentId,
                error: String(err),
            })
            return false
        }
    }
}

/** 工单上「还没投给任何派工」的那批 inputs 的对象形态（`undelivered` 只存 id）。 */
export function undeliveredOf(ticket: Pick<Ticket, 'inputs' | 'undelivered'>): TicketInput[] {
    const wanted = new Set(ticket.undelivered)
    return ticket.inputs.filter((input) => wanted.has(input.id))
}

/**
 * 派工提示词：员工看的第一段话。
 *
 * 三条硬要求（缺一条这条路就不通）：
 *  1. 说清「你是谁、给哪张工单干活」—— 工单号是回报的锚点，员工必须原样带回；
 *  2. 说清「什么算完」—— 不写清，员工会把「我看了一眼」当完成；
 *  3. 说清「怎么汇报」—— 标记行是唯一能被程序识别的出口，自由文本一律不算。
 */
export function buildAssignmentPrompt(
    ticket: Ticket,
    assignment: Assignment,
    triggerText?: (triggerId: string) => string | undefined,
): string {
    const lines: string[] = []
    lines.push(`你正在执行一张工单：${ticket.title}`)
    lines.push('')
    lines.push(`工单编号：${ticket.id}`)
    lines.push(`派工编号：${assignment.id}`)
    if (ticket.mandate.scope !== '') lines.push(`授权范围：${ticket.mandate.scope}`)
    lines.push(`授权强度：${strengthText(ticket.mandate.strength)}`)
    lines.push('')
    const waiting = undeliveredOf(ticket)
    if (waiting.length > 0) {
        lines.push('已有待处理信息：')
        for (const input of waiting) lines.push(`- ${inputText(ticket, input, triggerText)}`)
        lines.push('')
    }
    lines.push('要求：')
    lines.push('1. 在授权范围内把这件事做完，动手前先看清现有的文件与状态，不要重复已经完成的外部操作。')
    lines.push('2. 需要人决定才能继续时，不要自己拍板，直接问（见下面的汇报格式）。')
    lines.push('3. 每一轮回复的最后一行，必须输出一条汇报标记，格式如下（JSON 必须单行）：')
    lines.push('')
    lines.push(`${TICKET_REPORT_MARKER}{"state":"progress","summary":"这一轮做了什么、下一步是什么"}`)
    lines.push('')
    lines.push('state 取值：')
    lines.push('- progress：还在做')
    lines.push('- waiting：在等外部条件（等对方回消息、等定时任务）')
    lines.push('- ready：做完了，成果已交付')
    lines.push('- blocked：卡住了，需要人处理')
    lines.push('- failed：做不了（条件不具备 / 反复失败）')
    lines.push('- dropped：这件事不该做，建议关单')
    lines.push('需要人回答时，在 JSON 里加 "question":"你要问的那句话"（ready 不能带 question）。')
    return lines.join('\n')
}

/** 追加信息（人的后续追问、工单补充）投给员工的正文。 */
export function buildInputsPrompt(
    ticket: Pick<Ticket, 'inputs' | 'origin'>,
    inputs: readonly TicketInput[],
    triggerText?: (triggerId: string) => string | undefined,
): string {
    const lines: string[] = [`工单补充信息（共 ${inputs.length} 条）：`]
    for (const input of inputs) lines.push(`- ${inputText(ticket as Ticket, input, triggerText)}`)
    lines.push('')
    lines.push(`处理完记得按约定在回复最后一行输出 ${TICKET_REPORT_MARKER}{...} 汇报。`)
    return lines.join('\n')
}

/**
 * 一条输入的可读文本。
 *
 * trigger 原文优先取 `note`（人手工补记的摘要），否则回查 trigger 本身。两者都没有时
 * 只留 id —— 宁可信息少，也不能编一句话假装是原文。
 */
function inputText(
    ticket: Pick<Ticket, 'inputs' | 'origin'>,
    input: TicketInput,
    triggerText?: (triggerId: string) => string | undefined,
): string {
    if (input.kind === 'trigger') {
        const note = input.note !== undefined && input.note.trim() !== '' ? input.note.trim() : ''
        const original = note !== '' ? '' : (triggerText?.(input.triggerId) ?? '').trim()
        const body = note !== '' ? note : original
        const who = input.human === true ? '人' : '系统'
        const tail = body !== '' ? `说：「${body}」` : `（trigger ${input.triggerId}，无正文）`
        const seen = input.context === true ? '·仅供上下文，不必回复' : ''
        return `${who}${tail}（${input.at}）${seen}`
    }
    if (input.kind === 'policy-changed') return `授权策略变更 ${input.from} → ${input.to}（${input.at}）`
    // 兜底：模型新增 input 类型时不要把整条丢成 undefined 文案。
    void ticket
    return JSON.stringify(input)
}

function strengthText(strength: Ticket['mandate']['strength']): string {
    if (strength === 'explicit') return '人明确指派（可以放手做）'
    return '系统推断接单（只做范围内的事，越界先问）'
}

/**
 * 从员工的回复里抠出汇报标记。
 *
 * @returns `report` 合法则有值；`text` 是去掉标记后的可见正文（聊天里不该露出原始 JSON）。
 *
 * 校验刻意严：
 *  - state 不在枚举内 → 丢（模型编个 `done` 不能当 `ready`）；
 *  - summary 空 → 丢（没内容的汇报等于没汇报）；
 *  - `ready` 带 question → 丢（引擎会抛 `questionWithResult`，与其抛不如整条丢）。
 */
export function extractTicketReport(raw: string): { report?: WorkerReport; text: string } {
    if (typeof raw !== 'string' || raw === '' || !raw.includes(TICKET_REPORT_MARKER)) {
        return { text: typeof raw === 'string' ? raw : '' }
    }
    const pattern = new RegExp(`${TICKET_REPORT_MARKER.replace(/[[\]]/g, '\\$&')}\\s*(\\{[\\s\\S]*?\\})`, 'g')
    let report: WorkerReport | undefined
    let text = raw
    for (const match of raw.matchAll(pattern)) {
        const parsed = parseReportJson(match[1] ?? '')
        if (parsed !== undefined) report = parsed
        // **所有**标记段都从可见正文里摘掉：员工常先写一版又改（两条标记），
        // 只摘最后一条会把草稿的原始 JSON 漏到聊天/群里。
        text = text.replace(match[0], '')
    }
    return { report, text: text.trim() }
}

function parseReportJson(json: string): WorkerReport | undefined {
    let value: unknown
    try {
        value = JSON.parse(json)
    } catch {
        return undefined
    }
    if (value === null || typeof value !== 'object') return undefined
    const obj = value as Record<string, unknown>
    const state = obj.state
    if (typeof state !== 'string' || !REPORT_STATES.has(state as WorkerReport['state'])) return undefined
    const summary = typeof obj.summary === 'string' ? obj.summary.trim() : ''
    if (summary === '') return undefined
    const report: WorkerReport = { state: state as WorkerReport['state'], summary }
    const question = obj.question
    const asks = typeof question === 'string' && question.trim() !== ''
    // ready 带问题：引擎会抛 `questionWithResult`，整条不认反而更安全（宁可不收，也不猜）。
    if (asks && !ASKING_STATES.has(report.state)) return undefined
    if (asks) {
        report.question = (question as string).trim()
        const askedBy = obj.askedBy
        if (typeof askedBy === 'string' && askedBy !== '') report.askedBy = askedBy
    }
    return report
}
