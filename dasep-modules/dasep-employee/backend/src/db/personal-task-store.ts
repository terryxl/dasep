/**
 * 个人任务 DAO（P3/M6）—— 真人单聊给**普通员工**（非 Lead）派活落这里。
 *
 * 为什么不进 dasep_task：SQLite 无法 ALTER 放宽 `dasep_task.team_id` 的非空/外键约束，
 * 且个人任务不需要 DAG（blockedBy）与 CAS（revision）——单 owner、无并发冲突。故独立轻表。
 * 团队任务继续走 `dasep_task` + `ITaskBoardStore`，两者互不干扰（P3 设计 §7.3.2 M6）。
 *
 * 语义：
 *   - create → pending；claim → in_progress；progress → 刷新 checkpoint/失败；complete → completed；
 *   - 已结算（completed/failed）拒绝 progress/complete（状态机错误直接抛，不静默）；
 *   - 无 revision：个人任务不会被多个员工争抢，不需要乐观锁。
 */
import { randomUUID } from 'node:crypto'
import type { IPersonalTaskStore, PersonalTask, PersonalTaskStatus } from '../domain/index.ts'
import type { IAppDb } from '@dasep-ai/common'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const P_COLS = 'id, employee_id, title, description, status, checkpoint, retry_count, last_error, created_at, updated_at'

function assertValidId(id: string, what: string): void {
    if (!UUID_RE.test(id)) throw new Error(`[dasep-storage] ${what} 非法（必须为 UUID）: ${id}`)
}

function normalizeStatus(v: unknown): PersonalTaskStatus {
    const s = String(v ?? 'pending')
    return s === 'pending' || s === 'in_progress' || s === 'completed' || s === 'failed' ? s : 'pending'
}

function rowToTask(r: Record<string, unknown>): PersonalTask {
    return {
        id: String(r.id),
        employeeId: String(r.employee_id),
        title: String(r.title),
        description: r.description == null ? null : String(r.description),
        status: normalizeStatus(r.status),
        checkpoint: r.checkpoint == null ? null : String(r.checkpoint),
        retryCount: Number(r.retry_count ?? 0),
        lastError: r.last_error == null ? null : String(r.last_error),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
    }
}

/** 创建个人任务 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createPersonalTaskStore(db: IAppDb): IPersonalTaskStore {
    async function get(id: string): Promise<PersonalTask | undefined> {
        assertValidId(id, '个人任务 id')
        const rows = await db.query<Record<string, unknown>>(`SELECT ${P_COLS} FROM dasep_personal_task WHERE id = ?`, [id])
        if (rows.length === 0) return undefined
        return rowToTask(rows[0]!)
    }

    /** 取任务并断言未结算（结算态操作一律抛，不静默）。 */
    async function requireOpen(id: string): Promise<PersonalTask> {
        const t = await get(id)
        if (t === undefined) throw new Error(`[dasep-storage] 个人任务不存在: ${id}`)
        if (t.status === 'completed' || t.status === 'failed') {
            throw new Error(`[dasep-storage] 个人任务已结算（${t.status}），不能再操作: ${id}`)
        }
        return t
    }

    return {
        async create(input) {
            const title = typeof input.title === 'string' ? input.title.trim() : ''
            if (title === '') throw new Error('[dasep-storage] 个人任务标题不能为空')
            if (title.length > 2000) throw new Error('[dasep-storage] 个人任务标题超长（上限 2000 字）')
            assertValidId(input.employeeId, '员工 id')
            const desc = input.description === undefined || input.description === null || input.description.trim() === ''
                ? null
                : input.description.trim()
            const id = randomUUID()
            const now = Date.now()
            await db.exec(
                `INSERT INTO dasep_personal_task (id, employee_id, title, description, status, retry_count, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`,
                [id, input.employeeId, title, desc, now, now],
            )
            const t = await get(id)
            if (t === undefined) throw new Error(`[dasep-storage] 个人任务创建后读取失败: ${id}`)
            return t
        },

        async get(id) {
            return get(id)
        },

        async listByEmployee(employeeId, limit = 50) {
            assertValidId(employeeId, '员工 id')
            const n = Math.min(Math.max(limit, 1), 200)
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${P_COLS} FROM dasep_personal_task
                  WHERE employee_id = ? AND status IN ('pending','in_progress')
                  ORDER BY created_at ASC, id ASC LIMIT ?`,
                [employeeId, n],
            )
            return rows.map(rowToTask)
        },

        async claim(id) {
            const t = await requireOpen(id)
            if (t.status === 'in_progress') return t
            await db.exec(
                "UPDATE dasep_personal_task SET status = 'in_progress', updated_at = ? WHERE id = ? AND status IN ('pending','in_progress')",
                [Date.now(), id],
            )
            const after = await get(id)
            if (after === undefined) throw new Error(`[dasep-storage] 个人任务开工后读取失败: ${id}`)
            return after
        },

        async progress(id, patch) {
            const t = await requireOpen(id)
            const sets: string[] = ['updated_at = ?']
            const params: unknown[] = [Date.now()]
            if (patch.checkpoint !== undefined) {
                sets.push('checkpoint = ?')
                params.push(patch.checkpoint)
            }
            if (patch.failed !== undefined) {
                if (patch.failed === null) {
                    // 显式清失败（重试成功）：清 last_error，不增 retry_count。
                    sets.push('last_error = NULL')
                } else {
                    const reason = patch.failed.trim()
                    if (reason === '') throw new Error('[dasep-storage] 失败原因不能为空')
                    sets.push('last_error = ?')
                    params.push(reason)
                    sets.push('retry_count = retry_count + 1')
                }
            }
            if (sets.length === 1) return t // 空补丁：幂等返回当前快照
            params.push(id)
            await db.exec(
                `UPDATE dasep_personal_task SET ${sets.join(', ')}
                  WHERE id = ? AND status IN ('pending','in_progress')`,
                params,
            )
            const after = await get(id)
            if (after === undefined) throw new Error(`[dasep-storage] 个人任务进展后读取失败: ${id}`)
            return after
        },

        async complete(id, summary) {
            await requireOpen(id)
            const note = typeof summary === 'string' ? summary.trim() : ''
            const now = Date.now()
            if (note === '') {
                await db.exec(
                    "UPDATE dasep_personal_task SET status = 'completed', updated_at = ? WHERE id = ? AND status IN ('pending','in_progress')",
                    [now, id],
                )
            } else {
                await db.exec(
                    `UPDATE dasep_personal_task SET status = 'completed', checkpoint = ?, updated_at = ?
                      WHERE id = ? AND status IN ('pending','in_progress')`,
                    [JSON.stringify({ note, stage: 'done', at: now }), now, id],
                )
            }
            const after = await get(id)
            if (after === undefined) throw new Error(`[dasep-storage] 个人任务完成后读取失败: ${id}`)
            if (after.status !== 'completed') throw new Error(`[dasep-storage] 个人任务完成失败（状态未变更）: ${id}`)
            return after
        },

        async remove(id) {
            assertValidId(id, '个人任务 id')
            await db.exec('DELETE FROM dasep_personal_task WHERE id = ?', [id])
            const after = await db.query<{ n: number }>('SELECT changes() AS n')
            return after.length > 0 && after[0]!.n > 0
        },
    }
}
