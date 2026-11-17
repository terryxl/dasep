/**
 * openapi-forge 在 ~/.dasep 下的落点解析（dasep-storage / forge）。
 *
 * ★ 所有「往 .dasep 下存储」的路径都集中在这里，业务模块只调本文件拿路径，
 *   不各自硬编码 `~/.dasep` 拼接（避免散落、口径不一）。
 *
 * 与业务库（`~/.dasep/storage/dasep.db`）同级，独立于库文件本身：
 *   ~/.dasep/openapi-forge/
 *     secrets.json                  本地加密凭据库（AES-256-GCM，机器盐）
 *     deployments/<server>.json     已部署连接器清单（重启恢复用）
 *     config.json                   契约生成配置
 *     contracts/<systemId>/<module>/<version>.json   提交后的 OpenAPI 契约（draft 在用户工作目录）
 */
import { join } from 'node:path'
import { getDbRoot } from '@dasep-ai/common'

/** forge 公共根目录：~/.dasep/openapi-forge。 */
export function forgeRoot(): string {
  return join(getDbRoot(), '..', 'openapi-forge')
}

/** 本地加密凭据库路径。 */
export function forgeSecretsPath(): string {
  return join(forgeRoot(), 'secrets.json')
}

/**
 * 提交后的 OpenAPI 契约目录：contracts/<systemId>/<moduleScope>/。
 * @param systemId    系统标识
 * @param moduleScope 模块作用域（分模块多次生成时用，如 auth / crm；空串归到 default）
 */
export function forgeCommittedDir(systemId: string, moduleScope: string): string {
  return join(forgeRoot(), 'contracts', systemId, moduleScope === '' ? 'default' : moduleScope)
}

/** 提交后的单份契约文件：contracts/<systemId>/<moduleScope>/<version>.json。 */
export function forgeCommittedFile(systemId: string, moduleScope: string, version: string): string {
  return join(forgeCommittedDir(systemId, moduleScope), `${version}.json`)
}

/**
 * 系统的**唯一**正式契约文件：contracts/<systemId>/contract.json。
 *
 * 口径（用户明确要求）：一个系统可以多次导入、多次跑技能，落盘**自动合并**，
 * contracts/<systemId>/ 下正式文件只保留这一份最全的；每次导入的原始版本
 * 归档到 history/<version>.json，不在顶层堆版本文件。
 */
export function forgeSystemContractFile(systemId: string): string {
  return join(forgeRoot(), 'contracts', systemId, 'contract.json')
}

/** 合并留档目录：contracts/<systemId>/history/（每次导入/提交的原始版本各一份）。 */
export function forgeSystemContractHistoryDir(systemId: string): string {
  return join(forgeRoot(), 'contracts', systemId, 'history')
}
