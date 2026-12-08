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
import { parseMentions, unresolvedMentionLabels } from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'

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

// ── 2026-11-08 用户口径：昵称/名字必须放在句首才唤醒 ────────────────────────
// 真机复现：群里发「小丽在不在」，旧实现要求别名后不能紧跟中文 → 负向前瞻挡掉
// 「小丽」→ 没唤醒小丽，消息被错投给 Lead（管家回了一句判定说明）。
test('句首昵称后直接跟中文动词也能唤醒（旧 bug 根因）', () => {
  const r = parseMentions('小丽在不在', teamAndAllRoster as unknown as { name: string; nickname?: string | null; id: string }[])
  assert.equal(r.length, 1, '「小丽在不在」应唤醒小丽')
  assert.equal(r[0]!.employeeId, 'xiaoli-id')
  assert.equal(r[0]!.explicit, false)
})

test('句首昵称 + 空格/逗号都算唤醒', () => {
  for (const text of ['小丽 帮我看下排期', '小丽，帮我看下排期', '  小丽在吗']) {
    const r = parseMentions(text, teamAndAllRoster as unknown as { name: string; nickname?: string | null; id: string }[])
    assert.equal(r.length, 1, `${text} 应唤醒小丽`)
    assert.equal(r[0]!.employeeId, 'xiaoli-id')
  }
})

test('句中提到昵称不再唤醒（严格句首）', () => {
  for (const text of ['麻烦小丽看下排期', '请问小丽在不在', '让小丽来写吧', '这个和小丽没关系']) {
    const r = parseMentions(text, teamAndAllRoster as unknown as { name: string; nickname?: string | null; id: string }[])
    assert.equal(r.length, 0, `${text} 不该唤醒小丽（要叫人请放句首或显式 @）`)
  }
})

test('显式 @ 不受句首限制，句中/句尾仍可点名', () => {
  const r = parseMentions('麻烦 @小丽 看下排期', teamAndAllRoster as unknown as { name: string; nickname?: string | null; id: string }[])
  assert.equal(r.length, 1)
  assert.equal(r[0]!.employeeId, 'xiaoli-id')
  assert.equal(r[0]!.explicit, true)
})

test('句首同时命中长短别名时取更长的那个', () => {
  const roster = [
    { name: '小丽', id: 'short-id' },
    { name: '小丽助理', nickname: null, id: 'long-id' },
  ]
  const r = parseMentions('小丽助理，看下排期', roster)
  assert.equal(r.length, 1)
  assert.equal(r[0]!.employeeId, 'long-id')
})

// ── 2026-12-08 用户口径「已经 @ 了就不该管家来接收」────────────────────────
// 实机：真人发「@前端开发工程 权限已加，重试」（少打一个「师」），旧的单向前缀匹配
// frag.startsWith(name) 匹配不上 → mentions 空 → L0 落 router → 管家接手建新任务。
const h5Roster = [
  { name: '前端开发工程师', id: 'fe-id' },
  { name: '管家', nickname: 'Lead', id: 'lead-id' },
] as const

test('@ 截断名唯一命中：@前端开发工程 → 前端开发工程师', () => {
  const text = '@前端开发工程 权限已加，重试'
  const r = parseMentions(text, h5Roster as unknown as { name: string; nickname?: string | null; id: string }[])
  assert.equal(r.length, 1)
  assert.equal(r[0]!.employeeId, 'fe-id')
  assert.equal(r[0]!.explicit, true)
  // 两个函数判据共用：命中了就不能再被当成「未解析 @」拦一次。
  assert.equal(unresolvedMentionLabels(text, h5Roster as unknown as { name: string; nickname?: string | null; id: string }[]).length, 0)
})

test('@ 截断名多义不猜：两个同事共用前缀时不误配', () => {
  const roster = [
    { name: '前端开发工程师', id: 'fe-id' },
    { name: '前端开发工程师助理', id: 'fe-assist-id' },
  ]
  const r = parseMentions('@前端开发工程 继续', roster)
  assert.equal(r.length, 0, '多候选不可猜，交 unresolvedMentionLabels 提示补全')
  assert.deepEqual(unresolvedMentionLabels('@前端开发工程 继续', roster), ['前端开发工程'])
})

test('旧行为保留：@Lead确认预算 仍按正向前缀命中 Lead', () => {
  const r = parseMentions('@Lead确认预算', h5Roster as unknown as { name: string; nickname?: string | null; id: string }[])
  assert.equal(r.length, 1)
  assert.equal(r[0]!.employeeId, 'lead-id')
})

test('邮箱 @b.com 不被反向补全误配', () => {
  const roster = [{ name: 'b工程师', id: 'b-id' }]
  assert.equal(parseMentions('发到 a@b.com 看下', roster).length, 0)
  assert.equal(unresolvedMentionLabels('发到 a@b.com 看下', roster).length, 0, '邮箱不算未解析 @')
})

test('过短 @ 片段（1 字）不补全', () => {
  const roster = [{ name: '前端开发工程师', id: 'fe-id' }]
  assert.equal(parseMentions('@前 继续', roster).length, 0)
})
