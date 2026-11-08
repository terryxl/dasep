/**
 * 群聊「空代码块」回归测试（2026-11-08 实报）。
 *
 * 真机样本（dasep_chat_message.content）：
 *   管家：`用户询问"小丽在不在"属于确认成员在线状态的讨论类型，无需拆解任务。直接回复即可。\n\n\n````
 * 末尾一个孤立的 ``` 被 MarkdownText 的块解析器开成空 code 块 → 群里出现
 * 「code / 行号 1 / 复制」的空卡片。两层修复都要锁住：
 *   ① 后端 domain/chat-fence.ts：员工回复落库前剥掉空/孤立围栏（新消息不再脏）；
 *   ② 前端 blockParser.ts：空 code 块不渲染（历史脏数据不再显示）。
 *
 * 跑法：`node --test tests/chat-empty-fence.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stripEmptyCodeFences } from '../dasep-modules/dasep-employee/backend/src/domain/chat-fence.ts'
import { parseBlocks } from '../dasep-component/src/chat-view/components/chat/markdown/blockParser.ts'

const REAL_REPLY = '用户询问"小丽在不在"属于确认成员在线状态的讨论类型，无需拆解任务。直接回复即可。\n\n\n```'

test('真机样本：末尾孤立围栏被剥掉，正文一字不丢', () => {
  const cleaned = stripEmptyCodeFences(REAL_REPLY)
  assert.equal(cleaned.includes('```'), false)
  assert.equal(cleaned, '用户询问"小丽在不在"属于确认成员在线状态的讨论类型，无需拆解任务。直接回复即可。')
})

test('成对空围栏整块删除', () => {
  assert.equal(stripEmptyCodeFences('我在的！\n\n```\n\n\n```\n\n有需要随时说'), '我在的！\n\n\n有需要随时说')
})

test('孤立围栏后还有正文时只丢围栏行，不能把正文吞成代码块', () => {
  const cleaned = stripEmptyCodeFences('```\n\n我在的！有什么需要帮忙？')
  assert.equal(cleaned.includes('```'), false)
  assert.ok(cleaned.includes('我在的！有什么需要帮忙？'))
  assert.equal(parseBlocks(cleaned).some((b) => b.t === 'code'), false)
})

test('真代码块（带语言标记 / 无标记但有内容）原样保留', () => {
  const tagged = '示例：\n```ts\nconst a = 1\n```\n结束'
  assert.equal(stripEmptyCodeFences(tagged), tagged)
  const plain = '```\n(用户询问我的可用性，我需要确认在线状态并准备处理任务。)\n```'
  assert.equal(stripEmptyCodeFences(plain), plain)
})

test('渲染层防御：历史脏数据里的空围栏不产出 code 块', () => {
  const blocks = parseBlocks(REAL_REPLY)
  assert.equal(blocks.some((b) => b.t === 'code'), false, '孤立 ``` 不该渲染成空代码块')
  assert.ok(blocks.some((b) => b.t === 'paragraph' && b.text.includes('直接回复即可')))
  assert.equal(parseBlocks('我在的！\n\n```\n\n```').some((b) => b.t === 'code'), false)
  // 有内容的代码块仍要正常渲染
  assert.equal(parseBlocks('```ts\nconst a = 1\n```').filter((b) => b.t === 'code').length, 1)
})
