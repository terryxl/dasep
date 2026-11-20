/**
 * dasep-business 审批执行器 —— 审批通过后的「**立刻执行**」。
 *
 * 「哪张单该执行 / 执行什么 / 执行完怎么标记」这套判定是**审批模型**，
 * 全部在 `dasep-common/permission-approval/effect-runner.ts`（纯逻辑、可单测、接云端不改）。
 * 本文件只提供两样宿主相关的东西：
 *
 * 1. **执行器**：分两条线
 *    - 契约驱动的真实系统（openapi-forge 已生成工具的视图）→ 走 `callReflectView`，
 *      与页面按钮、对话工具是**同一个**出站调用；
 *    - 演示目录（本地 mock 行）→ `./table-query.ts#updateRow / deleteRow`。
 * 2. **取单据 DAO**：统一审批中枢的 `store`（`getApprovalCenter()?.store`）。
 *
 * ⚠️ 工具侧那条路（C3d 短路，用户重发命中已批活单）在 `approval/dispatch.ts`：两条路靠
 * `consumedAt` 收口，先到先执行、后到跳过，不会重复改数据。
 *
 * @module backend/src/approval-runner
 */

import { runApprovedEffect, type ApprovalEffectResult, type ApprovalWriteIntent } from '@dasep-ai/common'
import { getApprovalCenter } from '@dasep-ai/core'
import { deleteRow, updateRow, findViewOfTable } from './table-query.ts'
import { callReflectView } from './openapi-forge/reflect-catalog.ts'
import { listDeployments } from '@dasep-ai/storage'
import { BusinessSystemStore } from './openapi-forge/schema.ts'
import { getForgeDb } from './openapi-forge/connector.ts'

/** 单元格给人看的形态（`null` 留空，不出现 "null" 字样）。 */
function text(value: unknown): string {
    if (value === null || value === undefined) return ''
    return String(value)
}

/**
 * 这张表背后有没有**已生成工具的真实系统**（有才是能真正改上游的视图）。
 *
 * 判据是「存在部署清单」，不是 `view.source === 'openapi'`：演示目录的视图同样是
 * openapi 形状，用 source 判会把 demo 表错送到真实系统通道。
 */
function forgeSystemOf(table: string): { viewId: string; systemId: string } | undefined {
  const view = findViewOfTable(table)
  if (view === undefined) return undefined
  const dep = listDeployments().find((d) => d.systemId === view.connectorId)
  return dep === undefined ? undefined : { viewId: view.viewId, systemId: dep.systemId }
}

/**
 * 本地执行器：**同一套判定，两条执行线**。
 *
 * 同时作为模块审批注册的 `executeLocal`。
 *
 * ⚠️ 不做授权/审批复判：能走到这里说明单据已经是 `approved`（审批就是那道闸门）。
 */
export async function executeLocal(intent: ApprovalWriteIntent): Promise<string> {
    const forge = forgeSystemOf(intent.table)
    if (forge !== undefined) {
        const db = getForgeDb()
        if (db === null) throw new Error('业务库未就绪，无法执行该契约写操作')
        const args: Record<string, unknown> =
            intent.op === 'create'
                ? { body: intent.body }
                : intent.op === 'update'
                    ? { id: intent.id, body: intent.patch }
                    : { id: intent.id }
        const res = await callReflectView(new BusinessSystemStore(db), {
            viewId: forge.viewId,
            kind: intent.op,
            args,
        })
        if (!res.ok) {
            throw new Error(`上游系统返回失败（HTTP ${res.status}）：${res.error || res.body.slice(0, 200)}`)
        }
        const cn = intent.op === 'create' ? '新建' : intent.op === 'update' ? '修改' : '删除'
        return `已自动执行审批：${intent.table} ${cn}成功${intent.id === '' ? '' : `（id=${intent.id}）`}`
    }
    if (intent.op === 'create') {
        throw new Error('该表不在任何已生成工具的真实系统里，本地没有可执行的实体表，无法自动新建')
    }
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
    const store = getApprovalCenter()?.store
    if (store === undefined) return undefined
    return runApprovedEffect({ taskId, store, execute: executeLocal })
}
