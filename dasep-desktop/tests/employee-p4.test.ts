/**
 * P4 增量测试：
 *  - S32 选型匹配纯函数（tokenize / 标签命中 / 负载 / 三策略 / policyOf 解析 routingPolicy）；
 *  - S33 `team_form` 工具（Lead 建群拉人 + 聊天室播报；非 Lead 被拒）；
 *  - M3 `routingPolicy` 首次被消费（策略与人数上限生效）。
 * 纯函数直读模块源码（matching.ts 零 import）；服务层走构建产物 dist（内部相对 import 为 .js）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ensureDigitalEmployeeSchema, createEmployeeStore, createTeamStore, createTaskBoardStore, createChatStore, createAuditStore, createEmployeeSessionStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt, type IAppDb } from '@dasep-ai/storage'
import {
    tokenizeGoal,
    scoreEmployee,
    loadScore,
    pickEmployees,
    policyOf,
    excludedByTags,
    MATCH_WEIGHTS,
    type MatchCandidate,
} from '../../dasep-modules/dasep-employee/backend/dist/matching.js'
// 服务层与工具层含相对 import（'./matching.js'）→ 走 dist 产物（已 tsc 构建）。
import { matchEmployeesForGoal, matchTeamMemberForGoal } from '../../dasep-modules/dasep-employee/backend/dist/employee-matcher.js'
import { createEmployeeCollabTools } from '../../dasep-modules/dasep-employee/backend/dist/employee-collab-tools.js'

/** 建临时库（每用例独立；用完关闭并删目录）。 */
async function withDb(fn: (db: IAppDb) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-p4-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    try {
        await db.open()
        await ensureDigitalEmployeeSchema(db)
        await fn(db)
    } finally {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
}

function candidate(over: Partial<MatchCandidate> & { id: string; name: string }): MatchCandidate {
    return {
        capabilityTags: [],
        role: null,
        persona: null,
        activeTasks: 0,
        successRate: null,
        ...over,
    }
}

// ---------------------------------------------------------------------------
// S32 · 纯函数
// ---------------------------------------------------------------------------

test('S32：tokenizeGoal 中文 2-gram + 英文词（去重）', () => {
    const tokens = tokenizeGoal('内容运营 Content-Ops')
    assert.ok(tokens.includes('content-ops'), `英文词应保留：${tokens.join(',')}`)
    assert.ok(tokens.includes('内容') && tokens.includes('运营'), '中文 2-gram 应产出 内容/运营')
})

test('S32：标签命中优先于无标签；职责关键词作为兜底信号', () => {
    const goal = '写一篇内容运营方案'
    const tagged = scoreEmployee(goal, candidate({ id: 'a', name: '内容运营', capabilityTags: ['内容运营'] }))
    const keyword = scoreEmployee(goal, candidate({ id: 'b', name: '文案', role: '内容运营专员' }))
    const plain = scoreEmployee(goal, candidate({ id: 'c', name: '财务', capabilityTags: ['财务'] }))
    assert.ok(tagged.score > keyword.score, `标签命中(${tagged.score}) 应高于关键词命中(${keyword.score})`)
    assert.ok(keyword.score > plain.score, `关键词命中(${keyword.score}) 应高于完全不相关(${plain.score})`)
    assert.ok(tagged.reasons.some((r) => r.includes('标签命中')), 'reasons 应说明标签命中')
    assert.ok(plain.reasons.some((r) => r.includes('无语义标签命中')))
})

test('S32：负载越高分越低；≥LOAD_FULL 归零', () => {
    assert.equal(loadScore(0), 1)
    assert.ok(loadScore(2) < 1 && loadScore(2) > 0)
    assert.equal(loadScore(5), 0)
    assert.equal(loadScore(99), 0, '超饱和不为负')
    const idle = scoreEmployee('做方案', candidate({ id: 'x', name: '闲', activeTasks: 0 }))
    const busy = scoreEmployee('做方案', candidate({ id: 'y', name: '忙', activeTasks: 5 }))
    assert.ok(idle.score > busy.score)
})

test('S32：三种策略排序（capability-match / least-loaded / round-robin）', () => {
    const pool: MatchCandidate[] = [
        candidate({ id: 'm1', name: '匹配强但忙', capabilityTags: ['内容运营'], activeTasks: 5 }),
        candidate({ id: 'm2', name: '匹配弱但闲', capabilityTags: ['财务'], activeTasks: 0 }),
        candidate({ id: 'm3', name: '居中', capabilityTags: ['运营'], activeTasks: 1 }),
    ]
    const byScore = pickEmployees('内容运营', pool, { strategy: 'capability-match', maxMembers: 1 })
    assert.equal(byScore[0]!.id, 'm1', '综合打分策略应选标签强命中者')

    const byLoad = pickEmployees('内容运营', pool, { strategy: 'least-loaded', maxMembers: 1 })
    assert.equal(byLoad[0]!.id, 'm2', 'least-loaded 应选最闲的')

    // round-robin：先按综合分排（m1 > m3 > m2），再从 cursor 轮转起点取。
    const rr0 = pickEmployees('内容运营', pool, { strategy: 'round-robin', maxMembers: 1, cursor: 0 })
    const rr2 = pickEmployees('内容运营', pool, { strategy: 'round-robin', maxMembers: 1, cursor: 2 })
    assert.equal(rr0[0]!.id, 'm1')
    assert.equal(rr2[0]!.id, 'm2', 'cursor=2 → 从排第 3 的 m2 开始轮转')
})

test('S32：空池 / 全排除 → 空数组（不抛）', () => {
    assert.deepEqual(pickEmployees('做任何事', []), [])
    assert.deepEqual(pickEmployees('做任何事', [candidate({ id: 'a', name: 'A' })], { excludeIds: ['a'] }), [])
})

test('S32：权重和为 1（改权重需同步单测）', () => {
    const sum = MATCH_WEIGHTS.tags + MATCH_WEIGHTS.keyword + MATCH_WEIGHTS.load + MATCH_WEIGHTS.success
    assert.ok(Math.abs(sum - 1) < 1e-9, `权重和应为 1，实际 ${sum}`)
})

// ---------------------------------------------------------------------------
// M3 · routingPolicy 解析（此前是死字段，P4 首次消费）
// ---------------------------------------------------------------------------

test('M3：policyOf 解析 routingPolicy（合法值 / 非法回落 / excludeTags）', () => {
    const d = policyOf(undefined)
    assert.equal(d.strategy, 'capability-match')
    assert.equal(d.maxMembers, 3)

    const ok = policyOf({ strategy: 'least-loaded', maxMembers: 5, excludeTags: ['lead'] })
    assert.equal(ok.strategy, 'least-loaded')
    assert.equal(ok.maxMembers, 5)
    assert.deepEqual(ok.excludeTags, ['lead'])

    const bad = policyOf({ strategy: '瞎写', maxMembers: 999, excludeTags: 'not-array' })
    assert.equal(bad.strategy, 'capability-match', '非法策略回落默认')
    assert.equal(bad.maxMembers, 3, '越界人数回落默认')
    assert.deepEqual(bad.excludeTags, [], '错误类型回落空')

    assert.equal(excludedByTags(candidate({ id: 'l', name: 'L', capabilityTags: ['lead'] }), ['lead']), true)
    assert.equal(excludedByTags(candidate({ id: 'w', name: 'W', capabilityTags: ['内容'] }), ['lead']), false)
})

// ---------------------------------------------------------------------------
// S32/S33 · 服务层与 team_form 工具（真库）
// ---------------------------------------------------------------------------

test('S32：matchEmployeesForGoal 按标签挑人；excludeIds 生效', async () => {
    await withDb(async (db) => {
        const employees = createEmployeeStore(db)
        const teams = createTeamStore(db)
        const taskBoard = createTaskBoardStore(db)
        const a = await employees.upsert({ name: '内容运营', capabilityTags: ['内容运营', '文案'] })
        await employees.upsert({ name: '财务分析', capabilityTags: ['财务', '报表'] })
        const picks = await matchEmployeesForGoal({ employees, teams, taskBoard }, '写一篇内容运营方案', { maxMembers: 1 })
        assert.equal(picks[0]!.id, a.id, '应挑中标签命中的内容运营')

        const excluded = await matchEmployeesForGoal({ employees, teams, taskBoard }, '写一篇内容运营方案', {
            maxMembers: 3,
            excludeIds: [a.id],
        })
        assert.ok(!excluded.some((p) => p.id === a.id), 'excludeIds 应排除指定员工')
    })
})

test('S32：matchTeamMemberForGoal 优先团队成员；空团队降级全库', async () => {
    await withDb(async (db) => {
        const employees = createEmployeeStore(db)
        const teams = createTeamStore(db)
        const taskBoard = createTaskBoardStore(db)
        const inTeam = await employees.upsert({ name: '团队内内容', capabilityTags: ['内容运营'] })
        await employees.upsert({ name: '团队外大牛', capabilityTags: ['内容运营', '增长'] })
        const team = await teams.upsert({ name: '市场团队', members: [{ memberType: 'employee', employeeId: inTeam.id }] })

        const hit = await matchTeamMemberForGoal({ employees, teams, taskBoard }, '内容运营方案', team.id)
        assert.equal(hit?.id, inTeam.id, '应优先挑团队成员')

        const emptyTeam = await teams.upsert({ name: '空团队' })
        const fallback = await matchTeamMemberForGoal({ employees, teams, taskBoard }, '内容运营方案', emptyTeam.id)
        assert.ok(fallback !== undefined, '空团队应降级为全库挑人（否则派不出任务）')
    })
})

test('S32：语义标签写入链路 —— 市场模板 seed → 读出 → 采纳后落到员工', async () => {
    await withDb(async (db) => {
        const { createEmployeeMarketStore } = await import('../../dasep-modules/dasep-employee/backend/dist/db/index.js')
        const market = createEmployeeMarketStore(db)
        const employees = createEmployeeStore(db)
        const inserted = await market.seedTemplates([
            { name: '内容运营', role: '内容', persona: '人设', capabilityTags: ['内容运营', '文案'] },
        ])
        assert.equal(inserted, 1)
        const items = await market.listMarket()
        const tpl = items[0]!
        assert.deepEqual(tpl.capabilityTags, ['内容运营', '文案'], '市场记录应带语义标签')

        // 采纳 → 员工继承标签（否则选人只剩关键词兜底信号）
        const created = await employees.upsert({
            name: tpl.name,
            role: tpl.role,
            persona: tpl.persona,
            capabilityAllowlist: tpl.capabilityAllowlist,
            capabilityTags: tpl.capabilityTags ?? [],
            marketTemplateId: tpl.id,
        })
        const got = await employees.get(created.id)
        assert.deepEqual(got?.capabilityTags, ['内容运营', '文案'])
    })
})

test('S33：team_form —— Lead 可建群拉人并播报；非 Lead 被拒', async () => {
    await withDb(async (db) => {
        const employees = createEmployeeStore(db)
        const teams = createTeamStore(db)
        const taskBoard = createTaskBoardStore(db)
        const chat = createChatStore(db)
        const audit = createAuditStore(db)
        const sessionStore = createEmployeeSessionStore(db)

        const lead = await employees.upsert({ name: '系统协调者', kind: 'lead', isBuiltin: true })
        const worker = await employees.upsert({ name: '内容运营', capabilityTags: ['内容运营'] })
        const other = await employees.upsert({ name: '财务分析', capabilityTags: ['财务'] })

        // 会话映射：lead-sess → lead，worker-sess → 普通员工
        await sessionStore.record(lead.id, 'lead-sess')
        await sessionStore.record(worker.id, 'worker-sess')

        const mailboxStub = {
            send: async () => ({ delivered: true }),
            dispatchTask: async () => ({ accepted: true }),
        } as never
        const tools = createEmployeeCollabTools({
            employees,
            teams,
            sessionStore,
            taskBoard,
            chat,
            mailbox: mailboxStub,
            audit,
        })
        const teamForm = tools.find((t) => t.name === 'team_form')
        assert.ok(teamForm !== undefined, 'team_form 工具应注册')

        // ① 非 Lead 调用 → 被拒（不建群）
        const denied = (await teamForm!.execute({ goal: '做内容运营方案' }, { agent: { id: 'worker-sess' } })) as { ok: boolean; error: string }
        assert.equal(denied.ok, false)
        assert.match(denied.error, /只有团队 Lead/)
        assert.equal((await teams.list()).length, 0, '被拒时不应创建团队')

        // ② Lead 调用 → 建群 + 拉人 + 播报
        const ok = (await teamForm!.execute({ goal: '做内容运营方案', maxMembers: 1 }, { agent: { id: 'lead-sess' } })) as string
        assert.match(ok, /已组建团队/)
        const created = await teams.list()
        assert.equal(created.length, 1)
        const team = created[0]!
        assert.equal(team.leadEmployeeId, lead.id, 'Lead 应成为团队 Lead')
        assert.ok(team.members.some((m) => m.employeeId === worker.id), '应拉入标签命中的员工')
        assert.equal(team.members.length, 1, 'maxMembers=1 → 只拉最合适的一人')
        assert.ok(!team.members.some((m) => m.employeeId === other.id), '不相关员工（财务）不应被拉入')
        const msgs = await chat.listByTeam(team.id, { limit: 20 })
        assert.equal(msgs.length, 1, '应有且仅有一条播报消息')
        assert.match(msgs[0]!.content, /已组建团队/)
        const logs = await audit.list({ action: 'team/auto-form' })
        assert.equal(logs.length, 1, '应留审计 team/auto-form')

        // ③ 非员工会话 → 被拒
        const noIdentity = (await teamForm!.execute({ goal: '做方案' }, { agent: { id: 'unknown-sess' } })) as { ok: boolean }
        assert.equal(noIdentity.ok, false)
    })
})
