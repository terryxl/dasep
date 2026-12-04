/**
 * Lead 意图表 DAO（S26b）—— 真人聊天室无 @ 消息 → 投喂 Lead（task-intent）的
 * 「等待 Lead 判定」队列（outbox 同款轮询模式）。
 *
 * 流转：employee 模块 notifyTaskIntent 投喂时登记 awaiting（带 original_text）；
 *       host 回复捕获器（agent/assistant-stream）收到该 Lead 会话回复 → markReplied 补
 *       reply_text 并置 pending；employee 模块轮询 takePending → 处理（解析 @ → 落板
 *       指派 / 回发聊天室）→ markDone。
 *
 * 重试上限可配：takePending / listAwaitingOlderThan 的 maxAttempts 参数（缺省 3，向后兼容）；
 * 模块设置 employeeModule.assign.intentMaxAttempts 由 index.ts 消费时传入。
 */
import { randomUUID } from 'node:crypto'
import { getDefaultLogger, logCatch, type IAppDb } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.store')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/lead-intent-store.ts' }

export interface LeadIntent {
    id: string
    sessionId: string
    teamId: string
    leadEmployeeId: string
    originalText: string
    senderName: string
    /** chat=团队聊天室发任务；dm=单聊 Lead 给任务（S26f 拉员工进聊天室） */
    source: 'chat' | 'dm'
    replyText: string | null
    status: 'awaiting' | 'pending' | 'done' | 'failed'
    /** P3/U2：消费重试计数；≥ maxAttempts → 不再被 takePending 取出（毒丸不阻塞队列）。 */
    attempts: number
    createdAt: number
    repliedAt: number | null
    /** 取单原子占位时间戳（ms）：非 null = 已被某次 takePending 认领（防并发重复取单）；处理完/失败回退后清空 */
    claimedAt: number | null
    /** 非空 = 改派意图（SLA 回收唤醒，2026-11-04）：消费者把该任务直接改派给 Lead @ 的成员，不新建任务。 */
    reassignTaskId: string | null
    /**
     * 意图种类（2026-11-09，L1）：`task` = 派活/讨论判定（原行为）；
     * `collect` = 任务收口（一批活全结束后请 Lead 汇总），消费侧**禁止**因 @ 建任务。
     * 老库补列后默认 `task`。
     */
    intentKind: 'task' | 'collect' | 'approval'
}

export interface ILeadIntentStore {
    /** 投喂 task-intent 时登记（awaiting）。返回登记行。 */
    createAwaiting(input: {
        sessionId: string
        teamId: string
        leadEmployeeId: string
        originalText: string
        senderName?: string
        source?: 'chat' | 'dm'
        /** 改派意图（可选）：该任务被 SLA 回收退回待认领，Lead @ 成员后直接改派给它。 */
        reassignTaskId?: string | null
        /** 意图种类（2026-11-09）：collect = 任务收口汇总；approval = 授权请求（都禁止因 @ 建任务）；缺省 task。 */
        intentKind?: 'task' | 'collect' | 'approval'
    }): Promise<LeadIntent>
    /** host 捕获器：Lead 会话回复到达 → 补 reply_text，awaiting/pending → pending。 */
    markReplied(intentId: string, replyText: string): Promise<LeadIntent | undefined>
    /** 取一条待处理（pending，按时间最旧）。无则 undefined。maxAttempts：重试上限（缺省 3）。 */
    takePending(maxAttempts?: number): Promise<LeadIntent | undefined>
    /** 处理完成 → done（幂等：done 后再调仍返回 true）。 */
    markDone(intentId: string): Promise<boolean>
    /** P3/U2：消费重试计数 +1（消费者取到后先 +1；≥上限该意图不再被 takePending 取出）。 */
    incAttempt(intentId: string): Promise<void>
    /** P1-5：处理中转失败/被打断 → 清空 claimed_at（status 回到 pending 等待下轮重试）；防意图永久卡「已认领」。 */
    releaseClaim(intentId: string): Promise<void>
    /** P3/U2：置 failed 终态（毒丸兜底；旧库 CHECK 不含 failed 时 UPDATE 被拒也无妨，takePending 已排除）。 */
    markFailed(intentId: string): Promise<void>
    /**
     * 2026-12-02：chooser 选择框闭环后把意图收口为 done 并记下落成任务。
     * 讨论分支原本 markDone 过（status=done），超时分支已 markFailed（status=failed）——
     * 两处都要能从任意终态改成 done（幂等），否则按 status 统计会把「已派活」误判成失败。
     */
    markSettledByChooser(intentId: string, taskId: string): Promise<boolean>
    /** P3/U3：巡检——取 awaiting 且超过 ts 毫秒未判定的意图（Lead 不回复兜底）。maxAttempts 缺省 3。 */
    listAwaitingOlderThan(ts: number, limit?: number, maxAttempts?: number): Promise<LeadIntent[]>
    /** 会话尚未收到 Lead 回复的 awaiting 清单（真机/调试用）。 */
    listAwaiting(limit?: number): Promise<LeadIntent[]>
    /** 按会话取最早一条待判定（awaiting）的意图（host 捕获器按 sessionId 定位）。无则 undefined。 */
    getAwaitingBySession(sessionId: string): Promise<LeadIntent | undefined>
    /**
     * F6（2026-10-31）：取该团队 Lead **最新一条尚未回复**（awaiting）的意图 —— 合并窗口判定用。
     * 只认 awaiting：Lead 已回复（pending）说明它已按旧原文做完判定，此时再并入会让判定与原文脱节。
     */
    findAwaitingForLead(teamId: string, leadEmployeeId: string): Promise<LeadIntent | undefined>
    /**
     * F6：把新消息追加进同一条意图的原文（仅 status='awaiting' 时生效）。
     * @returns true = 追加成功（仍可合并）；false = 意图已不是 awaiting（Lead 已回复），调用方应新建。
     */
    appendAwaitingText(intentId: string, addition: string): Promise<boolean>
}

export function createLeadIntentStore(db: IAppDb): ILeadIntentStore {
    async function get(id: string): Promise<LeadIntent | undefined> {
        const rows = await db.query<Record<string, unknown>>(
            'SELECT id, session_id, team_id, lead_employee_id, original_text, sender_name, source, reply_text, status, attempts, created_at, replied_at, claimed_at, reassign_task_id, intent_kind FROM dasep_lead_intent WHERE id = ?',
            [id],
        )
        if (rows.length === 0) return undefined
        const r = rows[0]!
        return {
            id: String(r.id),
            sessionId: String(r.session_id),
            teamId: String(r.team_id),
            leadEmployeeId: String(r.lead_employee_id),
            originalText: String(r.original_text),
            senderName: String(r.sender_name),
            source: String(r.source ?? 'chat') as LeadIntent['source'],
            replyText: r.reply_text == null ? null : String(r.reply_text),
            status: String(r.status) as LeadIntent['status'],
            attempts: Number(r.attempts ?? 0),
            createdAt: Number(r.created_at),
            repliedAt: r.replied_at == null ? null : Number(r.replied_at),
            claimedAt: r.claimed_at == null ? null : Number(r.claimed_at),
            reassignTaskId: r.reassign_task_id == null ? null : String(r.reassign_task_id),
            intentKind: r.intent_kind === 'collect' ? 'collect' : r.intent_kind === 'approval' ? 'approval' : 'task',
        }
    }

    return {
        async createAwaiting(input) {
            const originalText = typeof input.originalText === 'string' ? input.originalText.trim() : ''
            if (originalText === '') throw new Error('[dasep-storage] Lead 意图原文不能为空')
            const now = Date.now()
            const id = randomUUID()
            const senderName = input.senderName === undefined || input.senderName.trim() === '' ? '真人' : input.senderName.trim()
            const source = input.source === 'dm' ? 'dm' : 'chat'
            const reassignTaskId = typeof input.reassignTaskId === 'string' && input.reassignTaskId !== '' ? input.reassignTaskId : null
            const intentKind =
                input.intentKind === 'collect' ? 'collect' : input.intentKind === 'approval' ? 'approval' : 'task'
            await db.exec(
                `INSERT INTO dasep_lead_intent (id, session_id, team_id, lead_employee_id, original_text, sender_name, source, status, attempts, created_at, reassign_task_id, intent_kind)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting', 0, ?, ?, ?)`,
                [id, input.sessionId, input.teamId, input.leadEmployeeId, originalText, senderName, source, now, reassignTaskId, intentKind],
            )
            const row = await get(id)
            if (!row) throw new Error(`[dasep-storage] Lead 意图登记后读取失败: ${id}`)
            return row
        },

        async markReplied(intentId, replyText) {
            const text = typeof replyText === 'string' ? replyText.trim() : ''
            if (text === '') throw new Error('[dasep-storage] Lead 回复文本不能为空')
            await db.exec(
                `UPDATE dasep_lead_intent SET reply_text = ?, status = 'pending', replied_at = ? WHERE id = ? AND status IN ('awaiting','pending')`,
                [text, Date.now(), intentId],
            )
            return get(intentId)
        },

        async takePending(maxAttempts = 3) {
            // P1-5：原子取单 —— 单次 UPDATE 把「取 + 计数」合并（claimed_at 占位），避免并发取到同一条
            // （此前 SELECT 与 incAttempt 分离，配合无锁定时器会把同一意图被两轮取到 → attempts 被并发吃掉 →
            // 正常意图误判毒丸转 failed）。claimed_at 已置位（含陈旧残留）会被回收重取；10min 阈值兜底崩溃残留。
            const cap = Number.isFinite(maxAttempts) && maxAttempts > 0 ? Math.floor(maxAttempts) : 3
        const now = Date.now()
        // 陈旧占位回收阈值（epoch ms）：claimed_at 早于「此刻 -10min」= 上次认领后崩溃残留，可安全重取。
        // ⚠️ 必须传 epoch 阈值（now - 10min），不能传原始时长 600000：claimed_at 是 epoch 毫秒，
        // 与 600000 比较恒为 false → 崩溃残留的占位永不回收 → 该意图永久卡「已认领」。
        const staleThreshold = now - 10 * 60 * 1000
        const rows = await db.query<{ id: string }>(
            `UPDATE dasep_lead_intent
             SET claimed_at = ?, attempts = attempts + 1
             WHERE id = (SELECT id FROM (
                 SELECT id FROM dasep_lead_intent
                 WHERE status = 'pending' AND attempts < ? AND (claimed_at IS NULL OR claimed_at < ?)
                 ORDER BY created_at ASC, id ASC LIMIT 1
             ))
               AND status = 'pending' AND (claimed_at IS NULL OR claimed_at < ?)
             RETURNING id`,
            [now, cap, staleThreshold, staleThreshold],
        )
            if (rows.length === 0) return undefined
            return get(String(rows[0]!.id))
        },

        async incAttempt(intentId) {
            await db.exec('UPDATE dasep_lead_intent SET attempts = attempts + 1 WHERE id = ?', [intentId])
        },

        async releaseClaim(intentId) {
            // P1-5：处理中转失败/被打断 → 清空 claimed_at（status 回到 pending 等待下轮重试）。
            // 不重置 attempts（保留重试计数，避免无限重试毒丸）。takePending 靠 claimed_at 占位防并发，
            // 失败不回退会让该意图卡「已认领」→ 10min 内（stale 阈值内）永远不被重取 → 永久卡死。
            await db.exec("UPDATE dasep_lead_intent SET claimed_at = NULL WHERE id = ? AND status = 'pending'", [intentId])
        },

        async markFailed(intentId) {
            // awaiting（U3 巡检超时）/ pending（U2 毒丸）都可置终态。
            // 旧库 CHECK 可能不含 'failed' → UPDATE 被拒；catch 吞（取数侧已排除超限，不阻塞）。
            try {
                await db.exec(
                    "UPDATE dasep_lead_intent SET status = 'failed' WHERE id = ? AND status IN ('awaiting','pending')",
                    [intentId],
                )
            } catch (err) {
                logCatch(log(), { ...WHERE, fn: 'markFailed' }, err)
                /* 旧库 CHECK 限制：降级为只靠 attempts 上限排除 */
            }
        },

        async markDone(intentId) {
            await db.exec("UPDATE dasep_lead_intent SET status = 'done' WHERE id = ? AND status = 'pending'", [intentId])
            const row = await get(intentId)
            return row !== undefined && row.status === 'done'
        },

        async markSettledByChooser(intentId, taskId) {
            // 幂等：讨论分支已 done / 超时分支已 failed，都要能收口成 done；
            // reassign_task_id 记录选择框现场建的任务（原来只有「改派意图」才写，现扩展为「意图最终落成任务」）。
            await db.exec(
                "UPDATE dasep_lead_intent SET status = 'done', reassign_task_id = ? WHERE id = ?",
                [taskId, intentId],
            )
            const row = await get(intentId)
            return row !== undefined && row.status === 'done' && row.reassignTaskId === taskId
        },

        async listAwaitingOlderThan(ts: number, limit = 50, maxAttempts = 3) {
            // attempts<上限：兜底巡检自身也有上限（旧库 failed 写不进时，超限后不再重复回执刷屏）。
            const cap = Number.isFinite(maxAttempts) && maxAttempts > 0 ? Math.floor(maxAttempts) : 3
            const rows = await db.query<Record<string, unknown>>(
                "SELECT id FROM dasep_lead_intent WHERE status = 'awaiting' AND created_at < ? AND attempts < ? ORDER BY created_at ASC, id ASC LIMIT ?",
                [ts, cap, limit],
            )
            const out: LeadIntent[] = []
            for (const r of rows) {
                const row = await get(String(r.id))
                if (row !== undefined) out.push(row)
            }
            return out
        },

        async listAwaiting(limit = 50) {
            const rows = await db.query<Record<string, unknown>>(
                "SELECT id FROM dasep_lead_intent WHERE status = 'awaiting' ORDER BY created_at ASC, id ASC LIMIT ?",
                [limit],
            )
            const out: LeadIntent[] = []
            for (const r of rows) {
                const row = await get(String(r.id))
                if (row !== undefined) out.push(row)
            }
            return out
        },

        async getAwaitingBySession(sessionId) {
            const rows = await db.query<Record<string, unknown>>(
                "SELECT id FROM dasep_lead_intent WHERE session_id = ? AND status = 'awaiting' ORDER BY created_at ASC, id ASC LIMIT 1",
                [sessionId],
            )
            if (rows.length === 0) return undefined
            return get(String(rows[0]!.id))
        },

        async findAwaitingForLead(teamId, leadEmployeeId) {
            const rows = await db.query<Record<string, unknown>>(
                "SELECT id FROM dasep_lead_intent WHERE team_id = ? AND lead_employee_id = ? AND status = 'awaiting' ORDER BY created_at DESC, id DESC LIMIT 1",
                [teamId, leadEmployeeId],
            )
            if (rows.length === 0) return undefined
            return get(String(rows[0]!.id))
        },

        async appendAwaitingText(intentId, addition) {
            const add = typeof addition === 'string' ? addition.trim() : ''
            if (add === '') return false
            // 只追加到 awaiting：Lead 已回复（pending/done/failed）时返回 0 行 → 调用方新建意图。
            // 用 `||` 拼在**原文尾部**，消费者拿到的 originalText 就是合并后的全文（无需二次合并）。
            const rows = await db.query<{ id: string }>(
                "UPDATE dasep_lead_intent SET original_text = original_text || ? WHERE id = ? AND status = 'awaiting' RETURNING id",
                [`\n${add}`, intentId],
            )
            return rows.length > 0
        },
    }
}
