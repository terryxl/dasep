/**
 * 消息删除桥「v4 格式合规」回归守卫（源码扫描式，与 task-timeline-audit 同款）。
 *
 * 背景（2026-11-02 事故）：dasep-message-delete 替换被删消息时 append 的
 * `system/message` 缺 `turn`/`step`/`message.id` 三个字段。v4 会话格式编码器
 * （session-format-v3-to-v4#assertV4SystemMessageFields）对每一条 system/message
 * 强制 `data.turn`、`data.step` 为正整数、`message.id` 非空——缺失时持久化编码
 * 抛「system/message turn must be a non-negative safe integer」，异常沿 append
 * 冒泡，导致**删除过消息的会话所有后续 turn 秒死**（QQ 消息有去无回），
 * 且磁盘 jsonl 永久停止推进。
 *
 * 本测试扫描桥源码，锁住三个必须存在的字段写入；防止后续重构再次丢失。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BRIDGE = join(ROOT, 'dasep-desktop', 'host', 'dasep-message-delete.ts')

describe('dasep-message-delete 桥的替换事件必须 v4 格式合规', () => {
  const src = readFileSync(BRIDGE, 'utf8')

  it('替换 append 的 data 携带 turn / step / message.id 三个字段', () => {
    assert.match(src, /turn: shell\.turn/, 'system/message 替换必须带 turn（v4 编码器强制）')
    assert.match(src, /step: shell\.step/, 'system/message 替换必须带 step（v4 编码器强制）')
    assert.match(src, /id: randomUUID\(\)/, 'system/message 的 message.id 必须非空（v4 编码器强制）')
  })

  it('shellTurnStep helper 存在且文档说明 v4 事故根因', () => {
    assert.match(src, /function shellTurnStep\(/, '必须有 turn/step 推断 helper')
    assert.match(src, /assertV4SystemMessageFields/, '必须注明 v4 校验来源，防止后人误删')
  })
})
