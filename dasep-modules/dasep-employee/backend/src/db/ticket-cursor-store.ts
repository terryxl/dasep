/**
 * 来源位点的 SQLite 仓储（表 `dasep_ticket_cursor`，第 7 步）。
 *
 * ## 位点是什么、不是什么
 *
 * 它是**处理水位**，不是消息队列：`cursor` 表示「这个来源在这个话题上，此前的都处理过了」。
 * 事件去重**不靠它**（去重靠 `Trigger.id` 确定性 + `dasep_ticket_trigger` 主键），
 * 靠它挡的是另外两件事：
 *   1. **首连积压**：第一次接某个 feed 时，对方可能把历史几千条全推过来。没有水位，
 *      这些会被逐条评估（每条一次模型调用），既烧钱又瞬间建出一堆过时工单。
 *   2. **乱序回灌**：webhook 重试会带来比已处理事件更**旧**的推送。若照收，老告警会作为
 *      新输入追加到正在跑的工单上（`Trigger.at` 更早，worker 看到的时间线倒退）。
 *
 * ## 只许前进
 *
 * `advance` 用 `ON CONFLICT ... DO UPDATE ... WHERE excluded.cursor > cursor` 表达单调，
 * 由 SQLite 在一条语句里判掉：并发的两个旧事件谁也不能把水位往回拖，业务层不用加锁。
 * 返回的 `changes` 就是「有没有真的前进」，测试直接拿它断言。
 *
 * ## 为什么同步
 * 与 `ticket-ask-store.ts` / `ticket-sql-repo.ts` 同款：摄取在引擎的同步工作单元旁边调用，
 * 这里 await 一下就把「先收事件、后推水位」这个顺序撕开了 —— 撕开就可能出现
 * 「水位推了、事件没进库」（丢最糟）或「事件进了、水位没推」（无害，重放即去重）。
 */
import { DatabaseSync } from 'node:sqlite'
import { TICKET_CURSOR_SCHEMA_SQL } from './ticket-schema.ts'

type Row = Record<string, unknown>

/** 一条位点记录（排障 / 运维页展示用）。 */
export interface TicketCursorRecord {
    source: string
    scope: string
    cursor: string
    lastEventId?: string
    updatedAt: string
}

export interface ITicketCursorStore {
    close(): void
    /** 当前水位（没有 → undefined，调用方用「首连地板」兜底）。 */
    get(source: string, scope: string): string | undefined
    /** 推进水位（只前进）。返回是否真的前进 —— 旧事件返回 false，属正常而非错误。 */
    advance(source: string, scope: string, cursor: string, eventId?: string): boolean
    list(source?: string): TicketCursorRecord[]
    /** 忘掉水位（人工重放一段历史时用；下次首连地板重新生效）。 */
    forget(source: string, scope: string): boolean
}

function rowToRecord(row: Row): TicketCursorRecord {
    return {
        source: String(row.source),
        scope: String(row.scope),
        cursor: String(row.cursor),
        ...(row.last_event_id === null || row.last_event_id === undefined
            ? {}
            : { lastEventId: String(row.last_event_id) }),
        updatedAt: String(row.updated_at),
    }
}

export class SqliteTicketCursorStore implements ITicketCursorStore {
    private readonly db: DatabaseSync

    constructor(dbPath: string) {
        this.db = new DatabaseSync(dbPath)
        this.db.exec('PRAGMA journal_mode = WAL')
        this.db.exec('PRAGMA busy_timeout = 5000')
        this.db.exec(TICKET_CURSOR_SCHEMA_SQL)
    }

    close(): void {
        this.db.close()
    }

    get(source: string, scope: string): string | undefined {
        const row = this.db
            .prepare('SELECT cursor FROM dasep_ticket_cursor WHERE source = ? AND scope = ?')
            .get(source, scope) as Row | undefined
        return row === undefined ? undefined : String(row.cursor)
    }

    advance(source: string, scope: string, cursor: string, eventId?: string): boolean {
        const result = this.db
            .prepare(
                `INSERT INTO dasep_ticket_cursor (source, scope, cursor, last_event_id, updated_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(source, scope) DO UPDATE SET
                   cursor = excluded.cursor,
                   last_event_id = excluded.last_event_id,
                   updated_at = excluded.updated_at
                 WHERE excluded.cursor > dasep_ticket_cursor.cursor`,
            )
            .run(source, scope, cursor, eventId ?? null, new Date().toISOString())
        return Number(result.changes ?? 0) > 0
    }

    list(source?: string): TicketCursorRecord[] {
        const rows = source === undefined
            ? this.db.prepare('SELECT * FROM dasep_ticket_cursor ORDER BY source, scope').all()
            : this.db.prepare('SELECT * FROM dasep_ticket_cursor WHERE source = ? ORDER BY scope').all(source)
        return (rows as Row[]).map(rowToRecord)
    }

    forget(source: string, scope: string): boolean {
        const result = this.db
            .prepare('DELETE FROM dasep_ticket_cursor WHERE source = ? AND scope = ?')
            .run(source, scope)
        return Number(result.changes ?? 0) > 0
    }
}
