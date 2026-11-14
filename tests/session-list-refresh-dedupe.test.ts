/**
 * §4.1 R1/R2/R4 回归：会话列表刷新「数据没变就别重复搬运」的抑制策略。
 *
 * 只测纯决策（sessionListThrottle.ts），不需要 RPC / DOM / React。
 * 最后一组用抓包（localhost.har）实测的 9 个时间点跑一遍，直接量化收益。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    nextUnchangedStreak,
    reuseWindowMs,
    sessionListFingerprint,
    shouldSkipRefresh,
} from '../dasep-component/src/chat-view/store/sessionListThrottle.ts'
import type { SessionListItem } from '../dasep-component/src/chat-view/services/types.ts'

function item(id: string, patch: Partial<SessionListItem> = {}): SessionListItem {
    return { sessionId: id, updatedAt: 1000, running: false, blank: false, ...patch }
}

test('复用窗口阶梯：未变越多越保守，封顶 20s；刚变化不抑制', () => {
    assert.equal(reuseWindowMs(0), 0)
    assert.equal(reuseWindowMs(1), 1_500)
    assert.equal(reuseWindowMs(2), 4_000)
    assert.equal(reuseWindowMs(3), 10_000)
    assert.equal(reuseWindowMs(4), 20_000)
    assert.equal(reuseWindowMs(99), 20_000, '封顶 20s：长期静止仍保证最多 20s 真拉一次')
})

test('指纹只认前端消费字段：projections 抖动不该触发重拉', () => {
    const a = [item('s1'), item('s2', { cwd: 'E:/p' })]
    const b = [item('s1'), item('s2', { cwd: 'E:/p' })]
    assert.equal(sessionListFingerprint(a), sessionListFingerprint(b))

    // DSH 的 session/list 实际附带 projections，但 SessionListItem 声明面不消费它；
    // 把额外字段塞进对象（模拟运行时 JSON）不影响指纹。
    const withProjection = [{ ...item('s1'), projections: { tokenUsage: { total: 1 } } }, item('s2', { cwd: 'E:/p' })]
    assert.equal(sessionListFingerprint(withProjection), sessionListFingerprint(a))

    assert.notEqual(sessionListFingerprint([item('s1', { running: true })]), sessionListFingerprint([item('s1')]))
    assert.notEqual(sessionListFingerprint([item('s1', { cwd: 'E:/q' })]), sessionListFingerprint([item('s1')]))
    assert.notEqual(sessionListFingerprint([item('s1', { updatedAt: 2000 })]), sessionListFingerprint([item('s1')]))
    assert.notEqual(sessionListFingerprint([item('s1')]), sessionListFingerprint([item('s1'), item('s2')]))
})

test('连续未变计数：首次建基线记 1，相同累加、变化立即归零', () => {
    assert.equal(nextUnchangedStreak(0, '', 'A'), 1)
    assert.equal(nextUnchangedStreak(1, 'A', 'A'), 2)
    assert.equal(nextUnchangedStreak(4, 'A', 'A'), 5)
    assert.equal(nextUnchangedStreak(0, 'A', 'B'), 0)
    assert.equal(nextUnchangedStreak(99, 'A', 'A'), 5, '计数封顶，避免无限增长')
})

test('shouldSkipRefresh：force / 高频轮询 / 无基线 一律不跳过', () => {
    const base = { force: false, highFrequency: false, unchangedStreak: 4, elapsedMs: 1_000 }
    assert.equal(shouldSkipRefresh(base), true, '静止期且间隔小于窗口 → 复用现有 state')

    assert.equal(shouldSkipRefresh({ ...base, force: true }), false, '写操作后必须立即真拉')
    assert.equal(shouldSkipRefresh({ ...base, highFrequency: true }), false, '3s running 轮询不能被合并')
    assert.equal(shouldSkipRefresh({ ...base, elapsedMs: Number.POSITIVE_INFINITY }), false, '首次无基线')
    assert.equal(shouldSkipRefresh({ ...base, unchangedStreak: 0 }), false, '刚发生过变化，保持最高灵敏度')
    assert.equal(shouldSkipRefresh({ ...base, elapsedMs: 25_000 }), false, '超过窗口 → 真拉')
})

/** 模拟一次成功请求后的状态推进（9 次响应全同，见文档 §1.2 的 sha1 证据）。 */
function tick(
    state: { lastSuccessAt: number; streak: number; fingerprint: string; requests: number },
    atMs: number,
    responseFingerprint: string,
    responseMs = 500,
    force = false,
): boolean {
    const elapsedMs = state.lastSuccessAt === 0 ? Number.POSITIVE_INFINITY : atMs - state.lastSuccessAt
    const skip = shouldSkipRefresh({
        force,
        highFrequency: false,
        unchangedStreak: state.streak,
        elapsedMs,
    })
    if (skip) return false
    state.requests += 1
    state.streak = nextUnchangedStreak(state.streak, state.fingerprint, responseFingerprint)
    state.fingerprint = responseFingerprint
    state.lastSuccessAt = atMs + responseMs
    return true
}

test('HAR 实测 9 个时间点：session/list 9 次 → 5 次（R2/R4）', () => {
    // localhost.har 中「三件套」被触发的相对时刻（ms），9 次响应字节级相同。
    const events = [0, 1_332, 17_684, 42_735, 55_173, 57_678, 59_856, 60_608, 105_648]
    const state = { lastSuccessAt: 0, streak: 0, fingerprint: '', requests: 0 }
    for (const at of events) tick(state, at, 'SAME')
    assert.equal(state.requests, 5, '启动期第 2 组与 57~60s 那一簇被合并；其余按阶梯退避')
    assert.ok(state.requests < 9)
})

test('数据一变立即恢复灵敏度：下一拍不再被窗口挡住', () => {
    const state = { lastSuccessAt: 0, streak: 0, fingerprint: '', requests: 0 }
    tick(state, 0, 'A')          // 建立基线 streak=1
    tick(state, 5_000, 'A')      // 相同 → streak=2（窗口 4s）
    tick(state, 10_000, 'A')     // 相同 → streak=3（窗口 10s）
    assert.equal(state.requests, 3)
    // 写操作在源码里传 force:true —— 绕过窗口、立即真拉，并拿到变化后的新内容。
    tick(state, 10_700, 'B', 500, true)
    assert.equal(
        shouldSkipRefresh({ force: true, highFrequency: false, unchangedStreak: 3, elapsedMs: 10 }),
        false,
    )
    assert.equal(state.requests, 4, 'force 刷新不被复用窗口挡住')
    assert.equal(state.streak, 0, '变化后连续未变计数归零，下一拍保持最高灵敏度')
})
