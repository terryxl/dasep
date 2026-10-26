/**
 * 提示词管理表 schema（dasep_prompt）—— 幂等建表。
 *
 * 库：**应用业务库** `~/.dasep/storage/dasep.db`（与 dasep_skill / dasep_approval_task 同库，
 * 随「全局数据根目录」设置移动）—— 不是 DSH 的 main.db。dasep_ 前缀避开 DSH 的 units 表。
 *
 * 字段口径 = `PromptRecord`（dasep-common/types/prompt-store.types.ts）：
 * - name 即主键（kebab-case，与 DSH 技能名同规则，承担查重；为后续 slash 命令复用）；
 * - content 存模板正文（提示词无执行层，**DB 即唯一真相源**，不落盘文件——区别于技能）；
 * - tags_json 存 JSON 数组（单表自包含、不拆关系）；
 * - state / scope / source / installed_by 预留商户统一权限与安装审核（P0 只用
 *   approved / user / user）。
 *
 * 索引：
 * - `idx_dasep_prompt_state_scope`：(state, scope) —— 后期「待审核列表 / 按作用域展示」扫描。
 */
import type { IAppDb } from '@dasep-ai/common'

/** 幂等建表/建索引（CREATE TABLE IF NOT EXISTS）；连接级 PRAGMA 由 SqliteAppDb.open 负责。 */
export const PROMPT_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_prompt (
    name         TEXT    NOT NULL PRIMARY KEY,                          -- 提示词名 kebab-case（查重键 / 未来 slash 键）
    description  TEXT    NOT NULL DEFAULT '',                           -- 展示用描述
    content      TEXT    NOT NULL DEFAULT '',                           -- 模板正文 markdown（唯一真相源）
    category     TEXT,                                                  -- 分类：销售/行政/研发/数据…
    tags_json    TEXT    DEFAULT '[]',                                  -- 标签数组（检索/展示）
    version      TEXT    NOT NULL DEFAULT '1.0.0',
    source       TEXT    NOT NULL DEFAULT 'user',                       -- bundled/official/team/community/user
    scope        TEXT    NOT NULL DEFAULT 'user',                       -- user/project/merchant（预留）
    state        TEXT    NOT NULL DEFAULT 'approved',                   -- pending/approved/denied（审核预留）
    installed_by TEXT    NOT NULL DEFAULT '',                           -- 创建人（预留多用户）
    enabled      INTEGER NOT NULL DEFAULT 1,                            -- 启用开关（0=禁用，聊天 / 不显示）
    created_at   INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at   INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_prompt_state_scope
    ON dasep_prompt (state, scope);
`

/**
 * 幂等建表（三步语义，返回是否发生过**结构变更**）：
 * 1. 表不存在 → 执行完整 DDL → true；
 * 2. 表已存在但**缺列**（历史版本建的表）→ ALTER TABLE ADD COLUMN 幂等补列 → true；
 * 3. 表已存在且结构完整 → 直接跳过 → false。
 */
export async function ensurePromptSchema(db: IAppDb): Promise<boolean> {
    const rows = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_prompt'",
    )
    if (rows.length === 0) {
        await db.exec(PROMPT_SCHEMA_SQL)
        return true
    }
    const cols = await db.query<{ name: string }>('PRAGMA table_info(dasep_prompt)')
    const names = new Set(cols.map((c) => c.name))
    let changed = false
    // 未来加列在此追加 (列名, DDL) 对；历史版本缺列时幂等补列。
    const missing: ReadonlyArray<readonly [string, string]> = [
        ['enabled', 'enabled INTEGER NOT NULL DEFAULT 1'],
    ]
    for (const [col, ddl] of missing) {
        if (!names.has(col)) {
            await db.exec(`ALTER TABLE dasep_prompt ADD COLUMN ${ddl}`)
            changed = true
        }
    }
    return changed
}
