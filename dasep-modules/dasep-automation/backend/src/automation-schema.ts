/**
 * 自动化 schema（dasep_automation）—— 幂等建表，参考 dasep_approval_task 模式。
 *
 * 与 DSH 共用 SQLite（应用业务库 `~/.dasep/storage/dasep.db`，与本地向量库同文件）。
 * 表名取 `dasep_automation`（dasep_ 前缀避开 DSH 的 units / u_* 表，不碰其 user_version；
 * 沿用 dasep_session_meta / dasep_approval_task 命名风格）。
 *
 * 字段口径 = `Automation`（automation.types.ts）：frequency / validity 等子对象以 JSON 列
 * 存单表自包含、不拆关系；`revision` 乐观锁；`created_at` / `updated_at` 存 epoch 毫秒。
 *
 * 索引：
 * - `idx_dasep_automation_sched`：(enabled, next_run_at) —— 调度扫描（到点待跑的自动化）。
 * - `idx_dasep_automation_user`：(user_id, created_at) —— 按创建人拉列表。
 */
import type { IAppDb } from '@dasep-ai/common'

/** 幂等建表/建索引（CREATE TABLE IF NOT EXISTS）；连接级 PRAGMA 由 SqliteAppDb.open 负责。 */
export const AUTOMATION_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_automation (
    automation_id   TEXT    NOT NULL PRIMARY KEY,                         -- 自动化 id（uuid）
    tenant_id       TEXT    NOT NULL DEFAULT 'local',                     -- 租户(商户)id；本地模式='local'
    user_id         TEXT    NOT NULL DEFAULT '',                          -- 创建人用户 id（快照 scope.userId）
    name            TEXT    NOT NULL,                                     -- 名称
    prompt          TEXT    NOT NULL,                                     -- 挂载提示词
    workspace       TEXT    NOT NULL,                                     -- 运行工作空间（目录路径）
    frequency_json  TEXT    NOT NULL,                                     -- 执行频率（mode/kind/time/weekdays/monthlyDay/month/day/onceAt/intervalHours）
    validity_json   TEXT    NOT NULL,                                     -- 有效期（longTerm/start/end）
    enabled         INTEGER NOT NULL DEFAULT 1,                           -- 是否启用（1 运行 / 0 暂停）
    status          TEXT    NOT NULL DEFAULT 'idle',                      -- 运行态 idle/running/error
    run_count       INTEGER NOT NULL DEFAULT 0,                           -- 累计运行次数
    last_run_at     INTEGER,                                              -- 最近运行时刻(epoch ms)
    next_run_at     INTEGER,                                              -- 下次调度时刻(epoch ms)
    last_error      TEXT,                                                 -- 最近一次错误信息（展示/诊断）
    revision        INTEGER NOT NULL DEFAULT 0,                           -- 乐观锁版本
    created_at      INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000), -- 创建时刻(epoch ms)
    updated_at      INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)  -- 最近更新时刻(epoch ms)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_automation_sched
    ON dasep_automation (enabled, next_run_at);

CREATE INDEX IF NOT EXISTS idx_dasep_automation_user
    ON dasep_automation (user_id, created_at);
`

/**
 * 执行历史表 dasep_automation_run（dasep_automation 的 1:N 子表）。
 * 每次执行（手动 / 定时）落一条：status 生命周期 running → success/error。
 * 索引按 automation_id + started_at 倒排，支撑「某自动化的执行历史列表」。
 */
export const AUTOMATION_RUN_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_automation_run (
    run_id        TEXT    NOT NULL PRIMARY KEY,                           -- 执行记录 id（uuid）
    automation_id TEXT    NOT NULL,                                       -- 所属自动化 id（冗余 + 索引）
    tenant_id     TEXT    NOT NULL DEFAULT 'local',                       -- 租户(商户)id
    user_id       TEXT    NOT NULL DEFAULT '',                            -- 创建人用户 id（快照 scope.userId）
    trigger_type  TEXT    NOT NULL DEFAULT 'manual',                      -- 触发方式 manual/schedule
    status        TEXT    NOT NULL,                                       -- 结果态 running/success/error
    started_at    INTEGER NOT NULL,                                       -- 开始时刻(epoch ms)
    finished_at   INTEGER,                                                -- 结束时刻(epoch ms，未结束为空)
    duration_ms   INTEGER,                                                -- 耗时(ms)
    output        TEXT,                                                   -- 执行结果摘要（展示用）
    error         TEXT,                                                   -- 失败信息（status=error 时）
    created_at    INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)  -- 落库时刻(epoch ms)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_automation_run_auto
    ON dasep_automation_run (automation_id, started_at DESC);
`

/**
 * 幂等建表（三步语义，返回是否发生过**结构变更**）：
 *
 * 1. 表不存在 → 执行完整 DDL（含全部列与索引）→ `true`；
 * 2. 表已存在但**缺列**（历史版本建的表）→ `ALTER TABLE ADD COLUMN` 幂等补列（不重建、
 *    不丢数据）→ `true`；
 * 3. 表已存在且结构完整 → **直接跳过**（不动表、不动数据）→ `false`。
 *
 * 补列清单随版本累积：每新增一个列，在此追加一段 `if (!names.has(...))` 的 ALTER。
 */
export async function ensureAutomationSchema(db: IAppDb): Promise<boolean> {
    const rows = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_automation'",
    )
    if (rows.length === 0) {
        await db.exec(AUTOMATION_SCHEMA_SQL)
        await db.exec(AUTOMATION_RUN_SCHEMA_SQL)
        return true
    }
    // 表已存在：只补「历史版本缺的列」，结构完整则跳过
    const cols = await db.query<{ name: string }>('PRAGMA table_info(dasep_automation)')
    const names = new Set(cols.map((c) => c.name))
    let changed = false

    // 2026-10-22：调度扫描需要下次执行时刻
    if (!names.has('next_run_at')) {
        await db.exec('ALTER TABLE dasep_automation ADD COLUMN next_run_at INTEGER')
        changed = true
    }
    // 2026-10-22：运行计数与最近错误展示
    if (!names.has('run_count')) {
        await db.exec("ALTER TABLE dasep_automation ADD COLUMN run_count INTEGER NOT NULL DEFAULT 0")
        changed = true
    }
    if (!names.has('last_error')) {
        await db.exec('ALTER TABLE dasep_automation ADD COLUMN last_error TEXT')
        changed = true
    }
    // 执行历史子表：dasep_automation 表已存在但 run 表缺失 → 单独建（幂等）
    const runRows = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_automation_run'",
    )
    if (runRows.length === 0) {
        await db.exec(AUTOMATION_RUN_SCHEMA_SQL)
        changed = true
    }
    return changed
}
