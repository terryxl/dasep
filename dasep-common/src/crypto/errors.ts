/**
 * 加解密错误（dasep-common / crypto）
 *
 * 口径见 docs/dasep/crypto.zh.md §7。
 */

/** 加解密失败的原因分类 */
export type CryptoErrorCode =
    /** 传入密钥不是 32 字节 */
    | 'BAD_KEY_LENGTH'
    /** 信封长度不足，或头部字段与实际长度不自洽 */
    | 'MALFORMED_ENVELOPE'
    /** 头部 version 不是本实现认识的版本 */
    | 'UNSUPPORTED_VERSION'
    /** 头部 alg 不是 AES-256-GCM */
    | 'UNSUPPORTED_ALG'
    /** GCM 认证失败：密钥不对，或密文被篡改 */
    | 'AUTH_FAILED'

/** 加解密失败时抛出的错误 */
export class CryptoError extends Error {
    readonly code: CryptoErrorCode

    constructor(code: CryptoErrorCode, message: string) {
        super(message)
        this.name = 'CryptoError'
        this.code = code
    }
}
