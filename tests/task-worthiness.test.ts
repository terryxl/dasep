/**
 * 「这段话配不配当一条任务」建单闸（2026-12-08）。
 *
 * 事故（用户 16:44 截图）：管家在群里列 1/2/3 选项，真人回「1」。
 * 续轮判据把它正确续给了管家，但管家的**兜底拆单**只判了「回复里有没有 @」，
 * 于是「1」被原样拆成标题为 `1` 的任务，派给「任务执行专员」；
 * 员工只能回「缺少需求说明，无法开工」，任务永久挂在任务板（ddd34224）。
 *
 * 本测试锁死三处判据：
 *   ① `isNonTaskDirective` —— 选项号 / 寒暄 / 单字符 / 纯标点 不是任务，其余一律放行；
 *   ② `checkTaskAssignArgs` —— task_assign 入参层拦选项号与纯寒暄标题；
 *   ③ 反向保护 —— 真实任务标题（没有一个 `TASK_VERB_RE` 动词）绝不能被误拦。
 *
 * 跑法：`node --test tests/task-worthiness.test.ts`（先 build-module-backends）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { isNonTaskDirective } from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'
import { checkTaskAssignArgs } from '../dasep-modules/dasep-employee/backend/dist/collab-contract.js'

test('选项号不是任务：「1」「2」「第3」「方案二」「①」「1 和 2」', () => {
    for (const t of ['1', '2', '3', '0', '第3', '第三', '方案二', '方案 2', '选项 2', '①', '③', '1 和 2', '1、2']) {
        assert.equal(isNonTaskDirective(t), true, `「${t}」应判为非任务`)
    }
})

test('寒暄 / 确认不是任务：「收到」「好的」「嗯嗯」「在吗」「ok」', () => {
    for (const t of ['收到', '收到啦', '好的', '好嘞', '行', '可以', '没问题', '嗯', '嗯嗯', '了解了', '谢谢', '辛苦了', '在吗', '在不在', 'ok', 'hi', '哈哈']) {
        assert.equal(isNonTaskDirective(t), true, `「${t}」应判为非任务`)
    }
})

test('空串 / 纯标点 / 单字符不是任务', () => {
    for (const t of ['', '   ', '？', '……', '👍', '✔', '。', '改', 'q']) {
        assert.equal(isNonTaskDirective(t), true, `「${t}」应判为非任务`)
    }
})

test('真实任务标题一律放行（哪怕没有任何派活动词）', () => {
    for (const t of [
        '完成 H5 官网依赖安装、构建与本地预览验证',
        '重试 @前端开发工程师',
        '帮我整理周报',
        '第 2 版的首页改版方案输出',
        '1 号线的排班表整理',
        '配合安全审计补齐权限说明',
    ]) {
        assert.equal(isNonTaskDirective(t), false, `「${t}」是任务，不该被拦`)
    }
})

test('task_assign 入参层：选项号标题被拒，且错误里写清正确做法', () => {
    const r = checkTaskAssignArgs({ tasks: [{ assignee: '任务执行专员', title: '1' }] })
    assert.equal(r.ok, false)
    if (r.ok) return
    assert.match(r.error, /选项号/u)
    assert.match(r.error, /不要把它当成一条新任务/u)
})

test('task_assign 入参层：纯寒暄标题被拒', () => {
    for (const t of ['收到', '好的', '嗯', 'ok']) {
        const r = checkTaskAssignArgs({ tasks: [{ assignee: '前端开发工程师', title: t }] })
        assert.equal(r.ok, false, `「${t}」不该能当任务标题`)
        if (r.ok) continue
        assert.match(r.error, /不是任务/u)
    }
})

test('task_assign 入参层：正常标题照旧通过', () => {
    const r = checkTaskAssignArgs({
        tasks: [{ assignee: '前端开发工程师', title: '完成 H5 官网依赖安装、构建与本地预览验证' }],
    })
    assert.equal(r.ok, true)
    if (!r.ok) return
    assert.equal(r.value.tasks.length, 1)
})

test('task_assign 入参层：「收到后整理周报」这类含寒暄前缀的真活放行', () => {
    const r = checkTaskAssignArgs({ tasks: [{ assignee: '任务执行专员', title: '收到后整理周报' }] })
    assert.equal(r.ok, true)
})
