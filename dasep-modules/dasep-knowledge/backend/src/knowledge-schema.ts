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
import type { KnowledgeGroupId, KnowledgeKind } from './knowledge.types.js'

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

/** 种子分组（对齐桌面 LIB_GROUPS）。 */
const SEED_GROUPS: { groupId: KnowledgeGroupId; title: string; icon: string; sort: number }[] = [
  { groupId: 'mine', title: '我的空间', icon: 'user', sort: 0 },
  { groupId: 'team', title: '团队空间', icon: 'layers', sort: 1 },
]

/** 种子空间（对齐桌面 LIB_GROUPS.spaces）。 */
const SEED_SPACES: { spaceId: string; name: string; groupId: KnowledgeGroupId; sort: number }[] = [
  { spaceId: 's-fin', name: '财务共享', groupId: 'mine', sort: 0 },
  { spaceId: 's-sales', name: '销售中心', groupId: 'mine', sort: 1 },
  { spaceId: 's-proj', name: '项目知识库', groupId: 'mine', sort: 2 },
  { spaceId: 't-norm', name: '部门规范', groupId: 'team', sort: 0 },
  { spaceId: 't-dict', name: '数据字典', groupId: 'team', sort: 1 },
  { spaceId: 't-admin', name: '行政制度', groupId: 'team', sort: 2 },
]

/** 种子条目（对齐桌面 LIB_ITEMS 去重后；updated 以「now − 偏移」构造相对时间）。 */
const SEED_ITEMS: { id: string; title: string; kind: KnowledgeKind; spaceId: string; owner: string; hoursAgo: number }[] = [
  { id: 'i1', title: '月度财务对账流程说明', kind: 'doc', spaceId: 's-fin', owner: '陈璐', hoursAgo: 3 },
  { id: 'i2', title: '2026 销售目标拆解表', kind: 'sheet', spaceId: 's-sales', owner: '王磊', hoursAgo: 6 },
  { id: 'i3', title: '客户异议处理话术', kind: 'prompt', spaceId: 's-sales', owner: '赵敏', hoursAgo: 12 },
  { id: 'i4', title: '报销单据规范 v3', kind: 'doc', spaceId: 's-fin', owner: '陈璐', hoursAgo: 20 },
  { id: 'i5', title: '风险合规审查技能', kind: 'skill', spaceId: 's-proj', owner: '李强', hoursAgo: 30 },
  { id: 'i6', title: '本地合同模板集', kind: 'doc', spaceId: '', owner: '王磊', hoursAgo: 72 },
  { id: 'i7', title: '离线商品库快照', kind: 'sheet', spaceId: '', owner: '赵敏', hoursAgo: 78 },
  { id: 'i8', title: '部门行为规范手册', kind: 'doc', spaceId: 't-norm', owner: '孙悦', hoursAgo: 120 },
  { id: 'i9', title: '主数据字段字典', kind: 'sheet', spaceId: 't-dict', owner: '周航', hoursAgo: 150 },
  { id: 'i10', title: '会议室预订注意事项', kind: 'doc', spaceId: 't-admin', owner: '孙悦', hoursAgo: 170 },
  { id: 'i11', title: '项目周报生成提示词', kind: 'prompt', spaceId: 's-proj', owner: '李强', hoursAgo: 340 },
  { id: 'i12', title: '本地备份策略说明', kind: 'doc', spaceId: '', owner: '周航', hoursAgo: 350 },
  { id: 'i13', title: '供应商准入核查技能', kind: 'skill', spaceId: 't-norm', owner: '孙悦', hoursAgo: 500 },
  { id: 'i14', title: '季度经营分析口径', kind: 'doc', spaceId: 's-sales', owner: '王磊', hoursAgo: 730 },
]

/** 空库播种：group 表无数据时写入种子（分组/空间/条目）；返回是否播了种。 */
export async function seedKnowledgeIfEmpty(db: IAppDb): Promise<boolean> {
  try {
    const rows = await db.query<{ c: number }>(
      'SELECT COUNT(*) AS c FROM dasep_knowledge_group',
    )
    if (rows.length === 0 || rows[0].c > 0) return false
    const now = Date.now()
    for (const g of SEED_GROUPS) {
      await db.exec(
        'INSERT INTO dasep_knowledge_group (group_id, title, icon, sort) VALUES (?, ?, ?, ?)',
        [g.groupId, g.title, g.icon, g.sort],
      )
    }
    for (const s of SEED_SPACES) {
      await db.exec(
        'INSERT INTO dasep_knowledge_space (space_id, name, group_id, sort) VALUES (?, ?, ?, ?)',
        [s.spaceId, s.name, s.groupId, s.sort],
      )
    }
    for (const it of SEED_ITEMS) {
      const updated = now - it.hoursAgo * 3_600_000
      await db.exec(
        `INSERT INTO dasep_knowledge_item
           (item_id, title, kind, space_id, owner, updated, local, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [it.id, it.title, it.kind, it.spaceId, it.owner, updated, it.spaceId === '' ? 1 : 0, now],
      )
    }
    return true
  } catch (e) {
    log().error(`知识库空库播种失败：${String(e)}`, {
      op: 'seed',
      error: e instanceof Error ? e : undefined,
    })
    throw e
  }
}
