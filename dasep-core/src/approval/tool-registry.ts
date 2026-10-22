/**
 * 工具声明注册表 —— `createApprovalToolRegistry`。
 *
 * 模块（业务 / 三方）在此注册「需被审批中枢监管」的工具声明。注册表是审批中枢的
 * 单一事实源：gate 拦截时按 `toolId` 查声明，决定要不要过权限门 / 审批门。
 *
 * 未注册的工具 = 不监管（直接放行）。模块 enable 时注册、disable 时注销，
 * 天然配合 ModuleRegistry 的 enable/disable。
 *
 * 并发安全：读写同一把锁，`register` / `unregister` / `get` / `snapshot` 均为同步。
 */
import type { ApprovalToolRegistration, ApprovalToolRegistry } from './types.ts'

/** 工具声明注册表（实现）。 */
export interface ApprovalToolRegistryImpl {
  /** 注册一个工具声明；同 toolId 已存在则覆盖（返回旧声明）。 */
  register(registration: ApprovalToolRegistration): ApprovalToolRegistration | undefined
  /** 注销一个工具声明；不存在则返回 false。 */
  unregister(toolId: string): boolean
  /** 按 toolId 取声明；未注册 = undefined（gate 判为不监管）。 */
  get(toolId: string): ApprovalToolRegistration | undefined
  /** 当前全部声明的只读快照（调试 / 审核卡展示）。 */
  snapshot(): ApprovalToolRegistry
  /** 当前注册的工具数（日志 / 健康检查）。 */
  size(): number
}

export function createApprovalToolRegistry(): ApprovalToolRegistryImpl {
  const registry = new Map<string, ApprovalToolRegistration>()

  return {
    register(registration) {
      const previous = registry.get(registration.toolId)
      registry.set(registration.toolId, registration)
      return previous
    },
    unregister(toolId) {
      return registry.delete(toolId)
    },
    get(toolId) {
      return registry.get(toolId)
    },
    snapshot() {
      return new Map(registry)
    },
    size() {
      return registry.size
    },
  }
}
