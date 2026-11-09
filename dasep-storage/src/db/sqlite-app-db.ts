/**
 * SqliteAppDb —— IAppDb 的 node:sqlite 实现。
 * 用 Node 内置的 `DatabaseSync`（node:sqlite，Node >= 22.5），
 * 无需任何原生编译/预编译二进制（避免 better-sqlite3 依赖 VS 构建工具链）。
 *
 * 注意：node:sqlite 在 Node 22 仍标记 experimental；API 稳定前若升级 Node 主版本，
 * 需回归验证本文件（DatabaseSync / StatementSync 用法基本稳定）。
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseSync } from 'node:sqlite'
import type { IAppDb } from '@dasep-ai/common'

export class SqliteAppDb implements IAppDb {
    readonly dbPath: string
    private db: DatabaseSync | undefined
    /**
     * 事务串行化（2026-11-09，B7）。
     *
     * 同一条连接上并发开事务会直接抛 `cannot start a transaction within a transaction`；
     * 更糟的是 A 的 `BEGIN` 与 A 的 `COMMIT` 之间插进 B 的语句，B 的写入会被 A 的
     * `COMMIT` 一起提交、被 A 的 `ROLLBACK` 一起回滚（半成品落库或凭空消失）。
     * 这里用一个 promise 链把「同时只有一个事务在跑」强行排队。
     */
    private txTail: Promise<void> = Promise.resolve()
    /** 事务上下文标记：事务体内部的 exec/query 必须放行（否则自己等自己，直接死锁）。 */
    private readonly inTx = new AsyncLocalStorage<true>()

    constructor(dbPath: string) {
        this.dbPath = dbPath
    }

    private ensureOpen(): DatabaseSync {
        if (!this.db) throw new Error(`[dasep-storage] db not open: ${this.dbPath}`)
        return this.db
    }

    /** 事务开启期间，普通读写先排队；事务内部调用（ALS 标记）直接放行。 */
    private async waitForTx(): Promise<void> {
        if (this.inTx.getStore() === true) return
        // 同一个 promise 上的多个等待者恢复顺序并不保证「先等的先进」：
        // 若在恢复瞬间已有新事务接管（txTail 变了），必须继续等它，
        // 否则这一条普通语句会插进那个刚 BEGIN 的事务里被一起提交/回滚。
        for (;;) {
            const tail = this.txTail
            await tail
            if (this.inTx.getStore() === true) return
            if (this.txTail === tail) return
        }
    }

    async open(): Promise<void> {
        if (this.db) return
        mkdirSync(dirname(this.dbPath), { recursive: true })
        const db = new DatabaseSync(this.dbPath)
        db.exec('PRAGMA journal_mode = WAL')
        db.exec('PRAGMA foreign_keys = ON')
        // 同库多连接（每插件一连接）并发写 WAL 时，写锁被别的连接暂占会抛 SQLITE_BUSY；
        // busy_timeout 让写自动等待锁释放，而不是立即失败。单位 ms。
        db.exec('PRAGMA busy_timeout = 5000')
        this.db = db
    }

    async migrate(): Promise<void> {
        const db = this.ensureOpen()
        // 占位：建一张 _meta 表存迁移版本号；后续接入版本化迁移脚本。
        db.exec(`CREATE TABLE IF NOT EXISTS _meta (
            key   TEXT PRIMARY KEY,
            value TEXT
        )`)
    }

    async transaction<T>(fn: () => Promise<T>): Promise<T> {
        const db = this.ensureOpen()
        // 嵌套事务（事务体里再调 transaction）：SQLite 不支持嵌套 BEGIN，
        // 直接在外层事务上下文里执行，语义等同「并入外层事务」。
        if (this.inTx.getStore() === true) return fn()
        // 先占位、再等前一个事务：保证后来的事务按到达顺序排队，而不是抢跑。
        const prev = this.txTail
        let release!: () => void
        this.txTail = new Promise<void>((resolve) => {
            release = resolve
        })
        await prev
        try {
            db.exec('BEGIN')
            try {
                const result = await this.inTx.run(true, fn)
                db.exec('COMMIT')
                return result
            } catch (err) {
                try {
                    db.exec('ROLLBACK')
                } catch {
                    /* 事务可能已被 SQLite 自动中止（如约束失败），无需再回滚 */
                }
                throw err
            }
        } finally {
            release()
        }
    }

    async exec(sql: string, params: unknown[] = []): Promise<void> {
        await this.waitForTx()
        const db = this.ensureOpen()
        if (params.length === 0) {
            db.exec(sql)
        } else {
            db.prepare(sql).run(...(params as any[]))
        }
    }

    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
        await this.waitForTx()
        const db = this.ensureOpen()
        return db.prepare(sql).all(...(params as any[])) as T[]
    }

    async close(): Promise<void> {
        if (this.db) {
            this.db.close()
            this.db = undefined
        }
    }
}
