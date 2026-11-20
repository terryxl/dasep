/**
 * 存储层集成测试：dasep_approval_task 建表 + DAO（insert 幂等 / 惰性过期 / 乐观锁 / 消费一次性）。
 *
 * 跑在**临时库**（os.tmpdir 下唯一目录），不碰真实 ~/.dasep/dsh/storages/sqlite/main.db。
 * import：dasep-common 经 dasep-desktop/node_modules 软链；dasep-storage 经仓库相对路径
 * ../../dasep-storage/dist/index.js（与 host 层同规则）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApprovalTask, type ApprovalSubject, type ApprovalTask } from '@dasep-ai/common'
import { createAppDbAt, ensureApprovalTaskSchema, createApprovalTaskStore } from '@dasep-ai/storage'

const SKILL_SUBJECT: ApprovalSubject = {
    kind: 'skill',
    name: 'finance-voucher-skill',
}

const APPROVER = {
    resolve: 'role:admin',
    timeout: '12h',
} as const

/**
 * Windows 上 SQLite WAL 的 -wal/-shm 句柄在 db.close() 后可能延迟释放 → rmSync 偶发 EBUSY。
 * 同步重试（Atomics.wait 小睡），避免测试本身失败误报为存储实现问题。
 */
function cleanup(dir: string): void {
    const nap = new Int32Array(new SharedArrayBuffer(4))
    for (let i = 0; i < 8; i += 1) {
        try {
            rmSync(dir, { recursive: true, force: true })
            return
        } catch {
            Atomics.wait(nap, 0, 0, 60)
        }
    }
}

function makeTask(over: Partial<ApprovalTask> = {}): ApprovalTask {
    const base = createApprovalTask({
        subject: SKILL_SUBJECT,
        sessionId: 'sess-integration',
        toolName: 'skill',
        taskKind: 'skill',
        risk: 'high',
        argsSummary: 'name=finance-voucher-skill',
        approver: { resolved: ['role:admin'], spec: APPROVER },
    })
    return { ...base.task, ...over }
}

test('schema：首次建表 true，重复调用 false（幂等）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-schema-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        const first = await ensureApprovalTaskSchema(db)
        const second = await ensureApprovalTaskSchema(db)
        assert.equal(first, true)
        assert.equal(second, false)
        // 表真实存在
        const rows = await db.query<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_approval_task'",
        )
        assert.equal(rows.length, 1)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('insert：新单 ok:true；同 idempotencyKey 重复建单返回 existing（跨会话也复用单号）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-store-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensureApprovalTaskSchema(db)
        const store = createApprovalTaskStore(db)

        const task = makeTask({ idempotencyKey: 'hash-abc' })
        const first = await store.insert(task)
        assert.deepEqual(first, { ok: true })

        const dup = makeTask({ idempotencyKey: 'hash-abc' })
        const second = await store.insert(dup)
        assert.equal(second.ok, false)
        if (!second.ok) {
            assert.equal(second.existing.taskId, task.taskId)
            assert.equal(second.existing.idempotencyKey, 'hash-abc')
        }

        // ★ B 方案：换会话、同一条业务操作 → 仍然复用同一张单（unique 索引不含 session_id）
        const otherSession = makeTask({ idempotencyKey: 'hash-abc', sessionId: 'sess-other' })
        const third = await store.insert(otherSession)
        assert.equal(third.ok, false)
        if (!third.ok) assert.equal(third.existing.taskId, task.taskId)

        // 不同键照常新建（不误伤）
        const fresh = await store.insert(makeTask({ idempotencyKey: 'hash-def', sessionId: 'sess-other' }))
        assert.deepEqual(fresh, { ok: true })
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('schema 迁移：旧唯一索引 (session_id, idempotency_key) → 新 (idempotency_key)，不改数据', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-schema-mig-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        // 先按「老结构」建表 + 老索引（模拟升级前的库）
        await db.exec(`CREATE TABLE dasep_approval_task (
            task_id TEXT NOT NULL PRIMARY KEY, ticket_code TEXT NOT NULL, tenant_id TEXT NOT NULL,
            user_id TEXT NOT NULL DEFAULT '', department_id TEXT NOT NULL DEFAULT '',
            subject_json TEXT NOT NULL, matched_rule_json TEXT, session_id TEXT NOT NULL, turn_id TEXT,
            call_id TEXT, tool_name TEXT NOT NULL, asked_at INTEGER NOT NULL, task_kind TEXT NOT NULL,
            business_json TEXT, amount_json TEXT, risk TEXT NOT NULL, args_summary TEXT, args_json TEXT,
            diff_json TEXT, preview_json TEXT, status TEXT NOT NULL DEFAULT 'pending',
            approver_json TEXT NOT NULL, decision_json TEXT, idempotency_key TEXT NOT NULL,
            expires_at TEXT NOT NULL, consumed_at TEXT, decision_source TEXT,
            revision INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID`)
        await db.exec('CREATE UNIQUE INDEX idx_dasep_approval_live ON dasep_approval_task (session_id, idempotency_key)')

        const changed = await ensureApprovalTaskSchema(db)
        assert.equal(changed, true, '索引重建必须报告结构变更')

        const cols = await db.query<{ name: string }>("SELECT name FROM pragma_index_info('idx_dasep_approval_live')")
        assert.deepEqual(cols.map((c) => c.name), ['idempotency_key'], '唯一索引必须改成全局幂等键')

        // 再调一次：已是最新结构 → 不报变更、不重建
        assert.equal(await ensureApprovalTaskSchema(db), false)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('listBySession / listPending / get：按 askedAt 倒序，pending 之外不在 listPending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-store-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensureApprovalTaskSchema(db)
        const store = createApprovalTaskStore(db)

        await store.insert(makeTask({ idempotencyKey: 'k1' }))
        await store.insert(makeTask({ idempotencyKey: 'k2' }))

        const bySession = await store.listBySession('sess-integration')
        assert.equal(bySession.length, 2)
        // 倒序：后插入的在前
        assert.equal(bySession[0].idempotencyKey, 'k2')
        assert.equal(bySession[1].idempotencyKey, 'k1')

        const pending = await store.listPending()
        assert.equal(pending.length, 2)

        const one = await store.get(bySession[0].taskId)
        assert.ok(one !== undefined)
        assert.equal(one!.idempotencyKey, 'k2')
        assert.equal(one!.subject.kind, 'skill')
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('惰性过期：expiresAt 已过 → listPending 不含、listBySession/get 显示 expired', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-store-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensureApprovalTaskSchema(db)
        const store = createApprovalTaskStore(db)

        await store.insert(makeTask({ idempotencyKey: 'k-live', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }))
        const expiredTask = makeTask({ idempotencyKey: 'k-expired', expiresAt: new Date(Date.now() - 1_000).toISOString() })
        await store.insert(expiredTask)

        const pending = await store.listPending()
        assert.equal(pending.length, 1)
        assert.equal(pending[0].idempotencyKey, 'k-live')

        const bySession = await store.listBySession('sess-integration')
        const expired = bySession.find((t) => t.idempotencyKey === 'k-expired')
        assert.ok(expired !== undefined)
        assert.equal(expired!.status, 'expired')

        const got = await store.get(expiredTask.taskId)
        assert.equal(got!.status, 'expired')
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('updateStatus：乐观锁（revision 不匹配 false；匹配 true 且写 decision）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-store-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensureApprovalTaskSchema(db)
        const store = createApprovalTaskStore(db)

        const task = makeTask({ idempotencyKey: 'k-lock' })
        await store.insert(task)

        // 错误 revision → false
        const bad = await store.updateStatus(task.taskId, { status: 'approved', decisionSource: 'local' }, 999)
        assert.equal(bad, false)
        const still = await store.get(task.taskId)
        assert.equal(still!.status, 'pending')

        // 正确 revision=0 → true 且 decision 写入
        const ok = await store.updateStatus(
            task.taskId,
            { status: 'approved', decision: { actor: 'role:admin', action: 'approve', at: new Date().toISOString() }, decisionSource: 'local' },
            0,
        )
        assert.equal(ok, true)
        const after = await store.get(task.taskId)
        assert.equal(after!.status, 'approved')
        assert.equal(after!.decision?.action, 'approve')
        assert.equal(after!.decisionSource, 'local')

        // 已推进后旧 revision 再推 → false
        const again = await store.updateStatus(task.taskId, { status: 'rejected' }, 0)
        assert.equal(again, false)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('findLive + markConsumed：approved 且未消费才命中；消费后一次 false、二次 false（一次性）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-store-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensureApprovalTaskSchema(db)
        const store = createApprovalTaskStore(db)

        const live = makeTask({ idempotencyKey: 'k-live2' })
        await store.insert(live)
        // 手动推进为 approved（C3d 判定的活单前提）
        const ok = await store.updateStatus(live.taskId, { status: 'approved', decisionSource: 'local' }, 0)
        assert.equal(ok, true)

        const hit = await store.findLive('k-live2')
        assert.ok(hit !== undefined)
        assert.equal(hit!.taskId, live.taskId)

        const first = await store.markConsumed(live.taskId)
        assert.equal(first, true)
        const second = await store.markConsumed(live.taskId)
        assert.equal(second, false)

        const miss = await store.findLive('k-live2')
        assert.equal(miss, undefined)
        await db.close()
    } finally {
        cleanup(dir)
    }
})
