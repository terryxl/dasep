/**
 * 回归守护：流式期纯空白 text 块（`\n\n`）不得渲染成空的「模型回复」行。
 *
 * 背景（2026-11-19 用户实报「模型回复的时候，什么都不显示」）：
 *   intern-s2 等 reasoning 模型在正文真正吐出前，会先吐一个只含空白的 text 块占位
 *   （真源 session-a40e89db seq92/105：content 有 reasoning，text 仅 `\n\n`）。
 *   旧判据 `liveReplyText !== ""` 把这个空白块当有效正文注入过程区，StepRow 又用
 *   `detail.length > 0` 判非空 → 渲染出一条标题在、正文空的「模型回复」壳。
 *
 * 修法：注入判据与 StepRow guard 一律用 trim() 判空。本测试是源码扫描
 *   （与 slash-first-question-title.test.ts 同款），锁住两处 trim 守卫。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const history = readFileSync(
  join(root, 'dasep-component', 'src', 'chat-view', 'components', 'chat', 'ChatHistory.tsx'),
  'utf8',
)
const stepRow = readFileSync(
  join(root, 'dasep-component', 'src', 'chat-view', 'components', 'chat', 'turn', 'StepRow.tsx'),
  'utf8',
)

test('live reply 注入用 trim 判空，不让 \\n\\n 空白块进过程区', () => {
  assert.match(
    history,
    /if \(liveReplyText\.trim\(\) !== ""/,
    'liveReplyText 判空必须 trim，否则 reasoning 模型的空白占位块会渲染成空壳行',
  )
  assert.doesNotMatch(
    history,
    /if \(liveReplyText !== ""/,
    '不允许回退到未 trim 的判空',
  )
})

test('StepRow guard 用 trim 判空，兜底拦住纯空白 detail', () => {
  assert.match(
    stepRow,
    /if \(step\.detail\.trim\(\)\.length === 0\) return null/,
    'StepRow 必须用 trim 判空，防止空白 detail 渲染出可见空行',
  )
  assert.doesNotMatch(
    stepRow,
    /const hasDetail = step\.detail\.length > 0/,
    '不允许回退到 length>0 的判空',
  )
})

test('guard 在 StepRow 所有 hooks 之后（React hooks 规则）', () => {
  const guard = stepRow.indexOf('if (step.detail.trim().length === 0) return null')
  const lastHook = stepRow.lastIndexOf('useEffect(', guard)
  assert.ok(guard > 0 && lastHook > 0 && guard > lastHook, 'trim guard 必须在 useEffect 等 hooks 之后')
})
