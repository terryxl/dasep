/**
 * 统一审批拦截闸门 —— `createApprovalGate`。
 *
 * 一次被监管工具调用的统一拦截点：查工具声明 → 过权限门 → 过审批门 → 裁决。
 * 返回 {@link GateVerdict}，调用方据此决定「放行 / 拒绝 / 挂起等审批」。
 *
 * ## 判定来源（全部复用 dasep-common 纯函数层，不改判定逻辑）
 *
 * - 权限门：工具声明的 `permissions`（骨架期内联；云端 ASSETS 下发后换快照求值，见 TODO）。
 * - 审批门：`decideApproval(policy, subject, args, catalog)` —— L1~L4 四层短路，
 *   五动作 `pass / approve / redact / limit / block`。
 * - 建单：`createApprovalTask`（幂等键 / 脱敏 / 过期 / 审核人 fail-closed），落盘到
 *   `IApprovalTaskStore`（dasep_approval_task 表）。
 *
 * ## 挂起语义（与沙箱权限的回合内 ask 不同）
 *
 * 这里是**业务审批单**：跨天落盘、可撤回 / 可超时取消（「射频消失通道」），
 * 用户裁决通过后由 effect-runner 自动执行（见 channel.ts）。闸门只做「判定 + 建单挂起」，
 * 不阻塞、不真正执行 —— 执行在裁决回调里发生。
 *
 * ## 幂等（一单一次）
 *
 * 建单前先用 `findLive(idempotencyKey)` 查「已批准未消费」的活单：
 * 命中则**复用**（C3d 短路放行，防止模型重发时重复建单 / 重复执行）。
 * 幂等键 = 操作内容 + 归属主体（不含 session/turn）：跨会话同一条业务操作共用一张单。
 */
import {
  decideApproval,
  createApprovalTask,
  buildApprovalIdempotencyKey,
  type ApprovalAction,
  type IApprovalTaskStore,
  type ApprovalSubject,
} from '@dasep-ai/common'
import type { ApprovalToolRegistryImpl } from './tool-registry.ts'
import type { ApprovalGateCall, GateVerdict } from './types.ts'

/** 审批门的五动作 → 闸门裁决（骨架期映射；redact / limit 需执行层支持，暂按 block 处理）。 */
function approvalActionToVerdict(action: ApprovalAction): GateVerdict['kind'] {
  switch (action) {
    case 'pass':
      return 'allow'
    case 'approve':
      return 'approve-required'
    case 'block':
      return 'block'
    case 'redact':
    case 'limit':
      // 骨架期：脱敏 / 限量需在执行层特判，未实现前保守拒绝（fail-closed），后续补。
      return 'block'
    default:
      return 'block'
  }
}

export interface ApprovalGateOptions {
  /** 工具声明注册表。 */
  registry: ApprovalToolRegistryImpl
  /** 审批单存储（dasep_approval_task 表 DAO）。 */
  store: IApprovalTaskStore
}

/** 统一拦截闸门。 */
export interface ApprovalGate {
  /** 拦截一次被监管工具的调用，返回裁决。不抛错：任何异常转 block（fail-closed）。 */
  invoke(call: ApprovalGateCall): Promise<GateVerdict>
}

/** 从调用上下文构造审批 subject（骨架：只支持 operation；skill / connector 后续按需补）。 */
export function subjectOf(call: ApprovalGateCall): ApprovalSubject {
  const parts = call.toolId.split('.')
  if (parts.length < 2) {
    return { kind: 'operation', toolId: call.toolId }
  }
  return { kind: 'operation', toolId: call.toolId }
}

export function createApprovalGate(opts: ApprovalGateOptions): ApprovalGate {
  const { registry, store } = opts

  return {
    async invoke(call) {
      try {
        const reg = registry.get(call.toolId)
        // 未注册 = 不监管，直接放行
        if (reg === undefined) return { kind: 'allow' }

        // ── ① 权限门：未授权拒绝 ──
        const perm = reg.permissions
        if (perm !== undefined) {
          // 从 toolId 末段推断 verb（如 `yonyou-prod.voucher.export` → `export`）
          const verb = call.toolId.split('.').at(-1) ?? ''
          if (perm.allowedVerbs !== undefined && perm.allowedVerbs.length > 0 && !perm.allowedVerbs.includes(verb)) {
            return { kind: 'block', reason: `未授权操作：${call.toolId}（允许 ${perm.allowedVerbs.join('/')}）` }
          }
          // TODO(云端)：maxRisk 需从授权快照求值，骨架期不校验
        }

        // ── ② 审批门：需要人批则建单挂起 ──
        const policy = reg.policy
        if (policy === undefined) {
          // 声明了监管但没策略：fail-closed —— 无策略的监管工具不应放行
          return { kind: 'block', reason: `工具 ${call.toolId} 已声明监管但未配置审批策略` }
        }

        const subject = subjectOf(call)
        const verdict = decideApproval(policy, {
          subject,
          args: call.args,
          catalog: reg.catalog,
        })
        const kind = approvalActionToVerdict(verdict.action)
        if (kind === 'allow') return { kind: 'allow' }
        if (kind === 'block') {
          return { kind: 'block', reason: verdict.matchedRule?.reason ?? '审批策略拦截本次调用' }
        }

        // approve-required：建单挂起
        // 幂等键 = 操作内容 + 归属主体（不含 session/turn）：跨会话同一条操作共用一张单
        const ownerKey = `${call.tenantId ?? 'local'}:${call.userId ?? ''}`
        const idempotencyKey = buildApprovalIdempotencyKey(subject, JSON.stringify(call.args ?? {}), ownerKey)
        // C3d 短路：已批准未消费的活单 → 复用（放行交由执行层，见 channel respond）
        const live = await store.findLive(idempotencyKey)
        if (live !== undefined) {
          return { kind: 'approve-required', task: live }
        }
        const { task } = createApprovalTask({
          subject,
          sessionId: call.sessionId,
          turnId: call.turnId,
          callId: call.callId,
          toolName: call.toolId,
          taskKind: 'operation.invoke',
          risk: call.toolId.split('.').at(-1) === 'delete' ? 'high' : 'medium',
          tenantId: call.tenantId,
          userId: call.userId,
          departmentId: call.departmentId,
          args: call.args,
          rule: verdict.rule,
          matchedRule: verdict.matchedRule,
        })
        const inserted = await store.insert(task)
        const finalTask = inserted.ok ? task : inserted.existing
        return { kind: 'approve-required', task: finalTask }
      } catch (error) {
        // fail-closed：判定/建单异常 → 拒绝，不静默放行
        return { kind: 'block', reason: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}
