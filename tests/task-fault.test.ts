/**
 * S35 任务故障归因纯函数测试（无 IO，直接验 classifyTaskFault / shouldReclaimTask / MAX_TASK_RETRY）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyTaskFault, shouldReclaimTask, shouldRetryTaskTurn, MAX_TASK_RETRY } from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'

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

test('classifyTaskFault：业务失败识别（员工做不了 → 唯一允许收回）', () => {
    assert.equal(classifyTaskFault('参数不合法'), 'business')
    assert.equal(classifyTaskFault('权限不足'), 'business')
    assert.equal(classifyTaskFault('未知字段 productId'), 'business')
})

test('classifyTaskFault：无错误信息 → unknown（按非员工问题处理，累计上限兜底）', () => {
    assert.equal(classifyTaskFault(null), 'unknown')
    assert.equal(classifyTaskFault(''), 'unknown')
    assert.equal(classifyTaskFault(undefined), 'unknown')
})

// 2026-12-08 用户口径：模型/网络等非员工问题一律不收回，交给守卫延迟重试。
test('classifyTaskFault：模型侧报错一律 transient（不收回、不直接死信）', () => {
    const modelErrors = [
        '回复失败：模型限流（429），请稍后重试或更换模型（已自动重试 2/3 次）',
        '回复失败：API Key 无效或未配置',
        '回复失败：模型账户额度不足或已欠费',
        '回复失败：模型服务端暂时不可用',
        '回复失败：无法连接到模型服务，请检查网络后重试',
        '回复失败：模型调用失败，请重试或检查模型配置',
        '回复失败：本轮执行失败（未给出原因）',
    ]
    for (const e of modelErrors) {
        assert.equal(classifyTaskFault(e), 'transient', `模型错误应归 transient：${e}`)
        assert.equal(shouldReclaimTask(e), false, `模型错误不应收回：${e}`)
    }
})

test('shouldReclaimTask：只有业务失败才收回', () => {
    assert.equal(shouldReclaimTask('权限不足，无法读取目标目录'), true)
    assert.equal(shouldReclaimTask('参数不合法'), true)
    assert.equal(shouldReclaimTask('回复失败：模型限流（429）'), false)
    assert.equal(shouldReclaimTask('网络超时'), false)
    assert.equal(shouldReclaimTask('前置依赖未闭环'), false)
    assert.equal(shouldReclaimTask(null), false)
})

// 2026-12-10：模型输出撞 max-tokens（思考 8000+ 字符、正文 0 字符）被截断，
// 「员工回复完就再没后续动作」的根因 —— 截断必须与模型报错同属非员工问题，不收回、重投喂。
test('classifyTaskFault：回复被截断（max-tokens）→ transient（不收回）', () => {
    const truncated = [
        '回复被截断（达到模型最大输出长度）',
        '回复被截断：达到模型最大输出长度',
        '模型输出达到最大输出长度上限',
        'max-tokens 触发，正文为空',
        'max_tokens 输出长度上限',
    ]
    for (const e of truncated) {
        assert.equal(classifyTaskFault(e), 'transient', `截断应归 transient：${e}`)
        assert.equal(shouldReclaimTask(e), false, `截断不应收回：${e}`)
    }
})

test('shouldRetryTaskTurn：模型报错与输出截断都走失败闭环，只有叫停/跑通不重试', () => {
    assert.equal(shouldRetryTaskTurn('reply-error'), true)
    assert.equal(shouldRetryTaskTurn('reply-truncated'), true)
    assert.equal(shouldRetryTaskTurn('reply-stopped'), false)
    assert.equal(shouldRetryTaskTurn(null), false)
})

test('MAX_TASK_RETRY = 3（累计执行次数上限，含初次）', () => {
    assert.equal(MAX_TASK_RETRY, 3)
})
