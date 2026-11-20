/**
 * 统一审批中枢 —— 类型与契约（dasep-core / approval）。
 *
 * 目标：把「权限 + MCP 审核 + 审批通道」从桌面 host / 业务模块（overview）抽成
 * **通用审批中枢**。dasep-business 的业务审批，以及任何三方注入模块，都走同一套：
 *
 *  模型要调用某工具（MCP 接口）→ 审批中枢统一拦截
 *    ├─ ① 权限门：查工具声明授权（ASSETS）——未授权拒绝 / 已授权放行
 *    └─ ② 审批门：查审批策略（decideApproval）——需审批则建单挂起（不真正执行）
 *          用户裁决（同意/驳回）→ 同意则 effect-runner 自动执行 / 驳回则拒绝
 *
 * 与本地沙箱权限（dasep-common/sandbox-policy + 桌面的 permission-matrix）**完全独立**：
 * 这里只管「业务授权 + 业务审批」（员工能用哪些资产、哪些动作要人批），
 * 沙箱档位只管「这台机器的操作纪律」（只读档不许写盘）。两者只在执行闸门交汇。
 *
 * 判定 / 建单 / 执行重放复用 dasep-common 的 `permission-approval` 纯函数层；
 * 审批单落盘复用 dasep-storage 的 `createApprovalTaskStore`（跨天 dasep_approval_task 表）。
 */
import type {
  ApprovalCatalogLookup,
  ApprovalPolicyDto,
  ApprovalSubject,
  ApprovalTask,
  ApprovalEffectExecutor,
  AuthorizationEntry,
  ConnectorDescriptor,
  OperationDescriptor,
  ViewDescriptor,
} from '@dasep-ai/common'

/**
 * 工具声明 —— 模块（业务 / 三方）注册一个「需被审批中枢监管」的工具。
 *
 * 注册后，模型对 `toolId` 的任何调用都会先过审批中枢的权限门 + 审批门。
 * 未注册的工具默认放行（不监管）。
 */
export interface ApprovalToolRegistration {
  /** 物理工具名（MCP 工具 / 业务表工具），如 `yonyou-prod.voucher.export`。 */
  readonly toolId: string
  /** 审批策略（内联下发；与策略库引用二选一）。判定用 decideApproval。 */
  readonly policy?: ApprovalPolicyDto
  /** 审批策略库引用（后续云端策略库下发；未接云端前用内联 policy）。 */
  readonly policyRef?: string
  /**
   * 目录反查（审批判定 L4 的 verb / risk 来源，以及权限门的 verb/risk 校验）。
   * 由模块从自己的 OPERATIONS 目录构建；缺省则审批判定退到 defaultAction。
   */
  readonly catalog?: ApprovalCatalogLookup
  /**
   * 权限门：该工具允许的 verb / 风险上限。
   * 骨架期先由声明内联（`readonly allowedVerbs?: readonly string[]`），
   * 云端 ASSETS 下发后改为从授权快照求值（见 `gate.ts` 的 permission 段 TODO）。
   */
  readonly permissions?: {
    readonly allowedVerbs?: readonly string[]
    readonly maxRisk?: 'low' | 'medium' | 'high'
  }
  /**
   * 业务判定所需的完整数据（B 方案：业务自建精化，gate 做通用判定）。
   * 供业务执行层（同进程）从中枢取数注入判定，避免各模块各自持有一份目录。
   * `gate.invoke` 只用 `policy` + `catalog`；`assets` / `operations` / `connectors` / `views`
   * 由业务执行层自取（如桌面 mock-connector 的 judgeTableWrite）。
   */
  readonly assets?: readonly AuthorizationEntry[]
  readonly operations?: readonly OperationDescriptor[]
  readonly connectors?: readonly ConnectorDescriptor[]
  readonly views?: readonly ViewDescriptor[]
}

/** 工具声明注册表（toolId → 声明）。 */
export type ApprovalToolRegistry = ReadonlyMap<string, ApprovalToolRegistration>

/**
 * 一次被监管工具调用的上下文（审批中枢拦截入参）。
 * 由调用方（聊天回合的工具调度 / 模块后端）构造后交给 `gate.invoke`。
 */
export interface ApprovalGateCall {
  /** 被调物理工具名。 */
  readonly toolId: string
  /** 本次调用入参（L3 参数级 / L4 敏感字段 / 建单 args 摘要要用）。 */
  readonly args?: unknown
  /** 会话 id（跨天恢复定位「回到哪个会话」）。 */
  readonly sessionId: string
  /** 回合 id（跨天恢复定位「停在哪」）。 */
  readonly turnId?: string
  /** 锚定 ToolCard（callId 透传）。 */
  readonly callId?: string
  /** 发起人 / 部门（快照注入；无登录态 = 空串兜底）。 */
  readonly userId?: string
  readonly departmentId?: string
  /** 租户（商户）id；缺省 `'local'`。 */
  readonly tenantId?: string
}

/** 审批中枢对一次调用的裁决。 */
export type GateVerdict =
  /** 直接放行（未注册 / 权限与审批都通过）。 */
  | { readonly kind: 'allow' }
  /** 直接拒绝（权限门未授权 或 审批门 block）。 */
  | { readonly kind: 'block'; readonly reason: string }
  /** 需人审批：已建单挂起，等待用户裁决；通过前不真正执行。 */
  | { readonly kind: 'approve-required'; readonly task: ApprovalTask }

/** 审批通道方法表 args / result（挂到 registerModuleChannel 的信封 payload）。 */
export interface ApprovalChannelPayloads {
  /** ticket/create —— 显式发起一张审批单（模块主动走审批的场景）。 */
  create: { subject: ApprovalSubject; toolId: string; args?: unknown; sessionId: string; turnId?: string; callId?: string; userId?: string; departmentId?: string; /** 租户/商户 id（进幂等键的归属主体，缺省 'local'） */ merchantId?: string; reason?: string }
  /** ticket/respond —— 用户裁决：同意 / 驳回（同意 → effect-runner 自动执行）。 */
  respond: { taskId: string; approve: boolean; by?: string; comment?: string }
  /** ticket/revoke —— 撤回一张 pending 单（发起人取消，「射频消失通道」之一）。 */
  revoke: { taskId: string; by?: string }
  /** ticket/query —— 查询单据（会话维度 / 全部 pending）。 */
  query: { sessionId?: string }
  /** ticket/expire —— 手动触发超时扫描（pending 且超时 → expired）。 */
  expire: { sessionId?: string }
}
