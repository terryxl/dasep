/**
 * 任务时间轴的审计归属契约（2026-11-01）。
 *
 * 背景：任务详情页的时间轴不是「按任务查审计」，而是**从团队审计里筛出属于这条任务的记录**——
 * 判据是 `detailJson` 里出现 `"taskId":"<id>"`。所以一条 `task/*` 审计只要忘了写 taskId，
 * 前端做了再漂亮的中文映射也没用：它根本不会出现在时间轴上。
 *
 * 这个坑在 2026-11-01 那一轮集中踩过：求助、答复、批准/驳回派发、改派、汇报、改任务……
 * 全部漏了 taskId，于是「任务卡在哪一步」这个复盘视图里，最关键的几件事恰好是隐形的。
 * 而它不会报错、不会告警，只是安静地少几行。
 *
 * 所以用一条**源码扫描**把这条契约钉住。脆是脆（正则扫源码），但它守的正是「静默失效」这类问题，
 * 而且失败信息直接给出文件行号，改起来一秒。
 *
 * 跑法：`node --test tests/task-timeline-audit.test.ts`（不依赖 dist，纯文本扫描）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const SRC = join(process.cwd(), 'dasep-modules', 'dasep-employee', 'backend', 'src')

/**
 * 批次级动作的白名单：一次操作横跨多条任务，没有单一 `taskId` 可言，
 * 它们属于「谁按了按钮」而不是「这条任务发生了什么」，因此不进单任务时间轴。
 */
const BATCH_ACTIONS = new Set(['task/plan', 'task/assign-lead'])

/** 递归收集 .ts 源码（审计只写在 src 顶层与 im/ 等子目录，一并扫）。 */
function walk(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist') continue
        const full = join(dir, name)
        if (statSync(full).isDirectory()) out.push(...walk(full))
        else if (name.endsWith('.ts')) out.push(full)
    }
    return out
}

/** 扫描出「`action: 'task/xxx'` 但附近 9 行内没有 taskId」的审计调用。 */
function findMissingTaskId(): { where: string; action: string }[] {
    const missing: { where: string; action: string }[] = []
    for (const file of walk(SRC)) {
        const lines = readFileSync(file, 'utf8').split('\n')
        lines.forEach((line, i) => {
            const hit = /action: '(task\/[a-z-]+)'/.exec(line)
            if (hit === null) return
            const action = hit[1]!
            if (BATCH_ACTIONS.has(action)) return
            // 一条 auditLog 从 action 到 detailJson 通常 1-4 行；给 9 行余量容纳多行 detailJson 对象。
            const nearby = lines.slice(i, i + 9).join('\n')
            if (!/taskId/.test(nearby)) {
                missing.push({ where: `${relative(process.cwd(), file)}:${i + 1}`, action })
            }
        })
    }
    return missing
}

test('每条 task/* 审计都带 taskId，否则它不会出现在任务时间轴上', () => {
    const missing = findMissingTaskId()
    assert.deepEqual(
        missing,
        [],
        `以下审计缺 taskId（时间轴会静默漏掉它们）：\n${missing.map((m) => `  ${m.where}  ${m.action}`).join('\n')}`,
    )
})

test('白名单没有腐烂：批次级动作必须仍然存在', () => {
    const all = new Set<string>()
    for (const file of walk(SRC)) {
        const text = readFileSync(file, 'utf8')
        for (const hit of text.matchAll(/action: '(task\/[a-z-]+)'/g)) all.add(hit[1]!)
    }
    for (const action of BATCH_ACTIONS) {
        // 白名单里的条目如果被改名/删掉，这条断言会提醒清理，避免「白名单越长越没人看」
        assert.equal(all.has(action), true, `白名单里的 ${action} 在源码中已不存在，请同步清理 BATCH_ACTIONS`)
    }
})
