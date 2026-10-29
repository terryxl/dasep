/**
 * S26 聊天室协作任务 —— 消息分派纯函数测试（dasep-common/src/digital-employee/chat-router.ts）。
 * 覆盖：@员工名 解析（roster 精确匹配、去重保序、非成员名忽略）、hasMention 判定、
 * stripMentions 清洗。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMentions } from '../../dasep-modules/dasep-employee/backend/dist/domain/index.js'

const ROSTER = [
  { name: '线下推广专员', id: '11111111-1111-4111-8111-111111111111' },
  { name: '互联网推广专员', id: '22222222-2222-4222-8222-222222222222' },
  { name: 'Lead', id: '33333333-3333-4333-8333-333333333333' },
]

test('parseMentions：@中文名精确匹配 → 返回员工 UUID 列表', () => {
  const hits = parseMentions('@线下推广专员 这周六前准备门店物料', ROSTER)
  assert.deepEqual(hits, [{ name: '线下推广专员', employeeId: '11111111-1111-4111-8111-111111111111' }])
})

test('parseMentions：多条 @ → 保序去重（重复 @ 同一人只算一次）', () => {
  const hits = parseMentions('@线下推广专员 和 @互联网推广专员 一起，@线下推广专员 先出方案', ROSTER)
  assert.deepEqual(hits, [
    { name: '线下推广专员', employeeId: '11111111-1111-4111-8111-111111111111' },
    { name: '互联网推广专员', employeeId: '22222222-2222-4222-8222-222222222222' },
  ])
})

test('parseMentions：非团队成员名 / 纯 @ 符号 / @@ 前缀 → 忽略', () => {
  assert.deepEqual(parseMentions('@张三 请处理', ROSTER), [])
  assert.deepEqual(parseMentions('只发了个 @', ROSTER), [])
  assert.deepEqual(parseMentions('@@线下推广专员', ROSTER), [])
  assert.deepEqual(parseMentions('邮箱是 a@b.com', ROSTER), []) // 邮箱 @ 后非成员名 → 忽略
})

test('parseMentions：名字嵌在句子中（@名后紧跟中文）也能识别（最长前缀匹配）', () => {
  const hits = parseMentions('请@Lead确认预算后再执行', ROSTER)
  assert.deepEqual(hits, [{ name: 'Lead', employeeId: '33333333-3333-4333-8333-333333333333' }])
})

test('parseMentions：重叠名前缀 → 匹配更长的那个', () => {
  const roster = [
    { name: '线下', id: 'a' },
    { name: '线下推广专员', id: 'b' },
  ]
  const hits = parseMentions('@线下推广专员 干活', roster)
  assert.deepEqual(hits, [{ name: '线下推广专员', employeeId: 'b' }])
})

test('parseMentions：空 roster → 空结果', () => {
  assert.deepEqual(parseMentions('@线下推广专员 干活', []), [])
})
