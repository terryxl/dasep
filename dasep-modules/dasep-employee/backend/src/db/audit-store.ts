/**
 * 审计双记 DAO —— `createAuditStore`（S22）。
 *
 * 语义：
 *   - 员工动作留痕 `dasep_audit`：`employeeId` + 发起人 `userId` 双记（数字员工代表真人执行，
 *     责任可追溯；对齐 host office-audit 的双通道审计——只记元信息，不落消息正文与敏感值）；
 *   - record 写失败**不阻断业务**（调用方 catch 后 warn——审计是附带责任，不是业务依赖）；
 *   - list 按 created_at 降序 + 过滤（employeeId/userId/teamId/action）+ before 游标分页；
 *   - 不设 FK 级联：员工/团队删除后审计行保留（离职追溯/责任界定）；
 *   - 主键 UUID（业务不传 id，系统生成 randomUUID）；created_at 显式毫秒（Date.now()）。
 */
import { randomUUID } from 'node:crypto'
import type { IAuditStore, AuditEntry, AuditFilter, AuditRecord, AuditActorKind, MemoryCostRow, MemoryCostFilter } from '../domain/index.ts'
import type { IAppDb } from '@dasep-ai/common'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

const AUDIT_COLS = 'id, actor_kind, employee_id, user_id, team_id, action, target, detail_json, task_id, created_at'

/**
 * O3（2026-11-09）：任务轴的归属列。
 *
 * 此前 `taskTimeline` 先 `list({teamId, limit:200})` 再在 JS 里 `detailJson.includes('"taskId":"<id>"')`
 * 过滤 —— 200 条之外的该任务事件直接被丢掉，长任务的时间轴必然缺前半段。
 * 现在写入时把 taskId 落成独立列（调用方不传就从 detailJson 里抽，历史 call site 无需改动），
 * 查询走 SQL 过滤 + 游标翻页。
 */
const TASK_ID_IN_DETAIL = /"taskId"\s*:\s*"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"/

function resolveTaskId(input: AuditEntry): string | null {
    if (input.taskId !== undefined) return input.taskId
    if (input.detailJson === undefined || input.detailJson === null) return null
    const m = TASK_ID_IN_DETAIL.exec(input.detailJson)
    return m?.[1] ?? null
}

function rowToAudit(r: Record<string, unknown>): AuditRecord {
    return {
        id: String(r.id),
        actorKind: String(r.actor_kind) as AuditActorKind,
        employeeId: r.employee_id === null || r.employee_id === undefined ? null : String(r.employee_id),
        userId: String(r.user_id),
        teamId: r.team_id === null || r.team_id === undefined ? null : String(r.team_id),
        action: String(r.action),
        target: r.target === null || r.target === undefined ? null : String(r.target),
        detailJson: r.detail_json === null || r.detail_json === undefined ? null : String(r.detail_json),
        taskId: r.task_id === null || r.task_id === undefined ? null : String(r.task_id),
        created_at: Number(r.created_at),
    }
}

/** 创建审计 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createAuditStore(db: IAppDb): IAuditStore {
    async function record(input: AuditEntry): Promise<AuditRecord> {
        const id = randomUUID()
        const createdAt = Date.now()
        const taskId = resolveTaskId(input)
        await db.exec(
            `INSERT INTO dasep_audit (id, actor_kind, employee_id, user_id, team_id, action, target, detail_json, task_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                id,
                input.actorKind,
                input.employeeId ?? null,
                input.userId,
                input.teamId ?? null,
                input.action,
                input.target ?? null,
                input.detailJson ?? null,
                taskId,
                createdAt,
            ],
        )
        return {
            id,
            actorKind: input.actorKind,
            employeeId: input.employeeId ?? null,
            userId: input.userId,
            teamId: input.teamId ?? null,
            action: input.action,
            target: input.target ?? null,
            detailJson: input.detailJson ?? null,
            taskId,
            created_at: createdAt,
        }
    }

    async function list(filter: AuditFilter = {}): Promise<AuditRecord[]> {
        const where: string[] = []
        const args: unknown[] = []
        if (filter.employeeId !== undefined) {
            where.push('employee_id = ?')
            args.push(filter.employeeId)
        }
        if (filter.userId !== undefined) {
            where.push('user_id = ?')
            args.push(filter.userId)
        }
        if (filter.teamId !== undefined) {
            where.push('team_id = ?')
            args.push(filter.teamId)
        }
        if (filter.action !== undefined) {
            where.push('action = ?')
            args.push(filter.action)
        }
        if (filter.taskId !== undefined) {
            // O3：新行按 task_id 列精确命中；历史行（本列上线前写入）没有 task_id，
            // 用 detail_json LIKE 兜底，保证老任务的时间轴不至于整段消失。
            where.push('(task_id = ? OR (task_id IS NULL AND detail_json LIKE ?))')
            args.push(filter.taskId, `%"taskId":"${filter.taskId}"%`)
        }
        if (filter.before !== undefined) {
            // 严格更早（<）：before 本身属于上一页，不重复取回
            where.push('created_at < ?')
            args.push(filter.before)
        }
        const limit = Math.min(Math.max(filter.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
        const sql = `SELECT ${AUDIT_COLS} FROM dasep_audit
                     ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
                     ORDER BY created_at DESC, id DESC LIMIT ?`
        const rows = await db.query<Record<string, unknown>>(sql, [...args, limit])
        return rows.map(rowToAudit)
    }

    /**
     * P0-5 记忆面月度成本聚合：`dasep_audit` 里 action LIKE 'memory/%' 的行，
     * 按月（created_at ms → 本地时区 YYYY-MM）× employee_id × team_id × action 汇总，
     * token 从 detail_json 的 inputTokens/outputTokens 列抽（json_extract；缺失按 0）。
     *
     * 只读聚合，不写；无匹配行返回空数组。月份桶用 localtime（与 host 账本「本地日」同口径，
     * 审计页按用户本地月对账）。
     */
    async function memoryCostMonthly(filter: MemoryCostFilter = {}): Promise<MemoryCostRow[]> {
        const where: string[] = ["action LIKE 'memory/%'"]
        const args: unknown[] = []
        if (filter.employeeId !== undefined) {
            where.push('employee_id = ?')
            args.push(filter.employeeId)
        }
        if (filter.teamId !== undefined) {
            where.push('team_id = ?')
            args.push(filter.teamId)
        }
        if (filter.action !== undefined) {
            where.push('action = ?')
            args.push(filter.action)
        }
        if (filter.month !== undefined) {
            where.push(`strftime('%Y-%m', created_at / 1000, 'unixepoch', 'localtime') = ?`)
            args.push(filter.month)
        }
        const sql = `SELECT
                        strftime('%Y-%m', created_at / 1000, 'unixepoch', 'localtime') AS month,
                        employee_id,
                        team_id,
                        action,
                        SUM(COALESCE(json_extract(detail_json, '$.inputTokens'), 0))  AS inputTokens,
                        SUM(COALESCE(json_extract(detail_json, '$.outputTokens'), 0)) AS outputTokens,
                        COUNT(*) AS calls
                     FROM dasep_audit
                     ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
                     GROUP BY month, employee_id, team_id, action
                     ORDER BY month DESC, employee_id, team_id, action`
        const rows = await db.query<Record<string, unknown>>(sql, args)
        return rows.map((r) => ({
            month: String(r.month),
            employeeId: r.employee_id === null || r.employee_id === undefined ? null : String(r.employee_id),
            teamId: r.team_id === null || r.team_id === undefined ? null : String(r.team_id),
            action: String(r.action),
            inputTokens: Number(r.inputTokens ?? 0),
            outputTokens: Number(r.outputTokens ?? 0),
            calls: Number(r.calls ?? 0),
        }))
    }

    return { record, list, memoryCostMonthly }
}
