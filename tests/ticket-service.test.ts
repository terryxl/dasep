/**
 * 第 10 步：工单运行时装配（`ticket-service.ts`）。
 *
 * 跑法：`node --experimental-strip-types --test tests/ticket-service.test.ts`
 * （需先编模块后端：`cd dasep-modules/dasep-employee/backend && tsc -p tsconfig.json`）
 *
 * ## 这一套要钉住什么
 *
 * 前九套测的是「零件对不对」，这一套测的是**接线对不对**：
 * 仓储三条连接、策略快照、判定、执行器、问询、来源、看门狗装在一起之后，
 * 默认配置下会不会自己动起来（**不该动**），打开开关后会不会真的动（**该动**）。
 *
 * 两端都要测：只测「打开能建单」会漏掉「默认就乱接活」这种最严重的事故；
 * 只测「默认不接」则会让「打开了也不动」一路绿灯。
 *
 * ## 为什么用一次性临时库
 *
 * `createTicketService` 一构造就开三条真连接（WAL），这是它的真实形态 ——
 * 用内存替身测不到「三条连接指向同一个 db 文件」这类问题（比如表没建全）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTicketService } from '../dasep-modules/dasep-employee/backend/dist/ticket-service.js'
import type { TicketService, TicketServiceDeps } from '../dasep-modules/dasep-employee/backend/dist/ticket-service.js'
import type {
    EmployeeModuleSettings,
    EmployeeTicketSettings,
} from '../dasep-modules/dasep-employee/backend/dist/domain/employee-settings.js'

// ---------- 夹具 ----------

const EMP_ID = '11111111-1111-4111-8111-111111111111'
const HUMAN = 'user:00000000-0000-4000-8000-000000000001'

/** 设置的默认形状：与 `domain/employee-settings.ts` 的代码默认一致（保守）。 */
function settingsOf(over: Partial<EmployeeTicketSettings> = {}): EmployeeModuleSettings {
    return {
        ticket: {
            paused: false,
            acceptMode: 'observe',
            byEmployee: {},
            enabledRules: [],
            evalTimeoutSeconds: 120,
            sources: {},
            ...over,
        },
    } as unknown as EmployeeModuleSettings
}

interface SentMessage {
    teamId: string
    content: string
    senderName: string
}

interface Harness {
    service: TicketService
    sent: SentMessage[]
    /** 改设置（下一轮 `refreshPolicy` / `tick` 生效）。 */
    setTicket(patch: Partial<EmployeeTicketSettings>): void
    dispose(): void
}

function harness(over: Partial<EmployeeTicketSettings> = {}, options: { pool?: boolean } = {}): Harness {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-ticket-service-'))
    let current = settingsOf(over)
    const sent: SentMessage[] = []
    const pool = options.pool !== false

    const employee = {
        id: EMP_ID,
        name: '小安',
        role: '运维工程师',
        persona: '负责产线设备运维',
        status: 'active',
        disabledAt: null,
        kind: 'worker',
        isBuiltin: false,
        capabilityTags: ['产线运维', '设备维修'],
        avatar: null,
        createdAt: 0,
        updatedAt: 0,
        marketTemplateId: null,
        skills: [],
        capabilityAllowlist: [],
    }
    const team = {
        id: 'team-1',
        name: '运维组',
        leadEmployeeId: EMP_ID,
        workspacePath: null,
        routingPolicy: { acceptMode: 'auto' },
        avatar: null,
        createdAt: 0,
        updatedAt: 0,
        members: [{ teamId: 'team-1', memberType: 'human', userId: HUMAN, employeeId: null, createdAt: 0 }],
    }

    const deps = {
        dbPath: join(dir, 'dasep.db'),
        employees: {
            list: async () => (pool ? [employee] : []),
            get: async (id: string) => (pool && id === EMP_ID ? employee : undefined),
        },
        teams: { list: async () => [team], get: async (id: string) => (id === 'team-1' ? team : undefined) },
        taskBoard: { listByTeam: async () => [] },
        chat: {
            send: async (input: SentMessage) => {
                sent.push({ teamId: input.teamId, content: input.content, senderName: input.senderName })
                return { id: `msg-${sent.length}` }
            },
        },
        sessions: {
            openTaskChat: async (employeeId: string, sessionKey: string) => ({
                employeeId,
                sessionId: `sess-${sessionKey}`,
                chatKind: 'task',
                sessionKey,
                status: 'active',
                createdAt: 0,
                lastActiveAt: 0,
                existing: false,
                cwd: null,
            }),
            sendTaskChat: async (employeeId: string, sessionKey: string) => ({ accepted: true, employeeId, sessionId: `sess-${sessionKey}` }),
            promptQueue: async () => true,
            cancelTurn: () => true,
        },
        settings: () => current,
    } as unknown as TicketServiceDeps

    const service = createTicketService(deps)
    return {
        service,
        sent,
        setTicket(patch) {
            current = { ...current, ticket: { ...current.ticket, ...patch } }
        },
        dispose() {
            service.close()
            rmSync(dir, { recursive: true, force: true })
        },
    }
}

/** MES 告警事件（webhook 家族 → receiveAll，未点名 → inferred）。 */
const alarm = (eventId = 'alarm-1') => ({
    source: 'webhook:mes',
    eventId,
    at: '2026-11-01T06:00:00.000Z',
    text: '产线3 温度超限告警，设备异常停机，请尽快处置',
    actorId: 'plc',
    human: false,
    thread: { source: 'webhook:mes', id: 'line-3' },
})

/** 界面显式指派（`ui` 行 + 点名 + meta.employeeId → explicit）。 */
const assign = (eventId = 'ui-1') => ({
    source: 'ui',
    eventId,
    at: '2026-11-01T06:00:00.000Z',
    text: '把产线3 的温度探头校准一遍，顺便看下昨天的日报',
    actorId: HUMAN,
    human: true,
    addressed: 'direct' as const,
    thread: { source: 'ui', id: 'team-1' },
    meta: { employeeId: EMP_ID },
})

// ---------- A. 默认不出流量 ----------

test('A1 装配即成立：策略版本已算、面板为空、tick 不抛', async () => {
    const h = harness()
    try {
        await h.service.refreshPolicy()
        assert.match(h.service.policyVersion(), /^ticket-policy:v1:/)
        assert.deepEqual(h.service.tickets(), [], '刚装配不该有任何工单')
        const tick = await h.service.tick()
        assert.equal(tick.scanned, 0)
        assert.equal(tick.acted, 0)
        assert.equal(h.sent.length, 0, '没有工单就不该往群里发任何回执')
    } finally {
        h.dispose()
    }
})

test('A2 默认设置（observe + 无启用规则）下，MES 告警不建单', async () => {
    const h = harness()
    try {
        await h.service.refreshPolicy()
        const result = h.service.ingest(alarm())
        assert.equal(result.received, 'stored', '来源层照收（Scope 不裁），是否起活交给 Policy')
        await h.service.settle()
        assert.deepEqual(h.service.tickets(), [], 'inferred + 无规则 ⇒ 一条都不该接')
    } finally {
        h.dispose()
    }
})

test('A3 打开 auto + mes-alarm 规则后，同一条告警真的建单并派人', async () => {
    const h = harness({ acceptMode: 'auto', enabledRules: ['mes-alarm'] })
    try {
        await h.service.refreshPolicy()
        h.service.ingest(alarm())
        await h.service.settle()
        const tickets = h.service.tickets()
        assert.equal(tickets.length, 1, '命中规则 + auto ⇒ 应建单')
        assert.equal(tickets[0]!.strength, 'inferred')
        assert.equal(tickets[0]!.owner, EMP_ID, '池里只有一个人，就该派给他')
    } finally {
        h.dispose()
    }
})

test('A4 同一 eventId 重投是 duplicate，不会建第二张单', async () => {
    const h = harness({ acceptMode: 'auto', enabledRules: ['mes-alarm'] })
    try {
        await h.service.refreshPolicy()
        h.service.ingest(alarm('alarm-1'))
        await h.service.settle()
        const again = h.service.ingest(alarm('alarm-1'))
        assert.equal(again.status, 'duplicate')
        await h.service.settle()
        assert.equal(h.service.tickets().length, 1)
    } finally {
        h.dispose()
    }
})

test('A5 池子里没人 → 不建单（也不硬派给一个不存在的员工）', async () => {
    const h = harness({ acceptMode: 'auto', enabledRules: ['mes-alarm'] }, { pool: false })
    try {
        await h.service.refreshPolicy()
        h.service.ingest(alarm())
        await h.service.settle()
        assert.deepEqual(h.service.tickets(), [])
    } finally {
        h.dispose()
    }
})

// ---------- B. 显式指派与总闸 ----------

test('B1 界面显式指派：explicit 建单，owner 就是被点名的人', async () => {
    const h = harness()
    try {
        await h.service.refreshPolicy()
        h.service.ingest(assign())
        await h.service.settle()
        const tickets = h.service.tickets()
        assert.equal(tickets.length, 1)
        assert.equal(tickets[0]!.strength, 'explicit', '点名指派不该被接单模式挡下')
        assert.equal(tickets[0]!.owner, EMP_ID)
    } finally {
        h.dispose()
    }
})

test('B2 paused = true 时连 explicit 也不接（总闸优先于一切）', async () => {
    const h = harness({ paused: true })
    try {
        await h.service.refreshPolicy()
        h.service.ingest(assign())
        await h.service.settle()
        assert.deepEqual(h.service.tickets(), [])
    } finally {
        h.dispose()
    }
})

test('B3 只有 @ 和空白的事件不构成工单', async () => {
    const h = harness()
    try {
        await h.service.refreshPolicy()
        h.service.ingest({ ...assign('ui-empty'), text: '@小安 ' })
        await h.service.settle()
        assert.deepEqual(h.service.tickets(), [])
    } finally {
        h.dispose()
    }
})

// ---------- C. 问询 ----------

test('C1 没人可派时不静默丢：落一条待答问询（面板可见、可答复）', async () => {
    const h = harness({ acceptMode: 'auto', enabledRules: ['mes-alarm'] }, { pool: false })
    try {
        await h.service.refreshPolicy()
        h.service.ingest(alarm())
        await h.service.settle()
        assert.deepEqual(h.service.tickets(), [], '没人可派就不该硬建单')
        const pending = h.service.askPending()
        assert.equal(pending.length, 1, '池空必须问人，不能静默丢')
        assert.equal(pending[0]!.status, 'pending')
        assert.deepEqual(pending[0]!.candidates, [], '没人可列时候选为空（问题照样要问出去）')
        // 群聊投递器解析不出团队（话题是 webhook 来源）→ 留在 pending 等面板处理，而不是假装投出去了
        assert.match(pending[0]!.note ?? '', /noTarget/)
    } finally {
        h.dispose()
    }
})

test('C2 答复未知 askId 不抛：ok=false + notFound（面板据此提示「已处理/已过期」）', async () => {
    const h = harness()
    try {
        await h.service.refreshPolicy()
        const result = await h.service.askAnswer({ askId: 'ask-nope', raw: '让小李做' })
        assert.equal(result.ok, false)
        assert.equal(result.reason, 'notFound')
    } finally {
        h.dispose()
    }
})

// ---------- D. tick / 回合回写 ----------

test('D1 tick 幂等：连续两轮不改任何东西', async () => {
    const h = harness({ acceptMode: 'auto', enabledRules: ['mes-alarm'] })
    try {
        await h.service.refreshPolicy()
        h.service.ingest(alarm())
        await h.service.settle()
        const before = h.service.tickets()
        await h.service.tick()
        await h.service.tick()
        mkAssertsSame(before, h.service.tickets())
    } finally {
        h.dispose()
    }
})

test('D2 reportTurn 对未知会话不抛：原文本返回、reported=false', () => {
    const h = harness()
    try {
        const result = h.service.reportTurn('sess-unknown', '随便一段话 [TICKET_REPORT]{"state":"progress"}')
        assert.equal(result.reported, false)
        assert.equal(typeof result.text, 'string')
    } finally {
        h.dispose()
    }
})

// ---------- E. 策略刷新 ----------

test('E1 改启用规则 → 版本号变化；改回去 → 回到原版本（确定性）', async () => {
    const h = harness()
    try {
        const v0 = await h.service.refreshPolicy()
        h.setTicket({ enabledRules: ['mes-alarm'] })
        const v1 = await h.service.refreshPolicy()
        assert.notEqual(v1, v0, '启用规则属于策略，必须换版本')
        h.setTicket({ enabledRules: [] })
        const v2 = await h.service.refreshPolicy()
        assert.equal(v2, v0, '同样的输入必须算出同样的版本（否则重启就把全表 Eval 打回重排）')
    } finally {
        h.dispose()
    }
})

test('E2 paused 是临时开关，不改版本号', async () => {
    const h = harness()
    try {
        const v0 = await h.service.refreshPolicy()
        h.setTicket({ paused: true })
        const v1 = await h.service.refreshPolicy()
        assert.equal(v1, v0)
        assert.deepEqual(h.service.tickets(), [])
    } finally {
        h.dispose()
    }
})

// ---------- F. 订阅层 ----------

test('F1 订阅层已接上：退订不存在的话题返回 ok（无工单时是空操作）', () => {
    const h = harness()
    try {
        const result = h.service.subscriptions.unsubscribe('chat:team-1')
        assert.equal(result.ok, true)
    } finally {
        h.dispose()
    }
})

/** 比较工单面板的关键字段（不看 updatedAt：tick 会刷它）。 */
function mkAssertsSame(before: ReturnType<TicketService['tickets']>, after: ReturnType<TicketService['tickets']>): void {
    assert.equal(after.length, before.length)
    assert.deepEqual(
        after.map((row) => ({ id: row.id, stage: row.stage, owner: row.owner })),
        before.map((row) => ({ id: row.id, stage: row.stage, owner: row.owner })),
    )
}
