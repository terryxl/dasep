/**
 * 云端 SaaS 配置读取（`config/app.json` 的 `saas` 段）。
 *
 * 只有**地址类**配置放这里：`baseUrl`（云端地址）与 `requestTimeoutMs`（超时）。
 * 协议端点路径是跨插件协议事实，放 `dasep-common/constants/api-paths.ts`；
 * serviceToken / MAC 密钥 / 身份是运行期/登录态值，不走 app.json。
 *
 * 读取经 `dasep-storage` 的 `resolveConfigDir()`（dev → 仓库 `config/`，prod → `~/.dasep/config`）。
 * `baseUrl` 为空 = 本地单机 / 未配置云端 → 调用方（装配者）跳过云端 SDK。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveConfigDir } from '@dasep-ai/storage'

export interface SaasConfig {
    /** 云端管控面地址；空串表示未配置云端（本地单机） */
    baseUrl: string
    /** 单次请求超时（ms） */
    requestTimeoutMs: number
}

const DEFAULTS: SaasConfig = { baseUrl: '', requestTimeoutMs: 10000 }

/** 读 `config/app.json` 的 `saas` 段；文件缺失 / 解析失败 / 无该段时回落默认。 */
export function readSaasConfig(): SaasConfig {
    const file = join(resolveConfigDir(), 'app.json')
    if (!existsSync(file)) return { ...DEFAULTS }
    let raw: unknown
    try {
        raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
        return { ...DEFAULTS }
    }
    const saas = (raw as { saas?: Partial<SaasConfig> })?.saas
    if (!saas) return { ...DEFAULTS }
    return {
        baseUrl: saas.baseUrl ?? DEFAULTS.baseUrl,
        requestTimeoutMs: saas.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    }
}
