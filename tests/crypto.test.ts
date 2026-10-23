/**
 * 业务敏感数据加解密测试（口径见 docs/dasep/crypto.zh.md）
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
    ALG_AES_256_GCM,
    CryptoError,
    ENVELOPE_OVERHEAD,
    HEADER_LEN,
    KEY_LEN,
    NONCE_LEN,
    TAG_LEN,
    decryptSecret,
    decryptSecretFromBase64,
    encryptSecret,
    encryptSecretToBase64,
    generateDek,
    inspectEnvelope,
    tenantModelAad,
} from '@dasep-ai/common'

const key = () => randomBytes(KEY_LEN)

/** 断言某个调用抛 CryptoError 且 code 对得上 */
function throwsCode(fn: () => unknown, code: string): void {
    assert.throws(fn, (e: unknown) => {
        assert.ok(e instanceof CryptoError, `期望 CryptoError，实际 ${(e as Error)?.name}: ${(e as Error)?.message}`)
        assert.equal((e as CryptoError).code, code)
        return true
    })
}

// ── 1. 基本往返 ──────────────────────────────────────────────

describe('1. 加密解密往返', () => {
    it('字符串明文往返一致', () => {
        const k = key()
        const secret = 'sk-proj-abc123def456'
        assert.equal(decryptSecret(encryptSecret(secret, k), k).toString('utf8'), secret)
    })

    it('二进制明文往返一致（模型 Key 含非 ASCII 时也要能用）', () => {
        const k = key()
        const raw = randomBytes(257)
        assert.deepEqual(decryptSecret(encryptSecret(raw, k), k), raw)
    })

    it('空明文也能往返', () => {
        const k = key()
        const sealed = encryptSecret('', k)
        assert.equal(sealed.length, ENVELOPE_OVERHEAD)
        assert.equal(decryptSecret(sealed, k).length, 0)
    })

    it('长明文往返一致（1MB）', () => {
        const k = key()
        const big = randomBytes(1024 * 1024)
        assert.deepEqual(decryptSecret(encryptSecret(big, k), k), big)
    })

    it('中文与 emoji 明文往返一致', () => {
        const k = key()
        const s = '企业模型密钥 🔑 测试'
        assert.equal(decryptSecret(encryptSecret(s, k), k).toString('utf8'), s)
    })
})

// ── 2. 信封格式 ──────────────────────────────────────────────

describe('2. 信封格式自描述', () => {
    it('头部 4 字节：version / alg / nonceLen / tagLen', () => {
        const sealed = encryptSecret('x', key())
        assert.equal(sealed[0], 0x01, 'version')
        assert.equal(sealed[1], ALG_AES_256_GCM, 'alg')
        assert.equal(sealed[2], NONCE_LEN, 'nonceLen 必须是 12')
        assert.equal(sealed[3], TAG_LEN, 'tagLen 必须是 16')
    })

    it('总开销恒为 32 字节', () => {
        assert.equal(ENVELOPE_OVERHEAD, HEADER_LEN + NONCE_LEN + TAG_LEN)
        for (const n of [0, 1, 10, 1000]) {
            const sealed = encryptSecret(randomBytes(n), key())
            assert.equal(sealed.length, n + ENVELOPE_OVERHEAD, `明文 ${n} 字节`)
        }
    })

    it('inspectEnvelope 不用密钥就能读出头部', () => {
        const sealed = encryptSecret('hello', key())
        const info = inspectEnvelope(sealed)
        assert.equal(info.version, 1)
        assert.equal(info.alg, ALG_AES_256_GCM)
        assert.equal(info.nonceLen, 12)
        assert.equal(info.tagLen, 16)
        assert.equal(info.ciphertextLen, 5)
    })

    it('inspectEnvelope 对坏信封报 MALFORMED_ENVELOPE', () => {
        throwsCode(() => inspectEnvelope(Buffer.alloc(31)), 'MALFORMED_ENVELOPE')
        throwsCode(() => inspectEnvelope(Buffer.alloc(0)), 'MALFORMED_ENVELOPE')
    })

    it('不认识��版本报 UNSUPPORTED_VERSION', () => {
        const sealed = Buffer.from(encryptSecret('x', key()))
        sealed[0] = 0x99
        throwsCode(() => decryptSecret(sealed, key()), 'UNSUPPORTED_VERSION')
    })

    it('不认识的算法报 UNSUPPORTED_ALG', () => {
        const sealed = Buffer.from(encryptSecret('x', key()))
        sealed[1] = 0x02
        throwsCode(() => decryptSecret(sealed, key()), 'UNSUPPORTED_ALG')
    })

    it('头部声明的 nonceLen/tagLen 与实现不符报 MALFORMED_ENVELOPE', () => {
        const sealed = Buffer.from(encryptSecret('x', key()))
        sealed[2] = 16
        throwsCode(() => decryptSecret(sealed, key()), 'MALFORMED_ENVELOPE')
    })
})

// ── 3. nonce 必须每次都新 ─────────────────────────────────────

describe('3. nonce 不复用', () => {
    it('同一明文同一密钥，两次加密产出不同密文', () => {
        const k = key()
        const a = encryptSecret('same', k)
        const b = encryptSecret('same', k)
        assert.notDeepEqual(a, b, 'nonce 复用了：相同明文+密钥必须产出不同密文')
    })

    it('连续 2000 次加密，nonce 无一重复', () => {
        const k = key()
        const seen = new Set<string>()
        for (let i = 0; i < 2000; i++) {
            const sealed = encryptSecret('same', k)
            const nonce = Buffer.from(sealed).subarray(HEADER_LEN, HEADER_LEN + NONCE_LEN).toString('hex')
            assert.ok(!seen.has(nonce), `第 ${i} 次出现重复 nonce —— 这是 AES-GCM 唯一致命错误`)
            seen.add(nonce)
        }
    })
})

// ── 4. 密钥错误 ──────────────────────────────────────────────

describe('4. 密钥相关', () => {
    it('密钥长度不是 32 字节报 BAD_KEY_LENGTH', () => {
        for (const n of [0, 1, 16, 31, 33, 64]) {
            throwsCode(() => encryptSecret('x', randomBytes(n)), 'BAD_KEY_LENGTH')
            throwsCode(() => decryptSecret(encryptSecret('x', key()), randomBytes(n)), 'BAD_KEY_LENGTH')
        }
    })

    it('错密钥报 AUTH_FAILED', () => {
        const sealed = encryptSecret('secret', key())
        throwsCode(() => decryptSecret(sealed, key()), 'AUTH_FAILED')
    })

    it('**不区分**「密钥错」与「密文被改」——避免给攻击者 oracle', () => {
        const k = key()
        const sealed = Buffer.from(encryptSecret('secret', k))
        let wrongKeyErr: string | undefined
        try {
            decryptSecret(sealed, key())
        } catch (e) {
            wrongKeyErr = (e as CryptoError).code
        }
        const tampered = Buffer.from(sealed)
        tampered[tampered.length - 1] ^= 0xff
        let tamperedErr: string | undefined
        try {
            decryptSecret(tampered, k)
        } catch (e) {
            tamperedErr = (e as CryptoError).code
        }
        assert.equal(wrongKeyErr, 'AUTH_FAILED')
        assert.equal(tamperedErr, wrongKeyErr, '两种失败必须报同一个 code')
    })
})

// ── 5. 篡改检测 ──────────────────────────────────────────────

describe('5. GCM 篡改检测', () => {
    it('改 ciphertext 任一字节都失败', () => {
        const k = key()
        const sealed = Buffer.from(encryptSecret('secret value here', k))
        for (let i = ENVELOPE_OVERHEAD; i < sealed.length; i++) {
            const bad = Buffer.from(sealed)
            bad[i] ^= 0x01
            throwsCode(() => decryptSecret(bad, k), 'AUTH_FAILED')
        }
    })

    it('改 tag 任一字节都失败', () => {
        const k = key()
        const sealed = Buffer.from(encryptSecret('v', k))
        for (let i = HEADER_LEN + NONCE_LEN; i < ENVELOPE_OVERHEAD; i++) {
            const bad = Buffer.from(sealed)
            bad[i] ^= 0x01
            throwsCode(() => decryptSecret(bad, k), 'AUTH_FAILED')
        }
    })

    it('改 nonce 任一字节都失败', () => {
        const k = key()
        const sealed = Buffer.from(encryptSecret('v', k))
        for (let i = HEADER_LEN; i < HEADER_LEN + NONCE_LEN; i++) {
            const bad = Buffer.from(sealed)
            bad[i] ^= 0x01
            throwsCode(() => decryptSecret(bad, k), 'AUTH_FAILED')
        }
    })

    it('截断 ciphertext 失败', () => {
        const k = key()
        const sealed = Buffer.from(encryptSecret('some longer value', k))
        throwsCode(() => decryptSecret(sealed.subarray(0, sealed.length - 5), k), 'AUTH_FAILED')
    })

    it('密文与合法密文拼接后只解出前者，攻击者无法靠追加字节改内容', () => {
        const k = key()
        const a = Buffer.from(encryptSecret('real', k))
        const b = Buffer.from(encryptSecret('injected', k))
        const spliced = Buffer.concat([a, b.subarray(ENVELOPE_OVERHEAD)])
        throwsCode(() => decryptSecret(spliced, k), 'AUTH_FAILED')
    })
})

// ── 6. AAD：防同租户内密文互换 ────────────────────────────────

describe('6. AAD 绑定租户与模型', () => {
    it('AAD 不匹配则认证失败', () => {
        const k = key()
        const sealed = encryptSecret('sk-secret', k, { aad: 'tenant/t1/model/m1' })
        throwsCode(() => decryptSecret(sealed, k, { aad: 'tenant/t1/model/m2' }), 'AUTH_FAILED')
        throwsCode(() => decryptSecret(sealed, k, { aad: 'tenant/t2/model/m1' }), 'AUTH_FAILED')
        assert.equal(decryptSecret(sealed, k, { aad: 'tenant/t1/model/m1' }).toString(), 'sk-secret')
    })

    it('加密传了 AAD 而解密没传，失败（不是静默成功）', () => {
        const k = key()
        const sealed = encryptSecret('x', k, { aad: 'tenant/t1/dek' })
        throwsCode(() => decryptSecret(sealed, k), 'AUTH_FAILED')
    })

    it('**核心场景**：同租户两模型的密文互换必须被发现', () => {
        // 同一租户共用一个 DEK —— 若不绑 modelId，A 的密文搬到 B 的行上照样解得出
        const dek = generateDek()
        const aCt = encryptSecret('key-for-model-A', dek, { aad: tenantModelAad('t1', 'model-A') })
        const bCt = encryptSecret('key-for-model-B', dek, { aad: tenantModelAad('t1', 'model-B') })
        assert.equal(decryptSecret(aCt, dek, { aad: tenantModelAad('t1', 'model-A') }).toString(), 'key-for-model-A')
        // 把 A 的密文按 B 的身份去解 → 必须失败，而不是把 A 的 key 喂给 B
        throwsCode(() => decryptSecret(aCt, dek, { aad: tenantModelAad('t1', 'model-B') }), 'AUTH_FAILED')
        // 各自用各自的身份解，内容不串
        assert.equal(decryptSecret(aCt, dek, { aad: tenantModelAad('t1', 'model-A') }).toString(), 'key-for-model-A')
        assert.equal(decryptSecret(bCt, dek, { aad: tenantModelAad('t1', 'model-B') }).toString(), 'key-for-model-B')
    })

    it('跨租户 DEK 不同时互解必然失败', () => {
        const dek1 = generateDek()
        const dek2 = generateDek()
        const ct1 = encryptSecret('tenant-1-key', dek1, { aad: tenantModelAad('t1', 'm1') })
        throwsCode(() => decryptSecret(ct1, dek2, { aad: tenantModelAad('t1', 'm1') }), 'AUTH_FAILED')
    })

    it('AAD 拼接格式稳定', () => {
        assert.equal(tenantModelAad('t-123', 'gpt-4o'), 'tenant/t-123/model/gpt-4o')
    })

    it('**只绑 tenantId 挡不住同租户跨模型搬运** —— 这是必须连 modelId 一起绑的原因', () => {
        const dek = generateDek()
        const tenant = 't1'
        // 攻击者用"只绑租户"的弱 AAD 加密（或历史数据就是弱 AAD）
        const weakAad = `tenant/${tenant}`
        const ctForA = encryptSecret('key-for-model-A', dek, { aad: weakAad })
        // 把 A 的密文整条搬到 B 的行上，B 那边也用同样的弱 AAD
        const opened = decryptSecret(ctForA, dek, { aad: weakAad })
        // → 弱 AAD 下静默解成功，A 的 key 跑到了 B 的模型上，全程不报错
        assert.equal(opened.toString(), 'key-for-model-A')
        // 换成 tenantModelAad（连 modelId 一起绑），同样搬运立刻暴露
        const strongAad = tenantModelAad(tenant, 'model-B')
        throwsCode(() => decryptSecret(ctForA, dek, { aad: strongAad }), 'AUTH_FAILED')
    })
})

// ── 7. base64 变体 ───────────────────────────────────────────

describe('7. base64 变体', () => {
    it('往返一致', () => {
        const k = key()
        const b64 = encryptSecretToBase64('sk-abc', k, { aad: tenantModelAad('t1', 'm1') })
        assert.equal(typeof b64, 'string')
        assert.equal(decryptSecretFromBase64(b64, k, { aad: tenantModelAad('t1', 'm1') }).toString(), 'sk-abc')
    })

    it('与二进制版产出等价格式（可互换）', () => {
        const k = key()
        const plain = 'equivalent'
        const b64 = encryptSecretToBase64(plain, k, { aad: 'a' })
        const bin = encryptSecret(plain, k, { aad: 'a' })
        assert.equal(Buffer.from(b64, 'base64').length, bin.length, '同格式')
        assert.deepEqual(decryptSecretFromBase64(b64, k, { aad: 'a' }), decryptSecret(bin, k, { aad: 'a' }))
    })

    it('非法 base64 报 MALFORMED_ENVELOPE 而不是解密失败', () => {
        throwsCode(() => decryptSecretFromBase64('not-a-valid-envelope', key()), 'MALFORMED_ENVELOPE')
        throwsCode(() => decryptSecretFromBase64('', key()), 'MALFORMED_ENVELOPE')
    })
})

// ── 8. 租户密钥生成 ──────────────────────────────────────────

describe('8. 租户密钥生成', () => {
    it('generateDek 每次都是 32 字节的独立随机值', () => {
        const seen = new Set<string>()
        for (let i = 0; i < 500; i++) {
            const k = generateDek()
            assert.equal(k.length, KEY_LEN)
            seen.add(k.toString('hex'))
        }
        assert.equal(seen.size, 500, '500 次生成无一重复')
    })

    it('生成的密钥可直接用于加解密', () => {
        const dek = generateDek()
        const sealed = encryptSecret('tenant-key', dek, { aad: tenantModelAad('t-1', 'm1') })
        assert.equal(decryptSecret(sealed, dek, { aad: tenantModelAad('t-1', 'm1') }).toString(), 'tenant-key')
    })

    it('**不同租户的密钥互解必然失败** —— 单层设计的隔离边界', () => {
        const dekA = generateDek()
        const dekB = generateDek()
        const sealed = encryptSecret('tenant-A-key', dekA, { aad: tenantModelAad('t-A', 'm1') })
        // 拿到 B 租户的密钥来解 A 的密文：AAD 对不上 + 密钥不对，双重 AUTH_FAILED
        throwsCode(() => decryptSecret(sealed, dekB, { aad: tenantModelAad('t-A', 'm1') }), 'AUTH_FAILED')
    })
})

// ── 10. 信封解剖（诊断输出，用来肉眼核对格式）───────────────

describe('10. 信封解剖', () => {
    it('逐字段打印一个真实信封', (t) => {
        const k = key()
        const plain = 'sk-proj-9f3a2b1c-demo-key'
        const sealed = Buffer.from(encryptSecret(plain, k, { aad: tenantModelAad('t-9001', 'gpt-4o') }))
        const info = inspectEnvelope(sealed)

        t.diagnostic('')
        t.diagnostic('  明文   ' + plain)
        t.diagnostic('  长度   ' + Buffer.byteLength(plain) + ' 字节')
        t.diagnostic('')
        t.diagnostic('  信封 hex（' + sealed.length + ' 字节 = 32 开销 + ' + info.ciphertextLen + ' 明文）')
        t.diagnostic('  ┌──────────── 头部 4 字节 ────────────┐')
        t.diagnostic('  │ ver    alg    nLen   tLen            │')
        t.diagnostic(
            '  │ 0x' + sealed[0].toString(16).padStart(2, '0') + '    0x' + sealed[1].toString(16).padStart(2, '0') +
            '    ' + sealed[2] + '     ' + sealed[3] + '                 │',
        )
        t.diagnostic('  ├──────────── nonce 12 字节 ───────────┤')
        t.diagnostic('  │ ' + sealed.subarray(4, 16).toString('hex') + '  │')
        t.diagnostic('  ├──────────── tag 16 字节 ─────────────┤')
        t.diagnostic('  │ ' + sealed.subarray(16, 32).toString('hex') + '  │')
        t.diagnostic('  ├──────────── ciphertext ───────────────┤')
        t.diagnostic('  │ ' + sealed.subarray(32).toString('hex') + '  │')
        t.diagnostic('  └────────────────────────────────────────┘')
        t.diagnostic('')
        t.diagnostic('  aad     ' + tenantModelAad('t-9001', 'gpt-4o') + '（不加密，参与认证）')
        t.diagnostic('  解密   ' + decryptSecret(sealed, k, { aad: tenantModelAad('t-9001', 'gpt-4o') }).toString('utf8'))
        t.diagnostic('')
    })

    it('打印各类错误触发什么', (t) => {
        const k = key()
        const sealed = Buffer.from(encryptSecret('secret', k, { aad: 'tenant/t1/dek' }))
        const rows: Array<[string, string]> = []
        const probe = (label: string, fn: () => unknown) => {
            try {
                fn()
                rows.push([label, '(没有抛错 —— 不符合预期)'])
            } catch (e) {
                rows.push([label, (e as CryptoError).code + ' · ' + (e as Error).message])
            }
        }
        probe('错密钥', () => decryptSecret(sealed, key(), { aad: 'tenant/t1/dek' }))
        probe('AAD 不匹配', () => decryptSecret(sealed, k, { aad: 'tenant/t2/dek' }))
        probe('密文被改 1 字节', () => {
            const bad = Buffer.from(sealed)
            bad[bad.length - 1] ^= 0x01
            return decryptSecret(bad, k, { aad: 'tenant/t1/dek' })
        })
        probe('nonce 被改', () => {
            const bad = Buffer.from(sealed)
            bad[5] ^= 0x01
            return decryptSecret(bad, k, { aad: 'tenant/t1/dek' })
        })
        probe('tag 被改', () => {
            const bad = Buffer.from(sealed)
            bad[20] ^= 0x01
            return decryptSecret(bad, k, { aad: 'tenant/t1/dek' })
        })
        probe('版本不认识', () => {
            const bad = Buffer.from(sealed)
            bad[0] = 0x99
            return decryptSecret(bad, k)
        })
        probe('算法不认识', () => {
            const bad = Buffer.from(sealed)
            bad[1] = 0x02
            return decryptSecret(bad, k)
        })
        probe('信封截断', () => decryptSecret(sealed.subarray(0, 20), k))
        probe('密钥长度 16', () => decryptSecret(sealed, randomBytes(16)))
        probe('非法 base64', () => decryptSecretFromBase64('!!!not-base64!!!', k))

        t.diagnostic('')
        for (const [label, detail] of rows) t.diagnostic('  ' + label.padEnd(16) + ' → ' + detail)
        t.diagnostic('')
    })

    it('打印一租户多模型的完整流转（明文出现位置一目了然）', (t) => {
        const tenant = 't-9001'
        const models = { 'gpt-4o': 'sk-openai-A1', 'qwen-max': 'sk-dashscope-B2', 'deepseek-chat': 'sk-deepseek-C3' }

        // 阶段 1 入驻
        const dek = generateDek()
        t.diagnostic('')
        t.diagnostic('  阶段 1 租户入驻')
        t.diagnostic('    DEK（32 字节随机）存 KMS，键名 = ' + tenant + '；业务库不落任何密钥行')
        t.diagnostic('      ' + dek.toString('hex'))

        // 阶段 2 管理员在云端设模型
        t.diagnostic('  阶段 2 管理员在云端 SaaS 平台设置模型 Key')
        const stored = new Map<string, Uint8Array>()
        for (const [modelId, value] of Object.entries(models)) {
            stored.set(modelId, encryptSecret(value, dek, { aad: tenantModelAad(tenant, modelId) }))
        }
        t.diagnostic('    tenant_model_key 表 ' + stored.size + ' 行，全部是密文：')
        for (const [modelId, ct] of stored) {
            t.diagnostic('      ' + modelId.padEnd(16) + Buffer.from(ct).subarray(0, 24).toString('hex') + '…')
        }

        // 阶段 3 员工机器取用
        t.diagnostic('  阶段 3 员工机器（DEK 在本机 OS 钥匙串，明文 Key 每次请求现解现弃）')
        for (const [modelId, ct] of stored) {
            const plain = decryptSecret(ct, dek, { aad: tenantModelAad(tenant, modelId) }).toString('utf8')
            t.diagnostic('      ' + modelId.padEnd(16) + '→ ' + plain)
        }

        // 攻击者视角
        const otherTenantDek = generateDek()
        t.diagnostic('  攻击者拿到库里的全部密文（业务库泄漏，没有 DEK）')
        const firstCt = stored.values().next().value as Uint8Array
        t.diagnostic('    猜密钥 / 暴力        → ' + describeErr(() => decryptSecret(firstCt, randomBytes(KEY_LEN), { aad: tenantModelAad(tenant, 'gpt-4o') })))
        t.diagnostic('    拿别的租户的 DEK     → ' + describeErr(() => decryptSecret(firstCt, otherTenantDek, { aad: tenantModelAad(tenant, 'gpt-4o') })))
        t.diagnostic('    同租户跨模型搬 A→B  → ' + describeErr(() => decryptSecret(firstCt, dek, { aad: tenantModelAad(tenant, 'qwen-max') })))
        t.diagnostic('    改 1 字节            → ' + describeErr(() => {
            const bad = Buffer.from(firstCt)
            bad[bad.length - 1] ^= 0x01
            return decryptSecret(bad, dek, { aad: tenantModelAad(tenant, 'gpt-4o') })
        }))
        t.diagnostic('')

        assert.equal(stored.size, 3)
    })
})

/** 跑一下看抛什么错，输出成一行 */
function describeErr(fn: () => unknown): string {
    try {
        fn()
        return '(没有抛错 —— 不符合预期)'
    } catch (e) {
        return (e as CryptoError).code
    }
}

// ── 9. 端到端：单层租户密钥 ──────────────────────────────────

describe('9. 端到端 · 单层租户密钥', () => {
    it('入驻 → 设多个模型 Key → 全员机器共用同一批密文', () => {
        const tenantId = 't-9001'

        // 阶段 1 入驻：生成租户密钥。一辈子这一次，与员工无关
        const dek = generateDek()

        // 阶段 2 管理员在云端设两个模型
        const models = { 'gpt-4o': 'sk-openai-xxx', 'qwen-max': 'sk-dashscope-yyy' }
        const stored: Record<string, Uint8Array> = {}
        for (const [modelId, keyValue] of Object.entries(models)) {
            stored[modelId] = encryptSecret(keyValue, dek, { aad: tenantModelAad(tenantId, modelId) })
        }
        // 库里只有两个密文，没有密钥行
        assert.equal(Object.keys(stored). length, 2)

        // 阶段 3 任意员工机器：从库里取密文，本机钥匙串里取 DEK
        for (const [modelId, ct] of Object.entries(stored)) {
            const plain = decryptSecret(ct, dek, { aad: tenantModelAad(tenantId, modelId) }).toString()
            assert.equal(plain, models[modelId as keyof typeof models], modelId)
        }
    })

    it('DEK 是租户级产物：与员工无关，N 名员工 N 台机器共用同一把', () => {
        const tenantId = 't-9005'
        // 租户入驻那一刻生成一次
        const dek = generateDek()
        const models = { 'gpt-4o': 'sk-a', 'qwen-max': 'sk-b' }
        const cts = Object.fromEntries(
            Object.entries(models).map(([m, v]) => [m, encryptSecret(v, dek, { aad: tenantModelAad(tenantId, m) })]),
        )

        // 5 个员工、5 台机器。没有"给每个人发一把"这一步，全都是同一把租户 DEK
        for (const person of ['张三@工位机', '李四@笔记本', '王五@外接屏', '赵六@会议室机', '钱七@家里']) {
            for (const [m, ct] of Object.entries(cts)) {
                const plain = decryptSecret(ct, dek, { aad: tenantModelAad(tenantId, m) }).toString()
                assert.equal(plain, models[m as keyof typeof models], `${person} / ${m}`)
            }
        }
        // 员工人数变动不产生新密钥：第 6 个员工用的还是同一把
        assert.equal(generateDek().length, KEY_LEN)
    })

    it('密文可自由同步：多台机器拿同一批密文，各自解出同一份', () => {
        const tenantId = 't-9003'
        const dek = generateDek()
        const ct = encryptSecretToBase64('sk-shared', dek, { aad: tenantModelAad(tenantId, 'm1') })

        // 同一段密文落到 3 台机器（同步盘 / 配置中心 / DB 副本都算）
        for (const machine of ['工位机', '笔记本', '会议室机']) {
            const plain = decryptSecretFromBase64(ct, dek, { aad: tenantModelAad(tenantId, 'm1') }).toString()
            assert.equal(plain, 'sk-shared', machine)
        }
        // 但换成另一个租户的 DEK，一条都解不开
        throwsCode(
            () => decryptSecretFromBase64(ct, generateDek(), { aad: tenantModelAad(tenantId, 'm1') }),
            'AUTH_FAILED',
        )
    })

    it('轮换租户密钥：模型密文必须全部重封，旧密钥随之失效', () => {
        const tenantId = 't-9004'
        const dekOld = generateDek()
        const models = { 'gpt-4o': 'sk-a', 'qwen-max': 'sk-b' }
        const oldCts = Object.fromEntries(
            Object.entries(models).map(([m, v]) => [m, encryptSecret(v, dekOld, { aad: tenantModelAad(tenantId, m) })]),
        )

        // 轮换：旧 DEK 逐条解包 → 新 DEK 重封
        const dekNew = generateDek()
        const newCts = Object.fromEntries(
            Object.entries(oldCts).map(([m, ct]) => [
                m,
                encryptSecret(decryptSecret(ct, dekOld, { aad: tenantModelAad(tenantId, m) }).toString(), dekNew, {
                    aad: tenantModelAad(tenantId, m),
                }),
            ]),
        )

        // 旧 DEK 已死：解不开任何一条新密文
        for (const [m, ct] of Object.entries(newCts)) {
            throwsCode(() => decryptSecret(ct, dekOld, { aad: tenantModelAad(tenantId, m) }), 'AUTH_FAILED')
        }
        // 新 DEK 也解不开旧密文 —— 证明每条都真的重封过，不是换了个 key 就完事
        for (const [m, ct] of Object.entries(oldCts)) {
            throwsCode(() => decryptSecret(ct, dekNew, { aad: tenantModelAad(tenantId, m) }), 'AUTH_FAILED')
        }
        // 新 DEK 全部可解，且值不变
        for (const [m, ct] of Object.entries(newCts)) {
            assert.equal(decryptSecret(ct, dekNew, { aad: tenantModelAad(tenantId, m) }).toString(), models[m as keyof typeof models], m)
        }
    })
})
