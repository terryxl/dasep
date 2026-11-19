/**
 * 回归守护：slash 技能引用（/openapi-forge 等）作为会话首问时，必须照常触发生成标题。
 *
 * 背景（2026-11-19 用户反馈「怎么不改标题了」）：
 *   submit 里的首问判定 `createdNow` 一度是 `activeId === null`，11-13 的 5410eff3
 *   把它改成 `sid === null`。但 slash 分支（trimmed.startsWith("/")）在未命中注册命令、
 *   要把输入交回模型时，会先 `createSessionOnce()` 并把 `sid` 填上 —— 走到判定处 sid 已非空，
 *   于是技能首问被误判成「非首问」，`autoTitleFromFirstQuestion` 永不触发，会话名一直是
 *   「会话 session-…」占位名。实测 dasep_session_meta 里 11/18 起所有 /openapi-forge 会话
 *   user_title 全为 null，而 11/16 之前（改动前）有标题。
 *
 * 修法：`createdNow = activeId === null`（本次 submit 闭包里的 prop，不受 slash 分支
 *   setActiveId 影响）。本测试是源码扫描（与 message-delete-replay.test.ts 同款）：
 *   锁住判定口径 + 自动标题调用点仍在首问门槛内。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const HOOK = join(here, '..', 'dasep-component', 'src', 'chat-view', 'components', 'chat', 'useChatSession.ts')
const source = readFileSync(HOOK, 'utf8')

test('首问判定用 activeId === null，不能用 sid === null（slash 首问回归）', () => {
  assert.match(
    source,
    /const createdNow = activeId === null/,
    'createdNow 必须用 activeId === null：slash 分支会提前填 sid，用 sid 判定会漏掉技能首问',
  )
  assert.doesNotMatch(
    source,
    /const createdNow = sid === null/,
    '不允许回退到 sid === null（11-13 引入的回归写法）',
  )
})

test('自动标题调用点仍受 isFirstQuestion 门槛保护', () => {
  assert.match(
    source,
    /if \(isFirstQuestion\)\s*\{\s*void autoTitleFromFirstQuestion\(/,
    'autoTitleFromFirstQuestion 必须在 isFirstQuestion 门槛内调用',
  )
})

test('首问判定取值在 prompt() 之前（否则会被本轮 turn 污染）', () => {
  const firstQ = source.indexOf('const isFirstQuestion =')
  const prompt = source.indexOf('await client.prompt(')
  assert.ok(firstQ >= 0 && prompt >= 0 && firstQ < prompt, 'isFirstQuestion 必须在 client.prompt 之前求值')
})
