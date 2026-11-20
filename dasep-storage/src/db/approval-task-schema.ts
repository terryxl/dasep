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
 * - `idx_dasep_approval_live`：**唯一** `(idempotency_key)` —— 防重复建单
 *   （闸门同键命中即复用单号，§6.5 ④）。2026-11-19 起唯一性**跨会话**：
 *   幂等键不再含 sessionId/turnId，改为「操作内容 + 归属主体」，
 *   同一个人在不同会话发起同一条业务操作共用一张单。
 * - `idx_dasep_approval_scan`：`(status, expires_at)` —— 惰性过期扫描 + 待审列表。
 */
import type { IAppDb } from '@dasep-ai/common'

/** 幂等建表/建索引（CREATE TABLE IF NOT EXISTS）；连接级 PRAGMA 由 SqliteAppDb.open 负责。 */
export const APPROVAL_TASK_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_approval_task (
    task_id           TEXT    NOT NULL PRIMARY KEY,                         -- 单号 uuid（唯一键）
    ticket_code       TEXT    NOT NULL,                                     -- 人读单号 AP-YYYYMMDD-####
    tenant_id         TEXT    NOT NULL,                                     -- 租户(商户)id；本地模式='local'
    user_id           TEXT    NOT NULL DEFAULT '',                          -- 发起人用户 id（快照 scope.userId）
    department_id     TEXT    NOT NULL DEFAULT '',                          -- 发起人部门 id（快照 scope.departmentId）
    subject_json      TEXT    NOT NULL,                                     -- 被审对象（operation/skill/connector/prompt-pack）
    matched_rule_json TEXT,                                                 -- 命中规则摘要（为什么问我）
    session_id        TEXT    NOT NULL,                                     -- 会话 id（跨天恢复定位）
    turn_id           TEXT,                                                 -- 回合 id（停在哪）
    call_id           TEXT,                                                 -- 锚定 ToolCard
    tool_name         TEXT    NOT NULL,                                     -- 被拦物理工具名
    asked_at          INTEGER NOT NULL,                                     -- 发起时刻(epoch ms)
    task_kind         TEXT    NOT NULL,                                     -- operation.invoke / skill.activate / ...
    business_json     TEXT,                                                 -- 业务实体块（单据号/标题）
    amount_json       TEXT,                                                 -- 金额（导出/提交类）
    risk              TEXT    NOT NULL,                                     -- 风险等级 low/medium/high
    args_summary      TEXT,                                                 -- 入参摘要（脱敏后，只供展示）
    args_json         TEXT,                                                 -- 完整入参（批准后自动执行的重放依据）
    diff_json         TEXT,                                                 -- 变更前后差异（修改类）
    preview_json      TEXT,                                                 -- 预览（导出类前 N 行）
    status            TEXT    NOT NULL DEFAULT 'pending',                   -- pending/approved/rejected/transferred/expired
    approver_json     TEXT    NOT NULL,                                     -- 解析后的审核人（resolved + spec）
    decision_json     TEXT,                                                 -- 裁决记录（by/at/outcome/comment/source）
    idempotency_key   TEXT    NOT NULL,                                     -- 幂等键（防重复建单）
    expires_at        TEXT    NOT NULL,                                     -- 绝对过期时刻(ISO 8601)
    consumed_at       TEXT,                                                 -- 一次性消费时刻（防重放）
    decision_source   TEXT,                                                 -- 裁决来源 local/cloud/im/oa
    revision          INTEGER NOT NULL DEFAULT 0,                           -- 乐观锁版本
    created_at        INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000), -- 建单时刻
    updated_at        INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)  -- 最近更新时刻
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dasep_approval_live
    ON dasep_approval_task (idempotency_key);

CREATE INDEX IF NOT EXISTS idx_dasep_approval_scan
    ON dasep_approval_task (status, expires_at);
`

/**
 * 幂等建表（三步语义，返回是否发生过**结构变更**）：
 *
 * 1. 表不存在 → 执行完整 DDL（含 `user_id` / `department_id` 等全部列）→ `true`；
 * 2. 表已存在但**缺列**（历史版本建的表）→ `ALTER TABLE ADD COLUMN` 幂等补列（不重建、
 *    不丢数据）→ `true`；
 * 3. 表已存在且结构完整 → **直接跳过**（不动表、不动数据）→ `false`。
 */
export async function ensureApprovalTaskSchema(db: IAppDb): Promise<boolean> {
    const rows = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_approval_task'",
    )
    if (rows.length === 0) {
        await db.exec(APPROVAL_TASK_SCHEMA_SQL)
        return true
    }
    // 表已存在：只补「历史版本缺的列」，结构完整则跳过
    const cols = await db.query<{ name: string }>('PRAGMA table_info(dasep_approval_task)')
    const names = new Set(cols.map((c) => c.name))
    let changed = false
    if (!names.has('user_id')) {
        await db.exec("ALTER TABLE dasep_approval_task ADD COLUMN user_id TEXT NOT NULL DEFAULT ''")
        changed = true
    }
    if (!names.has('department_id')) {
        await db.exec("ALTER TABLE dasep_approval_task ADD COLUMN department_id TEXT NOT NULL DEFAULT ''")
        changed = true
    }
    // 2026-10-17：批准后自动执行需要完整入参（argsSummary 有 500 字截断，不可重放）
    if (!names.has('args_json')) {
        await db.exec('ALTER TABLE dasep_approval_task ADD COLUMN args_json TEXT')
        changed = true
    }
    // 2026-11-19（B 方案）：幂等键去 sessionId ⇒ 唯一索引从 (session_id, idempotency_key)
    // 改为 (idempotency_key)。历史索引在旧库上已存在，`CREATE ... IF NOT EXISTS` 不会改列，
    // 必须显式比对索引列、不一致就重建（老键含 sessionId，跨行不可能重复，重建安全）。
    const idxCols = await db.query<{ name: string }>(
        "SELECT name FROM pragma_index_info('idx_dasep_approval_live')",
    )
    const colNames = idxCols.map((c) => c.name)
    const alreadyGlobal = colNames.length === 1 && colNames[0] === 'idempotency_key'
    const missingIndex = colNames.length === 0
    if (!alreadyGlobal && !missingIndex) {
        await db.exec('DROP INDEX IF EXISTS idx_dasep_approval_live')
        await db.exec(
            'CREATE UNIQUE INDEX IF NOT EXISTS idx_dasep_approval_live ON dasep_approval_task (idempotency_key)',
        )
        changed = true
    } else if (missingIndex) {
        await db.exec(
            'CREATE UNIQUE INDEX IF NOT EXISTS idx_dasep_approval_live ON dasep_approval_task (idempotency_key)',
        )
        changed = true
    }
    return changed
}
