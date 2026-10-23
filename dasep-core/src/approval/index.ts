/**
 * 统一审批中枢（dasep-core / approval）—— 入口。
 *
 * 业务审批 / MCP / 权限注入拦截的通用骨架：
 * - `types.ts`           工具声明、闸门裁决、通道方法表契约
 * - `tool-registry.ts`   工具声明注册表（模块注册要监管的工具）
 * - `gate.ts`            统一拦截闸门（权限门 + 审批门 + 建单挂起）
 * - `channel.ts`         审批通道方法表（create / respond / revoke / query / expire）
 * - `lifecycle.ts`       审批单超时扫描（射频消失通道）
 * - `center.ts`          装配工厂（开库建表、组合 gate/channel/scanner、挂路由）
 * - `provider.ts`        审批数据源接口预留（本地默认聚合实现；云端换实现即接 SaaS）
 */
export * from './types.ts'
export * from './tool-registry.ts'
export * from './gate.ts'
export * from './channel.ts'
export * from './lifecycle.ts'
export * from './center.ts'
export * from './instance.ts'
export * from './provider.ts'
export * from './module-approval.ts'
export { getModuleApprovalRegistry, setModuleApprovalRegistry } from './module-approval.ts'
