/**
 * ticket-core 契约测试：用 DASEP 业务语境验证吸附自 dsh-superagent-prototype 的领域模型。
 *
 * 跑法：`node --experimental-strip-types --test tests/ticket-core.test.ts`
 * （需先编模块后端：`cd dasep-modules/dasep-employee/backend && tsc -p tsconfig.json`）
 *
 * ## 两层验证
 * 1. **模型层**：这套领域模型放进 DASEP 的业务里说不说得通 —— MES 告警、人工派单、
 *    追问回流、停机恢复、待人验收。
 * 2. **持久化层**：同一套用例对 `MemoryRepositories` 与 `SqliteTicketRepositories` **各跑一遍**。
 *    仓储最容易错在序列化往返（undefined / null / JSON 丢失），只有对拍才能抓到。
 *
 * ## 覆盖重点
 *   1. MES 告警（bot，非人）→ 自动接单 → 工单带不可变 Mandate 快照；
 *   2. Report 属于 Assignment 而非 Ticket —— 一工单多次派工 = 多个独立 Report（最易建模错的一处）；
 *   3. 人的后续消息回流：fan-out 到已有工单、**不再新建 Eval**、且**不改变 Mandate**（安全契约）；
 *   4. 领域不变量在应用层（ended 工单拒绝 report / note / bind），DB 外键兜不住；
 *   5. ticketStage 的状态聚合口径（前端状态真源，禁止自己写分支）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Engine, MemoryRepositories, UserError, canRetry, latestAssignment, liveTicket, ticketStage,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import type {
  Assessor, Assignment, Candidate, DomainEvent, Executor, OutboundMessage, Outbox, Policy, Repositories,
  ReplyStatus, SourceScope, ThreadRef, Ticket, Trigger,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import { SqliteTicketRepositories } from '../dasep-modules/dasep-employee/backend/dist/db/ticket-sql-repo.js'

// ---------- 测试替身：DASEP 侧要实现的六个 port ----------

const ENABLED_RULES = new Set(['mes-alarm', 'customer-ticket'])

/** 权限矩阵的替身：告警（bot）只能得出 inferred；人明确指派才是 explicit。 */
function makePolicy(opts: { paused?: boolean; version?: string } = {}): Policy {
  return {
    version: opts.version ?? 'policy-v1',
    paused: opts.paused ?? false,
    gate(trigger) {
      // 人在群里点名 → explicit；系统告警 → inferred（走 admission 表）
      if (trigger.human && trigger.addressed) {
        return { admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: trigger.addressed } }
      }
      return { admissible: true, strength: 'inferred', basis: { via: 'admission', cell: 'listedUnaddressed' } }
    },
    revalidate: () => true,
    // 只有「规则命中且规则已启用」才允许 inferred 被接单（对应 acceptMode=auto 的语义）
    admitsInferred: (rules) => rules.length > 0 && rules.every((rule) => ENABLED_RULES.has(rule)),
    evalTimeoutMs: 60_000,
  }
}

interface Harness {
  engine: Engine
  repo: Repositories
  /** Executor 收到的派工/投递/停止，按调用顺序。 */
  started: { ticketId: string; assignmentId: string; seq: number }[]
  delivered: { ticketId: string; assignmentId: string }[]
  stopped: { ticketId: string; assignmentId: string; reason: string }[]
  /** Assessor 被要求评估的候选（= 真的开了一轮 LLM 判断）。 */
  requested: Candidate[]
  sent: OutboundMessage[]
  events: DomainEvent[]
  tick: () => string
}

/**
 * `startAt`：时钟起点（秒偏移）。跨 harness 的场景（如「重启后接着跑」）必须让后者晚于前者 ——
 * 领域层大量依赖时间先后（`input.at > report.at` 判断人是否已跟进），时钟倒退会造出假失败。
 */
function harness(repo: Repositories, startAt = 0): Harness {
  const policy = makePolicy()
  // 单调递增时钟：不依赖真实时间，避免同毫秒比较失效
  let n = startAt
  const tick = () => new Date(Date.UTC(2026, 10, 1, 6, 0, n++)).toISOString()

  const started: Harness['started'] = []
  const delivered: Harness['delivered'] = []
  const stopped: Harness['stopped'] = []
  const requested: Candidate[] = []
  const sent: OutboundMessage[] = []
  const events: DomainEvent[] = []
  const statuses = new Map<string, ReplyStatus>()

  const scope: SourceScope = { scope: () => ({ listened: true, observed: false }) }
  const assessor: Assessor = { request: (candidate) => { requested.push(candidate) } }
  const executor: Executor = {
    start(ticket: Ticket, assignment: Assignment) {
      started.push({ ticketId: ticket.id, assignmentId: assignment.id, seq: ticket.assignments.length })
    },
    deliver(ticket: Ticket, assignment: Assignment) {
      delivered.push({ ticketId: ticket.id, assignmentId: assignment.id })
    },
    stop(ticket: Ticket, assignment: Assignment, reason: string) {
      stopped.push({ ticketId: ticket.id, assignmentId: assignment.id, reason })
    },
  }
  const outbox: Outbox = {
    send(message) { if (!statuses.has(message.id)) { statuses.set(message.id, 'pending'); sent.push(message) } },
    status: (id) => statuses.get(id),
    withdraw(id) { if (statuses.get(id) === 'pending') statuses.set(id, 'dropped') },
  }

  const engine = new Engine({ repo, policy: () => policy, scope, assessor, executor, outbox, now: tick, emit: (e) => { events.push(e) } })
  return { engine, repo, started, delivered, stopped, requested, sent, events, tick }
}

/** 一条 MES 产线告警：系统发出（非人），落在「产线3-温度超限」这个话题上。 */
function mesAlarm(id: string, text: string): Trigger {
  return {
    id,
    source: 'mes',
    threads: [{ source: 'mes', id: 'line3-temperature' }],
    actor: { source: 'mes', id: 'plc-gateway' },
    human: false,
    at: '2026-11-01T06:00:00.000Z',
    text,
    meta: { line: 'line3', sensor: 'temp-01' },
  }
}

/** 人在同一个话题里追加一句（点名数字员工）。 */
function humanFollowup(id: string, text: string, opts: { addressed?: 'mention' | 'direct' } = {}): Trigger {
  return {
    id,
    source: 'mes',
    threads: [{ source: 'mes', id: 'line3-temperature' }],
    actor: { source: 'im', id: 'user-0001' },
    human: true,
    addressed: opts.addressed ?? 'mention',
    at: '2026-11-01T06:10:00.000Z',
    text,
    channel: { source: 'im', thread: 'line3-temperature', address: { chat: 'group-ops' } },
    meta: {},
  }
}

/** 跑完「收事件 → 到期评估 → 接单」，返回新工单。`autostart: false` 留着观察「排队中」这一态。 */
function acceptOne(h: Harness, trigger: Trigger, opts: { rules?: string[]; autostart?: boolean } = {}): Ticket {
  const { rules = ['mes-alarm'], autostart = true } = opts
  assert.equal(h.engine.receive(trigger), 'stored')
  h.engine.evaluateDue()
  const decision = h.engine.decide(trigger.id, {
    kind: 'accept', title: '产线3 温度超限处置', scope: '产线运维', reason: 'alarmMatched', rules,
  })
  const ticket = h.repo.tickets.get(decision.ticketId!)!
  if (autostart) h.engine.assignmentStarted(ticket.id, latestAssignment(ticket)!.id)
  return h.repo.tickets.get(ticket.id)!
}

// ---------- 用例集：对每个后端各跑一遍 ----------

const CASES: Record<string, (h: Harness) => void> = {
  // ---------- 1. 全链路：告警 → 工单，Mandate 是不可变快照 ----------

  'MES 告警自动接单：工单带不可变 Mandate 快照（strength + policyVersion + basis）': (h) => {
    // 同一条告警重复投递必须幂等（Source 可能重试 webhook）
    assert.equal(h.engine.receive(mesAlarm('trg-8821', '产线3 温度 92℃，超上限 85℃')), 'stored')
    assert.equal(h.engine.receive(mesAlarm('trg-8821', '产线3 温度 92℃，超上限 85℃')), 'duplicate')

    h.engine.evaluateDue()
    assert.equal(h.requested.length, 1, '到期后应当且只应当发起一次评估')
    assert.equal(h.requested[0]!.triggers.length, 1)
    assert.equal(h.requested[0]!.strength, 'inferred', '系统告警不是人明确要求，只能是 inferred')

    const decision = h.engine.decide('trg-8821', {
      kind: 'accept', title: '产线3 温度超限处置', scope: '产线运维', reason: 'alarmMatched', rules: ['mes-alarm'],
    })
    assert.equal(decision.kind, 'accept')

    const ticket = h.repo.tickets.get(decision.ticketId!)!
    assert.equal(ticket.mandate.strength, 'inferred')
    assert.equal(ticket.mandate.policyVersion, 'policy-v1', '授权必须钉住当时的策略版本，否则事后无法追溯')
    // basis 还要钉住「凭什么接这一单」——命中的规则一并入账，事后可审计
    assert.deepEqual(ticket.mandate.basis, { via: 'admission', cell: 'listedUnaddressed', rules: ['mes-alarm'] })
    assert.equal(ticket.mandate.actor.id, 'plc-gateway')
    assert.deepEqual(ticket.origin, { triggerId: 'trg-8821', triggerIds: ['trg-8821'] })

    // 建单即派工：执行器被要求启动，工单处于「排队中」
    assert.equal(h.started.length, 1)
    assert.equal(ticketStage(h.repo.tickets.get(ticket.id)!).stage, 'working')
    assert.deepEqual(ticketStage(h.repo.tickets.get(ticket.id)!), { stage: 'working', action: 'queued' })

    // ended 前工单是 live；Mandate 在工单对象上只读，Engine 没有提供改写它的方法（结构上保证不可变）
    assert.equal(liveTicket(ticket), true)
  },

  'inferred 候选没有命中已启用规则时拒绝接单（否则等于绕过准入）': (h) => {
    h.engine.receive(mesAlarm('trg-8822', '未知类型告警'))
    h.engine.evaluateDue()
    assert.throws(
      () => h.engine.decide('trg-8822', { kind: 'accept', title: 'x', scope: 'y', reason: 'z', rules: ['未启用的规则'] }),
      (error: unknown) => error instanceof UserError && error.code === 'notExplicit',
    )
  },

  // ---------- 2. Report 属于 Assignment：一次派工一份报告 ----------

  '一个工单可多次派工，每次派工带自己的 Report（Report 不是工单字段）': (h) => {
    const created = acceptOne(h, mesAlarm('trg-8830', '产线3 温度超限'))
    const first = latestAssignment(created)!
    h.engine.assignmentStarted(created.id, first.id)

    // 第一次派工：progress → blocked（要人介入）
    h.engine.report(created.id, { state: 'progress', summary: '已定位到冷却泵 3 号，正在核对备件' })
    let ticket = h.repo.tickets.get(created.id)!
    assert.equal(ticketStage(ticket).stage, 'working')

    h.engine.report(created.id, { state: 'blocked', summary: '备件库存为 0，需要采购确认', question: '是否走紧急采购？' })
    ticket = h.repo.tickets.get(created.id)!
    // 挂了且带了开放问题 → 语义是「等人回答」，比笼统的「被卡住」精确一级
    assert.deepEqual(ticketStage(ticket), { stage: 'person', action: 'answer' })
    assert.equal(ticket.attention?.question, '是否走紧急采购？')
    assert.equal(canRetry(ticket), true, 'blocked 且无人跟进 → 允许重试')

    // 问题撤下后落回 blocked 语义
    h.engine.report(created.id, { state: 'blocked', summary: '仍需采购确认', question: null })
    ticket = h.repo.tickets.get(created.id)!
    assert.deepEqual(ticketStage(ticket), { stage: 'person', action: 'blocked' })
    assert.equal(ticket.attention, undefined)

    // 重试 = 新建一次派工，旧派工保留自己的报告（这是「一工单多报告」的证据）
    const retried = h.engine.retryTicket(created.id)
    assert.equal(retried.assignments.length, 2)
    assert.equal(h.stopped.length, 1, '重试要先停掉旧派工')
    assert.equal(h.stopped[0]!.reason, 'retried')
    assert.equal(h.started.length, 2)
    assert.equal(retried.assignments[0]!.report?.state, 'blocked', '旧派工的报告不能被新派工覆盖')
    assert.equal(retried.assignments[1]!.report, undefined)

    // 新派工跑完：ready
    h.engine.assignmentStarted(retried.id, retried.assignments[1]!.id)
    h.engine.report(retried.id, { state: 'ready', summary: '已更换冷却泵并复测，温度回到 78℃' })
    ticket = h.repo.tickets.get(retried.id)!
    // ⚠️ 没 follows 任何外部事项时，ready 即收尾 —— 「待人验收」不能用 ready 表达，见下一个用例
    assert.deepEqual(ticketStage(ticket), { stage: 'ended' })
    assert.equal(ticket.ended?.outcome, 'completed')
    assert.equal(canRetry(ticket), false, '已收尾的工单不该给「重试」')
  },

  // ---------- 2b. 企业「待人验收」：靠绑验收话题，不是靠 ready ----------

  '「待人验收」通过绑定验收话题实现，验收关闭后工单才收尾': (h) => {
    const created = acceptOne(h, mesAlarm('trg-8835', '产线3 温度超限'))
    h.engine.assignmentStarted(created.id, latestAssignment(created)!.id)

    // DASEP 侧可以是一个审批单 / 设备科确认单，本质是一个「会关闭的话题」
    const inspection: ThreadRef = { source: 'dasep', id: 'inspection-771' }
    h.engine.bindThread(created.id, inspection, false)

    h.engine.report(created.id, { state: 'ready', summary: '维修完成，等待设备科验收' })
    let ticket = h.repo.tickets.get(created.id)!
    assert.deepEqual(ticketStage(ticket), { stage: 'person', action: 'review' }, '验收话题未关闭 → ready 停在待人验收')
    assert.equal(liveTicket(ticket), true, '有待关闭的验收项时不得自动收尾')

    // 验收通过（话题关闭）→ 工单随之收尾，不需要再发一次报告
    h.engine.threadClosed(inspection, 'merged', '2026-11-01T09:00:00.000Z')
    ticket = h.repo.tickets.get(created.id)!
    assert.equal(liveTicket(ticket), false)
    assert.equal(ticket.ended?.outcome, 'merged')
    assert.equal(ticket.ended?.by, 'executor')
  },

  // ---------- 3. 人的后续消息：回流不新建 Eval，且不提权 ----------

  '人后续追问回流到已有工单：不新建 Eval、不改变 Mandate': (h) => {
    const created = acceptOne(h, mesAlarm('trg-8840', '产线3 温度超限'))
    const mandateBefore = structuredClone(created.mandate)
    const evalsBefore = h.requested.length
    const startedBefore = h.started.length

    const followup = humanFollowup('trg-8841', '@运维助手 备件到了，继续')
    assert.equal(h.engine.receive(followup), 'stored')

    const disposition = h.repo.triggers.disposition('trg-8841')!
    assert.deepEqual(disposition.fanout, [created.id], '后续消息要派给正在处理该话题的工单')

    h.engine.evaluateDue()
    assert.equal(h.requested.length, evalsBefore, '已被工单认领的消息不得再走一轮评估（否则重复理解、重复建单）')

    const ticket = h.repo.tickets.get(created.id)!
    const humanInputs = ticket.inputs.filter((input) => input.kind === 'trigger' && input.human)
    assert.equal(humanInputs.length, 1, '人的消息要作为工单输入落下来')
    assert.equal(ticket.inputs.some((input) => input.kind === 'trigger' && input.triggerId === 'trg-8841'), true)

    // 安全契约：回流消息不产生新授权，工单的 Mandate 一字不动
    assert.deepEqual(ticket.mandate, mandateBefore, 'Subscription 回流禁止提升/改写 Mandate')
    assert.equal(h.started.length, startedBefore, '回流只投递给在跑的派工，不新开派工')

    // 投递走 Executor.deliver（worker 正在跑）
    assert.equal(h.delivered.at(-1)?.ticketId, created.id)
  },

  // ---------- 4. 领域不变量：DB 兜不住，必须在应用层 ----------

  'ended 工单拒绝新建派工 / 补记 / 绑定新话题（应用层不变量）': (h) => {
    const created = acceptOne(h, mesAlarm('trg-8850', '产线3 温度超限'))

    h.engine.stopTicket(created.id, '人工判定误报')
    const ended = h.repo.tickets.get(created.id)!
    assert.equal(ended.ended?.by, 'human')
    assert.equal(ended.ended?.outcome, 'stopped')
    assert.equal(liveTicket(ended), false)
    assert.deepEqual(ticketStage(ended), { stage: 'ended' })

    const endedTicket = (error: unknown) => error instanceof UserError && error.code === 'ticketEnded'
    assert.throws(() => h.engine.report(created.id, { state: 'progress', summary: '迟到的上报' }), endedTicket)
    assert.throws(() => h.engine.note(created.id, '迟到的备注'), endedTicket)
    assert.throws(() => h.engine.bindThread(created.id, { source: 'mes', id: 'other-thread' }, false), endedTicket)
    assert.throws(() => h.engine.followForContext(created.id, { source: 'mes', id: 'other-thread' }), endedTicket)
  },

  '人停掉的工单不再被机器事件唤醒（Mandate 已撤回）': (h) => {
    const created = acceptOne(h, mesAlarm('trg-8860', '产线3 温度超限'))
    h.engine.stopTicket(created.id, '误报')

    // 同话题又来一条机器告警：不能把已停工的工单拉起来
    h.engine.receive(mesAlarm('trg-8861', '产线3 温度再次超限'))
    const ticket = h.repo.tickets.get(created.id)!
    assert.equal(ticket.inputs.length, created.inputs.length, '人停掉的工单不再接受新输入')
    assert.equal(liveTicket(ticket), false)
  },

  // ---------- 5. ticketStage：前端唯一状态真源 ----------

  'ticketStage 覆盖全阶段，前端不要自己写状态分支': (h) => {
    const created = acceptOne(h, mesAlarm('trg-8870', '产线3 温度超限'), { autostart: false })
    const assignment = latestAssignment(created)!

    // 未启动 → 排队
    assert.deepEqual(ticketStage(created), { stage: 'working', action: 'queued' })
    h.engine.assignmentStarted(created.id, assignment.id)

    // waiting：等下一次触发（worker 空闲挂起）
    h.engine.report(created.id, { state: 'waiting', summary: '等下一次温控采样' })
    assert.deepEqual(ticketStage(h.repo.tickets.get(created.id)!), { stage: 'idle' })

    // failed：要人处理
    h.engine.report(created.id, { state: 'failed', summary: 'PLC 网关失联' })
    assert.deepEqual(ticketStage(h.repo.tickets.get(created.id)!), { stage: 'person', action: 'failed' })

    // 人回一句 → 工单重新回到执行侧（不再是挂起待人）
    h.engine.receive(humanFollowup('trg-8871', '@运维助手 网关已重启'))
    assert.equal(ticketStage(h.repo.tickets.get(created.id)!).stage, 'working')

    // dropped：worker 判定无事可做 → 工单结束
    h.engine.report(created.id, { state: 'dropped', summary: '传感器已恢复，无需处置' })
    const closed = h.repo.tickets.get(created.id)!
    assert.equal(liveTicket(closed), false)
    assert.deepEqual(ticketStage(closed), { stage: 'ended' })
    assert.equal(closed.ended?.by, 'executor')
    assert.equal(closed.ended?.outcome, 'dropped')
  },

  // ---------- 6. 人工派单（人明确要求）走 explicit ----------

  '人明确指派的任务是 explicit 授权，不依赖规则启用': (h) => {
    const trigger: Trigger = {
      id: 'trg-8880',
      source: 'im',
      threads: [{ source: 'im', id: 'group-ops' }],
      actor: { source: 'im', id: 'user-0001' },
      human: true,
      addressed: 'mention',
      at: '2026-11-01T06:20:00.000Z',
      text: '@运维助手 帮我看下 3 号线最近的温度异常',
      channel: { source: 'im', thread: 'group-ops', address: { chat: 'group-ops' } },
      meta: {},
    }
    h.engine.receive(trigger)
    h.engine.evaluateDue()
    assert.equal(h.requested.at(-1)?.strength, 'explicit')

    // 不给 rules 也允许接单（explicit 不受 admitsInferred 约束）
    const decision = h.engine.decide('trg-8880', { kind: 'accept', title: '排查 3 号线温度异常', scope: '产线运维', reason: 'humanRequest' })
    const ticket = h.repo.tickets.get(decision.ticketId!)!
    assert.equal(ticket.mandate.strength, 'explicit')
    assert.deepEqual(ticket.mandate.basis, { via: 'addressed', addressed: 'mention' })
    assert.equal(ticket.channels.length, 1, '工单要记住来源渠道，答复才发得回去')
  },

  'canRetry 只在「挂了且没人管」或「投递失败」时为真': (h) => {
    const created = acceptOne(h, mesAlarm('trg-8890', '产线3 温度超限'))
    h.engine.assignmentStarted(created.id, latestAssignment(created)!.id)
    assert.equal(canRetry(h.repo.tickets.get(created.id)!), false, '正常跑着不该出现重试')

    h.engine.deliveryFailed(created.id, latestAssignment(created)!.id, 'worker session 已退出')
    assert.equal(canRetry(h.repo.tickets.get(created.id)!), true, '投递失败要允许重试')

    h.engine.stopTicket(created.id)
    assert.equal(canRetry(h.repo.tickets.get(created.id)!), false, '已结束的工单不再可重试')
  },

  // ---------- 7. 事件面：外部（IM / 审批中心 / 前端）靠这些事件驱动 ----------

  '领域事件覆盖派工生命周期，供 IM/前端订阅': (h) => {
    const created = acceptOne(h, mesAlarm('trg-8900', '产线3 温度超限'))
    h.engine.assignmentStarted(created.id, latestAssignment(created)!.id)
    // worker 报 ready = 交付完成，工单自己收尾，不需要人再点一下「完成」
    h.engine.report(created.id, { state: 'ready', summary: '已复测正常' })

    const types = h.events.map((event) => event.type)
    for (const expected of ['trigger.received', 'eval.started', 'ticket.created', 'assignment.started', 'ticket.ended']) {
      assert.equal(types.includes(expected as never), true, `缺少事件 ${expected}`)
    }
    const ended = h.events.find((event) => event.type === 'ticket.ended')!
    assert.deepEqual(
      { by: (ended.data as { by: string }).by, outcome: (ended.data as { outcome: string }).outcome },
      { by: 'executor', outcome: 'completed' },
      'ready 由执行侧收尾 → completed',
    )

    // 人喊停走另一个出口：by=human、outcome=stopped（两者混用会让审计分不清谁关的）
    const second = acceptOne(h, mesAlarm('trg-8901', '产线4 温度超限'))
    h.engine.stopTicket(second.id, '误报')
    const humanEnded = h.events.filter((event) => event.type === 'ticket.ended').at(-1)!
    assert.deepEqual(
      { by: (humanEnded.data as { by: string }).by, outcome: (humanEnded.data as { outcome: string }).outcome },
      { by: 'human', outcome: 'stopped' },
    )
  },

  // ---------- 8. 停机场景：host 重启不该丢工单 ----------

  'host 重启后工单仍在，未完成的派工可中断恢复': (h) => {
    const created = acceptOne(h, mesAlarm('trg-8910', '产线3 温度超限'))
    const assignment = latestAssignment(created)!
    h.engine.assignmentStarted(created.id, assignment.id)
    h.engine.report(created.id, { state: 'progress', summary: '正在更换备件' })

    // 模拟重启：仓储内容不变（持久化在 DB 里），引擎重新调度到期任务
    const reopened = h.repo.tickets.get(created.id)!
    assert.equal(liveTicket(reopened), true)
    assert.equal(reopened.assignments.length, 1)

    // 中断处理：progress 未完 → 重启该派工（不是新建）
    h.engine.assignmentInterrupted(created.id, assignment.id)
    const after = h.repo.tickets.get(created.id)!
    assert.equal(after.assignments.length, 2, '中断要重启派工并留恢复说明')
    assert.equal(after.assignments[0]!.state, 'ended')
    assert.equal(after.assignments[1]!.state, 'pending')
  },
}

// ---------- 两个后端各跑一遍 ----------

const BACKENDS: ReadonlyArray<readonly [string, () => Repositories]> = [
  ['memory', () => new MemoryRepositories()],
  ['sqlite', () => new SqliteTicketRepositories(':memory:')],
]

for (const [backend, makeRepo] of BACKENDS) {
  for (const [name, run] of Object.entries(CASES)) {
    test(`[${backend}] ${name}`, (t) => {
      const repo = makeRepo()
      // sqlite 后端每例一个独立内存库；用完关连接，避免二十多个 DatabaseSync 挂着。
      if (repo instanceof SqliteTicketRepositories) t.after(() => { repo.close() })
      run(harness(repo))
    })
  }
}

// ---------- 9. 真重启：换连接重开同一文件 ----------

test('sqlite：换连接重开同一文件后，工单 / Mandate / 派工报告 / 等待中的问题都还在', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-ticket-'))
  const file = join(dir, 'ticket.db')

  const firstConn = new SqliteTicketRepositories(file)
  const before = harness(firstConn)
  const created = acceptOne(before, mesAlarm('trg-9000', '产线3 温度超限'))
  before.engine.assignmentStarted(created.id, latestAssignment(created)!.id)
  before.engine.report(created.id, { state: 'blocked', summary: '备件库存为 0', question: '是否走紧急采购？' })
  const reportAt = before.repo.tickets.get(created.id)!.assignments[0]!.report!.at
  firstConn.close()

  // 新连接读同一文件 —— 这一句才是「host 重启」的真值（内存库证明不了）
  const secondConn = new SqliteTicketRepositories(file)
  t.after(() => { secondConn.close() })
  const reopened = secondConn.tickets.get(created.id)!
  assert.equal(reopened.title, created.title)
  assert.equal(reopened.mandate.strength, 'inferred', 'Mandate 快照必须跨重启存活，否则事后无法追溯授权')
  assert.equal(reopened.assignments.length, 1)
  assert.equal(reopened.assignments[0]!.report?.state, 'blocked')
  assert.equal(reopened.assignments[0]!.report?.at, reportAt, '报告时刻要原样保留（字典序比较依赖它）')
  assert.equal(reopened.attention?.question, '是否走紧急采购？')
  assert.deepEqual(ticketStage(reopened), { stage: 'person', action: 'answer' })

  // 重启后引擎接手同一工单：已报 blocked（还在等人）的派工不该被无脑重跑
  const after = harness(secondConn, 600)
  after.engine.assignmentInterrupted(created.id, reopened.assignments[0]!.id)
  assert.equal(secondConn.tickets.get(created.id)!.assignments.length, 1,
    'blocked 且未在忙的派工，重启后应保持原样等人工答复')

  // 人答复后引擎照常推进，不需要重建工单：消息要真正投递给在跑的派工。
  // 注意状态此时仍是 person/answer —— attention 由 worker 消化（下次 report 撤下问题）才清，
  // 引擎不会因为「人说了话」就自作主张认为问题已解决。
  after.engine.receive(humanFollowup('trg-9001', '@运维助手 走紧急采购'))
  assert.equal(after.delivered.at(-1)?.ticketId, created.id, '人的答复要投递到在跑的派工')
  assert.equal(canRetry(secondConn.tickets.get(created.id)!), false, '人已跟进 → 不再满足「挂了没人管」')
  // 两个连接都关掉之后才删临时目录 —— 注册顺序即执行顺序，这里必须放在 close 之后。
  // Windows 下 WAL 文件在连接未关时会被占住，硬删报 EBUSY，故再兜一层 try。
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录清不掉不影响测试结论 */ }
  })
})
