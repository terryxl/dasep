/**
 * 授权清单本地快照（dasep-storage / authorization）
 *
 * 落点：`~/.dasep/storage/authorization-snapshot.json`（目录来自 `getDbRoot()`）。
 *
 * ## 为什么放 storage 而不是 config
 * config 目录是**程序参数**（app.json，机器读、可随产品覆盖）；授权快照是
 * **运行时 A 类缓存**（组织 / 授权关系的离线兜底，DB-4），跟业务库同层更合适，
 * 可随时清空重建——它只是云端权威清单的**最后快照**，不是真相。
 *
 * ## 语义
 *  - `save(dto)`：云端拉取**成功**时落盘（原子写，tmp + rename，崩溃不写坏）；
 *  - `load()`：云端**失败**时读快照兜底；无快照 / JSON 损坏返回 `undefined`
 *    （**不抛错**——读不到快照只是失去离线兜底，不该拖垮登录/启动）。
 *
 * 内存**不在这里**：内存直接用现有内存存储的 `set/get`（`ctx.dasepSecrets` 的
 * `dasep.authorizedAssets`），本类只管落盘与读盘，不做内存缓存。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AuthorizedAssetsDto, IAuthorizationSnapshotStore } from '@dasep-ai/common'

/** 快照文件名（相对 storageDir）。 */
export const AUTHORIZATION_SNAPSHOT_FILENAME = 'authorization-snapshot.json'

export interface AuthorizationSnapshotStoreOptions {
    /** 存储目录。省略取 `getDbRoot()`，即 `~/.dasep/storage` */
    storageDir?: string
}

export class AuthorizationSnapshotStore implements IAuthorizationSnapshotStore {
    readonly filePath: string

    constructor(storageDir: string) {
        this.filePath = join(storageDir, AUTHORIZATION_SNAPSHOT_FILENAME)
    }

    save(dto: AuthorizedAssetsDto): void {
        writeAtomic(this.filePath, JSON.stringify(dto, null, 2) + '\n')
    }

    load(): AuthorizedAssetsDto | undefined {
        try {
            if (!existsSync(this.filePath)) return undefined
            const text = readFileSync(this.filePath, 'utf8')
            if (!text.trim()) return undefined
            const parsed = JSON.parse(text) as AuthorizedAssetsDto
            if (!parsed || !Array.isArray(parsed.assets)) return undefined
            return parsed
        } catch {
            // 快照损坏不抛错：失去离线兜底即可，别让坏文件拖垮启动
            return undefined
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
            /* 清不掉就算了，别让清理失败盖掉原始错误 */
        }
        throw err
    }
}

function dirnameOf(p: string): string {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
    return i <= 0 ? '.' : p.slice(0, i)
}
