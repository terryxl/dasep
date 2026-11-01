/**
 * 工单 Assessor 判定 + 装配测试（第 5 步）。
 *
 * 跑法：`node --experimental-strip-types --test tests/ticket-assessor.test.ts`
 * （需先编模块后端：`cd dasep-modules/dasep-employee/backend && tsc -p tsconfig.json`）
 *
 * ## 四组，各自证明一件事
 *
 * - **A 文本**：噪声/寒暄/空消息不建单 —— 群里 80% 的消息都是这类，挡不住就全是误报。
 * - **B 规则**：inferred 必须有规则依据（不是「分数高就接」），explicit 则不受规则约束。
 * - **C 打分三档**：定得下来才接，定不下来就问人（低分 / 并列 / 无人可派）。
 * - **D 装配**：三态真的落成了 Decision（accept 建单 + owner；observe 记 wouldAccept；ask 先落库再问人），
 *   以及失败路径不会把 Eval 挂死（`candidateDelivered` 先行 + `unavailable` 兜底）。
 * - **E 端到端**：真 Policy + 真 Engine + 真打分（`pickEmployees`），验证整条链路。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    assessCandidate,
    buildTicketTitle,
    isAcknowledgement,
    matchRules,
    similarity,
    stripMarks,
    DEFAULT_TICKET_RULES,
    type AssessInput,
    type RankFn,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-assessor.js'
import { createTicketAssessor, type TicketAskRequest } from '../dasep-modules/dasep-employee/backend/dist/ticket-assessor-ports.js'
import { buildTicketPolicy, DEFAULT_TICKET_ADMISSION } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-policy.js'
import type { TicketPolicyFacts } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-policy.js'
import { Engine, MemoryRepositories } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import type {
    Assessor,
    Candidate,
    Decision,
    Executor,
    Outbox,
    Outcome,
    SourceScope,
    Thread,
    Trigger,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import { pickEmployees } from '../dasep-modules/dasep-employee/backend/dist/matching.js'
import { matchBaseline, matchRank } from '../dasep-modules/dasep-employee/backend/dist/employee-matcher.js'
import type { MatchCandidate } from '../dasep-modules/dasep-employee/backend/dist/matching.js'

const T0 = '2026-11-01T06:00:00.000Z'

// ---------- 候选池 ----------

/** 产线运维：标签与告警文本高度相关。 */
const OPS: MatchCandidate = {
    id: 'ops-1',
    name: '张三',
    capabilityTags: ['产线', '设备维护', '冷却泵'],
    role: '设备运维工程师',
    persona: '负责产线设备维护，处理冷却与温控故障',
    activeTasks: 0,
    successRate: null,
}

/** 内容运营：与告警无关，用来验证「不相关的人不会被派单」。 */
const DOCS: MatchCandidate = {
    id: 'docs-1',
    name: '李四',
    capabilityTags: ['文案', '公众号'],
    role: '内容运营',
    persona: '负责公众号内容与活动策划',
    activeTasks: 0,
    successRate: null,
}

const POOL: MatchCandidate[] = [OPS, DOCS]

/** 真打分（装配层平时注入的就是这个 + 模块设置权重）。 */
const rank: RankFn = (goal, pool, limit) => pickEmployees(goal, pool, { maxMembers: limit })

/** 分数完全可控的替身：用来精确测阈值与领先幅度，不受打分算法漂移影响。 */
function fixedRank(scores: Record<string, number>): RankFn {
    return (_goal, pool, limit) =>
        pool
            .map((item) => ({ id: item.id, name: item.name, score: scores[item.id] ?? 0, reasons: [] }))
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
}

function assess(over: Partial<AssessInput> & { text?: string } = {}) {
    const text = over.text ?? '产线3号冷却泵温度超温，请检查并处理'
    return assessCandidate({
        threadKey: 'webhook:mes:line3',
        strength: 'inferred',
        triggers: [{ id: 'trg-1', source: 'webhook:mes', text, human: false, at: T0 }],
        tickets: [],
        pool: POOL,
        rank,
        ...over,
    })
}

// ---------- A. 文本与噪声 ----------

test('A1 只有称呼（@ 谁）不算一件事', () => {
    const verdict = assess({ text: '@张三' })
    assert.equal(verdict.kind, 'ignore')
    assert.equal(verdict.kind === 'ignore' && verdict.code, 'emptyText')
})

test('A2 纯寒暄判噪声，且「组合寒暄」也挡得住', () => {
    for (const text of ['收到', '收到，谢谢', '好的👌', '在吗', 'ok', '辛苦了！']) {
        assert.equal(isAcknowledgement(text), true, `"${text}" 应判为寒暄`)
        const verdict = assess({ text })
        assert.equal(verdict.kind, 'ignore', `"${text}" 应被忽略`)
    }
})

test('A3 寒暄后面带着事，就不能当噪声', () => {
    assert.equal(isAcknowledgement('好，帮我查一下3号线'), false)
    const verdict = assess({ text: '好，帮我查一下3号线' })
    assert.notEqual(verdict.kind === 'ignore' && verdict.code, 'acknowledgement')
})

test('A4 去标记：平台 at 标签与链接不参与判定，但 @名字保留语义', () => {
    assert.equal(stripMarks('<at id="u1">张三</at> 看下 https://mes.local/alarm/9 这个告警'), '看下 这个告警')
    assert.equal(stripMarks('@张三 产线告警'), '@张三 产线告警')
})

test('A5 标题取首行并截断', () => {
    assert.equal(buildTicketTitle('第一行\n第二行'), '第一行')
    const long = '超'.repeat(60)
    assert.equal(buildTicketTitle(long).length, 41, '40 字 + 省略号')
})

test('A6 相似度：同一句话略改 = 高相似；无关 = 低', () => {
    assert.ok(similarity('产线3号冷却泵温度超温，请检查并处理', '产线3号冷却泵温度超温 请检查处理') > 0.8)
    assert.ok(similarity('产线3号冷却泵温度超温', '公众号本周推文排期') < 0.2)
    assert.equal(similarity('', '公众号'), 0)
})

// ---------- B. 规则 ----------

test('B1 来源命中规则（webhook:mes → mes-alarm）', () => {
    const hits = matchRules([{ id: 't', source: 'webhook:mes', text: 'line3 down', human: false, at: T0 }], DEFAULT_TICKET_RULES)
    assert.deepEqual(hits, ['mes-alarm'])
})

test('B2 关键词命中规则（IM 里的客户投诉）', () => {
    const hits = matchRules([{ id: 't', source: 'im', text: '客户投诉：订单一直没发货', human: true, at: T0 }], DEFAULT_TICKET_RULES)
    assert.deepEqual(hits, ['customer-ticket'])
})

test('B3 机器判断（inferred）没有规则依据 → 忽略，不进问人', () => {
    // 注意用 im 源：webhook:* 的每条消息都命中「来源」这一条规则（告警系统本身就该全接），
    // 所以「没有规则依据」只可能出现在没配规则的来源 / 普通聊天上。
    const verdict = assess({
        text: '今天天气不错，出去走走',
        triggers: [{ id: 'trg-1', source: 'im', text: '今天天气不错，出去走走', human: true, at: T0 }],
    })
    assert.equal(verdict.kind, 'ignore')
    assert.equal(verdict.kind === 'ignore' && verdict.code, 'noRuleMatched')
})

test('B4 人明确指派（explicit）不受规则约束：没有规则命中也能接', () => {
    const verdict = assess({
        strength: 'explicit',
        text: '帮我把这个月的运营周报整理一下',
        triggers: [{ id: 'trg-1', source: 'im', text: '帮我把这个月的运营周报整理一下', human: true, addressed: 'mention', at: T0 }],
    })
    assert.equal(verdict.kind, 'accept')
})

// ---------- C. 打分三档 ----------

test('C1 高分且明显领先 → 接单，派给最匹配的人', () => {
    const verdict = assess({ rank: fixedRank({ 'ops-1': 0.62, 'docs-1': 0.26 }) })
    assert.equal(verdict.kind, 'accept')
    assert.equal(verdict.kind === 'accept' && verdict.employeeId, 'ops-1')
    assert.equal(verdict.kind === 'accept' && verdict.byMention, false)
    assert.deepEqual(verdict.kind === 'accept' && verdict.rules, ['mes-alarm'])
})

test('C2 分数低于门槛 → 问人，不硬派', () => {
    const verdict = assess({ rank: fixedRank({ 'ops-1': 0.28, 'docs-1': 0.26 }) })
    assert.equal(verdict.kind, 'ask')
    assert.equal(verdict.kind === 'ask' && verdict.code, 'lowConfidence')
})

test('C3 两人分数并列 → 问人指定（带上候选）', () => {
    const verdict = assess({ rank: fixedRank({ 'ops-1': 0.44, 'docs-1': 0.43 }) })
    assert.equal(verdict.kind, 'ask')
    assert.equal(verdict.kind === 'ask' && verdict.code, 'ambiguous')
    assert.equal(verdict.kind === 'ask' && verdict.candidates.length, 2)
    assert.match(verdict.kind === 'ask' ? verdict.question : '', /张三|李四/)
})

test('C4 池空（全库没有在职员工）→ 问人「没人可派」，不是「不确定」', () => {
    const verdict = assess({ pool: [] })
    assert.equal(verdict.kind, 'ask')
    assert.equal(verdict.kind === 'ask' && verdict.code, 'noCandidate')
})

test('C5 explicit 时分数再低也照派（人已经决定了）', () => {
    const verdict = assess({
        strength: 'explicit',
        rank: fixedRank({ 'ops-1': 0.05, 'docs-1': 0.02 }),
        triggers: [{ id: 'trg-1', source: 'im', text: '产线3号冷却泵温度超温，请检查并处理', human: true, addressed: 'mention', at: T0 }],
    })
    assert.equal(verdict.kind, 'accept')
    assert.equal(verdict.kind === 'accept' && verdict.employeeId, 'ops-1')
})

test('C6 点名指向谁就派给谁（跳过打分）', () => {
    const verdict = assess({
        strength: 'explicit',
        rank: fixedRank({ 'ops-1': 0.9, 'docs-1': 0.1 }),
        triggers: [
            { id: 'trg-1', source: 'im', text: '帮我把这个月的运营周报整理一下', human: true, addressed: 'mention', at: T0, targetEmployeeId: 'docs-1' },
        ],
    })
    assert.equal(verdict.kind, 'accept')
    assert.equal(verdict.kind === 'accept' && verdict.employeeId, 'docs-1')
    assert.equal(verdict.kind === 'accept' && verdict.byMention, true)
})

test('C7 点名的人已不在池（离职/停用）→ 退回打分，不派给不存在的人', () => {
    const verdict = assess({
        strength: 'explicit',
        rank: fixedRank({ 'ops-1': 0.5, 'docs-1': 0.1 }),
        triggers: [
            { id: 'trg-1', source: 'im', text: '产线3号冷却泵温度超温，请检查并处理', human: true, addressed: 'mention', at: T0, targetEmployeeId: 'gone-1' },
        ],
    })
    assert.equal(verdict.kind, 'accept')
    assert.equal(verdict.kind === 'accept' && verdict.byMention, false)
    assert.equal(verdict.kind === 'accept' && verdict.employeeId, 'ops-1')
})

// ---------- D. 重复 ----------

test('D1 与开启中的工单几乎同一句话 → 判重复，不再建单', () => {
    const verdict = assess({
        tickets: [{ id: 'tkt-1', title: '产线3号冷却泵温度超温，请检查并处理', open: true }],
    })
    assert.equal(verdict.kind, 'ignore')
    assert.equal(verdict.kind === 'ignore' && verdict.code, 'duplicateOfTicket')
    assert.equal(verdict.kind === 'ignore' && verdict.ticketId, 'tkt-1')
})

test('D2 同一句话但上一张工单已结束 → 不算重复（可以再干一次）', () => {
    const verdict = assess({
        tickets: [{ id: 'tkt-1', title: '产线3号冷却泵温度超温，请检查并处理', open: false }],
        rank: fixedRank({ 'ops-1': 0.62, 'docs-1': 0.2 }),
    })
    assert.equal(verdict.kind, 'accept')
})

// ---------- E. 装配层 ----------

interface DecisionCall {
    triggerId: string
    outcome: Outcome
    employeeId?: string
}

/** 假引擎：只记录 decide / candidateDelivered，不碰领域状态（装配层的翻译逻辑单测）。 */
function fakeEngine() {
    const decisions: DecisionCall[] = []
    const delivered: string[] = []
    const engine = {
        decide(triggerId: string, outcome: Outcome): Decision {
            decisions.push({ triggerId, outcome })
            return {
                id: `d-${decisions.length}`,
                evalId: outcome.evalId ?? 'eval-1',
                threadKey: 'webhook:mes:line3',
                triggerIds: [triggerId],
                policyVersion: 'p1',
                at: T0,
                kind: outcome.kind,
                reason: [],
                strength: 'inferred',
                ...(outcome.kind === 'accept' ? { ticketId: 'tkt-1' } : {}),
            }
        },
        candidateDelivered(evalId: string): void {
            delivered.push(evalId)
        },
    }
    return { engine, decisions, delivered }
}

/** 结论里的原因码（`Outcome.reason` 是单个 Reason 或字符串，不是数组）。 */
function codeOf(outcome: Outcome): string | undefined {
    const reason = outcome.reason
    if (reason === undefined) return undefined
    return typeof reason === 'string' ? reason : reason.code
}

function candidate(over: Partial<Candidate> = {}): Candidate {
    const thread: Thread = {
        key: 'webhook:mes:line3',
        ref: { source: 'webhook:mes', id: 'line3' },
        createdAt: T0,
        subscriptions: [],
        correlated: [],
        pending: [],
        meta: {},
        evaluating: {
            id: 'eval-1',
            threadKey: 'webhook:mes:line3',
            triggerIds: ['trg-1'],
            primary: 'trg-1',
            strength: 'inferred',
            actor: { source: 'webhook:mes', id: 'plc' },
            basis: { via: 'admission', cell: 'unlistedUnaddressed' },
            policyVersion: 'p1',
            startedAt: T0,
            deadline: '2026-11-01T06:02:00.000Z',
        },
    }
    const trigger: Trigger = {
        id: 'trg-1',
        source: 'webhook:mes',
        threads: [{ source: 'webhook:mes', id: 'line3' }],
        actor: { source: 'webhook:mes', id: 'plc' },
        human: false,
        at: T0,
        text: '产线3号冷却泵温度超温，请检查并处理',
        meta: {},
    }
    return { evalId: 'eval-1', thread, triggers: [trigger], strength: 'inferred', policyVersion: 'p1', tickets: [], ...over }
}

function assemble(over: {
    admitted?: boolean
    mode?: 'off' | 'observe' | 'auto'
    pool?: () => Promise<readonly MatchCandidate[]>
    ask?: (request: TicketAskRequest) => void
    rank?: RankFn
    options?: AssessInput['options']
} = {}) {
    const fake = fakeEngine()
    const owners = new Map<string, string>()
    const asked: TicketAskRequest[] = []
    const created = createTicketAssessor({
        engine: fake.engine,
        pool: over.pool ?? (async () => POOL),
        policy: () => ({ admitsInferred: () => over.admitted ?? true, version: 'p1' }),
        acceptMode: () => over.mode ?? 'auto',
        ask: { ask: (request) => { asked.push(request); over.ask?.(request) } },
        owners: { setOwner: (ticketId, employeeId) => owners.set(ticketId, employeeId) },
        rank: over.rank ?? rank,
        ...(over.options === undefined ? {} : { options: over.options }),
    })
    return { ...fake, ...created, owners, asked }
}

test('E1 accept → Decision 带 evalId / rules / title / scope，并写工单归属', async () => {
    const assembled = assemble()
    assembled.assessor.request(candidate())
    await assembled.settle()

    assert.equal(assembled.decisions.length, 1)
    const { outcome } = assembled.decisions[0]!
    assert.equal(outcome.kind, 'accept')
    assert.equal(outcome.evalId, 'eval-1', '必须带 evalId —— 否则迟到的评估会覆盖新 Decision')
    assert.equal(outcome.kind === 'accept' && outcome.title.includes('冷却泵'), true)
    assert.deepEqual(outcome.kind === 'accept' ? outcome.rules : [], ['mes-alarm'])
    assert.equal(outcome.kind === 'accept' ? outcome.scope : '', '自动接单：张三')
    assert.equal(assembled.owners.get('tkt-1'), 'ops-1')
})

test('E2 admit 不了（observe/off 都是 false）→ 落 ignore 并记 wouldAccept 与 mode', async () => {
    const assembled = assemble({ admitted: false, mode: 'observe' })
    assembled.assessor.request(candidate())
    await assembled.settle()

    const { outcome } = assembled.decisions[0]!
    assert.equal(outcome.kind, 'ignore')
    assert.equal(outcome.audit?.wouldAccept, true)
    assert.equal(outcome.audit?.mode, 'observe')
    assert.equal(assembled.owners.size, 0, '没接单就不该有归属')
})

test('E3 off 与 observe 的审计区分得开（业务含义不同，凭据同形）', async () => {
    const off = assemble({ admitted: false, mode: 'off' })
    off.assessor.request(candidate())
    await off.settle()
    const { outcome } = off.decisions[0]!
    assert.equal(outcome.kind, 'ignore')
    assert.equal(outcome.audit?.mode, 'off')
    assert.equal(codeOf(outcome), 'acceptOff')
})

test('E4 问人：先落 Decision（askedHuman），再发问询 —— 顺序不能反', async () => {
    const assembled = assemble({ rank: fixedRank({ 'ops-1': 0.44, 'docs-1': 0.43 }) })
    assembled.assessor.request(candidate())
    await assembled.settle()

    assert.equal(assembled.decisions.length, 1)
    const { outcome } = assembled.decisions[0]!
    assert.equal(outcome.kind, 'ignore')
    assert.equal(codeOf(outcome), 'askedHuman')
    assert.equal(outcome.audit?.asked, true)
    assert.equal(assembled.asked.length, 1)
    assert.equal(assembled.asked[0]!.candidates.length, 2)
    assert.equal(assembled.asked[0]!.threadKey, 'webhook:mes:line3')
})

test('E5 问人出口缺失或抛错都不影响 Decision（工单不会因此卡住）', async () => {
    const assembled = assemble({
        rank: fixedRank({ 'ops-1': 0.44, 'docs-1': 0.43 }),
        ask: () => { throw new Error('IM 不可用') },
    })
    assembled.assessor.request(candidate())
    await assembled.settle()
    assert.equal(assembled.decisions[0]!.outcome.kind, 'ignore')
})

test('E6 候选池读取失败 → 记 unavailable（重排两次后成为待处理问题，而不是静默丢弃）', async () => {
    const assembled = assemble({ pool: async () => { throw new Error('员工表锁住了') } })
    assembled.assessor.request(candidate())
    await assembled.settle()

    const { outcome } = assembled.decisions[0]!
    assert.equal(outcome.kind, 'unavailable')
    assert.equal(codeOf(outcome), 'assessFailed')
    const reason = outcome.reason
    assert.match(String(typeof reason === 'string' ? reason : reason?.values?.error), /员工表锁住了/)
})

test('E7 候选投递先登记（candidateDelivered 在 decide 之前）—— 否则评估卡住时 Eval 永不超时', async () => {
    const assembled = assemble()
    assembled.assessor.request(candidate())
    await assembled.settle()
    assert.deepEqual(assembled.delivered, ['eval-1'])
})

test('E8 request 同步返回（引擎在 atomic 里调它），异步结果靠 settle 收尾', () => {
    const assembled = assemble()
    const returned = assembled.assessor.request(candidate())
    assert.equal(returned, undefined)
    assert.equal(assembled.decisions.length, 0, '此刻还在异步读候选池')
})

// ---------- F. 端到端：真 Policy + 真 Engine ----------

function facts(over: Partial<TicketPolicyFacts> = {}): TicketPolicyFacts {
    return {
        paused: false,
        acceptMode: 'auto',
        enabledRules: ['mes-alarm', 'customer-ticket'],
        evalTimeoutMs: 60_000,
        employee: { id: 'ops-1', name: '张三', active: true },
        sources: { ...DEFAULT_TICKET_ADMISSION },
        membership: { im: { humans: ['user-0001'], bots: [] }, webhook: { humans: [], bots: ['plc'] } },
        ...over,
    }
}

function e2e(policyFacts: TicketPolicyFacts) {
    const repo = new MemoryRepositories()
    const started: { ticketId: string; assignmentId: string }[] = []
    const owners = new Map<string, string>()
    const asked: TicketAskRequest[] = []
    const policy = buildTicketPolicy(policyFacts)
    const executor: Executor = {
        start: (ticket, assignment) => { started.push({ ticketId: ticket.id, assignmentId: assignment.id }) },
        deliver: () => {},
        stop: () => {},
    }
    const outbox: Outbox = { send: () => {}, status: () => 'pending', withdraw: () => {} }
    const scope: SourceScope = { scope: () => ({ listened: true, observed: true }) }
    const holder: { assessor: Assessor } = { assessor: { request: () => {} } }
    let tick = 0
    const engine = new Engine({
        repo,
        policy: () => policy,
        scope,
        assessor: { request: (value) => holder.assessor.request(value) },
        executor,
        outbox,
        now: () => new Date(Date.UTC(2026, 10, 1, 6, 0, tick++)).toISOString(),
    })
    const created = createTicketAssessor({
        engine,
        pool: async () => POOL,
        policy: () => policy,
        acceptMode: () => policyFacts.acceptMode,
        ask: { ask: (request) => { asked.push(request) } },
        owners: { setOwner: (ticketId, employeeId) => owners.set(ticketId, employeeId) },
        rank,
        baseline: () => 0.25,
    })
    holder.assessor = created.assessor
    return { repo, engine, created, started, owners, asked }
}

const alarmTrigger = (over: Partial<Trigger> = {}): Trigger => ({
    id: 'trg-mes-1',
    source: 'webhook:mes',
    threads: [{ source: 'webhook:mes', id: 'line3' }],
    actor: { source: 'webhook:mes', id: 'plc' },
    human: false,
    at: T0,
    text: '产线3号冷却泵温度超温，请检查并处理',
    meta: {},
    ...over,
})

const humanTrigger = (over: Partial<Trigger> = {}): Trigger => ({
    id: 'trg-im-1',
    source: 'im',
    threads: [{ source: 'im', id: 'group-ops' }],
    actor: { source: 'im', id: 'user-0001' },
    human: true,
    addressed: 'mention',
    at: T0,
    text: '产线3号冷却泵温度超温，请检查并处理',
    meta: {},
    ...over,
})

test('F1 自动模式：MES 告警 → 建工单 + 规则入账 + 派工 + 归属员工', async () => {
    const run = e2e(facts())
    run.engine.receive(alarmTrigger())
    run.engine.evaluateDue()
    await run.created.settle()

    const tickets = run.repo.tickets.list()
    assert.equal(tickets.length, 1)
    const ticket = tickets[0]!
    assert.match(ticket.title, /冷却泵/)
    assert.deepEqual(ticket.mandate.basis.rules, ['mes-alarm'], '命中的规则进 Mandate 的 basis（审计凭据）')
    assert.equal(ticket.mandate.strength, 'inferred')
    assert.equal(run.started.length, 1)
    assert.equal(run.owners.get(ticket.id), 'ops-1', '归属员工必须写进单独一列，否则执行器不派工')
    const decision = run.repo.decisions.byThread('webhook:mes:line3')[0]!
    assert.equal(decision.kind, 'accept')
    assert.equal(decision.audit?.employeeId, 'ops-1')
})

test('F2 观察模式：照样判定，但只记「本可接」，不建单', async () => {
    const run = e2e(facts({ acceptMode: 'observe' }))
    run.engine.receive(alarmTrigger())
    run.engine.evaluateDue()
    await run.created.settle()

    assert.equal(run.repo.tickets.list().length, 0)
    assert.equal(run.started.length, 0)
    const decision = run.repo.decisions.byThread('webhook:mes:line3')[0]!
    assert.equal(decision.kind, 'ignore')
    assert.equal(decision.audit?.wouldAccept, true)
    assert.equal(decision.audit?.mode, 'observe')
    assert.equal(decision.audit?.employeeId, 'ops-1', '观察模式也要记下本会派给谁')
})

test('F3 人在群里点名（explicit）：即使没配任何规则也照接', async () => {
    const run = e2e(facts({ enabledRules: [] }))
    run.engine.receive(humanTrigger())
    run.engine.evaluateDue()
    await run.created.settle()

    const tickets = run.repo.tickets.list()
    assert.equal(tickets.length, 1)
    assert.equal(tickets[0]!.mandate.strength, 'explicit')
    assert.equal(run.owners.get(tickets[0]!.id) !== undefined, true)
})

test('F4 群里一句「收到，谢谢」不建单（噪声不打扰人）', async () => {
    const run = e2e(facts())
    run.engine.receive(humanTrigger({ id: 'trg-im-2', text: '收到，谢谢' }))
    run.engine.evaluateDue()
    await run.created.settle()

    assert.equal(run.repo.tickets.list().length, 0)
    const decision = run.repo.decisions.byThread('im:group-ops')[0]!
    assert.equal(decision.kind, 'ignore')
    assert.equal(decision.reason[0]?.code, 'acknowledgement')
    assert.equal(run.asked.length, 0, '寒暄不该触发问人')
})

test('F5 低分且并列 → 问人：不建单、Decision 记 askedHuman、问询带候选', async () => {
    const run = e2e(facts({ enabledRules: ['mes-alarm'] }))
    // 两个员工都不对口（文案活），匹配度都很低且接近。
    run.engine.receive(alarmTrigger({ text: '产线告警：请帮我写一篇公众号推文介绍一下这个月的新品' }))
    run.engine.evaluateDue()
    await run.created.settle()

    assert.equal(run.repo.tickets.list().length, 0)
    const decision = run.repo.decisions.byThread('webhook:mes:line3')[0]!
    assert.equal(decision.kind, 'ignore')
    assert.equal(decision.reason[0]?.code, 'askedHuman')
    assert.equal(run.asked.length, 1)
    assert.ok(run.asked[0]!.candidates.length >= 1)
})

// ---------- G. 与模块设置对齐（门槛不是凭空常数） ----------

test('G1 门槛跟着权重走：对口的人过线、不对口的正好停在基线', () => {
    const baseline = matchBaseline()
    const ranked = matchRank('产线3号冷却泵温度超温，请检查并处理', POOL, 2)
    assert.equal(ranked[0]?.id, 'ops-1', '对口的是产线运维')
    assert.ok(ranked[0]!.score > baseline + 0.05, '实质命中必须明显高于基线，否则 minScore 形同虚设')
    assert.ok(Math.abs((ranked[1]?.score ?? 0) - baseline) < 1e-9, '完全不对口的空闲员工应正好停在基线')
    // 判定层用同一对函数：默认设置下这条告警必须定得下来（不会被 lowConfidence 挡住）。
    const verdict = assess({ rank: matchRank })
    assert.equal(verdict.kind, 'accept')
    assert.equal(verdict.kind === 'accept' && verdict.employeeId, 'ops-1')
})
