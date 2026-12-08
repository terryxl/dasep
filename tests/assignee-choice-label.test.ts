/**
 * 选人框 label 解析 + 选项号标题拦截（2026-12-08）。
 *
 * 事故（用户实录）：
 *  ① 在选人框选了「创建新员工」，但确认卡没弹（ifIdle 拦掉）→ 判定「用户未确认」；
 *  ② 另有「label 精确比较」的坑：label 只要差一个「＋」或空格就静默落到「拒绝指定」
 *     → 管家自动挑人派活，真人看到的是「我选了创建，结果派给了别人」；
 *  ③ 群里回「1」被管家当成任务标题，建出一条叫「1」的任务派给不相干的员工。
 * 本测试锁死 ②③ 两处确定性判据。
 *
 * 跑法：`node --test tests/assignee-choice-label.test.ts`（先 build-module-backends）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
    ASSIGNEE_CREATE_LABEL,
    ASSIGNEE_SKIP_LABEL,
    matchAssigneeChoiceLabel,
    checkTaskAssignArgs,
} from '../dasep-modules/dasep-employee/backend/dist/collab-contract.js'

const NAMES = ['代码合入核查员', '回归用例整理员']

test('label 解析：标准「创建新员工」', () => {
    assert.deepEqual(matchAssigneeChoiceLabel(ASSIGNEE_CREATE_LABEL, NAMES), { kind: 'create' })
})

test('label 解析：丢了全角「＋」/ 多了空格仍然识别为创建', () => {
    for (const label of ['创建新员工（加入本群）', ' ＋  创建新员工（加入本群） ', '＋创建新员工(加入本群)']) {
        assert.deepEqual(matchAssigneeChoiceLabel(label, NAMES), { kind: 'create' }, label)
    }
})

test('label 解析：拒绝指定', () => {
    assert.deepEqual(matchAssigneeChoiceLabel(ASSIGNEE_SKIP_LABEL, NAMES), { kind: 'skip' })
    assert.deepEqual(matchAssigneeChoiceLabel('拒绝指定', NAMES), { kind: 'skip' })
})

test('label 解析：现有成员（带岗位后缀也认）', () => {
    assert.deepEqual(
        matchAssigneeChoiceLabel('代码合入核查员（只读核查）', NAMES),
        { kind: 'existing', name: '代码合入核查员' },
    )
})

test('label 解析：认不出来 → unknown（调用方必须当没答，不能自动改派）', () => {
    assert.deepEqual(matchAssigneeChoiceLabel('张三', NAMES), { kind: 'unknown' })
    assert.deepEqual(matchAssigneeChoiceLabel('', NAMES), { kind: 'unknown' })
})

test('task_assign：选项号不能当任务标题', () => {
    for (const title of ['1', '2.', '第3', '选项 2', '方案三']) {
        const r = checkTaskAssignArgs({ tasks: [{ assignee: '代码合入核查员', title }] })
        assert.equal(r.ok, false, `应拒绝：${title}`)
        if (!r.ok) assert.match(r.error, /选项号/)
    }
})

test('task_assign：正常标题照常通过', () => {
    const r = checkTaskAssignArgs({
        tasks: [{ assignee: '代码合入核查员', title: '完成 H5 首页依赖安装与构建验证' }],
    })
    assert.equal(r.ok, true)
})
