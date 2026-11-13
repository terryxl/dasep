/**
 * 本地凭据保险库（dasep-common / crypto）
 *
 * 把「用户密码 / Token / API Key」等敏感凭据以 AES-256-GCM 加密后落盘到 ~/.dasep 下的一个 JSON 文件。
 * 密钥 = scryptSync(PEPPER, 机器盐, 32)：机器绑定（同机同用户可解密，换机 / 换用户不可解），
 * 不依赖任何外部 KMS。
 *
 * ★ 为什么在 common：加密逻辑是跨宿主共享的（desktop / 模块 backend / 未来 SaaS 边缘节点都走同一份），
 *   不应散落在 dasep-desktop 内联实现。本文件只做「密钥派生 + 信封加解密」（纯函数 + 类型），
 *   文件读写分离到调用方 / dasep-storage（公共库），避免 crypto 包直接碰 IO。
 *
 * 信封格式复用 ./aead.ts 的 `encryptSecret` / `decryptSecret`（自描述二进制信封：header+nonce+tag+ciphertext）。
 */
import { randomBytes, scryptSync } from 'node:crypto'
import { decryptSecret, encryptSecret, KEY_LEN } from './aead.ts'
import { CryptoError } from './errors.ts'

/** 保险库文件结构。 */
export interface VaultFile {
  /** 机器盐（hex），每库一份。 */
  salt: string
  /** 凭据条目：ref → 密文（base64 自描述信封）。 */
  entries: Record<string, { ciphertext: string }>
}

/** 应用常量：参与密钥派生。换版本时改变量即可让旧库失效（需重新录入凭据）。 */
const VAULT_PEPPER = 'dasep-credential-vault-v1'

/** 用机器盐派生 32 字节密钥（AES-256）。 */
function deriveKey(saltHex: string): Buffer {
  return scryptSync(VAULT_PEPPER, Buffer.from(saltHex, 'hex'), KEY_LEN)
}

/** 新建一份空保险库（随机盐）。 */
export function newVault(): VaultFile {
  return { salt: randomBytes(16).toString('hex'), entries: {} }
}

/** 把明文凭据（JSON 字符串）加密后写入条目（不可变更新，返回新对象）。 */
export function sealCredential(vault: VaultFile, ref: string, plaintext: string): VaultFile {
  const key = deriveKey(vault.salt)
  const envelope = encryptSecret(plaintext, key)
  return {
    ...vault,
    entries: {
      ...vault.entries,
      [ref]: { ciphertext: Buffer.from(envelope).toString('base64') },
    },
  }
}

/** 读出并解密某个 ref 的凭据；不存在或密文损坏返回 null（损坏不抛，避免拖垮调用方）。 */
export function openCredential(vault: VaultFile, ref: string): Record<string, unknown> | null {
  const entry = vault.entries[ref]
  if (!entry) return null
  const key = deriveKey(vault.salt)
  try {
    const plain = decryptSecret(Buffer.from(entry.ciphertext, 'base64'), key)
    return JSON.parse(plain.toString('utf8')) as Record<string, unknown>
  } catch (error) {
    if (error instanceof CryptoError) return null
    throw error
  }
}

/** 删除某个 ref 的凭据（不可变更新，返回新对象）。 */
export function removeCredential(vault: VaultFile, ref: string): VaultFile {
  const entries = { ...vault.entries }
  delete entries[ref]
  return { ...vault, entries }
}
