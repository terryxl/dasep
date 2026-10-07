/**
 * 商户全局配置（dasep-core / config）——云端下发、内存缓存。
 *
 * host 启动时拉取一次放入**模块级内存**（每次启动桌面版拉一次，见 host/bin/start-host.ts），
 * 之后客户端各层（ErrorReporter 错误上传开关等）经 getMerchantGlobalConfig() 读取。
 * 拉取失败 / 未拉取 → 缓存为 null，读取方回落默认值（错误日志上传默认开启）。
 * 所有 catch 落日志（带 stack），拉取失败不阻断启动。
 */

import { PATH_MERCHANT_GLOBAL_CONFIG } from 'dasep-common'
import type { ILogger, MerchantGlobalConfig } from 'dasep-common'
import { resolveSaasBaseUrl } from './saas-base.ts'

/** 模块级内存缓存（null = 未拉取 / 拉取失败）。 */
let cached: MerchantGlobalConfig | null = null
let updatedAt = 0

export interface RefreshMerchantConfigOptions {
    /** SaaS API 基址（缺省按 configDir 读 app.json `saas.baseUrl`，再回落 SAAS_API_BASE）。 */
    baseUrl?: string
    /** 配置目录（dev=仓库 config / prod=~/.dasep/config），供 baseUrl 缺省时解析 saas.baseUrl。 */
    configDir?: string
    /** 可选 bearer token。 */
    token?: string
    /** 日志器（未提供回落 console）。 */
    logger?: ILogger
}

export interface RefreshMerchantConfigResult {
    ok: boolean
    /** 拉取并缓存成功时返回当前配置。 */
    config?: MerchantGlobalConfig
    /** 是否命中内存缓存（同一进程内重复拉取且失败时保留旧值）。 */
    fromCache?: boolean
    error?: string
}

/**
 * 归一化云端响应：缺失 / 非法字段回落默认（errorUploadEnabled 默认 true=上传）。
 * 未知字段透传（便于后续扩展商户级配置）。
 */
function normalize(raw: unknown): MerchantGlobalConfig {
    const src = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    return {
        errorUploadEnabled: src.errorUploadEnabled !== false,
        ...src,
    }
}

/** 读内存缓存（未拉取 / 拉取失败为 null）。 */
export function getMerchantGlobalConfig(): MerchantGlobalConfig | null {
    return cached
}

/** 内存缓存更新时间（ms，0=未拉取）。 */
export function getMerchantConfigUpdatedAt(): number {
    return updatedAt
}

/**
 * 拉取商户全局配置并放入内存（启动时调用一次）。
 * 失败不抛异常、不覆盖已有缓存（保留旧值），返回 ok=false + error（已落日志带 stack）。
 */
export async function refreshMerchantGlobalConfig(opts: RefreshMerchantConfigOptions = {}): Promise<RefreshMerchantConfigResult> {
    const logger = opts.logger
    const baseUrl = (opts.baseUrl ?? resolveSaasBaseUrl(opts.configDir)).replace(/\/+$/, '')
    const url = `${baseUrl}${PATH_MERCHANT_GLOBAL_CONFIG}`
    try {
        const res = await fetch(url, {
            method: 'GET',
            headers: {
                accept: 'application/json',
                ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}),
            },
        })
        if (!res.ok) {
            const msg = `商户全局配置拉取被拒：HTTP ${res.status}（${url}）`
            console.warn(`[dasep-merchant-config] ${msg}`)
            logger?.warn(msg)
            return { ok: false, fromCache: cached !== null, error: msg }
        }
        const config = normalize(await res.json())
        cached = config
        updatedAt = Date.now()
        const msg = `商户全局配置已拉取并缓存（errorUploadEnabled=${String(config.errorUploadEnabled)}）@ ${url}`
        console.log(`[dasep-merchant-config] ${msg}`)
        logger?.info(msg)
        return { ok: true, config }
    } catch (error) {
        const msg = `商户全局配置拉取请求失败（${url}）：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        console.warn(`[dasep-merchant-config] ${msg}`)
        logger?.warn(msg)
        return { ok: false, fromCache: cached !== null, error: msg }
    }
}
