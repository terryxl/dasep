/**
 * 云端 SDK 装配（业务逻辑，与装配入口 index 分离，见 §3.1.1）。
 *
 * 四个 SDK（模型配置 / 对话链路遥测 / 授权清单 / 权限清单）的装配逻辑都收在这里：
 * 只在**有云端配置**（`saas.baseUrl` 非空）且**有 HTTP 客户端**时装配；否则跳过并告警
 * （本地单机模式天然如此）。`installSdks` 供插件装配入口一次性挂四个；四个独立
 * install 函数仍单独导出，`host/login.ts` 在登录后直接调用。
 */
import {
    DasepHttpClient,
    type DasepContext,
} from '@dasep-ai/common'
import { ModelKeysSdk } from '../sdk/model-keys-sdk.ts'
import { readSaasConfig } from '../sdk/saas-config.ts'
import { TelemetrySdk } from '../sdk/telemetry-sdk.ts'
import { LogUploadSdk } from '../sdk/log-sdk.ts'
import { AuthorizationSdk } from '../sdk/authorization-sdk.ts'
import { PermissionSdk } from '../sdk/permission-sdk.ts'
import { installWsClient, uninstallWsClient } from '../websocket/install-ws-client.ts'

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
 * 装配并注入 `ctx.dasepLogSdk`（云端运行时错误上报 SDK，基于 `ctx.dasepHttp`）。
 *
 * 与 {@link installModelSdk} 同条件：有云端配置（`saas.baseUrl` 非空）且已有 HTTP
 * 客户端时装配；否则跳过（本地单机）。`dasep-core` ErrorReporter 在 logger 层收口
 * 所有 error，经它上报云端（脱敏 + 断网缓冲）。
 */
export function installLogSdk(
  ctx: DasepContext,
  opts: { client?: DasepHttpClient; baseUrl?: string } = {},
): LogUploadSdk | undefined {
  if (ctx.dasepLogSdk) return undefined
  const baseUrl = opts.baseUrl ?? readSaasConfig().baseUrl
  if (!baseUrl) {
    ctx.dasepLogger?.info('未配置 saas.baseUrl，跳过云端错误上报 SDK 装配（本地单机）')
    return undefined
  }
  const client = opts.client ?? DasepHttpClient.getGlobal()
  if (!client) {
    ctx.dasepLogger?.warn('无可用 HTTP 客户端（未登录 / 未创建），跳过错误上报 SDK 装配')
    return undefined
  }
  const sdk = new LogUploadSdk({ client })
  ctx.dasepLogSdk = sdk
  ctx.dasepLogger?.info('云端错误上报 SDK 已装配')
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

/** 一次性装配四个云端 SDK + WebSocket 客户端（装配入口 onStart 调用；独立 install 函数仍可直接调用）。 */
export function installSdks(ctx: DasepContext): void {
  installModelSdk(ctx)
  installTelemetrySdk(ctx)
  installLogSdk(ctx)
  installAuthorizationSdk(ctx)
  installPermissionSdk(ctx)
  installWsClient(ctx)
}

/** 卸载时清理：摘除五个云端 SDK 引用 + 关闭 WebSocket 客户端，不留残留副作用（C-6 / R1）。 */
export function uninstallSdks(ctx: DasepContext): void {
  ctx.dasepModelSdk = undefined
  ctx.dasepTelemetrySdk = undefined
  ctx.dasepLogSdk = undefined
  ctx.dasepAuthorizationSdk = undefined
  ctx.dasepPermissionSdk = undefined
  uninstallWsClient(ctx)
}
