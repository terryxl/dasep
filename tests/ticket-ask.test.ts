/**
 * 工单问询（第 6 步 Outbox）测试。
 *
 * 跑法：`node --experimental-strip-types --test tests/ticket-ask.test.ts`
 * （需先编模块后端：`cd dasep-modules/dasep-employee/backend && tsc -p tsconfig.json`）
 *
 * ## 五组，各自证明一件事
 *
 * - **A 渲染/解析**：消息正文人可读、机器块可解析，round-trip 不丢字段。
 * - **B 答复解析**：序号 / 姓名 / 跳过 / 说明四种回法都认，认不出就不猜。
 * - **C 存储**：一话题一条待答（部分唯一索引）+ CAS 答复（并发只有一条生效）+ 惰性过期。
 * - **D 装配**：落库同步、投递异步、失败留 pending；答复幂等、过期拒绝、预算防骚扰、
 *   引擎拒收要回滚（人以为处理了、实际没派，比报错更糟）。
 * - **E 端到端**：真 Engine + 真 Policy + 真判定 —— 人答复「张三」真的建单派工到张三；
 *   答复「跳过」真的不建单。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    ASK_MAX_PER_THREAD,
    answerRejection,
    buildAnswerTrigger,
    buildAskContent,
    normalizeAnswer,
    parseAnswer,
    parseAskContent,
    stripAskMark,
    threadRefOf,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-ask.js'
import type { AskCandidateView, AskRecord } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-ask.js'
import { createTicketAskService, createChatAskDeliverer } from '../dasep-modules/dasep-employee/backend/dist/ticket-ask-ports.js'
import { SqliteTicketAskStore } from '../dasep-modules/dasep-employee/backend/dist/db/ticket-ask-store.js'
import { createTicketAssessor } from '../dasep-modules/dasep-employee/backend/dist/ticket-assessor-ports.js'
import { buildTicketPolicy, DEFAULT_TICKET_ADMISSION } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-policy.js'
import type { TicketPolicyFacts } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-policy.js'
import { Engine, MemoryRepositories } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import type {
    Assessor,
    Executor,
    Outbox,
    SourceScope,
    Trigger,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import { matchRank } from '../dasep-modules/dasep-employee/backend/dist/employee-matcher.js'
import type { MatchCandidate } from '../dasep-modules/dasep-employee/backend/dist/matching.js'

const T0 = '2026-11-01T06:00:00.000Z'

const CANDIDATES: AskCandidateView[] = [
    { id: 'ops-1', name: '张三', score: 0.62 },
    { id: 'docs-1', name: '李四', score: 0.31 },
]

// ---------- A. 渲染 / 解析 ----------

test('A1 正文人可读在前、机器块在后，round-trip 不丢字段', () => {
    const content = buildAskContent({
        askId: 'ask-1',
        threadKey: 'im:group-ops',
        question: '这条告警要不要派人处理？',
        candidates: CANDIDATES,
        expiresAt: '2026-11-01T07:00:00.000Z',
        ttlMinutes: 60,
    })
    // 人读部分：不带 JSON 也能看懂
    assert.match(content, /【待确认】/)
    assert.match(content, /这条告警要不要派人处理？/)
    assert.match(content, /1\. 张三（匹配度 0\.62）/)
    assert.match(content, /回复序号或姓名指派/)
    assert.match(content, /60 分钟内有效/)
    // 机器块可解析
    const payload = parseAskContent(content)
    assert.equal(payload?.askId, 'ask-1')
    assert.equal(payload?.threadKey, 'im:group-ops')
    assert.deepEqual(payload?.candidates.map((c) => c.id), ['ops-1', 'docs-1'])
    // 剥掉机器块后不含任何 JSON 痕迹
    assert.equal(stripAskMark(content).includes('<ticket-ask>'), false)
})

test('A2 没有候选时正文说「当前没有可派的员工」，而不是留空', () => {
    const content = buildAskContent({
        askId: 'ask-2', threadKey: 'webhook:mes:line3', question: '没人可派怎么办？', candidates: [], expiresAt: '',
    })
    assert.match(content, /当前没有可派的员工/)
})

test('A3 机器块损坏 / 非问询消息 → undefined，绝不抛', () => {
    assert.equal(parseAskContent('普通聊天消息'), undefined)
    assert.equal(parseAskContent('<ticket-ask>{不是 json}</ticket-ask>'), undefined)
    assert.equal(parseAskContent('<ticket-ask>{"askId":""}</ticket-ask>'), undefined)
})

// ---------- B. 答复解析 ----------

test('B1 序号指派：被选中的候选拿到 id 与姓名', () => {
    const answer = parseAnswer('2', CANDIDATES)
    assert.equal(answer?.kind, 'employee')
    assert.equal(answer?.employeeId, 'docs-1')
    assert.equal(answer?.employeeName, '李四')
})

test('B2 姓名指派：文本里含候选名（含补充说明）也能认出', () => {
    const answer = parseAnswer('让张三去看下，注意先断电', CANDIDATES)
    assert.equal(answer?.kind, 'employee')
    assert.equal(answer?.employeeId, 'ops-1')
    // 人交代的注意事项不能丢（会作为补充说明带给员工）
    assert.equal(answer?.text, '让张三去看下，注意先断电')
})

test('B3 跳过：整串是跳过词才算（「不用了👌」也算）', () => {
    for (const raw of ['跳过', '不用了', '不用了👌', '算了', 'skip', '忽略！']) {
        const answer = parseAnswer(raw, CANDIDATES)
        assert.equal(answer?.kind, 'skip', `「${raw}」应判跳过`)
    }
})

test('B4 一句里点到两个人 → 不猜（落 text 让人再说一次）', () => {
    // 「不用问张三了，让李四写」两个候选名都在：取先出现的会派给张三（正好反了），
    // 取后出现的这次对、下次不一定。这种句子只能问回去。
    const answer = parseAnswer('不用问张三了，让李四写', CANDIDATES)
    assert.equal(answer?.kind, 'text')
})

test('B4b 只点到一个人、句子里还带别的字 → 照样认人', () => {
    const answer = parseAnswer('这个让李四写吧，我今天在外地', CANDIDATES)
    assert.equal(answer?.kind, 'employee')
    assert.equal(answer?.employeeId, 'docs-1')
})

test('B5 认不出来就落 text（人不按格式说话是常态，不能丢掉答复）', () => {
    const answer = parseAnswer('先放着，我下午问下产线那边', CANDIDATES)
    assert.equal(answer?.kind, 'text')
    assert.equal(answer?.text, '先放着，我下午问下产线那边')
})

test('B6 空答复 / 只有标点 → undefined（不猜）', () => {
    assert.equal(parseAnswer('', CANDIDATES), undefined)
    assert.equal(parseAnswer('   ', CANDIDATES), undefined)
    assert.equal(parseAnswer('。', CANDIDATES), undefined)
})

test('B7 同名候选不猜（tied 时落 text 让人再说一次）', () => {
    const twins: AskCandidateView[] = [
        { id: 'e-1', name: '张三' },
        { id: 'e-2', name: '张三' },
    ]
    const answer = parseAnswer('张三', twins)
    assert.equal(answer?.kind, 'text')
})

test('B8 候选 id 直接回传（前端按钮）→ 指派', () => {
    const answer = parseAnswer('ops-1', CANDIDATES)
    assert.equal(answer?.kind, 'employee')
    assert.equal(answer?.employeeId, 'ops-1')
})

test('B9 全角序号与全角标点都归一化', () => {
    assert.equal(normalizeAnswer('１'), '1')
    assert.equal(parseAnswer('１', CANDIDATES)?.employeeId, 'ops-1')
})

// ---------- C. 存储 ----------

function store(): SqliteTicketAskStore {
    return new SqliteTicketAskStore(':memory:')
}

function record(over: Partial<AskRecord> = {}): AskRecord {
    return {
        id: 'ask-1',
        threadKey: 'im:group-ops',
        triggerId: 'trg-1',
        source: 'im',
        question: '要不要派人？',
        candidates: CANDIDATES,
        status: 'pending',
        createdAt: T0,
        expiresAt: '2026-11-01T07:00:00.000Z',
        ...over,
    }
}

test('C1 一话题一条待答：supersedeOpen 之后旧的不在 open 列表里', () => {
    const db = store()
    db.insert(record({ id: 'ask-1' }))
    assert.equal(db.listOpen('im:group-ops').length, 1)
    const n = db.supersedeOpen('im:group-ops', T0)
    assert.equal(n, 1)
    assert.equal(db.listOpen('im:group-ops').length, 0)
    // 部分唯一索引允许再插一条 open
    db.insert(record({ id: 'ask-2' }))
    assert.equal(db.listOpen('im:group-ops').length, 1)
    db.close()
})

test('C2 部分唯一索引真的挡得住两条待答（不靠调用方自觉）', () => {
    const db = store()
    db.insert(record({ id: 'ask-1' }))
    assert.throws(() => db.insert(record({ id: 'ask-2' })), /UNIQUE|constraint/i)
    db.close()
})

test('C3 CAS 答复：只有 open 能改成 answered，第二次返回 false', () => {
    const db = store()
    db.insert(record({ id: 'ask-1' }))
    const first = db.markAnswered('ask-1', { kind: 'skip', at: T0, by: 'user:0001' })
    const second = db.markAnswered('ask-1', { kind: 'skip', at: T0, by: 'user:0002' })
    assert.equal(first, true)
    assert.equal(second, false)
    assert.equal(db.get('ask-1')?.status, 'answered')
    assert.equal(db.get('ask-1')?.answer?.by, 'user:0001', '第二个人不能覆盖第一个人的答复')
    db.close()
})

test('C4 撤销答复回到 pending（引擎拒收时用）', () => {
    const db = store()
    db.insert(record({ id: 'ask-1' }))
    db.markAnswered('ask-1', { kind: 'skip', at: T0 })
    db.revertAnswered('ask-1')
    const after = db.get('ask-1')
    assert.equal(after?.status, 'pending')
    assert.equal(after?.answer, undefined)
    assert.equal(after?.note, 'reverted:triggerRejected')
    db.close()
})

test('C5 惰性过期只收 open 且确实超时的', () => {
    const db = store()
    db.insert(record({ id: 'old', expiresAt: '2026-11-01T06:30:00.000Z' }))
    db.insert(record({ id: 'fresh', threadKey: 'im:group-2', expiresAt: '2026-11-01T23:00:00.000Z' }))
    assert.equal(db.markExpired('2026-11-01T07:00:00.000Z'), 1)
    assert.equal(db.get('old')?.status, 'expired')
    assert.equal(db.get('fresh')?.status, 'pending')
    db.close()
})

test('C6 预算计数含被取代的（被替代的那条当时也投递过、人也看到过）', () => {
    const db = store()
    db.insert(record({ id: 'ask-1' }))
    db.supersedeOpen('im:group-ops', T0)
    db.insert(record({ id: 'ask-2' }))
    assert.equal(db.countByThread('im:group-ops'), 2)
    db.close()
})

// ---------- D. 装配 ----------

function service(over: {
    maxPerThread?: number
    deliverers?: Parameters<typeof createTicketAskService>[0]['deliverers']
    engine?: { receive: (t: Trigger) => 'stored' | 'duplicate' | 'filtered'; evaluateDue: () => void }
    db?: SqliteTicketAskStore
} = {}) {
    const db = over.db ?? store()
    let tick = 0
    const received: Trigger[] = []
    const evaluated: number[] = []
    const engine = over.engine ?? {
        receive: (trigger: Trigger) => { received.push(trigger); return 'stored' as const },
        evaluateDue: () => { evaluated.push(1) },
    }
    const asks = createTicketAskService({
        store: db,
        engine,
        ...(over.deliverers === undefined ? {} : { deliverers: over.deliverers }),
        ...(over.maxPerThread === undefined ? {} : { maxPerThread: over.maxPerThread }),
        now: () => new Date(Date.parse(T0) + tick++ * 1000).toISOString(),
    })
    return { db, asks, received, evaluated, engine }
}

const askRequest = (over: Record<string, unknown> = {}) => ({
    threadKey: 'im:group-ops',
    triggerId: 'trg-1',
    source: 'im',
    question: '这条告警要不要派人？',
    candidates: CANDIDATES.map((c) => ({ id: c.id, name: c.name, score: c.score ?? 0 })),
    at: T0,
    audit: {},
    ...over,
})

test('D1 ask 同步落库（不等投递），投递成功后回填 message_id', async () => {
    const sent: string[] = []
    const { db, asks } = service({
        deliverers: [{
            name: 'fake',
            deliver: async ({ ask }) => { sent.push(ask.id); return 'msg-1' },
        }],
    })
    asks.port.ask(askRequest())
    // 此刻投递还在微任务里，但记录已经在库里 —— 这正是崩溃也不丢的顺序
    assert.equal(db.listOpen('im:group-ops').length, 1)
    await asks.settle()
    const open = db.listOpen('im:group-ops')[0]!
    assert.equal(open.status, 'delivered')
    assert.equal(open.messageId, 'msg-1')
    assert.equal(sent.length, 1)
    db.close()
})

test('D2 投递全失败 → 留 pending + note（人仍可从面板答）', async () => {
    const { db, asks } = service({
        deliverers: [{ name: 'boom', deliver: async () => { throw new Error('IM 掉线') } }],
    })
    asks.port.ask(askRequest())
    await asks.settle()
    const open = db.listOpen('im:group-ops')[0]!
    assert.equal(open.status, 'pending')
    assert.match(String(open.note), /deliverFailed:boom:IM 掉线/)
    db.close()
})

test('D3 没有投递通道时记 noChannel（不假装投递过）', async () => {
    const { db, asks } = service()
    asks.port.ask(askRequest())
    await asks.settle()
    assert.equal(db.listOpen('im:group-ops')[0]?.note, 'noChannel')
    db.close()
})

test('D4 新问询把旧问询置 superseded（同一件事不重复问）', async () => {
    const { db, asks } = service()
    asks.port.ask(askRequest())
    await asks.settle()
    asks.port.ask(askRequest({ triggerId: 'trg-2', question: '又问一次' }))
    await asks.settle()
    const all = db.listRecent(10)
    assert.equal(all.length, 2)
    assert.equal(all.filter((row) => row.status === 'superseded').length, 1)
    assert.equal(db.listOpen('im:group-ops').length, 1)
    db.close()
})

test('D5 超预算不再投递（记录留档，标 budgetExhausted）', async () => {
    let calls = 0
    const { db, asks } = service({
        maxPerThread: 2,
        deliverers: [{ name: 'fake', deliver: async () => { calls += 1; return 'msg' } }],
    })
    for (let i = 0; i < 3; i += 1) {
        asks.port.ask(askRequest({ triggerId: `trg-${i}` }))
        await asks.settle()
    }
    assert.equal(calls, 2, '第三次不该再打扰人')
    assert.equal(db.listRecent(10).filter((row) => row.note === 'budgetExhausted').length, 1)
    db.close()
})

test('D6 答复「1」→ 新 Trigger 进引擎（带指派目标 + 直接对话语义）', async () => {
    const ctx = service()
    ctx.asks.port.ask(askRequest())
    await ctx.asks.settle()
    const askId = ctx.db.listOpen('im:group-ops')[0]!.id

    const result = await ctx.asks.answer({ askId, raw: '1', by: 'user:0001' })
    assert.equal(result.ok, true)
    assert.equal(ctx.received.length, 1)
    const trigger = ctx.received[0]!
    assert.equal(trigger.id, `ask-answer:${askId}`, '幂等键必须与 askId 绑定')
    assert.equal(trigger.human, true)
    assert.equal(trigger.addressed, 'direct', 'Policy 据此给 explicit')
    assert.equal(trigger.meta.employeeId, 'ops-1', '判定层读到它就跳过打分')
    assert.equal(trigger.threads[0]?.id, 'group-ops')
    assert.match(trigger.text, /原问题：这条告警要不要派人？/)
    assert.match(trigger.text, /交由 张三 处理/)
    assert.equal(ctx.evaluated.length, 1, '答复要立刻评估，不能等 60s tick')
    assert.equal(ctx.db.get(askId)?.status, 'answered')
})

test('D7 答复「跳过」→ 不产生 Trigger（造了会在 explicit 分支上反过来建单）', async () => {
    const ctx = service()
    ctx.asks.port.ask(askRequest())
    await ctx.asks.settle()
    const askId = ctx.db.listOpen('im:group-ops')[0]!.id
    const result = await ctx.asks.answer({ askId, raw: '不用了' })
    assert.equal(result.ok, true)
    assert.equal(result.skipped, true)
    assert.equal(ctx.received.length, 0)
    assert.equal(ctx.db.get(askId)?.status, 'answered')
})

test('D8 重复答复幂等成功（人再点一次不该报错）', async () => {
    const ctx = service()
    ctx.asks.port.ask(askRequest())
    await ctx.asks.settle()
    const askId = ctx.db.listOpen('im:group-ops')[0]!.id
    await ctx.asks.answer({ askId, raw: '1' })
    const again = await ctx.asks.answer({ askId, raw: '2' })
    assert.equal(again.ok, true)
    assert.equal(again.duplicate, true)
    assert.equal(ctx.received.length, 1, '第二次答复不能再进一次引擎')
})

test('D9 过期答复被拒，且说明原因（不是静默失败）', async () => {
    const db = store()
    // 有效期早于 service 的 now（T0）—— 真正过期的记录
    db.insert(record({ id: 'ask-old', expiresAt: '2026-11-01T05:30:00.000Z' }))
    const ctx = service({ db })
    const result = await ctx.asks.answer({ askId: 'ask-old', raw: '1' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'expired')
    assert.match(String(result.message), /过期/)
    assert.equal(ctx.received.length, 0)
    db.close()
})

test('D10 引擎抛错 → 回滚问询状态（否则人以为处理了、实际没派）', async () => {
    const ctx = service({
        engine: {
            receive: () => { throw new Error('库被锁') },
            evaluateDue: () => {},
        },
    })
    ctx.asks.port.ask(askRequest())
    await ctx.asks.settle()
    const askId = ctx.db.listOpen('im:group-ops')[0]!.id
    const result = await ctx.asks.answer({ askId, raw: '1' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'engineFailed')
    const after = ctx.db.get(askId)!
    assert.equal(after.status, 'pending', '必须回到 pending，人才能重答')
    assert.equal(after.answer, undefined)
})

test('D11 引擎过滤（filtered）也算没派：回滚并明说', async () => {
    const ctx = service({
        engine: { receive: () => 'filtered', evaluateDue: () => {} },
    })
    ctx.asks.port.ask(askRequest())
    await ctx.asks.settle()
    const askId = ctx.db.listOpen('im:group-ops')[0]!.id
    const result = await ctx.asks.answer({ askId, raw: '1' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'engineRejected')
    assert.equal(ctx.db.get(askId)?.status, 'pending')
})

test('D12 答复「认不出」不落库（状态不变，人可以再说一次）', async () => {
    const ctx = service()
    ctx.asks.port.ask(askRequest())
    await ctx.asks.settle()
    const askId = ctx.db.listOpen('im:group-ops')[0]!.id
    const result = await ctx.asks.answer({ askId, raw: '。' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'unparsed')
    assert.equal(ctx.db.get(askId)?.status, 'pending')
})

test('D13 群聊投递器：解析不出团队就交下一个（绝不投错群）', async () => {
    const sent: Array<{ teamId: string; content: string }> = []
    const chat = createChatAskDeliverer({
        send: async (message) => { sent.push({ teamId: message.teamId, content: message.content }); return { id: 'msg-chat' } },
        teamIdOf: () => undefined,
    })
    const ctx = service({ deliverers: [chat] })
    ctx.asks.port.ask(askRequest())
    await ctx.asks.settle()
    assert.equal(sent.length, 0)
    assert.equal(ctx.db.listOpen('im:group-ops')[0]?.note, 'deliverFailed:team-chat:noTarget')
})

test('D14 群聊投递器：发件人是系统占位（不是某个真人）', async () => {
    let captured: { senderKind: string; senderId: string; senderName: string } | undefined
    const chat = createChatAskDeliverer({
        send: async (message) => {
            captured = { senderKind: message.senderKind, senderId: message.senderId, senderName: message.senderName }
            return { id: 'msg-chat' }
        },
        teamIdOf: () => 'team-1',
    })
    const ctx = service({ deliverers: [chat] })
    ctx.asks.port.ask(askRequest())
    await ctx.asks.settle()
    assert.equal(captured?.senderKind, 'human')
    assert.equal(captured?.senderId, 'user:00000000-0000-0000-0000-000000000000')
    assert.equal(captured?.senderName, '待确认')
})

// ---------- E. 端到端：答复真的建单派工 ----------

const POOL: MatchCandidate[] = [
    { id: 'ops-1', name: '张三', capabilityTags: ['产线', '设备维护'], role: '设备运维', persona: '负责产线设备维护', activeTasks: 0, successRate: null },
    { id: 'docs-1', name: '李四', capabilityTags: ['文案'], role: '内容运营', persona: '公众号内容', activeTasks: 0, successRate: null },
]

function e2e() {
    const repo = new MemoryRepositories()
    const started: { ticketId: string; assignmentId: string }[] = []
    const ownerByTicket = new Map<string, string>()
    const db = new SqliteTicketAskStore(':memory:')
    const policyFacts: TicketPolicyFacts = {
        paused: false,
        acceptMode: 'auto',
        enabledRules: ['mes-alarm'],
        evalTimeoutMs: 60_000,
        employee: { id: 'ops-1', name: '张三', active: true },
        sources: { ...DEFAULT_TICKET_ADMISSION },
        // 答复人必须在名单里，否则 Policy 只给 inferred（答复就变成「机器猜的」了）
        membership: { im: { humans: ['user:0001'], bots: [] }, webhook: { humans: [], bots: ['plc'] } },
    }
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
    const now = (): string => new Date(Date.UTC(2026, 10, 1, 6, 0, tick++)).toISOString()
    const engine = new Engine({
        repo,
        policy: () => policy,
        scope,
        assessor: { request: (value) => holder.assessor.request(value) },
        executor,
        outbox,
        now,
    })
    const asks = createTicketAskService({ store: db, engine, now })
    const created = createTicketAssessor({
        engine,
        pool: async () => POOL,
        policy: () => policy,
        acceptMode: () => policyFacts.acceptMode,
        ask: asks.port,
        owners: { setOwner: (ticketId, employeeId) => ownerByTicket.set(ticketId, employeeId) },
        rank: (text, pool, limit) => matchRank(text, pool, limit),
        baseline: () => 0.25,
        now,
    })
    holder.assessor = created.assessor
    return { repo, engine, created, asks, db, started, ownerByTicket }
}

/** 先制造一次问询：一条「谁都对不上」的消息在 inferred 下会落 ask（分数并列且低）。 */
async function askOnce(ctx: ReturnType<typeof e2e>) {
    ctx.engine.receive({
        id: 'trg-mes-1',
        source: 'webhook:mes',
        threads: [{ source: 'webhook:mes', id: 'line3' }],
        actor: { source: 'webhook:mes', id: 'plc' },
        human: false,
        at: T0,
        text: '请帮我写一篇公众号推文介绍一下这个月的新品',
        meta: {},
    })
    ctx.engine.evaluateDue()
    await ctx.created.settle()
    await ctx.asks.settle()
}

test('E1 人答复「张三」→ 真的建单并派给张三（explicit，跳过打分）', async () => {
    const ctx = e2e()
    await askOnce(ctx)
    const open = ctx.db.listOpen()
    assert.equal(open.length, 1, '先得有一条待答问询')
    assert.equal(ctx.repo.tickets.list().length, 0, '问人阶段不建单')

    const result = await ctx.asks.answer({ askId: open[0]!.id, raw: '张三', by: 'user:0001' })
    assert.equal(result.ok, true)
    await ctx.created.settle()

    const tickets = ctx.repo.tickets.list()
    assert.equal(tickets.length, 1, '答复后必须建出工单')
    const ticket = tickets[0]!
    assert.equal(ticket.mandate.strength, 'explicit', '人答复 = 人已决定')
    assert.equal(ctx.ownerByTicket.get(ticket.id), 'ops-1', '派给的必须是张三')
    assert.equal(ctx.started.length, 1, '要真的派工')
    assert.equal(ctx.db.listOpen().length, 0, '问询已收尾')
})

test('E2 人答复「不用了」→ 不建单、不派工，话题静默', async () => {
    const ctx = e2e()
    await askOnce(ctx)
    const open = ctx.db.listOpen()
    const result = await ctx.asks.answer({ askId: open[0]!.id, raw: '不用了', by: 'user:0001' })
    assert.equal(result.ok, true)
    assert.equal(result.skipped, true)
    await ctx.created.settle()

    assert.equal(ctx.repo.tickets.list().length, 0)
    assert.equal(ctx.started.length, 0)
    assert.equal(ctx.db.listOpen().length, 0)
})

test('E3 答复带说明（「让张三去，注意先断电」）→ 建单且说明进了工单上下文', async () => {
    const ctx = e2e()
    await askOnce(ctx)
    const open = ctx.db.listOpen()
    await ctx.asks.answer({ askId: open[0]!.id, raw: '让张三去处理，注意先断电', by: 'user:0001' })
    await ctx.created.settle()

    const tickets = ctx.repo.tickets.list()
    assert.equal(tickets.length, 1)
    assert.equal(ctx.ownerByTicket.get(tickets[0]!.id), 'ops-1')
    // 人的补充说明必须留在事件文本里（否则员工只知道「处理一下」，不知道要注意什么）
    const trigger = ctx.repo.triggers.get(`ask-answer:${open[0]!.id}`)
    assert.match(String(trigger?.text), /注意先断电/)
})

// ---------- F. 纯函数边界 ----------

test('F1 answerRejection：pending 也能答（投递失败时人从面板答）', () => {
    const rejection = answerRejection({ status: 'pending', expiresAt: '2026-11-01T07:00:00.000Z' }, T0)
    assert.equal(rejection, undefined)
})

test('F2 threadKey 切分：source 含冒号也切得对', () => {
    assert.deepEqual(threadRefOf('webhook:mes:line3'), { source: 'webhook', id: 'mes:line3' })
})

test('F3 buildAnswerTrigger 对 skip 返回 undefined（不造事件）', () => {
    const ask = record({ id: 'ask-1' })
    assert.equal(buildAnswerTrigger({ ask, answer: { kind: 'skip' }, at: T0 }), undefined)
})

test('F4 默认预算为 3（同一话题最多问三次）', () => {
    assert.equal(ASK_MAX_PER_THREAD, 3)
})
