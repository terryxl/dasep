import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyDshSkillGuard, name as pluginName } from '../dasep-desktop/host/dasep-skill-guard.ts'
import { setSandboxMode } from 'dasep-common'

/**
 * DSH 进程侧 skill-guard 装配（dasep-desktop/host/dasep-skill-guard.ts）回归测试。
 *
 * 背景（2026-10 只读仍写成功排查）：只读拦截靠 DSH 原生 `tools/pre-execute` 瀑布，它由
 * agent 在 **dasep-dsh** 里发射。dasep.patch.yml 里的 skill-guard 挂在 dasep-host
 * （MiniContext，无 waterfall），拦不到。故在 DSH 侧另挂一份装配（本测试的目标）。
 *
 * 这里用 fake cordis ctx 捕获 `tools/pre-execute` 监听器，直接驱动决策，断言三档行为。
 */

function makeFakeCtx() {
    const listeners = new Map<string, (exec: unknown, next: () => unknown) => unknown>()
    const ctx = {
        on: (event: string, fn: (exec: unknown, next: () => unknown) => unknown) => {
            listeners.set(event, fn)
            return () => listeners.delete(event)
        },
    }
    return { ctx, listeners }
}

test('dasep-skill-guard（DSH 侧）：是名为 dasep-skill-guard 的 cordis 插件', () => {
    assert.equal(pluginName, 'dasep-skill-guard')
    assert.equal(typeof applyDshSkillGuard, 'function')
})

test('dasep-skill-guard（DSH 侧）：apply 订阅 tools/pre-execute 瀑布', () => {
    const { ctx, listeners } = makeFakeCtx()
    applyDshSkillGuard(ctx)
    assert.equal(listeners.has('tools/pre-execute'), true)
})

test('dasep-skill-guard（DSH 侧）：只读档拦截写/命令类工具，可写/完全控制档放行', async () => {
    const { ctx, listeners } = makeFakeCtx()
    applyDshSkillGuard(ctx)
    const fire = async (name: string) =>
        (await listeners.get('tools/pre-execute')!({ name }, () => Promise.resolve({ kind: 'allow' }))) as { kind: string }

    try {
        setSandboxMode('read-only')
        assert.equal((await fire('write')).kind, 'deny')
        assert.equal((await fire('edit')).kind, 'deny')
        assert.equal((await fire('bash')).kind, 'deny')
        // 非写/命令类工具不受影响
        assert.equal((await fire('read')).kind, 'allow')

        setSandboxMode('workspace-write')
        assert.equal((await fire('write')).kind, 'allow')

        setSandboxMode('danger-full-access')
        assert.equal((await fire('write')).kind, 'allow')
    } finally {
        // 复位部署默认档，避免污染同进程后续用例
        setSandboxMode('workspace-write')
    }
})
