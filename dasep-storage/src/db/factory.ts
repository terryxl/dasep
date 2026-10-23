/**
 * 数据库工厂（dasep-storage / db）
 */

import { join } from 'node:path'
import { getDataRoot, DIR_NAMES, type IAppDb } from '@dasep-ai/common'
import { SqliteAppDb } from './sqlite-app-db.ts'

export type { IAppDb }

/** 创建核心业务数据库实例（默认 ~/.dasep\storage\dasep.db）。 */
export function createAppDb(dbFileName = 'dasep.db'): IAppDb {
    return new SqliteAppDb(join(getDataRoot(), DIR_NAMES.db, dbFileName))
}

/**
 * 按绝对路径创建数据库实例（复用 SqliteAppDb 打开/建表/事务/查询/关闭）。
 * 用于与 DSH 共用的元数据库（如 ~/.dasep/dsh/storages/sqlite/main.db）及 dasep 其它本地库。
 */
export function createAppDbAt(dbPath: string): IAppDb {
    return new SqliteAppDb(dbPath)
}
