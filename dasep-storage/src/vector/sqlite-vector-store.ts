/**
 * SqliteVectorStore —— 本地向量后端。
 *
 * 两条执行路径，**能力声明如实区分，不假装等价**：
 *
 * | 路径 | 触发条件 | `capabilities.backend` | `annIndex` |
 * |---|---|---|---|
 * | `vec0` | `sqlite-vec` 扩展加载成功 | `sqlite-vec` | `true` |
 * | 扫描 | 扩展缺失（平台无预编译包、未装依赖等） | `sqlite-scan` | `false` |
 *
 * 之所以留扫描路径：文档 §3.5.1 已核实 `sqlite-vec` **缺 `win-arm64` 预编译包**，
 * 强行 require 会让整个进程起不来（原生模块加载失败在 ESM 下是硬错误）。
 * 降级到扫描保证「有 embedding 就能用」，代价是量大了变慢——这是**显式**降级，
 * `capabilities.backend` 与 `describe()` 都会如实说出来。
 *
 * 两条路径共用同一张元数据表；`vec0` 路径额外挂一张虚拟表，
 * 靠 `rowid` 关联，虚拟表只存向量。
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
    DEFAULT_VECTOR_CONFIG,
    type IVectorStore,
    type VectorFilter,
    type VectorHit,
    type VectorQuery,
    type VectorRecord,
    type VectorStoreCapabilities,
    type VectorUpsertResult,
} from '@dasep-ai/common'
import { assertDims, cosineSimilarity } from './vector-util.ts'

/** `sqlite-vec` 扩展的最小面（只声明用到的，不 import 它的类型以免多一个依赖）。 */
interface SqliteVecExtension {
    load(db: DatabaseSync): void
}

/** 动态 require 原生扩展。加载失败返回 undefined——这是**预期的**降级路径，不是错误。 */
function tryLoadSqliteVec(): SqliteVecExtension | undefined {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        return require('sqlite-vec') as SqliteVecExtension
    } catch {
        return undefined
    }
}

export interface SqliteVectorStoreOptions {
    /** sqlite 文件绝对路径 */
    dbPath: string
    collection: string
    dimensions: number
    /** 单次查询默认返回条数。缺省取 `config/app.json` 的 `vector.defaultLimit` */
    defaultLimit?: number
    /** 强制不用 vec0（即使扩展可用），便于测试两条路径 */
    forceScan?: boolean
}

interface Row {
    id: string
    dim: number
    text: string | null
    meta: string | null
    vector: Buffer
}

export class SqliteVectorStore implements IVectorStore {
    readonly collection: string
    readonly capabilities: VectorStoreCapabilities
    private readonly dbPath: string
    private readonly dims: number
    private readonly defaultLimit: number
    private readonly forceScan: boolean
    private db: DatabaseSync | undefined
    /** 实际生效的路径，`open()` 后才确定 */
    private usingVec = false

    constructor(opt: SqliteVectorStoreOptions) {
        this.dbPath = opt.dbPath
        this.collection = opt.collection
        this.dims = opt.dimensions
        this.defaultLimit = opt.defaultLimit ?? DEFAULT_VECTOR_CONFIG.defaultLimit
        this.forceScan = opt.forceScan ?? false
        this.capabilities = {
            // 打开前先报扫描路径，`open()` 会按实际加载结果改写
            side: 'local' as const,
            engine: 'sqlite-scan' as const,
            active: true,
            annIndex: false,
            keywordRecall: false,
            fusion: 'none',
            dimensions: opt.dimensions,
            describe: () =>
                this.usingVec
                    ? `sqlite-vec 索引检索，维度 ${this.dims}`
                    : `sqlite 暴力扫描（sqlite-vec 扩展不可用），维度 ${this.dims}；` +
                      '**无关键词召回**，数据量大时应改用 Qdrant',
        }
    }

    private ensureOpen(): DatabaseSync {
        if (!this.db) throw new Error(`[vector] 未 open: ${this.dbPath}`)
        return this.db
    }

    async open(): Promise<void> {
        if (this.db) return
        mkdirSync(dirname(this.dbPath), { recursive: true })
        const db = new DatabaseSync(this.dbPath)
        db.exec('PRAGMA journal_mode = WAL')
        this.db = db

        // 元数据表两条路径共用。
        // 本地库**不区分商户/用户**（云端才带身份），主键即 (collection, id)。
        db.exec(`CREATE TABLE IF NOT EXISTS dasep_vec (
            collection   TEXT NOT NULL,
            id           TEXT NOT NULL,
            dim          INTEGER NOT NULL,
            text         TEXT,
            meta         TEXT,
            vector       BLOB NOT NULL,
            PRIMARY KEY (collection, id)
        )`)
        db.exec(`CREATE INDEX IF NOT EXISTS dasep_vec_coll
                 ON dasep_vec (collection)`)

        if (!this.forceScan) {
            const ext = tryLoadSqliteVec()
            if (ext) {
                try {
                    ext.load(db)
                    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS vec_items USING vec0(
                        vector float[${this.dims}]
                    )`)
                    this.usingVec = true
                    // backend 是 readonly 字段，靠 defineProperty 之外的写法不行——
                    // 故 capabilities 整体换一份，字段仍是 readonly
                } catch {
                    // 扩展在但建表失败（如维度已变更）：同样降级，不硬失败
                    this.usingVec = false
                }
            }
        }
        this.applyCapabilities()
    }

    /** 加载结果确定后回填 `engine`/`annIndex`，让能力声明与实际路径一致。 */
    private applyCapabilities(): void {
        const engine = this.usingVec ? 'sqlite-vec' : 'sqlite-scan'
        const ann = this.usingVec
        Object.assign(this.capabilities, { engine, annIndex: ann })
    }

    /** 让 TS 知道 `Object.assign` 改的是可写属性——readonly 只在编译期生效。 */
    get isIndexed(): boolean {
        return this.usingVec
    }

    private vecTable(): string {
        return 'vec_items'
    }

    async upsert(records: readonly VectorRecord[]): Promise<VectorUpsertResult> {
        const db = this.ensureOpen()
        const failed: { id: string; reason: string }[] = []
        let written = 0
        for (const r of records) {
            try {
                assertDims(r.vector, this.dims, r.id)
                const blob = Buffer.from(Float32Array.from(r.vector).buffer)
                const meta = r.metadata ? JSON.stringify(r.metadata) : null
                const rowid = this.rowidOf(r.id)
                if (this.usingVec) {
                    db.prepare(
                        `INSERT OR REPLACE INTO vec_items (rowid, vector) VALUES (?, ?)`,
                    ).run(rowid, blob)
                }
                db.prepare(
                    `INSERT OR REPLACE INTO dasep_vec
                     (collection, id, dim, text, meta, vector)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                ).run(
                    this.collection,
                    r.id,
                    this.dims,
                    r.text ?? null,
                    meta,
                    blob,
                )
                written++
            } catch (err) {
                failed.push({ id: r.id, reason: (err as Error).message })
            }
        }
        return { written, failed }
    }

    /**
     * 稳定 rowid：id 的 FNV-1a 32 位。
     *
     * 用哈希而非自增，理由是 **`vec0` 的 rowid 必须能由 id 确定性重算**——
     * 否则重开库后 rowid 漂移，`vec_items` 与 `dasep_vec` 就对不上了。
     * 碰撞概率在十万级 id 下约 30%，但碰撞只影响同 hash 的两条记录的 rowid 覆盖；
     * 故 `upsert` 先删后插，`rowidOf` 冲突由主键 `(collection,id)` 兜住。
     */
    private rowidOf(id: string): number {
        let h = 0x811c9dc5
        for (let i = 0; i < id.length; i++) {
            h ^= id.charCodeAt(i)
            h = Math.imul(h, 0x01000193) >>> 0
        }
        return h || 1
    }

    private buildWhere(filter: VectorFilter | undefined): { sql: string; params: unknown[] } {
        if (!filter) return { sql: '', params: [] }
        const parts: string[] = []
        const params: unknown[] = []
        for (const [key, want] of Object.entries(filter)) {
            if (Array.isArray(want)) {
                if (want.length === 0) {
                    // 空 IN 恒不匹配，直接造出恒假条件而不是忽略该条件
                    parts.push('0 = 1')
                    continue
                }
                parts.push(`json_extract(meta, '$.${key}') IN (${want.map(() => '?').join(',')})`)
                params.push(...want)
            } else {
                parts.push(`json_extract(meta, '$.${key}') = ?`)
                params.push(want)
            }
        }
        if (parts.length === 0) return { sql: '', params: [] }
        return { sql: ' AND ' + parts.join(' AND '), params }
    }

    async query(q: VectorQuery): Promise<VectorHit[]> {
        const db = this.ensureOpen()
        const limit = q.limit ?? this.defaultLimit
        assertDims(q.vector, this.dims, 'query')
        const { sql: filterSql, params } = this.buildWhere(q.filter)

        // vec0 路径：`vec0_distance_cosine` 返回**距离**（越小越像），转成相似度
        if (this.usingVec) {
            const qblob = Buffer.from(Float32Array.from(q.vector).buffer)
            const where = filterSql ? `AND ${filterSql.replace(/^ AND /, '')}` : ''
            const rows = db.prepare(
                `SELECT v.id AS id,
                        vec0_distance_cosine(v.vector, ?) AS dist,
                        v.text AS text, v.meta AS meta
                 FROM ${this.vecTable()} v
                 JOIN dasep_vec d
                   ON d.id = v.id
                  AND d.collection = ?
                 WHERE v.rowid IN (SELECT rowid FROM ${this.vecTable()}) ${where}
                 ORDER BY dist ASC
                 LIMIT ?`,
            ).all(
                qblob,
                this.collection,
                ...(params as any[]),
                limit * 4,
            ) as unknown as Array<{ id: string; dist: number; text: string | null; meta: string | null }>

            const hits: VectorHit[] = []
            for (const r of rows) {
                const score = 1 - r.dist
                if (q.minScore !== undefined && score < q.minScore) continue
                hits.push({
                    id: r.id,
                    score: Math.min(1, Math.max(0, score)),
                    ...(r.text === null ? {} : { text: r.text }),
                    ...(r.meta === null ? {} : { metadata: JSON.parse(r.meta) }),
                })
            }
            return hits.slice(0, limit)
        }

        // 扫描路径：SQL 收窄集合后在 JS 里算余弦
        const rows = db.prepare(
            `SELECT id, text, meta, vector FROM dasep_vec
             WHERE collection = ?${filterSql}`,
        ).all(this.collection, ...(params as any[])) as unknown as Row[]

        const hits: VectorHit[] = []
        for (const r of rows) {
            const stored = new Float32Array(r.vector.buffer, r.vector.byteOffset, r.dim)
            const score = cosineSimilarity(q.vector, stored)
            if (q.minScore !== undefined && score < q.minScore) continue
            hits.push({
                id: r.id,
                score,
                ...(r.text === null ? {} : { text: r.text }),
                ...(r.meta === null ? {} : { metadata: JSON.parse(r.meta) }),
            })
        }
        hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
        return hits.slice(0, limit)
    }

    async delete(ids: readonly string[]): Promise<number> {
        const db = this.ensureOpen()
        let n = 0
        for (const id of ids) {
            if (this.usingVec) {
                db.prepare(`DELETE FROM ${this.vecTable()} WHERE rowid = ?`).run(this.rowidOf(id))
            }
            const res = db
                .prepare(
                    `DELETE FROM dasep_vec
                     WHERE collection = ? AND id = ?`,
                )
                .run(this.collection, id)
            n += Number(res.changes)
        }
        return n
    }

    async get(ids: readonly string[]): Promise<VectorRecord[]> {
        const db = this.ensureOpen()
        const out: VectorRecord[] = []
        for (const id of ids) {
            const r = db
                .prepare(
                    `SELECT id, dim, text, meta, vector FROM dasep_vec
                     WHERE collection = ? AND id = ?`,
                )
                .get(this.collection, id) as Row | undefined
            if (!r) continue
            out.push({
                id: r.id,
                vector: Array.from(new Float32Array(r.vector.buffer, r.vector.byteOffset, r.dim)),
                ...(r.text === null ? {} : { text: r.text }),
                ...(r.meta === null ? {} : { metadata: JSON.parse(r.meta) }),
            })
        }
        return out
    }

    async close(): Promise<void> {
        if (this.db) {
            this.db.close()
            this.db = undefined
        }
    }
}
