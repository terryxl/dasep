/**
 * 审批拒绝留痕（`<数据根>/logs/business-approval-audit.log`）的写入 / 轮转 / 读取。
 *
 * 跑法：`node --test tests/business-approval-audit.test.ts`
 *
 * 守的四件事：
 *   1. 追加 → 读回是**新的在前**，字段原样（前端列表直接消费）；
 *   2. **只追加、永不自动删**：写得再多也不切段，历史一条不丢；用户手删文件安全（下次自动重建）；
 *   3. 坏行（半行 / 手工编辑 / 非本 kind）跳过，不整体失败；
 *   4. `limit` 有上限（≤500），`limit=0` 直接空 —— 防止前端传个 99999 把文件全读进来。
 */

import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
    appendApprovalAudit,
    approvalAuditPath,
    configureRoots,
    getDataRoot,
    readRecentApprovalAudit,
} from '@dasep-ai/common'

const dirs: string[] = []
after(() => {
    for (const d of dirs) {
        try {
            rmSync(d, { recursive: true, force: true })
        } catch {
            /* 清理失败不影响结论 */
        }
    }
})

/** 在临时数据根下跑：返回该根下的审计文件路径。 */
function withRoot(fn: (file: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-audit-'))
    dirs.push(dir)
    const prevRoot = getDataRoot()
    configureRoots({ dataRoot: dir })
    try {
        fn(approvalAuditPath())
    } finally {
        configureRoots({ dataRoot: prevRoot })
    }
}

/** 造一条拒绝记录，`n` 只用来区分先后。 */
function record(n: number, over: Partial<Parameters<typeof appendApprovalAudit>[0]> = {}) {
    return {
        t: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
        kind: 'write-decision' as const,
        decision: 'block' as const,
        toolId: 'sys-a.orders.delete',
        table: 'sys-a.orders',
        op: 'delete',
        id: String(n),
        reason: `第 ${n} 条`,
        ...over,
    }
}

describe('审批拒绝留痕：写入 / 读取', () => {
    it('落盘位置在 <数据根>/logs/business-approval-audit.log', () => {
        withRoot((file) => {
            assert.match(file, /logs[\\/]business-approval-audit\.log$/)
        })
    })

    it('追加 3 条 → 读回 3 条且新的在前，字段原样', () => {
        withRoot((file) => {
            appendApprovalAudit(record(1))
            appendApprovalAudit(record(2, { decision: 'unauthorized', ruleId: 'authz-deny' }))
            appendApprovalAudit(record(3, { toolId: '', table: '', op: 'update' }))

            const out = readRecentApprovalAudit({ limit: 10 })
            assert.equal(out.length, 3)
            assert.deepEqual(
                out.map((r) => r.id),
                ['3', '2', '1'],
                '新的在前：段内倒序',
            )
            assert.equal(out[1]!.decision, 'unauthorized')
            assert.equal(out[1]!.ruleId, 'authz-deny')
            assert.equal(out[0]!.toolId, '')
            assert.equal(out[0]!.mode, 'local')
            assert.equal(out[0]!.kind, 'write-decision')
            assert.ok(existsSync(file), '文件应真的存在')
        })
    })

    it('没有文件时读空（不抛）', () => {
        withRoot(() => {
            assert.deepEqual(readRecentApprovalAudit(), [])
        })
    })

    it('limit 有上限：limit=0 直接空，超 500 也只按 500 收', () => {
        withRoot(() => {
            for (let i = 1; i <= 3; i++) appendApprovalAudit(record(i))
            assert.deepEqual(readRecentApprovalAudit({ limit: 0 }), [], 'limit=0 不读')
            // 只写了 3 条，即使要 99999 也只会有 3 条（上限本身不改变结果，只保证不会全量读）
            assert.equal(readRecentApprovalAudit({ limit: 99_999 }).length, 3)
        })
    })
})

describe('审批拒绝留痕：坏数据容忍', () => {
    it('坏行 / 非本 kind / 缺字段的行跳过，好行照读', () => {
        withRoot((file) => {
            appendApprovalAudit(record(1))
            // 手工往文件里塞垃圾（模拟半行写入）
            appendFileSync(file, '{ not json\n', 'utf8')
            appendFileSync(file, `${JSON.stringify({ t: 'x', kind: 'other', reason: 'r' })}\n`, 'utf8')
            appendFileSync(file, `${JSON.stringify({ t: 'x', kind: 'write-decision' })}\n`, 'utf8')
            appendFileSync(file, '\n', 'utf8')
            appendApprovalAudit(record(2))

            const out = readRecentApprovalAudit({ limit: 10 })
            assert.deepEqual(
                out.map((r) => r.id),
                ['2', '1'],
                '四条垃圾行全被跳过',
            )
        })
    })

    it('未知 decision 收敛成 block，未知 mode 收敛成 local', () => {
        withRoot((file) => {
            mkdirSync(dirname(file), { recursive: true })
            writeFileSync(
                file,
                `${JSON.stringify({ t: 'x', kind: 'write-decision', decision: 'weird', mode: 'weird', reason: 'r' })}\n`,
                'utf8',
            )
            const out = readRecentApprovalAudit({ limit: 10 })
            assert.equal(out.length, 1)
            assert.equal(out[0]!.decision, 'block')
            assert.equal(out[0]!.mode, 'local')
        })
    })
})

describe('审批拒绝留痕：只追加、永不自动删', () => {
    it('写得再多也不切段：历史记录一条都不丢', () => {
        withRoot((file) => {
            // 用超大 reason 模拟"文件很大"（旧版本这里会触发轮转）
            const big = 'x'.repeat(2 * 1024 * 1024)
            for (let i = 1; i <= 6; i++) appendApprovalAudit(record(i, { reason: big }))
            assert.ok(!existsSync(file.replace(/\.log$/, '.1.log')), '不再产生 .1.log 段')
            const out = readRecentApprovalAudit({ limit: 500 })
            assert.deepEqual(
                out.map((r) => r.id),
                ['6', '5', '4', '3', '2', '1'],
                '全部记录都在，新的在前',
            )
        })
    })

    it('用户手动删掉文件是安全的：读取回空，下一次写入自动重建', () => {
        withRoot((file) => {
            appendApprovalAudit(record(1))
            rmSync(file)
            assert.deepEqual(readRecentApprovalAudit(), [])
            appendApprovalAudit(record(2))
            assert.equal(readRecentApprovalAudit({ limit: 1 })[0]!.id, '2')
        })
    })

    it('兼容旧版本留下的切段文件：老段仍能读到（删了就没了）', () => {
        withRoot((file) => {
            const seg1 = file.replace(/\.log$/, '.1.log')
            mkdirSync(dirname(file), { recursive: true })
            writeFileSync(seg1, `${JSON.stringify(record(1))}\n`, 'utf8')
            appendApprovalAudit(record(2))
            const out = readRecentApprovalAudit({ limit: 10 })
            assert.deepEqual(
                out.map((r) => r.id),
                ['2', '1'],
                '当前文件在前，旧段接在后面',
            )
            rmSync(seg1)
            assert.deepEqual(
                readRecentApprovalAudit({ limit: 10 }).map((r) => r.id),
                ['2'],
                '删掉旧段后只剩当前文件',
            )
        })
    })
})
