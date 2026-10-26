/**
 * 存储层集成测试：dasep_prompt 建表 + DAO（创建默认值 / upsert 幂等 / 删除 / 脏行跳过）。
 *
 * 跑在**临时库**（os.tmpdir 下唯一目录），不碰真实 ~/.dasep/storage/dasep.db。
 * import：dasep-common 经 dasep-desktop/node_modules 软链；dasep-storage 经仓库相对路径
 * ../../dasep-storage/dist/index.js（与 host 层同规则）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppDbAt, ensurePromptSchema, createPromptStore } from '@dasep-ai/storage'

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

test('schema：首次建表 true，重复调用 false（幂等）；表真实存在', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-prompt-schema-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        const first = await ensurePromptSchema(db)
        const second = await ensurePromptSchema(db)
        assert.equal(first, true)
        assert.equal(second, false)
        const rows = await db.query<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_prompt'",
        )
        assert.equal(rows.length, 1)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('schema 迁移：老表缺 enabled 列 → ensurePromptSchema 补列（历史版本升级路径）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-prompt-migrate-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        // 模拟历史版本建的表（无 enabled 列）
        await db.exec(`CREATE TABLE dasep_prompt (
            name TEXT NOT NULL PRIMARY KEY,
            description TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL DEFAULT '',
            category TEXT,
            tags_json TEXT DEFAULT '[]',
            version TEXT NOT NULL DEFAULT '1.0.0',
            source TEXT NOT NULL DEFAULT 'user',
            scope TEXT NOT NULL DEFAULT 'user',
            state TEXT NOT NULL DEFAULT 'approved',
            installed_by TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
            updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
        ) WITHOUT ROWID`)
        const changed = await ensurePromptSchema(db)
        assert.equal(changed, true)
        const cols = await db.query<{ name: string }>('PRAGMA table_info(dasep_prompt)')
        const names = new Set(cols.map((c) => c.name))
        assert.ok(names.has('enabled'), 'enabled 列应被补上')
        // 老数据默认启用（DEFAULT 1）
        const store = createPromptStore(db)
        const rec = await store.upsert({ name: 'legacy-p', description: 'd', content: 'c' })
        assert.equal(rec.enabled, true)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('create：默认值落库（source=user / scope=user / state=approved / version=1.0.0），list 返回记录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-prompt-create-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensurePromptSchema(db)
        const store = createPromptStore(db)
        const rec = await store.upsert({
            name: 'sales-copy',
            description: '按客户画像生成跟进话术',
            content: '你是资深销售……\n{{客户画像}}',
        })
        assert.equal(rec.name, 'sales-copy')
        assert.equal(rec.description, '按客户画像生成跟进话术')
        assert.equal(rec.content, '你是资深销售……\n{{客户画像}}')
        assert.equal(rec.source, 'user')
        assert.equal(rec.scope, 'user')
        assert.equal(rec.state, 'approved')
        assert.equal(rec.version, '1.0.0')
        assert.equal(rec.enabled, true) // 默认启用
        assert.ok(rec.createdAt > 0)

        const list = await store.list()
        assert.equal(list.length, 1)
        assert.equal(list[0]?.name, 'sales-copy')
        const byName = await store.getByName('sales-copy')
        assert.equal(byName?.content, rec.content)
        assert.equal(await store.count(), 1)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('upsert 幂等更新：同名更新 description/content，created_at 不变、updated_at 变化', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-prompt-upsert-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensurePromptSchema(db)
        const store = createPromptStore(db)
        const first = await store.upsert({ name: 'meeting-minutes', description: 'v1', content: 'c1' })
        const second = await store.upsert({ name: 'meeting-minutes', description: 'v2', content: 'c2', tags: ['纪要', '会议'] })
        assert.equal(second.description, 'v2')
        assert.equal(second.content, 'c2')
        assert.deepEqual(second.tags, ['纪要', '会议'])
        assert.equal(second.createdAt, first.createdAt)
        assert.ok(second.updatedAt >= first.updatedAt)
        assert.equal(await store.count(), 1)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('enabled：upsert 切换后 list/getByName 同步生效（详情 switch 的数据源）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-prompt-enabled-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensurePromptSchema(db)
        const store = createPromptStore(db)
        const first = await store.upsert({ name: 'daily-report', description: 'd', content: 'c' })
        assert.equal(first.enabled, true)
        const disabled = await store.upsert({ ...first, enabled: false })
        assert.equal(disabled.enabled, false)
        assert.equal((await store.getByName('daily-report'))?.enabled, false)
        assert.equal((await store.list())[0]?.enabled, false)
        // 再启用
        const reEnabled = await store.upsert({ ...disabled, enabled: true })
        assert.equal(reEnabled.enabled, true)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('remove：存在返回 true 且消失；不存在返回 false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-prompt-remove-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensurePromptSchema(db)
        const store = createPromptStore(db)
        await store.upsert({ name: 'todo-cleaner', description: 'd', content: 'c' })
        assert.equal(await store.remove('todo-cleaner'), true)
        assert.equal(await store.getByName('todo-cleaner'), undefined)
        assert.equal(await store.count(), 0)
        assert.equal(await store.remove('todo-cleaner'), false)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('脏行跳过：state 字面量非法的行不出现在 list（读路径容错）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-prompt-dirty-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensurePromptSchema(db)
        await db.exec(
            "INSERT INTO dasep_prompt (name, description, content, state) VALUES ('bad-state', 'd', 'c', 'bogus')",
        )
        const store = createPromptStore(db)
        const list = await store.list()
        assert.equal(list.length, 0)
        assert.equal(await store.count(), 1)
        await db.close()
    } finally {
        cleanup(dir)
    }
})
