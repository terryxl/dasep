/**
 * 模块审核 channel 方法表 —— `businessApprovalChannelMethods()`（dasep-business / backend / approval）。
 *
 * channel 名 `BUSINESS_APPROVAL_CHANNEL = 'dasep.business.approval'`，挂到 ctx（经 registerModuleChannel）。
 * 逻辑照 dasep-core `approval/channel.ts`（pending 校验 + revision 乐观锁 + 批后 effect-runner 自动执行），
 * 差异：store / execute **惰性取用**（`getApprovalCenter()?.store` / `../approval-runner.ts#executeLocal`），
 * 未就绪抛 `[approval_unavailable]`（fail-closed）；且每次终态裁决后调
 * `getModuleApprovalRegistry()?.publishResult(notice)` 把结果下行推回 Host（模块结果通知通道）。
 *
 * 方法：
 * - `ticket/respond`：同意 → runApprovedEffect 自动执行 + publishResult(approved)；驳回 → publishResult(rejected)。
 * - `ticket/revoke`：pending → rejected(发起人撤回) + publishResult(revoked)。
 * - `ticket/delete`：彻底删除一张单的记录（审批中心行尾红色按钮 + 二次确认）；不 publish，
 *   因为删掉的不是"裁决"，没有可下行的终态 —— 前端调完自己重拉列表。
 * - `ticket/query` ：listPending / listBySession。
 * - `ticket/expire` ：惰性过期扫描 → 对 expired 单据 publishResult(expired)。
 */

import { matchesApprover, runApprovedEffect, type ApprovalTask, type IApprovalTaskStore } from '@dasep-ai/common'
import { getApprovalCenter, getModuleApprovalRegistry, type ModuleRpcMethods } from '@dasep-ai/core'
import { currentApprovalScope } from '../business-approval-data.ts'
import { executeLocal } from '../approval-runner.ts'

/** 模块审核 channel 名（前端 `createDshRpc().call('dasep.business.approval/ticket/…')`）。 */
export const BUSINESS_APPROVAL_CHANNEL = 'dasep.business.approval' as const

/** 模块 id（结果通知 `moduleId` 与注册时一致）。 */
const MODULE_ID = 'dasep.business'

/** 惰性取审批单存储；未就绪抛 `[approval_unavailable]`（fail-closed）。 */
function requireStore(): IApprovalTaskStore {
    const store = getApprovalCenter()?.store
    if (store === undefined) {
        throw new Error('[approval_unavailable] 审批存储未就绪（审批中枢未装配），本次操作已拒绝（fail-closed）。')
    }
    return store
}

/**
 * 「待我审批」过滤：旧单没有 `approver` 字段 ⇒ 不隐藏（兼容）；
 * 有字段但解析不到当前主体 ⇒ 不给我看（fail-closed，避免替人裁决）。
 */
function filterMine(tickets: readonly ApprovalTask[]): readonly ApprovalTask[] {
    const me = currentApprovalScope()
    if (me === undefined) return tickets
    return tickets.filter((t) => t.approver === undefined || matchesApprover(t.approver.resolved, me))
}

/** 终态结果下行推回 Host（无注册监听器时 no-op）。 */
function publish(notice: {
    taskId: string
    ticketCode?: string
    status: 'approved' | 'rejected' | 'expired' | 'revoked'
    by?: string
    comment?: string
    at: string
    effect?: unknown
}): void {
    getModuleApprovalRegistry()?.publishResult({ moduleId: MODULE_ID, ...notice })
}

export function businessApprovalChannelMethods(): ModuleRpcMethods {
    return {
        // 用户裁决：同意 / 驳回；同意 → effect-runner 自动执行；终态 → publishResult
        'ticket/respond': async (args) => {
            const a = (args ?? {}) as Record<string, unknown>
            const taskId = String(a.taskId ?? '').trim()
            const approve = a.approve === true
            if (taskId === '') return { ok: false, error: '缺少 taskId' }
            const store = requireStore()
            const task = await store.get(taskId)
            if (task === undefined) return { ok: false, error: '审核单不存在（可能已被清理）' }
            if (task.status !== 'pending') {
                return { ok: false, status: task.status, error: `该单已是「${task.status}」状态，无需再次处理` }
            }
            // P1-4：只能裁决「自己是审核人」的单。旧单没有 approver 字段 ⇒ 放行（兼容）；
            // 有字段但解析为空 / 解析不到我 ⇒ 拒绝（否则等于替人越权）。
            const me = currentApprovalScope()
            if (me !== undefined && task.approver !== undefined && !matchesApprover(task.approver.resolved, me)) {
                return { ok: false, error: '这张单的审核人不是你，不能裁决' }
            }
            const by = typeof a.by === 'string' && a.by !== '' ? a.by : 'local'
            const comment = typeof a.comment === 'string' ? a.comment : undefined
            const status = approve ? 'approved' : 'rejected'
            const at = new Date().toISOString()
            const ok = await store.updateStatus(
                taskId,
                {
                    status,
                    decision: {
                        by,
                        at,
                        outcome: (approve ? 'approved' : 'rejected') as 'approved' | 'rejected',
                        source: 'local',
                        ...(comment !== undefined && comment !== '' ? { comment } : {}),
                    },
                    decisionSource: 'local',
                },
                task.revision,
            )
            if (!ok) return { ok: false, status: task.status, error: '单据已被其他人处理，请刷新' }

            if (approve) {
                const effect = await runApprovedEffect({ taskId, store, execute: executeLocal })
                publish({ taskId, ticketCode: task.ticketCode, status: 'approved', by, comment, at, effect })
                return { ok: true, status: 'approved', effect }
            }
            publish({ taskId, ticketCode: task.ticketCode, status: 'rejected', by, comment, at })
            return { ok: true, status: 'rejected' }
        },

        // 撤回一张 pending 单（发起人取消）
        'ticket/revoke': async (args) => {
            const a = (args ?? {}) as Record<string, unknown>
            const taskId = String(a.taskId ?? '').trim()
            if (taskId === '') return { ok: false, error: '缺少 taskId' }
            const store = requireStore()
            const task = await store.get(taskId)
            if (task === undefined) return { ok: false, error: '审核单不存在（可能已被清理）' }
            if (task.status !== 'pending') {
                return { ok: false, status: task.status, error: `该单已是「${task.status}」状态，无法撤回` }
            }
            const by = typeof a.by === 'string' && a.by !== '' ? a.by : 'local'
            const at = new Date().toISOString()
            const ok = await store.updateStatus(
                taskId,
                {
                    status: 'rejected',
                    decision: { by, at, outcome: 'rejected', source: 'local', comment: '发起人撤回' },
                    decisionSource: 'local',
                },
                task.revision,
            )
            if (!ok) return { ok: false, status: task.status, error: '单据状态已变化，请刷新' }
            publish({ taskId, ticketCode: task.ticketCode, status: 'revoked', by, at })
            return { ok: true, status: 'revoked' }
        },

        // 彻底删除一张审核单记录（只删单，不碰业务数据；已执行的动作不会回退）
        'ticket/delete': async (args) => {
            const a = (args ?? {}) as Record<string, unknown>
            const taskId = String(a.taskId ?? '').trim()
            if (taskId === '') return { ok: false, error: '缺少 taskId' }
            const store = requireStore()
            const removed = await store.remove(taskId)
            if (!removed) return { ok: false, error: '审核单不存在（可能已被删除）' }
            return { ok: true }
        },

        // 查询单据（会话维度 / 全部 pending）
        'ticket/query': async (args) => {
            const a = (args ?? {}) as Record<string, unknown>
            const store = requireStore()
            const sessionId = String(a.sessionId ?? '').trim()
            const tickets = sessionId === '' ? filterMine(await store.listPending()) : await store.listBySession(sessionId)
            return { tickets }
        },

        // 手动触发超时扫描（读时惰性置过期；对 expired 单据 publishResult）
        'ticket/expire': async (args) => {
            const a = (args ?? {}) as Record<string, unknown>
            const store = requireStore()
            const sessionId = String(a.sessionId ?? '').trim()
            const tickets = sessionId === '' ? await store.listPending() : await store.listBySession(sessionId)
            const expired = tickets.filter((t) => t.status === 'expired')
            for (const t of expired) {
                publish({ taskId: t.taskId, ticketCode: t.ticketCode, status: 'expired', at: new Date().toISOString() })
            }
            return { ok: true, expired: expired.length, pending: tickets.filter((t) => t.status === 'pending').length }
        },
    }
}

