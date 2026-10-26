/**
 * 连接器管理表 schema（dasep_connector_profile / dasep_connector_instance）—— 幂等建表。
 *
 * 库：**应用业务库** `~/.dasep/storage/dasep.db`（与 dasep_skill / dasep_prompt /
 * dasep_approval_task 同库，随「全局数据根目录」设置移动）—— 不是 DSH 的 main.db。
 *
 * 字段口径 = `ConnectorProfile` / `ConnectorInstance`（dasep-common/types/connector-store.types.ts）：
 * - profile.code 主键（kebab-case）：连接器类型目录（预置 seed + 后期云端合并）；
 * - instance.server_name 主键（= DSH MCP namespace `[A-Za-z0-9_-]{1,32}`，作用域内唯一，
 *   工具名前缀 `mcp__<serverName>__`）—— 一个实例 = 一台 MCP server 配置；
 * - config_json 存实例实际配置（stdio{command,args,env,cwd} / http{url,headers}），单表自包含；
 * - credential_ref 预留 vault 凭据引用（P0 留空，secret 字段暂存 config 内）；
 * - permission_policy 预留 SaaS 权限拦截（本期空，后期由远端商户配置拉取注入）；
 * - state / scope / source / risk 预留商户统一权限与安装审核。
 *
 * 索引：
 * - `idx_dasep_connector_instance_state`：(state) —— 「已启用 / 待处理」扫描与 patch 同步。
 * - `idx_dasep_connector_instance_profile`：(profile_code) —— 按类型查实例。
 */
import type { IAppDb } from '@dasep-ai/common'

/** 幂等建表/建索引（CREATE TABLE IF NOT EXISTS）；连接级 PRAGMA 由 SqliteAppDb.open 负责。 */
export const CONNECTOR_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dasep_connector_profile (
    code             TEXT    NOT NULL PRIMARY KEY,                          -- 类型标识 kebab-case（目录主键）
    name             TEXT    NOT NULL,                                      -- 展示名（卡片标题）
    description      TEXT    NOT NULL DEFAULT '',                           -- 卡片描述
    transport        TEXT    NOT NULL DEFAULT 'stdio',                      -- stdio / streamable-http（主传输形态）
    config_template  TEXT    NOT NULL DEFAULT '[]',                         -- 表单模板（JSON：ConnectorFieldTemplate[]）
    command          TEXT,                                                  -- stdio 默认命令
    args_json        TEXT    DEFAULT '[]',                                  -- stdio 默认参数
    env_json         TEXT    DEFAULT '{}',                                  -- stdio 默认环境变量键
    url              TEXT,                                                  -- streamable-http 默认端点
    headers_json     TEXT    DEFAULT '{}',                                  -- streamable-http 默认请求头键
    icon             TEXT    DEFAULT 'plug',                                -- marketIcons 图标键
    version          TEXT    NOT NULL DEFAULT '1.0.0',
    source           TEXT    NOT NULL DEFAULT 'bundled',                    -- bundled/cloud/user（云端合并预留）
    risk             TEXT    NOT NULL DEFAULT 'low',                        -- low/medium/high（复用 RiskLevel）
    created_at       INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at       INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_connector_instance (
    server_name      TEXT    NOT NULL PRIMARY KEY,                          -- MCP namespace（工具名前缀）
    profile_code     TEXT    NOT NULL,                                      -- 关联 profile.code
    name             TEXT    NOT NULL,                                      -- 实例展示名
    transport        TEXT    NOT NULL DEFAULT 'stdio',                      -- stdio / streamable-http
    config_json      TEXT    NOT NULL DEFAULT '{}',                         -- 实际配置（ConnectorInstanceConfig）
    credential_ref   TEXT    NOT NULL DEFAULT '',                           -- 凭据引用（vault 预留，P0 空）
    permission_policy TEXT   DEFAULT '',                                    -- SaaS 权限策略（预留，本期空）
    state            TEXT    NOT NULL DEFAULT 'created',                    -- created/enabled/disabled/failed
    source           TEXT    NOT NULL DEFAULT 'user',                       -- bundled/cloud/user
    scope            TEXT    NOT NULL DEFAULT 'user',                       -- user/project/merchant（预留）
    risk             TEXT    NOT NULL DEFAULT 'low',                        -- low/medium/high
    installed_by     TEXT    NOT NULL DEFAULT '',                           -- 创建人（预留多用户）
    created_at       INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at       INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_connector_instance_state
    ON dasep_connector_instance (state);
CREATE INDEX IF NOT EXISTS idx_dasep_connector_instance_profile
    ON dasep_connector_instance (profile_code);
`

/** 幂等建表（两步：profile + instance；返回是否发生过**结构变更**）。 */
export async function ensureConnectorSchema(db: IAppDb): Promise<boolean> {
    const rows = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('dasep_connector_profile','dasep_connector_instance')",
    )
    const existing = new Set(rows.map((r) => r.name))
    if (existing.size === 0) {
        await db.exec(CONNECTOR_SCHEMA_SQL)
        return true
    }
    if (existing.size === 2) return false
    // 历史版本只建了一张表 → 补建另一张
    if (!existing.has('dasep_connector_profile')) {
        await db.exec(
            CONNECTOR_SCHEMA_SQL.slice(0, CONNECTOR_SCHEMA_SQL.indexOf('CREATE TABLE IF NOT EXISTS dasep_connector_instance')),
        )
    }
    if (!existing.has('dasep_connector_instance')) {
        await db.exec(
            CONNECTOR_SCHEMA_SQL.slice(CONNECTOR_SCHEMA_SQL.indexOf('CREATE TABLE IF NOT EXISTS dasep_connector_instance')),
        )
    }
    return true
}
