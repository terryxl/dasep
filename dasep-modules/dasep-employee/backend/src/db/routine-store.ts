/**
 * 常驻职责 DAO（G1，2026-11-01）—— dasep_employee_routine / dasep_employee_routine_event。
 *
 * 设计要点（改之前先看）：
 *  1. **频率 JSON 容错解析**：`frequency_json` 是前端/模型写入的结构，读时要能容忍脏值
 *     （缺字段 / 多余字段 / 空串）。解析失败一律当「没配频率」= 不排期，不抛 —— 一条坏
 *     职责不该让整个 60s 巡检 tick 挂掉。
 *  2. **`listDue` 只认 `enabled=1 AND next_run_at IS NOT NULL AND next_run_at <= now`**：
 *     不按 status 拦（进程重启可能残留 running，拦了就再也不跑），并发由调度器的 in-flight
 *     集合兜底（与 automation-scheduler 同款）。
 *  3. **事件先落盘再分发**：收口点只写 pending 行（一次 INSERT，事务内），分发与投喂在巡检
 *     tick 里做。这样 DSH 抖动不会把「任务完成」这种业务动作带崩，失败还能重试。
 */
import { randomUUID } from 'node:crypto'
import type {
    EmployeeRoutine,
    EmployeeRoutineInput,
    EmployeeRoutinePatch,
    IEmployeeRoutineStore,
    RoutineEventKind,
    RoutineEventRow,
    RoutineTriggerType,
} from '../domain/index.ts'
import { getDefaultLogger, logCatch, type Frequency, type IAppDb, type Validity } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.store')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/routine-store.ts' }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const R_COLS = `id, employee_id, team_id, name, prompt, trigger_type, frequency_json, validity_json,
                event_kind, enabled, next_run_at, last_run_at, run_count, last_error, created_at, updated_at`
const E_COLS = 'id, kind, team_id, ref_id, title, status, attempts, last_error, created_at, dispatched_at'

const EVENT_KINDS: readonly RoutineEventKind[] = ['task.completed', 'task.cancelled', 'meeting.closed']

/** 事件尝试上限：超过即置 skipped（毒丸事件不再占着队列每轮重试）。 */
export const ROUTINE_EVENT_MAX_ATTEMPTS = 3

function assertValidId(id: string, what: string): void {
    if (!UUID_RE.test(id)) throw new Error(`[dasep-storage] ${what} 非法（必须为 UUID）: ${id}`)
}

function normalizeTrigger(v: unknown): RoutineTriggerType {
    return v === 'event' ? 'event' : 'schedule'
}

function normalizeEventKind(v: unknown): RoutineEventKind | null {
    return EVENT_KINDS.find((k) => k === v) ?? null
}

/** 默认有效期：长期有效（不设区间）。 */
function defaultValidity(): Validity {
    return { longTerm: true, start: '', end: '' }
}

/**
 * 频率 JSON → Frequency（容错）。
 *
 * 只做「形状对齐 + 缺省补齐」，**不做语义校验**（比如 weekdays 越界）——语义校验是
 * `validateFrequency` 的事，由 RPC 在写入前做；这里面对的是历史/外部写入的数据，
 * 目标是「读得出来、算不出就 null」，不是「把脏值拦下来」。
 */
function parseFrequency(raw: unknown): Frequency | null {
    let obj: unknown = raw
    if (typeof raw === 'string') {
        if (raw.trim() === '') return null
        try {
            obj = JSON.parse(raw)
        } catch (err) {
            logCatch(log(), { ...WHERE, fn: 'parseFrequency' }, err)
            return null
        }
    }
    if (obj === null || typeof obj !== 'object') return null
    const o = obj as Record<string, unknown>
    const mode = o.mode === 'interval' ? 'interval' : 'cycle'
    const kindRaw = String(o.kind ?? 'daily')
    const kinds = ['once', 'daily', 'weekly', 'biweekly', 'monthly', 'yearly'] as const
    const kind = kinds.find((k) => k === kindRaw) ?? 'daily'
    const weekdaysRaw = Array.isArray(o.weekdays) ? o.weekdays : []
    const weekdays = weekdaysRaw
        .map((w) => Number(w))
        .filter((w): w is 0 | 1 | 2 | 3 | 4 | 5 | 6 => Number.isInteger(w) && w >= 0 && w <= 6)
    return {
        mode,
        kind,
        time: typeof o.time === 'string' ? o.time : '09:00',
        weekdays,
        monthlyDay: typeof o.monthlyDay === 'string' ? o.monthlyDay : '1',
        month: typeof o.month === 'string' ? o.month : '1',
        day: typeof o.day === 'string' ? o.day : '1',
        onceAt: typeof o.onceAt === 'string' ? o.onceAt : '',
        intervalHours: typeof o.intervalHours === 'string' ? o.intervalHours : '1',
    }
}

/** 有效期 JSON → Validity（容错；非法 = 长期有效）。 */
function parseValidity(raw: unknown): Validity {
    let obj: unknown = raw
    if (typeof raw === 'string') {
        if (raw.trim() === '') return defaultValidity()
        try {
            obj = JSON.parse(raw)
        } catch (err) {
            logCatch(log(), { ...WHERE, fn: 'parseValidity' }, err)
            return defaultValidity()
        }
    }
    if (obj === null || typeof obj !== 'object') return defaultValidity()
    const o = obj as Record<string, unknown>
    return {
        longTerm: o.longTerm !== false,
        start: typeof o.start === 'string' ? o.start : '',
        end: typeof o.end === 'string' ? o.end : '',
    }
}

function rowToRoutine(r: Record<string, unknown>): EmployeeRoutine {
    return {
        id: String(r.id),
        employeeId: String(r.employee_id),
        teamId: r.team_id == null ? null : String(r.team_id),
        name: String(r.name),
        prompt: String(r.prompt),
        triggerType: normalizeTrigger(r.trigger_type),
        frequency: parseFrequency(r.frequency_json),
        validity: parseValidity(r.validity_json),
        eventKind: normalizeEventKind(r.event_kind),
        enabled: Number(r.enabled ?? 0) === 1,
        nextRunAt: r.next_run_at == null ? null : Number(r.next_run_at),
        lastRunAt: r.last_run_at == null ? null : Number(r.last_run_at),
        runCount: Number(r.run_count ?? 0),
        lastError: r.last_error == null ? null : String(r.last_error),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
    }
}

function rowToEvent(r: Record<string, unknown>): RoutineEventRow {
    const status = String(r.status ?? 'pending')
    return {
        id: String(r.id),
        kind: normalizeEventKind(r.kind) ?? 'task.completed',
        teamId: r.team_id == null ? null : String(r.team_id),
        refId: r.ref_id == null ? null : String(r.ref_id),
        title: r.title == null ? null : String(r.title),
        status: status === 'dispatched' || status === 'skipped' ? status : 'pending',
        attempts: Number(r.attempts ?? 0),
        lastError: r.last_error == null ? null : String(r.last_error),
        createdAt: Number(r.created_at),
        dispatchedAt: r.dispatched_at == null ? null : Number(r.dispatched_at),
    }
}

/**
 * 事件入队（收口点直接调，**不经过 store 实例**）。
 *
 * 为什么不挂成 store 方法：投递点在 `task-board-store.complete()` / `meeting-store.close()` /
 * 零成本投影里，它们手里只有 `IAppDb`，没有 routine store。写成「拿 db 就能用」的纯函数，
 * 才能让收口点零依赖地埋点（同 `employee-state-projection.ts` 的模式）。
 *
 * **绝不抛**：事件埋点是旁路 —— 投不进去最多丢一次唤醒，不能反过来让任务完成失败。
 */
export async function enqueueRoutineEvent(
    db: IAppDb,
    input: {
        kind: RoutineEventKind
        teamId?: string | null
        refId?: string | null
        title?: string | null
        detail?: unknown
    },
): Promise<void> {
    try {
        await db.exec(
            `INSERT INTO dasep_employee_routine_event (id, kind, team_id, ref_id, title, detail_json, status, attempts, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
            [
                randomUUID(),
                input.kind,
                input.teamId ?? null,
                input.refId ?? null,
                input.title === undefined || input.title === null ? null : String(input.title).slice(0, 200),
                input.detail === undefined ? null : JSON.stringify(input.detail),
                Date.now(),
            ],
        )
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'enqueueRoutineEvent' }, err)
        // 旁路失败静默：唤醒丢一次可接受，业务动作绝不能因此失败。
    }
}

/** 创建职责 DAO（模块启动 ensure 之后调一次，进程级单例）。 */
export function createRoutineStore(db: IAppDb): IEmployeeRoutineStore {
    async function get(id: string): Promise<EmployeeRoutine | undefined> {
        assertValidId(id, '职责 id')
        const rows = await db.query<Record<string, unknown>>(
            `SELECT ${R_COLS} FROM dasep_employee_routine WHERE id = ?`,
            [id],
        )
        if (rows.length === 0) return undefined
        return rowToRoutine(rows[0]!)
    }

    async function requireRoutine(id: string): Promise<EmployeeRoutine> {
        const r = await get(id)
        if (r === undefined) throw new Error(`[dasep-storage] 职责不存在: ${id}`)
        return r
    }

    /** 输入归一（create / update 共用）：名称与指令都必须非空，长度设上限防塞爆提示词。 */
    function normalizeCore(input: { name?: string; prompt?: string }): { name?: string; prompt?: string } {
        const out: { name?: string; prompt?: string } = {}
        if (input.name !== undefined) {
            const name = input.name.trim()
            if (name === '') throw new Error('[dasep-storage] 职责名不能为空')
            if (name.length > 60) throw new Error('[dasep-storage] 职责名超长（上限 60 字）')
            out.name = name
        }
        if (input.prompt !== undefined) {
            const prompt = input.prompt.trim()
            if (prompt === '') throw new Error('[dasep-storage] 职责指令不能为空')
            if (prompt.length > 4000) throw new Error('[dasep-storage] 职责指令超长（上限 4000 字）')
            out.prompt = prompt
        }
        return out
    }

    return {
        async list(filter) {
            const where: string[] = []
            const params: unknown[] = []
            if (filter?.employeeId !== undefined) {
                assertValidId(filter.employeeId, '员工 id')
                where.push('employee_id = ?')
                params.push(filter.employeeId)
            }
            if (filter?.enabledOnly === true) where.push('enabled = 1')
            const sql = `SELECT ${R_COLS} FROM dasep_employee_routine
                         ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
                         ORDER BY created_at DESC`
            const rows = await db.query<Record<string, unknown>>(sql, params)
            return rows.map(rowToRoutine)
        },

        async get(id) {
            return get(id)
        },

        async create(input) {
            assertValidId(input.employeeId, '员工 id')
            if (input.teamId !== undefined && input.teamId !== null) assertValidId(input.teamId, '团队 id')
            const core = normalizeCore({ name: input.name, prompt: input.prompt })
            const triggerType = normalizeTrigger(input.triggerType)
            const eventKind = triggerType === 'event' ? normalizeEventKind(input.eventKind) : null
            if (triggerType === 'event' && eventKind === null) {
                throw new Error('[dasep-storage] 事件职责必须指定订阅的事件类型')
            }
            const frequency = triggerType === 'schedule' ? parseFrequency(input.frequency ?? null) : null
            if (triggerType === 'schedule' && frequency === null) {
                throw new Error('[dasep-storage] 定时职责必须指定执行频率')
            }
            const validity = input.validity ?? defaultValidity()
            const id = randomUUID()
            const now = Date.now()
            await db.exec(
                `INSERT INTO dasep_employee_routine
                   (id, employee_id, team_id, name, prompt, trigger_type, frequency_json, validity_json,
                    event_kind, enabled, next_run_at, last_run_at, run_count, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?)`,
                [
                    id,
                    input.employeeId,
                    input.teamId ?? null,
                    core.name!,
                    core.prompt!,
                    triggerType,
                    frequency === null ? null : JSON.stringify(frequency),
                    JSON.stringify(validity),
                    eventKind,
                    input.enabled === false ? 0 : 1,
                    now,
                    now,
                ],
            )
            const created = await get(id)
            if (created === undefined) throw new Error(`[dasep-storage] 职责创建后读取失败: ${id}`)
            return created
        },

        async update(id, patch) {
            await requireRoutine(id)
            const core = normalizeCore({ name: patch.name, prompt: patch.prompt })
            const sets: string[] = ['updated_at = ?']
            const params: unknown[] = [Date.now()]
            if (core.name !== undefined) {
                sets.push('name = ?')
                params.push(core.name)
            }
            if (core.prompt !== undefined) {
                sets.push('prompt = ?')
                params.push(core.prompt)
            }
            if (patch.teamId !== undefined) {
                if (patch.teamId !== null) assertValidId(patch.teamId, '团队 id')
                sets.push('team_id = ?')
                params.push(patch.teamId)
            }
            if (patch.triggerType !== undefined) {
                sets.push('trigger_type = ?')
                params.push(normalizeTrigger(patch.triggerType))
            }
            if (patch.frequency !== undefined) {
                const f = parseFrequency(patch.frequency)
                sets.push('frequency_json = ?')
                params.push(f === null ? null : JSON.stringify(f))
                // 频率变了 → 旧的排期作废，下轮巡检按新频率重算（否则会按旧时刻先跑一次）。
                sets.push('next_run_at = NULL')
            }
            if (patch.validity !== undefined) {
                sets.push('validity_json = ?')
                params.push(JSON.stringify(patch.validity))
            }
            if (patch.eventKind !== undefined) {
                sets.push('event_kind = ?')
                params.push(normalizeEventKind(patch.eventKind))
            }
            if (patch.enabled !== undefined) {
                sets.push('enabled = ?')
                params.push(patch.enabled ? 1 : 0)
                // 重新启用 → 排期作废重算：停用期间积累的逾期时刻不该补跑一轮。
                if (patch.enabled) sets.push('next_run_at = NULL')
            }
            params.push(id)
            await db.exec(`UPDATE dasep_employee_routine SET ${sets.join(', ')} WHERE id = ?`, params)
            const after = await get(id)
            if (after === undefined) throw new Error(`[dasep-storage] 职责更新后读取失败: ${id}`)
            return after
        },

        async remove(id) {
            assertValidId(id, '职责 id')
            await db.exec('DELETE FROM dasep_employee_routine WHERE id = ?', [id])
            const rows = await db.query<{ n: number }>('SELECT changes() AS n')
            return rows.length > 0 && rows[0]!.n > 0
        },

        async listDue(now, limit) {
            const n = Math.min(Math.max(limit, 1), 50)
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${R_COLS} FROM dasep_employee_routine
                  WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
                  ORDER BY next_run_at ASC LIMIT ?`,
                [now, n],
            )
            return rows.map(rowToRoutine)
        },

        async scheduleNext(id, nextRunAt, lastRunAt) {
            assertValidId(id, '职责 id')
            if (lastRunAt === undefined) {
                await db.exec(
                    'UPDATE dasep_employee_routine SET next_run_at = ?, updated_at = ? WHERE id = ?',
                    [nextRunAt, Date.now(), id],
                )
            } else {
                await db.exec(
                    'UPDATE dasep_employee_routine SET next_run_at = ?, last_run_at = ?, updated_at = ? WHERE id = ?',
                    [nextRunAt, lastRunAt, Date.now(), id],
                )
            }
        },

        async recordRun(id, result) {
            assertValidId(id, '职责 id')
            const err = result.error === undefined || result.error === null || result.error === ''
                ? null
                : String(result.error).slice(0, 500)
            await db.exec(
                `UPDATE dasep_employee_routine
                    SET run_count = run_count + 1, last_run_at = ?, last_error = ?, updated_at = ?
                  WHERE id = ?`,
                [result.runAt, err, Date.now(), id],
            )
        },

        async listPendingEvents(limit) {
            const n = Math.min(Math.max(limit, 1), 50)
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${E_COLS} FROM dasep_employee_routine_event
                  WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?`,
                [n],
            )
            return rows.map(rowToEvent)
        },

        async markEvent(id, status, error) {
            assertValidId(id, '事件 id')
            const err = error === undefined || error === null || error === '' ? null : String(error).slice(0, 500)
            await db.exec(
                `UPDATE dasep_employee_routine_event
                    SET status = ?, last_error = ?, dispatched_at = ?
                  WHERE id = ?`,
                [status, err, Date.now(), id],
            )
        },

        async bumpEventAttempt(id, error) {
            assertValidId(id, '事件 id')
            await db.exec(
                `UPDATE dasep_employee_routine_event
                    SET attempts = attempts + 1, last_error = ?
                  WHERE id = ?`,
                [String(error).slice(0, 500), id],
            )
            const rows = await db.query<{ attempts: number }>(
                'SELECT attempts FROM dasep_employee_routine_event WHERE id = ?',
                [id],
            )
            return rows.length === 0 ? ROUTINE_EVENT_MAX_ATTEMPTS : Number(rows[0]!.attempts)
        },
    }
}
