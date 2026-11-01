/**
 * 第 9 步：看门狗（Watchdog）挂 60s tick + 问询收尸。
 *
 * 跑法：`node --experimental-strip-types --test tests/ticket-watchdog.test.ts`
 * （需先编模块后端：`cd dasep-modules/dasep-employee/backend && tsc -p tsconfig.json`）
 *
 * ## 这一套要钉住什么
 *
 * 看门狗的**唯一职责**是「没人通知到的静默」：员工跑完了不汇报、派工压根没起来、
 * 员工只说「在等」但没说等什么。凡是**人该动**的态（待答 / 待验收 / blocked / 投递失败），
 * 一律不许碰 —— 替人自动收尾比卡住危险得多，会静默丢活。
 *
 * 所以 A 组前半是「该动」，后半是「**不该动**」；只测前者会让「看门狗把人待办全自动关掉」
 * 这种事一路绿灯。
 *
 * ## 为什么用同一个时钟
 *
 * 判定完全基于时间戳，测试里引擎与被测对象各用一套时钟会造出「新派工的时间比 now 早 20 分钟」
 * 这种假卡死（第 7 步踩过）。这里统一一个 `clock`，显式 `advance(ms)`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    Engine, MemoryRepositories, latestAssignment, ticketStage,
    type Assessor, type Assignment, type Candidate, type Executor, type OutboundMessage,
    type Outbox, type Policy, type Repositories, type ReplyStatus, type SourceScope,
    type Ticket, type Trigger,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import {
    DEFAULT_WATCHDOG_OPTIONS,
    judgeTicket,
    type WatchdogOptions,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-watchdog.js'
import { createTicketWatchdog } from '../dasep-modules/dasep-employee/backend/dist/ticket-watchdog-ports.js'
import { registerTicketTick, runTicketTick, ticketTickRegistered } from '../dasep-modules/dasep-employee/backend/dist/ticket-runtime.js'
import { SqliteTicketRepositories } from '../dasep-modules/dasep-employee/backend/dist/db/ticket-sql-repo.js'
import { SqliteTicketAskStore } from '../dasep-modules/dasep-employee/backend/dist/db/ticket-ask-store.js'
import type { AskRecord } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-ask.js'

// ---------- 夹具 ----------

const T0 = Date.UTC(2026, 10, 1, 6, 0, 0)
const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

/** 一张「正在跑」的工单；默认派工已启动、刚报告过 progress。 */
function ticketOf(over: Partial<Ticket> = {}): Ticket {
    return {
        id: 't1',
        title: '产线3 温度超限处置',
        decisionId: 'd1',
        mandate: {
            strength: 'inferred',
            policyVersion: 'ticket-policy:v1:abc',
            basis: { via: 'admission', cell: 'listedUnaddressed', rules: ['mes-alarm'] },
            actor: { source: 'mes', id: 'plc' },
            scope: '产线运维',
        },
        channels: [],
        assignments: [
            {
                id: 't1-a1',
                state: 'running',
                createdAt: iso(T0),
                startedAt: iso(T0),
                report: { state: 'progress', summary: '已到现场', at: iso(T0 + MIN) },
            },
        ],
        inputs: [],
        undelivered: [],
        createdAt: iso(T0),
        updatedAt: iso(T0 + MIN),
        origin: { triggerId: 'trg-1', triggerIds: ['trg-1'] },
        ...over,
    } as Ticket
}

const judge = (ticket: Ticket, atMs: number, options?: Partial<WatchdogOptions>, lastActionAt?: string) =>
    judgeTicket(ticket, { now: iso(atMs), options, ...(lastActionAt === undefined ? {} : { lastActionAt }) })

function makePolicy(): Policy {
    return {
        version: 'ticket-policy:v1:abc',
        paused: false,
        gate: () => ({ admissible: true, strength: 'inferred', basis: { via: 'admission', cell: 'listedUnaddressed', rules: ['mes-alarm'] } }),
        revalidate: () => true,
        admitsInferred: (rules) => rules.length > 0,
        evalTimeoutMs: 60_000,
    }
}

function harness(repo: Repositories = new MemoryRepositories()) {
    const clock = { ms: T0 }
    const now = () => iso(clock.ms)
    const advance = (ms: number) => { clock.ms += ms }
    const started: Array<{ ticketId: string; assignmentId: string }> = []
    const scope: SourceScope = { scope: () => ({ listened: true, observed: false }) }
    const assessor: Assessor = { request: (_c: Candidate) => {} }
    const executor: Executor = {
        start(ticket: Ticket, assignment: Assignment) { started.push({ ticketId: ticket.id, assignmentId: assignment.id }) },
        deliver() {},
        stop() {},
    }
    const statuses = new Map<string, ReplyStatus>()
    const outbox: Outbox = {
        send(message: OutboundMessage) { if (!statuses.has(message.id)) statuses.set(message.id, 'pending') },
        status: (id) => statuses.get(id),
        withdraw() {},
    }
    const engine = new Engine({ repo, policy: () => makePolicy(), scope, assessor, executor, outbox, now })
    /**
     * 模拟执行器的**异步回报**：真实的 `start` 只入队，会话建好后另一次回调 `assignmentStarted`。
     *
     * 少了这一步，「重派出来的新派工」会永远停在 `pending` —— 看门狗下一轮就会把它判成
     * 「队列卡死」转人工（真实生产里不会发生，但测试里会造出假的第三次动作）。
     */
    const settleStarts = () => {
        for (const ticket of repo.tickets.list()) {
            for (const assignment of ticket.assignments) {
                if (assignment.state !== 'pending') continue
                engine.assignmentStarted(ticket.id, assignment.id)
            }
        }
    }
    return { engine, repo, started, now, advance, clock, settleStarts }
}

function alarm(id: string, text = '产线3 温度 92℃'): Trigger {
    return {
        id,
        source: 'mes',
        threads: [{ source: 'mes', id: 'line3' }],
        actor: { source: 'mes', id: 'plc' },
        human: false,
        at: iso(T0),
        text,
        meta: {},
    }
}

/** 建一张真正在跑的工单（走引擎，派工已 assignmentStarted）。 */
function accept(h: ReturnType<typeof harness>): Ticket {
    h.engine.receive(alarm('trg-1'))
    h.engine.evaluateDue()
    const decision = h.engine.decide('trg-1', { kind: 'accept', title: '产线3 温度超限处置', scope: '产线运维', reason: 'alarmMatched', rules: ['mes-alarm'] })
    const ticket = h.repo.tickets.get(decision.ticketId!)!
    h.engine.assignmentStarted(ticket.id, latestAssignment(ticket)!.id)
    return h.repo.tickets.get(ticket.id)!
}

// ---------- A 组：纯判定（该动） ----------

test('A1 已结束的工单不归看门狗管', () => {
    const ticket = ticketOf({ ended: { at: iso(T0), by: 'human', outcome: 'stopped' } })
    const verdict = judge(ticket, T0 + 60 * MIN)
    assert.equal(verdict.kind, 'ok')
    assert.equal(verdict.kind === 'ok' && verdict.waitingOn, 'nobody')
})

test('A2 刚报告过 progress → 不动作（静默还没到 10 分钟）', () => {
    const verdict = judge(ticketOf(), T0 + 5 * MIN)
    assert.equal(verdict.kind, 'ok')
    assert.equal(verdict.kind === 'ok' && verdict.waitingOn, 'worker')
})

test('A3 静默 11 分钟 → 催办一次，正文必须带汇报标记写法', () => {
    const verdict = judge(ticketOf(), T0 + MIN + 11 * MIN)
    assert.equal(verdict.kind, 'nudge')
    if (verdict.kind !== 'nudge') return
    assert.equal(verdict.assignmentId, 't1-a1')
    assert.match(verdict.text, /\[TICKET_REPORT\]/)
    assert.match(verdict.text, /11 分钟/)
})

test('A4 静默 21 分钟 → 判失败并重派（第 1 次派工）', () => {
    const verdict = judge(ticketOf(), T0 + MIN + 21 * MIN)
    assert.equal(verdict.kind, 'retry')
    if (verdict.kind !== 'retry') return
    assert.equal(verdict.reason, 'silent')
    assert.equal(verdict.attempt, 1)
    assert.match(verdict.summary, /第 1 次派工/)
    assert.match(verdict.summary, /21 分钟/)
})

test('A5 已经派到上限 → 转人工，问题必须是问句', () => {
    const ticket = ticketOf({
        assignments: [
            { id: 't1-a1', state: 'ended', createdAt: iso(T0), endedAt: iso(T0), endedReason: 'retried' },
            { id: 't1-a2', state: 'ended', createdAt: iso(T0), endedAt: iso(T0), endedReason: 'retried' },
            { id: 't1-a3', state: 'running', createdAt: iso(T0), startedAt: iso(T0) },
        ],
    })
    const verdict = judge(ticket, T0 + 22 * MIN)
    assert.equal(verdict.kind, 'handOver')
    if (verdict.kind !== 'handOver') return
    assert.equal(verdict.attempt, 3)
    assert.match(verdict.question, /是否继续重试/)
    assert.equal(verdict.question.endsWith('？'), true, 'attention 的语义是「等人答」，必须是问句')
})

test('A6 autoRetry=false → 超时不重派，直接转人工（保守档）', () => {
    const verdict = judge(ticketOf(), T0 + 30 * MIN, { autoRetry: false })
    assert.equal(verdict.kind, 'handOver')
    assert.equal(verdict.kind === 'handOver' && verdict.reason, 'silent')
})

test('A7 派工排队 6 分钟没启动 → 转人工（重试同一个 bug 没意义）', () => {
    const ticket = ticketOf({
        assignments: [{ id: 't1-a1', state: 'pending', createdAt: iso(T0) }],
    })
    const verdict = judge(ticket, T0 + 6 * MIN)
    assert.equal(verdict.kind, 'handOver')
    assert.equal(verdict.kind === 'handOver' && verdict.reason, 'queued')
    assert.match(verdict.kind === 'handOver' ? verdict.summary : '', /未启动/)
})

test('A8 派工排队 1 分钟 → 再等等（不误杀刚开始的那一轮）', () => {
    const ticket = ticketOf({ assignments: [{ id: 't1-a1', state: 'pending', createdAt: iso(T0) }] })
    assert.equal(judge(ticket, T0 + MIN).kind, 'ok')
})

test('A9 state=running 但没有 startedAt（executor 没真起来）→ 按排队处理', () => {
    const ticket = ticketOf({ assignments: [{ id: 't1-a1', state: 'running', createdAt: iso(T0) }] })
    const verdict = judge(ticket, T0 + 6 * MIN)
    assert.equal(verdict.kind, 'handOver')
    assert.equal(verdict.kind === 'handOver' && verdict.reason, 'queued')
})

test('A10 报「等待」但没挂问题 → 问一句状态（人不知道要答什么）', () => {
    const ticket = ticketOf({
        assignments: [{
            id: 't1-a1', state: 'running', createdAt: iso(T0), startedAt: iso(T0),
            report: { state: 'waiting', summary: '在等', at: iso(T0 + MIN) },
        }],
    })
    const verdict = judge(ticket, T0 + 12 * MIN)
    assert.equal(verdict.kind, 'askStatus')
    assert.equal(verdict.kind === 'askStatus' && verdict.waitingMs, 11 * MIN)
})

test('A11 报「等待」且挂着问题 → 那是人在答，看门狗不插嘴', () => {
    const ticket = ticketOf({
        attention: { id: 'att-1', question: '要不要停线？' },
        assignments: [{
            id: 't1-a1', state: 'running', createdAt: iso(T0), startedAt: iso(T0),
            report: { state: 'waiting', summary: '等确认', at: iso(T0 + MIN) },
        }],
    })
    const verdict = judge(ticket, T0 + 40 * MIN)
    assert.equal(verdict.kind, 'ok')
    assert.equal(verdict.kind === 'ok' && verdict.waitingOn, 'person')
})

test('A12 「等待」拖过 stuckMs → 判失败重派（reason=waiting）', () => {
    const ticket = ticketOf({
        assignments: [{
            id: 't1-a1', state: 'running', createdAt: iso(T0), startedAt: iso(T0),
            report: { state: 'waiting', summary: '在等', at: iso(T0 + MIN) },
        }],
    })
    const verdict = judge(ticket, T0 + MIN + 21 * MIN)
    assert.equal(verdict.kind, 'retry')
    assert.equal(verdict.kind === 'retry' && verdict.reason, 'waiting')
    assert.match(verdict.kind === 'retry' ? verdict.summary : '', /未说明在等什么/)
})

test('A13 冷却内不重复催（10 分钟内催过一次就闭嘴）', () => {
    const at = T0 + MIN + 11 * MIN
    assert.equal(judge(ticketOf(), at, undefined, iso(at - 5 * MIN)).kind, 'ok')
})

test('A14 冷却过了可以再催', () => {
    const at = T0 + MIN + 12 * MIN
    assert.equal(judge(ticketOf(), at, undefined, iso(at - 11 * MIN)).kind, 'nudge')
})

test('A15 催办不重置静默计时：只催不干活的员工仍会在 stuckMs 后判失败', () => {
    // 上一次催办就在 1 分钟前，但派工本身已经静默 21 分钟 → 依然判定失败（不是继续催）。
    const at = T0 + MIN + 21 * MIN
    const verdict = judge(ticketOf(), at, undefined, iso(at - MIN))
    assert.equal(verdict.kind, 'retry')
})

test('A16 员工结束了回合（idleAt 更新）就算有动静，不催', () => {
    const ticket = ticketOf({
        assignments: [{
            id: 't1-a1', state: 'running', createdAt: iso(T0), startedAt: iso(T0),
            idleAt: iso(T0 + 8 * MIN),
        }],
    })
    assert.equal(judge(ticket, T0 + 9 * MIN).kind, 'ok')
})

test('A17 投喂过新输入（deliveredAt 更新）也算有动静', () => {
    const ticket = ticketOf({
        assignments: [{
            id: 't1-a1', state: 'running', createdAt: iso(T0), startedAt: iso(T0),
            deliveredAt: iso(T0 + 15 * MIN),
            report: { state: 'progress', summary: '收到新料', at: iso(T0 + MIN) },
        }],
    })
    assert.equal(judge(ticket, T0 + 20 * MIN).kind, 'ok')
})

test('A18 阈值可覆盖（silentMs=1 分钟）', () => {
    assert.equal(judge(ticketOf(), T0 + 2 * MIN, { silentMs: MIN }).kind, 'nudge')
})

test('A19 时间戳坏值不抛异常（手工改库留下的脏数据不该让巡检整轮崩）', () => {
    const ticket = ticketOf({
        assignments: [{ id: 't1-a1', state: 'running', createdAt: iso(T0), startedAt: '坏值', report: undefined }],
    })
    const verdict = judge(ticket, T0 + 60 * MIN)
    assert.ok(['ok', 'nudge', 'retry', 'handOver'].includes(verdict.kind))
})

// ---------- A 组：纯判定（**不该动**） ----------

test('B1 ready 待验收 → 人等，看门狗不碰', () => {
    const ticket = ticketOf({
        assignments: [{
            id: 't1-a1', state: 'running', createdAt: iso(T0), startedAt: iso(T0),
            report: { state: 'ready', summary: '已复测 78℃', at: iso(T0 + MIN) },
        }],
    })
    const verdict = judge(ticket, T0 + 48 * 60 * MIN)
    assert.equal(verdict.kind, 'ok')
    assert.equal(verdict.kind === 'ok' && verdict.waitingOn, 'person')
    assert.equal(verdict.kind === 'ok' && verdict.since, iso(T0 + MIN))
})

test('B2 blocked 且没有更新的人消息 → 等人，不重派', () => {
    const ticket = ticketOf({
        assignments: [{
            id: 't1-a1', state: 'running', createdAt: iso(T0), startedAt: iso(T0),
            report: { state: 'blocked', summary: '缺备件', at: iso(T0 + MIN) },
        }],
    })
    const verdict = judge(ticket, T0 + 3 * 60 * MIN)
    assert.equal(verdict.kind, 'ok')
    assert.equal(verdict.kind === 'ok' && verdict.waitingOn, 'person')
})

test('B3 投递失败（ticket.delivery）→ 等人修，since 取投递失败时刻', () => {
    const ticket = ticketOf({ delivery: { error: 'session gone', at: iso(T0 + 3 * MIN) } })
    const verdict = judge(ticket, T0 + 60 * MIN)
    assert.equal(verdict.kind, 'ok')
    assert.equal(verdict.kind === 'ok' && verdict.waitingOn, 'person')
    assert.equal(verdict.kind === 'ok' && verdict.since, iso(T0 + 3 * MIN))
})

test('B4 派工已结束、工单却没结束 → 报 stuck（引擎动不了，需人工）', () => {
    const ticket = ticketOf({
        assignments: [{ id: 't1-a1', state: 'ended', createdAt: iso(T0), endedAt: iso(T0) }],
    })
    const verdict = judge(ticket, T0 + 6 * MIN)
    assert.equal(verdict.kind, 'stuck')
})

// ---------- C 组：装配层（真引擎 + 内存仓储） ----------

function assemble(h: ReturnType<typeof harness>, over: Partial<Parameters<typeof createTicketWatchdog>[0]> = {}) {
    const logs: string[] = []
    const watchdog = createTicketWatchdog({
        repo: h.repo,
        engine: h.engine,
        now: h.now,
        log: (event) => logs.push(event),
        ...over,
    })
    return { watchdog, logs }
}

test('C1 静默 → 催办：落到 ticket.inputs（note），且 10 分钟内不重复催', () => {
    const h = harness()
    const ticket = accept(h)
    const { watchdog } = assemble(h)

    h.advance(11 * MIN)
    const first = watchdog.tick()
    assert.equal(first.acted, 1)
    const after = h.repo.tickets.get(ticket.id)!
    const notes = after.inputs.filter((input) => input.kind === 'note')
    assert.equal(notes.length, 1)
    assert.match((notes[0] as { text: string }).text, /进度确认/)

    h.advance(MIN)
    const second = watchdog.tick()
    assert.equal(second.acted, 0, '冷却内不该再催')
    assert.equal(h.repo.tickets.get(ticket.id)!.inputs.filter((input) => input.kind === 'note').length, 1)
})

test('C2 超时 → 报 failed 并重派：started 多一次、派工换新、旧派工 ended=retried', () => {
    const h = harness()
    const ticket = accept(h)
    const { watchdog } = assemble(h)
    assert.equal(h.started.length, 1)

    h.advance(21 * MIN)
    watchdog.tick()

    const started3 = h.started.length
    h.settleStarts()
    const after = h.repo.tickets.get(ticket.id)!
    assert.equal(started3, 2, '重派必须真的调 executor.start')
    assert.equal(after.assignments.length, 2)
    assert.equal(after.assignments[0]!.state, 'ended')
    assert.equal(after.assignments[0]!.endedReason, 'retried')
    assert.equal(after.assignments[1]!.state, 'running')
    assert.equal(after.assignments[0]!.report?.state, 'failed', '先报 failed 才让工单可重试')
})

test('C3 派到上限 → 转人工：attention 挂上问题，工单进入「等人答」', () => {
    const h = harness()
    const ticket = accept(h)
    const { watchdog } = assemble(h)

    // 三次静默超时：前两次重派，第三次转人工（maxAttempts=3）。
    // 每轮都要模拟执行器异步回报 `assignmentStarted`，否则新派工停在 pending 会被判「队列卡死」。
    for (let i = 0; i < 3; i += 1) {
        h.advance(21 * MIN)
        watchdog.tick()
        h.settleStarts()
    }

    const after = h.repo.tickets.get(ticket.id)!
    assert.equal(after.assignments.length, 3)
    assert.ok(after.attention !== undefined, '转人工必须挂问题（attention 只由 report.question 产生）')
    assert.match(after.attention?.question ?? '', /是否继续重试/)
    // `ticketStage()` 里 attention 优先于 blocked/failed —— 挂了问题就是「等人答」。
    assert.deepEqual(ticketStage(after), { stage: 'person', action: 'answer' })

    // 人的活：之后再 tick 都不动它。
    h.advance(24 * 60 * MIN)
    const later = watchdog.tick()
    assert.equal(later.acted, 0)
    assert.equal(later.waitingOnPerson, 1)
    assert.ok(later.oldestPersonWaitMs >= 24 * 60 * MIN - 1000)
})

test('C4 人该动的工单一张都不动（blocked 等人 / 已 ready 收尾）', () => {
    const h = harness()
    const ticket = accept(h)
    const { watchdog } = assemble(h)

    h.engine.report(ticket.id, { state: 'blocked', summary: '缺备件', question: '是否先借调？' })
    h.advance(3 * 24 * 60 * MIN)
    const result = watchdog.tick()
    assert.equal(result.acted, 0)
    assert.equal(result.scanned, 1, '工单没结束，仍在扫描范围里')
    assert.equal(h.repo.tickets.get(ticket.id)!.ended, undefined, '看门狗绝不替人收尾')
})

test('C5 收尸：过期问询被标 expired，条数进结果', () => {
    const h = harness()
    accept(h)
    const store = new SqliteTicketAskStore(':memory:')
    store.insert({
        id: 'ask-1',
        threadKey: 'webhook:mes:line3',
        triggerId: 'trg-1',
        source: 'webhook:mes',
        question: '要不要派人？',
        candidates: [{ id: 'e1', name: '张三' }],
        status: 'pending',
        createdAt: iso(T0),
        expiresAt: iso(T0 + MIN),
    } satisfies AskRecord)

    const { watchdog } = assemble(h, { sweepAsks: () => store.markExpired(h.now()) })
    h.advance(10 * MIN)
    const result = watchdog.tick()
    assert.equal(result.expiredAsks, 1)
    assert.equal(store.get('ask-1')?.status, 'expired')
    store.close()
})

test('C6 收尸异常不拖垮巡检（工单照常处理）', () => {
    const h = harness()
    const ticket = accept(h)
    const { watchdog, logs } = assemble(h, {
        sweepAsks: () => { throw new Error('库锁住了') },
    })
    h.advance(11 * MIN)
    const result = watchdog.tick()
    assert.equal(result.expiredAsks, 0)
    assert.equal(result.acted, 1)
    assert.equal(h.repo.tickets.get(ticket.id)!.inputs.filter((input) => input.kind === 'note').length, 1)
    assert.ok(logs.some((event) => event.includes('收尸失败')))
})

test('C7 单张动作失败不影响其余（人恰好在同一刻叫停了它）', () => {
    const h = harness()
    const ticket = accept(h)
    const { watchdog } = assemble(h)
    // 看门狗要催办，但工单已被叫停 → engine.note 抛 ticketEnded。
    h.engine.stopTicket(ticket.id, '人叫停')
    h.advance(11 * MIN)
    const result = watchdog.tick()
    assert.equal(result.scanned, 0, '叫停后不在 open 列表里')
    assert.equal(result.acted, 0)
})

test('C8 survey 只读：不产生任何动作，能给出「谁在等、等了多久」', () => {
    const h = harness()
    const ticket = accept(h)
    const { watchdog } = assemble(h)
    // 用 blocked（ready 会把工单直接收尾，之后 survey 就看不到它了）。
    h.engine.report(ticket.id, { state: 'blocked', summary: '缺备件' })
    const before = JSON.stringify(h.repo.tickets.get(ticket.id))

    h.advance(30 * MIN)
    const rows = watchdog.survey()
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.waitingOn, 'person')
    assert.equal(rows[0]?.stage, 'person')
    assert.ok((rows[0]?.ageMs ?? 0) >= 29 * MIN)
    assert.equal(JSON.stringify(h.repo.tickets.get(ticket.id)), before, 'survey 不许改库')
})

test('C9 stuck 进 result.stuck，且一小时内只记一次（不自愈的态不该每 60s 刷）', () => {
    const repo = new MemoryRepositories()
    const ticket = ticketOf({ assignments: [{ id: 't1-a1', state: 'ended', createdAt: iso(T0), endedAt: iso(T0) }] })
    repo.tickets.save(ticket)
    const clock = { ms: T0 + 6 * MIN }
    const logs: string[] = []
    const watchdog = createTicketWatchdog({
      repo,
      engine: { note() {}, requestStatus: () => false, report() { throw new Error('不该被调用') }, retryTicket() { throw new Error('不该被调用') } } as never,
      now: () => iso(clock.ms),
      log: (event) => logs.push(event),
    })
    const first = watchdog.tick()
    assert.deepEqual(first.stuck, [ticket.id])
    assert.equal(first.acted, 0)

    clock.ms += 10 * MIN
    watchdog.tick()
    const stuckLogs = () => logs.filter((event) => event.includes('动不了的态')).length
    assert.equal(stuckLogs(), 1, '冷却内不重复告警')
    clock.ms += 60 * MIN
    watchdog.tick()
    assert.equal(stuckLogs(), 2)
})

test('C10 结果计数：等人张数与最久等待时长', () => {
    const repo = new MemoryRepositories()
    const base = { ...ticketOf(), inputs: [], undelivered: [] } as Ticket
    repo.tickets.save({
      ...base, id: 't1', createdAt: iso(T0),
      assignments: [{ id: 't1-a1', state: 'running', createdAt: iso(T0), startedAt: iso(T0), report: { state: 'ready', summary: 'ok', at: iso(T0 + MIN) } }],
    })
    repo.tickets.save({
      ...base, id: 't2', createdAt: iso(T0),
      assignments: [{ id: 't2-a1', state: 'running', createdAt: iso(T0), startedAt: iso(T0), report: { state: 'ready', summary: 'ok', at: iso(T0 + 30 * MIN) } }],
    })
    const watchdog = createTicketWatchdog({
      repo,
      engine: { note() {}, requestStatus: () => false, report() {}, retryTicket() {} } as never,
      now: () => iso(T0 + 60 * MIN),
    })
    const result = watchdog.tick()
    assert.equal(result.waitingOnPerson, 2)
    assert.equal(result.oldestPersonWaitMs, 59 * MIN)
  })

// ---------- D 组：真后端（SQLite）+ 全链路 ----------

test('D1 真后端全链路：催办 → 重派 → 转人工，三个阶段的库状态都对', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-watch-'))
    const repo = new SqliteTicketRepositories(join(dir, 'ticket.db'))
    const h = harness(repo)
    const ticket = accept(h)
    const { watchdog } = assemble(h)

    h.advance(11 * MIN)
    assert.equal(watchdog.tick().acted, 1)
    assert.equal(repo.tickets.get(ticket.id)!.inputs.filter((i) => i.kind === 'note').length, 1)

    h.advance(11 * MIN) // 累计 22 分钟（催办不重置计时）
    assert.equal(watchdog.tick().acted, 1)
    h.settleStarts()
    assert.equal(repo.tickets.get(ticket.id)!.assignments.length, 2)

    for (let i = 0; i < 2; i += 1) { h.advance(21 * MIN); watchdog.tick(); h.settleStarts() }
    const after = repo.tickets.get(ticket.id)!
    assert.equal(after.assignments.length, 3)
    assert.ok(after.attention !== undefined)

    // 幂等：再跑十轮不产生新动作。
    for (let i = 0; i < 10; i += 1) { h.advance(10 * MIN); assert.equal(watchdog.tick().acted, 0) }

    repo.close()
    rmSync(dir, { recursive: true, force: true })
})

test('D2 默认阈值是「先催后判」，且 stuckMs 必须大于 silentMs（写错会让催办永不触发）', () => {
    assert.ok(DEFAULT_WATCHDOG_OPTIONS.stuckMs > DEFAULT_WATCHDOG_OPTIONS.silentMs)
    assert.ok(DEFAULT_WATCHDOG_OPTIONS.silentMs >= DEFAULT_WATCHDOG_OPTIONS.cooldownMs,
        '冷却长于静默阈值 → 每轮都催，等于刷屏')
})

// ---------- E 组：与引擎语义对齐的两条硬约束 ----------

test('E1 重派前必须先 report(failed)：只调 retryTicket 会被引擎拒', () => {
    const h = harness()
    const ticket = accept(h)
    h.advance(21 * MIN)
    assert.throws(() => h.engine.retryTicket(ticket.id), /can be retried/)
    h.engine.report(ticket.id, { state: 'failed', summary: '看门狗判定：无进展' })
    const after = h.engine.retryTicket(ticket.id)
    assert.equal(after.assignments.length, 2)
})

test('E2 转人工挂问题会换掉上一个 attention，且不会把工单收尾', () => {    const h = harness()
    const ticket = accept(h)
    h.engine.report(ticket.id, { state: 'progress', summary: '做到一半', question: '是否先停线？' })
    const firstQuestion = h.repo.tickets.get(ticket.id)!.attention!.question
    h.engine.report(ticket.id, { state: 'failed', summary: '看门狗判定：无进展', question: '是否改由人工？' })
    const after = h.repo.tickets.get(ticket.id)!
    assert.notEqual(after.attention!.question, firstQuestion)
    assert.equal(after.ended, undefined)
    // attention 优先于 blocked/failed —— 有未答问题时，阶段是「等人答」而不是「等人看失败」。
    assert.deepEqual(ticketStage(after), { stage: 'person', action: 'answer' })
})

// ---------- F 组：60s tick 接缝 ----------

test('F1 没注册运行时 → runTicketTick 返回 false（tick 空转，零副作用）', () => {
    registerTicketTick(undefined)
    assert.equal(ticketTickRegistered(), false)
    assert.equal(runTicketTick(), false)
})

test('F2 注册后每轮都跑；抛错原样上抛（否则「天天抛错」会完全无声）', () => {
    let rounds = 0
    registerTicketTick(() => { rounds += 1 })
    assert.equal(ticketTickRegistered(), true)
    assert.equal(runTicketTick(), true)
    assert.equal(runTicketTick(), true)
    assert.equal(rounds, 2)

    registerTicketTick(() => { throw new Error('看门狗炸了') })
    assert.throws(() => runTicketTick(), /看门狗炸了/)
    registerTicketTick(undefined)
    assert.equal(runTicketTick(), false)
})

test('F3 接缝不持有业务状态：注册的是 watchDog.tick 时，一轮就真的巡检一次', () => {
    const h = harness()
    const ticket = accept(h)
    const { watchdog } = assemble(h)
    registerTicketTick(() => watchdog.tick())
    try {
        h.advance(11 * MIN)
        assert.equal(runTicketTick(), true)
        assert.equal(h.repo.tickets.get(ticket.id)!.inputs.filter((input) => input.kind === 'note').length, 1)
    } finally {
        registerTicketTick(undefined)
    }
})
