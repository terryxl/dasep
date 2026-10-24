/**
 * 模块审批能力契约 —— 「每个业务 / 三方模块注入自己的一套审批能力」的通用信封。
 *
 * 核心思想（与 dasep-core/approval 的 `module-approval.ts` 配套）：
 *   每个模块（全域数映 / 未来的知识库 / 三方注入模块）自己注入
 *     - 权限体系 + 可调用的工具 MCP（toolIds 声明）；
 *     - **自己的审核接收通道**（Host 把「需要审核的数据」自动派发到这里，即 `dispatch`）；
 *     - **自己的结果通知通道**（审核结果经 `notify` 下行推送回 Host）。
 *   Host（dasep-desktop）只做**通用转发**：拦截到被监管工具调用 → 按 toolId 定位模块 →
 *   把待审数据派发到该模块的 `dispatch` → 收到模块 `notify` 的结果后回调模型 / 执行。
 *   Host **不具体认识任何业务**。
 *
 * 与「本地沙箱权限」（dasep-common/sandbox-policy + permission-matrix）**完全独立**：
 * 这里只管「业务授权 + 业务审核」；本地沙箱（操作本地系统 / 网络查询）是另一条已实现的轴，不掺合。
 *
 * 只放**契约**（类型），实现与装配在 dasep-core/approval 与各模块 backend。
 */

import type { ApprovalSubject } from './approval-task.types.ts'

/**
 * Host → 模块：待审数据派发（通用信封）。
 *
 * 模块的 `dispatch(input)` 是它的**审核接收通道** —— Host 把「模型要执行的一次被监管工具
 * 调用 + 判定所需数据」原样送达这里，由模块自己决定：放行 / 拒绝 / 建单挂起待人工审核。
 */
export interface ApprovalDispatchInput {
  /** 所属模块 id（如 `dasep.business`）。 */
  moduleId: string
  /** 被调物理工具名（MCP 工具 / 业务表工具），如 `yonyou-prod.voucher.export`。 */
  toolId: string
  /** 被审对象（`ApprovalSubject`）。 */
  subject: ApprovalSubject
  /** 本次调用入参（建单 args / 判定用）。 */
  args?: unknown
  /** 会话 id（跨天恢复定位「回到哪个会话」）。 */
  sessionId: string
  /** 回合 id。 */
  turnId?: string
  /** 锚定 ToolCard（callId 透传）。 */
  callId?: string
  /** 发起人 / 部门 / 租户（快照注入；无登录态 = 空串 / `'local'` 兜底）。 */
  userId?: string
  departmentId?: string
  tenantId?: string
  /** 发起理由（模块主动审批场景）。 */
  reason?: string
  /** 变更前后差异（审批人据此看「会改成什么」，不必猜 patch）。 */
  diff?: unknown
}

/** 派发结果 —— 模块审核接收后返回给 Host 的裁决。 */
export interface ApprovalDispatchResult {
  ok: boolean
  /** 裁决：放行 / 需人工审批（已建单挂起）/ 拒绝。 */
  verdict: 'allow' | 'approve-required' | 'block'
  /** 拒绝 / 挂起原因（`verdict === 'block'` 时给用户看的文案）。 */
  reason?: string
  /** 建单后的统一审批单 id（`verdict === 'approve-required'` 时回传）。 */
  taskId?: string
  /** 人读单号（如 `AP-20261022-0007`）。 */
  ticketCode?: string
}

/**
 * 模块 → Host：审核结果下行通知（结果通知通道）。
 *
 * 模块审核（用户裁决 / 超时 / 撤回）后调用注册时的 `notify`，把结果推送回 Host；
 * Host 挂的结果接收点收到后回调模型 / 执行。这是「审核结果由他的模块下发回来」的承载物。
 */
export interface ApprovalResultNotice {
  /** 所属模块 id。 */
  moduleId: string
  /** 审批单 id（与派发时回传的 `taskId` 对齐）。 */
  taskId: string
  /** 人读单号（如 `AP-20261022-0007`）。 */
  ticketCode?: string
  /** 终态：approved（同意，可执行）/ rejected / expired / revoked。 */
  status: 'approved' | 'rejected' | 'expired' | 'revoked'
  /** 裁决人（`approved` / `rejected` 时存在）。 */
  by?: string
  /** 审核意见。 */
  comment?: string
  /** 裁决时刻（ISO 8601）。 */
  at: string
  /** 同意后的执行结果（模块执行体返回；供 Host 展示「批了 + 改成了什么」）。 */
  effect?: unknown
}
