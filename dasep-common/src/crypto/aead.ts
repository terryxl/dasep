/**
 * 认证加密原语（dasep-common / crypto）
 *
 * 口径见 docs/dasep/CRYPTO.zh.md §2 / §3 / §8。
 *
 * 纯函数：只依赖 `node:crypto` 内置能力，密钥全部由外部传入。
 * 不读环境变量、不读文件、不生成密钥、不做任何 IO——
 * 这些都归 SaaS 侧与宿主，本模块客户端和服务端跑的是同一份代码。
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { CryptoError } from './errors.ts'
import {
    ALG_AES_256_GCM,
    ENVELOPE_OVERHEAD,
    KEY_LEN,
    NONCE_LEN,
    TAG_LEN,
    buildHeader,
    parseEnvelope,
    toBuffer,
    type EnvelopeInfo,
} from './envelope.ts'

const CIPHER = 'aes-256-gcm'

/** 加解密的可选项 */
export interface SecretCryptoOptions {
    /**
     * 附加认证数据：**不加密，但参与认证**。
     *
     * 用来把密文绑死在它的上下文上。同一租户下所有模型共用一把租户密钥，
     * 只绑 tenantId 的话，把 A 模型的密文整条搬到 B 模型的行上**照样能解密**。
     * 业务调用方一律用 `tenantModelAad()` 拼，不要手写。
     *
     * 加密与解密两侧必须完全一致，不一致即 `AUTH_FAILED`。
     */
    aad?: string | Uint8Array
}

/** 生成一把 32 字节的租户密钥。**只在内存里**，本模块不负责存放 */
export function generateDek(): Buffer {
    return randomBytes(KEY_LEN)
}

/**
 * 租户某个模型 Key 密文的 AAD。
 *
 * **必须同时绑 tenantId 和 modelId**：
 * - 绑 `tenantId` —— 跨租户搬运直接被拒
 * - 绑 `modelId` —— 同租户内跨模型搬运直接被拒。只绑前者挡不住这一种，
 *   因为同一租户所有模型用的是同一把密钥，AAD 一致就会解成功，
 *   A 的 key 会静默跑到 B 的模型上，全程不报错。
 */
export function tenantModelAad(tenantId: string, modelId: string): string {
    return `tenant/${tenantId}/model/${modelId}`
}

function assertKey(key: Uint8Array): Buffer {
    const k = toBuffer(key)
    if (k.length !== KEY_LEN) {
        throw new CryptoError('BAD_KEY_LENGTH', `密钥必须是 ${KEY_LEN} 字节（AES-256），收到 ${k.length} 字节`)
    }
    return k
}

/**
 * 加密一段业务敏感数据（如模型 API Key）。
 *
 * nonce 每次调用都用 `randomBytes(12)` 重新生成，**永不复用**——
 * 这是 AES-GCM 唯一不能出的错。
 *
 * @param plaintext 明文（字符串按 UTF-8 处理）
 * @param key       32 字节密钥。只接受 Buffer / Uint8Array，**不接受字符串**
 */
export function encryptSecret(plaintext: string | Uint8Array, key: Uint8Array, opts?: SecretCryptoOptions): Uint8Array {
    const k = assertKey(key)
    const nonce = randomBytes(NONCE_LEN)

    const cipher = createCipheriv(CIPHER, k, nonce)
    if (opts?.aad !== undefined) cipher.setAAD(toBuffer(opts.aad))
    const ciphertext = Buffer.concat([cipher.update(toBuffer(plaintext)), cipher.final()])
    const tag = cipher.getAuthTag()

    return Buffer.concat([buildHeader(ALG_AES_256_GCM), nonce, tag, ciphertext])
}

/**
 * 解密一个信封。
 *
 * 密钥不对与密文被篡改**都会**抛 `AUTH_FAILED`——这是刻意的。
 * 能区分两者就等于给攻击者一个 oracle，可以拿候选密文逐个试。
 */
export function decryptSecret(sealed: Uint8Array, key: Uint8Array, opts?: SecretCryptoOptions): Buffer {
    const k = assertKey(key)
    const { nonce, tag, ciphertext } = parseEnvelope(sealed)

    const decipher = createDecipheriv(CIPHER, k, nonce)
    // setAuthTag 必须先于 update/final，否则认证不生效
    decipher.setAuthTag(tag)
    if (opts?.aad !== undefined) decipher.setAAD(toBuffer(opts.aad))

    try {
        return Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
        // 原文一律不带上失败细节：区分"key 错"和"被改"会泄露信息
        throw new CryptoError('AUTH_FAILED', '解密失败：密钥不正确，或密文已被篡改')
    }
}

/** 加密并转 base64，供不方便存二进制的数据库列使用。格式与 `encryptSecret` 等价 */
export function encryptSecretToBase64(
    plaintext: string | Uint8Array,
    key: Uint8Array,
    opts?: SecretCryptoOptions,
): string {
    return Buffer.from(encryptSecret(plaintext, key, opts)).toString('base64')
}

/** `encryptSecretToBase64` 的逆操作 */
export function decryptSecretFromBase64(
    encoded: string,
    key: Uint8Array,
    opts?: SecretCryptoOptions,
): Buffer {
    // base64 非法时 Buffer.from 不会抛，而是静默丢弃非法字符，
    // 结果是一段短到过不了 parseEnvelope 的垃圾数据 → 由它报 MALFORMED
    return decryptSecret(Buffer.from(encoded, 'base64'), key, opts)
}

/**
 * 只读信封头，不解密。用于 DB 侧核对、排查"这列到底是什么格式"，
 * 以及在解不开时至少确认版本/算法是否认识。
 */
export function inspectEnvelope(sealed: Uint8Array): EnvelopeInfo {
    const { header, ciphertext } = parseEnvelope(sealed)
    return { ...header, ciphertextLen: ciphertext.length }
}

/** 一个信封的最小合法长度（明文为空时的长度） */
export { ENVELOPE_OVERHEAD, NONCE_LEN, TAG_LEN, KEY_LEN, ALG_AES_256_GCM }
