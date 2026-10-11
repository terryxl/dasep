/**
 * 元数据 schema（dasep_session_meta / dasep_message_meta）——幂等建表。
 *
 * 与 DSH 共用 SQLite（dasep_ 前缀避开 DSH 的 units / u_* 表，不碰其 user_version）。
 * 本模块只执行 DDL，连接/事务/查询复用 IAppDb（SqliteAppDb）能力，不直接操作 node:sqlite。
 */
import type { IAppDb } from 'dasep-common'

/** 幂等建表/建索引（CREATE TABLE IF NOT EXISTS）；连接级 PRAGMA 由 SqliteAppDb.open 负责 */
export const META_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_session_meta (
    session_id  TEXT    NOT NULL,
    user_title  TEXT,
    pinned      INTEGER NOT NULL DEFAULT 0,
    deleted     INTEGER NOT NULL DEFAULT 0,
    extra       TEXT    NOT NULL DEFAULT '{}',
    version     INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (session_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_message_meta (
    session_id  TEXT    NOT NULL,
    message_id  TEXT    NOT NULL,
    tags        TEXT    NOT NULL DEFAULT '[]',
    favorite    INTEGER NOT NULL DEFAULT 0,
    in_context  INTEGER NOT NULL DEFAULT 1,
    summary     TEXT,
    extra       TEXT    NOT NULL DEFAULT '{}',
    version     INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (session_id, message_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_msg_favorite ON dasep_message_meta (session_id, favorite);
CREATE INDEX IF NOT EXISTS idx_dasep_msg_session   ON dasep_message_meta (session_id);
`

/**
 * 幂等建表：两张表都已在则跳过（返回 false），否则执行建表 DDL（返回 true）。
 */
export async function ensureMetaSchema(db: IAppDb): Promise<boolean> {
    const rows = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('dasep_session_meta','dasep_message_meta')",
    )
    if (rows.length === 2) {
        // 已有表：迁移新增列（软删除标记），列已存在则跳过。
        const cols = await db.query<{ name: string }>('PRAGMA table_info(dasep_session_meta)')
        if (!cols.some((c) => c.name === 'deleted')) {
            await db.exec('ALTER TABLE dasep_session_meta ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0')
        }
        return false
    }
    await db.exec(META_SCHEMA_SQL)
    return true
}
