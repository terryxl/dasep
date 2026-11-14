/**
 * 单聊「本地轮次 / 后台任务」DAO（2026-11-12 建表，2026-11-13 升级为通用任务表）。
 *
 * 解决的事故：数字员工单聊里发「你好」这类问候，前端按 `classifyIntent` 判成 greeting
 * 后**不提交 session/prompt**（零模型，逻辑本身没错），回复只在 `ChatPanel` 的本地 state
 * 里回显 —— 页面切走再回来（组件重挂载、只从 DSH 事件流重放）就整轮消失。
 *
 * 2026-11-13 二次事故：一句话建团队草案生成耗时（模型不可用 / 30s 超时 ×2），回复也只放
 * 本地瞬态 state；切走后整轮（含报错）消失。现在把这类轮次升级为**后台任务**：
 *   pending → 后台跑 → done（带 result_json）/ failed（reply_text 就是给真人看的明确报错）
 *   → consumed（用户确认创建 / 取消后收尾）。整轮 user 原话 + 管家回复始终在库里，
 *   切页、刷新、换设备回来都能按 created_at 交错插回消息流。
 *
 * 本表是「没有 DSH 事件的轮次」的唯一真源；走模型的轮次仍以 DSH 会话为准（不双写）。
 * 归属按 employee_id + chat_kind（+ task_id）：单聊主线会被 DSH 自动重建（sessionId 变）。
 *
 * 边界：job_* 字段全部带 DEFAULT，历史行天然是「已完成的即时回执」，无需数据迁移。
 */
import { randomUUID } from 'node:crypto'
import type { IAppDb } from '@dasep-ai/common'

/** 后台任务状态：pending=执行中 / done=成功 / failed=失败 / consumed=结果已被用户处理。 */
export type DmJobStatus = 'pending' | 'done' | 'failed' | 'consumed'

/** 一条本地轮次（user 原话 + 本地应答，可能带后台任务状态与结果）。 */
export interface DmReply {
    id: string
    employeeId: string
    /** dm = 单聊主线（含内置管家/普通员工）；task = 任务会话（task_id 为子键）。 */
    chatKind: 'dm' | 'task'
    taskId: string | null
    /** 命中的意图键（greeting / createTeam / …；留痕用，前端不渲染）。 */
    intent: string
    userText: string
    replyText: string
    createdAt: number
    /** 任务类型（team-draft / …）；空串 = 无后台任务的即时回执。 */
    jobKind: string
    jobStatus: DmJobStatus
    /** 成功结果 JSON（前端据此恢复草案确认卡）；失败/即时回执为 null。 */
    resultJson: string | null
    /** 原始异常，只进日志排查，绝不展示给真人。 */
    errorDetail: string | null
    updatedAt: number | null
}

/** 落一条本地轮次时的可选任务参数。 */
export interface DmReplyJobInput {
    jobKind?: string
    jobStatus?: DmJobStatus
    resultJson?: string | null
    errorDetail?: string | null
}

export interface IDmReplyStore {
    /** 落一条本地轮次（user 原话 + 应答）；返回落库后的行。 */
    append(input: {
        employeeId: string
        chatKind?: 'dm' | 'task'
        taskId?: string
        intent: string
        userText: string
        replyText: string
    } & DmReplyJobInput): Promise<DmReply>
    /**
     * 回写一条任务的状态/回复/结果（后台任务完成、失败、用户确认后收尾都走这里）。
     * 只认 id；找不到行返回 null，不抛错 —— 后台任务不能因为记录被删就二次炸掉。
     */
    update(id: string, patch: {
        replyText?: string
        jobStatus?: DmJobStatus
        resultJson?: string | null
        errorDetail?: string | null
    }): Promise<DmReply | null>
    /** 取某员工某档位的全部本地轮次（按 created_at 正序，默认上限 200 条）。 */
    list(employeeId: string, options?: { chatKind?: 'dm' | 'task'; taskId?: string; limit?: number }): Promise<DmReply[]>
    /** 取全部仍在执行中的任务（DSH 重启后接管/兜底用）。 */
    listPending(): Promise<DmReply[]>
    /**
     * 同参去重（2026-11-14 防重复提交）：找最近一条「同员工 + 同档位 + 同任务类型 +
     * 同原话」且状态为 pending / done 的任务行；没有返回 null。failed / consumed 不算 ——
     * 失败要允许重发，结果处理完允许再跑一轮。
     */
    findLatestActiveDuplicate(input: {
        employeeId: string
        chatKind?: 'dm' | 'task'
        taskId?: string
        jobKind: string
        userText: string
    }): Promise<DmReply | null>
}

/** 单条记录上限（原话/应答都按字符截断，防超长正文撑爆表）。 */
const MAX_TEXT_CHARS = 4000
/** 单次读取上限（单聊一条会话的本地轮次不会多；上限只为兜底）。 */
const MAX_LIST = 500

export function createDmReplyStore(db: IAppDb): IDmReplyStore {
    function toWire(r: Record<string, unknown>): DmReply {
        const rawStatus = String(r.job_status ?? 'done')
        const jobStatus: DmJobStatus = rawStatus === 'pending' || rawStatus === 'failed' || rawStatus === 'consumed'
            ? rawStatus
            : 'done'
        return {
            id: String(r.id),
            employeeId: String(r.employee_id),
            chatKind: r.chat_kind === 'task' ? 'task' : 'dm',
            taskId: r.task_id == null ? null : String(r.task_id),
            intent: String(r.intent ?? ''),
            userText: String(r.user_text ?? ''),
            replyText: String(r.reply_text ?? ''),
            createdAt: Number(r.created_at),
            jobKind: String(r.job_kind ?? ''),
            jobStatus,
            resultJson: r.result_json == null ? null : String(r.result_json),
            errorDetail: r.error_detail == null ? null : String(r.error_detail),
            updatedAt: r.updated_at == null ? null : Number(r.updated_at),
        }
    }

    const clip = (v: unknown): string => {
        const s = typeof v === 'string' ? v : ''
        return s.length > MAX_TEXT_CHARS ? `${s.slice(0, MAX_TEXT_CHARS)}…` : s
    }

    /** SELECT 列清单：新增列后所有查询共用一份，避免 toWire 拿到 undefined。 */
    const COLS = 'id, employee_id, chat_kind, task_id, intent, user_text, reply_text, created_at, job_kind, job_status, result_json, error_detail, updated_at'

    return {
        async append(input) {
            const employeeId = typeof input.employeeId === 'string' ? input.employeeId.trim() : ''
            if (employeeId === '') throw new Error('[dasep-storage] 零模型应答缺少 employeeId')
            const chatKind = input.chatKind === 'task' ? 'task' : 'dm'
            const taskId = chatKind === 'task' && typeof input.taskId === 'string' && input.taskId.trim() !== ''
                ? input.taskId.trim()
                : null
            const id = randomUUID()
            const createdAt = Date.now()
            const jobKind = input.jobKind ?? ''
            const jobStatus = input.jobStatus ?? 'done'
            const resultJson = input.resultJson ?? null
            const errorDetail = input.errorDetail ?? null
            await db.exec(
                `INSERT INTO dasep_dm_reply
                 (id, employee_id, chat_kind, task_id, intent, user_text, reply_text, created_at,
                  job_kind, job_status, result_json, error_detail, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [id, employeeId, chatKind, taskId, clip(input.intent), clip(input.userText), clip(input.replyText), createdAt,
                    jobKind, jobStatus, resultJson, errorDetail, jobStatus === 'pending' ? null : createdAt],
            )
            return {
                id, employeeId, chatKind, taskId,
                intent: clip(input.intent), userText: clip(input.userText), replyText: clip(input.replyText),
                createdAt, jobKind, jobStatus, resultJson, errorDetail,
                updatedAt: jobStatus === 'pending' ? null : createdAt,
            }
        },

        async update(id, patch) {
            // 只更新传入的字段；updated_at 一律刷新，便于判断任务是否真的收尾。
            const sets: string[] = ['updated_at = ?']
            const vals: unknown[] = [Date.now()]
            if (patch.replyText !== undefined) { sets.push('reply_text = ?'); vals.push(clip(patch.replyText)) }
            if (patch.jobStatus !== undefined) { sets.push('job_status = ?'); vals.push(patch.jobStatus) }
            if (patch.resultJson !== undefined) { sets.push('result_json = ?'); vals.push(patch.resultJson) }
            if (patch.errorDetail !== undefined) { sets.push('error_detail = ?'); vals.push(patch.errorDetail) }
            vals.push(id)
            await db.exec(`UPDATE dasep_dm_reply SET ${sets.join(', ')} WHERE id = ?`, vals)
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${COLS} FROM dasep_dm_reply WHERE id = ?`, [id],
            )
            return rows.length > 0 ? toWire(rows[0]!) : null
        },

        async findLatestActiveDuplicate(input) {
            // 入参与落库同口径：trim + clip（user_text 落库时截到 MAX_TEXT_CHARS，比较必须一致）。
            const employeeId = typeof input.employeeId === 'string' ? input.employeeId.trim() : ''
            const jobKind = typeof input.jobKind === 'string' ? input.jobKind.trim() : ''
            if (employeeId === '' || jobKind === '' || input.userText.trim() === '') return null
            const chatKind = input.chatKind === 'task' ? 'task' : 'dm'
            const taskId = chatKind === 'task' && typeof input.taskId === 'string' && input.taskId.trim() !== ''
                ? input.taskId.trim()
                : null
            const rows = await db.query<Record<string, unknown>>(
                taskId !== null
                    ? `SELECT ${COLS} FROM dasep_dm_reply
                       WHERE employee_id = ? AND chat_kind = ? AND task_id = ? AND job_kind = ? AND user_text = ?
                         AND job_status IN ('pending', 'done')
                       ORDER BY created_at DESC, id DESC LIMIT 1`
                    : `SELECT ${COLS} FROM dasep_dm_reply
                       WHERE employee_id = ? AND chat_kind = ? AND task_id IS NULL AND job_kind = ? AND user_text = ?
                         AND job_status IN ('pending', 'done')
                       ORDER BY created_at DESC, id DESC LIMIT 1`,
                taskId !== null
                    ? [employeeId, chatKind, taskId, jobKind, clip(input.userText)]
                    : [employeeId, chatKind, jobKind, clip(input.userText)],
            )
            return rows.length > 0 ? toWire(rows[0]!) : null
        },

        async list(employeeId, options) {
            const chatKind = options?.chatKind === 'task' ? 'task' : 'dm'
            const limit = Math.min(Math.max(Math.floor(options?.limit ?? 200), 1), MAX_LIST)
            const taskId = typeof options?.taskId === 'string' && options.taskId.trim() !== '' ? options.taskId.trim() : null
            // 任务档位按 task_id 精确取；单聊档位不带 task_id（任务会话行不串进主线）。
            const rows = await db.query<Record<string, unknown>>(
                taskId !== null
                    ? `SELECT ${COLS} FROM dasep_dm_reply WHERE employee_id = ? AND chat_kind = ? AND task_id = ?
                       ORDER BY created_at ASC, id ASC LIMIT ?`
                    : `SELECT ${COLS} FROM dasep_dm_reply WHERE employee_id = ? AND chat_kind = ? AND task_id IS NULL
                       ORDER BY created_at ASC, id ASC LIMIT ?`,
                taskId !== null ? [employeeId, chatKind, taskId, limit] : [employeeId, chatKind, limit],
            )
            return rows.map(toWire)
        },

        async listPending() {
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${COLS} FROM dasep_dm_reply WHERE job_status = 'pending' ORDER BY created_at ASC LIMIT ?`,
                [MAX_LIST],
            )
            return rows.map(toWire)
        },
    }
}
