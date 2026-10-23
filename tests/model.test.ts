/**
 * 三类模型配置模型测试
 * 口径见 docs/dasep/crypto.zh.md §4 阶段 3、docs/dasep/plugin.zh.md §4 第 16 项、
 * docs/dasep/dsh-capability.zh.md §2.3.1。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
    DASEP_MODEL_KINDS,
    KEY_LEN,
    cloudKeyMarker,
    createModelRegistry,
    decryptSecretFromBase64,
    deriveKeyRef,
    encryptSecretToBase64,
    generateDek,
    isCloudManagedRef,
    tenantModelAad,
    type DasepModelKind,
    type DasepModelProfile,
} from '@dasep-ai/common'

const dek = () => generateDek()

function profile(over: Partial<DasepModelProfile> & { modelId: string }): DasepModelProfile {
    return {
        kind: 'llm',
        provider: 'deepseek',
        displayName: '模型',
        baseURL: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        apiKey: 'sk-placeholder',
        ...over,
    }
}

/** 按 DSH 的凭据引用文法校验：`^[A-Za-z_][A-Za-z0-9_]*$` */
const SHELL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/

// ── 1. 标记串：既合法又能判别来源 ──────────────────────────────

describe('1. cloudKeyMarker 标记串', () => {
    it('是合法 shell 标识符（DSH 凭据引用文法）', () => {
        for (const id of ['llm-7', 'a', 'x_y', 'Q4-report', '9lives', 'a-b.c/d']) {
            assert.match(cloudKeyMarker(id), SHELL_IDENT, `modelId=${id} 产出的标记串不合规`)
        }
    })

    it('非字母数字全部折成下划线，不会漏出非法字符', () => {
        assert.equal(cloudKeyMarker('a-b.c/d'), 'DASEP_CLOUD_LLM_A_B_C_D')
        assert.equal(cloudKeyMarker('a  b'), 'DASEP_CLOUD_LLM_A_B')
    })

    it('大小写归一，避免同名大小写产生两个标记串', () => {
        assert.equal(cloudKeyMarker('llm-7'), cloudKeyMarker('LLM-7'))
    })

    it('与用户自配 Key 的引用名永不相交', () => {
        // 用户自配走 deriveKeyRef，云端统管走标记串；两个命名空间必须不相交，
        // 否则 isCloudManagedRef 的判别就不成立。
        for (const provider of ['deepseek', 'qwen', 'doubao']) {
            const userRef = deriveKeyRef(provider)
            assert.equal(isCloudManagedRef(userRef), false, `自配引用名 ${userRef} 被误判为云端统管`)
        }
    })

    it('唯一的真实碰撞：provider=DASEP_CLOUD_LLM 且 modelId=API_KEY', () => {
        // 记一个真实存在的边界，别让读者以为两个命名空间被证明过互斥——
        // 它们没有共享的排他性保证，只是靠「_API_KEY」后缀让绝大多数 provider 撞不上。
        // 推导：deriveKeyRef 产 `<provider>_API_KEY`，标记串产 `DASEP_CLOUD_LLM_<modelId>`，
        // 两者相等当且仅当 provider='DASEP_CLOUD_LLM' 且 modelId='API_KEY'。
        assert.equal(deriveKeyRef('DASEP_CLOUD_LLM'), cloudKeyMarker('API_KEY'))

        // 因此拦截点判别出云端统管后，必须按 modelId 回内存取明文，
        // 不能只凭引用名就把取到的值当真 Key 用。
        assert.equal(isCloudManagedRef(deriveKeyRef('DASEP_CLOUD_LLM')), true)
    })

    it('自身产出的标记串一律被判为云端统管', () => {
        for (const id of ['llm-7', 'a', 'x_y']) {
            assert.equal(isCloudManagedRef(cloudKeyMarker(id)), true)
        }
    })

    it('deriveKeyRef 产出自配引用名并满足 shell 文法', () => {
        assert.equal(deriveKeyRef('deepseek'), 'DEEPSEEK_API_KEY')
        assert.equal(deriveKeyRef('my-provider.v2'), 'MY_PROVIDER_V2_API_KEY')
        assert.match(deriveKeyRef('qwen'), SHELL_IDENT)
    })

    it('裸前缀（无下划线后缀）不算云端统管', () => {
        // 前缀本身不是合法引用名，但它作为裸串出现时不应被误判——
        // 判别要看前缀 + 下划线，否则用户自己建的 DASEP_CLOUD_LLM_X 会被当成标记串。
        assert.equal(isCloudManagedRef('DASEP_CLOUD_LLM'), false)
        assert.equal(isCloudManagedRef('DASEP_CLOUD_LLMX'), false)
    })
})

// ── 2. 登记表：多模型 ──────────────────────────────────────────

describe('2. createModelRegistry 多模型寻址', () => {
    const models = [
        profile({ modelId: 'llm-a', kind: 'llm', displayName: 'A' }),
        profile({ modelId: 'llm-b', kind: 'llm', displayName: 'B', provider: 'qwen' }),
        profile({ modelId: 'emb-1', kind: 'embedding', model: 'bge-large' }),
    ]

    it('同类多个模型全部保留（多基座 + 角色路由的前提）', () => {
        const r = createModelRegistry(models)
        assert.equal(r.list().length, 3)
        assert.equal(r.listByKind('llm').length, 2)
        assert.equal(r.listByKind('embedding').length, 1)
    })

    it('按 modelId 寻址，各自独立', () => {
        const r = createModelRegistry(models)
        assert.equal(r.get('llm-b')?.provider, 'qwen')
        assert.equal(r.get('llm-a')?.displayName, 'A')
        assert.equal(r.get('nope'), undefined)
    })

    it('默认条目取下发顺序第一个，而不是最后写入的', () => {
        const r = createModelRegistry(models)
        assert.equal(r.defaultFor('llm')?.modelId, 'llm-a')
    })

    it('下发顺序变了，默认条目随之改变', () => {
        const r = createModelRegistry([models[1]!, models[0]!, models[2]!])
        assert.equal(r.defaultFor('llm')?.modelId, 'llm-b')
    })

    it('同 modelId 重名时后者覆盖前者', () => {
        // 覆盖而非忽略，才能让重复下发的条目收敛到最后一份。
        const r = createModelRegistry([
            profile({ modelId: 'llm-a', displayName: '旧' }),
            profile({ modelId: 'llm-a', displayName: '新' }),
        ])
        assert.equal(r.get('llm-a')?.displayName, '新')
        assert.equal(r.list().length, 2, 'list 仍按下发顺序原样返回，不受建表覆盖影响')
    })

    it('携带版本与租户', () => {
        const r = createModelRegistry(models, 'rev-7', 'tenant-9')
        assert.equal(r.revision(), 'rev-7')
        assert.equal(r.tenantId(), 'tenant-9')
    })

    it('不传版本与租户时为空串（本地/mock 模式）', () => {
        const r = createModelRegistry(models)
        assert.equal(r.revision(), '')
        assert.equal(r.tenantId(), '')
    })

    it('空登记表对任何种类都报缺省', () => {
        const r = createModelRegistry([])
        assert.deepEqual(r.list(), [])
        for (const kind of DASEP_MODEL_KINDS) {
            assert.equal(r.has(kind), false)
            assert.equal(r.defaultFor(kind), undefined)
        }
    })
})

// ── 3. rerank 缺省是合法配置 ───────────────────────────────────

describe('3. rerank 缺省', () => {
    const two = [
        profile({ modelId: 'llm-a', kind: 'llm' }),
        profile({ modelId: 'emb-1', kind: 'embedding' }),
    ]

    it('无 rerank 条目时 has 为 false 而非抛错', () => {
        const r = createModelRegistry(two)
        assert.equal(r.has('llm'), true)
        assert.equal(r.has('embedding'), true)
        assert.equal(r.has('rerank'), false)
        assert.equal(r.defaultFor('rerank'), undefined)
    })

    it('缺 rerank 不影响 llm/embedding 的可用性', () => {
        const r = createModelRegistry(two)
        assert.equal(r.defaultFor('llm')?.modelId, 'llm-a')
        assert.equal(r.defaultFor('embedding')?.modelId, 'emb-1')
    })

    it('补上 rerank 后 has 转为 true', () => {
        const r = createModelRegistry([...two, profile({ modelId: 'rr-1', kind: 'rerank' })])
        assert.equal(r.has('rerank'), true)
        assert.equal(r.defaultFor('rerank')?.modelId, 'rr-1')
    })

    it('listByKind 对缺省种类返回空数组而非 undefined', () => {
        const r = createModelRegistry(two)
        assert.deepEqual(r.listByKind('rerank'), [])
    })

    it('DASEP_MODEL_KINDS 恰好三类且 rerank 在其中', () => {
        assert.deepEqual([...DASEP_MODEL_KINDS], ['llm', 'embedding', 'rerank'])
    })
})

// ── 4. 线上密文 → 内存明文：端到端 ─────────────────────────────

describe('4. 密文下发与解密', () => {
    const tenantId = 'tenant-1'

    it('用 tenantModelAad 加密的密文能被同参解出明文', () => {
        const k = dek()
        const modelId = 'llm-7'
        const plaintext = 'sk-proj-realsecret'
        const ct = encryptSecretToBase64(plaintext, k, { aad: tenantModelAad(tenantId, modelId) })
        const back = decryptSecretFromBase64(ct, k, { aad: tenantModelAad(tenantId, modelId) })
        assert.equal(back.toString('utf8'), plaintext)
    })

    it('modelId 不符则解不开（AAD 挡住了同租户内跨模型搬运）', () => {
        const k = dek()
        const ct = encryptSecretToBase64('sk-x', k, { aad: tenantModelAad(tenantId, 'llm-7') })
        assert.throws(() => decryptSecretFromBase64(ct, k, { aad: tenantModelAad(tenantId, 'llm-8') }))
    })

    it('tenantId 不符则解不开', () => {
        const k = dek()
        const ct = encryptSecretToBase64('sk-x', k, { aad: tenantModelAad(tenantId, 'llm-7') })
        assert.throws(() => decryptSecretFromBase64(ct, k, { aad: tenantModelAad('tenant-2', 'llm-7') }))
    })

    it('DEK 不符则解不开', () => {
        const ct = encryptSecretToBase64('sk-x', dek(), { aad: tenantModelAad(tenantId, 'llm-7') })
        assert.throws(() => decryptSecretFromBase64(ct, randomBytes(KEY_LEN), { aad: tenantModelAad(tenantId, 'llm-7') }))
    })

    it('同一模型两次下发的密文不同（nonce 不复用）但都解得开', () => {
        const k = dek()
        const aad = { aad: tenantModelAad(tenantId, 'llm-7') }
        const a = encryptSecretToBase64('sk-x', k, aad)
        const b = encryptSecretToBase64('sk-x', k, aad)
        assert.notEqual(a, b, '密文应当不同，否则 nonce 被复用了')
        assert.equal(decryptSecretFromBase64(a, k, aad).toString('utf8'), 'sk-x')
        assert.equal(decryptSecretFromBase64(b, k, aad).toString('utf8'), 'sk-x')
    })

    it('标记串与 modelId 一一对应到同一条模型', () => {
        // 拦截点只拿到引用名，靠它反查内存副本，因此必须能由 modelId 稳定推出。
        const modelId = 'llm-7'
        const r = createModelRegistry([profile({ modelId })], 'rev-1', tenantId)
        const fromMarker = cloudKeyMarker(modelId)
        assert.equal(isCloudManagedRef(fromMarker), true)
        assert.equal(r.get(modelId)?.modelId, modelId)
    })
})

// ── 5. 三类模型落点不同 ────────────────────────────────────────

describe('5. 落点分离', () => {
    it('内存副本携带明文 Key，但登记表本身不含任何持久化承诺', () => {
        // 明文在内存副本上是对的；错的是把它写进 DSH 凭据存储或配置文件。
        // 这里只固定「明文随条目走」这一条，写盘与否由调用方决定。
        const p = profile({ modelId: 'llm-a', apiKey: 'sk-plain' })
        assert.equal(createModelRegistry([p]).get('llm-a')?.apiKey, 'sk-plain')
    })

    it('embedding/rerank 条目不会被误判为 LLM 投影对象', () => {
        // DSH 无此二类模型配置面，它们的 provider 名与 LLM 的可重名，
        // 判别必须靠 kind 而不是 provider。
        const r = createModelRegistry([
            profile({ modelId: 'emb-1', kind: 'embedding', provider: 'shared' }),
            profile({ modelId: 'llm-1', kind: 'llm', provider: 'shared' }),
        ])
        assert.equal(r.get('emb-1')?.kind, 'embedding')
        assert.equal(r.get('llm-1')?.kind, 'llm')
        assert.equal(r.listByKind('llm').length, 1)
    })

    it('每个 kind 的默认条目 kind 自洽', () => {
        const r = createModelRegistry([
            profile({ modelId: 'emb-1', kind: 'embedding' }),
            profile({ modelId: 'llm-1', kind: 'llm' }),
            profile({ modelId: 'rr-1', kind: 'rerank' }),
        ])
        for (const kind of DASEP_MODEL_KINDS) {
            const d = r.defaultFor(kind)
            assert.equal(d?.kind, kind, `${kind} 的默认条目 kind 不对`)
        }
    })
})

// ── 6. 构造完整性 ─────────────────────────────────────────────

describe('6. profile 构造', () => {
    it('可选项缺省时不影响必填项', () => {
        const p = profile({ modelId: 'llm-a' })
        assert.equal(p.api, undefined)
        assert.equal(p.contextWindow, undefined)
        assert.equal(p.extra, undefined)
    })

    it('可选项可显式携带', () => {
        const p = profile({
            modelId: 'llm-a',
            api: 'openai-completions',
            contextWindow: 128000,
            maxTokens: 8192,
            extra: { compat: true },
        })
        assert.equal(p.api, 'openai-completions')
        assert.equal(p.contextWindow, 128000)
        assert.equal(p.maxTokens, 8192)
        assert.deepEqual(p.extra, { compat: true })
    })

    it('kind 是受约束的联合类型', () => {
        const kinds: DasepModelKind[] = ['llm', 'embedding', 'rerank']
        for (const kind of kinds) {
            assert.equal(createModelRegistry([profile({ modelId: 'x', kind })]).has(kind), true)
        }
    })
})
