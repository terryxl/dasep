/**
 * 工单执行器契约测试（第 4 步）：派工 → 员工会话 → 汇报 → 工单状态推进。
 *
 * 跑法：`node --experimental-strip-types --test tests/ticket-executor.test.ts`
 * （需先编模块后端：`cd dasep-modules/dasep-employee/backend && tsc -p tsconfig.json`）
 *
 * ## 为什么这层必须测
 *
 * 执行器漏接 = **能派工但永远不知道执行结果**：`assignmentStarted` 没人回、
 * `report` 没人调，工单永远停在「执行中」，看门狗只能靠超时猜。这个失效模式
 * 不报错、不告警，只是所有工单都卡住 —— 所以这里把每条回报路径都钉住：
 *
 *  - `start` 成功 → `engine.assignmentStarted`（工单从 queued 变 running）
 *  - 开会话失败 / 未指定员工 → `engine.report(failed)`（人能在看板上看到，不用猜）
 *  - 投递成功 / 失败 → `inputsDelivered` / `deliveryFailed`（失败必须显式，不能静默丢）
 *  - 回合结束 → `turnEnded`（空闲时刻，看门狗判据）
 *  - 显式汇报 → `report`（**唯一**能推进工单状态的入口）
 *
 * ## 刻意不测的
 *
 * 不测「从自由文本推断状态」。模型完全可能不输出汇报标记 —— 那条路径的正确行为
 * 恰恰是**什么都不做**（停在执行中等看门狗/人工），而不是猜一个 `ready` 把单收掉。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  Engine, MemoryRepositories, latestAssignment, ticketStage,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import type {
  Assessor, Candidate, DomainEvent, EngineForExecutor, OutboundMessage, Outbox, Policy, ReplyStatus,
  SourceScope, Ticket, Trigger,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import {
  TicketExecutor, TICKET_REPORT_MARKER, assignmentSessionKey, extractTicketReport,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-executor.js'
import type { TicketSessionPort } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-executor.js'
import { reportTurnToTicket } from '../dasep-modules/dasep-employee/backend/dist/ticket-executor-ports.js'

const EMPLOYEE = 'emp-7f3a'

// ---------------------------------------------------------------- 测试脚手架

interface Recorded {
  /** 打开过的会话（含首条派工提示词）。 */
  opened: { employeeId: string; sessionKey: string; prompt: string }[]
  /** 追加投递的内容。 */
  deliveries: { sessionId: string; text: string }[]
  /** 被叫停的会话。 */
  stopped: { sessionId: string; reason: string }[]
  events: DomainEvent[]
}

interface Fixture {
  engine: Engine
  repo: MemoryRepositories
  executor: TicketExecutor
  rec: Recorded
  tick: () => string
}

/**
 * 组装「真引擎 + 真执行器 + 假会话端口」。
 *
 * @param opts.owner 工单归属员工；`null` = 没指定（测 fail-closed）
 * @param opts.failOpen 开会话抛错；`failDeliver` = 会话拒绝受理追加
 */
function fixture(opts: { owner?: string | null; failOpen?: boolean; failDeliver?: boolean; slowOpen?: boolean } = {}): Fixture {
  const repo = new MemoryRepositories()
  const rec: Recorded = { opened: [], deliveries: [], stopped: [], events: [] }
  let n = 0
  const tick = () => new Date(Date.UTC(2026, 10, 1, 6, 0, n++)).toISOString()
  let sessionSeq = 0

  const sessions: TicketSessionPort = {
    async open(input) {
      if (opts.failOpen === true) throw new Error('DSH 会话服务未装配')
      // 模拟真实开会话的异步窗口（让「排队期间又来新 op」这条路径可测）
      if (opts.slowOpen === true) await new Promise((resolve) => setTimeout(resolve, 5))
      rec.opened.push({ ...input })
      return { sessionId: `dsh-session-${++sessionSeq}` }
    },
    async deliver(sessionId, text) {
      if (opts.failDeliver === true) return false
      rec.deliveries.push({ sessionId, text })
      return true
    },
    async stop(sessionId, reason) {
      rec.stopped.push({ sessionId, reason })
    },
  }

  // 引擎与执行器互相引用：执行器要回调引擎，引擎构造时又要执行器。用转发对象破环。
  const engineRef: { current?: Engine } = {}
  const callbacks: EngineForExecutor = {
    assignmentStarted: (ticketId, assignmentId) => engineRef.current!.assignmentStarted(ticketId, assignmentId),
    inputsDelivered: (ticketId, assignmentId, ids) => engineRef.current!.inputsDelivered(ticketId, assignmentId, ids),
    inputsRead: (ticketId, ids) => engineRef.current!.inputsRead(ticketId, ids),
    turnEnded: (ticketId, assignmentId) => engineRef.current!.turnEnded(ticketId, assignmentId),
    deliveryFailed: (ticketId, assignmentId, error) => engineRef.current!.deliveryFailed(ticketId, assignmentId, error),
    assignmentInterrupted: (ticketId, assignmentId) => engineRef.current!.assignmentInterrupted(ticketId, assignmentId),
    report: (ticketId, report) => engineRef.current!.report(ticketId, report),
    markUnrelated: (ticketId, thread, reason) => engineRef.current!.markUnrelated(ticketId, thread, reason),
    handback: (ticketId, triggerId, reason) => engineRef.current!.handback(ticketId, triggerId, reason),
    followForContext: (ticketId, thread) => engineRef.current!.followForContext(ticketId, thread),
    reply: ((ticketId: string, ...rest: unknown[]) => (engineRef.current as unknown as {
      reply: (id: string, ...args: unknown[]) => unknown
    }).reply(ticketId, ...rest)) as EngineForExecutor['reply'],
  }

  const owner = opts.owner === undefined ? EMPLOYEE : opts.owner
  const executor = new TicketExecutor({
    engine: callbacks,
    sessions,
    workerOf: () => (owner === null ? undefined : owner),
    // 领域层的 TicketInput 只存 triggerId，原文回查（生产由 repo.triggers 提供）
    triggerText: (triggerId: string) => repo.triggers.get(triggerId)?.text,
  })

  const policy = makePolicy()
  const scope: SourceScope = { scope: () => ({ listened: true, observed: false }) }
  const assessor: Assessor = { request: (_candidate: Candidate) => {} }
  const statuses = new Map<string, ReplyStatus>()
  const sent: OutboundMessage[] = []
  const outbox: Outbox = {
    send(message) { if (!statuses.has(message.id)) { statuses.set(message.id, 'pending'); sent.push(message) } },
    status: (id) => statuses.get(id),
    withdraw(id) { if (statuses.get(id) === 'pending') statuses.set(id, 'dropped') },
  }

  const engine = new Engine({
    repo, policy: () => policy, scope, assessor, executor, outbox, now: tick,
    emit: (event) => { rec.events.push(event) },
  })
  engineRef.current = engine

  return { engine, repo, executor, rec, tick }
}

function makePolicy(): Policy {
  return {
    version: 'policy-v1',
    paused: false,
    gate(trigger) {
      if (trigger.human && trigger.addressed) {
        return { admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: trigger.addressed } }
      }
      return { admissible: true, strength: 'inferred', basis: { via: 'admission', cell: 'listedUnaddressed' } }
    },
    revalidate: () => true,
    admitsInferred: (rules) => rules.length > 0,
    evalTimeoutMs: 60_000,
  }
}

function mesAlarm(id: string, text: string): Trigger {
  return {
    id,
    source: 'mes',
    threads: [{ source: 'mes', id: 'line3-temperature' }],
    actor: { source: 'mes', id: 'plc-gateway' },
    human: false,
    at: '2026-11-01T06:00:00.000Z',
    text,
    meta: {},
  }
}

function humanFollowup(id: string, text: string): Trigger {
  return {
    id,
    source: 'mes',
    threads: [{ source: 'mes', id: 'line3-temperature' }],
    actor: { source: 'im', id: 'user-0001' },
    human: true,
    addressed: 'mention',
    at: '2026-11-01T06:30:00.000Z',
    text,
    channel: { source: 'im', thread: 'line3-temperature', address: { chat: 'group-ops' } },
    meta: {},
  }
}

/** 收事件 → 评估 → 接单（引擎会自动让执行器 start），并等执行队列排空。 */
async function acceptOne(h: Fixture, trigger: Trigger = mesAlarm('trg-9001', '产线3 温度 92℃')): Promise<Ticket> {
  h.engine.receive(trigger)
  h.engine.evaluateDue()
  const decision = h.engine.decide(trigger.id, {
    kind: 'accept', title: '产线3 温度超限处置', scope: '产线运维', reason: 'alarmMatched', rules: ['mes-alarm'],
  })
  await h.executor.settle()
  return h.repo.tickets.get(decision.ticketId!)!
}

// ---------------------------------------------------------------- 1. 派工 → 会话

test('派工：开会话并投首条提示词，工单从 queued 变 running', async () => {
  const h = fixture()
  const ticket = await acceptOne(h)

  assert.equal(h.rec.opened.length, 1, '一张工单一次派工只该开一个会话')
  const opened = h.rec.opened[0]!
  assert.equal(opened.employeeId, EMPLOYEE, '派给工单指定的员工')
  assert.equal(opened.sessionKey, assignmentSessionKey(ticket, latestAssignment(ticket)!), '会话键与派工一一对应')
  assert.match(opened.prompt, new RegExp(ticket.id), '提示词必须带工单号（回报的锚点）')
  assert.match(opened.prompt, /产线3 温度超限处置/)
  assert.equal(opened.prompt.includes(TICKET_REPORT_MARKER), true, '提示词必须写明汇报协议，否则员工不会回报')

  const live = h.repo.tickets.get(ticket.id)!
  assert.deepEqual(ticketStage(live), { stage: 'working' }, '开完会话即「执行中」（working 无 action = 真在跑）')
  assert.equal(latestAssignment(live)!.state, 'running')
  assert.equal(latestAssignment(live)!.startedAt !== undefined, true, 'startedAt 由 assignmentStarted 落')
})

test('会话键：同一工单多次派工用 <ticket>-a<seq>，递增且不冲突', () => {
  const fakeTicket = { id: 'abc123', assignments: [{ id: 'x' }, { id: 'y' }] } as unknown as Ticket
  assert.equal(assignmentSessionKey(fakeTicket, { id: 'x' }), 'abc123-a1')
  assert.equal(assignmentSessionKey(fakeTicket, { id: 'y' }), 'abc123-a2')
  // DSH 员工任务会话键只接受 [\w-]{1,64}
  assert.match('abc123-a2', /^[\w-]{1,64}$/)
})

test('未指定执行员工 → 不开会话，工单记 failed 报告（fail-closed，绝不随便挑人）', async () => {
  const h = fixture({ owner: null })
  const ticket = await acceptOne(h)

  assert.equal(h.rec.opened.length, 0, '没指定员工就不该开会话')
  const live = h.repo.tickets.get(ticket.id)!
  const report = latestAssignment(live)!.report
  assert.equal(report?.state, 'failed')
  assert.match(report?.summary ?? '', /未指定执行员工/)
  assert.equal(ticketStage(live).stage, 'person', '等人补指派')
})

test('开会话失败 → 记 failed 报告，不静默卡住', async () => {
  const h = fixture({ failOpen: true })
  const ticket = await acceptOne(h)

  const report = latestAssignment(h.repo.tickets.get(ticket.id)!)!.report
  assert.equal(report?.state, 'failed')
  assert.match(report?.summary ?? '', /会话打开失败/)
})

// ---------------------------------------------------------------- 2. 投递

test('人的追问：投进正在跑的会话，工单上 undelivered 清空', async () => {
  const h = fixture()
  const ticket = await acceptOne(h)
  const sessionId = h.executor.sessionOf(latestAssignment(ticket)!.id)!

  h.engine.receive(humanFollowup('trg-9002', '备件在 2 号库，可以直接去拿'))
  await h.executor.settle()

  assert.equal(h.rec.deliveries.length, 1, '追问要投给正在跑的派工')
  assert.equal(h.rec.deliveries[0]!.sessionId, sessionId)
  assert.match(h.rec.deliveries[0]!.text, /备件在 2 号库/, '投递正文必须带上追问内容')
  assert.match(h.rec.deliveries[0]!.text, new RegExp(TICKET_REPORT_MARKER.replace(/[[\]]/g, '\\$&')),
    '追加投递也要再提一次汇报协议')

  const live = h.repo.tickets.get(ticket.id)!
  assert.deepEqual(live.undelivered, [], '投递成功必须清 undelivered，否则会被反复投')
  assert.equal(latestAssignment(live)!.deliveredAt !== undefined, true)
})

test('会话拒绝受理追加 → 工单上留投递失败（不静默丢消息）', async () => {
  const h = fixture({ failDeliver: true })
  const ticket = await acceptOne(h)

  h.engine.receive(humanFollowup('trg-9003', '顺便看下冷却泵'))
  await h.executor.settle()

  const live = h.repo.tickets.get(ticket.id)!
  assert.equal(live.delivery?.error !== undefined, true, '投递失败要落在工单上')
  assert.notDeepEqual(live.undelivered, [], '没投成功的输入必须还留在 undelivered')
})

test('同一条输入不会被重复投递（引擎重复回调 deliver 也安全）', async () => {
  const h = fixture()
  const ticket = await acceptOne(h)
  const assignment = latestAssignment(ticket)!

  h.engine.receive(humanFollowup('trg-9004', '再看一眼压力表'))
  await h.executor.settle()
  // 引擎再回调一次 deliver（例如别的路径又触发了一次）
  h.executor.deliver(h.repo.tickets.get(ticket.id)!, assignment)
  await h.executor.settle()

  assert.equal(h.rec.deliveries.length, 1, '同一 input 只投一次')
})

test('开会话期间又有新 op 入队：仍按 start → deliver 顺序执行，不丢不抢', async () => {
  const h = fixture({ slowOpen: true })
  h.engine.receive(mesAlarm('trg-9005', '产线3 温度 92℃'))
  h.engine.evaluateDue()
  const decision = h.engine.decide('trg-9005', {
    kind: 'accept', title: '产线3 温度超限处置', scope: '产线运维', reason: 'alarmMatched', rules: ['mes-alarm'],
  })
  const ticket = h.repo.tickets.get(decision.ticketId!)!
  const assignment = latestAssignment(ticket)!

  // 会话还在开（slowOpen 的 5ms 窗口里），再塞两条 op 进去
  h.executor.deliver(ticket, assignment)
  h.executor.start(ticket, assignment)
  await h.executor.settle()

  assert.equal(h.rec.opened.length, 1, '重复 start 必须幂等：一张派工只开一个会话')
  const live = h.repo.tickets.get(ticket.id)!
  assert.equal(latestAssignment(live)!.state, 'running', 'start 必须真的跑完，不能因为后来的 op 被打断')
})

test('重复 start 同一派工 → 只开一次会话（幂等，不会重复派活给同一个员工）', async () => {
  const h = fixture()
  const ticket = await acceptOne(h)
  const assignment = latestAssignment(ticket)!

  h.executor.start(h.repo.tickets.get(ticket.id)!, assignment)
  await h.executor.settle()

  assert.equal(h.rec.opened.length, 1)
})

test('会话开始跑一轮 → 已投递的 inputs 记为已读', async () => {
  const h = fixture()
  const ticket = await acceptOne(h)
  const assignment = latestAssignment(ticket)!
  const sessionId = h.executor.sessionOf(assignment.id)!

  h.engine.receive(humanFollowup('trg-9006', '顺便看下冷却泵'))
  await h.executor.settle()
  const delivered = h.repo.tickets.get(ticket.id)!
  const inputIds = delivered.inputs.filter((input) => input.kind === 'trigger').map((input) => input.id)
  assert.equal(inputIds.length > 0, true)

  h.executor.inputsRead(sessionId, inputIds)

  const live = h.repo.tickets.get(ticket.id)!
  for (const id of inputIds) {
    const input = live.inputs.find((item) => item.id === id)!
    assert.equal(input.kind === 'trigger' && typeof input.readAt === 'string', true, '被会话读入的输入要落 readAt')
  }
})

// ---------------------------------------------------------------- 3. 汇报

test('员工汇报 ready → 工单收尾（无验收话题时直接 completed）', async () => {
  const h = fixture()
  const ticket = await acceptOne(h)
  const assignment = latestAssignment(ticket)!
  const sessionId = h.executor.sessionOf(assignment.id)!

  const out = reportTurnToTicket(h.executor, sessionId,
    '已更换冷却泵并复测，温度回到 78℃\n[TICKET_REPORT]{"state":"ready","summary":"已更换冷却泵并复测，温度回到 78℃"}')

  assert.equal(out.reported, true, '汇报必须被引擎接受')
  assert.equal(out.text.includes(TICKET_REPORT_MARKER), false, '可见正文里不该露出原始 JSON 标记')

  const live = h.repo.tickets.get(ticket.id)!
  assert.equal(live.ended?.outcome, 'completed')
  assert.equal(live.ended?.by, 'executor')
  assert.equal(latestAssignment(live)!.report?.state, 'ready')
})

test('员工汇报 blocked + question → 等人工回答，状态是「等人」', async () => {
  const h = fixture()
  const ticket = await acceptOne(h)
  const sessionId = h.executor.sessionOf(latestAssignment(ticket)!.id)!

  reportTurnToTicket(h.executor, sessionId,
    '[TICKET_REPORT]{"state":"blocked","summary":"备件库存为 0","question":"是否走紧急采购？"}')

  const live = h.repo.tickets.get(ticket.id)!
  assert.equal(live.attention?.question, '是否走紧急采购？')
  assert.deepEqual(ticketStage(live), { stage: 'person', action: 'answer' })
})

test('回合结束但没有汇报标记 → 什么都不推断，工单仍「执行中」', async () => {
  const h = fixture()
  const ticket = await acceptOne(h)
  const sessionId = h.executor.sessionOf(latestAssignment(ticket)!.id)!

  const out = reportTurnToTicket(h.executor, sessionId, '我看了一下，还在查日志。')

  assert.equal(out.reported, false)
  const live = h.repo.tickets.get(ticket.id)!
  assert.equal(live.ended, undefined, '绝不能从自由文本推断收尾')
  assert.equal(latestAssignment(live)!.report, undefined, '没有合法标记就不该产生报告')
  assert.equal(latestAssignment(live)!.idleAt !== undefined, true, '但回合结束要记下来，看门狗靠它判卡死')
  assert.deepEqual(ticketStage(live), { stage: 'working' })
})

test('汇报状态非法（模型编了个 done）→ 整条丢弃', () => {
  const parsed = extractTicketReport('干完了 [TICKET_REPORT]{"state":"done","summary":"完事"}')
  assert.equal(parsed.report, undefined)
})

test('ready 带 question → 丢弃（引擎会抛 questionWithResult，与其抛不如不认）', () => {
  const parsed = extractTicketReport('[TICKET_REPORT]{"state":"ready","summary":"好了","question":"还要吗？"}')
  assert.equal(parsed.report, undefined)
})

test('summary 为空 → 丢弃（没内容的汇报等于没汇报）', () => {
  assert.equal(extractTicketReport('[TICKET_REPORT]{"state":"ready","summary":"  "}').report, undefined)
})

test('多条标记取最后一条合法汇报（员工先写草稿又改了主意）', () => {
  const text = '[TICKET_REPORT]{"state":"progress","summary":"先看看"}\n'
    + '再看一眼\n[TICKET_REPORT]{"state":"ready","summary":"已修好"}'
  const parsed = extractTicketReport(text)
  assert.equal(parsed.report?.state, 'ready')
  assert.equal(parsed.report?.summary, '已修好')
  assert.equal(parsed.text.includes(TICKET_REPORT_MARKER), false)
})

// ---------------------------------------------------------------- 4. 叫停与重试

test('重试：叫停旧派工的会话，新派工开新会话', async () => {
  const h = fixture()
  const ticket = await acceptOne(h)
  const firstAssignment = latestAssignment(ticket)!
  const firstSession = h.executor.sessionOf(firstAssignment.id)!
  const sessionId = firstSession

  // 先报 blocked（人才能重试；ready 会收尾）
  reportTurnToTicket(h.executor, sessionId, '[TICKET_REPORT]{"state":"blocked","summary":"卡住了"}')
  h.engine.retryTicket(ticket.id)
  await h.executor.settle()

  assert.equal(h.rec.stopped.length, 1, '重试必须叫停旧会话的那一轮')
  assert.equal(h.rec.stopped[0]!.sessionId, firstSession)
  assert.equal(h.rec.stopped[0]!.reason, 'retried')
  assert.equal(h.rec.opened.length, 2, '重试是新派工 → 新会话')
  assert.notEqual(h.rec.opened[1]!.sessionKey, h.rec.opened[0]!.sessionKey)
  assert.equal(h.executor.sessionOf(firstAssignment.id), undefined, '旧派工的会话映射要摘掉')

  const live = h.repo.tickets.get(ticket.id)!
  assert.equal(live.assignments.length, 2)
  assert.equal(latestAssignment(live)!.state, 'running', '新派工已开跑')
})

test('工单结束后到达的汇报被拒（不抛到调用方，只是不生效）', async () => {
  const h = fixture()
  const ticket = await acceptOne(h)
  const sessionId = h.executor.sessionOf(latestAssignment(ticket)!.id)!

  assert.equal(h.executor.submitReport(sessionId, { state: 'ready', summary: 'done' }), true)
  // 工单已结束；再来一条应当被引擎拒（ticketEnded），执行器吞掉并返回 false
  assert.equal(h.executor.submitReport(sessionId, { state: 'progress', summary: '还有一点' }), false)
})
