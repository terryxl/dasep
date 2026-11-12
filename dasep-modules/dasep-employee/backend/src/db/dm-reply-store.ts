/**
 * 单聊「零模型本地应答」DAO（2026-11-12）。
 *
 * 解决的事故：数字员工单聊里发「你好」这类问候，前端按 `classifyIntent` 判成 greeting
 * 后**不提交 session/prompt**（零模型，逻辑本身没错），回复只在 `ChatPanel` 的本地 state
 * 里回显 —— 页面切走再回来（组件重挂载、只从 DSH 事件流重放）就整轮消失。
 *
 * 本表把这类「没有 DSH 事件的轮次」落一份可查询记录，前端打开会话时读回并按时间插进消息流。
 * 边界：
 *   - 只记零模型轮次；走模型的轮次仍以 DSH 会话为唯一真源（不双写，避免两份历史）。
 *   - 归属按 employee_id + chat_kind（+ task_id）：单聊主线会被 DSH 自动重建（sessionId 变），
 *     按会话 id 存会丢历史。
 *   - 读接口只回「本员工本档位」的行，按 created_at 正序；前端自己按时间与 DSH 消息交错。
 */
import { randomUUID } from 'node:crypto'
import type { IAppDb } from '@dasep-ai/common'

/** 一条零模型应答轮次（user 原话 + 本地应答）。 */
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
}

export interface IDmReplyStore {
    /** 落一条零模型轮次（user 原话 + 应答）；返回落库后的行。 */
    append(input: {
        employeeId: string
        chatKind?: 'dm' | 'task'
        taskId?: string
        intent: string
        userText: string
        replyText: string
    }): Promise<DmReply>
    /** 取某员工某档位的全部零模型轮次（按 created_at 正序，默认上限 200 条）。 */
    list(employeeId: string, options?: { chatKind?: 'dm' | 'task'; taskId?: string; limit?: number }): Promise<DmReply[]>
}

/** 单条记录上限（原话/应答都按字符截断，防超长正文撑爆表）。 */
const MAX_TEXT_CHARS = 4000
/** 单次读取上限（单聊一条会话的零模型轮次不会多；上限只为兜底）。 */
const MAX_LIST = 500

export function createDmReplyStore(db: IAppDb): IDmReplyStore {
    function toWire(r: Record<string, unknown>): DmReply {
        return {
            id: String(r.id),
            employeeId: String(r.employee_id),
            chatKind: r.chat_kind === 'task' ? 'task' : 'dm',
            taskId: r.task_id == null ? null : String(r.task_id),
            intent: String(r.intent ?? ''),
            userText: String(r.user_text ?? ''),
            replyText: String(r.reply_text ?? ''),
            createdAt: Number(r.created_at),
        }
    }

    const clip = (v: unknown): string => {
        const s = typeof v === 'string' ? v : ''
        return s.length > MAX_TEXT_CHARS ? `${s.slice(0, MAX_TEXT_CHARS)}…` : s
    }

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
            await db.exec(
                `INSERT INTO dasep_dm_reply (id, employee_id, chat_kind, task_id, intent, user_text, reply_text, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [id, employeeId, chatKind, taskId, clip(input.intent), clip(input.userText), clip(input.replyText), createdAt],
            )
            return {
                id,
                employeeId,
                chatKind,
                taskId,
                intent: clip(input.intent),
                userText: clip(input.userText),
                replyText: clip(input.replyText),
                createdAt,
            }
        },

        async list(employeeId, options) {
            const chatKind = options?.chatKind === 'task' ? 'task' : 'dm'
            const limit = Math.min(Math.max(Math.floor(options?.limit ?? 200), 1), MAX_LIST)
            const taskId = typeof options?.taskId === 'string' && options.taskId.trim() !== '' ? options.taskId.trim() : null
            // 任务档位按 task_id 精确取；单聊档位不带 task_id（任务会话行不串进主线）。
            const rows = await db.query<Record<string, unknown>>(
                taskId !== null
                    ? `SELECT id, employee_id, chat_kind, task_id, intent, user_text, reply_text, created_at
                       FROM dasep_dm_reply WHERE employee_id = ? AND chat_kind = ? AND task_id = ?
                       ORDER BY created_at ASC, id ASC LIMIT ?`
                    : `SELECT id, employee_id, chat_kind, task_id, intent, user_text, reply_text, created_at
                       FROM dasep_dm_reply WHERE employee_id = ? AND chat_kind = ? AND task_id IS NULL
                       ORDER BY created_at ASC, id ASC LIMIT ?`,
                taskId !== null ? [employeeId, chatKind, taskId, limit] : [employeeId, chatKind, limit],
            )
            return rows.map(toWire)
        },
    }
}
