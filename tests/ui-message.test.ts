/**
 * UI 上抛发侧测试：`UiMessageBus.push` 发进程内事件 + 预留 transport。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { UiMessageBus } from '../dasep-core/src/ui/UiMessageBus.ts'
import { UI_MESSAGE_EVENT } from '@dasep-ai/common'

test('UiMessageBus.push：发进程内事件 + 调 transport，自动补 ts', () => {
  const emitted: Array<{ ev: string; dto: Record<string, unknown> }> = []
  const transported: Array<Record<string, unknown>> = []
  const bus = new UiMessageBus((ev, dto) => emitted.push({ ev, dto: dto as Record<string, unknown> }), dto => transported.push(dto))
  bus.push({ kind: 'command.preference', message: '已添加偏好：中文' })

  assert.equal(emitted.length, 1)
  assert.equal(emitted[0]!.ev, UI_MESSAGE_EVENT)
  assert.equal(emitted[0]!.dto.kind, 'command.preference')
  assert.equal(emitted[0]!.dto.message, '已添加偏好：中文')
  assert.equal(typeof emitted[0]!.dto.ts, 'number')
  assert.equal(transported.length, 1)
  assert.equal(transported[0]!.ts, emitted[0]!.dto.ts, 'transport 收到同一份（含 ts）')
})

test('UiMessageBus.push：无 transport 不崩', () => {
  const bus = new UiMessageBus(() => {})
  assert.doesNotThrow(() => bus.push({ kind: 'approval.pending', channel: 'inbox' }))
})

test('UiMessageBus.push：外部 ts 保留不被覆盖', () => {
  const emitted: Array<Record<string, unknown>> = []
  const bus = new UiMessageBus((ev, dto) => emitted.push(dto as Record<string, unknown>))
  bus.push({ kind: 'notify.platform', ts: 123 })
  assert.equal(emitted[0]!.ts, 123)
})
