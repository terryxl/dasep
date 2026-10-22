/**
 * 企业业务模块 RPC channel（走 dasepRPC：自定义 channel，非 DSH 官方 @Remote）。
 *
 * channel 名 `dasep-business` + 方法表 `<namespace>/<method>`（business/…）。经 dasep-core
 * 的 `registerModuleChannel` 挂到 `/api/dasep-business/*`；前端用 dasep-common 的
 * `createDshRpc().call('dasep-business/business/…', …)`。
 *
 * ⚠️ 契约归属：channel/方法常量与 DTO **只在本模块**（backend 与 frontend 各一份，靠模块内
 * 约定对齐），不放进 dasep-common——企业业务是独立模块。
 * 方法表当前为骨架占位，随全域数映 mock（业务目录）迁移逐一补全。
 */
import type { ModuleRpcMethods } from 'dasep-core'

/** 企业业务 RPC channel（与 plugin.manifest.yml 的 backend.rpc.channel 同源）。 */
export const BUSINESS_CHANNEL = 'dasep-business' as const

/** 方法命名空间（信封 method 形如 `<channel>/<namespace>/<method>`）。 */
export const BUSINESS_NS = 'business' as const

/** 方法常量（前端 `createDshRpc().call(\`${BUSINESS_CHANNEL}/${BUSINESS_NS}/…\`, …)` 同源）。 */
export const BUSINESS_METHODS = {
  systemList: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/systemList`,
} as const

/** 组装企业业务方法表（注入 store；骨架阶段为空实现，mock 迁移后接 DAO）。 */
export function businessChannelMethods(): ModuleRpcMethods {
  return {
    'business/systemList': async () => [],
  }
}
