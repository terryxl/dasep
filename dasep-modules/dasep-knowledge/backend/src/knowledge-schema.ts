/**
 * 知识库 schema（dasep_knowledge_*）—— 幂等建表 + 首次空库播种。
 *
 * 与 DSH 共用 SQLite（应用业务库 `~/.dasep/storage/dasep.db`），表名取
 * `dasep_knowledge_` 前缀避开 DSH 的 units / u_* 表。表：
 * - `dasep_knowledge_group`：空间分组（我的空间 / 团队空间）
 * - `dasep_knowledge_space`：空间（文件夹），归属分组
 * - `dasep_knowledge_item`：资料条目（文档/表格/技能/提示词），归属空间或本地产物；
 *   含源文件路径字段（目录摄取 source_path / 落盘 file_path）
 * - `dasep_knowledge_chunk`：切片（item 的检索片段：文本 + 标题路径；向量存向量库，
 *   chunk 表存文本供 BM25/溯源）
 *
 * 首次（group 表为空）播种桌面现有 mock 数据（LIB_GROUPS / LIB_ITEMS 语义），
 * 让知识库插件开箱即有浏览内容；之后增删改全走 DAO。
 *
 * 升级策略：逐条 `CREATE TABLE IF NOT EXISTS` + `PRAGMA table_info` 补列，
 * 兼容「已存在 group 表」的存量库（首次建表路径不重复执行全量 SQL）。
 */
import type { IAppDb } from '@dasep-ai/common'
import { getDefaultLogger } from '@dasep-ai/common'
import type { KnowledgeGroupId } from './knowledge.types.js'

const log = () => getDefaultLogger('dasep-knowledge-schema')

/** 存量 item 表需补的列（旧库升级用；新库建表已含）。 */
const ITEM_EXTRA_COLUMNS: readonly [string, string][] = [
  ["source_path", "TEXT NOT NULL DEFAULT ''"],
  ["file_path", "TEXT NOT NULL DEFAULT ''"],
]

/** 幂等建表语句（逐条执行；CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS）。 */
const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS dasep_knowledge_group (
    group_id    TEXT NOT NULL PRIMARY KEY,                       -- mine/team
    title       TEXT NOT NULL,                                   -- 分组展示名（我的空间/团队空间）
    icon        TEXT NOT NULL DEFAULT 'user',                    -- 图标 key（前端 ICONS 用）
    sort        INTEGER NOT NULL DEFAULT 0                       -- 排序
) WITHOUT ROWID;`,

  `CREATE TABLE IF NOT EXISTS dasep_knowledge_space (
    space_id    TEXT NOT NULL PRIMARY KEY,                       -- 空间 id（uuid 或种子 s-*/t-*）
    name        TEXT NOT NULL,                                   -- 空间展示名
    group_id    TEXT NOT NULL,                                   -- 归属分组 mine/team
    sort        INTEGER NOT NULL DEFAULT 0                       -- 排序
) WITHOUT ROWID;`,

  `CREATE TABLE IF NOT EXISTS dasep_knowledge_item (
    item_id     TEXT NOT NULL PRIMARY KEY,                       -- 条目 id（uuid 或种子 i*）
    title       TEXT NOT NULL,                                   -- 标题
    kind        TEXT NOT NULL,                                   -- doc/sheet/skill/prompt
    space_id    TEXT NOT NULL DEFAULT '',                        -- 归属空间；本地产物=''
    owner       TEXT NOT NULL DEFAULT '',                        -- 更新人
    updated     INTEGER NOT NULL DEFAULT (strftime('%s','now')*1000),  -- 更新时间(epoch ms)
    local       INTEGER NOT NULL DEFAULT 0,                      -- 是否本地产物（无空间归属）
    created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now')*1000),   -- 创建时刻(epoch ms)
    source_path TEXT NOT NULL DEFAULT '',                        -- 源文件绝对路径（目录摄取，本体不动）
    file_path   TEXT NOT NULL DEFAULT ''                         -- 落盘路径（手动上传/创建，storage/knowledge/local）
) WITHOUT ROWID;`,

  `CREATE INDEX IF NOT EXISTS idx_dasep_knowledge_item_space
    ON dasep_knowledge_item (space_id, updated DESC);`,

  `CREATE INDEX IF NOT EXISTS idx_dasep_knowledge_item_updated
    ON dasep_knowledge_item (updated DESC);`,

  `CREATE TABLE IF NOT EXISTS dasep_knowledge_chunk (
    chunk_id     TEXT NOT NULL PRIMARY KEY,                      -- 切片 id（uuid）
    item_id      TEXT NOT NULL,                                  -- 所属条目（溯源）
    idx          INTEGER NOT NULL,                               -- 切片序号（0 起）
    text         TEXT NOT NULL,                                  -- 切片文本
    heading_path TEXT NOT NULL DEFAULT ''                        -- 标题路径（JSON 数组串，召回溯源）
) WITHOUT ROWID;`,

  `CREATE INDEX IF NOT EXISTS idx_dasep_knowledge_chunk_item
    ON dasep_knowledge_chunk (item_id);`,
]

/** 幂等加列（存量库升级）；已存在跳过。 */
async function ensureColumn(
  db: IAppDb,
  table: string,
  column: string,
  ddl: string,
): Promise<boolean> {
  const cols = await db.query<{ name: string }>(`PRAGMA table_info(${table})`)
  if (cols.some((c) => c.name === column)) return false
  await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
  return true
}

/** 幂等建表；返回是否发生结构变更（建表/补列，用于日志）。 */
export async function ensureKnowledgeSchema(db: IAppDb): Promise<boolean> {
  try {
    let changed = false
    for (const sql of SCHEMA_STATEMENTS) {
      await db.exec(sql)
    }
    // 存量库补列（新库建表已含，PRAGMA 命中即跳过）
    for (const [col, ddl] of ITEM_EXTRA_COLUMNS) {
      changed = (await ensureColumn(db, 'dasep_knowledge_item', col, ddl)) || changed
    }
    return changed
  } catch (e) {
    log().error(`知识库建表失败：${String(e)}`, {
      op: 'schema',
      error: e instanceof Error ? e : undefined,
    })
    throw e
  }
}

/** 必要分组（UI 结构：我的空间 / 团队空间）。保留，不再播种假空间/条目。 */
const SEED_GROUPS: { groupId: KnowledgeGroupId; title: string; icon: string; sort: number }[] = [
  { groupId: 'mine', title: '我的空间', icon: 'user', sort: 0 },
  { groupId: 'team', title: '团队空间', icon: 'layers', sort: 1 },
]

/** 历史 mock 空间清单（仅用于清库；不再播种）。 */
const LEGACY_MOCK_SPACES: { spaceId: string; name: string; groupId: KnowledgeGroupId }[] = [
  { spaceId: 's-fin', name: '财务共享', groupId: 'mine' },
  { spaceId: 's-sales', name: '销售中心', groupId: 'mine' },
  { spaceId: 's-proj', name: '项目知识库', groupId: 'mine' },
  { spaceId: 't-norm', name: '部门规范', groupId: 'team' },
  { spaceId: 't-dict', name: '数据字典', groupId: 'team' },
  { spaceId: 't-admin', name: '行政制度', groupId: 'team' },
]

/** 历史 mock 条目清单（仅用于清库；不再播种）。 */
const LEGACY_MOCK_ITEM_IDS: string[] = [
  'i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8', 'i9', 'i10', 'i11', 'i12', 'i13', 'i14',
]

/**
 * 初始化分组 + 清理 mock：
 *  1. 确保「我的空间 / 团队空间」两个必要分组存在（INSERT OR IGNORE，幂等）。
 *  2. 删除历史播种的 mock 空间与 mock 条目（旧库升级清假数据；新库无则空操作）。
 * 知识库内容此后完全由真实 local 目录摄取/扫描驱动，不再播种假数据。
 * @returns 是否发生了分组写入（用于日志）。
 */
export async function seedKnowledgeIfEmpty(db: IAppDb): Promise<boolean> {
  try {
    let touched = false
    for (const g of SEED_GROUPS) {
      await db.exec(
        'INSERT OR IGNORE INTO dasep_knowledge_group (group_id, title, icon, sort) VALUES (?, ?, ?, ?)',
        [g.groupId, g.title, g.icon, g.sort],
      )
      touched = true
    }
    // 清理历史 mock 空间与条目（幂等；已无则空操作）
    if (LEGACY_MOCK_SPACES.length > 0) {
      const sids = LEGACY_MOCK_SPACES.map((s) => s.spaceId)
      await db.exec(
        `DELETE FROM dasep_knowledge_space WHERE space_id IN (${sids.map(() => '?').join(',')})`,
        sids,
      )
    }
    if (LEGACY_MOCK_ITEM_IDS.length > 0) {
      await db.exec(
        `DELETE FROM dasep_knowledge_item WHERE item_id IN (${LEGACY_MOCK_ITEM_IDS.map(() => '?').join(',')})`,
        LEGACY_MOCK_ITEM_IDS,
      )
    }
    log().info(`知识库分组就绪（mine/team）；已清理历史 mock 空间/条目${touched ? '（本次写入分组）' : ''}`, {
      op: 'seed',
    })
    return touched
  } catch (e) {
    log().error(`知识库分组初始化失败：${String(e)}`, {
      op: 'seed',
      error: e instanceof Error ? e : undefined,
    })
    throw e
  }
}
