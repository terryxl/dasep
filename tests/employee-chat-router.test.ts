/**
 * 群聊点名解析（parseMentions）纯函数测试。
 *
 * 背景：2026-10-31 修复「市场团队群聊里叫『小丽，在不在？』没反应」。
 * 根因：teamChatSend 的 roster 此前只含团队成员，而人事助理(昵称小丽)不是市场团队成员
 * —— parseMentions 在 roster 里找不到她 → 匹配不到 → 消息被错投给 Lead。
 * 修复：teamChatSend 的 roster 扩到「团队成员 ∪ 全库在职员工」，命中非成员自动拉入本团队
 * （与 IM 入口 / Lead 意图消费者口径一致）。本测试锁定「命中」这一纯函数层。
 *
 * 跑法：`node --test tests/employee-chat-router.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseMentions } from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'

// 市场团队「仅成员」roster（修复前 teamChatSend 的口径）：只有推广专员1，没有小丽。
const teamOnlyRoster = [{ name: '推广专员1', id: 'promoter-1' }] as const

// 修复后 teamChatSend 的 roster（团队成员 ∪ 全库在职）：含人事助理(昵称=小丽)。
const teamAndAllRoster = [
  { name: '推广专员1', id: 'promoter-1' },
  { name: '人事助理', nickname: '小丽', id: 'xiaoli-id' },
] as const

test('裸昵称：小丽不在团队成员 roster 时匹配不到（旧 bug 根因）', () => {
  const r = parseMentions('小丽，在不在？', teamOnlyRoster as unknown as { name: string; nickname?: string | null; id: string }[])
  assert.equal(r.length, 0, '修复前：roster 无小丽 → 叫她没反应')
})

test('裸昵称：roster 含小丽(昵称) 时命中（修复后）', () => {
  const r = parseMentions('小丽，在不在？', teamAndAllRoster as unknown as { name: string; nickname?: string | null; id: string }[])
  assert.equal(r.length, 1)
  assert.equal(r[0]!.employeeId, 'xiaoli-id')
  assert.equal(r[0]!.name, '小丽')
})

test('@昵称 也能命中', () => {
  const r = parseMentions('@小丽 帮我看下排期', teamAndAllRoster as unknown as { name: string; nickname?: string | null; id: string }[])
  assert.equal(r.length, 1)
  assert.equal(r[0]!.employeeId, 'xiaoli-id')
})

test('裸正式名（非昵称）也能命中', () => {
  const r = parseMentions('人事助理，在不在？', teamAndAllRoster as unknown as { name: string; nickname?: string | null; id: string }[])
  assert.equal(r.length, 1)
  assert.equal(r[0]!.employeeId, 'xiaoli-id')
})

test('无关消息不误命中（前后边界约束）', () => {
  const r = parseMentions('这个小推荐不错', teamAndAllRoster as unknown as { name: string; nickname?: string | null; id: string }[])
  assert.equal(r.length, 0, '「小推荐」不应误命中「小丽」')
})

test('@后紧跟中文长串也能按最长前缀命中昵称', () => {
  const r = parseMentions('@小丽确认一下预算', teamAndAllRoster as unknown as { name: string; nickname?: string | null; id: string }[])
  assert.equal(r.length, 1)
  assert.equal(r[0]!.employeeId, 'xiaoli-id')
})
