/**
 * compaction 顶层装配配置生成（scripts/compaction-override.mjs）单测。
 *
 * 守护 2026-11-06 方案 B 的两个关键不变量：
 *  1. 5 个参数从 config.yml 读取时逐字段清洗 + clamp，非法值不拖垮整组；
 *  2. 生成的是**顶层 id-targeted 覆盖行**（disabled:false + config），且
 *     retainTokens / retainRatio 二选一 —— 避免界面出现「假开关」。
 * 零 dasep 运行时依赖，直接 `node --test tests/compaction-override.test.mjs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { load } from 'js-yaml'
import {
  COMPACTION_DEFAULTS,
  COMPACTION_MANAGED_IDS,
  readCompactionSettings,
  buildCompactionOverrideRows,
} from '../scripts/compaction-override.mjs'

const cfg = (sw) => `longConversation:\n  dialog:\n    slidingWindow:\n${Object.entries(sw)
  .map(([k, v]) => `      ${k}: ${v}\n`)
  .join('')}`

test('空 / 无长会话段的 config.yml 回落全默认', () => {
  assert.deepEqual(readCompactionSettings(''), { ...COMPACTION_DEFAULTS })
  assert.deepEqual(readCompactionSettings('other: 1\n'), { ...COMPACTION_DEFAULTS })
})

test('存量 config.yml 只有两个比例时，新三个参数回落默认（升级不炸）', () => {
  const s = readCompactionSettings(cfg({ compactionThresholdRatio: 0.75, retainRatio: 0.2 }))
  assert.equal(s.thresholdRatio, 0.75)
  assert.equal(s.retainRatio, 0.2)
  assert.equal(s.headroomTokens, 2048)
  assert.equal(s.maxTokens, 4096)
  assert.equal(s.retainTokens, 0)
})

test('5 个参数完整读入', () => {
  const s = readCompactionSettings(cfg({
    compactionThresholdRatio: 0.7,
    retainRatio: 0.25,
    headroomTokens: 1024,
    maxTokens: 8192,
    retainTokens: 2048,
  }))
  assert.deepEqual(s, {
    thresholdRatio: 0.7, retainRatio: 0.25,
    headroomTokens: 1024, maxTokens: 8192, retainTokens: 2048,
  })
})

test('越界 / 非数值 / 非法 YAML 一律 clamp 或回落，不抛错', () => {
  const s = readCompactionSettings(cfg({
    compactionThresholdRatio: 9,
    retainRatio: -1,
    headroomTokens: -5,
    maxTokens: 999999,
    retainTokens: 0.4,
  }))
  assert.equal(s.thresholdRatio, 0.95)
  assert.equal(s.retainRatio, 0.05)
  assert.equal(s.headroomTokens, 0)
  assert.equal(s.maxTokens, 32768)
  assert.equal(s.retainTokens, 0)

  const bad = readCompactionSettings('longConversation: [unclosed\n')
  assert.deepEqual(bad, { ...COMPACTION_DEFAULTS })
  const stray = readCompactionSettings(cfg({ headroomTokens: 'oops', maxTokens: null }))
  assert.equal(stray.headroomTokens, 2048)
  assert.equal(stray.maxTokens, 4096)
})

test('默认生成：三条顶层覆盖行 + disabled:false + 比例保留', () => {
  const rows = buildCompactionOverrideRows()
  for (const id of ['compaction-basic', 'command-compact', 'tool-result-pruner']) {
    assert.match(rows, new RegExp(`^- id: ${id}$`, 'm'))
  }
  assert.equal((rows.match(/^  disabled: false$/gm) ?? []).length, 3)
  assert.match(rows, /^    thresholdRatio: 0\.8$/m)
  assert.match(rows, /^    headroomTokens: 2048$/m)
  assert.match(rows, /^    maxTokens: 4096$/m)
  assert.match(rows, /^    retainRatio: 0\.16$/m)
  assert.doesNotMatch(rows, /retainTokens:/)
  // 不写 name：base 条目已有 name，写了会触发 applyEntryPatches 的 name mismatch 检查
  assert.doesNotMatch(rows, /^\s+name:/m)
  // 工具结果修剪参数与 base 保持一致（整体替换 config，不能漏）
  assert.match(rows, /^    thresholdChars: 8192$/m)
  assert.match(rows, /^    headChars: 4096$/m)
  assert.match(rows, /^    tailChars: 1024$/m)
})

test('retainTokens > 0 时只注入绝对值，不注入 retainRatio（避免假开关）', () => {
  const rows = buildCompactionOverrideRows({ ...COMPACTION_DEFAULTS, retainTokens: 2048 })
  assert.match(rows, /^    retainTokens: 2048$/m)
  assert.doesNotMatch(rows, /retainRatio:/)
})

test('生成的行是合法 YAML，且能解析成 3 条禁用被解除的顶层覆盖', () => {
  const rows = buildCompactionOverrideRows({ ...COMPACTION_DEFAULTS, headroomTokens: 1024 })
  const parsed = load(rows)
  assert.equal(parsed.length, 3)
  assert.deepEqual(parsed.map((r) => r.id), [...COMPACTION_MANAGED_IDS])
  assert.equal(parsed[0].disabled, false)
  assert.equal(parsed[0].config.headroomTokens, 1024)
  assert.equal(parsed[0].config.maxTokens, 4096)
  assert.equal(parsed[0].config.retainRatio, 0.16)
  assert.equal(parsed[0].config.modelPolicies, undefined)
  assert.equal(parsed[1].disabled, false)
  assert.equal(parsed[2].disabled, false)
  assert.equal(parsed[2].config.thresholdChars, 8192)
})

test('托管 id 清单与生成行完全一致（readUnmanagedRows 靠它跳过旧残留）', () => {
  assert.deepEqual([...COMPACTION_MANAGED_IDS], [
    'compaction-basic', 'command-compact', 'tool-result-pruner',
  ])
})
