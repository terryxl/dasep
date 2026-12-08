/**
 * 引用历史任务 +「重试」→ 复活原任务（2026-12-07 用户拍板）。
 *
 * 口径：重试**不新建**任务；把原任务（死信/已叫停/已完成）状态直接改回 in_progress，
 * 执行次数与重试历史在原任务上累计（dasep_task_attempt），不清 retry_count。
 *
 * 跑法：`node --test tests/task-revive-retry.test.ts`
 * 前置：db / domain 改动已 tsc 重编 dist。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppDbAt } from '@dasep-ai/storage'
import { createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { isRetryDirective, isRetryDirectiveWithMention, pickRetryOriginTask, hasAssignedTaskRefInText, EMPTY_DIRECTIVES } from '../dasep-modules/dasep-employee/backend/dist/lead-intent-assignee-chooser.js'

const MATERIAL_HEADER = '【引用材料（系统按任务 id 从任务板取；这是本次提问的真实依据，优先于工作区里同名/相近文件）】'
/** 真实群聊引用块：<quote data='{"kind":"task-ref",...}'>… 提示行 … 正文 */
function taskRefContent(body: string, taskId = 'abc'): string {
  const data = JSON.stringify({ kind: 'task-ref', taskId, assignee: '前端开发工程师' })
    .replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<quote seq="1" role="user" from="external" src="历史任务 · H5 官网" data="${data}">任务：H5 官网 dist 交付\n分配者：管家\n执行者：前端开发工程师</quote>\n(引用自本会话历史，完整内容见上文)\n\n${body}`
}

async function makeEnv() {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-revive-retry-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)
    const lead = await employees.upsert({ name: '复活测试Lead', kind: 'lead', isBuiltin: false })
    const worker = await employees.upsert({ name: '复活测试员工', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({
        name: '复活测试团队',
        leadEmployeeId: lead.id,
        members: [{ memberType: 'employee', employeeId: worker.id }],
    })
    return { dir, db, employees, teams, board, lead, worker, team }
}

test('isRetryDirective：空指令命中（含带语气/指代后缀的真实输入），带新指令/普通正文不命中', () => {
    for (const text of [
        '重试', '继续', '再试一次', '重试一下', 'retry', '重来', 'go', 'continue',
        // 2026-12-07 实报：真人输入框里是「重试这个任务」，严格相等会漏判 → 又新建任务。
        '重试这个任务', '重试这个活', '再试一次这个任务', '麻烦重试一下', '请继续吧',
        '重试一下这个任务', 'Retry', 'GO',
    ]) {
        assert.equal(isRetryDirective(taskRefContent(text)), true, `应命中：${text}`)
    }
    for (const text of [
        '重试这个任务，但这次只做首页',
        '重试，但这次改用 Vite 5',
        '请继续跟进回归结果',
        '重试并补充登录页',
        '重新做一版 H5 官网',
    ]) {
        assert.equal(isRetryDirective(taskRefContent(text)), false, `不应命中：${text}`)
    }
    assert.equal(isRetryDirective(''), false)
    assert.equal(isRetryDirective('（引用自本会话历史，完整内容见上文）'), false)
})

test('isRetryDirectiveWithMention：「重试 @某人」命中（2026-12-08 用户口径：不许新建任务）；带新指令不命中', () => {
    for (const text of [
        '重试 @前端开发工程师',
        '继续 @小丽',
        '重试 @前端开发工程师 这个任务',
        '麻烦再试一次 @前端开发工程师吧',
        '@前端开发工程师 重试',
        'retry @worker',
    ]) {
        assert.equal(isRetryDirectiveWithMention(text), true, `应命中：${text}`)
    }
    for (const text of [
        '重试，但这次改用 Vite 5 @前端开发工程师',
        '重试 @前端开发工程师 并补充登录页',
        '请 @前端开发工程师 继续跟进回归结果',
        '重新做一版 H5 官网 @前端开发工程师',
        '',
    ]) {
        assert.equal(isRetryDirectiveWithMention(text), false, `不应命中：${text}`)
    }
})

test('pickRetryOriginTask：挑该员工最近一条可重试原任务，跳过刚错建的「重试 @…」空壳', () => {
    const emp = 'worker-1'
    const base = { ownerId: null, lastReclaimOwnerId: null, cancelledAt: null }
    const tasks = [
        { ...base, id: 'done-old', title: '旧活', status: 'completed', ownerId: emp, stateChangedAt: 100 },
        { ...base, id: 'wrong', title: '重试 @前端开发工程师', status: 'in_progress', ownerId: emp, stateChangedAt: 500 },
        { ...base, id: 'stale', title: '收回来的人工活', status: 'pending', lastReclaimOwnerId: emp, stateChangedAt: 300 },
        { ...base, id: 'other', title: '别人的活', status: 'pending', lastReclaimOwnerId: 'worker-2', stateChangedAt: 400 },
        { ...base, id: 'dead', title: '已死信的活', status: 'dead_letter', ownerId: emp, stateChangedAt: 200 },
    ]
    assert.equal(pickRetryOriginTask(tasks, emp)?.id, 'stale', '最近一条 pending（被收回）优先')
    assert.equal(pickRetryOriginTask(tasks.filter((t) => t.id !== 'stale'), emp)?.id, 'dead', '其次死信')
    assert.equal(pickRetryOriginTask(tasks.filter((t) => t.id !== 'stale' && t.id !== 'dead'), emp)?.id, 'done-old', '最后已完成')
    assert.equal(pickRetryOriginTask(tasks.filter((t) => t.id !== 'stale' && t.id !== 'dead' && t.id !== 'done-old'), emp), undefined, '只剩错建空壳时找不到原任务 → 调用方不新建')
})

test('死信任务复活：status → in_progress、清死信/错误、owner 保留、retry_count 不清零', async () => {
    const env = await makeEnv()
    try {
        const task = await env.board.create({ teamId: env.team.id, title: 'H5 官网 dist 交付', ownerId: env.worker.id })
        await env.board.claim(task.id, task.revision, env.worker.id)
        // 模拟失败两次 + 转死信（retry_count 保留为 2）
        let cur = await env.board.get(task.id)
        cur = await env.board.progress(cur!.id, cur!.revision, { failed: { reason: '第一次失败' } })
        cur = await env.board.progress(cur!.id, cur!.revision, { failed: { reason: '第二次失败' } })
        assert.equal(cur!.deadLetter, 0)
        await env.board.markDeadLetter(cur!.id, '业务错误')
        cur = await env.board.get(task.id)
        assert.equal(cur!.status, 'dead_letter')
        assert.equal(cur!.deadLetter, 1)
        assert.equal(cur!.retryCount, 2)

        const revived = await env.board.reviveForRetry(cur!.id, cur!.revision, env.worker.id)
        assert.equal(revived.status, 'in_progress')
        assert.equal(revived.deadLetter, 0)
        assert.equal(revived.ownerId, env.worker.id)
        assert.equal(revived.retryCount, 2, 'retry_count 是历史事实，不清零')
        assert.equal(revived.lastError, null)
        assert.ok(revived.claimedAt !== null)
        assert.equal(revived.revision, cur!.revision + 1)

        // 执行历史：复活时记一条 retry attempt → 原任务「执行 N 次」累计
        const attempts = await env.board.listAttempts(task.id)
        assert.ok(attempts.length >= 2, `至少 claim 一次 + retry 一次，实际 ${attempts.length}`)
        assert.equal(attempts[attempts.length - 1]!.source, 'retry')
    } finally {
        await env.db.close()
        rmSync(env.dir, { recursive: true, force: true })
    }
})

test('非终态任务不允许复活（在飞任务走自动重试/续轮，不在这里改状态）', async () => {
    const env = await makeEnv()
    try {
        const task = await env.board.create({ teamId: env.team.id, title: '在飞任务', ownerId: env.worker.id })
        await assert.rejects(
            () => env.board.reviveForRetry(task.id, task.revision, env.worker.id),
            /不允许复活重试/,
        )
    } finally {
        await env.db.close()
        rmSync(env.dir, { recursive: true, force: true })
    }
})

test('已叫停任务可复活；复活后交付小结与等待态清空', async () => {
    const env = await makeEnv()
    try {
        const task = await env.board.create({ teamId: env.team.id, title: '被叫停的活', ownerId: env.worker.id })
        const claimed = await env.board.claim(task.id, task.revision, env.worker.id)
        const cancelled = await env.board.cancel(claimed.id, claimed.revision, '真人叫停')
        assert.equal(cancelled.status, 'cancelled')

        const revived = await env.board.reviveForRetry(cancelled.id, cancelled.revision, env.worker.id)
        assert.equal(revived.status, 'in_progress')
        assert.equal(revived.cancelledAt, null)
        assert.equal(revived.resultSummary, null)
    } finally {
        await env.db.close()
        rmSync(env.dir, { recursive: true, force: true })
    }
})

test('防漂移：EMPTY_DIRECTIVES 里每个空指令都必须被 isRetryDirective 认出', () => {
    for (const d of EMPTY_DIRECTIVES) {
        assert.equal(isRetryDirective(taskRefContent(d)), true, `词表项漏判：${d}`)
    }
})

test('短路判据与重试判据联动：引用已分配任务 + 真实输入「重试这个任务」→ 都命中，才走复活', () => {
    // 2026-12-07 实报输入框正文就是「重试这个任务」，用它做端到端口径验证。
    const content = taskRefContent('重试这个任务')
    const feed = [
        '重试这个任务',
        MATERIAL_HEADER,
        '- 任务「H5 官网」（id abc，状态 dead_letter，负责人 前端开发工程师）',
    ].join('\n')
    assert.equal(hasAssignedTaskRefInText(feed), true)
    assert.equal(isRetryDirective(content), true)
    // 带新指令的引用不走复活（真人新需求优先）
    assert.equal(isRetryDirective(taskRefContent('重试，但这次改用 Vite 5')), false)
})
