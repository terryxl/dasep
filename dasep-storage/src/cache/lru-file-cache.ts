/**
 * LruFileCache —— IFileCache 的文件缓存实现（LRU + TTL，可安全清空）。
 * 条目文件：cacheDir/<sha1(key)>         存数据字节
 * 元数据：  cacheDir/<sha1(key)>.meta.json 存 {key, ttlMs, createdAt, lastAccess}
 * LRU 依据 lastAccess 淘汰最久未访问者；TTL 依据 createdAt+ttlMs 判过期。
 */
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { IFileCache } from '@dasep-ai/common'

interface CacheMeta {
    key: string
    ttlMs?: number
    createdAt: number
    lastAccess: number
}

function hashOf(key: string): string {
    return createHash('sha1').update(key).digest('hex')
}

function metaPath(cacheDir: string, h: string): string {
    return join(cacheDir, `${h}.meta.json`)
}

export class LruFileCache implements IFileCache {
    readonly cacheDir: string

    constructor(cacheDir: string) {
        this.cacheDir = cacheDir
        mkdirSync(cacheDir, { recursive: true })
    }

    private readMeta(h: string): CacheMeta | undefined {
        const p = metaPath(this.cacheDir, h)
        if (!existsSync(p)) return undefined
        try {
            return JSON.parse(readFileSync(p, 'utf8')) as CacheMeta
        } catch {
            return undefined
        }
    }

    private writeMeta(h: string, meta: CacheMeta): void {
        writeFileSync(metaPath(this.cacheDir, h), JSON.stringify(meta), 'utf8')
    }

    private isExpired(meta: CacheMeta): boolean {
        return typeof meta.ttlMs === 'number' && Date.now() > meta.createdAt + meta.ttlMs
    }

    async get(key: string): Promise<Buffer | undefined> {
        const h = hashOf(key)
        const dataPath = join(this.cacheDir, h)
        const meta = this.readMeta(h)
        if (!meta || !existsSync(dataPath)) return undefined
        if (this.isExpired(meta)) {
            await this.delete(key)
            return undefined
        }
        meta.lastAccess = Date.now()
        this.writeMeta(h, meta)
        return readFileSync(dataPath)
    }

    async set(key: string, data: Buffer | string, ttlMs?: number): Promise<void> {
        const h = hashOf(key)
        const buf = typeof data === 'string' ? Buffer.from(data) : data
        writeFileSync(join(this.cacheDir, h), buf)
        this.writeMeta(h, { key, ...(typeof ttlMs === 'number' ? { ttlMs } : {}), createdAt: Date.now(), lastAccess: Date.now() })
    }

    async has(key: string): Promise<boolean> {
        const meta = this.readMeta(hashOf(key))
        if (!meta) return false
        if (this.isExpired(meta)) {
            await this.delete(key)
            return false
        }
        return existsSync(join(this.cacheDir, hashOf(key)))
    }

    async delete(key: string): Promise<boolean> {
        const h = hashOf(key)
        let removed = false
        const dataPath = join(this.cacheDir, h)
        if (existsSync(dataPath)) {
            unlinkSync(dataPath)
            removed = true
        }
        const mp = metaPath(this.cacheDir, h)
        if (existsSync(mp)) {
            unlinkSync(mp)
            removed = true
        }
        return removed
    }

    async clear(): Promise<void> {
        for (const name of readdirSync(this.cacheDir)) {
            if (name === '.gitkeep' || name === '.gitignore') continue
            try {
                unlinkSync(join(this.cacheDir, name))
            } catch {
                /* 忽略并发删除 */
            }
        }
    }

    async prune(maxBytes?: number, maxAgeMs?: number): Promise<number> {
        const entries: { name: string; meta: CacheMeta; size: number; lastAccess: number }[] = []
        for (const name of readdirSync(this.cacheDir)) {
            if (!name.endsWith('.meta.json')) continue
            const h = name.replace(/\.meta\.json$/, '')
            const meta = this.readMeta(h)
            if (!meta) continue
            const dataPath = join(this.cacheDir, h)
            let size = 0
            try {
                size = existsSync(dataPath) ? statSync(dataPath).size : 0
            } catch {
                continue
            }
            entries.push({ name: h, meta, size, lastAccess: meta.lastAccess })
        }
        // 淘汰候选：过期（按 ttl 或 maxAgeMs），以及最久未访问（LRU）
        const candidates = entries.filter(e =>
            this.isExpired(e.meta) ||
            (typeof maxAgeMs === 'number' && Date.now() - e.lastAccess > maxAgeMs)
        )
        entries.sort((a, b) => a.lastAccess - b.lastAccess) // 旧→新
        let removed = 0
        let used = entries.reduce((s, e) => s + e.size, 0)
        const bySize = (typeof maxBytes === 'number' && maxBytes > 0)
        for (const e of candidates) {
            if (bySize && used <= maxBytes!) break
            await this.deleteByHash(e.name)
            used -= e.size
            removed++
        }
        if (bySize) {
            for (const e of entries) {
                if (used <= maxBytes!) break
                if (candidates.includes(e)) continue
                await this.deleteByHash(e.name)
                used -= e.size
                removed++
            }
        }
        return removed
    }

    private async deleteByHash(h: string): Promise<void> {
        for (const p of [join(this.cacheDir, h), metaPath(this.cacheDir, h)]) {
            try {
                if (existsSync(p)) unlinkSync(p)
            } catch {
                /* 忽略 */
            }
        }
    }
}
