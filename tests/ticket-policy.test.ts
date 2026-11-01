/**
 * 工单 Policy 端口适配器测试（T1 第 3 步）。
 *
 * 跑法：`node --experimental-strip-types --test tests/ticket-policy.test.ts`
 * （需先编模块后端：`cd dasep-modules/dasep-employee/backend && tsc -p tsconfig.json`）
 *
 * ## 测的是「谁能起活」，不是「能干什么」
 *
 * 这一层只判定 Trigger 能不能起工单、凭什么（explicit / inferred）。
 * 「这个员工有没有权限执行某步」是 `capabilityAllowlist` + 沙箱档 + 审批中心的事，
 * 不在这里测 —— 两者混测会让「接不接」和「做不做得到」互相掩盖。
 *
 * ## 五组
 *   A 准入表与强度（名单内外 × 点没点名 × 收不收全量消息）
 *   B 接单模式（off / observe / auto 对 inferred 的影响，explicit 不受影响）
 *   C 重校验（续命时按今天的表/名单/规则重判，强度不得降低）
 *   D 策略版本（稳定、且只被「真会改变判定」的事实影响）
 *   E 端到端（真 Policy + SQLite 仓 + Engine：Mandate 落库、规则禁用后失效）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildTicketPolicy,
  computeTicketPolicyVersion,
  narrowestAcceptMode,
  resolveAdmissionRow,
  DEFAULT_TICKET_ADMISSION,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-policy.js'
import type {
  TicketAdmissionRow,
  TicketPolicyFacts,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-policy.js'
import { Engine, MemoryRepositories } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'
import type {
  Assignment,
  Assessor,
  Executor,
  Mandate,
  Outbox,
  Policy,
  Repositories,
  Thread,
  Ticket,
  Trigger,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-core/index.js'

// ---------- 夹具 ----------

const OWNER = 'user-0001'
const STRANGER = 'user-9999'
const PLC = 'plc-gateway'

/** 一份「可以自动接 webhook 告警」的事实快照。 */
function facts(over: Partial<TicketPolicyFacts> = {}): TicketPolicyFacts {
  return {
    paused: false,
    acceptMode: 'auto',
    enabledRules: ['mes-alarm'],
    evalTimeoutMs: 60_000,
    employee: { id: 'emp-1', name: '运维助手', active: true },
    sources: { ...DEFAULT_TICKET_ADMISSION },
    membership: {
      im: { humans: [OWNER], bots: [] },
      webhook: { humans: [], bots: [] },
    },
    ...over,
  }
}

function thread(source = 'im', id = 'group-ops'): Thread {
  return {
    key: `${source}:${id}`,
    ref: { source, id },
    createdAt: '2026-11-01T06:00:00.000Z',
    subscriptions: [],
    correlated: [],
    pending: [],
    meta: {},
  }
}

function trigger(over: Partial<Trigger> = {}): Trigger {
  return {
    id: 'trg-1',
    source: 'im',
    threads: [{ source: 'im', id: 'group-ops' }],
    actor: { source: 'im', id: OWNER },
    human: true,
    at: '2026-11-01T06:00:00.000Z',
    text: '产线3 温度超限，看一下',
    meta: {},
    ...over,
  }
}

/** 一条 MES 推送：没有发信人可言，靠 webhook 行的第三格（名单外未点名）进 inferred。 */
function alarm(over: Partial<Trigger> = {}): Trigger {
  return trigger({
    id: 'trg-mes-1',
    source: 'webhook:mes',
    threads: [{ source: 'webhook:mes', id: 'line3-temperature' }],
    actor: { source: 'webhook:mes', id: PLC },
    human: false,
    addressed: undefined,
    ...over,
  })
}

const accept = (p: Policy, t: Trigger, tickets: Ticket[] = []) => p.gate(t, thread(t.threads[0]!.source, t.threads[0]!.id), tickets)

// ---------- A. 准入表与强度 ----------

test('A1 名单内真人点名 → explicit（三种接单模式都接）', () => {
  for (const mode of ['off', 'observe', 'auto'] as const) {
    const gate = accept(buildTicketPolicy(facts({ acceptMode: mode })), trigger({ addressed: 'mention' }))
    assert.equal(gate.admissible, true, `mode=${mode} 时 explicit 应照接`)
    assert.equal(gate.admissible && gate.strength, 'explicit')
    assert.equal(gate.admissible && gate.basis.via, 'addressed')
  }
})

test('A2 名单内真人未点名：来源只收点名时根本不进判定', () => {
  const gate = accept(buildTicketPolicy(facts()), trigger())
  assert.equal(gate.admissible, false)
  assert.equal(!gate.admissible && gate.reason, 'cellIgnored')
})

test('A3 名单内真人未点名 + 来源收全量消息 → inferred', () => {
  const sources = { ...DEFAULT_TICKET_ADMISSION, im: { ...DEFAULT_TICKET_ADMISSION.im!, receiveAll: true } }
  const gate = accept(buildTicketPolicy(facts({ sources })), trigger())
  assert.equal(gate.admissible, true)
  assert.equal(gate.admissible && gate.strength, 'inferred')
  assert.equal(gate.admissible && gate.basis.via, 'admission')
  assert.equal(gate.admissible && gate.basis.via === 'admission' && gate.basis.cell, 'listedUnaddressed')
})

test('A4 名单内真人在已有工单的话题上没点名 → 仍算 explicit（顺手补充要求）', () => {
  const gate = accept(buildTicketPolicy(facts()), trigger(), [{ id: 'tkt-1' } as Ticket])
  assert.equal(gate.admissible, true)
  assert.equal(gate.admissible && gate.strength, 'explicit')
  assert.equal(gate.admissible && gate.basis.via, 'followup')
})

test('A5 名单外真人点名 → inferred，绝不升成 explicit（陌生人不能凭一句 @ 拿到明确授权）', () => {
  const gate = accept(buildTicketPolicy(facts()), trigger({ actor: { source: 'im', id: STRANGER }, addressed: 'direct' }))
  assert.equal(gate.admissible, true)
  assert.equal(gate.admissible && gate.strength, 'inferred')
  assert.equal(gate.admissible && gate.basis.via === 'admission' && gate.basis.cell, 'unlistedAddressed')
})

test('A5b 名单外点名配成 ignore 后拒绝（严格群：先入群再派活）', () => {
  const sources = { ...DEFAULT_TICKET_ADMISSION, im: { ...DEFAULT_TICKET_ADMISSION.im!, unlistedAddressed: 'ignore' as const } }
  const gate = accept(buildTicketPolicy(facts({ sources })), trigger({ actor: { source: 'im', id: STRANGER }, addressed: 'mention' }))
  assert.equal(gate.admissible, false)
  assert.equal(!gate.admissible && gate.reason, 'senderNotListed')
})

test('A6 名单外真人点名：配成 explicit 后放行（专用支持群场景）', () => {
  const sources = {
    ...DEFAULT_TICKET_ADMISSION,
    im: { ...DEFAULT_TICKET_ADMISSION.im!, unlistedAddressed: 'explicit' as const },
  }
  const gate = accept(buildTicketPolicy(facts({ sources })), trigger({ actor: { source: 'im', id: STRANGER }, addressed: 'mention' }))
  assert.equal(gate.admissible, true)
  assert.equal(gate.admissible && gate.strength, 'explicit')
})

test('A7 来源没配准入行 → 一律不接（fail-closed）', () => {
  const unknown = accept(
    buildTicketPolicy(facts()),
    trigger({ source: 'erp', threads: [{ source: 'erp', id: 'po-1' }], addressed: 'direct' }),
  )
  assert.equal(unknown.admissible, false)
  assert.equal(!unknown.admissible && unknown.reason, 'sourceNotConfigured')
})

test('A8 家族回退：webhook:mes 用 webhook 行；配了专属行则用专属行', () => {
  const viaFamily = accept(buildTicketPolicy(facts()), alarm())
  assert.equal(viaFamily.admissible, true)
  assert.equal(viaFamily.admissible && viaFamily.strength, 'inferred')

  const strictRow: TicketAdmissionRow = {
    receiveAll: true,
    listedUnaddressed: 'ignore',
    unlistedAddressed: 'ignore',
    unlistedUnaddressed: 'ignore',
  }
  const policy = buildTicketPolicy(facts({ sources: { ...DEFAULT_TICKET_ADMISSION, 'webhook:erp': strictRow } }))
  const blocked = accept(policy, alarm({ source: 'webhook:erp', threads: [{ source: 'webhook:erp', id: 'x' }] }))
  assert.equal(blocked.admissible, false, '专属行整行替换，必须生效')
  assert.equal(resolveAdmissionRow('webhook:erp', { ...DEFAULT_TICKET_ADMISSION, 'webhook:erp': strictRow })?.receiveAll, true)
})

test('A9 停用员工 / 全局暂停 → 不起新活', () => {
  const inactive = accept(
    buildTicketPolicy(facts({ employee: { id: 'emp-1', name: '运维助手', active: false } })),
    trigger({ addressed: 'mention' }),
  )
  assert.equal(inactive.admissible, false)
  assert.equal(!inactive.admissible && inactive.reason, 'employeeInactive')

  const paused = accept(buildTicketPolicy(facts({ paused: true })), trigger({ addressed: 'mention' }))
  assert.equal(paused.admissible, false)
  assert.equal(!paused.admissible && paused.reason, 'paused')
})

test('A10 机器人未点名 + 来源只收点名 → 不接（机器人不能凭空开工）', () => {
  const membership = { im: { humans: [OWNER], bots: [PLC] } }
  const gate = accept(buildTicketPolicy(facts({ membership })), trigger({ actor: { source: 'im', id: PLC }, human: false }))
  assert.equal(gate.admissible, false)
  assert.equal(!gate.admissible && gate.reason, 'botUnaddressed')
})

// ---------- B. 接单模式 ----------

test('B1 off：inferred 不接，explicit 照接', () => {
  const policy = buildTicketPolicy(facts({ acceptMode: 'off' }))
  const inferred = accept(policy, alarm())
  assert.equal(inferred.admissible, false)
  assert.equal(!inferred.admissible && inferred.reason, 'acceptOff')
  assert.equal(accept(policy, trigger({ addressed: 'direct' })).admissible, true)
})

test('B2 observe：允许进评估，但不许接（否则 observe 等于 auto）', () => {
  const policy = buildTicketPolicy(facts({ acceptMode: 'observe' }))
  const gate = accept(policy, alarm())
  assert.equal(gate.admissible, true, 'observe 仍要评估，才能记录「本可接」')
  assert.equal(gate.admissible && gate.basis.via === 'admission' && gate.basis.observation?.mode, 'observe')
  assert.equal(policy.admitsInferred(['mes-alarm']), false)
})

test('B3 auto：命中规则且规则全部启用才许接', () => {
  const policy = buildTicketPolicy(facts({ acceptMode: 'auto', enabledRules: ['mes-alarm', 'customer-ticket'] }))
  assert.equal(policy.admitsInferred(['mes-alarm']), true)
  assert.equal(policy.admitsInferred(['mes-alarm', 'customer-ticket']), true)
  assert.equal(policy.admitsInferred(['mes-alarm', 'payroll']), false, '有未启用规则 → 不接')
  assert.equal(policy.admitsInferred([]), false, '一条规则都不命中 → 不能主动接活（防误报）')
})

test('B4 最窄取值的口径：off < observe < auto，undefined 不参与', () => {
  assert.equal(narrowestAcceptMode(['auto', 'off', undefined]), 'off')
  assert.equal(narrowestAcceptMode([undefined, 'auto', 'observe']), 'observe')
  assert.equal(narrowestAcceptMode([undefined, undefined]), 'observe', '全空兜底 observe（与上游默认一致）')
})

// ---------- C. 重校验 ----------

function mandateOf(over: Partial<Mandate> = {}): Mandate {
  return {
    strength: 'inferred',
    policyVersion: 'v-old',
    basis: { via: 'admission', cell: 'unlistedUnaddressed', source: 'webhook:mes', row: 'webhook:mes:line3', sender: PLC },
    actor: { source: 'webhook:mes', id: PLC },
    scope: '产线运维',
    ...over,
  }
}

test('C1 followup 派生（真人追问）→ 永远有效', () => {
  const policy = buildTicketPolicy(facts({ acceptMode: 'off' }))
  assert.equal(policy.revalidate(mandateOf({ strength: 'explicit', basis: { via: 'followup', source: 'im' } })), true)
})

test('C2 addressed 派生但发信人已被移出名单 → 失效', () => {
  const policy = buildTicketPolicy(facts())
  const basis = { via: 'addressed' as const, addressed: 'mention' as const, source: 'im', sender: STRANGER }
  assert.equal(policy.revalidate(mandateOf({ strength: 'explicit', basis })), false)
})

test('C3 inferred 的 Mandate：模式改回 off 就失效（自动接活的授权不能跨模式存活）', () => {
  const basis = { via: 'admission' as const, cell: 'unlistedUnaddressed' as const, source: 'webhook:mes', sender: PLC, rules: ['mes-alarm'] }
  assert.equal(buildTicketPolicy(facts({ acceptMode: 'auto' })).revalidate(mandateOf({ basis })), true)
  assert.equal(buildTicketPolicy(facts({ acceptMode: 'observe' })).revalidate(mandateOf({ basis })), false)
})

test('C4 准入行被收窄成 ignore → 失效（今天这格不给了）', () => {
  const basis = { via: 'admission' as const, cell: 'unlistedUnaddressed' as const, source: 'webhook:mes', sender: PLC, rules: ['mes-alarm'] }
  const strict = { ...DEFAULT_TICKET_ADMISSION, webhook: { ...DEFAULT_TICKET_ADMISSION.webhook!, unlistedUnaddressed: 'ignore' as const } }
  assert.equal(buildTicketPolicy(facts({ sources: strict })).revalidate(mandateOf({ basis })), false)
})

test('C5 原 explicit 的授权，今天这格只给 inferred → 失效（强度不得降低）', () => {
  const basis = { via: 'admission' as const, cell: 'unlistedAddressed' as const, addressed: 'mention' as const, source: 'im', sender: STRANGER }
  const weakened = { ...DEFAULT_TICKET_ADMISSION, im: { ...DEFAULT_TICKET_ADMISSION.im!, unlistedAddressed: 'inferred' as const } }
  assert.equal(buildTicketPolicy(facts({ sources: weakened })).revalidate(mandateOf({ strength: 'explicit', basis })), false)
})

test('C6 命中的规则被禁用 → inferred 的 Mandate 失效', () => {
  const basis = { via: 'admission' as const, cell: 'unlistedUnaddressed' as const, source: 'webhook:mes', sender: PLC, rules: ['mes-alarm'] }
  const policy = buildTicketPolicy(facts({ acceptMode: 'auto', enabledRules: [] }))
  assert.equal(policy.revalidate(mandateOf({ basis })), false)
})

test('C7 员工停用 → 所有 Mandate 失效（离职的人不能给工单续命）', () => {
  const policy = buildTicketPolicy(facts({ employee: { id: 'emp-1', name: '运维助手', active: false } }))
  assert.equal(policy.revalidate(mandateOf({ strength: 'explicit', basis: { via: 'followup', source: 'im' } })), false)
})

// ---------- D. 策略版本 ----------

test('D1 同一份事实永远算出同一个版本（跨进程重启不变）', () => {
  const a = computeTicketPolicyVersion(facts())
  const b = computeTicketPolicyVersion(facts())
  assert.equal(a, b)
  assert.match(a, /^ticket-policy:v1:/)
})

test('D2 临时开关与超时不改版本；接单模式与规则会改', () => {
  const base = computeTicketPolicyVersion(facts())
  assert.equal(computeTicketPolicyVersion(facts({ paused: true })), base, 'paused 不能掀翻整张表的 Eval')
  assert.equal(computeTicketPolicyVersion(facts({ evalTimeoutMs: 1 })), base, '超时只影响新 Eval 的截止')
  assert.notEqual(computeTicketPolicyVersion(facts({ acceptMode: 'observe' })), base)
  assert.notEqual(computeTicketPolicyVersion(facts({ enabledRules: [] })), base)
})

test('D3 成员名单变化不改版本（否则群里加个人就把所有 Eval 打回重排）', () => {
  const base = computeTicketPolicyVersion(facts())
  const other = computeTicketPolicyVersion(facts({ membership: { im: { humans: [OWNER, STRANGER], bots: [] } } }))
  assert.equal(other, base)
})

// ---------- E. 端到端：真 Policy + 真引擎 ----------

/** 最小可跑的 Engine 装配（只为验证 Policy 与引擎的接口对得上）。 */
function engineWith(policy: Policy, repo: Repositories): { engine: Engine; started: string[] } {
  const started: string[] = []
  const scope = { scope: () => ({ listened: true as const, observed: false }) }
  const assessor: Assessor = { request: () => undefined }
  const executor: Executor = {
    start: (ticket: Ticket, assignment: Assignment) => void started.push(`${ticket.id}#${assignment.seq}`),
    deliver: () => undefined,
    stop: () => undefined,
  }
  const outbox: Outbox = { send: () => undefined, status: () => undefined, withdraw: () => undefined }
  let n = 0
  const now = () => new Date(Date.UTC(2026, 10, 1, 6, 0, n++)).toISOString()
  return { engine: new Engine({ repo, policy: () => policy, scope, assessor, executor, outbox, now }), started }
}

test('E1 MES 告警在 auto + 规则下自动接单，Mandate 记下准入格与命中规则', () => {
  const policy = buildTicketPolicy(facts({ acceptMode: 'auto', enabledRules: ['mes-alarm'] }))
  const repo = new MemoryRepositories()
  const { engine } = engineWith(policy, repo)

  const alarmTrigger = alarm()
  assert.equal(engine.receive(alarmTrigger), 'stored')
  engine.evaluateDue()
  const candidate = engine.candidate(alarmTrigger.id)
  assert.notEqual(candidate, undefined, 'auto 模式下应进评估')
  assert.equal(candidate!.strength, 'inferred')
  assert.equal(candidate!.policyVersion, policy.version)

  const decision = engine.decide(alarmTrigger.id, {
    kind: 'accept',
    title: '产线3 温度超限处置',
    scope: '产线运维',
    reason: 'alarmMatched',
    rules: ['mes-alarm'],
  })
  const ticket = repo.tickets.get(decision.ticketId!)!
  assert.equal(ticket.mandate.strength, 'inferred')
  assert.equal(ticket.mandate.policyVersion, policy.version)
  assert.equal(ticket.mandate.basis.via, 'admission')
  assert.equal(ticket.mandate.basis.via === 'admission' && ticket.mandate.basis.cell, 'unlistedUnaddressed')
  assert.deepEqual(ticket.mandate.basis.rules, ['mes-alarm'], '审计要看得到凭什么接（命中了哪条规则）')

  // 同一张 Mandate：规则仍在 → 有效；规则被禁用 → 失效。
  const same = buildTicketPolicy(facts({ acceptMode: 'auto', enabledRules: ['mes-alarm'] }))
  assert.equal(same.revalidate(ticket.mandate), true)
  const weaker = buildTicketPolicy(facts({ acceptMode: 'auto', enabledRules: [] }))
  assert.equal(weaker.revalidate(ticket.mandate), false)
})

test('E2 observe 模式下引擎不许接 inferred（Policy 兜住了越权接单）', () => {
  const policy = buildTicketPolicy(facts({ acceptMode: 'observe' }))
  const repo = new MemoryRepositories()
  const { engine } = engineWith(policy, repo)

  const alarmTrigger = alarm({ id: 'trg-mes-2' })
  engine.receive(alarmTrigger)
  engine.evaluateDue()
  assert.notEqual(engine.candidate(alarmTrigger.id), undefined, 'observe 仍要评估（用来记录本可接）')
  assert.throws(
    () => engine.decide(alarmTrigger.id, { kind: 'accept', title: 'x', scope: 'y', reason: 'r', rules: ['mes-alarm'] }),
    /explicit requests|notExplicit/i,
    'observe 下接单必须被拒 —— 这是「观察不接线」的硬保证',
  )
})
