/**
 * token 用量账本读侧（2026-11-26 用户实报「审计里输入/输出 token 都是 0」）。
 *
 * 根因：账本老版本 `days[*].bySession[sessionId]` 只存会话 **total**，而 `days[*].input/output`
 * 是**日级**合计。读侧当年为了凑分项，只能在「某日恰好只有一条会话」时才把日级分项归给它；
 * 一天里有两条以上会话的日子，所有会话的输入/输出都成了 0，而合计有值 —— 看着就像没消耗。
 *
 * 现在账本升级成 `{ total, input, output }`（用量记账端 usage.ts），读侧要：
 *   ① 新格式直接取真分项；
 *   ② 老格式（裸数字）不伪造，把 `inputAvailable` 置 false（UI 显示「—」而不是 0）；
 *   ③ 老格式那条「单会话日」的历史补丁继续有效（老数据只能这么救）。
 *
 * 跑法：先编译后端 dist，再 `node --test tests/task-usage.test.ts`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aggregateTaskUsage, readSessionUsage } from '../dasep-modules/dasep-employee/backend/dist/task-usage.js'

/** 把 `~/.dasep/dasep-token-usage.json` 指到临时目录（读侧按 homedir 找账本）。 */
async function withLedger<T>(file: unknown, fn: () => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-task-usage-'))
    const prevHome = process.env.HOME
    const prevProfile = process.env.USERPROFILE
    const prevData = process.env.DASEP_DATA_DIR
    mkdirSync(join(dir, '.dasep'), { recursive: true })
    writeFileSync(join(dir, '.dasep', 'dasep-token-usage.json'), JSON.stringify(file), 'utf8')
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    // 数据根也指过去，避免真实 ~/.dasep 抢先命中（candidates 顺序里它在中间）。
    process.env.DASEP_DATA_DIR = dir
    try {
        return await fn()
    } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
        if (prevProfile === undefined) delete process.env.USERPROFILE
        else process.env.USERPROFILE = prevProfile
        if (prevData === undefined) delete process.env.DASEP_DATA_DIR
        else process.env.DASEP_DATA_DIR = prevData
        rmSync(dir, { recursive: true, force: true })
    }
}

test('U1 新账本格式：会话分项直接可用', async () => {
    const ledger = await withLedger(
        {
            v: 1,
            days: {
                '2026-11-26': {
                    input: 300,
                    output: 30,
                    total: 330,
                    bySession: {
                        'session-a': { total: 200, input: 180, output: 20 },
                        'session-b': { total: 130, input: 120, output: 10 },
                    },
                    seen: [],
                },
            },
        },
        () => readSessionUsage(),
    )
    const a = ledger.get('session-a')
    assert.equal(a?.input, 180, 'input 必须取会话自己的分项，不能因为「一天多条会话」就丢成 0')
    assert.equal(a?.output, 20)
    assert.equal(a?.total, 200)
    assert.equal(a?.inputKnown, true)
})

test('U2 老账本格式：不伪造分项，inputKnown=false（UI 显示「—」）', async () => {
    const ledger = await withLedger(
        {
            v: 1,
            days: {
                '2026-11-20': {
                    input: 194790,
                    output: 5871,
                    total: 200661,
                    bySession: { 'session-x': 56595, 'session-y': 144066 },
                    seen: [],
                },
            },
        },
        () => readSessionUsage(),
    )
    const x = ledger.get('session-x')
    assert.equal(x?.total, 56595)
    assert.equal(x?.input, 0, '老账本没有会话分项，这里必须是 0 且被标记为不可信')
    assert.equal(x?.inputKnown, false)
})

test('U3 老账本 + 某日只有一条会话：沿用「日级分项归它」的历史补丁', async () => {
    const ledger = await withLedger(
        {
            v: 1,
            days: {
                '2026-11-21': {
                    input: 116564,
                    output: 1982,
                    total: 118546,
                    bySession: { 'session-only': 118546 },
                    seen: [],
                },
            },
        },
        () => readSessionUsage(),
    )
    const only = ledger.get('session-only')
    assert.equal(only?.input, 116564)
    assert.equal(only?.inputKnown, true)
})

test('U4 归到任务：任一会话有真分项 → 任务级 inputAvailable=true', async () => {
    const ledger = new Map([
        ['session-new', { input: 100, output: 10, total: 110, inputKnown: true }],
        ['session-old', { input: 0, output: 0, total: 500, inputKnown: false }],
    ])
    const out = aggregateTaskUsage(
        [
            { taskId: 'task-1', sessionId: 'session-new' },
            { taskId: 'task-1', sessionId: 'session-old' },
        ],
        ledger,
    )
    const u = out['task-1']
    assert.equal(u?.available, true)
    assert.equal(u?.total, 610)
    assert.equal(u?.inputAvailable, true, '有一条真分项就够了；另一条老账本不该把整行拉回「—」')
})

test('U5 全是老账本：任务级 inputAvailable=false（页面显示「—」，不是 0）', async () => {
    const ledger = new Map([['session-old', { input: 0, output: 0, total: 700, inputKnown: false }]])
    const out = aggregateTaskUsage([{ taskId: 'task-2', sessionId: 'session-old' }], ledger)
    const u = out['task-2']
    assert.equal(u?.available, true, '账本里有这条会话 → 合计可信')
    assert.equal(u?.total, 700)
    assert.equal(u?.inputAvailable, false, '分项不可信，UI 必须显示「—」')
})
