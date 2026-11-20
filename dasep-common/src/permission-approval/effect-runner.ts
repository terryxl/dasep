/**
 * 审批通过后的**自动执行**（effect runner）—— 纯逻辑，执行器由宿主注入。
 *
 * ## 为什么在 common 而不是宿主
 *
 * 「单据批准之后要做什么」是**审批模型的一部分**（§6.5 的 C 段：裁决 → 恢复执行），
 * 不是某个宿主的实现细节。本地桌面版的执行器是「改 mock/本地数据」，接云端后是
 * 「调上游接口」—— 差别只在注入的 `ApprovalEffectExecutor`，而「哪张单该执行、
 * 执行什么、执行完怎么标记」这套判定**一个字都不用改**。
 *
 * ## 与「C3d 短路」的关系（两条路，不冲突）
 *
 * - **本模块（主路）**：审批通过 → 立刻执行，用户**不需要**再发一次指令。
 * - **C3d 短路（兜底）**：若本模块因故没跑（进程崩 / 旧版本单据），用户重发同一指令时，
 *   工具侧的 `findLive` 命中「已批准未消费」的活单 → `markConsumed` → 执行一次。
 *
 * 两条路都靠 `consumedAt` 这个一次性标记收口，故**不会重复执行**。
 *
 * ## 顺序：先执行、后消费（有意为之）
 *
 * 反过来（先消费后执行）会把「执行失败」变成死路：单据已消费、数据没改、重发也救不回来。
 * 现在的顺序下失败重试仍然可能（单据还是 approved 且未消费）。
 * 代价是极端窗口（执行成功但消费失败）里可能重复执行 —— 业务侧写操作天然幂等
 * （`update` 同值再改无变化；`delete` 第二次会明确报 `row_not_found`，不是静默重复删）。
 *
 * ## 不可自动执行的情形（必须如实告诉审批人，不能假装成功）
 *
 * - 单据不是写操作（`toolName` 末段不是 `update` / `delete`）⇒ 那是「导出 / 提交」类，
 *   需要在原系统重放，本地无从执行；
 * - 单据没有完整入参（`ApprovalTask.args` 缺）⇒ 旧版本建的单 / 入参含凭据未存。
 *
 * @module dasep-common/permission-approval/effect-runner
 */

import type { ApprovalTask } from './approval-task.types.ts'
import type { IApprovalTaskStore } from '../types/approval-task-store.types.ts'

/** 可自动重放的写操作意图（从 `ApprovalTask.toolName` + `ApprovalTask.args` 还原）。 */
export interface ApprovalWriteIntent {
    /** 业务表坐标（`<connectorId>.<entity>`，即 `<mcp table>` / `toolId` 去掉能力段）。 */
    readonly table: string
    /**
     * 写操作类型。
     *
     * `create` 是 2026-11-19 补上的：页面「新增」按钮和对话里发「新建一条」都要走同一审批，
     * 批完得有人真的把这条建出来 —— 没有 `create` 就只能回「请人工处理」。
     */
    readonly op: 'create' | 'update' | 'delete'
    /** 主键值（`create` 没有主键 ⇒ 空串）。 */
    readonly id: string
    /** `update` 的字段补丁（`delete` 无）。 */
    readonly patch?: unknown
    /** `create` 的行内容（新建要提交的 body；`update` / `delete` 无）。 */
    readonly body?: unknown
    /** 发起时给的理由（进日志，不再参与执行）。 */
    readonly reason?: string
}

/**
 * 宿主注入的执行器：真正去改数据，返回**一句人读结果**（会展示给审批人）。
 *
 * 抛错 = 执行失败（runner 会把错误转成结果文案，不向上抛）。
 */
export type ApprovalEffectExecutor = (intent: ApprovalWriteIntent) => Promise<string>

/** 自动执行的结果（可直接序列化给前端展示）。 */
export interface ApprovalEffectResult {
    /** 是否真的执行了写操作。 */
    readonly executed: boolean
    /** 整体是否正常（`executed=false` 也可能是正常情况，如「已执行过」「单据被驳回」）。 */
    readonly ok: boolean
    /** 人读结果：成功 = 改了什么；失败 = 为什么没执行。 */
    readonly message: string
    readonly table?: string
    readonly op?: 'create' | 'update' | 'delete'
    readonly id?: string
}

/** 能自动重放的写类能力。 */
const WRITE_CAPABILITIES: readonly string[] = ['create', 'update', 'delete']

/**
 * `toolName` → `{ table, op }`。
 *
 * 两种工具名形态（同一套能力段，两种分隔符）：
 * - 旧 / 业务声明：`<connectorId>.<entity>.<capability>`，如 `yonyou-prod.subject-balance.update`；
 * - 真实契约（openapi-forge 部署生成）：`<systemId>_<resource>_<capability>`
 *   （能力 id 由 `capabilityIdOf()` 生成，2019-11 起物理名即 `<能力id>_<能力>`），
 *   如 `openapi_oas-sys-x_api_archive_company_delete_delete`。
 *   这类名字只有**一个**能力段（末段），前面全是表坐标 ⇒ 换 `_` 或 `.` 都能切。
 *
 * ⚠️ 只认写类：`list` / `export` / `get` 不是「挂起后要执行」的东西。
 */
export function parseWriteToolName(toolName: string): { table: string; op: 'create' | 'update' | 'delete' } | undefined {
    const name = (toolName ?? '').trim()
    if (name === '') return undefined
    const parts = name.split('.')
    if (parts.length >= 2 && WRITE_CAPABILITIES.includes(parts[parts.length - 1])) {
        const table = parts.slice(0, -1).join('.')
        return table === '' ? undefined : { table, op: parts[parts.length - 1] as 'create' | 'update' | 'delete' }
    }
    // 末段带 `_` 分隔（物理工具名）：只剥一个能力段，剩下的整体当表坐标
    const under = /([^]*)([_])(create|update|delete)$/.exec(name)
    if (under !== null) {
        const table = under[1]
        return table === '' ? undefined : { table, op: under[3] as 'create' | 'update' | 'delete' }
    }
    return undefined
}

/**
 * 从单据还原执行意图。
 *
 * 入参取 `ApprovalTask.args`（完整、未截断）—— **不是** `argsSummary`（500 字截断，解析不出来）。
 * 缺 `args` / 缺主键 / `update` 缺 patch ⇒ `undefined`（调用方如实回报「无法自动执行」）。
 */
export function writeIntentOf(task: ApprovalTask): ApprovalWriteIntent | undefined {
    const parsed = parseWriteToolName(task.toolName)
    if (parsed === undefined) return undefined
    const args = task.args
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
    const record = args as Record<string, unknown>
    const id = record.id === undefined || record.id === null ? '' : String(record.id).trim()
    // `create` 没有主键（新建时 id 由目标系统分配），`update` / `delete` 必须有主键
    if (parsed.op !== 'create' && id === '') return undefined
    // table 以入参为准（同一 connector 下可能有多张表），入参没有才回落 toolName 推导值
    const table =
        typeof record.table === 'string' && record.table.trim() !== '' ? record.table.trim() : parsed.table
    const patch = record.patch
    if (parsed.op === 'update' && (patch === null || typeof patch !== 'object' || Array.isArray(patch))) {
        return undefined
    }
    const body = record.body
    if (parsed.op === 'create' && (body === null || typeof body !== 'object' || Array.isArray(body))) {
        return undefined
    }
    const reason = typeof record.reason === 'string' && record.reason !== '' ? record.reason : undefined
    return {
        table,
        op: parsed.op,
        id,
        ...(parsed.op === 'update' ? { patch } : {}),
        ...(parsed.op === 'create' ? { body } : {}),
        ...(reason === undefined ? {} : { reason }),
    }
}

/**
 * 执行一张**已批准**的单据，并标记一次性消费。
 *
 * 调用点：审批中心「通过」成功后（`approval/ticket-respond` 的后置），
 * 以及未来云端裁决回执到达时 —— 同一个函数，不需要为「谁批的」分叉。
 *
 * 不抛错：所有分支都转成 {@link ApprovalEffectResult}（审批 UI 必须能显示到底发生了什么）。
 */
export async function runApprovedEffect(input: {
    taskId: string
    store: IApprovalTaskStore
    execute: ApprovalEffectExecutor
}): Promise<ApprovalEffectResult> {
    const task = await input.store.get(input.taskId)
    if (task === undefined) {
        return { executed: false, ok: false, message: '审核单不存在（可能已被清理），没有执行任何操作。' }
    }
    if (task.status === 'rejected') {
        return { executed: false, ok: true, message: '单据已被驳回，没有执行。' }
    }
    if (task.status !== 'approved') {
        return {
            executed: false,
            ok: false,
            message: `单据当前状态是「${task.status}」，不是已批准，没有执行。`,
        }
    }
    if (task.consumedAt !== undefined && task.consumedAt !== '') {
        return { executed: false, ok: true, message: '该单已经执行过（一单一次），不会重复执行。' }
    }

    const intent = writeIntentOf(task)
    if (intent === undefined) {
        return {
            executed: false,
            ok: false,
            message: `「${task.toolName}」不是可在本地自动执行的写操作（或缺少完整入参），请按单据内容人工处理。`,
        }
    }

    let message: string
    try {
        message = await input.execute(intent)
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return {
            executed: false,
            ok: false,
            table: intent.table,
            op: intent.op,
            id: intent.id,
            message: `审批已通过，但执行失败：${detail}`,
        }
    }

    // 先执行、后消费：执行失败时单据仍是 approved 且未消费，重试还能救（见文件头）
    await input.store.markConsumed(task.taskId)
    return { executed: true, ok: true, message, table: intent.table, op: intent.op, id: intent.id }
}
