import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DasepContext } from '@dasep-ai/common'
import { startDasep } from '../host/start.ts'

function makeMockCtx(overrides: Record<string, unknown> = {}): DasepContext {
    return {
        on: () => () => {},
        emit: () => {},
        plugin: async () => {},
        ...overrides,
    } as unknown as DasepContext
}

test('startDasep：一次收口日志 / 服务装配 / 插件加载', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-start-'))
    const recorded: string[] = []
    const ctx = makeMockCtx({ plugin: async (mod: { name: string }) => void recorded.push(mod.name) })
    try {
        const { logging, bootstrap, plugins, errorHandler } = await startDasep(ctx, { uiWs: false, 
            root: process.cwd(),
            configDir: dir,
            logRoot: join(dir, 'logs'),
            pluginConfigs: { 'dasep-manager': { enable_hook_router: false } },
        })

        // 1) 日志
        assert.equal(logging.hostLogger.scope, 'dasep-host')
        assert.ok(logging.store)

        // 1.5) 全局错误处理已挂载，且可 dispose
        assert.equal(typeof errorHandler.dispose, 'function')

        // 2) 服务装配：宿主 logger + secrets 注入 ctx
        assert.equal((ctx as any).dasepLogger?.scope, 'dasep-host', '宿主 logger 应注入 ctx.dasepLogger')
        assert.ok((ctx as any).dasepSecrets, '内存机密存储应注入 ctx.dasepSecrets')
        assert.ok(bootstrap.dasepSecrets)

        // 3) 插件加载：36 个真实 manifest 插件全 ok，config 透传
        assert.equal(plugins.length, 36)
        assert.ok(plugins.every((p) => p.ok))
        assert.ok(recorded.includes('dasep-manager'))

        errorHandler.dispose()
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('startDasep：不装配 secrets（secrets:false）→ ctx.dasepSecrets 保持 undefined', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-start-'))
    const ctx = makeMockCtx()
    try {
        const { bootstrap } = await startDasep(ctx, { uiWs: false,  root: process.cwd(), configDir: dir, secrets: false })
        assert.equal(bootstrap.dasepSecrets, undefined)
        assert.equal((ctx as any).dasepSecrets, undefined)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})
