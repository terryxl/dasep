import assert from 'node:assert/strict'
import test from 'node:test'
import { lastAutoReplyAt } from '../dasep-modules/dasep-employee/backend/dist/employee-rpc.js'

function msg(role: 'user' | 'assistant' | 'system' | 'tool', content: string, createdAt: number) {
  return { role, content, createdAt }
}

test('后台注入轮次：自动回复时间被记为 lastAutoAt', () => {
  const at = lastAutoReplyAt([
    msg('user', '真人：帮我看看任务', 1000),
    msg('assistant', '好的', 2000),
    msg('user', '[团队讨论·管家] 【真人已拍板·无需再拆派】任务…', 3000),
    msg('assistant', '收到，已派发', 4000),
    msg('tool', 'task_assign', 4100),
  ])
  assert.equal(at, 4100)
})

test('真人消息收口：后续自动前缀之前的时间不再算自动轮次', () => {
  const at = lastAutoReplyAt([
    msg('user', '[团队讨论·管家] 回执', 1000),
    msg('assistant', '收到', 2000),
    msg('user', '真人：现在帮我查文件', 3000),
    msg('assistant', '查到了', 4000),
  ])
  assert.equal(at, 2000)
})

test('没有后台注入消息返回 0', () => {
  assert.equal(lastAutoReplyAt([]), 0)
  assert.equal(lastAutoReplyAt([msg('user', '真人：你好', 1000), msg('assistant', '你好', 2000)]), 0)
})

test('同事消息不算后台注入（可能仍需真人关注）', () => {
  assert.equal(lastAutoReplyAt([
    msg('user', '[同事消息·客服分析员] 我卡住了', 1000),
    msg('assistant', '我去看看', 2000),
  ]), 0)
})
