/**
 * S35 任务故障归因纯函数测试（无 IO，直接验 classifyTaskFault / MAX_TASK_RETRY）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyTaskFault, MAX_TASK_RETRY } from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'

test('classifyTaskFault：瞬态故障识别', () => {
    assert.equal(classifyTaskFault('connection timeout'), 'transient')
    assert.equal(classifyTaskFault('ECONNRESET'), 'transient')
    assert.equal(classifyTaskFault('HTTP 503 服务暂不可用'), 'transient')
    assert.equal(classifyTaskFault('网络超时，请稍后重试'), 'transient')
    assert.equal(classifyTaskFault('rate limit exceeded (429)'), 'transient')
})

test('classifyTaskFault：被前置依赖卡住 → blocked（挂起等待，不转死信）', () => {
    assert.equal(classifyTaskFault('前置依赖未闭环：dist/ 未交付'), 'blocked')
    assert.equal(classifyTaskFault('前置任务未完成，产物尚未交付'), 'blocked')
    assert.equal(classifyTaskFault('上游未交付，无法继续'), 'blocked')
})

test('classifyTaskFault：业务失败识别', () => {
    assert.equal(classifyTaskFault('参数不合法'), 'business')
    assert.equal(classifyTaskFault('权限不足'), 'business')
    assert.equal(classifyTaskFault('未知字段 productId'), 'business')
})

test('classifyTaskFault：无错误信息 → unknown（宁可上报也不无限重试）', () => {
    assert.equal(classifyTaskFault(null), 'unknown')
    assert.equal(classifyTaskFault(''), 'unknown')
    assert.equal(classifyTaskFault(undefined), 'unknown')
})

test('MAX_TASK_RETRY = 3', () => {
    assert.equal(MAX_TASK_RETRY, 3)
})
