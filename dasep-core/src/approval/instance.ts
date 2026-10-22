/**
 * 审批中枢单例访问 —— `setApprovalCenter` / `getApprovalCenter`（dasep-core / approval）。
 *
 * 为什么需要全局访问点：`createApprovalCenter` 是**工厂**（host 装配持有实例），而
 * 业务模块 / 三方模块（与 host 同 DSH 进程）需要把「要监管的工具声明」注册进**同一个**
 * 中枢的 registry，以及走同一个 gate —— 它们不该各自再建一个中枢（会重复 store / 通道）。
 *
 * 约定：
 * - **装配方**（host，如 `dasep-desktop/host/dasep-approval-store.ts`）在 apply 成功后
 *   `setApprovalCenter(center)`，卸载时 `setApprovalCenter(null)`；
 * - **消费方**（业务 / 三方模块 backend，DSH 同进程）惰性 `getApprovalCenter()`，
 *   未就绪返回 null —— 调用方据此 fail-closed（不静默绕过审批）。
 *
 * 单进程单实例：一个应用只装配一次审批中枢（channel `dasep.approval`）。
 */
import type { ApprovalCenter } from './center.ts'

/** 进程级审批中枢单例（未装配 = null）。 */
let approvalCenter: ApprovalCenter | null = null

/** 设置审批中枢单例（装配方调用；传 null = 卸载）。 */
export function setApprovalCenter(center: ApprovalCenter | null): void {
  approvalCenter = center
}

/** 取审批中枢单例（未装配返回 null；消费方惰性处理，不抛）。 */
export function getApprovalCenter(): ApprovalCenter | null {
  return approvalCenter
}
