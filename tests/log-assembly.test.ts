import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupHostLogging } from '../dasep-host/log.ts'

test('setupHostLogging：返回 store 与 hostLogger（scope=dasep-host）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-log-'))
    try {
        const { store, hostLogger } = await setupHostLogging(dir)
        assert.ok(store, '应返回日志 sink')
        assert.equal(hostLogger.scope, 'dasep-host')
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('setupHostLogging：无 app.json（日志配置缺失）→ 回落默认，不抛错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-log-'))
    try {
        const { store, hostLogger } = await setupHostLogging(dir)
        assert.equal(hostLogger.scope, 'dasep-host')
        assert.ok(store)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})
