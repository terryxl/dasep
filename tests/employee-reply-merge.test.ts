/**
 * 同一会话同一轮的多 step 输出合并（2026-12-04）。
 *
 * 背景：群聊里同一个管家在 10:00 / 10:05 / 10:10 各发一条，实为同一 session
 * 同一 turn 的 4 个 assistant-stream step 被逐个 flush。现在 step 的正文分段存，
 * turn/end 时用 joinReplyStepParts 合成一条群消息。这里锁定合并口径。
 *
 * 跑法：先编 backend dist，再 `node --test tests/employee-reply-merge.test.ts`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { joinReplyStepParts, appendReplyStepDelta } from '../dasep-modules/dasep-employee/backend/dist/employee-reply.js'

test('三个 step 的正文合成一条，段间空行分隔（不再刷三条）', () => {
    const parts = [
        "I'll start by reading the workspace documents and checking the current team/task state.",
        'Now I have the full picture. Let me check available team agents before deciding the execution path.',
        "I'm the only agent and the team has no frontend developer — per the role-gap rule I'll implement as temporary takeover.",
    ]
    const merged = joinReplyStepParts(parts)
    assert.equal(merged.split('\n\n').length, 3)
    assert.ok(merged.includes('state.\n\nNow I have'))
    assert.ok(merged.endsWith('temporary takeover.'))
})

test('空段/纯空白段直接丢掉，不留多余空行', () => {
    assert.equal(joinReplyStepParts(['第一段', '   ', '', '\n\t', '第二段']), '第一段\n\n第二段')
})

test('单段只去尾部空白，不破坏正文内部结构', () => {
    const md = '结论：\n- ① 已完成\n- ② 进行中\n'
    assert.equal(joinReplyStepParts([md]), '结论：\n- ① 已完成\n- ② 进行中')
})

test('全空输入返回空串（调用方据此判定「无可回写正文」）', () => {
    assert.equal(joinReplyStepParts([]), '')
    assert.equal(joinReplyStepParts(['  ', '\n']), '')
})

test('同一 step 的 delta 拼成一段，只有换 step 才空行（防逐字换行）', () => {
    const parts: string[] = []
    appendReplyStepDelta(parts, '当前')
    appendReplyStepDelta(parts, '阻塞')
    appendReplyStepDelta(parts, '点：前端开发')
    // 下一个 step：assistant-stream 的 start 帧新开一段
    parts.push('')
    appendReplyStepDelta(parts, '工程师姓名未补录')
    appendReplyStepDelta(parts, '，阶段①无法指派。')
    assert.equal(joinReplyStepParts(parts), '当前阻塞点：前端开发\n\n工程师姓名未补录，阶段①无法指派。')
})
