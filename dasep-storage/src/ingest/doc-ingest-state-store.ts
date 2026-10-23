/**
 * 摄取增量状态 store（dasep-storage / ingest）
 *
 * 落点：`~/.dasep/storage/doc-ingest-state.<scope>.json`（目录取 `getDbRoot()`；
 * 每个 scope——personal / tenant——各一个状态文件，互不影响）。
 *
 * ## 为什么放 storage 而不是 config
 * config 目录是**程序参数**（app.json，机器读、可随产品覆盖）；摄取状态是**运行时缓存**
 * （指纹 + 上次扫描时间，防重启全量重扫），跟授权快照同层更合适，可随时清空重建——
 * 它只是 doc-pipeline 增量判定的辅助，丢了最多重启全扫一遍，不是真相。
 *
 * ## 语义
 *  - `save(state)`：每次扫描完成落盘（原子写，tmp + rename，崩溃不写坏）；
 *  - `load()`：重启后续扫读指纹/lastScan；无快照 / JSON 损坏返回 `undefined`
 *    （**不抛错**——读不到只是失去增量基线，回到全扫，不该拖垮启动）。
 *
 * 内存**不在这里**：doc-pipeline 的 `scheduler.ts` 用它读写，未注入（单测/精简）时
 * 用插件内模块级内存兜底。本类只管落盘与读盘。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DocIngestState, IDocIngestStateStore } from '@dasep-ai/common'

/** 状态文件名前缀（按 scope 命名：`doc-ingest-state.<scope>.json`）。 */
export const DOC_INGEST_STATE_FILENAME = 'doc-ingest-state'

export interface DocIngestStateStoreOptions {
    /** 存储目录。省略取 `getDbRoot()`，即 `~/.dasep/storage` */
    storageDir?: string
}

export class DocIngestStateStore implements IDocIngestStateStore {
    private readonly storageDir: string

    constructor(storageDir: string) {
        this.storageDir = storageDir
    }

    /** 该 scope 的状态文件路径。 */
    private filePathFor(scope: string): string {
        return join(this.storageDir, `doc-ingest-state.${scope}.json`)
    }

    async load(scope: string): Promise<DocIngestState | undefined> {
        const filePath = this.filePathFor(scope)
        try {
            if (!existsSync(filePath)) return undefined
            const text = readFileSync(filePath, 'utf8')
            if (!text.trim()) return undefined
            const parsed = JSON.parse(text) as Partial<DocIngestState>
            if (!parsed || typeof parsed !== 'object') return undefined
            const fingerprints =
                parsed.fingerprints && typeof parsed.fingerprints === 'object' && !Array.isArray(parsed.fingerprints)
                    ? (parsed.fingerprints as DocIngestState['fingerprints'])
                    : {}
            const lastScan = typeof parsed.lastScan === 'number' ? parsed.lastScan : 0
            return { fingerprints, lastScan }
        } catch {
            // 状态损坏不抛错：失去增量基线 → 回到全扫即可，别让坏文件拖垮启动
            return undefined
        }
    }

    async save(scope: string, state: DocIngestState): Promise<void> {
        writeAtomic(this.filePathFor(scope), JSON.stringify(state, null, 2) + '\n')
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
            /* 清不掉就算了，别让清理失败盖掉原始错误 */
        }
        throw err
    }
}

function dirnameOf(p: string): string {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
    return i <= 0 ? '.' : p.slice(0, i)
}
