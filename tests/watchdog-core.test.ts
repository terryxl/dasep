/**
 * watchdog-core 单元测试 —— 守住「三段式」判定语义（任务中心看门狗与数字员工 SLA 看门狗共用的核心）。
 * 原实现只靠 scratch smoke 测过，这里补全三段式 + 三级信号 + 声明文案的回归。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  evaluateWatchLevel,
  formatMs,
  type WatchThresholds,
  type WatchObservables,
} from '@dasep-ai/common'

const TH: WatchThresholds = {
  outputStallMs: 2 * 60 * 1000, // 2min
  progressStallMs: 3 * 60 * 1000, // 3min
  escalateMs: 9 * 60 * 1000, // 3 × 3min
  deadlineMs: 30 * 60 * 1000, // 30min
}

const NOW = 1_000_000_000_000

/** 构造观测值：给定三个 idle 时长（ms）与是否见过进展语义。 */
function obs(outputIdle: number, progressIdle: number, hasProgress: boolean, startedAgo = 0): WatchObservables {
  return {
    startedAt: NOW - startedAgo,
    lastOutputAt: NOW - outputIdle,
    lastProgressAt: NOW - progressIdle,
    hasProgress,
  }
}

test('formatMs 中文人话', () => {
  assert.equal(formatMs(5000), '5 秒')
  assert.equal(formatMs(30_000), '30 秒')
  assert.equal(formatMs(3 * 60_000), '3 分钟')
  assert.equal(formatMs(90 * 60_000), '1.5 小时')
})

test('① 容忍期：输出与进展都正常 → ok', () => {
  const r = evaluateWatchLevel(obs(10_000, 10_000, true), TH, NOW)
  assert.equal(r.level, 'ok')
  assert.equal(r.reason, '')
})

test('② 告警期（有进展语义）：输出停 > 2min 且进展也停 > 3min → stale', () => {
  const r = evaluateWatchLevel(obs(3 * 60_000, 4 * 60_000, true), TH, NOW)
  assert.equal(r.level, 'stale')
  assert.match(r.reason, /无输出/)
  assert.match(r.reason, /进展停/)
})

test('② 告警期（无进展语义）：只需输出停 > 2min → stale（不要求进展也停）', () => {
  const r = evaluateWatchLevel(obs(3 * 60_000, 4 * 60_000, false), TH, NOW)
  assert.equal(r.level, 'stale')
  assert.match(r.reason, /无输出/)
  assert.ok(!r.reason.includes('进展停'))
})

test('② 仅输出停但未超 progressStall → 仍 ok（避免误报）', () => {
  // 输出停 3min（>2min）但进展只停 1min（<3min）且 hasProgress → 第二段不成立 → ok
  const r = evaluateWatchLevel(obs(3 * 60_000, 60_000, true), TH, NOW)
  assert.equal(r.level, 'ok')
})

test('③ 劝退（有进展语义）：进展停滞 > 9min → overdue（不因输出而动）', () => {
  // 进展停 10min（> escalateMs 9min），输出也停；hasProgress=true
  const r = evaluateWatchLevel(obs(10 * 60_000, 10 * 60_000, true), TH, NOW)
  assert.equal(r.level, 'overdue')
  assert.match(r.reason, /进展停滞/)
})

test('③ 无进展语义时永不因 S2 升 overdue', () => {
  // hasProgress=false，进展停滞再久也不该 overdue（只可能 stale）
  const r = evaluateWatchLevel(obs(10 * 60_000, 10 * 60_000, false), TH, NOW)
  assert.equal(r.level, 'stale')
})

test('③ 超期优先于一切：运行 > 30min → overdue（不管停没停）', () => {
  const r = evaluateWatchLevel(obs(1000, 1000, true, 31 * 60_000), TH, NOW)
  assert.equal(r.level, 'overdue')
  assert.match(r.reason, /超过期限/)
})

test('声明文案：declared=true 时 reason 带「声明值」', () => {
  const r = evaluateWatchLevel(obs(1000, 1000, true, 31 * 60_000), TH, NOW, true)
  assert.equal(r.level, 'overdue')
  assert.match(r.reason, /声明值/)
  assert.equal(r.declared, true)
})

test('declared 默认 false 且回传', () => {
  const r = evaluateWatchLevel(obs(10_000, 10_000, true), TH, NOW)
  assert.equal(r.declared, false)
})
