import assert from 'node:assert/strict'
import test from 'node:test'
import { unresolvedMentionLabels } from '../dasep-modules/dasep-employee/backend/dist/domain/chat-router.js'
import { isImplementationMismatch } from '../dasep-modules/dasep-employee/backend/dist/domain/capability-domain.js'

const roster = [
  { id: 'lead', name: '管家' },
  { id: 'qa', name: '回归用例整理员' },
  { id: 'review', name: '代码合入核查员' },
]

const leadReply = [
  '| 1. 前端实现 | @前端开发工程师 | 无 |',
  '| 2. 全量回归 | @回归用例整理员 | 阶段 1 产出 |',
  '| 3. 合入核查 | @代码合入核查员 | 阶段 2 产出 |',
].join('\n')

test('模型 @ 了尚未入职的岗位 → 识别为未解析点名，禁止顺位抓人', () => {
  assert.deepEqual(unresolvedMentionLabels(leadReply, roster), ['前端开发工程师'])
})

test('在册成员的 @ 不算未解析', () => {
  assert.deepEqual(
    unresolvedMentionLabels('@回归用例整理员 请接手', roster),
    [],
  )
})

test('邮箱不会被当成点名', () => {
  assert.deepEqual(unresolvedMentionLabels('发到 a@example.com 吧', roster), [])
})

test('H5 开发目标 × 回归用例整理员 → 判为找错人', () => {
  assert.equal(isImplementationMismatch('根据工作空间下的文档，开发H5 网页', {
    role: '负责版本发版前生成配套回归测试用例清单，覆盖改动点和关联旧功能，产出文档归档。',
    capabilityTags: ['回归测试', '用例管理', '质量保障'],
  }), true)
})

test('H5 开发目标 × 真前端工程师 → 不拦', () => {
  assert.equal(isImplementationMismatch('根据工作空间下的文档，开发H5 网页', {
    role: '前端开发工程师（可读写代码）',
    capabilityTags: ['前端开发'],
  }), false)
})

test('任务归不出能力域 → 保守放行', () => {
  assert.equal(isImplementationMismatch('重试一下', {
    role: '负责版本发版前生成配套回归测试用例清单',
    capabilityTags: ['回归测试'],
  }), false)
})
