/**
 * 技能管理表 schema（dasep_skill）—— 幂等建表。
 *
 * 库：**应用业务库** `~/.dasep/storage/dasep.db`（getDbRoot()，与 dasep_approval_task 同库，
 * 随「全局数据根目录」设置移动）—— 不是 DSH 的 main.db（那里只有 dasep_ 元数据表）。
 * dasep_ 前缀避开 DSH 的 units / u_* 表，不碰其 user_version。
 *
 * 表名取 `dasep_skill`（沿用 dasep_session_meta / dasep_approval_task 命名风格）。
 * 字段口径 = `SkillRecord`（dasep-common/types/skill-store.types.ts）：
 * - name 即主键（DSH 技能名唯一，直接承担查重）；
 * - invocation_json / tags_json 存 JSON 子对象（单表自包含、不拆关系）；
 * - state / scope / source / installed_by 预留商户统一权限与安装审核（P0 只用
 *   installed / user / bundled|user）。
 *
 * 索引：
 * - `idx_dasep_skill_state_scope`：(state, scope) —— 后期「待审核列表 / 按作用域展示」扫描。
 */
import type { IAppDb } from '@dasep-ai/common'

/** 幂等建表/建索引（CREATE TABLE IF NOT EXISTS）；连接级 PRAGMA 由 SqliteAppDb.open 负责。 */
export const SKILL_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_skill (
    name            TEXT    NOT NULL PRIMARY KEY,                          -- 技能名 kebab-case（DSH 规则，查重键）
    description     TEXT    NOT NULL DEFAULT '',                           -- 展示用描述
    when_to_use     TEXT,                                                  -- 路由提示（何时用）
    invocation_json TEXT    NOT NULL DEFAULT '{"modelInvocable":true,"userInvocable":true}',
    source          TEXT    NOT NULL DEFAULT 'user',                       -- bundled/official/team/community/user
    scope           TEXT    NOT NULL DEFAULT 'user',                       -- user/project/merchant（预留）
    state           TEXT    NOT NULL DEFAULT 'installed',                  -- installed/pending/approved/denied/update
    version         TEXT    NOT NULL DEFAULT '0.1.0',
    install_path    TEXT    NOT NULL DEFAULT '',                           -- 执行面关联点（磁盘技能根）
    file_hash       TEXT    NOT NULL DEFAULT '',                           -- SKILL.md sha256（查重）
    tags_json       TEXT,                                                  -- 标签数组（检索/展示）
    risk            TEXT    NOT NULL DEFAULT 'low',                        -- low/medium/high（对齐 skill-pack.json）
    installed_by    TEXT    NOT NULL DEFAULT '',                           -- 安装人（预留多用户）
    enabled         INTEGER NOT NULL DEFAULT 1,                            -- 启用开关（0=禁用，聊天 / 不显示）
    created_at      INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at      INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_skill_state_scope
    ON dasep_skill (state, scope);
`

/**
 * 幂等建表（三步语义，返回是否发生过**结构变更**）：
 * 1. 表不存在 → 执行完整 DDL → true；
 * 2. 表已存在但**缺列**（历史版本建的表）→ ALTER TABLE ADD COLUMN 幂等补列 → true；
 * 3. 表已存在且结构完整 → 直接跳过 → false。
 */
export async function ensureSkillSchema(db: IAppDb): Promise<boolean> {
    const rows = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_skill'",
    )
    if (rows.length === 0) {
        await db.exec(SKILL_SCHEMA_SQL)
        return true
    }
    const cols = await db.query<{ name: string }>('PRAGMA table_info(dasep_skill)')
    const names = new Set(cols.map((c) => c.name))
    let changed = false
    // 未来加列在此追加 (列名, DDL) 对；历史版本缺列时幂等补列。
    const missing: ReadonlyArray<readonly [string, string]> = [
        ['enabled', 'enabled INTEGER NOT NULL DEFAULT 1'],
    ]
    for (const [col, ddl] of missing) {
        if (!names.has(col)) {
            await db.exec(`ALTER TABLE dasep_skill ADD COLUMN ${ddl}`)
            changed = true
        }
    }
    return changed
}
