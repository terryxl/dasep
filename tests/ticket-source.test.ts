/**
 * 工单来源层（第 7 步）测试：归一化 / 确定性 id / 位点闸门 / 来源开关。
 *
 * 跑法：`node --experimental-strip-types --test tests/ticket-source.test.ts`
 * （需先编模块后端：`cd dasep-modules/dasep-employee/backend && tsc -p tsconfig.json`）
 *
 * ## 六组，各自钉住一件事
 *
 * - **A 位点编解码**：`<ISO>#<seq>` 定宽 ⇒ 字典序 = 时间序（SQL 里一条 WHERE 就能表达单调）。
 * - **B 归一化**：六个字段各自校验、错哪格说哪格；确定性 id 是重放安全的唯一支点。
 * - **C 适配器**：群聊 / IM / webhook / 界面四种形状 → 同一个 Trigger（话题标识与强度线索）。
 * - **D 位点闸门**：重投去重、旧事件丢弃、首连地板、引擎抛错不推水位、按话题分桶。
 * - **E 来源开关**：关掉的来源仍入库并记 filtered 去向（事后能回答「当时为什么没动」）。
 * - **F 端到端**：真 Engine + 真 Policy + 真判定 —— 告警真的建单派工，重投不建第二张。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    MAX_TRIGGER_TEXT,
    buildTrigger,
    chatSourceEvents,
    createTicketSourceScope,
    cursorIsAfter,
    cursorOf,
    decodeCursor,
    imSourceEvent,
    sourceFamily,
    sourceIsCursored,
    triggerIdOf,
    uiSourceEvent,
    webhookSourceEvent,
    type SourceEventInput,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-source.js'
import { createTicketSources } from '../dasep-modules/dasep-employee/backend/dist/ticket-source-ports.js'
import { SqliteTicketCursorStore } from '../dasep-modules/dasep-employee/backend/dist/db/ticket-cursor-store.js'
import { buildTicketPolicy, DEFAULT_TICKET_ADMISSION } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-policy.js'
import type { TicketPolicyFacts } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-policy.js'
import { createTicketAssessor } from '../dasep-modules/dasep-employee/backend/dist/ticket-assessor-ports.js'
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
const T1 = '2026-11-01T06:00:01.000Z'
const T2 = '2026-11-01T06:00:02.000Z'

/** 一个最小可用的 webhook 信封（各组在此基础上改一格）。 */
function envelope(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        eventId: 'alarm-1',
        at: T0,
        thread: 'line3',
        text: '产线3号冷却泵温度超温告警',
        actor: 'plc',
        ...over,
    }
}

// ---------- A. 位点编解码 ----------

test('A1 位点定宽 ⇒ 字典序 = 时间序（跨秒、同毫秒按序号）', () => {
    const older = cursorOf(T0, 0)
    const newer = cursorOf(T1, 0)
    const sameMsLater = cursorOf(T0, 9)
    assert.ok(older < newer, '先到的时间必须排在前')
    assert.ok(older < sameMsLater, '同一毫秒里序号大的排在后')
    assert.ok(sameMsLater < newer, '同毫秒的任何序号都不该越过下一秒')
    // 顺序号决定先后，不是字符串长度
    assert.ok(cursorOf(T0, 10) > cursorOf(T0, 9), '数值序不能退化成字典序（9 vs 10）')
})

test('A2 decodeCursor 容忍老格式（纯 ISO）与脏值', () => {
    assert.deepEqual(decodeCursor(T0), { at: T0, seq: 0 })
    assert.deepEqual(decodeCursor('2026-11-01T06:00:00Z'), { at: T0, seq: 0 }, '非定宽 ISO 也归一')
    assert.deepEqual(decodeCursor(cursorOf(T0, 42)), { at: T0, seq: 42 })
    assert.equal(decodeCursor(''), undefined)
    assert.equal(decodeCursor('昨天'), undefined, '不是时间的值不能当位点')
    // 序号坏了当 0（宁可重放一条，也不整段停摆）
    assert.deepEqual(decodeCursor(`${T0}#abc`), { at: T0, seq: 0 })
})

test('A3 cursorIsAfter：新于才算；老格式与新格式可比', () => {
    assert.equal(cursorIsAfter(T1, T0), true)
    assert.equal(cursorIsAfter(T0, T0), false, '相等不算新（同一条重投要能被判重，不是判新）')
    assert.equal(cursorIsAfter(T0, T1), false)
    assert.equal(cursorIsAfter(T1, '2026-11-01T06:00:00Z'), true, '老格式当 seq=0 比较')
    // 不可解析的值按原串比较（不抛）。它只会出现在**水位**一侧，而装配层会把坏水位当「没有水位」
    // （见 D9）—— 所以这里退化成字符串比较是垫底行为，不是主路径。
    assert.equal(cursorIsAfter(T0, '坏值'), false)
})

// ---------- B. 归一化与确定性 id ----------

test('B1 同一条外部事件 → 同一个 trigger id（重放安全的地基）', () => {
    const input = webhookSourceEvent({ feed: 'mes', body: envelope() })
    const first = buildTrigger(input)
    const second = buildTrigger(webhookSourceEvent({ feed: 'mes', body: envelope() }))
    assert.ok(first.ok && second.ok)
    assert.equal(first.trigger.id, second.trigger.id)
    assert.equal(first.trigger.id, triggerIdOf('webhook:mes', 'alarm-1'))
    assert.equal(first.trigger.id, 'webhook:mes:alarm-1')
    assert.equal(first.trigger.at, T0, '时间要归一成 ISO（字典序比较的前提）')
    assert.equal(first.trigger.human, false)
    assert.equal(first.trigger.meta['sourceEventId'], 'alarm-1')
})

test('B2 六个字段各自校验，错哪格报哪格', () => {
    const base = { ...webhookSourceEvent({ feed: 'mes', body: envelope() }) }
    const codes = [
        ['source', { ...base, source: '' }],
        ['source', { ...base, source: 'web hook' }],
        ['eventId', { ...base, eventId: '  ' }],
        ['at', { ...base, at: '昨天下午' }],
        ['text', { ...base, text: '   ' }],
        ['actor', { ...base, actorId: '' }],
        ['thread', { ...base, thread: { source: 'webhook:mes', id: '' } }],
    ] as const
    for (const [code, input] of codes) {
        const built = buildTrigger(input as SourceEventInput)
        assert.equal(built.ok, false, `应该被拒：${code}`)
        assert.equal(built.ok === false && built.code, code)
        assert.ok(built.ok === false && built.message.length > 0, '拒绝必须带人能读的原因')
    }
})

test('B3 正文超长截断，但保留原长度（不静默丢信息）', () => {
    const long = 'x'.repeat(MAX_TRIGGER_TEXT + 100)
    const built = buildTrigger({ ...webhookSourceEvent({ feed: 'mes', body: envelope({ text: long }) }) })
    assert.ok(built.ok)
    assert.equal(built.trigger.text.length, MAX_TRIGGER_TEXT)
    assert.equal(built.trigger.meta['textTruncated'], true)
    assert.equal(built.trigger.meta['textChars'], long.length)
})

test('B4 话题去重 + 超过上限截断（首个是主话题）', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ source: 'webhook:mes', id: `line${i}` }))
    const built = buildTrigger({
        ...webhookSourceEvent({ feed: 'mes', body: envelope() }),
        extraThreads: [{ source: 'webhook:mes', id: 'line3' }, ...many],
    })
    assert.ok(built.ok)
    assert.equal(built.trigger.threads.length, 5)
    assert.deepEqual(built.trigger.threads[0], { source: 'webhook:mes', id: 'line3' }, '主话题必须还在首位')
    // 9 条里 line3 出现两次（主话题 + extraThreads）→ 去重后 8 条 → 截到 5 条，丢了 3 条
    assert.equal(built.trigger.meta['threadsTruncated'], 3)
    // 重复的话题只留一个
    assert.equal(new Set(built.trigger.threads.map((t) => `${t.source}:${t.id}`)).size, 5)
})

test('B5 回发地址不合法只丢地址，不连累事件，但要留痕', () => {
    const built = buildTrigger({
        ...webhookSourceEvent({ feed: 'mes', body: envelope() }),
        channel: { source: 'chat', thread: 'team-1', address: {} },
    })
    assert.ok(built.ok, '地址坏了不该让整条事件作废（只是答不了话）')
    assert.equal(built.trigger.channel, undefined)
    assert.equal(built.trigger.meta['channelDropped'], true)
})

// ---------- C. 适配器 ----------

test('C1 群聊：话题 = 团队；员工发言不算「人写的」也不算点名', () => {
    const [human] = chatSourceEvents({
        teamId: 'team-1',
        messageId: 'msg-1',
        at: T0,
        text: '<at id="ops-1">张三</at> 看下3号泵',
        senderId: 'user:0001',
        senderKind: 'human',
        addressedEmployeeIds: ['ops-1'],
    })
    assert.equal(human!.source, 'chat')
    assert.deepEqual(human!.thread, { source: 'chat', id: 'team-1' })
    assert.equal(human!.human, true)
    assert.equal(human!.addressed, 'mention')
    assert.equal(human!.meta?.['employeeId'], 'ops-1', '点名目标要写进 meta（判定层据此跳过打分）')
    assert.equal(human!.eventId, 'msg-1@ops-1', '按人分发时 id 带确定性后缀')

    const [robot] = chatSourceEvents({
        teamId: 'team-1',
        messageId: 'msg-2',
        at: T0,
        text: '我看一下',
        senderId: 'ops-1',
        senderKind: 'employee',
        addressedEmployeeIds: ['ops-1'],
    })
    assert.equal(robot!.human, false)
    assert.equal(robot!.addressed, undefined, '员工说话不能被当成「人点名」，否则群里会互相唤醒成环')
    assert.equal(robot!.eventId, 'msg-2')
})

test('C2 一条消息 @ 两个人 → 两条事件，各自确定性 id', () => {
    const events = chatSourceEvents({
        teamId: 'team-1',
        messageId: 'msg-9',
        at: T0,
        text: '张三李四一起看下',
        senderId: 'user:0001',
        senderKind: 'human',
        addressedEmployeeIds: ['ops-1', 'docs-1', 'ops-1'],
    })
    assert.equal(events.length, 2, '重复点名去重，一人一张单')
    assert.deepEqual(events.map((e) => e.eventId), ['msg-9@ops-1', 'msg-9@docs-1'])
    // 同一输入再算一次必须得到同样的 id（重投去重靠它）
    const again = chatSourceEvents({
        teamId: 'team-1',
        messageId: 'msg-9',
        at: T0,
        text: '张三李四一起看下',
        senderId: 'user:0001',
        senderKind: 'human',
        addressedEmployeeIds: ['ops-1', 'docs-1', 'ops-1'],
    })
    assert.deepEqual(again.map((e) => e.eventId), events.map((e) => e.eventId))
})

test('C3 IM：私聊默认 direct；话题 = 外部会话；回发地址带 channel/chatType', () => {
    const dm = imSourceEvent({
        channel: 'wechat',
        chatType: 'dm',
        externalKey: 'wxid_abc',
        messageId: 'w-1',
        at: T0,
        text: '帮我看下这个报错',
        platformUserId: 'wxid_abc',
        targetEmployeeId: 'ops-1',
    })
    assert.equal(dm.source, 'im')
    assert.equal(dm.addressed, 'direct', '私聊本身就是对人说的')
    assert.deepEqual(dm.thread, { source: 'im', id: 'wechat:wxid_abc' })
    assert.deepEqual(dm.channel?.address, { channel: 'wechat', chatType: 'dm', externalKey: 'wxid_abc' })
    assert.equal(dm.meta?.['employeeId'], 'ops-1')
    const built = buildTrigger(dm)
    assert.ok(built.ok)
    assert.equal(built.trigger.channel?.thread, 'wechat:wxid_abc')
})

test('C4 webhook 信封：别名、epoch 秒/毫秒、seq、默认非人', () => {
    const seconds = webhookSourceEvent({ feed: 'mes', body: { id: 'a-1', ts: 1793512800, deviceId: 'line5', summary: '停机' } })
    assert.equal(seconds.at, '2026-11-01T06:00:00.000Z', '10 位 epoch 当秒')
    assert.deepEqual(seconds.thread, { source: 'webhook:mes', id: 'line5' })
    assert.equal(seconds.text, '停机')
    assert.equal(seconds.source, 'webhook:mes')

    const millis = webhookSourceEvent({ feed: 'mes', body: { eventId: 'a-2', at: 1793512800000, thread: 'line5', text: '停机' } })
    assert.equal(millis.at, '2026-11-01T06:00:00.000Z', '13 位 epoch 当毫秒')

    const withSeq = webhookSourceEvent({ feed: 'mes', body: envelope({ seq: 17 }) })
    assert.equal(withSeq.seq, 17, 'seq 要进位点（同毫秒多次推送仍能分先后）')
    const built = buildTrigger(withSeq)
    assert.ok(built.ok)
    assert.equal(built.cursor, cursorOf(T0, 17))

    const noActor = webhookSourceEvent({ feed: 'mes', body: { eventId: 'a-3', at: T0, thread: 'line3', text: '停机' } })
    assert.equal(noActor.actorId, 'feed:mes', '没有发信人就记推送账号，不能空着（会被 actor 校验拒掉）')
})

test('C5 webhook feed 非法 → 抛（这是接线错误，不是数据错误）', () => {
    assert.throws(() => webhookSourceEvent({ feed: 'mes line', body: envelope() }), /feed/)
    assert.throws(() => webhookSourceEvent({ feed: '', body: envelope() }), /feed/)
    // 合法的 feed 形态
    assert.equal(webhookSourceEvent({ feed: 'CI-V2', body: envelope() }).source, 'webhook:ci-v2')
})

test('C6 界面建单：direct + human，话题落团队', () => {
    const ui = uiSourceEvent({ panelId: 'p-1', at: T0, text: '帮我把这周的告警整理成周报', userId: 'user:0001', teamId: 'team-1' })
    assert.equal(ui.source, 'ui')
    assert.equal(ui.addressed, 'direct')
    assert.equal(ui.human, true)
    assert.deepEqual(ui.thread, { source: 'ui', id: 'team-1' })
    assert.equal(ui.eventId, 'p-1')
})

test('C7 家族与「要不要位点」：只有推送型 feed 需要', () => {
    assert.equal(sourceFamily('webhook:mes'), 'webhook')
    assert.equal(sourceFamily('chat'), 'chat')
    assert.equal(sourceIsCursored('webhook:mes'), true)
    assert.equal(sourceIsCursored('webhook'), true)
    assert.equal(sourceIsCursored('chat'), false, '实时流用位点会误杀同毫秒的第二条')
    assert.equal(sourceIsCursored('im'), false)
})

// ---------- D. 位点闸门（装配） ----------

/** 只记录、不做领域逻辑的引擎替身：用来观察「闸门放行了什么」。 */
function recorder() {
    const seen: Trigger[] = []
    let due = 0
    let failNext = ''
    const engine = {
        receive(trigger: Trigger) {
            if (failNext !== '') {
                const message = failNext
                failNext = ''
                throw new Error(message)
            }
            seen.push(trigger)
            return 'stored' as const
        },
        evaluateDue() {
            due += 1
        },
    }
    return {
        engine,
        seen,
        due: () => due,
        failOnce: (message: string) => {
            failNext = message
        },
    }
}

function sources(over: {
    cursors?: SqliteTicketCursorStore
    floors?: Record<string, string>
} = {}) {
    const rec = recorder()
    const cursors = over.cursors ?? new SqliteTicketCursorStore(':memory:')
    const ingest = createTicketSources({
        engine: rec.engine,
        cursors,
        // 与生产同一个探针：是否「早就收过」（只用来给结论起名）
        storedTrigger: (id) => rec.seen.some((trigger) => trigger.id === id),
        ...(over.floors === undefined ? {} : { floors: over.floors }),
    })
    return { ...rec, cursors, ingest }
}

function webhookEvent(over: Record<string, unknown> = {}): SourceEventInput {
    return webhookSourceEvent({ feed: 'mes', body: envelope(over) })
}

test('D1 首次摄取：入库、推水位、立刻推进评估时钟', () => {
    const ctx = sources()
    const result = ctx.ingest.ingest(webhookEvent())
    assert.equal(result.status, 'stored')
    assert.equal(result.advanced, true)
    assert.equal(ctx.seen.length, 1)
    assert.equal(ctx.due(), 1, '事件刚到就该评估，不该等 60 秒 tick')
    assert.equal(ctx.cursors.get('webhook:mes', 'webhook:mes:line3'), cursorOf(T0, 0))
    ctx.cursors.close()
})

test('D2 同一条重投：判重（不是「陈旧」）、水位不动、不再评估', () => {
    const ctx = sources()
    ctx.ingest.ingest(webhookEvent())
    const before = ctx.cursors.get('webhook:mes', 'webhook:mes:line3')
    const again = ctx.ingest.ingest(webhookEvent())
    assert.equal(again.status, 'duplicate', '正常重投要能与「灌历史积压」区分开')
    assert.equal(again.advanced, false, '同刻同位点不该推进')
    assert.equal(ctx.cursors.get('webhook:mes', 'webhook:mes:line3'), before)
    assert.equal(ctx.due(), 1, '重复投递不该再触发评估')
    ctx.cursors.close()
})

test('D3 比水位旧的事件被丢弃（乱序回灌不得进工单）', () => {
    const ctx = sources()
    ctx.ingest.ingest(webhookEvent({ eventId: 'a-2', at: T1 }))
    const stale = ctx.ingest.ingest(webhookEvent({ eventId: 'a-1', at: T0 }))
    assert.equal(stale.status, 'stale')
    assert.equal(stale.reason, 'behindCursor')
    assert.equal(ctx.seen.length, 1, '旧事件根本不该进引擎')
    assert.equal(ctx.due(), 1)
    ctx.cursors.close()
})

test('D4 首连地板挡住历史积压（没有位点时按地板算水位）', () => {
    const ctx = sources({ floors: { 'webhook:mes': T1 } })
    const history = ctx.ingest.ingest(webhookEvent({ eventId: 'old-1', at: T0 }))
    assert.equal(history.status, 'stale', '接上之前的历史不该被逐条评估')
    const fresh = ctx.ingest.ingest(webhookEvent({ eventId: 'new-1', at: T2 }))
    assert.equal(fresh.status, 'stored')
    assert.equal(ctx.seen.length, 1)
    ctx.cursors.close()
})

test('D5 引擎抛错：不推水位，重投还能成功（不许静默丢事件）', () => {
    const ctx = sources()
    ctx.failOnce('database is locked')
    const failed = ctx.ingest.ingest(webhookEvent())
    assert.equal(failed.status, 'failed')
    assert.equal(failed.reason, 'engineFailed')
    assert.equal(ctx.cursors.get('webhook:mes', 'webhook:mes:line3'), undefined, '没进库就不能推水位')

    const retried = ctx.ingest.ingest(webhookEvent())
    assert.equal(retried.status, 'stored')
    assert.equal(retried.advanced, true)
    assert.equal(ctx.seen.length, 1)
    ctx.cursors.close()
})

test('D6 位点按话题分桶：3 号线的新事件不该挡住 5 号线的旧事件', () => {
    const ctx = sources()
    ctx.ingest.ingest(webhookEvent({ eventId: 'l3-new', at: T2, thread: 'line3' }))
    const other = ctx.ingest.ingest(webhookEvent({ eventId: 'l5-old', at: T0, thread: 'line5' }))
    assert.equal(other.status, 'stored', '另一个话题有自己的水位')
    assert.equal(ctx.seen.length, 2)
    // 同一话题内部仍然单调
    const backwards = ctx.ingest.ingest(webhookEvent({ eventId: 'l3-old', at: T0, thread: 'line3' }))
    assert.equal(backwards.status, 'stale')
    ctx.cursors.close()
})

test('D7 实时流来源不参与位点（同毫秒的第二条不许被误杀）', () => {
    const ctx = sources()
    const a = ctx.ingest.ingest(
        chatSourceEvents({ teamId: 'team-1', messageId: 'm-1', at: T0, text: '@张三 看下', senderId: 'user:0001', senderKind: 'human', addressedEmployeeIds: ['ops-1'] })[0]!,
    )
    const b = ctx.ingest.ingest(
        chatSourceEvents({ teamId: 'team-1', messageId: 'm-2', at: T0, text: '@张三 再看下', senderId: 'user:0001', senderKind: 'human', addressedEmployeeIds: ['ops-1'] })[0]!,
    )
    assert.equal(a.status, 'stored')
    assert.equal(b.status, 'stored', '同一毫秒的两条群消息都要进')
    assert.equal(ctx.cursors.list().length, 0, 'chat 不写位点')
    ctx.cursors.close()
})

test('D8 字段不合法：直接拒绝，不进引擎、不碰水位', () => {
    const ctx = sources()
    const rejected = ctx.ingest.ingest({ ...webhookEvent(), text: '   ' })
    assert.equal(rejected.status, 'rejected')
    assert.equal(rejected.reason, 'text')
    assert.equal(ctx.seen.length, 0)
    assert.equal(ctx.due(), 0)
    assert.equal(ctx.cursors.list().length, 0)
    ctx.cursors.close()
})

test('D9 坏位点当作「没有位点」：一个脏值不许把整条 feed 永久钉死', () => {
    const ctx = sources()
    // 手工改库 / 早期版本留下的不可解析水位
    ctx.cursors.advance('webhook:mes', 'webhook:mes:line3', '坏值', 'x')
    const result = ctx.ingest.ingest(webhookEvent())
    assert.equal(result.status, 'stored', '坏水位不能挡住新事件')
    assert.equal(result.advanced, true)
    ctx.cursors.close()
})

// ---------- E. 来源开关 ----------

test('E1 默认：webhook 收全量，群聊/IM 只收点名', () => {
    const scope: SourceScope = createTicketSourceScope()
    const webhook = scope.scope({ source: 'webhook:mes', meta: {} })
    const chat = scope.scope({ source: 'chat', meta: {} })
    const im = scope.scope({ source: 'im', meta: {} })
    assert.equal(webhook.listened, true)
    assert.equal(webhook.listened && webhook.observed, true, 'webhook 没有发信人，只能全收')
    assert.equal(webhook.listened && webhook.row, 'webhook', 'row 是 Policy 准入表的名字（家族）')
    assert.equal(chat.listened && chat.observed, false, '群聊没被点名就不该进评估')
    assert.equal(im.listened && im.observed, false)
})

test('E2 关掉的来源：记 filtered 去向，事件仍然留档', async () => {
    const repo = new MemoryRepositories()
    const policy = buildTicketPolicy(policyFacts())
    const engine = new Engine({
        repo,
        policy: () => policy,
        scope: createTicketSourceScope({ disabled: ['webhook'] }),
        assessor: { request: () => {} },
        executor: noExecutor(),
        outbox: noOutbox(),
    })
    const cursors = new SqliteTicketCursorStore(':memory:')
    const ingest = createTicketSources({ engine, cursors })
    const result = ingest.ingest(webhookEvent())
    assert.equal(result.status, 'filtered')
    assert.equal(result.received, 'filtered')
    // 事件仍然入库：事后要能回答「当时为什么没动」
    const stored = repo.triggers.get('webhook:mes:alarm-1')
    assert.ok(stored !== undefined)
    assert.equal(repo.triggers.disposition('webhook:mes:alarm-1')?.filtered?.code, 'sourceDisabled')
    assert.equal(cursors.list().length, 1, 'filtered 也是「已送达引擎」，水位要推（见装配层注释）')
    cursors.close()
})

test('E3 家族名也认；可以额外把某个来源设成全收', () => {
    const scope = createTicketSourceScope({ disabled: ['webhook:mes'] })
    const exact = scope.scope({ source: 'webhook:mes', meta: {} })
    const family = scope.scope({ source: 'webhook:ci', meta: {} })
    assert.equal(exact.listened, false, '精确 key 关掉')
    assert.equal(family.listened, true, '只关了 mes，没关整个 webhook 家族')

    const all = createTicketSourceScope({ receiveAll: ['chat'] })
    assert.equal(all.scope({ source: 'chat', meta: {} }).listened, true)
    const chat = all.scope({ source: 'chat', meta: {} })
    assert.equal(chat.listened && chat.observed, true)
})

// ---------- F. 端到端：真引擎 ----------

const POOL: MatchCandidate[] = [
    { id: 'ops-1', name: '张三', capabilityTags: ['产线', '设备维护', '冷却泵'], role: '设备运维', persona: '负责产线设备维护', activeTasks: 0, successRate: null },
    { id: 'docs-1', name: '李四', capabilityTags: ['文案'], role: '内容运营', persona: '公众号内容', activeTasks: 0, successRate: null },
]

function policyFacts(over: Partial<TicketPolicyFacts> = {}): TicketPolicyFacts {
    return {
        paused: false,
        acceptMode: 'auto',
        enabledRules: ['mes-alarm'],
        evalTimeoutMs: 60_000,
        employee: { id: 'ops-1', name: '张三', active: true },
        sources: { ...DEFAULT_TICKET_ADMISSION },
        membership: {
            'webhook:mes': { humans: [], bots: ['plc'] },
            chat: { humans: ['user:0001'], bots: [] },
        },
        ...over,
    }
}

function noExecutor(): Executor {
    return { start: () => {}, deliver: () => {}, stop: () => {} }
}
function noOutbox(): Outbox {
    return { send: () => {}, status: () => 'pending', withdraw: () => {} }
}

/** 真 Engine + 真 Policy + 真判定 + 真位点：只有会话/IM 是替身。 */
async function e2e(over: Partial<TicketPolicyFacts> = {}) {
    const repo = new MemoryRepositories()
    const started: { ticketId: string; assignmentId: string }[] = []
    const ownerByTicket = new Map<string, string>()
    const cursors = new SqliteTicketCursorStore(':memory:')
    const facts = policyFacts(over)
    const policy = buildTicketPolicy(facts)
    const holder: { assessor: Assessor } = { assessor: { request: () => {} } }
    let tick = 0
    const now = (): string => new Date(Date.UTC(2026, 10, 1, 6, 0, tick++)).toISOString()
    const engine = new Engine({
        repo,
        policy: () => policy,
        scope: createTicketSourceScope(),
        assessor: { request: (value) => holder.assessor.request(value) },
        executor: {
            start: (ticket, assignment) => { started.push({ ticketId: ticket.id, assignmentId: assignment.id }) },
            deliver: () => {},
            stop: () => {},
        },
        outbox: noOutbox(),
        now,
    })
    const created = createTicketAssessor({
        engine,
        pool: async () => POOL,
        policy: () => policy,
        acceptMode: () => facts.acceptMode,
        owners: { setOwner: (ticketId, employeeId) => ownerByTicket.set(ticketId, employeeId) },
        rank: (text, pool, limit) => matchRank(text, pool, limit),
        baseline: () => 0.25,
        now,
    })
    holder.assessor = created.assessor
    const ingest = createTicketSources({
        engine,
        cursors,
        now,
        storedTrigger: (id) => repo.triggers.get(id) !== undefined,
    })
    return { repo, engine, created, cursors, ingest, started, ownerByTicket, facts }
}

test('F1 webhook 告警 → 真的建单并派给运维（inferred + auto + 规则命中）', async () => {
    const ctx = await e2e()
    const result = ctx.ingest.ingest(webhookEvent({ eventId: 'alarm-7', text: '产线3号冷却泵温度超温告警，请处理' }))
    assert.equal(result.status, 'stored')
    await ctx.created.settle()

    const tickets = ctx.repo.tickets.list()
    assert.equal(tickets.length, 1)
    const ticket = tickets[0]!
    assert.equal(ticket.mandate.strength, 'inferred', '告警不是人指派')
    assert.equal(ctx.ownerByTicket.get(ticket.id), 'ops-1')
    assert.equal(ctx.started.length, 1)
    assert.equal(result.advanced, true)
    ctx.cursors.close()
})

test('F2 同一条告警重投 → duplicate，不会建第二张工单', async () => {
    const ctx = await e2e()
    ctx.ingest.ingest(webhookEvent({ eventId: 'alarm-7', text: '产线3号冷却泵温度超温告警，请处理' }))
    await ctx.created.settle()
    const again = ctx.ingest.ingest(webhookEvent({ eventId: 'alarm-7', text: '产线3号冷却泵温度超温告警，请处理' }))
    assert.equal(again.status, 'duplicate')
    await ctx.created.settle()
    assert.equal(ctx.repo.tickets.list().length, 1)
    assert.equal(ctx.started.length, 1)
    ctx.cursors.close()
})

test('F3 比水位旧的告警 → 不建单（乱序回灌不许复活旧事）', async () => {
    const ctx = await e2e()
    ctx.ingest.ingest(webhookEvent({ eventId: 'alarm-8', at: T1, text: '产线3号冷却泵温度超温告警' }))
    await ctx.created.settle()
    const stale = ctx.ingest.ingest(webhookEvent({ eventId: 'alarm-7', at: T0, text: '产线3号冷却泵温度超温告警' }))
    assert.equal(stale.status, 'stale')
    await ctx.created.settle()
    assert.equal(ctx.repo.tickets.list().length, 1)
    ctx.cursors.close()
})

test('F4 群聊 @ 员工 → explicit 建单派给他；重投不建第二张', async () => {
    const ctx = await e2e()
    const events = chatSourceEvents({
        teamId: 'team-1',
        messageId: 'msg-42',
        at: T0,
        text: '<at id="docs-1">李四</at> 帮忙写篇新品推文',
        senderId: 'user:0001',
        senderKind: 'human',
        addressedEmployeeIds: ['docs-1'],
    })
    const [result] = ctx.ingest.ingestAll(events)
    assert.equal(result!.status, 'stored')
    await ctx.created.settle()

    const tickets = ctx.repo.tickets.list()
    assert.equal(tickets.length, 1)
    assert.equal(tickets[0]!.mandate.strength, 'explicit', '人点了名 = 人已决定，不受接单模式限制')
    assert.equal(ctx.ownerByTicket.get(tickets[0]!.id), 'docs-1', '必须派给被点的人，不是打分第一的张三')

    const again = ctx.ingest.ingestAll(events)
    assert.equal(again[0]!.status, 'duplicate')
    await ctx.created.settle()
    assert.equal(ctx.repo.tickets.list().length, 1)
    ctx.cursors.close()
})

test('F5 接单模式 observe：判定为「本可接」但不建单（默认档不许自作主张）', async () => {
    const ctx = await e2e({ acceptMode: 'observe' })
    ctx.ingest.ingest(webhookEvent({ eventId: 'alarm-9', text: '产线3号冷却泵温度超温告警，请处理' }))
    await ctx.created.settle()
    assert.equal(ctx.repo.tickets.list().length, 0, 'observe 只记录')
    const decision = ctx.repo.decisions.byThread('webhook:mes:line3')[0]!
    assert.equal(decision.kind, 'ignore')
    assert.equal(decision.audit?.['wouldAccept'], true, '但要留下「本可接」的证据')
    assert.equal(decision.audit?.['mode'], 'observe')
    ctx.cursors.close()
})
