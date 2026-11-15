/**
 * DSH 会话列表状态机回归（取代原 §4.1 指纹/复用窗口测试）。
 *
 * 测的是 `dsh/sessionList.ts` —— 从 vendor `ClientSessions` 移植来的那套语义：
 * 1) `applyMutation` 的五条规则（blank 只降不升、cwd 只补不覆盖、status 清 blank、activity 只增）；
 * 2) `mergeOrderedBaseline` 保序合并；
 * 3) 状态机的「变更日志重放」：拉取在途时到达的推送不会被随后落地的基线覆盖。
 *
 * 纯函数 + 无 RPC / DOM / React 依赖，`node --test` 直接跑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    applyMutation,
    createDshSessionList,
    mergeOrderedBaseline,
    type DshSessionRow,
} from '../dasep-component/src/chat-view/store/dsh/sessionList.ts'
import {
    nextUnchangedStreak,
    reuseWindowMs,
    sessionListFingerprint,
    shouldSkipRefresh,
} from '../dasep-component/src/chat-view/store/sessionListThrottle.ts'

function row(id: string, patch: Partial<DshSessionRow> = {}): DshSessionRow {
    return { sessionId: id, updatedAt: 1000, running: false, blank: false, ...patch }
}

test('upsert：blank 只降不升，running 覆盖，cwd 只补不覆盖', () => {
    const rows = [row('s1', { blank: false, cwd: 'E:/p', running: false })]

    // 陈旧推送（blank=true）不能把已露面的会话重新藏起来。
    const lowered = applyMutation(rows, { kind: 'upsert', item: row('s1', { blank: true, running: true }) })
    assert.equal(lowered[0]?.blank, false, 'blank 只降不升')
    assert.equal(lowered[0]?.running, true, 'running 按推送覆盖')

    // cwd 已有值：推送带来的另一个 cwd 不覆盖（元数据只补不改）。
    const kept = applyMutation(rows, { kind: 'upsert', item: row('s1', { cwd: 'E:/other' }) })
    assert.equal(kept[0]?.cwd, 'E:/p')

    // cwd 缺失：补上。
    const filled = applyMutation([row('s2')], { kind: 'upsert', item: row('s2', { cwd: 'E:/p' }) })
    assert.equal(filled[0]?.cwd, 'E:/p')

    // 无实质变化返回原引用（上层据此跳过重渲染）。
    assert.equal(applyMutation(rows, { kind: 'upsert', item: row('s1', { blank: false, running: false }) }), rows)
})

test('status：running=true 清 blank；running=false 只清运行态', () => {
    const rows = [row('s1', { blank: true, running: false })]

    const started = applyMutation(rows, { kind: 'status', sessionId: 's1', running: true })
    assert.equal(started[0]?.running, true)
    assert.equal(started[0]?.blank, false, '跑起来即不再空白')

    const stopped = applyMutation(started, { kind: 'status', sessionId: 's1', running: false })
    assert.equal(stopped[0]?.running, false)
    assert.equal(stopped[0]?.blank, false, 'blank 不回弹')
})

test('activity：updatedAt 只前进，乱序/重复帧不倒退', () => {
    const rows = [row('s1', { updatedAt: 2000 })]
    const ignored = applyMutation(rows, { kind: 'activity', sessionId: 's1', updatedAt: 1500 })
    assert.equal(ignored[0]?.updatedAt, 2000, '小值被忽略')
    const forward = applyMutation(rows, { kind: 'activity', sessionId: 's1', updatedAt: 3000 })
    assert.equal(forward[0]?.updatedAt, 3000)
})

test('mergeOrderedBaseline：保留已显示顺序，只插入新身份，删除基线缺失者', () => {
    const current = [row('a', { updatedAt: 3 }), row('b', { updatedAt: 2 }), row('c', { updatedAt: 1 })]
    const baseline = [row('b', { updatedAt: 9 }), row('new', { updatedAt: 8 }), row('a', { updatedAt: 7 })]

    const merged = mergeOrderedBaseline(current, baseline, (r) => r.sessionId)
    assert.deepEqual(
        merged.map((r) => r.sessionId),
        ['new', 'a', 'b'],
        'c 被移除；new 插在「最近的后继已知项 a」之前；a/b 相对顺序不动',
    )
    assert.equal(merged[1]?.updatedAt, 7, '值取基线值')
})

test('状态机：拉取在途时到达的推送，不会被随后落地的基线覆盖', async () => {
    // 第一次基线先到（建立 s1），第二次基线延迟 —— 在途期间来一条 status 推送。
    const pending: Array<(rows: DshSessionRow[]) => void> = []
    const list = createDshSessionList<DshSessionRow>({
        fetch: () => new Promise((resolve) => {
            pending.push(resolve)
        }),
        onChange: () => {},
    })

    const first = list.refresh()
    pending[0]?.([row('s1', { running: false, updatedAt: 1000 })])
    await first
    assert.equal(list.rows()[0]?.running, false)

    const second = list.refresh()
    list.record({ kind: 'status', sessionId: 's1', running: true })
    assert.equal(list.rows()[0]?.running, true, '推送立即生效')

    // 基线落地时 s1 仍是旧的 running=false —— 必须把在途 mutation 重放上去。
    pending[1]?.([row('s1', { running: false, updatedAt: 1000 })])
    await second
    assert.equal(list.rows()[0]?.running, true, '基线不覆盖在途推送')
    assert.equal(list.phase(), 'ready')
})

test('状态机：单飞 —— 并发 refresh 只拉一次', async () => {
    let calls = 0
    const list = createDshSessionList<DshSessionRow>({
        fetch: async () => {
            calls++
            return [row('s1')]
        },
        onChange: () => {},
    })

    await Promise.all([list.refresh(), list.refresh(), list.refresh()])
    assert.equal(calls, 1)
})

test('状态机：首拉是 pending（基线即权威全集），之后走保序合并', async () => {
    const list = createDshSessionList<DshSessionRow>({
        fetch: async () => [row('s1', { updatedAt: 1 }), row('s2', { updatedAt: 2 })],
        onChange: () => {},
    })

    await list.refresh()
    assert.equal(list.phase(), 'ready')
    assert.deepEqual(list.rows().map((r) => r.sessionId), ['s1', 's2'])
})

test('降级路径节流：复用窗口阶梯 0/1.5/4/10/20s，force 与高频永不跳过', () => {
    assert.equal(reuseWindowMs(0), 0)
    assert.equal(reuseWindowMs(1), 1_500)
    assert.equal(reuseWindowMs(2), 4_000)
    assert.equal(reuseWindowMs(3), 10_000)
    assert.equal(reuseWindowMs(9), 20_000, '封顶 20s')

    assert.equal(shouldSkipRefresh({ force: true, highFrequency: false, unchangedStreak: 5, elapsedMs: 10 }), false)
    assert.equal(shouldSkipRefresh({ force: false, highFrequency: true, unchangedStreak: 5, elapsedMs: 10 }), false)
    assert.equal(shouldSkipRefresh({ force: false, highFrequency: false, unchangedStreak: 0, elapsedMs: 10 }), false)
    assert.equal(shouldSkipRefresh({ force: false, highFrequency: false, unchangedStreak: 2, elapsedMs: 1_000 }), true)
})

test('降级路径节流：指纹只看消费面，projections 抖动不算变化', () => {
    const a = [row('s1'), row('s2', { cwd: 'E:/p' })]
    const b = [row('s1'), { ...row('s2', { cwd: 'E:/p' }), projections: { tokenUsage: { total: 1 } } }]
    assert.equal(sessionListFingerprint(a), sessionListFingerprint(b))
    assert.notEqual(sessionListFingerprint([row('s1', { running: true })]), sessionListFingerprint([row('s1')]))
    assert.equal(nextUnchangedStreak(2, sessionListFingerprint(a), sessionListFingerprint(a)), 3)
    assert.equal(nextUnchangedStreak(2, sessionListFingerprint(a), sessionListFingerprint([row('s1')])), 0)
})
