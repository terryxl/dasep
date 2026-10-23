/**
 * SaaS API 基址解析（dasep-core / config）——配置驱动，SAAS_API_BASE 仅兜底。
 *
 * 优先级：`config/app.json` 的 `saas.baseUrl`（dev 读仓库 config、prod 读 ~/.dasep/config，
 * 由调用方 resolveConfigDir() 判定）→ 回落常量 SAAS_API_BASE。
 * 读文件失败静默回落兜底并 console 提示（不抛、不影响启动）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SAAS_API_BASE, getDefaultLogger } from '@dasep-ai/common'

/**
 * 解析 SaaS API 基址（去尾部斜杠）。
 * @param configDir - 配置目录（dev=仓库 config / prod=~/.dasep/config）；缺省直接回落 SAAS_API_BASE。
 */
export function resolveSaasBaseUrl(configDir?: string | null): string {
    if (configDir) {
        try {
            const file = join(configDir, 'app.json')
            if (existsSync(file)) {
                const raw = JSON.parse(readFileSync(file, 'utf8')) as { saas?: { baseUrl?: unknown } }
                const v = raw?.saas?.baseUrl
                if (typeof v === 'string' && v.length > 0) {
                    return v.replace(/\/+$/, '')
                }
            }
        } catch (error) {
            const msg = error instanceof Error ? (error.stack ?? error.message) : String(error)
            getDefaultLogger('dasep-saas-config').warn(`读取 saas.baseUrl 失败（${configDir}），回落 ${SAAS_API_BASE}：${msg}`)
        }
    }
    return SAAS_API_BASE
}
