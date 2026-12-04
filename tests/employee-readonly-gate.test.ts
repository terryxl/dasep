/**
 * 只读岗位闸门回归（2026-12-04）。
 *
 * 事故：管家一次派 3 条任务（H5 前端开发 / H5 前端代码合入风险审查 / 回归用例执行），
 * 其中「代码合入核查员」是 read-only 岗位。旧逻辑按「岗位只读」整批一刀切，
 * 只要批次里出现该员工就弹「请改选可写成员」，把合法的审查分工也否掉，
 * 还把该员工自己列进候选写「可承接本次任务」——自相矛盾。
 *
 * 锁定口径：只读岗位只是不能干「写代码/产文件」的活；审查/核查/问答类可正常承接；
 * 逐条命中，改派只影响命中的任务。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
    isReadonlySandbox,
    taskNeedsWritableOutput,
    readonlyAssigneeHits,
} from '../dasep-modules/dasep-employee/backend/dist/domain/employee-sandbox.js'

test('isReadonlySandbox 只认 read-only 档', () => {
    assert.equal(isReadonlySandbox({ sandboxMode: 'read-only' }), true)
    assert.equal(isReadonlySandbox({ sandboxMode: 'workspace-write' }), false)
    assert.equal(isReadonlySandbox({ sandboxMode: 'danger-full-access' }), false)
    assert.equal(isReadonlySandbox(null), false)
    assert.equal(isReadonlySandbox(undefined), false)
})

test('审查/核查/风险报告类任务不需要可写沙箱', () => {
    assert.equal(taskNeedsWritableOutput('H5 前端代码合入风险审查'), false)
    assert.equal(taskNeedsWritableOutput('代码合入前核查改动范围与提交日志'), false)
    assert.equal(taskNeedsWritableOutput('整理风险点上报负责人'), false)
    assert.equal(taskNeedsWritableOutput('验收现有交付物并给出评估建议'), false)
    // 标题里同时有 H5/前端 和「审查」，以审查为准（safe 优先）
    assert.equal(taskNeedsWritableOutput('H5 前端代码复核与风险报告'), false)
})

test('开发/实现/产出文件类任务必须可写', () => {
    assert.equal(taskNeedsWritableOutput('根据工作空间下的文档，开发H5 网页'), true)
    assert.equal(taskNeedsWritableOutput('H5 单页官网前端开发（8 个 section + 锚点路由）'), true)
    assert.equal(taskNeedsWritableOutput('编写回归用例执行记录并归档'), true)
    assert.equal(taskNeedsWritableOutput('修复构建失败并产出 dist'), true)
    // 判不出来时保守按「需要写」拦（read-only 接实现类是确定性死信）
    assert.equal(taskNeedsWritableOutput('随便一句话'), true)
})

test('description 只在 title 判不出时兜底，且不覆盖 title 的 safe 判定', () => {
    assert.equal(taskNeedsWritableOutput('待办', '审查现有代码并给出建议'), false)
    assert.equal(taskNeedsWritableOutput('核查', '请生成一份报告文件'), false)
    assert.equal(taskNeedsWritableOutput('待办', '请实现登录页面'), true)
})

test('逐条判定：只读岗位接审查任务不命中，接实现任务只命中那一条', () => {
    const roster = new Map<string, { sandboxMode: string }>([
        ['代码合入核查员', { sandboxMode: 'read-only' }],
        ['前端开发工程师', { sandboxMode: 'workspace-write' }],
        ['回归用例整理员', { sandboxMode: 'workspace-write' }],
    ])
    const tasks = [
        { assignee: '前端开发工程师', title: 'H5 单页官网前端开发（8 个 section）' },
        { assignee: '代码合入核查员', title: 'H5 前端代码合入风险审查' },
        { assignee: '回归用例整理员', title: 'H5 主页 63 条回归用例全量执行并归档' },
        { assignee: '代码合入核查员', title: '根据文档开发 H5 网页' },
    ]
    const hits = readonlyAssigneeHits(tasks, {
        selfName: '管家',
        missingNames: [],
        lookup: (name) => roster.get(name),
    })
    assert.deepEqual(hits, [{ index: 3, name: '代码合入核查员' }])
})

test('自派 / 花名册里没有的人 / 非只读员工都不进只读闸门', () => {
    const roster = new Map<string, { sandboxMode: string }>([
        ['代码合入核查员', { sandboxMode: 'read-only' }],
        ['前端开发工程师', { sandboxMode: 'workspace-write' }],
    ])
    const tasks = [
        { assignee: '管家', title: '开发 H5 网页' },
        { assignee: '前端开发工程师', title: '开发 H5 网页' },
        { assignee: '不存在的人', title: '开发 H5 网页' },
        { assignee: '代码合入核查员', title: '开发 H5 网页' },
    ]
    const hits = readonlyAssigneeHits(tasks, {
        selfName: '管家',
        missingNames: ['不存在的人'],
        lookup: (name) => roster.get(name),
    })
    assert.deepEqual(hits, [{ index: 3, name: '代码合入核查员' }])
})
