/**
 * IM ↔ 数字员工桥接（S25）—— 统一出口。
 * 放 dasep-core（与 rpc/module-channel 同层）：桥接路由纯函数 + 装配器，
 * 由 dasep-im / dasep-employee 模块 backend 组合调用（共享 backendCtx）。
 */
export * from './router.ts'
export * from './bridge.ts'
