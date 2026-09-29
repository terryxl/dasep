import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { clearSession, DasepHttpClient, getSession, setSession, type DasepContext } from 'dasep-common'
import { createMemorySecretStore } from '../dasep-storage/src/secret/factory.ts'
import {
    REFRESH_DEGRADED_KEY,
    readRefreshToken,
    refreshSession,
    writeRefreshToken,
} from '../dasep-host/refresh.ts'

function makeCtx(): DasepContext {
    return {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        on: () => () => {},
        emit: () => {},
        dasepSecrets: createMemorySecretStore(),
    } as unknown as DasepContext
}

const IDENTITY = { merchantId: 'm1', departmentId: 'd1', userId: 'u1' }

let fetchMode: 'ok' | 'fail' = 'ok'
const NEW = { token: 'new-token', refreshToken: 'new-rt', requestMacKey: 'b'.repeat(64) }
function stubFetch() {
    const original = globalThis.fetch
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch = async () => {
        if (fetchMode === 'fail') {
            return { ok: false, status: 401, statusText: 'Unauthorized', text: async () => 'nope' } as unknown as Response
        }
        return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(NEW) } as unknown as Response
    }
    return original
}

afterEach(() => {
    fetchMode = 'ok'
    clearSession()
    DasepHttpClient.setGlobal(undefined)
})

test('writeRefreshToken：钥匙串不可用 → 降级内存；readRefreshToken 从内存读回', async () => {
    const ctx = makeCtx()
    // 该环境钥匙串（Windows DPAPI）写入可能失败 → writeRefreshToken 应降级内存
    const { stored } = await writeRefreshToken(ctx, 'rt-abc')
    assert.ok(stored === 'keychain' || stored === 'memory') // 两种结果都可接受
    assert.equal(await readRefreshToken(ctx), 'rt-abc') // 内存降级位优先 / 钥匙串兜底，至少能读回
    assert.equal(ctx.dasepSecrets!.get(REFRESH_DEGRADED_KEY), 'rt-abc')
})

test('refreshSession：成功 → 新 token 写内存、客户端重建、MAC key 更新', async () => {
    const orig = stubFetch()
    try {
        const ctx = makeCtx()
        setSession({ ...IDENTITY, requestMacKey: 'a'.repeat(64), loggedInAt: Date.now() })
        ctx.dasepSecrets!.set(REFRESH_DEGRADED_KEY, 'old-rt') // 模拟 refresh_token（降级位置）

        const res = await refreshSession(ctx, { baseUrl: 'http://saas' })
        assert.equal(res.ok, true)
        assert.equal(res.token, 'new-token')

        // 新 token → 内存机密存储
        assert.equal(ctx.dasepSecrets!.getAccessToken(), 'new-token')

        // 客户端重建：Bearer=新 token
        assert.ok(ctx.dasepHttp)
        assert.equal(ctx.dasepHttp.serviceToken, 'new-token')
        assert.equal(DasepHttpClient.getGlobal(), ctx.dasepHttp)

        // 登录态身份不变、MAC key 更新
        const session = getSession()
        assert.equal(session?.merchantId, 'm1')
        assert.equal(session?.requestMacKey, 'b'.repeat(64))

        // refresh_token 轮换落位（钥匙串优先或降级内存，至少可读回）
        assert.equal(await readRefreshToken(ctx), 'new-rt')
    } finally {
        ;(globalThis as unknown as { fetch: typeof fetch }).fetch = orig
    }
})

test('refreshSession：无 refresh_token → ok:false', async () => {
    const orig = stubFetch()
    try {
        const ctx = makeCtx()
        const res = await refreshSession(ctx, { baseUrl: 'http://saas' })
        assert.equal(res.ok, false)
        assert.match(res.error ?? '', /refresh_token/)
        assert.equal(ctx.dasepHttp, undefined)
    } finally {
        ;(globalThis as unknown as { fetch: typeof fetch }).fetch = orig
    }
})

test('refreshSession：云端拒绝（401）→ ok:false、不更新凭据', async () => {
    const orig = stubFetch()
    try {
        fetchMode = 'fail'
        const ctx = makeCtx()
        ctx.dasepSecrets!.setAccessToken('old-token')
        ctx.dasepSecrets!.set(REFRESH_DEGRADED_KEY, 'old-rt')
        const res = await refreshSession(ctx, { baseUrl: 'http://saas' })
        assert.equal(res.ok, false)
        assert.match(res.error ?? '', /non-JSON|HTTP|Unauthorized/)
        assert.equal(ctx.dasepSecrets!.getAccessToken(), 'old-token') // 原 token 未动
    } finally {
        ;(globalThis as unknown as { fetch: typeof fetch }).fetch = orig
    }
})
