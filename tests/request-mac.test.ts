/**
 * 控制面请求摘要（request MAC）测试。
 * 口径见 docs/dasep/dasep-api.zh.md §2。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, createHash, createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import {
    DasepHttpClient,
    MAC_HEADERS,
    MAC_MAX_SKEW_SEC,
    bodyHash,
    canonicalize,
    computeMac,
    isExempt,
    verifyMac,
    EXEMPT_API_PARTS,
} from '@dasep-ai/common'

const KEY = randomBytes(32).toString('hex')

const base = {
    merchantId: 'm-1',
    departmentId: 'd-7',
    userId: 'u-42',
    timestamp: 1759000000,
    method: 'POST',
    path: '/api/v1/tenant/dek',
    body: { purpose: 'model' },
}

// ── 1. 摘要覆盖每个字段 ──────────────────────────────────────

describe('1. 摘要输入覆盖', () => {
    it('同一输入产生稳定摘要', () => {
        assert.equal(computeMac(base, KEY), computeMac(base, KEY))
    })

    it('改 merchantId 即变（防跨商户冒用）', () => {
        assert.notEqual(computeMac(base, KEY), computeMac({ ...base, merchantId: 'm-2' }, KEY))
    })

    it('改 departmentId 即变（防同商户跨部门越权）', () => {
        assert.notEqual(computeMac(base, KEY), computeMac({ ...base, departmentId: 'd-8' }, KEY))
    })

    it('改 userId 即变（防同部门内冒用他人）', () => {
        assert.notEqual(computeMac(base, KEY), computeMac({ ...base, userId: 'u-43' }, KEY))
    })

    it('改 timestamp 即变（防重放的基础）', () => {
        assert.notEqual(computeMac(base, KEY), computeMac({ ...base, timestamp: 1759000001 }, KEY))
    })

    it('改 method 即变（防把创建改成删除）', () => {
        assert.notEqual(computeMac(base, KEY), computeMac({ ...base, method: 'DELETE' }, KEY))
    })

    it('method 大小写无关（http 本身大小写不敏感）', () => {
        assert.equal(computeMac(base, KEY), computeMac({ ...base, method: 'post' }, KEY))
    })

    it('改 path 即变（防改端点）', () => {
        assert.notEqual(computeMac(base, KEY), computeMac({ ...base, path: '/api/v1/admin' }, KEY))
    })

    it('改 body 即变（防同路径换内容）', () => {
        assert.notEqual(computeMac(base, KEY), computeMac({ ...base, body: { purpose: 'other' } }, KEY))
    })

    it('query string 参与摘要', () => {
        assert.notEqual(
            computeMac({ ...base, path: '/api/v1/x?a=1' }, KEY),
            computeMac({ ...base, path: '/api/v1/x?a=2' }, KEY),
        )
    })

    it('改密钥即变', () => {
        const other = randomBytes(32).toString('hex')
        assert.notEqual(computeMac(base, KEY), computeMac(base, other))
    })
})

describe('2. 字段边界不可构造歧义', () => {
    it('分行符分隔使拼接歧义不可构造', () => {
        // 若用 '|' 无转义分隔，{a:'b|c'} 与 {a:'b', c:'c'} 不可区分
        const a = canonicalize({ ...base, merchantId: 'a', departmentId: 'b|c' })
        const b = canonicalize({ ...base, merchantId: 'a', departmentId: 'b', userId: 'c' })
        assert.notEqual(a, b)
    })

    it('规范串字段顺序固定（改动即协议变更）', () => {
        const c = canonicalize(base)
        const lines = c.split('\n')
        assert.equal(lines.length, 7)
        assert.equal(lines[0], 'm-1')
        assert.equal(lines[1], 'd-7')
        assert.equal(lines[2], 'u-42')
        assert.equal(lines[3], '1759000000')
        assert.equal(lines[4], 'POST')
        assert.equal(lines[5], '/api/v1/tenant/dek')
    })
})

// ── 3. body 哈希 ─────────────────────────────────────────────

describe('3. bodyHash', () => {
    it('空 body 取固定串，使「无 body」也是确定值', () => {
        assert.equal(bodyHash(undefined), 'empty')
        assert.equal(bodyHash(null), 'empty')
    })

    it('undefined 与 null 同值（都不发 body）', () => {
        assert.equal(bodyHash(undefined), bodyHash(null))
    })

    it('字符串与对象走各自规则', () => {
        assert.equal(bodyHash('x'), createHash('sha256').update('x', 'utf8').digest('hex'))
        assert.equal(bodyHash({ a: 1 }), createHash('sha256').update('{"a":1}', 'utf8').digest('hex'))
    })

    it('大 body 也只产出定长摘要（签名串不随 body 膨胀）', () => {
        const big = { points: Array.from({ length: 5000 }, (_, i) => ({ id: i, v: [i, i, i] })) }
        assert.equal(bodyHash(big).length, 64)
    })
})

// ── 4. 密钥格式 ──────────────────────────────────────────────

describe('4. 密钥校验', () => {
    it('接受 32 字节 hex', () => {
        assert.equal(computeMac(base, KEY).length, 64)
    })

    it('拒绝非 32 字节 hex 并说明原因', () => {
        // 常见错误：把口令字符串当 hex 传进来
        assert.throws(() => computeMac(base, 'my-password'), /32 字节/)
    })

    it('拒绝长度不足', () => {
        assert.throws(() => computeMac(base, 'abcd'), /32 字节/)
    })
})

// ── 5. 常量时间比较 ──────────────────────────────────────────

describe('5. verifyMac', () => {
    it('相同摘要通过', () => {
        const mac = computeMac(base, KEY)
        assert.equal(verifyMac(mac, mac), true)
    })

    it('不同摘要拒绝', () => {
        assert.equal(verifyMac(computeMac(base, KEY), computeMac({ ...base, userId: 'x' }, KEY)), false)
    })

    it('长度不同即拒（不做部分比较）', () => {
        assert.equal(verifyMac('abc', 'abcd'), false)
    })

    it('空串对空串通过（非空输入才需谨慎）', () => {
        assert.equal(verifyMac('', ''), true)
    })
})

// ── 6. 豁免规则 ──────────────────────────────────────────────

describe('6. 向量接口豁免', () => {
    it('向量路径豁免', () => {
        assert.equal(isExempt('/api/v1/vector/search'), true)
        assert.equal(isExempt('/api/v1/vector/collections/c/points'), true)
    })

    it('非向量路径不豁免', () => {
        assert.equal(isExempt('/api/v1/tenant/dek'), false)
        assert.equal(isExempt('/api/v1/models/config'), false)
        assert.equal(isExempt('/health'), false)
    })

    it('豁免表当前只含向量 / 遥测 / 日志 / 登录 / 刷新五段', () => {
        assert.deepEqual([...EXEMPT_API_PARTS], ['/vector/', '/telemetry/', '/logs/', '/auth/login', '/auth/refresh'])
    })

    it('新鲜度窗口为 300 秒', () => {
        assert.equal(MAC_MAX_SKEW_SEC, 300)
    })
})

// ── 7. 客户端整链：签名头真的随请求发出 ──────────────────────

describe('7. DasepHttpClient 签名头', () => {
    let server: Server
    let url: string
    const seen: Array<{ headers: Record<string, string>; body: unknown; url: string }> = []

    const start = async (): Promise<void> => {
        seen.length = 0
        server = createServer((req, res) => {
            let raw = ''
            req.on('data', c => (raw += c))
            req.on('end', () => {
                seen.push({
                    headers: req.headers as Record<string, string>,
                    body: raw ? JSON.parse(raw) : undefined,
                    url: req.url!,
                })
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end('{"ok":true}')
            })
        })
        await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
        url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    }
    const stop = (): Promise<void> => new Promise(r => server.close(() => r()))

    const clientOf = (over: Record<string, unknown> = {}): DasepHttpClient =>
        new DasepHttpClient({
            baseUrl: url,
            serviceToken: 'tok',
            requestTimeout: 5000,
            identity: { merchantId: 'm-1', departmentId: 'd-7', userId: 'u-42' },
            requestMacKey: KEY,
            ...over,
        })

    it('普通接口带上三个签名头', async () => {
        await start()
        try {
            await clientOf().post('/api/v1/tenant/dek', { purpose: 'model' })
            assert.ok(seen[0]!.headers[MAC_HEADERS.timestamp], '缺时间戳头')
            assert.ok(seen[0]!.headers[MAC_HEADERS.signature], '缺签名头')
            assert.equal(seen[0]!.headers[MAC_HEADERS.alg], 'sha256')
        } finally {
            await stop()
        }
    })

    it('时间戳头是秒级且在窗口内', async () => {
        await start()
        try {
            await clientOf().post('/api/v1/tenant/dek', { purpose: 'model' })
            const ts = Number(seen[0]!.headers[MAC_HEADERS.timestamp])
            const nowSec = Math.floor(Date.now() / 1000)
            assert.ok(Math.abs(nowSec - ts) <= 2, '时间戳应接近当前秒')
            assert.ok(Math.abs(nowSec - ts) <= MAC_MAX_SKEW_SEC)
        } finally {
            await stop()
        }
    })

    it('云端按收到的内容能重算出同一摘要', async () => {
        await start()
        try {
            const c = clientOf()
            await c.post('/api/v1/tenant/dek', { purpose: 'model' })
            // 复刻云端：只用它拿得到的字段重算
            const expect = computeMac(
                {
                    merchantId: seen[0]!.headers['x-dasep-merchant-id']!,
                    departmentId: seen[0]!.headers['x-dasep-department-id']!,
                    userId: 'u-42',
                    timestamp: Number(seen[0]!.headers[MAC_HEADERS.timestamp]),
                    method: 'POST',
                    path: seen[0]!.url!,
                    body: seen[0]!.body,
                },
                KEY,
            )
            assert.equal(seen[0]!.headers[MAC_HEADERS.signature], expect)
        } finally {
            await stop()
        }
    })

    it('scope 头随每次请求自动附加', async () => {
        await start()
        try {
            await clientOf().post('/api/v1/tenant/dek', { purpose: 'model' })
            assert.equal(seen[0]!.headers['x-dasep-merchant-id'], 'm-1')
            assert.equal(seen[0]!.headers['x-dasep-department-id'], 'd-7')
        } finally {
            await stop()
        }
    })

    it('向量接口不带签名头（豁免）但仍带鉴权与 scope', async () => {
        await start()
        try {
            await clientOf().post('/api/v1/vector/search', { vector: [1, 2] })
            assert.equal(seen[0]!.headers[MAC_HEADERS.signature], undefined, '向量接口不该签名')
            assert.equal(seen[0]!.headers[MAC_HEADERS.timestamp], undefined)
            // 豁免的只是摘要，鉴权与隔离照旧
            assert.equal(seen[0]!.headers.authorization, 'Bearer tok')
            assert.equal(seen[0]!.headers['x-dasep-merchant-id'], 'm-1')
        } finally {
            await stop()
        }
    })

    it('未配密钥时不发签名头（本地单机模式）', async () => {
        await start()
        try {
            await clientOf({ requestMacKey: undefined }).post('/api/v1/tenant/dek', {})
            assert.equal(seen[0]!.headers[MAC_HEADERS.signature], undefined)
        } finally {
            await stop()
        }
    })

    it('body 覆盖 scope 时抛错（不静默生效）', async () => {
        await start()
        try {
            await assert.rejects(
                () => clientOf().post('/api/v1/tenant/dek', { merchantId: 'm-999' }),
                /试图覆盖 merchantId/,
            )
        } finally {
            await stop()
        }
    })

    it('body 里的同值 scope 不算覆盖（幂等写回）', async () => {
        await start()
        try {
            await clientOf().post('/api/v1/tenant/dek', { merchantId: 'm-1', departmentId: 'd-7' })
            assert.equal(seen.length, 1)
        } finally {
            await stop()
        }
    })

    it('不同 body 产生不同签名（签名确实绑 body）', async () => {
        await start()
        try {
            const c = clientOf()
            await c.post('/api/v1/models/config', { revision: 'r1' })
            await c.post('/api/v1/models/config', { revision: 'r2' })
            assert.notEqual(
                seen[0]!.headers[MAC_HEADERS.signature],
                seen[1]!.headers[MAC_HEADERS.signature],
            )
        } finally {
            await stop()
        }
    })
})

// ── 8. 构造期校验 ────────────────────────────────────────────

describe('8. 构造期校验', () => {
    const baseOpt = {
        baseUrl: 'http://x.invalid',
        serviceToken: 't',
        requestTimeout: 1000,
        identity: { merchantId: 'm-1', departmentId: 'd-7', userId: 'u-42' },
    }

    it('缺身份抛错（构造合法；无登录态且未显式指定身份时取用才抛）', () => {
        const c = new DasepHttpClient({ ...baseOpt, identity: undefined as never })
        // identity 是可选项：缺省时每次请求从登录态取；两者都没有才抛，防漏租户
        assert.throws(() => c.identity(), /尚未登录|显式指定身份/)
    })

    it('身份字段为空抛错', () => {
        assert.throws(
            () =>
                new DasepHttpClient({
                    ...baseOpt,
                    identity: { merchantId: '', departmentId: 'd', userId: 'u' },
                }),
            /merchantId/,
        )
    })

    it('缺 userId 抛错（防同令牌下无法追溯）', () => {
        assert.throws(
            () =>
                new DasepHttpClient({
                    ...baseOpt,
                    identity: { merchantId: 'm', departmentId: 'd', userId: '' },
                }),
            /userId/,
        )
    })

    it('缺 departmentId 抛错（不给空部门开后门）', () => {
        assert.throws(
            () =>
                new DasepHttpClient({
                    ...baseOpt,
                    identity: { merchantId: 'm', departmentId: ' ', userId: 'u' },
                }),
            /departmentId/,
        )
    })

    it('密钥格式非法抛错', () => {
        assert.throws(
            () => new DasepHttpClient({ ...baseOpt, requestMacKey: 'short' }),
            /64 位十六进制/,
        )
    })

    it('拷贝身份（防调用方事后改原对象）', () => {
        const identity = { merchantId: 'm-1', departmentId: 'd-7', userId: 'u-42' }
        const c = new DasepHttpClient({ ...baseOpt, identity })
        identity.merchantId = 'm-tampered'
        assert.equal(c.scope().merchantId, 'm-1')
        assert.equal(c.userId, 'u-42')
    })

    it('scope 是身份的投影（不含 userId——存储不需要用户维度）', () => {
        const c = new DasepHttpClient({ ...baseOpt })
        assert.deepEqual(c.scope(), { merchantId: 'm-1', departmentId: 'd-7' })
    })

    it('构造出可用实例（合法配置不误伤）', () => {
        assert.doesNotThrow(() => new DasepHttpClient({ ...baseOpt, requestMacKey: KEY }))
    })
})

// ── 9. 独立复核：云端用收到的头重算 ──────────────────────────

describe('9. 云端侧复核（独立实现）', () => {
    it('按文档 §2.2 手工重算得到同一摘要', () => {
        // 不复用 canonicalize——用它验证「文档描述的算法」与实现一致
        const macKey = Buffer.from(KEY, 'hex')
        const body = JSON.stringify({ purpose: 'model' })
        const expected = createHmac('sha256', macKey)
            .update(
                [
                    'm-1',
                    'd-7',
                    'u-42',
                    '1759000000',
                    'POST',
                    '/api/v1/tenant/dek',
                    createHash('sha256').update(body, 'utf8').digest('hex'),
                ].join('\n'),
                'utf8',
            )
            .digest('hex')
        assert.equal(computeMac(base, KEY), expected)
    })
})
