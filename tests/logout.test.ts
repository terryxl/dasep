import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
    DasepHttpClient,
    clearSession,
    getSession,
    setSession,
    type DasepContext,
} from '@dasep-ai/common'
import { createMemorySecretStore } from '../dasep-storage/src/secret/factory.ts'
import { logoutSession } from '../host/logout.ts'
import { writeRefreshToken } from '../host/refresh.ts'

function makeCtx(): DasepContext {
    return {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        dasepSecrets: createMemorySecretStore(),
    } as unknown as DasepContext
}

afterEach(() => {
    clearSession()
    DasepHttpClient.setGlobal(undefined)
})

test('logoutSession：清空内存明文、refresh_token、登录态、全局客户端与 ctx.dasepHttp', async () => {
    const ctx = makeCtx()

    // 预置登录态数据：access_token、任意内存机密（DEK / 模型 Key）、refresh_token
    ctx.dasepSecrets!.setAccessToken('token-abc')
    ctx.dasepSecrets!.set('tenant_dek', Buffer.alloc(32, 1))
    ctx.dasepSecrets!.set('model_key_m1', 'secret-key')
    await writeRefreshToken(ctx, 'refresh-xyz')

    // 登录态 + 全局客户端
    setSession({ merchantId: 'm1', departmentId: 'd1', userId: 'u1', requestMacKey: 'a'.repeat(64), loggedInAt: 1 })
    const client = new DasepHttpClient({
        baseUrl: 'http://saas',
        serviceToken: 'token-abc',
        identity: { merchantId: 'm1', departmentId: 'd1', userId: 'u1' },
        requestMacKey: 'a'.repeat(64),
    })
    DasepHttpClient.setGlobal(client)
    ctx.dasepHttp = client

    await logoutSession(ctx)

    // 内存明文全部清空（access_token / DEK / 模型 Key）
    assert.equal(ctx.dasepSecrets!.getAccessToken(), undefined)
    assert.equal(ctx.dasepSecrets!.get<unknown>('tenant_dek'), undefined)
    assert.equal(ctx.dasepSecrets!.get<unknown>('model_key_m1'), undefined)
    // refresh_token 内存降级位 / 钥匙串亦清（clearAll 已覆盖内存；钥匙串清由 clearRefreshToken 负责，不抛）
    assert.equal(ctx.dasepSecrets!.get<unknown>('refresh_token_degraded'), undefined)

    // 登录态、全局客户端、ctx.dasepHttp 全部清空
    assert.equal(getSession(), undefined)
    assert.equal(DasepHttpClient.getGlobal(), undefined)
    assert.equal(ctx.dasepHttp, undefined)
})

test('logoutSession：未登录 / 未装任何凭据时调用不抛错（幂等清理）', async () => {
    const ctx = makeCtx()
    await logoutSession(ctx) // 不应 throw
    assert.equal(getSession(), undefined)
    assert.equal(DasepHttpClient.getGlobal(), undefined)
    assert.equal(ctx.dasepHttp, undefined)
})
