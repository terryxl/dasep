import {
    DasepHttpClient,
    type DasepContext,
    onStart,
    onStop,
} from 'dasep-common'
import { ModelKeysSdk } from './model-keys-sdk.ts'
import { readSaasConfig } from './saas-config.ts'
import { TelemetrySdk } from './telemetry-sdk.ts'
import { AuthorizationSdk } from './authorization-sdk.ts'
import { PermissionSdk } from './permission-sdk.ts'
export * from './login-sdk.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-remote-client'

/** cordis.yml 中声明的全部配置项 */
export interface RemoteClientConfig {
  /** 官方 SaaS 或客户自研管控面地址（默认 空） */
  endpoint?: string
  /** poll=HTTP 轮询；ws=长连接（默认 poll） */
  connect_mode?: string
  /** 轮询周期（connect_mode=poll）（默认 30000） */
  poll_interval_ms?: number
  /** 单次请求超时（默认 10000） */
  request_timeout_ms?: number
  /** 断线退避上限（默认 300000） */
  max_backoff_ms?: number
  /** 远程指令签名校验与重放防护（默认 true） */
  verify_command_signature?: boolean
}

/**
 * 装配并注入 `ctx.dasepModelSdk`（云端模型配置 SDK，基于 `ctx.dasepHttp` / 全局客户端）。
 *
 * 只在**有云端配置**（`saas.baseUrl` 非空）且**有 HTTP 客户端**时装配；否则跳过并告警
 * （本地单机模式天然如此）。装配后 `dasep-model-router` 的 `refreshModelConfig` 即可
 * 取 `ctx.dasepModelSdk` 主动拉取三类模型配置（取 DEK → 取 bundle → 解密 → 内存）。
 */
export function installModelSdk(
  ctx: DasepContext,
  opts: { client?: DasepHttpClient; baseUrl?: string; timeoutMs?: number } = {},
): ModelKeysSdk | undefined {
  if (ctx.dasepModelSdk) return undefined
  const baseUrl = opts.baseUrl ?? readSaasConfig().baseUrl
  if (!baseUrl) {
    ctx.dasepLogger?.info('未配置 saas.baseUrl，跳过云端模型 SDK 装配（本地单机）')
    return undefined
  }
  const client = opts.client ?? DasepHttpClient.getGlobal()
  if (!client) {
    ctx.dasepLogger?.warn('无可用 HTTP 客户端（未登录 / 未创建），跳过模型 SDK 装配')
    return undefined
  }
  const sdk = new ModelKeysSdk({ client })
  ctx.dasepModelSdk = sdk
  ctx.dasepLogger?.info('模型配置 SDK 已装配')
  return sdk
}

/**
 * 装配并注入 `ctx.dasepTelemetrySdk`（云端对话链路遥测 SDK，基于 `ctx.dasepHttp`）。
 *
 * 与 {@link installModelSdk} 同条件：有云端配置（`saas.baseUrl` 非空）且已有 HTTP
 * 客户端时装配；否则跳过（本地单机）。`dasep-telemetry` 在会话结束时消费它上报。
 */
export function installTelemetrySdk(
  ctx: DasepContext,
  opts: { client?: DasepHttpClient; baseUrl?: string } = {},
): TelemetrySdk | undefined {
  if (ctx.dasepTelemetrySdk) return undefined
  const baseUrl = opts.baseUrl ?? readSaasConfig().baseUrl
  if (!baseUrl) {
    ctx.dasepLogger?.info('未配置 saas.baseUrl，跳过云端遥测 SDK 装配（本地单机）')
    return undefined
  }
  const client = opts.client ?? DasepHttpClient.getGlobal()
  if (!client) {
    ctx.dasepLogger?.warn('无可用 HTTP 客户端（未登录 / 未创建），跳过遥测 SDK 装配')
    return undefined
  }
  const sdk = new TelemetrySdk({ client })
  ctx.dasepTelemetrySdk = sdk
  ctx.dasepLogger?.info('遥测 SDK 已装配')
  return sdk
}

/**
 * 装配并注入 `ctx.dasepAuthorizationSdk`（云端授权清单 SDK，基于 `ctx.dasepHttp`）。
 *
 * 与 {@link installModelSdk} 同条件：有云端配置（`saas.baseUrl` 非空）且已有 HTTP
 * 客户端时装配；否则跳过（本地单机）。`dasep-rbac` 的 `refreshAuthorizations`
 * 在登录 / 打开系统时消费它拉取当前用户授权清单（自动 MAC 加密 + scope 头）。
 */
export function installAuthorizationSdk(
  ctx: DasepContext,
  opts: { client?: DasepHttpClient; baseUrl?: string } = {},
): AuthorizationSdk | undefined {
  if (ctx.dasepAuthorizationSdk) return undefined
  const baseUrl = opts.baseUrl ?? readSaasConfig().baseUrl
  if (!baseUrl) {
    ctx.dasepLogger?.info('未配置 saas.baseUrl，跳过授权清单 SDK 装配（本地单机）')
    return undefined
  }
  const client = opts.client ?? DasepHttpClient.getGlobal()
  if (!client) {
    ctx.dasepLogger?.warn('无可用 HTTP 客户端（未登录 / 未创建），跳过授权清单 SDK 装配')
    return undefined
  }
  const sdk = new AuthorizationSdk({ client })
  ctx.dasepAuthorizationSdk = sdk
  ctx.dasepLogger?.info('授权清单 SDK 已装配')
  return sdk
}

/**
 * 装配并注入 `ctx.dasepPermissionSdk`（云端权限清单 SDK，基于 `ctx.dasepHttp`）。
 *
 * 与 {@link installModelSdk} 同条件：有云端配置（`saas.baseUrl` 非空）且已有 HTTP
 * 客户端时装配；否则跳过（本地单机）。知识库维护插件 / 宿主在登录 / 打开系统时消费
 * 它拉取当前用户全部系统级权限（维护私人/企业知识库等），自动 MAC 加密 + scope 头。
 * **后续新增权限一律并入此 SDK 的 `fetchPermissions()`（枚举加码，结构不变）。**
 */
export function installPermissionSdk(
  ctx: DasepContext,
  opts: { client?: DasepHttpClient; baseUrl?: string } = {},
): PermissionSdk | undefined {
  if (ctx.dasepPermissionSdk) return undefined
  const baseUrl = opts.baseUrl ?? readSaasConfig().baseUrl
  if (!baseUrl) {
    ctx.dasepLogger?.info('未配置 saas.baseUrl，跳过权限清单 SDK 装配（本地单机）')
    return undefined
  }
  const client = opts.client ?? DasepHttpClient.getGlobal()
  if (!client) {
    ctx.dasepLogger?.warn('无可用 HTTP 客户端（未登录 / 未创建），跳过权限清单 SDK 装配')
    return undefined
  }
  const sdk = new PermissionSdk({ client })
  ctx.dasepPermissionSdk = sdk
  ctx.dasepLogger?.info('权限清单 SDK 已装配')
  return sdk
}

export function apply(ctx: DasepContext, config: RemoteClientConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  onStart(ctx, () => {
    // 按 plugin.zh.md §4 第 6 项实现能力；功能清单见本目录 README.md。
    // 云端连通后装配模型配置 SDK + 对话链路遥测 SDK + 授权清单 SDK；
    // 桌面版在重启/登录处主动拉取配置与授权清单。
    installModelSdk(ctx)
    installTelemetrySdk(ctx)
    installAuthorizationSdk(ctx)
    installPermissionSdk(ctx)
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
    ctx.dasepModelSdk = undefined
    ctx.dasepTelemetrySdk = undefined
    ctx.dasepAuthorizationSdk = undefined
    ctx.dasepPermissionSdk = undefined
  })
}
