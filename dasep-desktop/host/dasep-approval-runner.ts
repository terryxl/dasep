/**
 * dasep-approval-runner —— 审批通过后的「**立刻执行**」（宿主侧薄装配）。
 *
 * ## 为什么这么薄
 *
 * 「哪张单该执行 / 执行什么 / 执行完怎么标记」这套判定是**审批模型**，
 * 全部在 `dasep-common/permission-approval/effect-runner.ts`（纯逻辑、可单测、接云端不改）。
 * 本文件只提供两样宿主相关的东西：
 *
 * 1. **执行器**：本地改数据（`data/table-query.ts#updateRow / deleteRow`）——
 *    接云端时只换这一个函数的实现（调上游接口），runnder 逻辑不动；
 * 2. **取单据 DAO**：DSH 进程内的 `dasep-approval-store` 单例。
 *
 * ## 谁调用
 *
 * `host/dasep-tools.ts` —— `approval/ticket-respond` 裁决成功后**同一次请求内**串行调用，
 * 把执行结果并入响应。这样前端点「通过」就能同时看到「批了」和「改成了什么」，
 * 用户不需要再发一次指令。
 *
 * ⚠️ 工具侧那条路（C3d 短路，用户重发命中已批活单）**仍然保留**：两条路靠
 * `consumedAt` 收口，先到先执行、后到跳过，不会重复改数据。
 *
 * @module host/dasep-approval-runner
 */

import { runApprovedEffect } from 'dasep-common'
import type { ApprovalEffectResult, ApprovalWriteIntent } from 'dasep-common'
import { deleteRow, updateRow } from '../data/table-query.ts'
import { getApprovalTaskStore } from './dasep-approval-store.ts'

/** 单元格给人看的形态（`null` 留空，不出现 "null" 字样）。 */
function text(value: unknown): string {
    if (value === null || value === undefined) return ''
    return String(value)
}

/**
 * 本地执行器：改内存副本（mock 阶段的数据真源）。
 *
 * 同时作为审批中枢 `createApprovalCenter` 的 `execute`（本地实现）；接云端只换这一个。
 *
 * ⚠️ 不做授权/审批复判：能走到这里说明单据已经是 `approved`（审批就是那道闸门）。
 * 再做一次判定反而会出问题 —— 策略若在审批期间变严，会把「人已经批了」的单卡死。
 */
export async function executeLocal(intent: ApprovalWriteIntent): Promise<string> {
    if (intent.op === 'update') {
        const result = updateRow(intent.table, intent.id, intent.patch)
        const lines = result.changed.map((c) => `${c.label} ${text(c.before)} → ${text(c.after)}`)
        return `已自动执行审批：${result.title}（id=${result.id}）${lines.join('；')}`
    }
    const result = deleteRow(intent.table, intent.id)
    return `已自动执行审批：${result.title}（id=${result.id}）整行已删除`
}

/**
 * 裁决通过后调用：执行该单据并标记消费。
 *
 * @returns 审批存储未就绪时 `undefined`（调用方据此跳过，不影响裁决本身）。
 */
export async function executeApprovedTicket(taskId: string): Promise<ApprovalEffectResult | undefined> {
    const store = getApprovalTaskStore()
    if (store === null) return undefined
    return runApprovedEffect({ taskId, store, execute: executeLocal })
}
