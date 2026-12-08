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
import { type ITaskBoardStore, type TaskAttempt, type TaskAttemptOutcome, type TeamTask, type TeamTaskPatch, type TeamTaskProgressPatch, type TeamTaskCheckpoint, type TeamQuota } from '../domain/index.ts'
import { getDefaultLogger, logCatch, type IAppDb, type WatchLevel } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.store')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/task-board-store.ts' }

// 零成本投影（2026-11-01）：任务进入终态时把任务板重投影进团队 TEAM.md（不是 LLM 总结）。
import { projectEmployeeSelfFromBoard, projectTeamStateFromBoard } from '../employee-state-projection.ts'
// G1（2026-11-01）：终态事件入队（常驻职责消费；内部 try/catch 不抛，旁路）。
import { enqueueRoutineEvent } from './routine-store.ts'
// B10/O8：与 chat-store 共用同一条进程级单调时钟（首次取号读库内 MAX(created_at) 播种）。
import { nextMonotonicTs } from './ts-clock.ts'

/** S24 团队配额 JSON 解析（脏配置防御：非对象回落空 quota）。 */
function parseTeamQuota(raw: string | undefined): TeamQuota {
    if (raw === undefined || raw === '') return {}
    try {
        const v: unknown = JSON.parse(raw)
        return v !== null && typeof v === 'object' ? (v as TeamQuota) : {}
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'parseTeamQuota' }, err)
        return {}
    }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TASK_LIMIT = 256

/**
 * 单调递增毫秒时间戳 —— 实现已抽到 `db/ts-clock.ts`（B10/O8）：
 * 首次取号会读库内 `MAX(created_at)` 播种，重启后遇到时钟回拨也不会写出“比旧任务更早”的行。
 * 原注释保留：created_at/updated_at 显式写入，不依赖 SQLite 秒级默认值。
 */

const TASK_COLS = 'id, team_id, title, description, status, owner_id, blocked_by, write_scopes, revision, checkpoint, retry_count, last_error, source_key, cancelled_at, claimed_at, sla_state, dead_letter, reclaim_count, last_reclaimed_at, last_reclaim_owner_id, review_state, submitted_at, reviewed_at, reviewed_by, review_note, result_summary, pending_nudge_at, dispatch_state, ask_state, ask_question, asked_at, asked_to, origin_kind, origin_key, delegate_kind, parent_task_id, delegated_from_owner_id, assign_source, source_ref_task_ids, created_at, updated_at, activity_at, state_changed_at'

function assertValidTaskId(id: string): void {
    if (!UUID_RE.test(id)) throw new Error(`[dasep-storage] 任务 id 非法（主键/外键必须为 UUID）: ${id}`)
}

function parseJsonArray(raw: string | null): string[] {
    if (!raw) return []
    try {
        const v = JSON.parse(raw)
        return Array.isArray(v) ? v.map(String) : []
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'parseJsonArray' }, err)
        return []
    }
}

function parseCheckpoint(raw: string | null): TeamTaskCheckpoint | null {
    if (!raw) return null
    try {
        const v = JSON.parse(raw) as Partial<TeamTaskCheckpoint>
        if (typeof v.note !== 'string' || typeof v.at !== 'number') return null
        return { note: v.note, stage: typeof v.stage === 'string' ? v.stage : undefined, at: v.at }
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'parseCheckpoint' }, err)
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
        reclaimCount: Number(r.reclaim_count ?? 0),
        lastReclaimedAt: r.last_reclaimed_at == null ? null : Number(r.last_reclaimed_at),
        lastReclaimOwnerId: r.last_reclaim_owner_id == null ? null : String(r.last_reclaim_owner_id),
        reviewState:
            r.review_state === 'submitted' || r.review_state === 'accepted' || r.review_state === 'rejected'
                ? r.review_state
                : null,
        submittedAt: r.submitted_at == null ? null : Number(r.submitted_at),
        reviewedAt: r.reviewed_at == null ? null : Number(r.reviewed_at),
        reviewedBy: r.reviewed_by == null ? null : String(r.reviewed_by),
        reviewNote: r.review_note == null ? null : String(r.review_note),
        // 2026-11-09 交付小结：老库（补列前）为 NULL → 按「没有小结」处理。
        resultSummary: r.result_summary == null ? null : String(r.result_summary),
        // 2026-11-09 待认领催办节流基准（L5）；NULL = 从未催过。
        pendingNudgeAt: r.pending_nudge_at == null ? null : Number(r.pending_nudge_at),
        dispatchState:
            r.dispatch_state === 'proposed' || r.dispatch_state === 'approved' || r.dispatch_state === 'rejected'
                ? r.dispatch_state
                : null,
        createdAt: Number(r.created_at),
        // 2026-12-01 指派来源（存量行 NULL = 未知，按「不许拒接」处理）。
        assignSource:
            r.assign_source === 'human-direct' || r.assign_source === 'human-board' || r.assign_source === 'employee'
                ? r.assign_source
                : null,
        askState: r.ask_state === 'waiting' ? 'waiting' : null,
        askQuestion: r.ask_question == null ? null : String(r.ask_question),
        askedAt: r.asked_at == null ? null : Number(r.asked_at),
        askedTo: r.asked_to === 'lead' || r.asked_to === 'human' ? r.asked_to : null,
        // 任务↔会话隔离（2026-11-04）：来源会话种类/键；脏值一律归 null（按无来源处理）。
        originKind:
            r.origin_kind === 'chat' || r.origin_kind === 'team' || r.origin_kind === 'task'
                ? (r.origin_kind as 'chat' | 'team' | 'task')
                : null,
        originKey: r.origin_kind == null || r.origin_key == null ? null : String(r.origin_key),
        // 2026-12-03 材料溯源（不是依赖链）：老库/脏值归空数组。
        sourceRefTaskIds: parseJsonArray(String(r.source_ref_task_ids ?? '[]')).filter((x) => UUID_RE.test(x)),
        // 2026-11-22 转派/协办关系；脏值一律归 null（按普通任务处理）。
        delegateKind:
            r.delegate_kind === 'forward' || r.delegate_kind === 'assist' ? r.delegate_kind : null,
        parentTaskId: r.parent_task_id == null ? null : String(r.parent_task_id),
        delegatedFromOwnerId: r.delegated_from_owner_id == null ? null : String(r.delegated_from_owner_id),
        updatedAt: Number(r.updated_at),
        // 老库（V3 迁移前）缺列 / 补列为 NULL 时回落 updated_at，不让心跳信号变成 0。
        activityAt: r.activity_at == null ? Number(r.updated_at) : Number(r.activity_at),
        stateChangedAt: r.state_changed_at == null ? Number(r.updated_at) : Number(r.state_changed_at),
    }
}

function staleError(id: string, expected: number, actual: number): Error {
    return new Error(`[dasep-storage] ${TEAM_TASK_STALE_REVISION}: 任务 ${id} 已被他人更新（expected revision ${expected}，actual ${actual}）`)
}

/** 创建共享任务板 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export interface TaskBoardStoreOptions {
    /**
     * F5（2026-10-31）回收冷却时长（ms，现读现取 —— 设置页改完下一轮即生效）。
     *
     * 为什么由外部注入而不是 DAO 自己读配置：domain/db 层保持零配置依赖（可单测），
     * 策略值由装配层（index.ts）从 `employeeModule.sla.reclaimCooldownMinutes` 换算后提供。
     * 缺省/返回 0 = 不冷却（向后兼容：老调用点行为不变）。
     */
    reclaimCooldownMs?: () => number
}

/**
 * 开一条「执行历史」（2026-11-26）。
 *
 * 独立函数而不是对象方法：`claim()` 内部也要用它（开工即记一次执行），
 * 而工厂返回的是对象字面量，方法之间互相调用没有 `this` 可用。
 */
async function insertAttempt(
    db: IAppDb,
    input: { taskId: string; employeeId: string | null; sessionId?: string | null; source?: string },
): Promise<TaskAttempt> {
    const rows = await db.query<{ n: number | null }>(
        'SELECT MAX(attempt_no) AS n FROM dasep_task_attempt WHERE task_id = ?',
        [input.taskId],
    )
    const attemptNo = Number(rows[0]?.n ?? 0) + 1
    const id = randomUUID()
    const startedAt = Date.now()
    const source = input.source ?? 'claim'
    await db.exec(
        'INSERT INTO dasep_task_attempt (id, task_id, employee_id, session_id, attempt_no, started_at, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, input.taskId, input.employeeId, input.sessionId ?? null, attemptNo, startedAt, source],
    )
    return {
        id,
        taskId: input.taskId,
        employeeId: input.employeeId,
        sessionId: input.sessionId ?? null,
        attemptNo,
        startedAt,
        endedAt: null,
        outcome: null,
        error: null,
        source,
    }
}

export function createTaskBoardStore(db: IAppDb, opts?: TaskBoardStoreOptions): ITaskBoardStore {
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
        // 只统计「在飞」的任务（2026-11-09 修复）：之前是 team_id 全量 COUNT，
        // 已完成 / 已叫停 / 死信这些终态历史也算配额 —— 团队累计建满 256 条后
        // 就再也发不出任务，只能人工逐条删历史。上限的语义应该是「同时在办的上限」。
        const rows = await db.query<{ n: number }>(
            "SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ? AND status IN ('pending', 'in_progress')",
            [teamId],
        )
        if (rows.length > 0 && rows[0]!.n >= TASK_LIMIT) {
            throw new Error(`[dasep-storage] 团队 ${teamId} 进行中的任务数已达上限 ${TASK_LIMIT}`)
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
        // B7（2026-11-09）：原来是 `db.exec(UPDATE)` + `db.query('SELECT changes()')` 两条语句。
        // node:sqlite 的 exec/query 都是 async，`await` 之间是一个微任务让出点 —— 同一连接上
        // 另一个 RPC 的写入可以插进来，这里就可能读到**别人的**影响行数：0 行被误判成成功
        // （CAS 失效、旧副本覆盖新值），或本来成功却被误报 stale。
        // 改成 `UPDATE ... RETURNING revision`：更新与结果在同一个同步语句里返回，
        // 拿到的永远是本次 UPDATE 自己的影响行，中间没有让出点。
        const affected = await db.query<{ revision: number }>(`${sql} RETURNING revision`, params)
        if (affected.length === 0) {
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

    /**
     * 任务结算后的收尾：投影（TEAM.md / SELF.md）+ 常驻职责事件。
     *
     * **`complete` 与 `acceptReview` 共用这一段** —— 两条路都通向「任务真的结束了」，
     * 差别只在「谁宣布结束」（员工打勾 vs 人点头）。复制两份的话，迟早一条路记得投影、
     * 另一条忘了，团队记忆里就会出现「完成了但没进 TEAM.md」的诡异缺口。
     */
    async function settleCompleted(task: TeamTask): Promise<void> {
        // 零成本投影：任务完成 → 用任务板真源重写团队 TEAM.md（best-effort，不阻塞返回）。
        void projectTeamStateFromBoard(db, task.teamId)
        // 零成本蒸馏：同时重写**负责人**的 SELF.md（「我最近完成」多了一条）。
        // 关闭长期记忆的员工在投影函数内部被跳过（不偷偷积累）。
        if (task.ownerId !== null) void projectEmployeeSelfFromBoard(db, task.ownerId)
        // G1：任务完成 → 投一条事件给订阅了 task.completed 的常驻职责（内部不抛，旁路）。
        await enqueueRoutineEvent(db, {
            kind: 'task.completed',
            teamId: task.teamId,
            refId: task.id,
            title: task.title,
        })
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
            const createdAt = await nextMonotonicTs(db, 'task')
            const dispatchState = input.dispatchState === 'proposed' ? 'proposed' : null
            // 任务↔会话隔离（2026-11-04）：来源会话绑定，成对落库（只给键不给种类 = 视为脏参数，丢弃）。
            const originKind =
                input.originKind === 'chat' || input.originKind === 'team' || input.originKind === 'task'
                    ? input.originKind
                    : null
            const originKey =
                originKind !== null && typeof input.originKey === 'string' && input.originKey.trim() !== ''
                    ? input.originKey.trim()
                    : null
            // 2026-11-22 转派/协办关系：assist 子任务挂原任务；forward 记转出方。
            const delegateKind =
                input.delegateKind === 'forward' || input.delegateKind === 'assist' ? input.delegateKind : null
            const parentTaskId =
                input.parentTaskId !== undefined && UUID_RE.test(input.parentTaskId) ? input.parentTaskId : null
            const delegatedFromOwnerId =
                input.delegatedFromOwnerId !== undefined && UUID_RE.test(input.delegatedFromOwnerId)
                    ? input.delegatedFromOwnerId
                    : null
            // 2026-12-01 指派来源：只认三个合法值，脏参数一律落 NULL（= 未知，按不许拒接处理）。
            const assignSource =
                input.assignSource === 'human-direct' || input.assignSource === 'human-board' || input.assignSource === 'employee'
                    ? input.assignSource
                    : null
            // 2026-12-03 材料溯源：只收同团队合法 UUID，脏值 / 跨团队 id 静默丢弃
            // （它不是执行依赖，绝不能因为模型幻觉一个 id 就把整批派发搞挂）。
            const sourceRefTaskIds: string[] = []
            for (const id of input.sourceRefTaskIds ?? []) {
                if (!UUID_RE.test(id)) continue
                const rows = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task WHERE id = ? AND team_id = ?', [id, input.teamId])
                if (rows[0]?.n === 1 && !sourceRefTaskIds.includes(id)) sourceRefTaskIds.push(id)
            }
            try {
                await db.exec(
                    `INSERT INTO dasep_task (id, team_id, title, description, status, owner_id, blocked_by, write_scopes, revision, source_key, dispatch_state, origin_kind, origin_key, delegate_kind, parent_task_id, delegated_from_owner_id, assign_source, source_ref_task_ids, created_at, updated_at, activity_at, state_changed_at)
                     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [id, input.teamId, input.title.trim(), description, ownerId, JSON.stringify(blockedBy), JSON.stringify(input.writeScopes ?? []), sourceKey, dispatchState, originKind, originKey, delegateKind, parentTaskId, delegatedFromOwnerId, assignSource, JSON.stringify(sourceRefTaskIds), createdAt, createdAt, createdAt, createdAt],
                )
            } catch (err) {
                logCatch(log(), { ...WHERE, fn: 'create' }, err, { sourceKey })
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

        async listByTeams(teamIds) {
            // P1-2：多团队批量拉取（IN 查询），把「按团队数扇出」收敛为单次调用。空/非法 id 直接回落空（不报错）。
            const ids = (teamIds ?? []).filter((x) => typeof x === 'string' && UUID_RE.test(x))
            if (ids.length === 0) return []
            const placeholders = ids.map(() => '?').join(', ')
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TASK_COLS} FROM dasep_task WHERE team_id IN (${placeholders}) ORDER BY created_at ASC, id ASC`,
                ids,
            )
            return rows.map(rowToTask)
        },

        async listByIds(ids) {
            // 卡片按「某一次派发批次」取任务：非法 id 静默丢弃（历史卡片里的脏 id 不该让整张卡报错）。
            const clean = (ids ?? []).filter((x) => typeof x === 'string' && UUID_RE.test(x))
            if (clean.length === 0) return []
            // 去重：同一批里理论上不会重复，但结果里出现两次会让卡片重复渲染同一行。
            const uniq = Array.from(new Set(clean))
            const placeholders = uniq.map(() => '?').join(', ')
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TASK_COLS} FROM dasep_task WHERE id IN (${placeholders}) ORDER BY created_at ASC, id ASC`,
                uniq,
            )
            return rows.map(rowToTask)
        },

        async countInProgressByOwner(employeeId) {
            // P1-4：停用前置校验。只数真正在跑的（in_progress 且未取消），
            // pending 不算——那是「还没开工」，停用后交给 Lead 改派即可。
            if (typeof employeeId !== 'string' || !UUID_RE.test(employeeId)) return 0
            const rows = await db.query<{ n: number }>(
                "SELECT COUNT(*) AS n FROM dasep_task WHERE owner_id = ? AND status = 'in_progress' AND cancelled_at IS NULL",
                [employeeId],
            )
            return rows.length > 0 ? (rows[0]!.n ?? 0) : 0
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
            if (patch.ownerId !== undefined) {
                // 换人：校验「是在职员工」（与派单同一套判据），不校验 status（调用方管，见 TeamTaskPatch 注释）。
                assertValidTaskId(patch.ownerId)
                await assertOwnerClaimable(patch.ownerId)
                sets.push('owner_id = ?')
                params.push(patch.ownerId)
            }
            if (patch.delegatedFromOwnerId !== undefined) {
                sets.push('delegated_from_owner_id = ?')
                params.push(patch.delegatedFromOwnerId)
            }
            if (patch.delegateKind !== undefined) {
                sets.push('delegate_kind = ?')
                params.push(patch.delegateKind)
            }
            if (sets.length === 0) return (await get(id))! // 空补丁：幂等返回当前快照
            sets.push('revision = revision + 1')
            sets.push('updated_at = strftime(\'%s\',\'now\') * 1000')
            params.push(id, expectedRevision)
            // 状态守卫：只允许在飞任务（pending/in_progress）改补丁 —— 2026-11-07 后
            // completed / cancelled / dead_letter 都是独立终态，被 IN 条件一次性排除。
            // （标题/负责人/说明/blockedBy/writeScopes）—— 否则已完成任务可被改挂新负责人、状态机被绕过。
            // 所有正常补丁（改标题/换人/答复改说明）都发生在 pending/in_progress，不受影响。
            return casUpdate(
                id,
                expectedRevision,
                `UPDATE dasep_task SET ${sets.join(', ')} WHERE id = ? AND revision = ? AND status IN ('pending','in_progress') AND cancelled_at IS NULL`,
                params,
            )
        },

        async claim(id, expectedRevision, employeeId, callOpts) {
            assertValidTaskId(id)
            assertValidTaskId(employeeId)
            await assertOwnerClaimable(employeeId)
            // 串行依赖闸门：被前置任务阻塞（前置未完成）的任务不得认领/开工，
            // 否则串行链会同时启动、blockedBy 退化成装饰。前置全部 completed 才放行
            // （串行靠「完成钩子」在依赖完成后自动解锁并投喂）。
            const task = await get(id)
            if (task === undefined) throw new Error(`[dasep-storage] 任务不存在: ${id}`)
            // 派发确认闸门（2026-11-01）：真人还没点头的任务不许认领 —— 这是「人工确认后才真正分发」
            // 的唯一硬约束。拒绝态（rejected）已经是终态（status='cancelled'），走不到这里。
            if (task.dispatchState === 'proposed') {
                throw new Error(`[dasep-storage] 任务「${task.title}」还在等真人确认派发，暂不可认领/开工`)
            }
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
            // F5（2026-10-31）回收冷却闸门：刚被 SLA 回收的任务，**原负责人**在冷却窗口内不得再认领。
            // 挡的是「认领 → 超时 → 回收 → 立刻又认领」的死循环（看门狗回收等于白做）。
            // 只约束原负责人：换人接手（Lead 改派 / 同事接力）不受影响 —— 那是正确解法。
            // 2026-12-07：per-call 豁免 —— Lead 主动改派 / 改派意图超时兜底退回原负责人时，
            // 那是明确决策，不该被这道防「自动认领→超时→回收→立刻又自动认领」死循环的闸门拦死。
            const cooldownMs = callOpts?.bypassReclaimCooldown === true ? 0 : (opts?.reclaimCooldownMs?.() ?? 0)
            if (
                cooldownMs > 0 &&
                task.lastReclaimOwnerId !== null &&
                task.lastReclaimOwnerId === employeeId &&
                task.lastReclaimedAt !== null &&
                Date.now() - task.lastReclaimedAt < cooldownMs
            ) {
                const leftMin = Math.max(1, Math.ceil((cooldownMs - (Date.now() - task.lastReclaimedAt)) / 60_000))
                throw new Error(`[dasep-storage] 任务「${task.title}」刚被超时回收（原负责人就是你），冷却中还需约 ${leftMin} 分钟。请改由他人接手，或稍后再试。`)
            }
            // 状态机：仅 pending 可 claim；CAS 在 UPDATE 条件里一起判。
            // `dispatch_state` 条件与上面那道显式检查重复 —— 故意的：上面给的是能看懂的错，
            // 这里挡的是「检查通过后、UPDATE 之前」被驳回/重提的并发窗口。
            // 2026-11-26：认领 = 新一轮开始 → 失败计数与最近错误清零（历史留在 dasep_task_attempt）。
            // 否则「退回待认领 → 再次认领」会带着上一次的 retry_count，第一次失败就直接被判耗尽。
            const sql = "UPDATE dasep_task SET status = 'in_progress', owner_id = ?, claimed_at = strftime('%s','now') * 1000, retry_count = 0, last_error = NULL, revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000, state_changed_at = strftime('%s','now') * 1000 WHERE id = ? AND revision = ? AND status = 'pending' AND (dispatch_state IS NULL OR dispatch_state = 'approved')"
            const claimed = await casUpdate(id, expectedRevision, sql, [employeeId, id, expectedRevision], '不允许认领（须 pending 且已确认派发）')
            // 2026-11-26 用户口径：认领之后要有「每一次执行」的历史 —— 开工即落一条 attempt，
            // 结束（跑通/失败/叫停/截断）时由 finishAttempt 收口。历史写失败不阻断开工。
            try {
                await insertAttempt(db, { taskId: id, employeeId, source: 'claim' })
            } catch (err) {
                log().warn('记录任务执行历史失败（不影响开工）', {
                    where: `${WHERE.file}#claim().insertAttempt`,
                    fields: { taskId: id, employeeId, error: err instanceof Error ? err.message : String(err) },
                })
            }
            return claimed
        },

        async release(id, expectedRevision) {
            assertValidTaskId(id)
            // 退回待认领 = 这一轮交付一并作废（不然新认领的人接手时看到「已交付待验收」会莫名其妙，
            // 而且 submit 会因为 review_state 还是 submitted 直接拒掉他）。
            // 2026-11-09：交付小结同属「这一轮的交付」，一并清空（新负责人看到的应是干净任务）。
            const sql =
                "UPDATE dasep_task SET status = 'pending', owner_id = NULL, claimed_at = NULL, " +
                'review_state = NULL, submitted_at = NULL, reviewed_at = NULL, reviewed_by = NULL, review_note = NULL, result_summary = NULL, ' +
                // 换人接手不继承上一任的等待态（问题问的是上一任卡在哪，对新负责人没有意义）。
                'ask_state = NULL, ask_question = NULL, asked_at = NULL, asked_to = NULL, ' +
                "revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000, state_changed_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status = 'in_progress'"
            return casUpdate(id, expectedRevision, sql, [id, expectedRevision], '不允许释放（须 in_progress）')
        },

        async reassign(id, expectedRevision, newOwnerId, assignSource) {
            assertValidTaskId(id)
            assertValidTaskId(newOwnerId)
            // 与 claim 同一条判据：目标必须是在职员工（停用的人接手 = 投喂直接被拒，任务静默停住）。
            await assertOwnerClaimable(newOwnerId)
            // 2026-12-01：换人同时刷新「指派来源」—— 拒接闸门按它决定能不能改派。
            // 不传（旧调用方）→ 保持原值，绝不悄悄把来源抹成 NULL 让真人指派的活变可拒。
            const src =
                assignSource === 'human-direct' || assignSource === 'human-board' || assignSource === 'employee'
                    ? assignSource
                    : null
            // in_progress 换人 = 交接：`claimed_at` 从这里重新计时（不重置的话新人一接手就可能
            // 判 overdue 被回收 —— 他还没动手就先背了前任的账）。pending 没开工，claimed_at 本就是 NULL。
            // 等待态一并清掉：那条求助问的是**前任**卡在哪，对新负责人没有意义；
            // 留着会让新任务带着「等待答复」进 SLA 跳过名单，谁都不催 → 静默停住。
            // 待验收（submitted）由 WHERE 拒掉：活已经交完，换执行人没有意义，要先打回。
            const sql =
                'UPDATE dasep_task SET owner_id = ?, ' +
                'assign_source = COALESCE(?, assign_source), ' +
                "claimed_at = CASE WHEN status = 'in_progress' THEN strftime('%s','now') * 1000 ELSE claimed_at END, " +
                'ask_state = NULL, ask_question = NULL, asked_at = NULL, asked_to = NULL, ' +
                "revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status IN ('pending','in_progress') " +
                "AND (review_state IS NULL OR review_state <> 'submitted')"
            return casUpdate(
                id,
                expectedRevision,
                sql,
                [newOwnerId, src, id, expectedRevision],
                '不允许改派（已完成 / 已叫停 / 待验收的任务不能换负责人）',
            )
        },

        async recordReclaim(id, expectedRevision) {
            // F5：SLA 回收 = 退回待认领 + 记账（次数 +1、记录原负责人与时刻）。
            // last_reclaim_owner_id 取**当前** owner_id（UPDATE 里用列引用，避免先读后写的竞态）。
            assertValidTaskId(id)
            const sql =
                "UPDATE dasep_task SET status = 'pending', owner_id = NULL, claimed_at = NULL, " +
                'last_reclaim_owner_id = owner_id, ' +
                'ask_state = NULL, ask_question = NULL, asked_at = NULL, asked_to = NULL, ' +
                "last_reclaimed_at = strftime('%s','now') * 1000, reclaim_count = reclaim_count + 1, " +
                "revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000, state_changed_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status = 'in_progress' AND review_state IS NULL"
            return casUpdate(id, expectedRevision, sql, [id, expectedRevision], '不允许回收（须 in_progress）')
        },

        async complete(id, expectedRevision, summary) {
            assertValidTaskId(id)
            // 待验收（review_state='submitted'）**不能**走 complete：那会把 status 直接置 completed，
            // 而 review_state 还挂着 submitted —— 库里出现「已完成 + 待验收」的矛盾态，
            // 且因绕过 acceptReview 而**不会解锁下游**（下游永远 pending，谁也不知道为什么）。
            // 验收档关闭（reviewMode=off）时不会有 submitted，这条守卫对旧行为零影响。
            //
            // 2026-11-09：带 summary 时落 result_summary（验收关闭路径也只有这一处能写交付小结）。
            const summaryText = typeof summary === 'string' && summary.trim() !== '' ? summary.trim() : null
            const summaryCol = summary === undefined ? '' : 'result_summary = ?, '
            const sql =
                "UPDATE dasep_task SET status = 'completed', " + summaryCol + "ask_state = NULL, ask_question = NULL, asked_at = NULL, asked_to = NULL, revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000, state_changed_at = strftime('%s','now') * 1000 WHERE id = ? AND revision = ? AND status IN ('pending','in_progress') AND (review_state IS NULL OR review_state <> 'submitted')"
            const params: unknown[] = summary === undefined ? [id, expectedRevision] : [summaryText, id, expectedRevision]
            const task = await casUpdate(
                id,
                expectedRevision,
                sql,
                params,
                '不允许完成（须 pending/in_progress，且不能处于待验收 —— 待验收请走验收通过）',
            )
            await settleCompleted(task)
            return task
        },

        async submit(id, expectedRevision, summary) {
            assertValidTaskId(id)
            const at = await nextMonotonicTs(db, 'task')
            // 交付 = 登记「活我交了」，status 一动不动（员工还在岗，等的只是点头）。
            // `review_state='rejected'` 也允许再次交付 —— 打回后改完重新提，是同一个动作。
            // 上一轮的验收痕迹（reviewed_at/by/note）一并清空：那是「上一次」的结论，
            // 留着会让新一轮的待验收看起来像「已经有人看过了」。
            // 2026-11-09：交付小结落独立列（result_summary）—— 此前只进 checkpoint，下一次
            // task_progress 就覆盖掉了，任务结案后无从回溯。不传 summary = 不动该列。
            const summaryText = typeof summary === 'string' && summary.trim() !== '' ? summary.trim() : null
            const summaryCol = summary === undefined ? '' : 'result_summary = ?, '
            const sql =
                "UPDATE dasep_task SET review_state = 'submitted', submitted_at = ?, " + summaryCol + 'reviewed_at = NULL, ' +
                'reviewed_by = NULL, review_note = NULL, ' +
                // 交付即出口：等待答复的挂起一并清掉，否则详情页会同时显示「待验收」和「等待答复」。
                'ask_state = NULL, ask_question = NULL, asked_at = NULL, asked_to = NULL, ' +
                'revision = revision + 1, ' +
                "updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status IN ('pending','in_progress') " +
                "AND (review_state IS NULL OR review_state = 'rejected')"
            const params: unknown[] = summary === undefined ? [at, id, expectedRevision] : [at, summaryText, id, expectedRevision]
            return casUpdate(id, expectedRevision, sql, params, '不允许交付（须进行中且未交付/未待验收）')
        },

        async acceptReview(id, expectedRevision, by, note) {
            assertValidTaskId(id)
            const at = await nextMonotonicTs(db, 'task')
            const cleanNote = typeof note === 'string' && note.trim() !== '' ? note.trim() : null
            const sql =
                "UPDATE dasep_task SET status = 'completed', review_state = 'accepted', reviewed_at = ?, " +
                "reviewed_by = ?, review_note = ?, revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000, state_changed_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status = 'in_progress' AND review_state = 'submitted'"
            const task = await casUpdate(id, expectedRevision, sql, [at, by, cleanNote, id, expectedRevision], '不允许验收通过（须待验收）')
            await settleCompleted(task)
            return task
        },

        async rejectReview(id, expectedRevision, by, reason) {
            assertValidTaskId(id)
            const at = await nextMonotonicTs(db, 'task')
            const note = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : '未通过验收（未写明原因）'
            // 打回 = 重新派活：claimed_at 刷新，否则跑了两小时的任务打回后立刻会被判 overdue
            // （SLA 看 startedAt 到现在多久，而它并不知道中间「等人点头」那段不该算在员工头上）。
            const sql =
                "UPDATE dasep_task SET review_state = 'rejected', reviewed_at = ?, reviewed_by = ?, " +
                'review_note = ?, last_error = ?, submitted_at = NULL, ' +
                'ask_state = NULL, ask_question = NULL, asked_at = NULL, asked_to = NULL, ' +
                "claimed_at = strftime('%s','now') * 1000, revision = revision + 1, " +
                "updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status = 'in_progress' AND review_state = 'submitted'"
            return casUpdate(id, expectedRevision, sql, [at, by, note, note, id, expectedRevision], '不允许打回（须待验收）')
        },

        async listPendingReview(limit) {
            const n = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 100
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TASK_COLS} FROM dasep_task WHERE review_state = 'submitted' ORDER BY submitted_at ASC LIMIT ?`,
                [n],
            )
            return rows.map(rowToTask)
        },

        async listPendingDispatch(limit, teamId) {
            const n = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 100
            // 2026-12-01：可选团队过滤（群聊待确认条按当前团队拉取）。不带 → 全库（任务板角标口径）。
            const scoped = typeof teamId === 'string' && teamId.trim() !== ''
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TASK_COLS} FROM dasep_task WHERE dispatch_state = 'proposed' AND status = 'pending' AND cancelled_at IS NULL` +
                    (scoped ? ' AND team_id = ?' : '') +
                    ' ORDER BY created_at ASC LIMIT ?',
                scoped ? [teamId, n] : [n],
            )
            return rows.map(rowToTask)
        },

        async approveDispatch(id, expectedRevision) {
            assertValidTaskId(id)
            // 只摘闸，不动 status：认领与投喂在调用方（要先看 blockedBy 满不满足）。
            const sql =
                "UPDATE dasep_task SET dispatch_state = 'approved', revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status = 'pending' AND dispatch_state = 'proposed'"
            return casUpdate(id, expectedRevision, sql, [id, expectedRevision], '不允许批准派发（须待派发）')
        },

        async rejectDispatch(id, expectedRevision, reason) {
            assertValidTaskId(id)
            const at = await nextMonotonicTs(db, 'task')
            const note = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : '未通过派发确认（未写明原因）'
            const checkpoint: TeamTaskCheckpoint = { note, stage: 'dispatch-rejected', at }
            // 驳回 = 这张单作废：直接落 'cancelled'（与叫停同一个受控中断终态），
            // 再加 dispatch_state='rejected' 让面板能区分「人否掉的草案」与「跑一半被叫停的活」。
            // 原因只写 checkpoint / last_error —— **不碰 review_note**：那是验收字段，
            // 混用会让详情页看起来「验收过并被驳回」，而这条任务从来没开工过。
            const sql =
                "UPDATE dasep_task SET status = 'cancelled', cancelled_at = ?, dispatch_state = 'rejected', " +
                'checkpoint = ?, last_error = ?, ' +
                "revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000, state_changed_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status = 'pending' AND dispatch_state = 'proposed'"
            return casUpdate(
                id,
                expectedRevision,
                sql,
                [at, JSON.stringify(checkpoint), note, id, expectedRevision],
                '不允许驳回派发（须待派发）',
            )
        },

        async ask(id, expectedRevision, question, askedTo) {
            assertValidTaskId(id)
            const q = typeof question === 'string' ? question.trim() : ''
            if (q === '') throw new Error('[dasep-storage] 求助内容不能为空')
            const at = await nextMonotonicTs(db, 'task')
            // 只允许在「真在执行」的任务上挂起：待验收（submitted）本身已经是「等人」，
            // 再叠一层求助会让两种等待混在一起，答复方不知道该回哪一个。
            // 重复调用 = 覆盖问题（员工补充信息时比分两次提问自然），`asked_at` 随之刷新 ——
            // 这意味着前面那段等待会被重新算进员工头上；但补充提问本身就说明他在推进，
            // 而且真卡着不动的任务会由超时兜底接走，不至于无声无息。
            const sql =
                "UPDATE dasep_task SET ask_state = 'waiting', ask_question = ?, asked_at = ?, asked_to = ?, " +
                "revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status = 'in_progress' AND (review_state IS NULL OR review_state = 'rejected')"
            return casUpdate(id, expectedRevision, sql, [q, at, askedTo, id, expectedRevision], '不允许发起求助（须进行中且未交付）')
        },

        async answerAsk(id, expectedRevision) {
            assertValidTaskId(id)
            // 顺延 `claimed_at`：把「等人答复」这段从任务耗时里剔掉。不做这一步，
            // 等了两天的任务一恢复就被判 overdue 直接回收 —— 员工等指示反而被判超时，
            // 是这套流程最容易得罪人的一种错。
            // SQLite 的 UPDATE 右侧一律读**旧行值**，所以 claimed_at 与 asked_at 同时引用是安全的。
            const sql =
                "UPDATE dasep_task SET ask_state = NULL, ask_question = NULL, asked_at = NULL, asked_to = NULL, " +
                "claimed_at = CASE WHEN claimed_at IS NULL OR asked_at IS NULL THEN claimed_at " +
                "ELSE claimed_at + (strftime('%s','now') * 1000 - asked_at) END, " +
                "revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND ask_state = 'waiting'"
            return casUpdate(id, expectedRevision, sql, [id, expectedRevision], '不允许答复（任务不在等待答复中）')
        },

        async listWaitingAsk(limit) {
            const n = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 100
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TASK_COLS} FROM dasep_task WHERE ask_state = 'waiting' AND status = 'in_progress' AND cancelled_at IS NULL ORDER BY asked_at ASC LIMIT ?`,
                [n],
            )
            return rows.map(rowToTask)
        },

        async cancel(id, expectedRevision, reason) {            assertValidTaskId(id)
            const at = await nextMonotonicTs(db, 'task')
            const note = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : '已叫停'
            const checkpoint: TeamTaskCheckpoint = { note, stage: 'cancelled', at }
            // 2026-11-07 终态分离：叫停直接落 'cancelled'，不再伪装成 completed。
            // 这样「完成数统计」「看板历史」「工具层已完成判据」都不会把放弃算成做完；
            // cancelled_at 仍写（记时刻 + 兼容旧前端渲染）。
            // 新终态自动被所有 status IN ('pending','in_progress') 的写入/查询排除。
            const sql =
                "UPDATE dasep_task SET status = 'cancelled', cancelled_at = ?, checkpoint = ?, " +
                'review_state = NULL, submitted_at = NULL, reviewed_at = NULL, reviewed_by = NULL, review_note = NULL, ' +
                'ask_state = NULL, ask_question = NULL, asked_at = NULL, asked_to = NULL, ' +
                "revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000, state_changed_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status IN ('pending','in_progress')"
            const task = await casUpdate(id, expectedRevision, sql, [at, JSON.stringify(checkpoint), id, expectedRevision], '不允许叫停（任务已结算）')
            // 零成本投影：叫停也是终态 → 同步重投影（已完成段会标注「已叫停」）。
            void projectTeamStateFromBoard(db, task.teamId)
            // 零成本蒸馏：负责人 SELF.md 同样要反映「这条被叫停了」。
            if (task.ownerId !== null) void projectEmployeeSelfFromBoard(db, task.ownerId)
            // G1：叫停 → 投一条事件（订阅 task.cancelled 的职责可据此做复盘/补位）。
            await enqueueRoutineEvent(db, {
                kind: 'task.cancelled',
                teamId: task.teamId,
                refId: task.id,
                title: task.title,
                detail: { reason: note },
            })
            return task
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
            // 只允许在飞任务记录进度（completed/cancelled/dead_letter 终态一律拒绝 → 状态机错误）
            const sql = `UPDATE dasep_task SET ${sets.join(', ')} WHERE id = ? AND revision = ? AND status IN ('pending','in_progress')`
            params.push(id, expectedRevision)
            return casUpdate(id, expectedRevision, sql, params, '任务已结算（completed/已删），不能再记录进度')
        },

        // ---------- 任务执行历史（2026-11-26） ----------
        /**
         * 开一次执行。认领/重试/重派都该先调它（`claim` 内部已自动记 claim 那一次）。
         * `source='retry'` 用于「上一轮失败、系统自动再来一次」——与真人重新认领区分开。
         */
        async startAttempt(input) {
            assertValidTaskId(input.taskId)
            return insertAttempt(db, input)
        },

        /**
         * 收口「该任务最近一条还没结束的执行」。
         *
         * 幂等：没有未结束的执行就返回 false（一轮里多次终态事件不会重复关同一条）。
         */
        async finishAttempt(input) {
            assertValidTaskId(input.taskId)
            const rows = await db.query<{ id: string }>(
                'SELECT id FROM dasep_task_attempt WHERE task_id = ? AND ended_at IS NULL ORDER BY started_at DESC, attempt_no DESC LIMIT 1',
                [input.taskId],
            )
            const row = rows[0]
            if (row === undefined) return false
            await db.exec(
                'UPDATE dasep_task_attempt SET ended_at = ?, outcome = ?, error = ?, session_id = COALESCE(?, session_id) WHERE id = ?',
                [Date.now(), input.outcome, input.error ?? null, input.sessionId ?? null, row.id],
            )
            return true
        },

        /** 全部执行历史（开始时间升序、同刻按 attempt_no 升序）。 */
        async listAttempts(taskId) {
            assertValidTaskId(taskId)
            const rows = await db.query<{
                id: string
                task_id: string
                employee_id: string | null
                session_id: string | null
                attempt_no: number
                started_at: number
                ended_at: number | null
                outcome: string | null
                error: string | null
                source: string
            }>(
                'SELECT id, task_id, employee_id, session_id, attempt_no, started_at, ended_at, outcome, error, source FROM dasep_task_attempt WHERE task_id = ? ORDER BY started_at ASC, attempt_no ASC',
                [taskId],
            )
            return rows.map((r) => ({
                id: String(r.id),
                taskId: String(r.task_id),
                employeeId: r.employee_id === null ? null : String(r.employee_id),
                sessionId: r.session_id === null ? null : String(r.session_id),
                attemptNo: Number(r.attempt_no),
                startedAt: Number(r.started_at),
                endedAt: r.ended_at === null ? null : Number(r.ended_at),
                outcome: r.outcome === null ? null : (String(r.outcome) as TaskAttemptOutcome),
                error: r.error === null ? null : String(r.error),
                source: String(r.source),
            }))
        },

        /**
         * 批量统计执行次数（任务板列表「执行 N 次」）。
         *
         * 一次 IN 查询拿全页，不给每行发一条 RPC；400 一块避开 SQLite 变量上限。
         * 只统计真实存在的任务 id；查不到的返回 0（由调用方决定是否显示徽章）。
         */
        async countAttempts(taskIds) {
            const out: Record<string, number> = {}
            const ids = [...new Set(taskIds.filter((id) => id !== ''))]
            if (ids.length === 0) return out
            for (let i = 0; i < ids.length; i += 400) {
                const chunk = ids.slice(i, i + 400)
                const marks = chunk.map(() => '?').join(',')
                const rows = await db.query<{ task_id: string; n: number }>(
                    `SELECT task_id, COUNT(*) AS n FROM dasep_task_attempt WHERE task_id IN (${marks}) GROUP BY task_id`,
                    chunk,
                )
                for (const r of rows) out[String(r.task_id)] = Number(r.n)
            }
            return out
        },

        async remove(id) {
            assertValidTaskId(id)
            await db.exec('DELETE FROM dasep_task WHERE id = ?', [id])
            const after = await db.query<{ n: number }>('SELECT changes() AS n')
            return after.length > 0 && after[0]!.n > 0
        },

        async listInProgressForSla(limit = 100) {
            // 待验收（review_state='submitted'）**不进来**：那不是员工卡住，是等真人点头。
            // 放进来会被判 stale → 催员工「请回报进度」，而员工早就交付了 —— 催促打给了错的人。
            // 这类任务的时限由「超时自动通过」那条路兜（见 index.ts 的 tick）。
            // 等待答复（ask_state='waiting'）同理：他确实在等人回话，催他等于催一个正确的人做错的事。
            // 恢复那一刻由 answerAsk 顺延 claimed_at，超时计时从答复后重新起算。
            //
            // L8（2026-11-09）：排序改「未评级优先」。原来纯按 activity_at 升序 → 一批早就被判
            // stale 的任务（它们不再产出、activity_at 永远最旧）会占满每一轮的 LIMIT，
            // 新卡住的任务根本轮不到评估（督导盲区）。未评级（sla_state IS NULL）先扫、再按最久未动。
            const n = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100
            const rows = await db.query<Record<string, unknown>>(
                'SELECT ' + TASK_COLS + " FROM dasep_task WHERE status = 'in_progress' AND owner_id IS NOT NULL AND dead_letter = 0 AND (review_state IS NULL OR review_state = 'rejected') AND (ask_state IS NULL OR ask_state <> 'waiting') " +
                'ORDER BY CASE WHEN sla_state IS NULL THEN 0 ELSE 1 END, activity_at ASC LIMIT ?',
                [n],
            )
            return rows.map(rowToTask)
        },

        async listStalePending(olderThanTs, limit) {
            // L5：pending 是唯一「派下去了但没人开工」的状态。proposed（等人批准）也算 ——
            // 它同样会老，只是催的对象不同（tick 里分流）。activity_at 为空的历史行退到 created_at。
            const n = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100
            const rows = await db.query<Record<string, unknown>>(
                'SELECT ' + TASK_COLS + " FROM dasep_task WHERE status = 'pending' AND cancelled_at IS NULL AND COALESCE(activity_at, created_at) < ? " +
                'ORDER BY created_at ASC LIMIT ?',
                [olderThanTs, n],
            )
            return rows.map(rowToTask)
        },

        async markPendingNudge(id, at) {
            assertValidTaskId(id)
            // 旁路列：不参与 CAS（催办不是业务动作，不能把别人的 revision 顶掉）。
            await db.exec('UPDATE dasep_task SET pending_nudge_at = ? WHERE id = ? AND status = ?', [at, id, 'pending'])
            const after = await db.query<{ n: number }>('SELECT changes() AS n')
            return after.length > 0 && after[0]!.n > 0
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

        async listForFaultLoop(limit = 100) {
            // S35 容错闭环：在飞任务里「已记录失败（last_error 非空）且未转死信」的，按最后活动升序。
            // 等待答复的不进来：那是等人回话，不是任务在失败循环里打转（重试判定对它没有意义）。
            // L8：上限抬到 500（默认 100），避免一轮扫不完时最新失败永远排不上队。
            const n = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${TASK_COLS} FROM dasep_task WHERE status = 'in_progress' AND last_error IS NOT NULL AND dead_letter = 0 AND (ask_state IS NULL OR ask_state <> 'waiting') ORDER BY activity_at ASC LIMIT ?`,
                [n],
            )
            return rows.map(rowToTask)
        },

        async markDeadLetter(id, reason) {
            assertValidTaskId(id)
            // S35 容错闭环：死信 = **独立终态**（2026-11-07）。此前只置 dead_letter=1 而 status 仍是
            // in_progress，看板会把它当「还在跑」、统计也不进终态；现在直接落 'dead_letter'。
            // 不看 revision、不刷新 updated_at（与 setSlaState 同策略，避免与业务 CAS 打架）；
            // 但活动/状态时刻要记（这是一次真实的状态迁移）。
            // 仅对未结算任务（pending/in_progress）生效。
            const clean = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : 'failed'
            await db.exec(
                "UPDATE dasep_task SET status = 'dead_letter', dead_letter = 1, last_error = ?, activity_at = strftime('%s','now') * 1000, state_changed_at = strftime('%s','now') * 1000 WHERE id = ? AND status IN ('pending','in_progress')",
                [clean, id],
            )
            const after = await db.query<{ n: number }>('SELECT changes() AS n')
            return after.length > 0 && after[0]!.n > 0
        },

        async reviveForRetry(id, expectedRevision, ownerId) {
            assertValidTaskId(id)
            assertValidTaskId(ownerId)
            await assertOwnerClaimable(ownerId)
            // 2026-12-07 用户拍板：引用历史任务「重试」= 复活**原任务**，不新建一条标题叫「重试」的活。
            // 仅终态可复活（在飞任务的重试走已有自动重试/续轮，不在这里改状态）；
            // 清 dead_letter / cancelled_at / 交付与等待态 / last_error，让任务干净地重新开工。
            // retry_count 保留：它是累计失败次数（S35 看门狗按它判死信），清零会让统计失真；
            // 「执行 N 次」由 dasep_task_attempt 行记录，调用方随后 startAttempt(source='retry')。
            const sql =
                "UPDATE dasep_task SET status = 'in_progress', dead_letter = 0, cancelled_at = NULL, " +
                'owner_id = ?, claimed_at = strftime(\'%s\',\'now\') * 1000, last_error = NULL, ' +
                'review_state = NULL, submitted_at = NULL, reviewed_at = NULL, reviewed_by = NULL, review_note = NULL, result_summary = NULL, ' +
                'ask_state = NULL, ask_question = NULL, asked_at = NULL, asked_to = NULL, sla_state = NULL, ' +
                "revision = revision + 1, updated_at = strftime('%s','now') * 1000, activity_at = strftime('%s','now') * 1000, state_changed_at = strftime('%s','now') * 1000 " +
                "WHERE id = ? AND revision = ? AND status IN ('dead_letter','cancelled','completed')"
            const revived = await casUpdate(
                id,
                expectedRevision,
                sql,
                [ownerId, id, expectedRevision],
                '不允许复活重试（须终态：死信 / 已叫停 / 已完成）',
            )
            try {
                await insertAttempt(db, { taskId: id, employeeId: ownerId, source: 'retry' })
            } catch (err) {
                log().warn('复活重试记录执行历史失败（不影响开工）', {
                    where: `${WHERE.file}#reviveForRetry().insertAttempt`,
                    fields: { taskId: id, ownerId, error: String(err) },
                })
            }
            return revived
        },

        async touchActivity(id) {
            assertValidTaskId(id)
            // 旁路心跳：不看 revision（不与业务 CAS 打架）、不刷 state_changed_at / updated_at /
            // sla_state。只对在飞任务生效 —— 终态任务不该被一次迟到的回复「续命」。
            await db.exec(
                "UPDATE dasep_task SET activity_at = strftime('%s','now') * 1000 WHERE id = ? AND status = 'in_progress'",
                [id],
            )
            const after = await db.query<{ n: number }>('SELECT changes() AS n')
            return after.length > 0 && after[0]!.n > 0
        },
    }
}
