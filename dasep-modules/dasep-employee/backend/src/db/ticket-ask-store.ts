/**
 * 问询队列的 SQLite 仓储（表 `dasep_ticket_ask`，第 6 步）。
 *
 * ## 为什么同步
 * 与 `ticket-sql-repo.ts` 同款：`ask()` 从引擎的 `atomic()` 里被间接调用（Assessor 的
 * `apply` 在 `decide` 之后立刻问人），那一刻**不能**把事务拉长到一个 await 上。
 * 落库同步完成、投递异步进行 —— 顺序反过来的话，进程崩在两者之间就会「人看到问题、
 * 库里没有记录」，之后谁也答不了。
 *
 * ## 独立连接
 * DASEP 是「每插件一连接」（WAL + busy_timeout=5000）。本仓储自开连接，与工单仓储并行；
 * 两边都是短写，不存在「连接 A 未提交、B 读不到」。`PRAGMA foreign_keys` 是连接级的，新连接自己开。
 *
 * ## 唯一性交给部分索引
 * `uq_dasep_ticket_ask_open`（`WHERE status IN ('pending','delivered')`）保证一个话题只有
 * 一条待答问询。新问询进队前先 `supersedeOpen`，所以 insert 不会撞索引 —— 万一撞了
 * （并发两个都以为自己是新的），异常向上抛给装配层记日志，不静默吞。
 */
import { DatabaseSync } from 'node:sqlite'
import { TICKET_ASK_SCHEMA_SQL } from './ticket-schema.ts'
import type { AskAnswerRecord, AskCandidateView, AskRecord, AskStatus } from '../domain/ticket-ask.ts'

type Row = Record<string, unknown>

const OPEN: readonly AskStatus[] = ['pending', 'delivered']

/** 问询队列 DAO（同步；方法语义见 `domain/ticket-ask.ts` 的 `AskRecord`）。 */
export interface ITicketAskStore {
    close(): void
    /** 把该话题所有 open 的问询置 `superseded`（新问询进队前调用）。返回受影响条数。 */
    supersedeOpen(threadKey: string, at: string): number
    insert(ask: AskRecord): void
    get(id: string): AskRecord | undefined
    /** 投递成功：`pending` → `delivered` 并回填 message_id。 */
    markDelivered(id: string, messageId: string): void
    /** 投递不上：留在 `pending`，记 note（人从面板仍可答）。 */
    markUndelivered(id: string, note: string): void
    /** CAS 答复：只有 open 状态能改成 `answered`。false = 被别人抢先 / 已过期。 */
    markAnswered(id: string, answer: AskAnswerRecord): boolean
    /** 撤销答复（Trigger 没进引擎时回滚：人以为处理了、实际没派，比报错更糟）。 */
    revertAnswered(id: string): void
    /** 惰性过期：open 且 `expires_at < now` → `expired`。返回条数。 */
    markExpired(nowIso: string): number
    listOpen(threadKey?: string): AskRecord[]
    /** 该话题历史上的问询条数（含已答，不含被取代）——防骚扰预算用。 */
    countByThread(threadKey: string): number
    listRecent(limit?: number): AskRecord[]
}

function toJson(value: unknown): string {
    return JSON.stringify(value ?? null)
}

function fromJson<T>(raw: unknown): T | undefined {
    if (raw === null || raw === undefined) return undefined
    try {
        const parsed = JSON.parse(String(raw)) as T
        return parsed === null ? undefined : parsed
    } catch {
        return undefined
    }
}

function rowToAsk(row: Row): AskRecord {
    const answer = fromJson<AskAnswerRecord>(row.answer)
    return {
        id: String(row.id),
        threadKey: String(row.thread_key),
        triggerId: String(row.trigger_id),
        source: String(row.source),
        question: String(row.question),
        candidates: fromJson<AskCandidateView[]>(row.candidates) ?? [],
        status: String(row.status) as AskStatus,
        ...(answer === undefined ? {} : { answer }),
        ...(row.message_id === null || row.message_id === undefined ? {} : { messageId: String(row.message_id) }),
        ...(row.note === null || row.note === undefined ? {} : { note: String(row.note) }),
        createdAt: String(row.created_at),
        expiresAt: String(row.expires_at),
        ...(row.answered_at === null || row.answered_at === undefined ? {} : { answeredAt: String(row.answered_at) }),
    }
}

/** 打开（或复用）问询队列。构造即幂等建表，单测一行起：`new SqliteTicketAskStore(':memory:')`。 */
export class SqliteTicketAskStore implements ITicketAskStore {
    private readonly db: DatabaseSync

    constructor(dbPath: string) {
        this.db = new DatabaseSync(dbPath)
        this.db.exec('PRAGMA journal_mode = WAL')
        this.db.exec('PRAGMA busy_timeout = 5000')
        this.db.exec(TICKET_ASK_SCHEMA_SQL)
    }

    close(): void {
        this.db.close()
    }

    supersedeOpen(threadKey: string, at: string): number {
        const result = this.db
            .prepare(`UPDATE dasep_ticket_ask SET status = 'superseded', note = ?
                      WHERE thread_key = ? AND status IN ('pending','delivered')`)
            .run(`superseded@${at}`, threadKey)
        return Number(result.changes ?? 0)
    }

    insert(ask: AskRecord): void {
        this.db
            .prepare(`INSERT INTO dasep_ticket_ask
                      (id, thread_key, trigger_id, source, question, candidates, status, answer, message_id, note, created_at, expires_at, answered_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
                ask.id,
                ask.threadKey,
                ask.triggerId,
                ask.source,
                ask.question,
                toJson(ask.candidates),
                ask.status,
                ask.answer === undefined ? null : toJson(ask.answer),
                ask.messageId ?? null,
                ask.note ?? null,
                ask.createdAt,
                ask.expiresAt,
                ask.answeredAt ?? null,
            )
    }

    get(id: string): AskRecord | undefined {
        const row = this.db.prepare('SELECT * FROM dasep_ticket_ask WHERE id = ?').get(id) as Row | undefined
        return row === undefined ? undefined : rowToAsk(row)
    }

    markDelivered(id: string, messageId: string): void {
        this.db
            .prepare("UPDATE dasep_ticket_ask SET status = 'delivered', message_id = ?, note = NULL WHERE id = ? AND status = 'pending'")
            .run(messageId, id)
    }

    markUndelivered(id: string, note: string): void {
        this.db
            .prepare("UPDATE dasep_ticket_ask SET note = ? WHERE id = ? AND status IN ('pending','delivered')")
            .run(note, id)
    }

    markAnswered(id: string, answer: AskAnswerRecord): boolean {
        const result = this.db
            .prepare(`UPDATE dasep_ticket_ask SET status = 'answered', answer = ?, answered_at = ?
                      WHERE id = ? AND status IN ('pending','delivered')`)
            .run(toJson(answer), answer.at, id)
        return Number(result.changes ?? 0) > 0
    }

    revertAnswered(id: string): void {
        this.db
            .prepare(`UPDATE dasep_ticket_ask SET status = 'pending', answer = NULL, answered_at = NULL, note = ?
                      WHERE id = ? AND status = 'answered'`)
            .run('reverted:triggerRejected', id)
    }

    markExpired(nowIso: string): number {
        const result = this.db
            .prepare(`UPDATE dasep_ticket_ask SET status = 'expired'
                      WHERE status IN ('pending','delivered') AND expires_at < ?`)
            .run(nowIso)
        return Number(result.changes ?? 0)
    }

    listOpen(threadKey?: string): AskRecord[] {
        const rows = threadKey === undefined
            ? this.db.prepare(`SELECT * FROM dasep_ticket_ask WHERE status IN ('pending','delivered') ORDER BY created_at ASC`).all() as Row[]
            : this.db
                .prepare(`SELECT * FROM dasep_ticket_ask WHERE thread_key = ? AND status IN ('pending','delivered') ORDER BY created_at ASC`)
                .all(threadKey) as Row[]
        return rows.map(rowToAsk)
    }

    countByThread(threadKey: string): number {
        // 数**全部**历史，含 superseded / expired：预算防的是「同一话题反复打扰人」，
        // 被新问询替代的那条当时也投递过、人也看到过，算一次。
        const row = this.db
            .prepare('SELECT COUNT(*) AS n FROM dasep_ticket_ask WHERE thread_key = ?')
            .get(threadKey) as { n?: number } | undefined
        return Number(row?.n ?? 0)
    }

    listRecent(limit = 20): AskRecord[] {
        const n = Math.min(Math.max(Number.isInteger(limit) ? limit : 20, 1), 200)
        const rows = this.db.prepare('SELECT * FROM dasep_ticket_ask ORDER BY created_at DESC LIMIT ?').all(n) as Row[]
        return rows.map(rowToAsk)
    }
}

/** open 状态判定（装配层与测试共用，避免两处各写一份集合）。 */
export function isOpenAsk(status: AskStatus): boolean {
    return OPEN.includes(status)
}
