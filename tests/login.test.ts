import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { clearSession, DasepHttpClient, getSession, type DasepContext } from 'dasep-common'
import { createMemorySecretStore } from '../dasep-storage/src/secret/factory.ts'
import { loginAndInit } from '../dasep-host/login.ts'

function makeCtx(): DasepContext {
    return {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        on: () => () => {},
        emit: () => {},
        dasepSecrets: createMemorySecretStore(),
        dasepRbac: { refresh: async () => ({ ok: true, refreshedAt: Date.now() }) },
    } as unknown as DasepContext
}

const SESSION = {
    token: 'token-abc',
    refreshToken: 'refresh-xyz',
    requestMacKey: 'a'.repeat(64),
    merchantId: 'm1',
    departmentId: 'd1',
    userId: 'u1',
    name: '张三',
    departmentName: '研发部',
    companyName: '某公司',
    employeeNo: 'EMP001',
}

let fetchMode: 'ok' | 'fail' = 'ok'
function stubFetch() {
    const original = globalThis.fetch
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch = async () => {
        if (fetchMode === 'fail') {
            return { ok: false, status: 500, statusText: 'Internal', text: async () => 'oops' } as unknown as Response
        }
        return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(SESSION) } as unknown as Response
    }
    return original
}

afterEach(() => {
    fetchMode = 'ok'
    clearSession()
    DasepHttpClient.setGlobal(undefined)
})

test('loginAndInit：登录成功 → 凭据落位（token→内存、refresh→钥匙串）、登录态、客户端、SDK、init', async () => {
    const orig = stubFetch()
    try {
        const ctx = makeCtx()
        const res = await loginAndInit(ctx, { username: 'u', password: 'p' }, { baseUrl: 'http://saas', timeoutMs: 3000 })
        assert.equal(res.ok, true)
        assert.equal(res.session?.token, 'token-abc')
        assert.equal(res.session?.refreshToken, 'refresh-xyz')

        // 凭据落位：token → 内存机密存储（access_token）
        assert.equal(ctx.dasepSecrets!.getAccessToken(), 'token-abc')

        // 登录态（身份 + 基础信息；令牌不进登录态）
        const session = getSession()
        assert.equal(session?.merchantId, 'm1')
        assert.equal(session?.departmentId, 'd1')
        assert.equal(session?.userId, 'u1')
        assert.equal(session?.name, '张三')
        assert.equal(session?.departmentName, '研发部')
        assert.equal(session?.companyName, '某公司')
        assert.equal(session?.employeeNo, 'EMP001')
        assert.equal((session as Record<string, unknown> | undefined)?.serviceToken, undefined) // 令牌不在此层

        // 全局客户端 + ctx.dasepHttp（Bearer=token，带身份与 MAC key）
        assert.ok(ctx.dasepHttp)
        assert.equal(ctx.dasepHttp.baseUrl, 'http://saas')
        assert.equal(ctx.dasepHttp.serviceToken, 'token-abc')
        assert.equal(ctx.dasepHttp.scope().merchantId, 'm1')
        assert.equal(DasepHttpClient.getGlobal(), ctx.dasepHttp)

        // 三个云端 SDK 装配（基于全局客户端）
        assert.ok(ctx.dasepModelSdk)
        assert.ok(ctx.dasepTelemetrySdk)
        assert.ok(ctx.dasepAuthorizationSdk)

        // init 编排结果存在（模型配置 / 授权 / 遥测步骤；云端拉取可能因 mock 失败记 error，不阻断）
        assert.ok(res.init)
        assert.ok(res.init!.steps.includes('model-config'))
        assert.ok(res.init!.steps.includes('authorization'))
        assert.ok(res.init!.steps.includes('telemetry'))
    } finally {
        ;(globalThis as unknown as { fetch: typeof fetch }).fetch = orig
    }
})

test('loginAndInit：登录失败（云端 500）→ ok:false、不写登录态、不装客户端', async () => {
    const orig = stubFetch()
    try {
        fetchMode = 'fail'
        const ctx = makeCtx()
        const res = await loginAndInit(ctx, { username: 'u', password: 'p' }, { baseUrl: 'http://saas' })
        assert.equal(res.ok, false)
        assert.match(res.error ?? '', /non-JSON|HTTP|Internal/)
        assert.equal(getSession(), undefined)
        assert.equal(ctx.dasepHttp, undefined)
        assert.equal(ctx.dasepModelSdk, undefined)
        assert.equal(ctx.dasepSecrets!.getAccessToken(), undefined)
    } finally {
        ;(globalThis as unknown as { fetch: typeof fetch }).fetch = orig
    }
})

test('loginAndInit：未配 baseUrl（本地单机）→ ok:false', async () => {
    const orig = stubFetch()
    try {
        const ctx = makeCtx()
        const res = await loginAndInit(ctx, { username: 'u', password: 'p' }, { baseUrl: '' })
        assert.equal(res.ok, false)
        assert.match(res.error ?? '', /saas.baseUrl/)
        assert.equal(getSession(), undefined)
        assert.equal(ctx.dasepHttp, undefined)
    } finally {
        ;(globalThis as unknown as { fetch: typeof fetch }).fetch = orig
    }
})
