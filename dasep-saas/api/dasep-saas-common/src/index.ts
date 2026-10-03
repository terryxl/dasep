/**
 * @dasep/saas-common —— DASEP SaaS API 共享库。
 *
 * 边界约定（务必遵守）：
 * - 只放「无状态、可复用」的内容：DTO / 领域类型 / 通用工具（http client、request-mac、日志 scope、配置读取）。
 * - 绝不放业务逻辑（如"拉钉钉待审""模型配置下发"的具体实现），业务逻辑留在各 API 服务内部。
 * - 各 API 服务经 package.json 的 workspace 依赖按需引入，构建时打入各自产物。
 */

export const DASEP_SAAS_VERSION = '0.1.0'

export * from './security/security.ts'
export * from './security/rate-limit.ts'
export * from './security/apply.ts'
export * from './websocket/ws-endpoint.ts'
