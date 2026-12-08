/**
 * 群聊「选项答复续轮」判据测试（2026-12-08）。
 *
 * 事故：管家列了 1/2/3 让真人选，真人回「1」→ `classifyIntent('1')` 命中寒暄词表
 * → 助理回「已收到，有事直接说」零唤醒，上面那轮追问断了。
 * 这里锁定三条纯函数：isBareOptionAnswer / isChoicePrompt / shouldContinueReplyToPreviousSpeaker。
 *
 * 跑法：`node --test tests/reply-continuation.test.ts`（先 `build-module-backends.mjs`）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
    isBareOptionAnswer,
    isChoicePrompt,
    shouldContinueReplyToPreviousSpeaker,
    REPLY_CONTINUATION_TTL_MS,
} from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'

// 用户截图里管家的原话（节选：确实在等真人做选择）。
const LEAD_PROMPT = [
    '需要你做的决定',
    '',
    '请直接回复以下任一项，我立即执行：',
    '1. 确认创建前端开发工程师 —— 我补建该岗，随后按工程依赖串行派活',
    '2. 指定由哪位现有成员承接 —— 我按你说的名字派活',
    '3. 暂缓此任务 —— 我标记阻塞、暂停 SLA',
].join('\n')

test('isBareOptionAnswer：整句就是一个选项才算', () => {
    for (const t of ['1', '2', '3.', '第3', '选项 2', '方案二', '①', '1 和 2']) {
        assert.equal(isBareOptionAnswer(t), true, `应识别为选项答复：${t}`)
    }
    for (const t of ['第一个方案我再想想', '帮我做一下', '确认', '收到', '']) {
        assert.equal(isBareOptionAnswer(t), false, `不该识别为选项答复：${t}`)
    }
})

test('isChoicePrompt：多行选项 / 追问句式 / 末尾问号', () => {
    assert.equal(isChoicePrompt(LEAD_PROMPT), true)
    assert.equal(isChoicePrompt('要不要我直接改成红色？'), true)
    assert.equal(isChoicePrompt('请直接回复以下任一项'), true)
    // 只有一条序号不算选项列表（多半是汇报里的编号）
    assert.equal(isChoicePrompt('1. 已完成依赖安装'), false)
    // 普通汇报：没在问
    assert.equal(isChoicePrompt('H5 官网构建已完成，产物在 dist 下。'), false)
})

test('续轮：管家列选项 + 真人回「1」', () => {
    assert.equal(shouldContinueReplyToPreviousSpeaker({
        pendingText: LEAD_PROMPT,
        pendingAgeMs: 60_000,
        reply: '1',
    }), true)
})

test('续轮：管家问确认 + 真人回「确认创建前端开发工程师」', () => {
    assert.equal(shouldContinueReplyToPreviousSpeaker({
        pendingText: LEAD_PROMPT,
        pendingAgeMs: 60_000,
        reply: '确认创建前端开发工程师',
    }), true)
})

test('续轮：反问「要不要改成红色？」+ 短答复「改吧」', () => {
    assert.equal(shouldContinueReplyToPreviousSpeaker({
        pendingText: '要不要我直接改成红色？',
        pendingAgeMs: 5_000,
        reply: '改吧',
    }), true)
})

test('不续轮：新活永远交管家（哪怕上一句在问）', () => {
    assert.equal(shouldContinueReplyToPreviousSpeaker({
        pendingText: LEAD_PROMPT,
        pendingAgeMs: 60_000,
        reply: '帮我做一个季度汇报 PPT',
    }), false)
})

test('不续轮：上一条只是汇报、没在问', () => {
    assert.equal(shouldContinueReplyToPreviousSpeaker({
        pendingText: 'H5 官网构建已完成，产物在 dist 下。',
        pendingAgeMs: 60_000,
        reply: '1',
    }), false)
})

test('不续轮：追问已过期（超 30 分钟）', () => {
    assert.equal(shouldContinueReplyToPreviousSpeaker({
        pendingText: LEAD_PROMPT,
        pendingAgeMs: REPLY_CONTINUATION_TTL_MS + 1,
        reply: '1',
    }), false)
})

test('不续轮：长消息不是选项答复', () => {
    assert.equal(shouldContinueReplyToPreviousSpeaker({
        pendingText: LEAD_PROMPT,
        pendingAgeMs: 60_000,
        reply: '我觉得第一个方案可以，但是需要先把依赖装好再跑一遍构建确认没有问题',
    }), false)
})
