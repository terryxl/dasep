/**
 * 知识库本地索引 store（dasep-storage / knowledge-index）
 *
 * 实现 {@link DasepKnowledgeIndexStore}：BM25 倒排全文索引（补本地向量库无关键词召回段）
 * + source→chunkIds 映射（remove 按源删除）。
 *
 * 落点：`~/.dasep/storage/knowledge-index.json`（目录取 `getDbRoot()`）。数据是**运行时
 * 派生索引**（丢了可随摄取重建），load 损坏不抛错 → 空索引（回到只靠语义召回），不拖垮启动。
 *
 * 内存结构外露 {@link flush}：索引/删除后不立即落盘（频繁），由 knowledge-ingest 每轮
 * 扫描完成后调一次 `flush()` 落盘。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DasepKnowledgeIndexStore, KeywordHit } from '@dasep-ai/common'
import { tokenize, bm25Score, type Bm25IndexSnapshot } from './bm25.ts'

/** 索引文件名（相对 storageDir）。 */
export const KNOWLEDGE_INDEX_FILENAME = 'knowledge-index.json'

export interface KnowledgeIndexStoreOptions {
    storageDir?: string
}

export class KnowledgeIndexStore implements DasepKnowledgeIndexStore {
    private readonly filePath: string
    /** docId → 文档统计（含原文，供关键词命中回显） */
    private docs = new Map<string, { length: number; sourcePath: string; headingPath?: string; tf: Map<string, number>; text: string }>()
    /** term → docId → tf */
    private postings = new Map<string, Map<string, number>>()
    /** sourcePath → docId 集合 */
    private sourceMap = new Map<string, Set<string>>()

    constructor(storageDir: string) {
        this.filePath = join(storageDir, KNOWLEDGE_INDEX_FILENAME)
    }

    async indexChunk(entry: { sourcePath: string; chunkId: string; text: string; headingPath?: string }): Promise<void> {
        // 幂等：先清旧倒排（同 chunkId 覆盖）
        this.removeChunk(entry.chunkId)
        const tf = new Map<string, number>()
        for (const term of tokenize(entry.text)) tf.set(term, (tf.get(term) ?? 0) + 1)
        const length = [...tf.values()].reduce((a, b) => a + b, 0)
        this.docs.set(entry.chunkId, { length, sourcePath: entry.sourcePath, headingPath: entry.headingPath, tf, text: entry.text })
        for (const [term, count] of tf) {
            let p = this.postings.get(term)
            if (!p) {
                p = new Map<string, number>()
                this.postings.set(term, p)
            }
            p.set(entry.chunkId, count)
        }
        let set = this.sourceMap.get(entry.sourcePath)
        if (!set) {
            set = new Set<string>()
            this.sourceMap.set(entry.sourcePath, set)
        }
        set.add(entry.chunkId)
    }

    async removeSource(sourcePath: string): Promise<void> {
        const ids = this.sourceMap.get(sourcePath)
        if (!ids) return
        for (const id of [...ids]) this.removeChunk(id)
        this.sourceMap.delete(sourcePath)
    }

    async searchKeywords(query: string, topK = 8): Promise<KeywordHit[]> {
        const terms = [...new Set(tokenize(query))]
        if (terms.length === 0) return []
        const N = this.docs.size
        if (N === 0) return []
        const totalLen = [...this.docs.values()].reduce((a, d) => a + d.length, 0)
        const avg = totalLen / N

        // 候选 doc + 累加得分
        const scores = new Map<string, { score: number; docId: string }>()
        for (const term of terms) {
            const p = this.postings.get(term)
            if (!p) continue
            const df = p.size
            for (const [docId, tf] of p) {
                const d = this.docs.get(docId)
                if (!d) continue
                const s = bm25Score(tf, d.length, N, avg, df)
                const cur = scores.get(docId)
                if (cur) cur.score += s
                else scores.set(docId, { score: s, docId })
            }
        }
        const sorted = [...scores.values()].sort((a, b) => b.score - a.score).slice(0, topK)
        return sorted.map(({ docId, score }) => {
            const d = this.docs.get(docId)!
            return { chunkId: docId, sourcePath: d.sourcePath, score, headingPath: d.headingPath, text: d.text }
        })
    }

    async idsBySource(sourcePath: string): Promise<string[]> {
        return [...(this.sourceMap.get(sourcePath) ?? [])]
    }

    /** 删除单个 chunk 的倒排与 docs（幂等；不删 sourceMap 映射，由调用方统一处理）。 */
    private removeChunk(chunkId: string): void {
        const d = this.docs.get(chunkId)
        if (!d) return
        for (const term of d.tf.keys()) {
            const p = this.postings.get(term)
            p?.delete(chunkId)
            if (p && p.size === 0) this.postings.delete(term)
        }
        this.docs.delete(chunkId)
        // 顺带从 sourceMap 移除（若已知）
        const set = this.sourceMap.get(d.sourcePath)
        if (set) {
            set.delete(chunkId)
            if (set.size === 0) this.sourceMap.delete(d.sourcePath)
        }
    }

    /** 落盘（knowledge-ingest 每轮扫描后调用）。 */
    async flush(): Promise<void> {
        const snapshot: Bm25IndexSnapshot = {
            docs: Object.fromEntries(
                [...this.docs].map(([id, d]) => [id, { length: d.length, sourcePath: d.sourcePath, headingPath: d.headingPath, text: d.text, tf: [...d.tf] }]),
            ),
            postings: Object.fromEntries([...this.postings].map(([t, m]) => [t, Object.fromEntries(m)])),
            sourceMap: Object.fromEntries([...this.sourceMap].map(([s, set]) => [s, [...set]])),
        }
        writeAtomic(this.filePath, JSON.stringify(snapshot))
    }

    /** 从盘加载重建（损坏/不存在 → 空索引，不抛错）。 */
    async load(): Promise<void> {
        try {
            if (!existsSync(this.filePath)) return
            const text = readFileSync(this.filePath, 'utf8')
            if (!text.trim()) return
            const s = JSON.parse(text) as Partial<Bm25IndexSnapshot>
            this.docs = new Map(
                Object.entries(s.docs ?? {}).map(([id, d]) => [id, { length: d.length, sourcePath: d.sourcePath, headingPath: d.headingPath, text: d.text ?? '', tf: new Map(d.tf) }]),
            )
            this.postings = new Map(Object.entries(s.postings ?? {}).map(([t, m]) => [t, new Map(Object.entries(m))]))
            this.sourceMap = new Map(Object.entries(s.sourceMap ?? {}).map(([s, arr]) => [s, new Set(arr)]))
        } catch {
            // 索引损坏 → 空索引（回到只靠语义召回），不抛错
        }
    }
}

/** 原子写：同目录写 tmp 再 rename。 */
function writeAtomic(target: string, content: string): void {
    mkdirSync(dirnameOf(target), { recursive: true })
    const tmp = `${target}.${randomUUID()}.tmp`
    try {
        writeFileSync(tmp, content, 'utf8')
        renameSync(tmp, target)
    } catch (err) {
        try {
            if (existsSync(tmp)) unlinkSync(tmp)
        } catch {
            /* 清不掉就算了 */
        }
        throw err
    }
}

function dirnameOf(p: string): string {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
    return i <= 0 ? '.' : p.slice(0, i)
}
