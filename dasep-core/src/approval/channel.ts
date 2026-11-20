/**
 * 审批通道方法表 —— `createApprovalChannelMethods`。
 *
 * 对外暴露统一审批 channel（沿用 registerModuleChannel 模式），方法表键形如
 * `<namespace>/<method>`，前端 `createDshRpc().call('<channel>/<namespace>/<method>', { args })`。
 * 建议挂到 channel `dasep.approval`（业务审批 / 三方模块共用，替代桌面 host 的审批单处理）。
 *
 * 方法：
 * - `ticket/create`    显式发起审批单（模块主动走审批的场景；幂等，一单一次）。
 * - `ticket/respond`   用户裁决：同意 / 驳回。**同意 → effect-runner 自动执行**（用户不用再发指令）。
 * - `ticket/revoke`    撤回一张 pending 单（发起人取消，「射频消失通道」之一）。
 * - `ticket/query`     查询单据（会话维度 / 全部 pending）。
 * - `ticket/expire`    手动触发超时扫描（pending 且超时 → expired；读时惰性置过期）。
 *
 * ## 复用
 * - 判定 / 建单：dasep-common `createApprovalTask` / `buildApprovalIdempotencyKey`。
 * - 收到后执行：dasep-common `effect-runner.runApprovedEffect`（纯逻辑，执行器宿主注入）。
 * - 落盘：`IApprovalTaskStore`（dasep_approval_task 表）。
 *
 * ## 不变量（与桌面既有审批单流程一致）
 * - 只允许裁决 `pending`；`updateStatus` 带 revision 乐观锁（并发裁决只胜一次）。
 * - 先执行、后消费（`markConsumed`），执行失败仍可重试；极端窗口由业务写操作幂等兜底。
 */
import {
  createApprovalTask,
  buildApprovalIdempotencyKey,
  runApprovedEffect,
  type ApprovalEffectExecutor,
  type IApprovalTaskStore,
} from '@dasep-ai/common'
import type { ApprovalToolRegistryImpl } from './tool-registry.ts'
import type { ApprovalChannelPayloads } from './types.ts'

export interface ApprovalChannelDeps {
  /** 审批单存储。 */
  store: IApprovalTaskStore
  /** 工具声明注册表（create 时取声明里的 policy 判 requester 是否允许显式发起）。 */
  registry?: ApprovalToolRegistryImpl
  /** 收到「同意」后自动执行的执行器（本地改数据 / 云端调接口；由宿主注入）。 */
  execute: ApprovalEffectExecutor
  /** 日志 scope（默认 `dasep-approval`）。 */
  scope?: string
}

/** 审批通道方法表（key = `<namespace>/<method>`）。 */
export type ApprovalChannelMethods = Record<
  string,
  (args: Record<string, unknown>) => Promise<unknown>
>

/** 发起审批单（幂等：同一操作 + 同一归属主体已存在 → 复用单号）。 */
async function openTicket(deps: ApprovalChannelDeps, args: ApprovalChannelPayloads['create']): Promise<{ ok: boolean; task?: import('@dasep-ai/common').ApprovalTask; existing?: boolean; error?: string }> {
  const { store } = deps
  const subject = args.subject
  if (subject === undefined || typeof subject !== 'object') {
    return { ok: false, error: '缺少 subject' }
  }
  const toolId = args.toolId ?? ''
  if (toolId === '') return { ok: false, error: '缺少 toolId' }
  const sessionId = args.sessionId ?? ''
  if (sessionId === '') return { ok: false, error: '缺少 sessionId' }

  // 幂等键 = 操作内容 + 归属主体（不含 session/turn）：跨会话同一条操作共用一张单
  const ownerKey = `${args.merchantId ?? 'local'}:${args.userId ?? ''}`
  const idempotencyKey = buildApprovalIdempotencyKey(subject, JSON.stringify(args.args ?? {}), ownerKey)
  const live = await store.findLive(idempotencyKey)
  if (live !== undefined) return { ok: true, task: live, existing: true }

  const { task } = createApprovalTask({
    subject,
    sessionId,
    turnId: args.turnId,
    callId: args.callId,
    toolName: toolId,
    taskKind: 'operation.invoke',
    risk: toolId.split('.').at(-1) === 'delete' ? 'high' : 'medium',
    userId: args.userId,
    departmentId: args.departmentId,
    args: args.args,
    ...(args.reason !== undefined ? { business: { type: 'manual', title: args.reason } } : {}),
  })
  const inserted = await store.insert(task)
  if (inserted.ok) return { ok: true, task }
  return { ok: true, task: inserted.existing, existing: true }
}

export function createApprovalChannelMethods(deps: ApprovalChannelDeps): ApprovalChannelMethods {
  const { store, execute } = deps

  return {
    // 显式发起审批单
    'ticket/create': async (args) => openTicket(deps, {
      subject: (args as Record<string, unknown>).subject as ApprovalChannelPayloads['create']['subject'],
      toolId: String((args as Record<string, unknown>).toolId ?? ''),
      args: (args as Record<string, unknown>).args,
      sessionId: String((args as Record<string, unknown>).sessionId ?? ''),
      turnId: (args as Record<string, unknown>).turnId as string | undefined,
      callId: (args as Record<string, unknown>).callId as string | undefined,
      userId: (args as Record<string, unknown>).userId as string | undefined,
      departmentId: (args as Record<string, unknown>).departmentId as string | undefined,
      merchantId: (args as Record<string, unknown>).merchantId as string | undefined,
      reason: (args as Record<string, unknown>).reason as string | undefined,
    }),

    // 用户裁决：同意 / 驳回；同意 → effect-runner 自动执行
    'ticket/respond': async (args) => {
      const taskId = String((args as Record<string, unknown>).taskId ?? '').trim()
      const approve = (args as Record<string, unknown>).approve === true
      if (taskId === '') return { ok: false, error: '缺少 taskId' }
      const task = await store.get(taskId)
      if (task === undefined) return { ok: false, error: '审核单不存在（可能已被清理）' }
      if (task.status !== 'pending') {
        return { ok: false, status: task.status, error: `该单已是「${task.status}」状态，无需再次处理` }
      }
      const by = typeof (args as Record<string, unknown>).by === 'string' && (args as Record<string, unknown>).by !== '' ? (args as Record<string, unknown>).by as string : 'local'
      const comment = typeof (args as Record<string, unknown>).comment === 'string' ? (args as Record<string, unknown>).comment as string : undefined
      const status = approve ? 'approved' : 'rejected'
      const decision = {
        by,
        at: new Date().toISOString(),
        outcome: (approve ? 'approved' : 'rejected') as 'approved' | 'rejected',
        source: 'local',
        ...(comment !== undefined && comment !== '' ? { comment } : {}),
      }
      const ok = await store.updateStatus(taskId, { status, decision, decisionSource: 'local' }, task.revision)
      if (!ok) return { ok: false, status: task.status, error: '单据已被其他人处理，请刷新' }
      // 同意 → 自动执行（effect-runner）；结果并回响应
      if (approve) {
        const effect = await runApprovedEffect({ taskId, store, execute })
        return { ok: true, status: 'approved', effect }
      }
      return { ok: true, status: 'rejected' }
    },

    // 撤回一张 pending 单（发起人取消）
    'ticket/revoke': async (args) => {
      const taskId = String((args as Record<string, unknown>).taskId ?? '').trim()
      if (taskId === '') return { ok: false, error: '缺少 taskId' }
      const task = await store.get(taskId)
      if (task === undefined) return { ok: false, error: '审核单不存在（可能已被清理）' }
      if (task.status !== 'pending') {
        return { ok: false, status: task.status, error: `该单已是「${task.status}」状态，无法撤回` }
      }
      const by = typeof (args as Record<string, unknown>).by === 'string' && (args as Record<string, unknown>).by !== '' ? (args as Record<string, unknown>).by as string : 'local'
      const ok = await store.updateStatus(taskId, {
        status: 'rejected',
        decision: { by, at: new Date().toISOString(), outcome: 'rejected', source: 'local', comment: '发起人撤回' },
        decisionSource: 'local',
      }, task.revision)
      return ok ? { ok: true, status: 'rejected' } : { ok: false, status: task.status, error: '单据状态已变化，请刷新' }
    },

    // 查询单据（会话维度 / 全部 pending）
    'ticket/query': async (args) => {
      const sessionId = String((args as Record<string, unknown>).sessionId ?? '').trim()
      const tickets = sessionId === '' ? await store.listPending() : await store.listBySession(sessionId)
      return { tickets }
    },

    // 手动触发超时扫描（读时惰性置过期；pending 超时 → expired）
    'ticket/expire': async (args) => {
      const sessionId = String((args as Record<string, unknown>).sessionId ?? '').trim()
      const tickets = sessionId === '' ? await store.listPending() : await store.listBySession(sessionId)
      const expired = tickets.filter((t) => t.status === 'expired').length
      return { ok: true, expired, pending: tickets.filter((t) => t.status === 'pending').length }
    },
  }
}
