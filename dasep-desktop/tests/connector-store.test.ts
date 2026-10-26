/**
 * 存储层集成测试：dasep_connector_profile / dasep_connector_instance 建表 + DAO
 * （seed/upsert 幂等 / 实例创建默认值 / 状态更新 / 删除 / 脏行跳过）。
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
import { createAppDbAt, ensureConnectorSchema, createConnectorStore } from '@dasep-ai/storage'

/** Windows 上 SQLite WAL 句柄延迟释放 → 同步重试防 EBUSY（同 prompt-store.test.ts）。 */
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

test('schema：首次建表 true，重复调用 false（幂等）；两表真实存在', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-connector-schema-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        const first = await ensureConnectorSchema(db)
        const second = await ensureConnectorSchema(db)
        assert.equal(first, true)
        assert.equal(second, false)
        const rows = await db.query<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('dasep_connector_profile','dasep_connector_instance') ORDER BY name",
        )
        assert.deepEqual(rows.map((r) => r.name), ['dasep_connector_instance', 'dasep_connector_profile'])
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('profile：upsert 预置目录（configTemplate JSON 往返 + 默认值），list 返回记录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-connector-profile-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensureConnectorSchema(db)
        const store = createConnectorStore(db)
        const rec = await store.upsertProfile({
            code: 'mcp-memory',
            name: '记忆测试',
            description: 'MCP Reference Memory（官方 servers）',
            transport: 'stdio',
            configTemplate: [
                { key: 'serverName', label: '连接器名', type: 'text', required: true },
                { key: 'env', label: '环境变量(JSON)', type: 'textarea' },
            ],
            command: 'mcp-server-memory',
            args: [],
            env: {},
            icon: 'plug',
            risk: 'low',
        })
        assert.equal(rec.name, '记忆测试')
        assert.equal(rec.transport, 'stdio')
        assert.equal(rec.command, 'mcp-server-memory')
        assert.equal(rec.configTemplate.length, 2)
        assert.equal(rec.configTemplate[0]?.key, 'serverName')
        assert.equal(rec.configTemplate[0]?.required, true)
        assert.equal(rec.source, 'bundled')
        assert.equal(rec.risk, 'low')

        const list = await store.listProfiles()
        assert.equal(list.length, 1)
        assert.equal(list[0]?.code, 'mcp-memory')
        const byCode = await store.getProfile('mcp-memory')
        assert.equal(byCode?.configTemplate[1]?.label, '环境变量(JSON)')
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('instance：create 默认值落库（created / user / user 作用域），config 原文往返；状态 update 生效', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-connector-instance-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensureConnectorSchema(db)
        const store = createConnectorStore(db)
        await store.upsertProfile({ code: 'mcp-memory', name: '记忆测试', transport: 'stdio' })
        const inst = await store.createInstance({
            serverName: 'mcp-memory',
            profileCode: 'mcp-memory',
            name: '本地记忆',
            transport: 'stdio',
            config: { command: 'mcp-server-memory', args: [], env: {} },
        })
        assert.equal(inst.state, 'created')
        assert.equal(inst.source, 'user')
        assert.equal(inst.scope, 'user')
        assert.equal(inst.risk, 'low')
        assert.deepEqual(inst.config, { command: 'mcp-server-memory', args: [], env: {} })
        assert.ok(inst.createdAt > 0)

        const updated = await store.updateInstance('mcp-memory', { state: 'enabled', config: { command: 'mcp-server-memory', args: ['--x'], env: { K: 'v' } } })
        assert.equal(updated?.state, 'enabled')
        assert.deepEqual(updated?.config, { command: 'mcp-server-memory', args: ['--x'], env: { K: 'v' } })
        assert.equal(updated?.createdAt, inst.createdAt)
        assert.ok((updated?.updatedAt ?? 0) >= inst.updatedAt)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('instance：serverName 主键唯一约束；remove 删除且 patch 前置字段可更新', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-connector-remove-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensureConnectorSchema(db)
        const store = createConnectorStore(db)
        await store.upsertProfile({ code: 'mcp-memory', name: '记忆测试', transport: 'stdio' })
        await store.createInstance({
            serverName: 'a',
            profileCode: 'mcp-memory',
            name: 'A',
            transport: 'stdio',
            config: { command: 'mcp-server-memory' },
        })
        await assert.rejects(
            store.createInstance({
                serverName: 'a',
                profileCode: 'mcp-memory',
                name: 'A2',
                transport: 'stdio',
                config: { command: 'mcp-server-memory' },
            }),
            /UNIQUE|PRIMARY/,
        )
        const upd = await store.updateInstance('a', { permissionPolicy: '{"tools":["mcp__a__*"]}' })
        assert.equal(upd?.permissionPolicy, '{"tools":["mcp__a__*"]}')
        assert.equal(await store.removeInstance('a'), true)
        assert.equal(await store.getInstance('a'), undefined)
        assert.equal(await store.removeInstance('a'), false)
        await db.close()
    } finally {
        cleanup(dir)
    }
})

test('脏行跳过：state/transport 字面量非法的行不出现在 list（读路径容错）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-connector-dirty-'))
    try {
        const db = createAppDbAt(join(dir, 'test.db'))
        await db.open()
        await ensureConnectorSchema(db)
        await db.exec(
            "INSERT INTO dasep_connector_instance (server_name, profile_code, name, transport, config_json, state) VALUES ('bad', 'p', 'B', 'bogus', '{}', 'bogus')",
        )
        const store = createConnectorStore(db)
        assert.equal((await store.listInstances()).length, 0)
        // profile 目录读取不受脏实例影响
        assert.deepEqual(await store.listProfiles(), [])
        await db.close()
    } finally {
        cleanup(dir)
    }
})
