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
import { DatabaseSync } from 'node:sqlite'
import type { IAppDb } from '@dasep-ai/common'

export class SqliteAppDb implements IAppDb {
    readonly dbPath: string
    private db: DatabaseSync | undefined

    constructor(dbPath: string) {
        this.dbPath = dbPath
    }

    private ensureOpen(): DatabaseSync {
        if (!this.db) throw new Error(`[dasep-storage] db not open: ${this.dbPath}`)
        return this.db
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
        db.exec('BEGIN')
        try {
            const result = await fn()
            db.exec('COMMIT')
            return result
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
    }

    async exec(sql: string, params: unknown[] = []): Promise<void> {
        const db = this.ensureOpen()
        if (params.length === 0) {
            db.exec(sql)
        } else {
            db.prepare(sql).run(...(params as any[]))
        }
    }

    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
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
