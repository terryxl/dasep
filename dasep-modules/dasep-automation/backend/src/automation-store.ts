/**
 * 自动化 DAO —— `createAutomationStore`（复用 IAppDb/SqliteAppDb，不直接操作 node:sqlite）。
 *
 * 表：dasep_automation（见 automation-schema.ts，需先 ensureAutomationSchema）。
 * JSON 列读出时反序列化回 `Automation`（单表自包含）；乐观锁 revision 用于并发更新
 * （同 approval-task-store：先查后更，SqliteAppDb 单连接无并发窗口）。
 *
 * ⚠️ 解析容错：frequency_json / validity_json 损坏或 status 字面量非法 → 该行跳过
 * （读路径不因脏数据整体失败，写路径在装配侧已按契约序列化）。
 */
import { randomUUID } from 'node:crypto'
import type { IAppDb } from '@dasep-ai/common'
import type {
    Automation,
    AutomationInput,
    AutomationRun,
    AutomationStatus,
    AutomationUpdate,
    Frequency,
    RunRecordInput,
    RunStatus,
    Validity,
} from './automation.types.js'

/** 原始行（snake_case 列 → 驼峰字段在 toAutomation 完成）。 */
interface RawAutomationRow {
    automation_id: string
    tenant_id: string
    user_id: string | null
    name: string
    prompt: string
    workspace: string
    frequency_json: string
    validity_json: string
    enabled: number
    status: string
    run_count: number
    last_run_at: number | null
    next_run_at: number | null
    last_error: string | null
    revision: number
    created_at: number
    updated_at: number
}

const STATUSES: readonly AutomationStatus[] = ['idle', 'running', 'error']

const RUN_STATUSES: readonly AutomationRun['status'][] = ['running', 'success', 'error']

/** 原始 run 行（snake_case 列 → 驼峰字段）。 */
interface RawRunRow {
    run_id: string
    automation_id: string
    tenant_id: string
    user_id: string | null
    trigger_type: string
    status: string
    started_at: number
    finished_at: number | null
    duration_ms: number | null
    output: string | null
    error: string | null
    created_at: number
}

/** run 行 → 领域对象；状态非法 → undefined（读路径跳过脏行）。 */
function toRun(r: RawRunRow): AutomationRun | undefined {
    if (!RUN_STATUSES.includes(r.status as AutomationRun['status'])) return undefined
    return {
        runId: r.run_id,
        automationId: r.automation_id,
        tenantId: r.tenant_id,
        ...(r.user_id !== null && r.user_id !== '' ? { userId: r.user_id } : {}),
        triggerType: r.trigger_type as AutomationRun['triggerType'],
        status: r.status as AutomationRun['status'],
        startedAt: r.started_at,
        ...(r.finished_at !== null ? { finishedAt: r.finished_at } : {}),
        ...(r.duration_ms !== null ? { durationMs: r.duration_ms } : {}),
        ...(r.output !== null && r.output !== '' ? { output: r.output } : {}),
        ...(r.error !== null && r.error !== '' ? { error: r.error } : {}),
        createdAt: r.created_at,
    }
}

const RUN_SELECT_COLS = `
    run_id, automation_id, tenant_id, user_id, trigger_type, status, started_at,
    finished_at, duration_ms, output, error, created_at
`

/** run 行 → 领域对象，过滤脏行。 */
async function queryRuns(
    db: IAppDb,
    sql: string,
    params: (string | number)[] = [],
): Promise<readonly AutomationRun[]> {
    const rows = await db.query<RawRunRow>(sql, params)
    return rows.map(toRun).filter((r): r is AutomationRun => r !== undefined)
}

function parseJson<T>(raw: string | null): T | undefined {
    if (raw === null) return undefined
    try {
        return JSON.parse(raw) as T
    } catch {
        return undefined
    }
}

/** 行 → 领域对象；JSON 损坏 / 状态非法 → undefined（读路径跳过脏行）。 */
function toAutomation(r: RawAutomationRow): Automation | undefined {
    const frequency = parseJson<Frequency | null>(r.frequency_json)
    const validity = parseJson<Validity>(r.validity_json)
    if (frequency === undefined || validity === undefined) return undefined
    if (!STATUSES.includes(r.status as AutomationStatus)) return undefined
    return {
        automationId: r.automation_id,
        tenantId: r.tenant_id,
        ...(r.user_id !== null && r.user_id !== '' ? { userId: r.user_id } : {}),
        name: r.name,
        prompt: r.prompt,
        workspace: r.workspace,
        frequency: frequency ?? null,
        validity,
        enabled: r.enabled === 1,
        status: r.status as AutomationStatus,
        runCount: r.run_count,
        ...(r.last_run_at !== null ? { lastRunAt: r.last_run_at } : {}),
        ...(r.next_run_at !== null ? { nextRunAt: r.next_run_at } : {}),
        ...(r.last_error !== null && r.last_error !== '' ? { lastError: r.last_error } : {}),
        revision: r.revision,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
    }
}

const SELECT_COLS = `
    automation_id, tenant_id, user_id, name, prompt, workspace, frequency_json, validity_json,
    enabled, status, run_count, last_run_at, next_run_at, last_error, revision, created_at, updated_at
`

/** 行 → 领域对象，过滤脏行（读路径统一出口）。 */
async function queryAutomations(
    db: IAppDb,
    sql: string,
    params: (string | number)[] = [],
): Promise<readonly Automation[]> {
    const rows = await db.query<RawAutomationRow>(sql, params)
    return rows.map(toAutomation).filter((a): a is Automation => a !== undefined)
}

/** DAO 工厂。db 需已 open + ensureAutomationSchema。 */
export function createAutomationStore(db: IAppDb) {
    /** 创建一条自动化。ctx 未给 tenantId/userId → 落本地默认。 */
    async function create(
        input: AutomationInput,
        ctx: { tenantId?: string; userId?: string } = {},
    ): Promise<Automation> {
        const automationId = randomUUID()
        const now = Date.now()
        const enabled = input.enabled ?? false // 默认停止：无频率不执行中，等模型回填后再开启
        const freqJson = input.frequency === null ? 'null' : JSON.stringify(input.frequency)
        await db.exec(
            `INSERT INTO dasep_automation (
                automation_id, tenant_id, user_id, name, prompt, workspace, frequency_json, validity_json,
                enabled, status, run_count, last_run_at, next_run_at, last_error, revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', 0, NULL, NULL, NULL, 0, ?, ?)`,
            [
                automationId,
                ctx.tenantId ?? 'local',
                ctx.userId ?? '',
                input.name,
                input.prompt,
                input.workspace,
                freqJson,
                JSON.stringify(input.validity),
                enabled ? 1 : 0,
                now,
                now,
            ],
        )
        return {
            automationId,
            tenantId: ctx.tenantId ?? 'local',
            ...(ctx.userId && ctx.userId !== '' ? { userId: ctx.userId } : {}),
            name: input.name,
            prompt: input.prompt,
            workspace: input.workspace,
            frequency: input.frequency,
            validity: input.validity,
            enabled,
            status: 'idle',
            runCount: 0,
            revision: 0,
            createdAt: now,
            updatedAt: now,
        }
    }

    /** 拉列表；可指定创建人（user_id）。 */
    async function list(userId?: string): Promise<readonly Automation[]> {
        if (userId && userId !== '') {
            return queryAutomations(
                db,
                `SELECT ${SELECT_COLS} FROM dasep_automation WHERE user_id=? ORDER BY created_at DESC`,
                [userId],
            )
        }
        return queryAutomations(
            db,
            `SELECT ${SELECT_COLS} FROM dasep_automation ORDER BY created_at DESC`,
        )
    }

    async function get(automationId: string): Promise<Automation | undefined> {
        const list = await queryAutomations(
            db,
            `SELECT ${SELECT_COLS} FROM dasep_automation WHERE automation_id=?`,
            [automationId],
        )
        return list.length > 0 ? list[0] : undefined
    }

    /** 更新字段（合并覆盖非 undefined 项）；乐观锁：revision 不匹配返回 false。 */
    async function update(
        automationId: string,
        patch: AutomationUpdate,
        expectedRevision: number,
    ): Promise<boolean> {
        const rows = await db.query<{ revision: number }>(
            `SELECT revision FROM dasep_automation WHERE automation_id=?`,
            [automationId],
        )
        if (rows.length === 0 || rows[0].revision !== expectedRevision) return false

        // 动态拼接可更新列（仅 patch 提供的字段），防注入：列名来自白名单映射。
        const sets: string[] = ['updated_at=strftime(\'%s\',\'now\')*1000', 'revision=revision+1']
        const args: (string | number | null)[] = []
        const put = (col: string, value: string | null) => {
            sets.push(`${col}=?`)
            args.push(value)
        }
        if (patch.name !== undefined) put('name', patch.name)
        if (patch.prompt !== undefined) put('prompt', patch.prompt)
        if (patch.workspace !== undefined) put('workspace', patch.workspace)
        if (patch.frequency !== undefined) put('frequency_json', JSON.stringify(patch.frequency))
        if (patch.validity !== undefined) put('validity_json', JSON.stringify(patch.validity))
        if (patch.enabled !== undefined) {
            put('enabled', patch.enabled ? '1' : '0')
            if (!patch.enabled) put('status', 'idle') // 停止时运行态归位
        }
        args.push(automationId)
        await db.exec(
            `UPDATE dasep_automation SET ${sets.join(', ')} WHERE automation_id=?`,
            args,
        )
        return true
    }

    /** 启用/暂停（enabled=1 运行 / 0 暂停）；乐观锁。暂停时同步把运行态归位 idle。 */
    async function setEnabled(
        automationId: string,
        enabled: boolean,
        expectedRevision: number,
    ): Promise<boolean> {
        const rows = await db.query<{ revision: number }>(
            `SELECT revision FROM dasep_automation WHERE automation_id=?`,
            [automationId],
        )
        if (rows.length === 0 || rows[0].revision !== expectedRevision) return false
        await db.exec(
            `UPDATE dasep_automation SET
                 enabled=?, status=?, updated_at=strftime('%s','now')*1000, revision=revision+1
             WHERE automation_id=?`,
            [enabled ? 1 : 0, enabled ? 'idle' : 'idle', automationId],
        )
        return true
    }

    /**
     * 执行态流转：仅更新 status（不动 run_count / revision / next_run_at）。
     * runner 开始执行时置 'running'，供前端轮询列表感知「执行中 → 显示停止」。
     */
    async function setStatus(automationId: string, status: AutomationStatus): Promise<void> {
        await db.exec(
            `UPDATE dasep_automation SET status=?, updated_at=strftime('%s','now')*1000
             WHERE automation_id=?`,
            [status, automationId],
        )
    }

    /**
     * 启动时清理残留 running（进程重启后遗留的执行态，run 记录已随进程丢失），
     * 让任务恢复可被调度触发。
     */
    async function resetRunningStatus(): Promise<void> {
        await db.exec(
            `UPDATE dasep_automation SET status='idle', updated_at=strftime('%s','now')*1000
             WHERE status='running'`,
        )
    }

    /**
     * 更新下次调度时刻（调度器独占 next_run_at，不动 run_count、不 bump revision，
     * 避免干扰用户编辑/启停的乐观锁）。
     * @param nextRunAt - epoch ms；null 表示不再调度（如单次已执行 / 停止调度）。
     */
    async function scheduleNext(automationId: string, nextRunAt: number | null): Promise<void> {
        await db.exec(
            `UPDATE dasep_automation SET next_run_at=?, updated_at=strftime('%s','now')*1000
             WHERE automation_id=?`,
            [nextRunAt, automationId],
        )
    }

    /** 删除一条（含级联删除执行历史）；返回是否真的删除了。 */
    async function remove(automationId: string): Promise<boolean> {
        const rows = await db.query<{ automation_id: string }>(
            `SELECT automation_id FROM dasep_automation WHERE automation_id=?`,
            [automationId],
        )
        if (rows.length === 0) return false
        await db.exec(
            `DELETE FROM dasep_automation_run WHERE automation_id=?`,
            [automationId],
        )
        await db.exec(
            `DELETE FROM dasep_automation WHERE automation_id=?`,
            [automationId],
        )
        return true
    }

    /** 删除前查运行中 run 的 id（供调用方取消执行）。 */
    async function listRunningRuns(automationId: string): Promise<string[]> {
        const rows = await db.query<{ run_id: string }>(
            `SELECT run_id FROM dasep_automation_run WHERE automation_id=? AND status='running'`,
            [automationId],
        )
        return rows.map(r => r.run_id)
    }

    /**
     * 记录一次运行：run_count+1，更新 last_run_at / next_run_at / status / last_error。
     * ⚠️ 不 bump revision：执行是后台行为，不应让用户编辑/启停的乐观锁版本号漂移
     *   （曾导致「执行一次后，暂停/编辑全部版本冲突失败」）。
     */
    async function recordRun(
        automationId: string,
        state: {
            status?: AutomationStatus
            lastRunAt?: number
            nextRunAt?: number
            lastError?: string
        } = {},
    ): Promise<void> {
        const sets = ['run_count=run_count+1', 'updated_at=strftime(\'%s\',\'now\')*1000']
        const args: (string | number)[] = []
        if (state.status !== undefined) { sets.push('status=?'); args.push(state.status) }
        if (state.lastRunAt !== undefined) { sets.push('last_run_at=?'); args.push(state.lastRunAt) }
        if (state.nextRunAt !== undefined) { sets.push('next_run_at=?'); args.push(state.nextRunAt) }
        if (state.lastError !== undefined) { sets.push('last_error=?'); args.push(state.lastError) }
        args.push(automationId)
        await db.exec(`UPDATE dasep_automation SET ${sets.join(', ')} WHERE automation_id=?`, args)
    }

    // ---------- 执行历史（dasep_automation_run） ----------

    /** 写入一条执行记录（未来调度器 / 手动触发在开始与结束时各调一次）。 */
    async function createRun(
        automationId: string,
        input: RunRecordInput,
        ctx: { tenantId?: string; userId?: string } = {},
    ): Promise<AutomationRun> {
        const runId = randomUUID()
        const now = Date.now()
        const startedAt = input.startedAt ?? now
        const finishedAt = input.finishedAt ?? undefined
        const durationMs =
            input.durationMs ??
            (finishedAt !== undefined ? Math.max(0, finishedAt - startedAt) : undefined)
        await db.exec(
            `INSERT INTO dasep_automation_run (
                run_id, automation_id, tenant_id, user_id, trigger_type, status, started_at,
                finished_at, duration_ms, output, error, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                runId,
                automationId,
                ctx.tenantId ?? 'local',
                ctx.userId ?? '',
                input.triggerType,
                input.status,
                startedAt,
                finishedAt ?? null,
                durationMs ?? null,
                input.output ?? null,
                input.error ?? null,
                now,
            ],
        )
        return {
            runId,
            automationId,
            tenantId: ctx.tenantId ?? 'local',
            ...(ctx.userId && ctx.userId !== '' ? { userId: ctx.userId } : {}),
            triggerType: input.triggerType,
            status: input.status,
            startedAt,
            ...(finishedAt !== undefined ? { finishedAt } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(input.output ? { output: input.output } : {}),
            ...(input.error ? { error: input.error } : {}),
            createdAt: now,
        }
    }

    /** 拉某自动化的执行历史（按开始时刻倒排）。 */
    async function listRuns(automationId: string, limit = 100): Promise<readonly AutomationRun[]> {
        return queryRuns(
            db,
            `SELECT ${RUN_SELECT_COLS} FROM dasep_automation_run
             WHERE automation_id=? ORDER BY started_at DESC LIMIT ?`,
            [automationId, limit],
        )
    }

    async function getRun(runId: string): Promise<AutomationRun | undefined> {
        const list = await queryRuns(
            db,
            `SELECT ${RUN_SELECT_COLS} FROM dasep_automation_run WHERE run_id=?`,
            [runId],
        )
        return list.length > 0 ? list[0] : undefined
    }

    /** 删除一条执行记录；返回是否真的删除了。 */
    async function removeRun(runId: string): Promise<boolean> {
        const rows = await db.query<{ run_id: string }>(
            `SELECT run_id FROM dasep_automation_run WHERE run_id=?`,
            [runId],
        )
        if (rows.length === 0) return false
        await db.exec(`DELETE FROM dasep_automation_run WHERE run_id=?`, [runId])
        return true
    }

    /** 更新一条执行记录（runner 开始后收尾：status/finishedAt/durationMs/output/error）。 */
    async function updateRun(
        runId: string,
        patch: {
            status?: RunStatus
            finishedAt?: number
            durationMs?: number
            output?: string
            error?: string
        },
    ): Promise<boolean> {
        const rows = await db.query<{ run_id: string }>(
            `SELECT run_id FROM dasep_automation_run WHERE run_id=?`,
            [runId],
        )
        if (rows.length === 0) return false
        const sets: string[] = []
        const args: (string | number | null)[] = []
        if (patch.status !== undefined) { sets.push('status=?'); args.push(patch.status) }
        if (patch.finishedAt !== undefined) { sets.push('finished_at=?'); args.push(patch.finishedAt) }
        if (patch.durationMs !== undefined) { sets.push('duration_ms=?'); args.push(patch.durationMs) }
        if (patch.output !== undefined) { sets.push('output=?'); args.push(patch.output) }
        if (patch.error !== undefined) { sets.push('error=?'); args.push(patch.error) }
        if (sets.length === 0) return true
        args.push(runId)
        await db.exec(`UPDATE dasep_automation_run SET ${sets.join(', ')} WHERE run_id=?`, args)
        return true
    }

    return {
        create,
        list,
        get,
        update,
        setEnabled,
        setStatus,
        resetRunningStatus,
        remove,
        listRunningRuns,
        scheduleNext,
        recordRun,
        createRun,
        listRuns,
        getRun,
        removeRun,
        updateRun,
    }
}

/** DAO 工厂类型。 */
export type AutomationStore = ReturnType<typeof createAutomationStore>
