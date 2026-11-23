/**
 * 业务审核单 DAO —— `createApprovalTaskStore`（复用 IAppDb/SqliteAppDb，不直接操作 node:sqlite）。
 *
 * 表：dasep_approval_task（见 approval-task-schema.ts，需先 ensureApprovalTaskSchema）。
 * JSON 列读出时反序列化回 `ApprovalTask`（单表自包含）；读时惰性置过期（§3.13：
 * `expires_at < now AND status='pending'` → 推进为 `expired`，本地即可产生，不需要云裁决）。
 *
 * ⚠️ 解析容错：JSON 列损坏 / 状态字面量非法 → 该行跳过（读路径不因脏数据整体失败，
 * 写路径在闸门侧已按契约序列化）。
 */
import type { IAppDb, IApprovalTaskStore, ApprovalTask, ApprovalTaskUpdate, ApprovalTaskStatus, ApprovalTaskInsertResult, ApprovalPendingContentPatch } from '@dasep-ai/common'

/** 原始行（snake_case 列 → 驼峰字段在 toApprovalTask 完成）。 */
interface RawApprovalTaskRow {
    task_id: string
    ticket_code: string
    tenant_id: string
    user_id: string | null
    department_id: string | null
    subject_json: string
    matched_rule_json: string | null
    session_id: string
    turn_id: string | null
    call_id: string | null
    tool_name: string
    asked_at: number
    task_kind: string
    business_json: string | null
    amount_json: string | null
    risk: string
    args_summary: string | null
    args_json: string | null
    diff_json: string | null
    preview_json: string | null
    status: string
    approver_json: string
    decision_json: string | null
    idempotency_key: string
    expires_at: string
    consumed_at: string | null
    decision_source: string | null
    revision: number
}

const STATUSES: readonly ApprovalTaskStatus[] = ['pending', 'approved', 'rejected', 'transferred', 'expired']

function parseJson<T>(raw: string | null): T | undefined {
    if (raw === null) return undefined
    try {
        return JSON.parse(raw) as T
    } catch {
        return undefined
    }
}

/** 行 → 领域对象；JSON 损坏 / 状态非法 → undefined（读路径跳过脏行）。 */
function toApprovalTask(r: RawApprovalTaskRow): ApprovalTask | undefined {
    const subject = parseJson<ApprovalTask['subject']>(r.subject_json)
    const approver = parseJson<NonNullable<ApprovalTask['approver']>>(r.approver_json)
    if (subject === undefined || approver === undefined) return undefined
    if (!STATUSES.includes(r.status as ApprovalTaskStatus)) return undefined
    return {
        taskId: r.task_id,
        ticketCode: r.ticket_code,
        tenantId: r.tenant_id,
        ...(r.user_id !== null && r.user_id !== '' ? { userId: r.user_id } : {}),
        ...(r.department_id !== null && r.department_id !== '' ? { departmentId: r.department_id } : {}),
        subject,
        ...(r.matched_rule_json !== null ? { matchedRule: parseJson(r.matched_rule_json) } : {}),
        sessionId: r.session_id,
        ...(r.turn_id !== null ? { turnId: r.turn_id } : {}),
        ...(r.call_id !== null ? { callId: r.call_id } : {}),
        toolName: r.tool_name,
        askedAt: r.asked_at,
        taskKind: r.task_kind,
        ...(r.business_json !== null ? { business: parseJson(r.business_json) } : {}),
        ...(r.amount_json !== null ? { amount: parseJson(r.amount_json) } : {}),
        risk: r.risk as ApprovalTask['risk'],
        ...(r.args_summary !== null ? { argsSummary: r.args_summary } : {}),
        ...(r.args_json !== null ? { args: parseJson(r.args_json) } : {}),
        ...(r.diff_json !== null ? { diff: parseJson(r.diff_json) } : {}),
        ...(r.preview_json !== null ? { preview: parseJson(r.preview_json) } : {}),
        status: r.status as ApprovalTaskStatus,
        // 乐观锁版本号：`updateStatus` 的 expectedRevision 就取这个值（审批中心 get() → 裁决）
        revision: r.revision,
        approver,
        ...(r.decision_json !== null ? { decision: parseJson(r.decision_json) } : {}),
        idempotencyKey: r.idempotency_key,
        expiresAt: r.expires_at,
        ...(r.consumed_at !== null ? { consumedAt: r.consumed_at } : {}),
        ...(r.decision_source !== null ? { decisionSource: r.decision_source } : {}),
    }
}

const SELECT_COLS = `
    task_id, ticket_code, tenant_id, user_id, department_id, subject_json, matched_rule_json, session_id, turn_id, call_id,
    tool_name, asked_at, task_kind, business_json, amount_json, risk, args_summary, args_json,
    diff_json, preview_json, status, approver_json, decision_json, idempotency_key,
    expires_at, consumed_at, decision_source, revision
`

/** DAO 工厂。db 需已 open + ensureApprovalTaskSchema。 */
export function createApprovalTaskStore(db: IAppDb): IApprovalTaskStore {
    /** 惰性过期：pending 且已到期 → 推进为 expired（读路径副作用，幂等）。 */
    async function expireIfDue(rows: RawApprovalTaskRow[]): Promise<void> {
        const now = new Date().toISOString()
        for (const row of rows) {
            if (row.status === 'pending' && row.expires_at < now) {
                await db.exec(
                    `UPDATE dasep_approval_task SET status='expired', revision=revision+1, updated_at=strftime('%s','now')*1000
                     WHERE task_id=? AND status='pending'`,
                    [row.task_id],
                )
            }
        }
    }

    /** 过期推进后**重新查询**（DB 已更新；不能用过期前的行快照冒充结果）。 */
    async function queryFresh(sql: string, params: (string | number)[] = []): Promise<readonly ApprovalTask[]> {
        const rows = await db.query<RawApprovalTaskRow>(sql, params)
        await expireIfDue(rows)
        const fresh = await db.query<RawApprovalTaskRow>(sql, params)
        return fresh.map(toApprovalTask).filter((t): t is ApprovalTask => t !== undefined)
    }

    async function insert(task: ApprovalTask): Promise<ApprovalTaskInsertResult> {
        try {
            await db.exec(
                `INSERT INTO dasep_approval_task (
                    task_id, ticket_code, tenant_id, user_id, department_id, subject_json, matched_rule_json, session_id, turn_id, call_id,
                    tool_name, asked_at, task_kind, business_json, amount_json, risk, args_summary, args_json,
                    diff_json, preview_json, status, approver_json, decision_json, idempotency_key,
                    expires_at, consumed_at, decision_source, revision
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
                [
                    task.taskId,
                    task.ticketCode,
                    task.tenantId,
                    task.userId ?? '',
                    task.departmentId ?? '',
                    JSON.stringify(task.subject),
                    task.matchedRule === undefined ? null : JSON.stringify(task.matchedRule),
                    task.sessionId,
                    task.turnId ?? null,
                    task.callId ?? null,
                    task.toolName,
                    task.askedAt,
                    task.taskKind,
                    task.business === undefined ? null : JSON.stringify(task.business),
                    task.amount === undefined ? null : JSON.stringify(task.amount),
                    task.risk,
                    task.argsSummary ?? null,
                    task.args === undefined ? null : JSON.stringify(task.args),
                    task.diff === undefined ? null : JSON.stringify(task.diff),
                    task.preview === undefined ? null : JSON.stringify(task.preview),
                    JSON.stringify(task.approver),
                    task.decision === undefined ? null : JSON.stringify(task.decision),
                    task.idempotencyKey,
                    task.expiresAt,
                    task.consumedAt ?? null,
                    task.decisionSource ?? null,
                    task.revision,
                ],
            )
            return { ok: true }
        } catch {
            // 唯一冲突 (idempotency_key)：查回已有单，闸门复用单号不重复建。
            // ★ 不按 session 查：跨会话同一业务操作要复用同一张单（2026-11-19 B 方案）。
            const rows = await db.query<RawApprovalTaskRow>(
                `SELECT ${SELECT_COLS} FROM dasep_approval_task WHERE idempotency_key=? ORDER BY asked_at ASC LIMIT 1`,
                [task.idempotencyKey],
            )
            const existing = rows.length > 0 ? toApprovalTask(rows[0]) : undefined
            return existing === undefined ? { ok: false, existing: task } : { ok: false, existing }
        }
    }

    async function listBySession(sessionId: string): Promise<readonly ApprovalTask[]> {
        return queryFresh(
            `SELECT ${SELECT_COLS} FROM dasep_approval_task WHERE session_id=? ORDER BY asked_at DESC`,
            [sessionId],
        )
    }

    async function listPending(): Promise<readonly ApprovalTask[]> {
        return queryFresh(
            `SELECT ${SELECT_COLS} FROM dasep_approval_task WHERE status='pending' ORDER BY asked_at DESC`,
        )
    }

    async function listRecent(limit: number): Promise<readonly ApprovalTask[]> {
        // 上限收敛：负数 / NaN / 0 一律按 1 条（不信任调用方），避免 `LIMIT -1` 全表扫。
        const n = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 500) : 50
        return queryFresh(
            `SELECT ${SELECT_COLS} FROM dasep_approval_task ORDER BY asked_at DESC LIMIT ?`,
            [n],
        )
    }

    async function get(taskId: string): Promise<ApprovalTask | undefined> {
        const list = await queryFresh(
            `SELECT ${SELECT_COLS} FROM dasep_approval_task WHERE task_id=?`,
            [taskId],
        )
        return list.length > 0 ? list[0] : undefined
    }

    async function findLive(idempotencyKey: string): Promise<ApprovalTask | undefined> {
        const rows = await db.query<RawApprovalTaskRow>(
            `SELECT ${SELECT_COLS} FROM dasep_approval_task
             WHERE idempotency_key=? AND status='approved' AND consumed_at IS NULL
             ORDER BY asked_at DESC LIMIT 1`,
            [idempotencyKey],
        )
        return rows.length > 0 ? toApprovalTask(rows[0]) : undefined
    }

    async function updateStatus(taskId: string, patch: ApprovalTaskUpdate, expectedRevision: number): Promise<boolean> {
        // ⚠️ IAppDb.exec 返回 void（拿不到影响行数）→ 乐观锁用「先查后更」：
        // SqliteAppDb 是同步单连接（DatabaseSync），SELECT 与 UPDATE 之间无并发窗口。
        const rows = await db.query<{ revision: number }>(
            `SELECT revision FROM dasep_approval_task WHERE task_id=?`,
            [taskId],
        )
        if (rows.length === 0 || rows[0].revision !== expectedRevision) return false
        await db.exec(
            `UPDATE dasep_approval_task SET
                 status=?, decision_json=?, decision_source=?,
                 revision=revision+1, updated_at=strftime('%s','now')*1000
             WHERE task_id=?`,
            [
                patch.status,
                patch.decision === undefined ? null : JSON.stringify(patch.decision),
                patch.decisionSource ?? null,
                taskId,
            ],
        )
        return true
    }

    async function markConsumed(taskId: string): Promise<boolean> {
        const rows = await db.query<{ consumed_at: string | null }>(
            `SELECT consumed_at FROM dasep_approval_task WHERE task_id=?`,
            [taskId],
        )
        if (rows.length === 0 || rows[0].consumed_at !== null) return false
        await db.exec(
            `UPDATE dasep_approval_task SET consumed_at=?, revision=revision+1, updated_at=strftime('%s','now')*1000
             WHERE task_id=?`,
            [new Date().toISOString(), taskId],
        )
        return true
    }

    /** 彻底删除一行（审批中心「删除单据」）；单已不存在返回 false，幂等。 */
    async function remove(taskId: string): Promise<boolean> {
        const rows = await db.query<{ task_id: string }>(
            `SELECT task_id FROM dasep_approval_task WHERE task_id=?`,
            [taskId],
        )
        if (rows.length === 0) return false
        await db.exec(`DELETE FROM dasep_approval_task WHERE task_id=?`, [taskId])
        return true
    }

    /**
     * 同一行的新内容覆盖待审单（只有 `pending` 能改）。
     *
     * ⚠️ 这样做的理由：待审单的 `args` 就是批准后自动执行的依据。多次保存若各建一张单，
     * 批得早晚不同就会用**过期快照**覆盖新内容（用户实报"按第一次落库"）。改成一张单、
     * 内容始终是最新一次提交，审批人看到的和执行的就是同一份。
     *
     * `revision+1` 很关键：审批人手上的旧 revision 立刻失效，避免"批到被覆盖前的快照"。
     */
    async function updatePendingContent(taskId: string, content: ApprovalPendingContentPatch): Promise<boolean> {
        const rows = await db.query<{ status: string }>(
            `SELECT status FROM dasep_approval_task WHERE task_id=?`,
            [taskId],
        )
        if (rows.length === 0 || rows[0].status !== 'pending') return false
        await db.exec(
            `UPDATE dasep_approval_task SET
                 args_json=COALESCE(?, args_json),
                 args_summary=COALESCE(?, args_summary),
                 diff_json=COALESCE(?, diff_json),
                 idempotency_key=COALESCE(?, idempotency_key),
                 expires_at=COALESCE(?, expires_at),
                 revision=revision+1, updated_at=strftime('%s','now')*1000
             WHERE task_id=? AND status='pending'`,
            [
                content.args === undefined ? null : JSON.stringify(content.args),
                content.argsSummary ?? null,
                content.diff === undefined ? null : JSON.stringify(content.diff),
                content.idempotencyKey ?? null,
                content.expiresAt ?? null,
                taskId,
            ],
        )
        return true
    }

    return { insert, listBySession, listPending, listRecent, get, findLive, updateStatus, markConsumed, remove, updatePendingContent }
}
