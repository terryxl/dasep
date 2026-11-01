/**
 * 第 8 步：Subscription 通路 + 三条硬断言。
 *
 * 跑法：`node --experimental-strip-types --test tests/ticket-subscription.test.ts`
 * （需先编模块后端：`cd dasep-modules/dasep-employee/backend && tsc -p tsconfig.json`）
 *
 * ## 这一套要钉住什么
 *
 * 方案 §9 的三条硬断言，每条都要有**可失败**的测试（「断言」二字的意义在于它能被违反）：
 *
 * 1. **Mandate 不可变** —— 三条并行防线各自单独验：纯逻辑指纹、仓储写前比对、DB 触发器。
 *    只测最外层等于没测：绕过仓储的裸 SQL 是最容易发生的那种「手滑」。
 * 2. **ended 的工单禁止新建 Assignment** —— 同时验「该拒的拒」与「该放的放」：
 *    `wake`（人续命）必须先清 ended 再建派工，是**合法**路径；只测拒绝会把这条路径一起钉死。
 * 3. **回流不得提升授权等级** —— 消息照进、权限不涨：`attach` 允许，但强度被截到上限。
 *
 * ## 为什么既有纯逻辑测试也有真引擎测试
 *
 * 纯逻辑（A/B 组）证明判定本身对；真引擎（C/D 组）证明判定**确实接在了入口上** ——
 * 一堆没被调用的 if 也能让纯逻辑测试全绿。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
    Engine, MemoryRepositories, latestAssignment, ticketStage,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import type {
    Assessor, Assignment, Candidate, Executor, OutboundMessage, Outbox, Policy, Repositories,
    ReplyStatus, SourceScope, ThreadRef, Ticket, Trigger,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import {
    STRENGTH_RANK,
    canStartAssignment,
    judgeFollow,
    mandateFingerprint,
    strengthExceeds,
    strengthOf,
    weakerStrength,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-subscription.js'
import { createTicketSubscriptions } from '../dasep-modules/dasep-employee/backend/dist/ticket-subscription-ports.js'
import { SqliteTicketRepositories } from '../dasep-modules/dasep-employee/backend/dist/db/ticket-sql-repo.js'

// ---------- 夹具 ----------

function mandate(over: Partial<{ strength: 'explicit' | 'inferred' }> = {}) {
    return {
        strength: over.strength ?? ('inferred' as const),
        policyVersion: 'ticket-policy:v1:abc',
        basis: { via: 'admission' as const, cell: 'listedUnaddressed' as const, rules: ['mes-alarm'] },
        actor: { source: 'mes', id: 'plc-gateway' },
        scope: '产线运维',
    }
}

function ticketOf(over: Partial<Ticket> = {}): Ticket {
    return {
        id: 't1',
        title: '产线3 温度超限处置',
        decisionId: 'd1',
        mandate: mandate(),
        channels: [],
        assignments: [{ id: 't1-a1', state: 'running', createdAt: '2026-11-01T06:00:00.000Z' }],
        inputs: [],
        undelivered: [],
        createdAt: '2026-11-01T06:00:00.000Z',
        updatedAt: '2026-11-01T06:00:00.000Z',
        origin: { triggerId: 'trg-1', triggerIds: ['trg-1'] },
        ...over,
    } as Ticket
}

function triggerOf(over: Partial<Trigger> = {}): Trigger {
    return {
        id: 'trg-1',
        source: 'mes',
        threads: [{ source: 'mes', id: 'line3' }],
        actor: { source: 'mes', id: 'plc-gateway' },
        human: false,
        at: '2026-11-01T06:00:00.000Z',
        text: '产线3 温度 92℃',
        meta: {},
        ...over,
    } as Trigger
}

const allowAll = () => true
const denyAll = () => false

// ---------- A. 强度偏序与指纹 ----------

test('A1 强度只有两档，序查表而不是比字符串（字符串比较会让第三档静默出错）', () => {
    assert.equal(STRENGTH_RANK.inferred < STRENGTH_RANK.explicit, true)
    assert.equal(weakerStrength('explicit', 'inferred'), 'inferred')
    assert.equal(weakerStrength('inferred', 'explicit'), 'inferred')
    assert.equal(weakerStrength('explicit', 'explicit'), 'explicit')
    assert.equal(strengthExceeds('explicit', 'inferred'), true)
    assert.equal(strengthExceeds('inferred', 'explicit'), false)
    assert.equal(strengthExceeds('inferred', 'inferred'), false)
})

test('A2 指纹与键序无关：同一份授权换个构造顺序仍是同一份', () => {
    const a = mandate()
    const b = {
        actor: { id: 'plc-gateway', source: 'mes' },
        scope: '产线运维',
        policyVersion: 'ticket-policy:v1:abc',
        basis: { rules: ['mes-alarm'], cell: 'listedUnaddressed' as const, via: 'admission' as const },
        strength: 'inferred' as const,
    }
    assert.equal(mandateFingerprint(a as never), mandateFingerprint(b as never))
    // 反过来：`JSON.stringify` 对键序敏感，直接用它会造出假警报 —— 这里把那个坑钉住。
    assert.notEqual(JSON.stringify(a), JSON.stringify(b))
})

test('A3 指纹对内容变化敏感：强度、策略版本、规则任一变化都不同', () => {
    const base = mandateFingerprint(mandate() as never)
    assert.notEqual(mandateFingerprint(mandate({ strength: 'explicit' }) as never), base, '强度变了必须算变')
    assert.notEqual(mandateFingerprint({ ...mandate(), policyVersion: 'v2' } as never), base)
    assert.notEqual(
        mandateFingerprint({ ...mandate(), basis: { via: 'admission', cell: 'listedUnaddressed', rules: ['other'] } } as never),
        base,
    )
})

test('A4 strengthOf：非真人最多 inferred；真人点名才是 explicit；真人没点名仍 inferred', () => {
    assert.equal(strengthOf(triggerOf({ human: false, addressed: 'mention' })), 'inferred', '机器人点名也不算人决定')
    assert.equal(strengthOf(triggerOf({ human: true, addressed: 'mention' })), 'explicit')
    assert.equal(strengthOf(triggerOf({ human: true, addressed: 'direct' })), 'explicit')
    assert.equal(strengthOf(triggerOf({ human: true })), 'inferred', '没点名的补一句，不构成指派')
})

// ---------- B. judgeFollow 三态 ----------

test('B1 工单不存在 → 拒绝（不是静默成功）', () => {
    const verdict = judgeFollow({ action: { kind: 'bind', own: false }, ticket: undefined, revalidate: allowAll })
    assert.equal(verdict.allowed, false)
    assert.equal(!verdict.allowed && verdict.code, 'ticketUnknown')
})

test('B2 人叫停的工单：连 attach 都拒（撤销授权不是「暂停」）', () => {
    const stopped = ticketOf({ ended: { at: '2026-11-01T07:00:00.000Z', by: 'human', outcome: 'stopped' } })
    for (const action of [{ kind: 'bind', own: false } as const, { kind: 'context' } as const, { kind: 'attach', trigger: triggerOf() } as const]) {
        const verdict = judgeFollow({ action, ticket: stopped, revalidate: allowAll })
        assert.equal(verdict.allowed, false)
        assert.equal(!verdict.allowed && verdict.code, 'ticketStopped')
    }
})

test('B3 已结束的工单不能再订阅新话题，但允许 attach（那是唤醒路径）', () => {
    const ended = ticketOf({ ended: { at: '2026-11-01T07:00:00.000Z', by: 'executor', outcome: 'completed' } })
    const bind = judgeFollow({ action: { kind: 'bind', own: false }, ticket: ended, revalidate: allowAll })
    assert.equal(bind.allowed, false)
    assert.equal(!bind.allowed && bind.code, 'ticketEnded')

    const attach = judgeFollow({ action: { kind: 'attach', trigger: triggerOf() }, ticket: ended, revalidate: allowAll })
    assert.equal(attach.allowed, true, '人的消息可以让结束的工单继续，这是上游 wake 的语义')
})

test('B4 原授权按今天策略失效 → 拒（离职员工不能被一句话续命）', () => {
    const verdict = judgeFollow({ action: { kind: 'attach', trigger: triggerOf() }, ticket: ticketOf(), revalidate: denyAll })
    assert.equal(verdict.allowed, false)
    assert.equal(!verdict.allowed && verdict.code, 'mandateRevoked')
})

test('B5 回流 explicit 到 inferred 工单：消息照进，但强度被截断并留下 downgraded', () => {
    const human = triggerOf({ human: true, addressed: 'mention' })
    const verdict = judgeFollow({ action: { kind: 'attach', trigger: human }, ticket: ticketOf(), revalidate: allowAll })
    assert.equal(verdict.allowed, true, '不拒绝：拒了就等于把人在工单话题里说的话丢了')
    assert.equal(verdict.allowed && verdict.strength, 'inferred', '生效强度不得高于原授权')
    assert.deepEqual(verdict.allowed && verdict.downgraded, { requested: 'explicit', effective: 'inferred' })
})

test('B6 回流 inferred 到 explicit 工单：不需要截断，也不该无端报警', () => {
    const verdict = judgeFollow({
        action: { kind: 'attach', trigger: triggerOf({ human: true }) },
        ticket: ticketOf({ mandate: mandate({ strength: 'explicit' }) }),
        revalidate: allowAll,
    })
    assert.equal(verdict.allowed, true)
    assert.equal(verdict.allowed && verdict.strength, 'inferred')
    assert.equal(verdict.allowed && verdict.downgraded, undefined)
})

test('B7 话题级动作（close / unbind）不需要工单，也永远允许（只可能收缩范围）', () => {
    for (const action of [{ kind: 'close', outcome: 'merged', at: '2026-11-01T07:00:00.000Z' } as const, { kind: 'unbind' } as const]) {
        const verdict = judgeFollow({ action, ticket: undefined, revalidate: denyAll })
        assert.equal(verdict.allowed, true)
    }
})

// ---------- C. canStartAssignment ----------

test('C1 进行中的工单允许新建派工（retry / restart 都走这条）', () => {
    assert.equal(canStartAssignment(ticketOf()).allowed, true)
})

test('C2 已结束的工单拒绝新建派工；人叫停的有自己的码', () => {
    const completed = canStartAssignment({ ended: { at: 'x', by: 'executor', outcome: 'completed' } })
    assert.equal(completed.allowed, false)
    assert.equal(!completed.allowed && completed.code, 'ticketEnded')
    const stopped = canStartAssignment({ ended: { at: 'x', by: 'human', outcome: 'stopped' } })
    assert.equal(!stopped.allowed && stopped.code, 'ticketStopped')
})

// ---------- D. 装配层 + 真引擎 ----------

const ENABLED_RULES = new Set(['mes-alarm'])

function makePolicy(over: { revalidate?: (m: unknown) => boolean } = {}): Policy {
    return {
        version: 'policy-v1',
        paused: false,
        gate: (trigger) => ({
            admissible: true,
            strength: trigger.human && trigger.addressed ? 'explicit' : 'inferred',
            basis: trigger.human && trigger.addressed
                ? { via: 'addressed', addressed: trigger.addressed }
                : { via: 'admission', cell: 'listedUnaddressed' },
        }),
        revalidate: (over.revalidate as Policy['revalidate']) ?? (() => true),
        admitsInferred: (rules) => rules.length > 0 && rules.every((rule) => ENABLED_RULES.has(rule)),
        evalTimeoutMs: 60_000,
    }
}

interface Harness {
    engine: Engine
    repo: Repositories
    policy: Policy
    started: { ticketId: string; assignmentId: string }[]
}

function harness(repo: Repositories, policy = makePolicy(), startAt = 0): Harness {
    let n = startAt
    const tick = () => new Date(Date.UTC(2026, 10, 1, 6, 0, n++)).toISOString()
    const started: Harness['started'] = []
    const scope: SourceScope = { scope: () => ({ listened: true, observed: false }) }
    const assessor: Assessor = { request: (_candidate: Candidate) => {} }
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
    const engine = new Engine({ repo, policy: () => policy, scope, assessor, executor, outbox, now: tick })
    return { engine, repo, policy, started }
}

function alarm(id: string, text = '产线3 温度 92℃'): Trigger {
    return {
        id,
        source: 'mes',
        threads: [{ source: 'mes', id: 'line3' }],
        actor: { source: 'mes', id: 'plc-gateway' },
        human: false,
        at: '2026-11-01T06:00:00.000Z',
        text,
        meta: {},
    }
}

function accept(h: Harness, trigger = alarm('trg-1')): Ticket {
    h.engine.receive(trigger)
    h.engine.evaluateDue()
    const decision = h.engine.decide(trigger.id, { kind: 'accept', title: '产线3 温度超限处置', scope: '产线运维', reason: 'alarmMatched', rules: ['mes-alarm'] })
    const ticket = h.repo.tickets.get(decision.ticketId!)!
    h.engine.assignmentStarted(ticket.id, latestAssignment(ticket)!.id)
    return h.repo.tickets.get(ticket.id)!
}

test('D1 bind：订阅落到话题上，工单拿到 follows', () => {
    const h = harness(new MemoryRepositories())
    const ticket = accept(h)
    const subs = createTicketSubscriptions({ engine: h.engine, repo: h.repo, policy: () => h.policy })
    const pr: ThreadRef = { source: 'github', id: 'pr-77' }
    const result = subs.bind(ticket.id, pr, true)
    assert.equal(result.ok, true)
    assert.deepEqual(h.repo.threads.get('github:pr-77')!.subscriptions, [ticket.id])
    assert.deepEqual(h.repo.tickets.get(ticket.id)!.follows, [{ thread: 'github:pr-77', own: true }])
})

test('D2 bind 到已结束工单：拒绝，且话题上一个订阅都没留下', () => {
    const h = harness(new MemoryRepositories())
    const ticket = accept(h)
    h.engine.stopTicket(ticket.id, '人叫停')
    const subs = createTicketSubscriptions({ engine: h.engine, repo: h.repo, policy: () => h.policy })
    const result = subs.bind(ticket.id, { source: 'github', id: 'pr-77' }, true)
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.code, 'ticketStopped')
    assert.equal(h.repo.threads.get('github:pr-77')?.subscriptions.length ?? 0, 0, '被拒的调用不能有半截副作用')
})

test('D3 attach：事件作为 Input 投给工单，并订阅它的话题', () => {
    const h = harness(new MemoryRepositories())
    const ticket = accept(h)
    const follow = alarm('trg-2', '同一产线又超温')
    h.engine.receive(follow)
    const subs = createTicketSubscriptions({ engine: h.engine, repo: h.repo, policy: () => h.policy })
    const result = subs.attach(ticket.id, 'trg-2', '这条也归你')
    assert.equal(result.ok, true)
    const after = h.repo.tickets.get(ticket.id)!
    assert.ok(after.inputs.some((input) => input.kind === 'trigger' && input.triggerId === 'trg-2'))
    assert.ok(h.repo.threads.get('mes:line3')!.subscriptions.includes(ticket.id))
})

test('D4 attach 未入库的事件：报 triggerUnknown，不是笼统的引擎拒绝', () => {
    const h = harness(new MemoryRepositories())
    const ticket = accept(h)
    const subs = createTicketSubscriptions({ engine: h.engine, repo: h.repo, policy: () => h.policy })
    const result = subs.attach(ticket.id, 'trg-not-stored')
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.code, 'triggerUnknown')
})

test('D5 attach 到人叫停的工单：判定层先拦下，引擎根本不会被调用', () => {
    const h = harness(new MemoryRepositories())
    const ticket = accept(h)
    h.engine.stopTicket(ticket.id, '人叫停')
    h.engine.receive(alarm('trg-3'))
    const subs = createTicketSubscriptions({ engine: h.engine, repo: h.repo, policy: () => h.policy })
    const result = subs.attach(ticket.id, 'trg-3')
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.code, 'ticketStopped')
    assert.equal(h.repo.tickets.get(ticket.id)!.inputs.length, ticket.inputs.length, '被拒时不能改工单')
})

test('D6 话题关闭：跟随它的工单按 followsDone 收尾（own 话题合并 → merged）', () => {
    const h = harness(new MemoryRepositories())
    const ticket = accept(h)
    const subs = createTicketSubscriptions({ engine: h.engine, repo: h.repo, policy: () => h.policy })
    subs.bind(ticket.id, { source: 'github', id: 'pr-77' }, true)
    const closed = subs.close({ source: 'github', id: 'pr-77' }, 'merged', '2026-11-01T08:00:00.000Z')
    assert.equal(closed.ok, true)
    const after = h.repo.tickets.get(ticket.id)!
    assert.equal(after.ended?.outcome, 'merged')
    // `ticketStage` 只有四态（person / working / idle / ended），没有单独的 done —— 收尾一律是 ended。
    assert.equal(ticketStage(after).stage, 'ended')
})

test('D7 授权按今天策略失效：attach 被拒为 mandateRevoked', () => {
    const revoked = makePolicy({ revalidate: () => false })
    const h = harness(new MemoryRepositories(), revoked)
    const ticket = accept(h)
    h.engine.receive(alarm('trg-4'))
    const subs = createTicketSubscriptions({ engine: h.engine, repo: h.repo, policy: () => h.policy })
    const result = subs.attach(ticket.id, 'trg-4')
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.code, 'mandateRevoked')
})

test('D8 回流 explicit 到 inferred 工单：成功，但结果带 downgraded 审计', () => {
    const h = harness(new MemoryRepositories())
    const ticket = accept(h)
    // 人在**另一个**话题（5 号线）点名说「这个也交给张三」—— 经路由送到已有工单上。
    // 必须换话题：同话题的消息由 fan-out 直达，引擎不允许再 attach（"its worker decides"）。
    const human: Trigger = {
        ...alarm('trg-5', '@张三 5 号线这边也顺带看下冷却水'),
        threads: [{ source: 'mes', id: 'line5' }],
        human: true,
        addressed: 'mention',
    }
    h.engine.receive(human)
    const logs: string[] = []
    const subs = createTicketSubscriptions({
        engine: h.engine,
        repo: h.repo,
        policy: () => h.policy,
        log: (event) => logs.push(event),
    })
    const result = subs.attach(ticket.id, 'trg-5')
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    assert.deepEqual(result.ok && result.downgraded, { requested: 'explicit', effective: 'inferred' })
    assert.ok(logs.some((event) => event.includes('强度超过工单授权')))
    // 授权一个字都没动 —— 断言 ①
    assert.equal(h.repo.tickets.get(ticket.id)!.mandate.strength, 'inferred')
})

test('D9 unrelated：执行者退订自己没在跟的话题 → 引擎拒绝，返回 engineRefused', () => {
    const h = harness(new MemoryRepositories())
    const ticket = accept(h)
    const subs = createTicketSubscriptions({ engine: h.engine, repo: h.repo, policy: () => h.policy })
    const result = subs.unrelated(ticket.id, 'github:pr-404', '与本单无关')
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.code, 'engineRefused')
})

// ---------- E. 仓储与 DB 的两条硬断言（真 SQLite） ----------

function sqliteHarness(policy = makePolicy()) {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-ticket-sub-'))
    const file = join(dir, 'ticket.db')
    const repo = new SqliteTicketRepositories(file)
    return {
        ...harness(repo, policy),
        repo,
        file,
        cleanup: () => {
            // 某些用例会先手动 close（要另开连接看同一文件），重复 close 会抛 "database is not open"
            try { repo.close() } catch { /* 已关闭 */ }
            rmSync(dir, { recursive: true, force: true })
        },
    }
}

test('E1 DB 触发器：绕过仓储直接 UPDATE mandate 会被 ABORT', () => {
    const h = sqliteHarness()
    const ticket = accept(h)
    h.repo.close()
    const raw = new DatabaseSync(h.file)
    try {
        const before = JSON.parse(String((raw.prepare('SELECT mandate FROM dasep_ticket WHERE id = ?').get(ticket.id) as { mandate: string }).mandate))
        assert.equal(before.strength, 'inferred')
        assert.throws(
            () => raw.prepare('UPDATE dasep_ticket SET mandate = ? WHERE id = ?')
                .run(JSON.stringify({ ...before, strength: 'explicit' }), ticket.id),
            /mandate is immutable/,
        )
        // 写成原值不算改动（正常路径：整行 UPSERT 会带上同一份 JSON）
        raw.prepare('UPDATE dasep_ticket SET mandate = ? WHERE id = ?')
            .run(JSON.stringify(before), ticket.id)
    } finally {
        raw.close()
    }
    h.cleanup()
})

test('E2 仓储 save 改 mandate：抛错并说明是哪张工单，而不是静默覆盖', () => {
    const h = sqliteHarness()
    const ticket = accept(h)
    const tampered: Ticket = { ...ticket, mandate: { ...ticket.mandate, strength: 'explicit' } }
    assert.throws(() => h.repo.tickets.save(tampered), /Mandate 不可变/)
    assert.equal(h.repo.tickets.get(ticket.id)!.mandate.strength, 'inferred', '库里仍是原授权')
    h.cleanup()
})

test('E3 已结束的工单新增派工：仓储拒绝（整组替换会掩盖「多了一个」）', () => {
    const h = sqliteHarness()
    const ticket = accept(h)
    h.engine.stopTicket(ticket.id, '人叫停')
    const ended = h.repo.tickets.get(ticket.id)!
    const sneaky: Ticket = {
        ...ended,
        assignments: [...ended.assignments, { id: `${ticket.id}-a99`, state: 'pending', createdAt: '2026-11-01T09:00:00.000Z' }],
    }
    assert.throws(() => h.repo.tickets.save(sneaky), /不能新建派工/)
    assert.equal(h.repo.tickets.get(ticket.id)!.assignments.length, ended.assignments.length, '库里没有被塞进新派工')
    h.cleanup()
})

test('E4 合法路径不被误杀：end() 正常收尾、wake() 续命都能过断言', () => {
    const h = sqliteHarness()
    const ticket = accept(h)
    const subs = createTicketSubscriptions({ engine: h.engine, repo: h.repo, policy: () => h.policy })

    // ① 正常收尾：话题合并让工单结束，同时把在跑的派工标 ended —— 不应触发「新增派工」
    subs.bind(ticket.id, { source: 'github', id: 'pr-9' }, true)
    subs.close({ source: 'github', id: 'pr-9' }, 'merged', '2026-11-01T07:00:00.000Z')
    const ended = h.repo.tickets.get(ticket.id)!
    assert.equal(ended.ended?.outcome, 'merged')
    assert.equal(ended.ended?.by, 'executor')

    // ② 人在已结束工单的话题里说话 → wake 先清 ended 再建派工，是合法的新派工
    const follow: Trigger = { ...alarm('trg-wake', '再检查一遍泵体'), human: true, addressed: 'direct' }
    h.engine.receive(follow)
    h.engine.evaluateDue()
    const woken = h.repo.tickets.get(ticket.id)!
    assert.equal(woken.ended, undefined, '人的消息把工单唤醒了')
    assert.ok(woken.assignments.length >= 2, '唤醒会新建一次派工，且不被仓储断言误杀')
    h.cleanup()
})

test('E5 人叫停的工单不会被机器消息重新唤醒（撤销授权不是暂停）', () => {
    const h = sqliteHarness()
    const ticket = accept(h)
    h.engine.stopTicket(ticket.id, '人叫停')
    h.engine.receive(alarm('trg-bot', '同一产线又超温'))
    h.engine.evaluateDue()
    assert.equal(h.repo.tickets.get(ticket.id)!.ended?.outcome, 'stopped')
    h.cleanup()
})

test('E6 老库升级：触发器在既有库上补建（构造即生效，不需要迁移脚本）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-ticket-old-'))
    const file = join(dir, 'old.db')
    // 造一个「第 7 步时代」的库：表都在，但没有守卫触发器
    new SqliteTicketRepositories(file).close()
    const raw = new DatabaseSync(file)
    raw.exec('DROP TRIGGER IF EXISTS trg_dasep_ticket_mandate_immutable')
    const before = (raw.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as Array<{ name?: string }>)
        .map((row) => row.name)
    assert.equal(before.includes('trg_dasep_ticket_mandate_immutable'), false, '前置：老库里确实没有它')
    raw.close()

    new SqliteTicketRepositories(file).close()
    const check = new DatabaseSync(file)
    const after = (check.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as Array<{ name?: string }>)
        .map((row) => row.name)
    check.close()
    assert.deepEqual(after, ['trg_dasep_ticket_mandate_immutable'])
    rmSync(dir, { recursive: true, force: true })
})
