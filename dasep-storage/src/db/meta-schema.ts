/**
 * 元数据 schema（dasep_session_meta / dasep_message_meta）——幂等建表。
 *
 * 与 DSH 共用 SQLite（dasep_ 前缀避开 DSH 的 units / u_* 表，不碰其 user_version）。
 * 本模块只执行 DDL，连接/事务/查询复用 IAppDb（SqliteAppDb）能力，不直接操作 node:sqlite。
 */
import type { IAppDb } from '@dasep-ai/common'

/** 幂等建表/建索引（CREATE TABLE IF NOT EXISTS）；连接级 PRAGMA 由 SqliteAppDb.open 负责 */
export const META_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_session_meta (
    session_id  TEXT    NOT NULL,
    user_title  TEXT,
    pinned      INTEGER NOT NULL DEFAULT 0,
    chat_mode   TEXT    NOT NULL DEFAULT 'task',
    workspace   TEXT,
    permission  TEXT,
    model       TEXT,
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
    liked       INTEGER NOT NULL DEFAULT 0,
    disliked    INTEGER NOT NULL DEFAULT 0,
    summary     TEXT,
    hidden      INTEGER NOT NULL DEFAULT 0,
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
        // 已有表：做增量列迁移（幂等，只补缺失的列）。删除改走 DSH 归档，dasep_session_meta 只留置顶/改名。
        await ensureSessionMetaColumns(db)
        await ensureMessageMetaColumns(db)
        return false
    }
    await db.exec(META_SCHEMA_SQL)
    return true
}

/** 建表语句之外「后加」的列（存量库迁移用）：[列名, 列定义]。新增列往这里加一行即可。 */
const SESSION_META_ADDED_COLUMNS: ReadonlyArray<readonly [string, string]> = [
    // 会话模式（仅聊天 / 任务）：2026-10-17 加。存量行按 DB 默认值视为「任务模式」——
    // 与改动前的行为一致（以前没有这个开关，等于一直任务模式），不需要数据回填。
    ['chat_mode', "TEXT NOT NULL DEFAULT 'task'"],
    // 对话级「工作空间」（CurrentWorkspace JSON 字符串；NULL=未设置→走默认）：2026-10-20 加。
    ['workspace', 'TEXT'],
    // 对话级「权限」（SandboxMode；NULL=未设置→走默认）：2026-10-20 加。
    ['permission', 'TEXT'],
    // 对话级「模型」（ModelSelection JSON 字符串；NULL=未设置→走默认）：2026-10-20 加。
    ['model', 'TEXT'],
]

const MESSAGE_META_ADDED_COLUMNS: ReadonlyArray<readonly [string, string]> = [
    ['liked', 'INTEGER NOT NULL DEFAULT 0'],
    ['disliked', 'INTEGER NOT NULL DEFAULT 0'],
    ['hidden', 'INTEGER NOT NULL DEFAULT 0'],
]

/** 幂等补齐 dasep_session_meta 的后加列（列清单对不上 → ALTER TABLE ADD COLUMN）。 */
async function ensureSessionMetaColumns(db: IAppDb): Promise<void> {
    const cols = await db.query<{ name: string }>("SELECT name FROM pragma_table_info('dasep_session_meta')")
    const have = new Set(cols.map((c) => c.name))
    for (const [col, ddl] of SESSION_META_ADDED_COLUMNS) {
        if (!have.has(col)) {
            await db.exec(`ALTER TABLE dasep_session_meta ADD COLUMN ${col} ${ddl}`)
        }
    }
}

/** 幂等补齐 dasep_message_meta 的后加列（列清单对不上 → ALTER TABLE ADD COLUMN）。 */
async function ensureMessageMetaColumns(db: IAppDb): Promise<void> {
    const cols = await db.query<{ name: string }>("SELECT name FROM pragma_table_info('dasep_message_meta')")
    const have = new Set(cols.map((c) => c.name))
    for (const [col, ddl] of MESSAGE_META_ADDED_COLUMNS) {
        if (!have.has(col)) {
            await db.exec(`ALTER TABLE dasep_message_meta ADD COLUMN ${col} ${ddl}`)
        }
    }
}
