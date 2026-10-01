/**
 * 信封格式（dasep-common / crypto）
 *
 * 口径见 docs/dasep/crypto.zh.md §2。
 *
 * 密文是自描述的二进制信封，头部 4 字节固定：
 *   [0] version  [1] alg  [2] nonceLen  [3] tagLen
 *   [4..16)  nonce      12 字节
 *   [16..32) authTag    16 字节
 *   [32..)   ciphertext 长度 == 明文长度
 */

import { CryptoError } from './errors.ts'

/** 当前信封格式版本 */
export const ENVELOPE_VERSION = 0x01

/** AES-256-GCM 的算法标识 */
export const ALG_AES_256_GCM = 0x01

/** GCM nonce 固定 12 字节（96 bit）——唯一被完整分析的用法 */
export const NONCE_LEN = 12

/** GCM 认证标签固定 16 字节 */
export const TAG_LEN = 16

/** 头部 4 字节：version + alg + nonceLen + tagLen */
export const HEADER_LEN = 4

/** AES-256 密钥长度 */
export const KEY_LEN = 32

/** 开销：头部 + nonce + tag = 32 字节，与明文长度无关 */
export const ENVELOPE_OVERHEAD = HEADER_LEN + NONCE_LEN + TAG_LEN

/** 信封头部的解析结果 */
export interface EnvelopeHeader {
    version: number
    alg: number
    nonceLen: number
    tagLen: number
}

/** 只看头部能读出的信息，用于排查与 DB 侧核对，不涉及解密 */
export interface EnvelopeInfo extends EnvelopeHeader {
    /** 密文净长度（已扣掉 32 字节开销） */
    ciphertextLen: number
}

/** 把 Uint8Array 转成 Buffer，不复制已有 Buffer */
export function toBuffer(v: string | Uint8Array): Buffer {
    return typeof v === 'string' ? Buffer.from(v, 'utf8') : Buffer.from(v.buffer, v.byteOffset, v.byteLength)
}

/** 写 4 字节头部 */
export function buildHeader(alg: number = ALG_AES_256_GCM): Buffer {
    const h = Buffer.allocUnsafe(HEADER_LEN)
    h[0] = ENVELOPE_VERSION
    h[1] = alg
    h[2] = NONCE_LEN
    h[3] = TAG_LEN
    return h
}

/**
 * 解析信封头部并做严格校验。
 *
 * 严格是故意的：长度或字段不自洽一律判 `MALFORMED_ENVELOPE`，
 * **不做猜测性兼容**——宽松解析是解析器差异成为攻击面的起点。
 */
export function parseEnvelope(buf: Uint8Array): { header: EnvelopeHeader; nonce: Buffer; tag: Buffer; ciphertext: Buffer } {
    const b = toBuffer(buf)
    if (b.length < ENVELOPE_OVERHEAD) {
        throw new CryptoError(
            'MALFORMED_ENVELOPE',
            `信封过短：${b.length} 字节，至少需要 ${ENVELOPE_OVERHEAD} 字节（头部 4 + nonce 12 + tag 16）`,
        )
    }

    const header: EnvelopeHeader = { version: b[0], alg: b[1], nonceLen: b[2], tagLen: b[3] }

    if (header.version !== ENVELOPE_VERSION) {
        throw new CryptoError(
            'UNSUPPORTED_VERSION',
            `不支持的信封版本 0x${header.version.toString(16)}，本实现只认 0x${ENVELOPE_VERSION.toString(16)}`,
        )
    }
    if (header.alg !== ALG_AES_256_GCM) {
        throw new CryptoError(
            'UNSUPPORTED_ALG',
            `不支持的算法 0x${header.alg.toString(16)}，本实现只认 0x${ALG_AES_256_GCM.toString(16)}（AES-256-GCM）`,
        )
    }
    if (header.nonceLen !== NONCE_LEN || header.tagLen !== TAG_LEN) {
        throw new CryptoError(
            'MALFORMED_ENVELOPE',
            `头部声明 nonceLen=${header.nonceLen} tagLen=${header.tagLen}，与本实现的 ${NONCE_LEN}/${TAG_LEN} 不符`,
        )
    }

    return {
        header,
        nonce: b.subarray(HEADER_LEN, HEADER_LEN + header.nonceLen),
        tag: b.subarray(HEADER_LEN + header.nonceLen, ENVELOPE_OVERHEAD),
        ciphertext: b.subarray(ENVELOPE_OVERHEAD),
    }
}
