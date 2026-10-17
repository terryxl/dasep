/**
 * 业务审核单 schema（dasep_approval_task）—— 幂等建表。
 *
 * 与 DSH 共用 SQLite（dasep_ 前缀避开 DSH 的 units / u_* 表，不碰其 user_version）。
 * 表名取 `dasep_approval_task`（沿用 dasep_session_meta 的命名风格；不叫裸 `approval_task`，
 * 避免与 store-sql 表清单里的同名表混淆 —— 那是另一个库 / 插件）。
 *
 * 字段口径 = `ApprovalTask`（§6.5）+ 施工单 §九：JSON 列存子对象（subject / approver /
 * decision / business 等），单表自包含、不拆关系；`expires_at` 存**绝对** ISO 时刻
 * （§3.13，跨天重启后相对时间无意义）。
 *
 * 索引：
 * - `idx_dasep_approval_live`：**唯一** `(session_id, idempotency_key)` —— 防重复建单
 *   （闸门同键命中即复用单号，§6.5 ④）。
 * - `idx_dasep_approval_scan`：`(status, expires_at)` —— 惰性过期扫描 + 待审列表。
 */
import type { IAppDb } from 'dasep-common'

/** 幂等建表/建索引（CREATE TABLE IF NOT EXISTS）；连接级 PRAGMA 由 SqliteAppDb.open 负责。 */
export const APPROVAL_TASK_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_approval_task (
    task_id           TEXT    NOT NULL PRIMARY KEY,
    ticket_code       TEXT    NOT NULL,
    tenant_id         TEXT    NOT NULL,
    subject_json      TEXT    NOT NULL,
    matched_rule_json TEXT,
    session_id        TEXT    NOT NULL,
    turn_id           TEXT,
    call_id           TEXT,
    tool_name         TEXT    NOT NULL,
    asked_at          INTEGER NOT NULL,
    task_kind         TEXT    NOT NULL,
    business_json     TEXT,
    amount_json       TEXT,
    risk              TEXT    NOT NULL,
    args_summary      TEXT,
    diff_json         TEXT,
    preview_json      TEXT,
    status            TEXT    NOT NULL DEFAULT 'pending',
    approver_json     TEXT    NOT NULL,
    decision_json     TEXT,
    idempotency_key   TEXT    NOT NULL,
    expires_at        TEXT    NOT NULL,
    consumed_at       TEXT,
    decision_source   TEXT,
    revision          INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at        INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dasep_approval_live
    ON dasep_approval_task (session_id, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_dasep_approval_scan
    ON dasep_approval_task (status, expires_at);
`

/** 幂等建表：表已存在则跳过（返回 false），否则执行建表 DDL（返回 true）。 */
export async function ensureApprovalTaskSchema(db: IAppDb): Promise<boolean> {
    const rows = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_approval_task'",
    )
    if (rows.length > 0) return false
    await db.exec(APPROVAL_TASK_SCHEMA_SQL)
    return true
}
