import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    checkLoop,
    noteLoopTurn,
} from '../dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/loop-breaker.ts'

test('交替 write/read 重复 3 个周期（6 次）在第 6 次被拦截', () => {
    const S = 'LB-alt'
    noteLoopTurn(S, 1)
    let res = { blocked: false }
    for (let i = 0; i < 6; i++) {
        const tool = i % 2 === 0 ? 'write' : 'read'
        res = checkLoop(S, tool, { path: '1.txt', content: 'x' })
    }
    assert.equal(res.blocked, true)
})

test('连续相同工具+同参 3 次被拦截（第 3 次）', () => {
    const S = 'LB-seq'
    noteLoopTurn(S, 1)
    let res = { blocked: false }
    for (let i = 0; i < 3; i++) res = checkLoop(S, 'write', { path: 'a' })
    assert.equal(res.blocked, true)
})

test('非重复序列（参数递变）不误伤', () => {
    const S = 'LB-mix'
    noteLoopTurn(S, 1)
    let res = { blocked: true }
    for (let i = 0; i < 8; i++) res = checkLoop(S, 'tool', { n: i })
    assert.equal(res.blocked, false)
})

test('单回合硬上限：同回合 51 次调用（参数各不相同）被拦截', () => {
    const S = 'LB-cap'
    noteLoopTurn(S, 1)
    let res = { blocked: false }
    for (let i = 0; i < 51; i++) res = checkLoop(S, 'write', { n: i })
    assert.equal(res.blocked, true)
})

test('回合边界（turn 变化）重置本回合历史，不误伤新回合', () => {
    const S = 'LB-turn'
    noteLoopTurn(S, 1)
    for (let i = 0; i < 3; i++) checkLoop(S, 'write', { path: 'a' }) // 回合1内已触发循环
    noteLoopTurn(S, 2) // 新回合
    const after = checkLoop(S, 'write', { path: 'a' }) // 新回合从 0 开始，不拦截
    assert.equal(after.blocked, false)
})

test('无 sessionId 时一律放行（不区分会话则宁可漏判）', () => {
    const res = checkLoop(undefined, 'write', { path: 'a' })
    assert.equal(res.blocked, false)
})

test('对象参数 key 顺序不同视为相同调用（稳定 key）', () => {
    const S = 'LB-key'
    noteLoopTurn(S, 1)
    const a = checkLoop(S, 'write', { path: 'a', mode: 'w' })
    const b = checkLoop(S, 'write', { mode: 'w', path: 'a' }) // key 顺序不同
    const c = checkLoop(S, 'write', { path: 'a', mode: 'w' })
    assert.equal(a.blocked, false)
    assert.equal(b.blocked, false)
    assert.equal(c.blocked, true) // 第三次连续相同
})
