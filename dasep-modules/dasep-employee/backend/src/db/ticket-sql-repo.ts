/**
 * ticket-core 的 SQLite 仓储实现（`Repositories` port）。
 *
 * ## 为什么是同步的
 * 上游 `domain/ticket-core/ports.ts#Repositories` 全部方法**同步**，因为 `atomic<T>(work: () => T)`
 * 要包一个同步工作单元：Engine 的每个命令都在 `atomic` 里跑一次领域变更，异常即回滚。
 * DASEP 的 `IAppDb` 面是 async，但其实现（`SqliteAppDb`）底层就是 `node:sqlite` 的
 * `DatabaseSync` —— **同步本体，只是被 async 包了一层**。所以这里自己持有 `DatabaseSync`，
 * 不改 common / storage 的任何接口。
 *
 * ## 连接隔离
 * DASEP 是「每插件一连接」（WAL + busy_timeout=5000 已配）。本仓储同样自开连接：
 * Engine 的读写全部在自己的 `atomic` 内完成，不跨连接，所以不存在「连接 A 未提交、
 * 连接 B 读不到」的问题。`foreign_keys` 是**连接级** PRAGMA，新连接必须自己开。
 *
 * ## 时间列
 * 一律按 TEXT 存 ISO 字符串（见 ticket-schema.ts 顶部说明）——领域层靠字典序比较时间。
 *
 * ## 与内存实现的差异（有意为之）
 * `JSON.stringify` 会丢掉值为 `undefined` 的键，而 `MemoryRepositories` 用 `structuredClone`
 * 会保留它。所以「对象上有个 undefined 键」与「没有这个键」在两者间不等价。
 * 领域层读这些字段时一律走 `=== undefined` 判断，因此行为一致；
 * 但**测试里不要对整对象做 deepEqual**，只断言具体字段。
 */
import { DatabaseSync } from 'node:sqlite'
import { mandateFingerprint } from '../domain/ticket-subscription.ts'
import { TICKET_MANDATE_GUARD_SQL, TICKET_SCHEMA_TABLES } from './ticket-schema.ts'
import type {
    Assignment, Decision, Repositories, Thread, Ticket, Trigger, TriggerDisposition,
} from '../domain/ticket-core/index.ts'

/** 表里的 JSON 列：写时序列化，读时解析；NULL → undefined。 */
const toJson = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value))
const fromJson = <T>(raw: unknown): T | undefined => (raw === null || raw === undefined ? undefined : JSON.parse(String(raw)) as T)

type Row = Record<string, unknown>

/**
 * ticket-core 的 `Repositories` 实现。
 *
 * 构造即建连接并幂等建表（DDL 全是 `IF NOT EXISTS`），因此单测里一行就能起：
 * `const repo = new SqliteTicketRepositories(':memory:')`。
 */
export class SqliteTicketRepositories implements Repositories {
    private readonly db: DatabaseSync
    /** 嵌套深度：`atomic` 只在外层开真事务，内层复用以避免 SQLite 报「事务内不能开事务」。 */
    private depth = 0

    constructor(dbPath: string) {
        this.db = new DatabaseSync(dbPath)
        this.db.exec('PRAGMA journal_mode = WAL')
        this.db.exec('PRAGMA foreign_keys = ON')
        this.db.exec('PRAGMA busy_timeout = 5000')
        // 遍历统一清单而不是手写 DDL 数组：工单组现在有第 6 张表（问询队列），
        // 两处各写一份迟早漏一张 —— 漏了不会报错，只会在第一次写那张表时 `no such table`。
        for (const [, ddl] of TICKET_SCHEMA_TABLES) {
            this.db.exec(ddl)
        }
        // 老库补列（`CREATE TABLE IF NOT EXISTS` 不会给已存在的表加列）。
        const columns = this.db.prepare('PRAGMA table_info(dasep_ticket)').all() as Array<{ name?: unknown }>
        if (!columns.some((column) => column.name === 'owner_employee_id')) {
            this.db.exec('ALTER TABLE dasep_ticket ADD COLUMN owner_employee_id TEXT')
        }
        // 硬断言 ①：Mandate 不可变（DB 级守卫，见 ticket-schema.ts#TICKET_MANDATE_GUARD_SQL）。
        // 必须建在表之后；`IF NOT EXISTS` 保证单测里反复构造不会重复建。
        this.db.exec(TICKET_MANDATE_GUARD_SQL)
    }

    /**
     * 该工单由哪个员工执行（未指定 → undefined）。
     *
     * 「谁执行」不进领域模型（上游 `Ticket` 刻意不含 worker：那是 Executor 的决定），
     * 所以单独一列、单独两个方法，不改 `Ticket` 类型。
     */
    ownerOf(ticketId: string): string | undefined {
        const row = this.db.prepare('SELECT owner_employee_id FROM dasep_ticket WHERE id = ?').get(ticketId) as
            | { owner_employee_id?: string | null }
            | undefined
        const owner = row?.owner_employee_id
        return typeof owner === 'string' && owner !== '' ? owner : undefined
    }

    /** 指定执行员工（幂等：同值不写）。工单不存在 → 静默忽略（调用方可能持有已删工单的副本）。 */
    setOwner(ticketId: string, employeeId: string): void {
        if (ticketId === '' || employeeId === '') return
        this.db.prepare('UPDATE dasep_ticket SET owner_employee_id = ? WHERE id = ? AND (owner_employee_id IS NULL OR owner_employee_id <> ?)')
            .run(employeeId, ticketId, employeeId)
    }

    close(): void {
        this.db.close()
    }

    /**
     * 同步事务。外层失败整段回滚（含嵌套内的写入）；内层失败只向上抛，由外层统一回滚。
     *
     * 用 `BEGIN IMMEDIATE` 而非默认的 deferred：领域写入几乎必然先读后写，
     * deferred 会在「读后升级为写」时才抢锁，此时若另一连接已持有写锁，SQLite 只能返回
     * SQLITE_BUSY 而不进 busy_timeout。IMMEDIATE 一开始就拿写锁，配合 busy_timeout 可等待。
     */
    atomic<T>(work: () => T): T {
        if (this.depth > 0) {
            this.depth += 1
            try { return work() } finally { this.depth -= 1 }
        }
        this.db.exec('BEGIN IMMEDIATE')
        this.depth = 1
        try {
            const result = work()
            this.db.exec('COMMIT')
            return result
        } catch (error) {
            try { this.db.exec('ROLLBACK') } catch { /* 回滚失败时保留原始错误，别盖掉它 */ }
            throw error
        } finally {
            this.depth = 0
        }
    }

    // ---------- Trigger ----------

    readonly triggers = {
        get: (id: string): Trigger | undefined => {
            const row = this.db.prepare('SELECT * FROM dasep_ticket_trigger WHERE id = ?').get(id) as Row | undefined
            return row === undefined ? undefined : this.triggerOf(row)
        },
        save: (trigger: Trigger): void => {
            this.db.prepare(`INSERT INTO dasep_ticket_trigger
                (id, source, threads, actor, human, addressed, at, text, channel, url, meta)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    source = excluded.source, threads = excluded.threads, actor = excluded.actor,
                    human = excluded.human, addressed = excluded.addressed, at = excluded.at,
                    text = excluded.text, channel = excluded.channel, url = excluded.url, meta = excluded.meta`).run(
                trigger.id, trigger.source, JSON.stringify(trigger.threads), JSON.stringify(trigger.actor),
                trigger.human ? 1 : 0, trigger.addressed ?? null, trigger.at, trigger.text,
                toJson(trigger.channel), trigger.url ?? null, JSON.stringify(trigger.meta ?? {}),
            )
        },
        disposition: (id: string): TriggerDisposition | undefined => {
            const row = this.db.prepare('SELECT disposition FROM dasep_ticket_trigger WHERE id = ?').get(id) as Row | undefined
            return row === undefined ? undefined : fromJson<TriggerDisposition>(row.disposition)
        },
        saveDisposition: (id: string, value: TriggerDisposition): void => {
            // 只更新 disposition 列：trigger 本体不可变，别整行重写（避免覆盖并发读到的新 trigger）。
            this.db.prepare('UPDATE dasep_ticket_trigger SET disposition = ? WHERE id = ?').run(JSON.stringify(value), id)
        },
    }

    // ---------- Thread ----------

    readonly threads = {
        get: (key: string): Thread | undefined => {
            const row = this.db.prepare('SELECT * FROM dasep_ticket_thread WHERE thread_key = ?').get(key) as Row | undefined
            return row === undefined ? undefined : this.threadOf(row)
        },
        save: (thread: Thread): void => {
            this.db.prepare(`INSERT INTO dasep_ticket_thread
                (thread_key, source, ref_id, created_at, last_at, subscriptions, context_ids, correlated, pending, evaluating, expired, meta)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(thread_key) DO UPDATE SET
                    source = excluded.source, ref_id = excluded.ref_id, created_at = excluded.created_at,
                    last_at = excluded.last_at, subscriptions = excluded.subscriptions, context_ids = excluded.context_ids,
                    correlated = excluded.correlated, pending = excluded.pending, evaluating = excluded.evaluating,
                    expired = excluded.expired, meta = excluded.meta`).run(
                thread.key, thread.ref.source, thread.ref.id, thread.createdAt, thread.lastAt ?? null,
                JSON.stringify(thread.subscriptions), JSON.stringify(thread.context ?? []),
                JSON.stringify(thread.correlated), JSON.stringify(thread.pending),
                toJson(thread.evaluating), thread.expired ?? 0, JSON.stringify(thread.meta ?? {}),
            )
        },
        list: (): Thread[] => (this.db.prepare('SELECT * FROM dasep_ticket_thread ORDER BY created_at, thread_key').all() as Row[])
            .map((row) => this.threadOf(row)),
        /** 有待评估 trigger 或评估进行中的话题（Engine 每次 tick 只扫这些）。 */
        active: (): Thread[] => (this.db.prepare(
            "SELECT * FROM dasep_ticket_thread WHERE evaluating IS NOT NULL OR pending != '[]' ORDER BY created_at, thread_key",
        ).all() as Row[]).map((row) => this.threadOf(row)),
    }

    // ---------- Ticket ----------

    readonly tickets = {
        get: (id: string): Ticket | undefined => {
            const row = this.db.prepare('SELECT * FROM dasep_ticket WHERE id = ?').get(id) as Row | undefined
            if (row === undefined) return undefined
            return this.ticketOf(row, this.assignmentsOf([id]).get(id) ?? [])
        },
        save: (ticket: Ticket): void => {
            // 硬断言 ①：Mandate 建单后不可变。DB 触发器是最后一道（它只报 SQLite 的 RAISE 文本），
            // 这里先比一次指纹，让错误带上「哪个工单、从什么变成什么」—— 那是排障要的全部信息。
            const stored = this.db.prepare('SELECT mandate FROM dasep_ticket WHERE id = ?').get(ticket.id) as
                | { mandate?: unknown }
                | undefined
            if (stored?.mandate !== undefined && stored.mandate !== null) {
                const before = mandateFingerprint(JSON.parse(String(stored.mandate)) as Ticket['mandate'])
                const after = mandateFingerprint(ticket.mandate)
                if (before !== after) {
                    throw new Error(`dasep: 工单 ${ticket.id} 的 Mandate 不可变（换授权必须重新接单）：${before} -> ${after}`)
                }
            }
            this.db.prepare(`INSERT INTO dasep_ticket
                (id, title, decision_id, mandate, channels, ended, attention, inputs, undelivered, follows,
                 answers, origin, execution, delivery, created_at, updated_at, revision)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title, decision_id = excluded.decision_id,
                    -- mandate 保持库里那份：不是「顺便更新」，是「这列只许在 INSERT 时写一次」。
                    mandate = dasep_ticket.mandate,
                    channels = excluded.channels, ended = excluded.ended, attention = excluded.attention,
                    inputs = excluded.inputs, undelivered = excluded.undelivered, follows = excluded.follows,
                    answers = excluded.answers, origin = excluded.origin, execution = excluded.execution,
                    delivery = excluded.delivery, updated_at = excluded.updated_at,
                    revision = dasep_ticket.revision + 1`).run(
                ticket.id, ticket.title, ticket.decisionId, JSON.stringify(ticket.mandate),
                JSON.stringify(ticket.channels ?? []), toJson(ticket.ended), toJson(ticket.attention),
                JSON.stringify(ticket.inputs ?? []), JSON.stringify(ticket.undelivered ?? []),
                JSON.stringify(ticket.follows ?? []), JSON.stringify(ticket.answers ?? []),
                JSON.stringify(ticket.origin), toJson(ticket.execution), toJson(ticket.delivery),
                ticket.createdAt, ticket.updatedAt, 1,
            )
            this.saveAssignments(ticket)
        },
        /** 新建在前（与内存实现的「插入序倒序」对齐，用 createdAt 近似）。 */
        list: (): Ticket[] => this.ticketsOf(
            this.db.prepare('SELECT * FROM dasep_ticket ORDER BY created_at DESC, id').all() as Row[],
        ),
        open: (): Ticket[] => this.ticketsOf(
            this.db.prepare('SELECT * FROM dasep_ticket WHERE ended IS NULL ORDER BY created_at DESC, id').all() as Row[],
        ),
        /**
         * 有未投递输入、或最新派工处于 pending/running 的工单。
         *
         * ⚠️ 与内存实现逐字对齐：**这里不过滤 `ended`**。Engine 的 `evaluateDue` 正是靠
         * 「已结束但仍有未投递输入」把工单唤醒（人发一句话让结束的工单继续），
         * 加上 `ended IS NULL` 会让「追问续聊」在 SQL 后端下静默失效。
         * 最新派工用 seq 最大值判定，不能用 ticket 行上的标志（那个会过期）。
         */
        active: (): Ticket[] => this.ticketsOf(this.db.prepare(`SELECT t.* FROM dasep_ticket t
            WHERE t.undelivered != '[]'
                OR EXISTS (SELECT 1 FROM dasep_ticket_assignment a
                           WHERE a.ticket_id = t.id AND a.state IN ('pending','running')
                             AND a.seq = (SELECT MAX(seq) FROM dasep_ticket_assignment WHERE ticket_id = t.id))
            ORDER BY t.created_at DESC, t.id`).all() as Row[]),
    }

    // ---------- Decision ----------

    readonly decisions = {
        get: (id: string): Decision | undefined => {
            const row = this.db.prepare('SELECT * FROM dasep_ticket_decision WHERE id = ?').get(id) as Row | undefined
            return row === undefined ? undefined : this.decisionOf(row)
        },
        save: (decision: Decision): void => {
            this.db.prepare(`INSERT INTO dasep_ticket_decision
                (id, eval_id, thread_key, trigger_ids, policy_version, at, kind, reason, strength, ticket_id, mandate, audit, dismissed)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    kind = excluded.kind, reason = excluded.reason, ticket_id = excluded.ticket_id,
                    mandate = excluded.mandate, audit = excluded.audit, dismissed = excluded.dismissed`).run(
                decision.id, decision.evalId, decision.threadKey, JSON.stringify(decision.triggerIds),
                decision.policyVersion, decision.at, decision.kind, JSON.stringify(decision.reason),
                decision.strength, decision.ticketId ?? null, toJson(decision.mandate),
                toJson(decision.audit), decision.dismissed ? 1 : 0,
            )
        },
        byThread: (key: string): Decision[] => (this.db.prepare(
            'SELECT * FROM dasep_ticket_decision WHERE thread_key = ? ORDER BY at, id',
        ).all(key) as Row[]).map((row) => this.decisionOf(row)),
    }

    // ---------- 行 ↔ 领域对象 ----------

    private triggerOf(row: Row): Trigger {
        const trigger: Trigger = {
            id: String(row.id),
            source: String(row.source),
            threads: JSON.parse(String(row.threads)),
            actor: JSON.parse(String(row.actor)),
            human: Number(row.human) === 1,
            at: String(row.at),
            text: String(row.text ?? ''),
            meta: JSON.parse(String(row.meta ?? '{}')),
        }
        // addressed 是裸字符串列（mention / direct），不是 JSON —— 写时也没序列化，别在这里 parse。
        if (row.addressed !== null && row.addressed !== undefined) trigger.addressed = String(row.addressed) as Trigger['addressed']
        const channel = fromJson<Trigger['channel']>(row.channel)
        if (channel !== undefined) trigger.channel = channel
        if (row.url !== null && row.url !== undefined) trigger.url = String(row.url)
        return trigger
    }

    private threadOf(row: Row): Thread {
        const thread: Thread = {
            key: String(row.thread_key),
            ref: { source: String(row.source), id: String(row.ref_id) },
            createdAt: String(row.created_at),
            subscriptions: JSON.parse(String(row.subscriptions ?? '[]')),
            correlated: JSON.parse(String(row.correlated ?? '[]')),
            pending: JSON.parse(String(row.pending ?? '[]')),
            meta: JSON.parse(String(row.meta ?? '{}')),
        }
        if (row.last_at !== null && row.last_at !== undefined) thread.lastAt = String(row.last_at)
        const context = JSON.parse(String(row.context_ids ?? '[]')) as string[]
        if (context.length) thread.context = context
        const evaluating = fromJson<Thread['evaluating']>(row.evaluating)
        if (evaluating !== undefined) thread.evaluating = evaluating
        if (Number(row.expired) > 0) thread.expired = Number(row.expired)
        return thread
    }

    private ticketOf(row: Row, assignments: Assignment[]): Ticket {
        const ticket: Ticket = {
            id: String(row.id),
            title: String(row.title),
            decisionId: String(row.decision_id),
            mandate: JSON.parse(String(row.mandate)),
            channels: JSON.parse(String(row.channels ?? '[]')),
            assignments,
            inputs: JSON.parse(String(row.inputs ?? '[]')),
            undelivered: JSON.parse(String(row.undelivered ?? '[]')),
            createdAt: String(row.created_at),
            updatedAt: String(row.updated_at),
            origin: JSON.parse(String(row.origin)),
        }
        const ended = fromJson<Ticket['ended']>(row.ended)
        if (ended !== undefined) ticket.ended = ended
        const attention = fromJson<Ticket['attention']>(row.attention)
        if (attention !== undefined) ticket.attention = attention
        const follows = JSON.parse(String(row.follows ?? '[]')) as NonNullable<Ticket['follows']>
        if (follows.length) ticket.follows = follows
        const answers = JSON.parse(String(row.answers ?? '[]')) as string[]
        if (answers.length) ticket.answers = answers
        const execution = fromJson<Ticket['execution']>(row.execution)
        if (execution !== undefined) ticket.execution = execution
        const delivery = fromJson<Ticket['delivery']>(row.delivery)
        if (delivery !== undefined) ticket.delivery = delivery
        return ticket
    }

    private assignmentOf(row: Row): Assignment {
        const assignment: Assignment = {
            id: String(row.id),
            state: String(row.state) as Assignment['state'],
            createdAt: String(row.created_at),
        }
        if (row.started_at !== null && row.started_at !== undefined) assignment.startedAt = String(row.started_at)
        if (row.ended_at !== null && row.ended_at !== undefined) assignment.endedAt = String(row.ended_at)
        if (row.ended_reason !== null && row.ended_reason !== undefined) assignment.endedReason = String(row.ended_reason)
        const report = fromJson<Assignment['report']>(row.report)
        if (report !== undefined) assignment.report = report
        if (row.delivered_at !== null && row.delivered_at !== undefined) assignment.deliveredAt = String(row.delivered_at)
        if (row.idle_at !== null && row.idle_at !== undefined) assignment.idleAt = String(row.idle_at)
        return assignment
    }

    private decisionOf(row: Row): Decision {
        const decision: Decision = {
            id: String(row.id),
            evalId: String(row.eval_id),
            threadKey: String(row.thread_key),
            triggerIds: JSON.parse(String(row.trigger_ids ?? '[]')),
            policyVersion: String(row.policy_version),
            at: String(row.at),
            kind: String(row.kind) as Decision['kind'],
            reason: JSON.parse(String(row.reason ?? '[]')),
            strength: String(row.strength) as Decision['strength'],
        }
        if (row.ticket_id !== null && row.ticket_id !== undefined) decision.ticketId = String(row.ticket_id)
        const mandate = fromJson<Decision['mandate']>(row.mandate)
        if (mandate !== undefined) decision.mandate = mandate
        const audit = fromJson<Decision['audit']>(row.audit)
        if (audit !== undefined) decision.audit = audit
        if (Number(row.dismissed) === 1) decision.dismissed = true
        return decision
    }

    /** 批量装配工单：一次查出所有派工再按 ticket 分组（避免逐条 N+1）。 */
    private ticketsOf(rows: Row[]): Ticket[] {
        if (rows.length === 0) return []
        const grouped = this.assignmentsOf(rows.map((row) => String(row.id)))
        return rows.map((row) => this.ticketOf(row, grouped.get(String(row.id)) ?? []))
    }

    private assignmentsOf(ticketIds: string[]): Map<string, Assignment[]> {
        const grouped = new Map<string, Assignment[]>()
        if (ticketIds.length === 0) return grouped
        // 参数个数动态：node:sqlite 不支持数组绑定，逐个占位符展开。
        const placeholders = ticketIds.map(() => '?').join(', ')
        const rows = this.db.prepare(
            `SELECT * FROM dasep_ticket_assignment WHERE ticket_id IN (${placeholders}) ORDER BY seq`,
        ).all(...ticketIds) as Row[]
        for (const row of rows) {
            const id = String(row.ticket_id)
            const list = grouped.get(id) ?? []
            list.push(this.assignmentOf(row))
            grouped.set(id, list)
        }
        return grouped
    }

    /**
     * 保存工单的派工列表：整组替换（先删后插）。
     *
     * 领域层把 assignments 当成工单的子数组整体读写，替换是唯一能保证「表里 == 对象里」的做法；
     * 派工数是个位数，代价可忽略。assignment id 稳定，报告因此不会丢（只是重写行）。
     *
     * ## 硬断言 ②：已结束的工单不得新增派工
     *
     * 整组替换会掩盖「多了一个」这件事 —— 先删后插，看起来永远是同一组。所以插入前按
     * **库里已有的 id 集合**比一次：带着 `ended` 却出现了新 id，说明有人绕过了 `wake`
     * 直接建派工（那条派工没有归属的收尾路径，工单会卡在「执行中」直到看门狗判失败）。
     *
     * 判据不是「工单历史上结束过」，而是「**这次保存时**它还带着 ended」：`wake` 会先
     * `delete ticket.ended` 再建派工，走的是合法路径。首次插入（`existing` 为空）不检查 ——
     * 那时工单刚建，不可能已经结束。
     */
    private saveAssignments(ticket: Ticket): void {
        const existing = this.db.prepare('SELECT id FROM dasep_ticket_assignment WHERE ticket_id = ?').all(ticket.id) as Row[]
        if (ticket.ended !== undefined && existing.length > 0) {
            const known = new Set(existing.map((row) => String(row.id)))
            const added = ticket.assignments.filter((assignment) => !known.has(assignment.id))
            if (added.length > 0) {
                throw new Error(`dasep: 工单 ${ticket.id} 已结束（${ticket.ended.outcome}），不能新建派工（新增 ${added.map((a) => a.id).join(', ')}）`)
            }
        }
        this.db.prepare('DELETE FROM dasep_ticket_assignment WHERE ticket_id = ?').run(ticket.id)
        const insert = this.db.prepare(`INSERT INTO dasep_ticket_assignment
            (id, ticket_id, seq, state, created_at, started_at, ended_at, ended_reason, report, delivered_at, idle_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        ticket.assignments.forEach((assignment, index) => {
            insert.run(
                assignment.id, ticket.id, index + 1, assignment.state, assignment.createdAt,
                assignment.startedAt ?? null, assignment.endedAt ?? null, assignment.endedReason ?? null,
                toJson(assignment.report), assignment.deliveredAt ?? null, assignment.idleAt ?? null,
            )
        })
    }
}
