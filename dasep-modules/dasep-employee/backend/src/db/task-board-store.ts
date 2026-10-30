/**
 * 共享任务板 DAO —— `createTaskBoardStore`（复用 IAppDb/SqliteAppDb，不直接操作 node:sqlite）。
 *
 * 表：dasep_task（见 digital-employee-schema.ts，需先 ensureDigitalEmployeeSchema）。
 * 语义照 agent-team「共享任务板」：
 *   - 任务 = 完整版本化快照；`blockedBy` 构成 DAG；
 *   - CAS：每次变更带 `expectedRevision`，`UPDATE ... WHERE revision = ?` + `changes()` 判定，
 *     陈旧副本（revision 不符）抛 `TEAM_TASK_STALE_REVISION`，防并发覆盖；
 *   - owner claim/释放/Lead 分配：pending → in_progress（带 owner）→ completed；owner 不自动释放，显式 release；
 *   - maxTasks = 256（照抄 agent-team 限制）。
 *
 * 主键/外键全部 UUID（业务创建不传 id → 系统生成 randomUUID）。
 */
import { randomUUID } from 'node:crypto'
import { TEAM_TASK_STALE_REVISION, quotaViolations } from '../domain/index.ts'
import { type ITaskBoardStore, type TeamTask, type TeamTaskPatch, type TeamTaskProgressPatch, type TeamTaskCheckpoint, type TeamQuota } from '../domain/index.ts'
import { type IAppDb, type WatchLevel } from '@dasep-ai/common'

/** S24 团队配额 JSON 解析（脏配置防御：非对象回落空 quota）。 */
function parseTeamQuota(raw: string | undefined): TeamQuota {
    if (raw === undefined || raw === '') return {}
    try {
        const v: unknown = JSON.parse(raw)
        return v !== null && typeof v === 'object' ? (v as TeamQuota) : {}
    } catch {
        return {}
    }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TASK_LIMIT = 256

/**
 * 单调递增毫秒时间戳（同毫秒连续创建也要保持先后；时钟回拨用 lastTs+1 兜底）。
 * created_at/updated_at 显式写入，不依赖 SQLite 秒级默认值（同秒顺序不稳会破坏 listByTeam 创建序）。
 */
let lastTs = 0
function nextTs(): number {
    const now = Date.now()
    lastTs = Math.max(now, lastTs + 1)
    return lastTs
}

const TASK_COLS = 'id, team_id, title, description, status, owner_id, blocked_by, write_scopes, revision, checkpoint, retry_count, last_error, source_key, cancelled_at, claimed_at, sla_state, dead_letter, created_at, updated_at'

function assertValidTaskId(id: string): void {
    if (!UUID_RE.test(id)) throw new Error(`[dasep-storage] 任务 id 非法（主键/外键必须为 UUID）: ${id}`)
}

function parseJsonArray(raw: string | null): string[] {
    if (!raw) return []
    try {
        const v = JSON.parse(raw)
        return Array.isArray(v) ? v.map(String) : []
    } catch {
        return []
    }
}

function parseCheckpoint(raw: string | null): TeamTaskCheckpoint | null {
    if (!raw) return null
    try {
        const v = JSON.parse(raw) as Partial<TeamTaskCheckpoint>
        if (typeof v.note !== 'string' || typeof v.at !== 'number') return null
        return { note: v.note, stage: typeof v.stage === 'string' ? v.stage : undefined, at: v.at }
    } catch {
        return null
    }
}

function rowToTask(r: Record<string, unknown>): TeamTask {
    return {
        id: String(r.id),
        teamId: String(r.team_id),
        title: String(r.title),
        description: r.description == null ? null : String(r.description),
        status: String(r.status) as TeamTask['status'],
        ownerId: r.owner_id == null ? null : String(r.owner_id),
        blockedBy: parseJsonArray(String(r.blocked_by ?? '[]')),
        writeScopes: parseJsonArray(String(r.write_scopes ?? '[]')),
        revision: Number(r.revision),
        checkpoint: parseCheckpoint(r.checkpoint == null ? null : String(r.checkpoint)),
        retryCount: Number(r.retry_count ?? 0),
        lastError: r.last_error == null ? null : String(r.last_error),
        sourceKey: r.source_key == null ? null : String(r.source_key),
        cancelledAt: r.cancelled_at == null ? null : Number(r.cancelled_at),
        claimedAt: r.claimed_at == null ? null : Number(r.claimed_at),
        slaState: r.sla_state == null ? null : (String(r.sla_state) as WatchLevel),
        deadLetter: Number(r.dead_letter ?? 0),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
    }
}

function staleError(id: string, expected: number, actual: number): Error {
    return new Error(`[dasep-storage] ${TEAM_TASK_STALE_REVISION}: 任务 ${id} 已被他人更新（expected revision ${expected}，actual ${actual}）`)
}

/** 创建共享任务板 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createTaskBoardStore(db: IAppDb): ITaskBoardStore {
    async function assertTeamExists(teamId: string): Promise<void> {
        const rows = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_team WHERE id = ?', [teamId])
        if (rows.length === 0 || rows[0]!.n === 0) throw new Error(`[dasep-storage] 任务所属团队不存在: ${teamId}`)
    }

    async function assertOwnerClaimable(ownerId: string): Promise<void> {
        const rows = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM dasep_employee WHERE id = ? AND status = 'active'", [ownerId])
        if (rows.length === 0 || rows[0]!.n === 0) throw new Error(`[dasep-storage] 任务 owner 不存在或未启用: ${ownerId}`)
    }

    async function assertBlockedBySameTeam(teamId: string, blockedBy: string[]): Promise<void> {
        for (const dep of blockedBy) {
            assertValidTaskId(dep)
            const rows = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task WHERE id = ? AND team_id = ?', [dep, teamId])
            if (rows.length === 0 || rows[0]!.n === 0) throw new Error(`[dasep-storage] blockedBy 任务不存在或跨团队: ${dep}`)
        }
    }

    async function assertUnderLimit(teamId: string): Promise<void> {
        const rows = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ?', [teamId])
        if (rows.length > 0 && rows[0]!.n >= TASK_LIMIT) {
            throw new Error(`[dasep-storage] 团队 ${teamId} 任务数已达上限 ${TASK_LIMIT}`)
        }
    }

    async function get(id: string): Promise<TeamTask | undefined> {
        assertValidTaskId(id)
        const rows = await db.query<Record<string, unknown>>(`SELECT ${TASK_COLS} FROM dasep_task WHERE id = ?`, [id])
        return rows.length > 0 ? rowToTask(rows[0]!) : undefined
    }

    /** CAS 更新核心：跑一条 UPDATE（带 revision 条件），返回 0 行时区分
     *  stale（revision 不符，抛 TEAM_TASK_STALE_REVISION）与状态机拒绝（revision 匹配但状态不满足）。 */
    async function casUpdate(id: string, expectedRevision: number, sql: string, params: unknown[], stateError?: string): Promise<TeamTask> {
        await db.exec(sql, params)
        const changed = await db.query<{ n: number }>('SELECT changes() AS n')
        if (changed.length === 0 || changed[0]!.n === 0) {
            const row = await db.query<{ r: number; s: string }>('SELECT revision AS r, status AS s FROM dasep_task WHERE id = ?', [id])
            if (row.length > 0 && row[0]!.r === expectedRevision) {
                throw new Error(`[dasep-storage] 任务 ${id} ${stateError ?? '状态不允许该操作'}（当前状态 ${row[0]!.s}）`)
            }
            throw staleError(id, expectedRevision, row.length > 0 ? row[0]!.r : -1)
        }
        const task = await get(id)
        if (!task) throw new Error(`[dasep-storage] CAS 更新后任务消失: ${id}`)
        return task
    }

    return {
        async create(input) {
            assertValidTaskId(input.teamId)
            if (typeof input.title !== 'string' || input.title.trim() === '') {
                throw new Error('[dasep-storage] 任务 title 不能为空')
            }
            // 幂等键（2026-10-29）：同团队同来源键只建一条 —— 可重试的消费者（Lead 意图）
            // 中途失败重跑时不会把子任务翻倍。
            const sourceKey = typeof input.sourceKey === 'string' && input.sourceKey.trim() !== '' ? input.sourceKey.trim() : null
            if (sourceKey !== null) {
                const hit = await db.query<Record<string, unknown>>(
                    `SELECT ${TASK_COLS} FROM dasep_task WHERE team_id = ? AND source_key = ? LIMIT 1`,
                    [input.teamId, sourceKey],
                )
                if (hit.length > 0) return rowToTask(hit[0]!)
            }
            await assertTeamExists(input.teamId)
            const ownerId = input.ownerId ?? null
            if (ownerId !== null) {
                assertValidTaskId(ownerId)
                await assertOwnerClaimable(ownerId)
            }
            const blockedBy = input.blockedBy ?? []
            if (blockedBy.length > 0) await assertBlockedBySameTeam(input.teamId, blockedBy)
            await assertUnderLimit(input.teamId)
            // S24 团队配额：未完成任务上限（maxTasks；completed 释放额度）
            const quotaRow = (await db.query<{ quota: string }>('SELECT quota FROM dasep_team WHERE id = ?', [input.teamId]))[0]
            const quota = parseTeamQuota(quotaRow?.quota)
            if (quota.maxTasks !== undefined) {
                const open = (await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ? AND status IN ('pending','in_progress')", [input.teamId]))[0]
                const violations = quotaViolations(quota, { tasks: (open?.n ?? 0) + 1 })
                if (violations.length > 0) {
                    throw new Error(`[dasep-storage] 团队配额超限: ${violations.join('; ')}`)
                }
            }

            const id = randomUUID()
            const description = input.description ?? null
            const createdAt = nextTs()
            try {
                await db.exec(
                    `INSERT INTO dasep_task (id, team_id, title, description, status, owner_id, blocked_by, write_scopes, revision, source_key, created_at, updated_at)
                     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, 1, ?, ?, ?)`,
                    [id, input.teamId, input.title.trim(), description, ownerId, JSON.stringify(blockedBy), JSON.stringify(input.writeScopes ?? []), sourceKey, createdAt, createdAt],
                )
            } catch (err) {
                // 并发撞唯一索引（两个人同时消费同一个意图）→ 回查当幂等命中，不当失败。
                if (sourceKey !== null) {
                    const again = await db.query<Record<string, unknown>>(
                        `SELECT ${TASK_COLS} FROM dasep_task WHERE team_id = ? AND source_key = ? LIMIT 1`,
                        [input.teamId, sourceKey],
                    )
                    if (again.length > 0) return rowToTask(again[0]!)
                }
                throw err
            }
            const task = await get(id)
            if (!task) throw new Error(`[dasep-storage] 任务创建后读取失败: ${id}`)
            return task
        },

        async findBySourceKey(teamId, sourceKey) {
            assertValidTaskId(teamId)
            const key = typeof sourceKey === 'string' ? sourceKey.trim() : ''
            if (key === '') return undefined
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TASK_COLS} FROM dasep_task WHERE team_id = ? AND source_key = ? LIMIT 1`,
                [teamId, key],
            )
            return rows.length > 0 ? rowToTask(rows[0]!) : undefined
        },

        get,

        async listByTeam(teamId) {
            assertValidTaskId(teamId)
            const rows = await db.query<Record<string, unknown>>(`SELECT ${TASK_COLS} FROM dasep_task WHERE team_id = ? ORDER BY created_at ASC, id ASC`, [teamId])
            return rows.map(rowToTask)
        },

        async update(id, expectedRevision, patch) {
            assertValidTaskId(id)
            const sets: string[] = []
            const params: unknown[] = []
            if (patch.title !== undefined) {
                if (typeof patch.title !== 'string' || patch.title.trim() === '') throw new Error('[dasep-storage] 任务 title 不能为空')
                sets.push('title = ?')
                params.push(patch.title.trim())
            }
            if (patch.description !== undefined) {
                sets.push('description = ?')
                params.push(patch.description)
            }
            if (patch.blockedBy !== undefined) {
                await assertBlockedBySameTeam((await get(id))!.teamId, patch.blockedBy)
                sets.push('blocked_by = ?')
                params.push(JSON.stringify(patch.blockedBy))
            }
            if (patch.writeScopes !== undefined) {
                sets.push('write_scopes = ?')
                params.push(JSON.stringify(patch.writeScopes))
            }
            if (sets.length === 0) return (await get(id))! // 空补丁：幂等返回当前快照
            sets.push('revision = revision + 1')
            sets.push('updated_at = strftime(\'%s\',\'now\') * 1000')
            params.push(id, expectedRevision)
            return casUpdate(id, expectedRevision, `UPDATE dasep_task SET ${sets.join(', ')} WHERE id = ? AND revision = ?`, params)
        },

        async claim(id, expectedRevision, employeeId) {
            assertValidTaskId(id)
            assertValidTaskId(employeeId)
            await assertOwnerClaimable(employeeId)
            // 串行依赖闸门：被前置任务阻塞（前置未完成）的任务不得认领/开工，
            // 否则串行链会同时启动、blockedBy 退化成装饰。前置全部 completed 才放行
            // （串行靠「完成钩子」在依赖完成后自动解锁并投喂）。
            const task = await get(id)
            if (task === undefined) throw new Error(`[dasep-storage] 任务不存在: ${id}`)
            if (task.blockedBy.length > 0) {
                const unmet: string[] = []
                for (const dep of task.blockedBy) {
                    const d = await get(dep)
                    if (d === undefined || d.status !== 'completed') unmet.push(dep)
                }
                if (unmet.length > 0) {
                    throw new Error(`[dasep-storage] 任务「${task.title}」被前置任务阻塞（前置未完成），不可认领/开工`)
                }
            }
            // 状态机：仅 pending 可 claim；CAS 在 UPDATE 条件里一起判
            const sql = "UPDATE dasep_task SET status = 'in_progress', owner_id = ?, claimed_at = strftime('%s','now') * 1000, revision = revision + 1, updated_at = strftime('%s','now') * 1000 WHERE id = ? AND revision = ? AND status = 'pending'"
            return casUpdate(id, expectedRevision, sql, [employeeId, id, expectedRevision], '不允许认领（须 pending）')
        },

        async release(id, expectedRevision) {
            assertValidTaskId(id)
            const sql = "UPDATE dasep_task SET status = 'pending', owner_id = NULL, claimed_at = NULL, revision = revision + 1, updated_at = strftime('%s','now') * 1000 WHERE id = ? AND revision = ? AND status = 'in_progress'"
            return casUpdate(id, expectedRevision, sql, [id, expectedRevision], '不允许释放（须 in_progress）')
        },

        async complete(id, expectedRevision) {
            assertValidTaskId(id)
            const sql = "UPDATE dasep_task SET status = 'completed', revision = revision + 1, updated_at = strftime('%s','now') * 1000 WHERE id = ? AND revision = ? AND status IN ('pending','in_progress')"
            return casUpdate(id, expectedRevision, sql, [id, expectedRevision], '不允许完成（须 pending/in_progress）')
        },

        async cancel(id, expectedRevision, reason) {
            assertValidTaskId(id)
            const at = nextTs()
            const note = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : '已叫停'
            const checkpoint: TeamTaskCheckpoint = { note, stage: 'cancelled', at }
            // 终态复用 completed（CHECK 约束不能放宽，见 TeamTask.cancelledAt）：
            // 叫停后既不可 claim（只收 pending）也不可 progress（只收 pending/in_progress）。
            const sql =
                "UPDATE dasep_task SET status = 'completed', cancelled_at = ?, checkpoint = ?, revision = revision + 1, updated_at = strftime('%s','now') * 1000 WHERE id = ? AND revision = ? AND status IN ('pending','in_progress')"
            return casUpdate(id, expectedRevision, sql, [at, JSON.stringify(checkpoint), id, expectedRevision], '不允许叫停（任务已结算）')
        },

        async progress(id, expectedRevision, patch) {
            assertValidTaskId(id)
            const sets: string[] = []
            const params: unknown[] = []
            if (patch.checkpoint !== undefined) {
                sets.push('checkpoint = ?')
                params.push(patch.checkpoint === null ? null : JSON.stringify(patch.checkpoint))
            }
            if (patch.failed !== undefined) {
                if (typeof patch.failed.reason !== 'string' || patch.failed.reason.trim() === '') {
                    throw new Error('[dasep-storage] failed.reason 不能为空')
                }
                sets.push('last_error = ?')
                params.push(patch.failed.reason.trim())
                sets.push('retry_count = retry_count + 1')
            }
            if (sets.length === 0) return (await get(id))! // 空补丁：幂等返回当前快照
            sets.push('revision = revision + 1')
            sets.push('updated_at = strftime(\'%s\',\'now\') * 1000')
            // 只允许未结算任务记录进度（completed 任务 revision 匹配也拒绝 → 状态机错误）
            const sql = `UPDATE dasep_task SET ${sets.join(', ')} WHERE id = ? AND revision = ? AND status IN ('pending','in_progress')`
            params.push(id, expectedRevision)
            return casUpdate(id, expectedRevision, sql, params, '任务已结算（completed/已删），不能再记录进度')
        },

        async remove(id) {
            assertValidTaskId(id)
            await db.exec('DELETE FROM dasep_task WHERE id = ?', [id])
            const after = await db.query<{ n: number }>('SELECT changes() AS n')
            return after.length > 0 && after[0]!.n > 0
        },

        async listInProgressForSla(limit = 50) {
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TASK_COLS} FROM dasep_task WHERE status = 'in_progress' AND owner_id IS NOT NULL AND dead_letter = 0 ORDER BY updated_at ASC LIMIT ?`,
                [limit],
            )
            return rows.map(rowToTask)
        },

        async setSlaState(id, state) {
            assertValidTaskId(id)
            // 看门狗独占该列；不看 revision（避免与业务 CAS 打架），且不刷新 updated_at（否则会污染心跳信号）。
            await db.exec(
                "UPDATE dasep_task SET sla_state = ? WHERE id = ? AND status IN ('pending','in_progress')",
                [state, id],
            )
            const after = await db.query<{ n: number }>('SELECT changes() AS n')
            return after.length > 0 && after[0]!.n > 0
        },

        async listForFaultLoop(limit = 50) {
            // S35 容错闭环：在飞任务里「已记录失败（last_error 非空）且未转死信」的，按最后活动升序。
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TASK_COLS} FROM dasep_task WHERE status = 'in_progress' AND last_error IS NOT NULL AND dead_letter = 0 ORDER BY updated_at ASC LIMIT ?`,
                [limit],
            )
            return rows.map(rowToTask)
        },

        async markDeadLetter(id, reason) {
            assertValidTaskId(id)
            // S35 容错闭环：死信 = 终态前的最终归因。置 dead_letter=1 并覆盖 last_error 为最终原因。
            // 看门狗独占该列：不看 revision、不刷新 updated_at（与 setSlaState 同策略，避免与业务 CAS 打架 / 污染心跳）。
            // 仅对未结算任务（pending/in_progress）生效；completed/已删不可写（状态机拒绝）。
            const clean = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : 'failed'
            await db.exec(
                "UPDATE dasep_task SET dead_letter = 1, last_error = ? WHERE id = ? AND status IN ('pending','in_progress')",
                [clean, id],
            )
            const after = await db.query<{ n: number }>('SELECT changes() AS n')
            return after.length > 0 && after[0]!.n > 0
        },
    }
}
