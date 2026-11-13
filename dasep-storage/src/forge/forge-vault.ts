/**
 * openapi-forge 本地加密凭据库（dasep-storage / forge）。
 *
 * 凭据的「加解密算法」在 dasep-common/crypto（跨宿主共享）；本文件只负责
 * 「文件读写 + 按 ref 增删查」，落点由 forge-paths.ts 解析（~/.dasep/openapi-forge/secrets.json）。
 *
 * 明文凭据绝不直接落盘，只存 AES-256-GCM 信封（base64）。调用方（业务模块 backend）只拿到
 * ref 与解密后的内存对象，密钥派生（scryptSync(PEPPER, 机器盐)）完全在 common 完成。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  getDefaultLogger,
  logCatch,
  newVault,
  openCredential,
  removeCredential,
  sealCredential,
  type VaultFile,
} from '@dasep-ai/common'
import { forgeSecretsPath } from './forge-paths.ts'

const WHERE = { file: 'dasep-storage/src/forge/forge-vault.ts', fn: 'readForgeVault' }
const log = () => getDefaultLogger('forge-vault')

/** 读整份保险库（文件不存在 / 损坏 → 返回空库，不抛错）。 */
export function readForgeVault(): VaultFile {
  const path = forgeSecretsPath()
  if (!existsSync(path)) return newVault()
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as VaultFile
  } catch (error) {
    logCatch(log(), WHERE, error, { path, note: '损坏则回落空库' })
    return newVault()
  }
}

/** 写整份保险库（原子写：先写临时再 rename 更稳，这里直接覆盖，文件小）。 */
export function writeForgeVault(vault: VaultFile): void {
  const path = forgeSecretsPath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(vault, null, 2), 'utf8')
}

/** 写入 / 更新一条凭据（按 ref 索引）。cred 任意 JSON 对象（{kind,username,password} 等）。 */
export function setForgeCredential(ref: string, cred: Record<string, unknown>): void {
  const vault = readForgeVault()
  writeForgeVault(sealCredential(vault, ref, JSON.stringify(cred)))
  log().debug(`凭据已写入保险库：${ref}`, { ...WHERE, ref })
}

/** 读取并解密一条凭据；不存在 / 损坏返回 null。 */
export function getForgeCredential(ref: string): Record<string, unknown> | null {
  return openCredential(readForgeVault(), ref)
}

/** 删除一条凭据（按 ref）。 */
export function deleteForgeCredential(ref: string): void {
  const vault = readForgeVault()
  writeForgeVault(removeCredential(vault, ref))
}
