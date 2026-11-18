/**
 * 业务系统表（dasep-business / openapi-forge）—— 表定义在模块内，执行走 dasep-storage 的 IAppDb。
 *
 * 与「连接器」的关系（单向依赖，见 docs/dasep/business-system-design.zh.md）：
 *   连接器实例（dasep_connector_instance，storage 所有） → 引用 业务系统（dasep_business_system，本文件所定义）
 *   业务系统不反向引用连接器；系统只持有 credential_ref 指向连接器 server_name。
 *
 * 库：复用应用业务库 ~/.dasep/storage/dasep.db（与连接器 / 审批 / 技能同库）。
 * 幂等建表：CREATE TABLE IF NOT EXISTS + 索引；连接器实例补 system_id 关联列（防御式 ALTER）。
 */
import type { IAppDb } from '@dasep-ai/common'

/** 业务系统（逻辑实体）。一个系统可多次 / 分模块生成 OpenAPI。 */
const SYSTEM_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS dasep_business_system (
    id              TEXT    NOT NULL PRIMARY KEY,                          -- systemId
    name            TEXT    NOT NULL,                                      -- 展示名
    system_code     TEXT    NOT NULL DEFAULT '',                           -- 业务系统编码（如 yonyou / feishu）
    instance_name   TEXT    NOT NULL DEFAULT '',                           -- 实例名
    modules         TEXT    NOT NULL DEFAULT '[]',                         -- JSON 数组：模块作用域列表
    note            TEXT    NOT NULL DEFAULT '',                           -- 备注（UI 自由文本）
    base_url        TEXT    NOT NULL DEFAULT '',                           -- 系统入口地址（录制时按 origin 认系统、取凭据）
    credential_ref  TEXT    NOT NULL DEFAULT '',                           -- 凭据引用（vault ref = 连接器 server_name；未部署连接器时 = business-system/<id>）
    source          TEXT    NOT NULL DEFAULT 'user',                       -- user / cloud
    state           TEXT    NOT NULL DEFAULT 'configured',                 -- configured / enabled / disabled
    created_at      INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at      INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
) WITHOUT ROWID;
`

/** 系统的 OpenAPI 契约关联（draft / committed / approved；一个系统多份、分模块）。 */
const OPENAPI_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS dasep_business_system_openapi (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id       TEXT    NOT NULL,                                      -- 关联 dasep_business_system.id
    module_scope    TEXT    NOT NULL DEFAULT '',                           -- 模块作用域（分模块多次生成）
    version         TEXT    NOT NULL DEFAULT 'draft',
    draft_path      TEXT    NOT NULL DEFAULT '',                           -- 工作目录草稿路径（相对 cwd）
    committed_path  TEXT    NOT NULL DEFAULT '',                           -- 提交到 ~/.dasep/openapi-forge/contracts 的路径
    status          TEXT    NOT NULL DEFAULT 'draft',                      -- draft / committed / approved
    spec_hash       TEXT    NOT NULL DEFAULT '',
    endpoints       INTEGER NOT NULL DEFAULT 0,                            -- 契约 endpoint 数（落 draft 时统计）
    coverage_ratio  REAL    NOT NULL DEFAULT 0,                            -- 覆盖率（0~1；未跑覆盖报告=0）
    coverage_gaps   INTEGER NOT NULL DEFAULT 0,                            -- 覆盖缺口数
    created_at      INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at      INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
);
CREATE INDEX IF NOT EXISTS idx_business_system_openapi_system ON dasep_business_system_openapi (system_id);
`

/** 给连接器实例表补 system_id 关联列（防御式：列已存在则忽略）。 */
const CONNECTOR_ADD_SYSTEM_ID = `ALTER TABLE dasep_connector_instance ADD COLUMN system_id TEXT NOT NULL DEFAULT ''`

/** 给旧版业务系统表补 note 列（防御式：列已存在则忽略）。 */
const SYSTEM_ADD_NOTE = `ALTER TABLE dasep_business_system ADD COLUMN note TEXT NOT NULL DEFAULT ''`

/** 给旧版业务系统表补入口地址列（防御式：列已存在则忽略）。 */
const SYSTEM_ADD_BASE_URL = `ALTER TABLE dasep_business_system ADD COLUMN base_url TEXT NOT NULL DEFAULT ''`

/** 旧版契约关联表补统计列（防御式：列已存在则忽略）。 */
const OPENAPI_ADD_ENDPOINTS = `ALTER TABLE dasep_business_system_openapi ADD COLUMN endpoints INTEGER NOT NULL DEFAULT 0`
const OPENAPI_ADD_COVERAGE_RATIO = `ALTER TABLE dasep_business_system_openapi ADD COLUMN coverage_ratio REAL NOT NULL DEFAULT 0`
const OPENAPI_ADD_COVERAGE_GAPS = `ALTER TABLE dasep_business_system_openapi ADD COLUMN coverage_gaps INTEGER NOT NULL DEFAULT 0`

/** 幂等建表；返回是否发生过结构变更。缺哪张建哪张（不能整段判断——旧库可能只有一张）。 */
export async function ensureBusinessSystemSchema(db: IAppDb): Promise<boolean> {
  const rows = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('dasep_business_system','dasep_business_system_openapi')",
  )
  const existing = new Set(rows.map((r) => r.name))
  let changed = false
  if (!existing.has('dasep_business_system')) {
    await db.exec(SYSTEM_TABLE_SQL)
    changed = true
  }
  if (!existing.has('dasep_business_system_openapi')) {
    await db.exec(OPENAPI_TABLE_SQL)
    changed = true
  }
  // 补连接器 → 系统的反向关联列（WITHOUT ROWID 表 ADD COLUMN 需带默认值，已带 ''）
  try {
    await db.exec(CONNECTOR_ADD_SYSTEM_ID)
  } catch {
    // 列已存在 / 该 SQLite 版本不支持 → 忽略；反向关联也可从 business_system.credential_ref 推得
  }
  // 旧库升级：补 note 列
  try {
    await db.exec(SYSTEM_ADD_NOTE)
  } catch {
    // 列已存在 → 忽略
  }
  // 旧库升级：补系统入口地址列
  try {
    await db.exec(SYSTEM_ADD_BASE_URL)
  } catch {
    // 列已存在 → 忽略
  }
  // 旧库升级：契约关联表补统计列（endpoints / coverage_*）
  for (const sql of [OPENAPI_ADD_ENDPOINTS, OPENAPI_ADD_COVERAGE_RATIO, OPENAPI_ADD_COVERAGE_GAPS]) {
    try {
      await db.exec(sql)
      changed = true
    } catch {
      // 列已存在 → 忽略
    }
  }
  return changed
}

// ───────────────────────────────────────────────────────────── 行类型
export interface BusinessSystemRow {
  id: string
  name: string
  system_code: string
  instance_name: string
  modules: string
  note: string
  /** 系统入口地址（如 http://localhost:3000）。录制时按 origin 认系统、取凭据。 */
  base_url: string
  credential_ref: string
  source: string
  state: string
  created_at: number
  updated_at: number
}

export interface BusinessSystemOpenApiRow {
  id: number
  system_id: string
  module_scope: string
  version: string
  draft_path: string
  committed_path: string
  status: string
  spec_hash: string
  endpoints: number
  coverage_ratio: number
  coverage_gaps: number
  created_at: number
  updated_at: number
}

/**
 * 一个系统可能留下**多条**已提交行（同一次导入 → 一条记录，多次导入就多行，全部指向同一份
 * `contract.json`）。读者永远只需要**最新那一条**：
 *   - 优先 `updated_at` 新的（提交 / 就地改写都会前移它）；
 *   - 时间相同（旧数据里偶见）就按 `id` 大的算新；
 *   - 文件已经不在的（被手工删过）先排除。
 *
 * ★ 用户 2026-11-18 明确要求「这种情况应该自动取最新的」 —— 所以取最新是**默认口径**，
 *   不再靠界面上的行顺序或 `find()` 的数组顺序碰运气。
 */
export function pickCurrentCommit(
  rows: readonly BusinessSystemOpenApiRow[],
  opts: { requireFile?: boolean; exists?: (path: string) => boolean } = {},
): BusinessSystemOpenApiRow | undefined {
  const exists = opts.exists ?? (() => true)
  const candidates = rows.filter((row) => {
    if (row.committed_path === '') return false
    if (opts.requireFile === true && !exists(row.committed_path)) return false
    return true
  })
  if (candidates.length === 0) return undefined
  return candidates.reduce((best, row) => {
    if (row.updated_at > best.updated_at) return row
    if (row.updated_at < best.updated_at) return best
    return row.id > best.id ? row : best
  })
}

// ───────────────────────────────────────────────────────────── DAO
export class BusinessSystemStore {
  /**
   * ⚠️ 不用 TypeScript 的构造器参数属性（`constructor(private readonly db: …)`）：
   * 本仓测试与工具脚本用 `node --experimental-strip-types` 直接跑 TS 源码，
   * 参数属性属于「需要真正转译」的语法，strip-only 模式下会 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`
   * （同 `src/table-query.ts:133` 的处理）。改成显式字段赋值后 6 个 forge 工具即可被直接执行。
   */
  private readonly db: IAppDb

  constructor(db: IAppDb) {
    this.db = db
  }

  /** 插入或更新业务系统。 */
  async upsertSystem(s: { id: string; name: string; systemCode?: string; instanceName?: string; modules?: string[]; note?: string; baseUrl?: string; credentialRef?: string; source?: string; state?: string }): Promise<void> {
    // ★ base_url 只在 INSERT 里写、不进 ON CONFLICT：部署连接器 / 改状态这类调用不带 baseUrl，
    //   若参与 UPDATE 会把用户填的地址清空。
    await this.db.exec(
      `INSERT INTO dasep_business_system (id, name, system_code, instance_name, modules, note, base_url, credential_ref, source, state, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%s','now') * 1000)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, system_code=excluded.system_code, instance_name=excluded.instance_name,
         modules=excluded.modules, note=excluded.note, credential_ref=excluded.credential_ref, source=excluded.source,
         state=excluded.state, updated_at=strftime('%s','now') * 1000`,
      [
        s.id,
        s.name,
        s.systemCode ?? '',
        s.instanceName ?? '',
        JSON.stringify(s.modules ?? []),
        s.note ?? '',
        s.baseUrl ?? '',
        s.credentialRef ?? '',
        s.source ?? 'user',
        s.state ?? 'configured',
      ],
    )
  }

  /** 只改系统入口地址（部署连接器时回填，或用户在设置页编辑）。 */
  async setBaseUrl(id: string, url: string): Promise<void> {
    await this.db.exec('UPDATE dasep_business_system SET base_url = ?, updated_at = ? WHERE id = ?', [
      url,
      Date.now(),
      id,
    ])
  }

  /** 只改启停状态（不触碰其余列；不更新 updated_at —— 状态切换不算内容变更）。 */
  async setSystemState(id: string, state: 'configured' | 'enabled' | 'disabled'): Promise<void> {
    await this.db.exec('UPDATE dasep_business_system SET state = ? WHERE id = ?', [state, id])
  }

  /** 只改凭据引用（凭据保存 / 部署连接器时把 ref 固化到行上）。 */
  async setCredentialRef(id: string, ref: string): Promise<void> {
    await this.db.exec('UPDATE dasep_business_system SET credential_ref = ? WHERE id = ?', [ref, id])
  }

  /**
   * 连接器移除时的系统行解绑：实例名 / 凭据引用清空、状态退回 configured。
   * 带 `WHERE credential_ref = ?` 守卫——只有 ref 确实指向该连接器才动，
   * 用户后来手工改过绑定的行不被误清。
   */
  async detachConnector(id: string, serverName: string): Promise<void> {
    await this.db.exec(
      "UPDATE dasep_business_system SET instance_name = '', credential_ref = '', state = 'configured', updated_at = strftime('%s','now') * 1000 WHERE id = ? AND credential_ref = ?",
      [id, serverName],
    )
  }

  async getSystem(id: string): Promise<BusinessSystemRow | null> {
    const r = await this.db.query<BusinessSystemRow>('SELECT * FROM dasep_business_system WHERE id = ?', [id])
    return r[0] ?? null
  }

  async listSystems(): Promise<BusinessSystemRow[]> {
    return this.db.query<BusinessSystemRow>('SELECT * FROM dasep_business_system ORDER BY updated_at DESC')
  }

  async removeSystem(id: string): Promise<void> {
    await this.db.exec('DELETE FROM dasep_business_system WHERE id = ?', [id])
    await this.db.exec('DELETE FROM dasep_business_system_openapi WHERE system_id = ?', [id])
  }

  /**
   * 追加一份 OpenAPI 契约关联（draft / committed / approved）。
   * 与 recordDraftOpenApi 的区别：**永不覆盖**，一次上传就是一行 —— 契约弹出框的
   * 「多次上传 / 列表多条」靠它；/openapi 技能重录草稿才走 recordDraftOpenApi 的原地覆盖。
   */
  async addOpenApi(rec: { systemId: string; moduleScope: string; version?: string; draftPath?: string; committedPath?: string; status?: string; specHash?: string; endpoints?: number; coverageRatio?: number; coverageGaps?: number }): Promise<void> {
    await this.db.exec(
      `INSERT INTO dasep_business_system_openapi (system_id, module_scope, version, draft_path, committed_path, status, spec_hash, endpoints, coverage_ratio, coverage_gaps, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%s','now') * 1000)`,
      [
        rec.systemId,
        rec.moduleScope,
        rec.version ?? 'draft',
        rec.draftPath ?? '',
        rec.committedPath ?? '',
        rec.status ?? 'draft',
        rec.specHash ?? '',
        rec.endpoints ?? 0,
        rec.coverageRatio ?? 0,
        rec.coverageGaps ?? 0,
      ],
    )
  }

  async listOpenApi(systemId: string): Promise<BusinessSystemOpenApiRow[]> {
    return this.db.query<BusinessSystemOpenApiRow>(
      'SELECT * FROM dasep_business_system_openapi WHERE system_id = ? ORDER BY updated_at DESC',
      [systemId],
    )
  }

  async getOpenApi(id: number): Promise<BusinessSystemOpenApiRow | null> {
    const r = await this.db.query<BusinessSystemOpenApiRow>(
      'SELECT * FROM dasep_business_system_openapi WHERE id = ?',
      [id],
    )
    return r[0] ?? null
  }

  /**
   * 记录一份新生成的 draft 契约（openapi_write_contract 成功后自动调用）。
   *
   * 语义：同一 (system_id, module_scope) 已有 draft 行时**原地覆盖**（版本/hash/路径/统计
   * 刷新，updated_at 前移）——draft 本来就是可反复重录的工作副本，历史靠工作目录
   * contract/history/ 留档，不在表里堆行；commit 之后该行变 committed，下次重录另起新 draft 行。
   */
  async recordDraftOpenApi(rec: {
    systemId: string
    moduleScope: string
    version?: string
    draftPath?: string
    specHash?: string
    endpoints?: number
    coverageRatio?: number
    coverageGaps?: number
  }): Promise<void> {
    const existing = await this.db.query<{ id: number }>(
      "SELECT id FROM dasep_business_system_openapi WHERE system_id = ? AND module_scope = ? AND status = 'draft' ORDER BY updated_at DESC LIMIT 1",
      [rec.systemId, rec.moduleScope],
    )
    if (existing.length > 0) {
      await this.db.exec(
        `UPDATE dasep_business_system_openapi SET
           version = ?, draft_path = ?, spec_hash = ?, endpoints = ?,
           coverage_ratio = ?, coverage_gaps = ?, updated_at = strftime('%s','now') * 1000
         WHERE id = ?`,
        [
          rec.version ?? 'draft',
          rec.draftPath ?? '',
          rec.specHash ?? '',
          rec.endpoints ?? 0,
          rec.coverageRatio ?? 0,
          rec.coverageGaps ?? 0,
          existing[0].id,
        ],
      )
      return
    }
    await this.db.exec(
      `INSERT INTO dasep_business_system_openapi (system_id, module_scope, version, draft_path, status, spec_hash, endpoints, coverage_ratio, coverage_gaps, updated_at)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, strftime('%s','now') * 1000)`,
      [
        rec.systemId,
        rec.moduleScope,
        rec.version ?? 'draft',
        rec.draftPath ?? '',
        rec.specHash ?? '',
        rec.endpoints ?? 0,
        rec.coverageRatio ?? 0,
        rec.coverageGaps ?? 0,
      ],
    )
  }

  /** draft → committed：固化提交路径 / 最终版本号 / spec_hash（spec_hash 以提交时 manifest 为准）。 */
  async commitOpenApi(id: number, rec: { version: string; committedPath: string; specHash: string }): Promise<void> {
    await this.db.exec(
      `UPDATE dasep_business_system_openapi SET
         status = 'committed', version = ?, committed_path = ?, spec_hash = ?,
         updated_at = strftime('%s','now') * 1000
       WHERE id = ?`,
      [rec.version, rec.committedPath, rec.specHash, id],
    )
  }

  /**
   * 已提交契约的**内容**被就地改写（全域数映「显示设置」微调列顺序 / 列名）后同步版本与指纹。
   *
   * 只动 version / spec_hash / endpoints / updated_at：路径与 status 不变 —— 还是同一份正式文件，
   * 只是内容新了；`updated_at` 前移会让目录 revision 变化，前端会重新拉一次树与布局。
   */
  async updateCommittedOpenApi(
    id: number,
    rec: { version: string; specHash: string; endpoints: number },
  ): Promise<void> {
    await this.db.exec(
      `UPDATE dasep_business_system_openapi SET
         version = ?, spec_hash = ?, endpoints = ?, updated_at = strftime('%s','now') * 1000
       WHERE id = ?`,
      [rec.version, rec.specHash, rec.endpoints, id],
    )
  }

  /**
   * 把一个系统所有**已提交**契约行统一指向「系统的唯一正式契约文件」
   * （contracts/<system>/contract.json，多次导入合并后的最全一份）。
   *
   * 只动 status='committed'：approved 是人工认可过的某个具体版本，路径保持不动
   * （它的版本文件也不会被合并流程清掉）。
   * @returns 被改指向的行数
   */
  async repointCommittedOpenApi(systemId: string, committedPath: string): Promise<number> {
    const rows = await this.db.query<BusinessSystemOpenApiRow>(
      "SELECT * FROM dasep_business_system_openapi WHERE system_id = ? AND status = 'committed'",
      [systemId],
    )
    let changed = 0
    for (const row of rows) {
      if (row.committed_path === committedPath) continue
      await this.db.exec(
        `UPDATE dasep_business_system_openapi SET
           committed_path = ?, updated_at = strftime('%s','now') * 1000
         WHERE id = ?`,
        [committedPath, row.id],
      )
      changed += 1
    }
    return changed
  }

  /**
   * 有了新的「当前契约」后，把这个系统其余已提交行标成 `superseded`（已被取代）。
   *
   * 只是状态标记：文件、版本、hash 一律不动 —— 旧内容本来就在 `history/`，行留着可查历史，
   * 但界面与读者不需要再把它当作"当前契约"。
   * @returns 被标记的行数
   */
  async supersedeOtherCommits(systemId: string, keepId: number): Promise<number> {
    const rows = await this.db.query<BusinessSystemOpenApiRow>(
      "SELECT * FROM dasep_business_system_openapi WHERE system_id = ? AND status = 'committed'",
      [systemId],
    )
    let changed = 0
    for (const row of rows) {
      if (row.id === keepId) continue
      await this.db.exec(
        "UPDATE dasep_business_system_openapi SET status = 'superseded', updated_at = strftime('%s','now') * 1000 WHERE id = ?",
        [row.id],
      )
      changed += 1
    }
    return changed
  }

  /** 删除一条契约关联记录（不动工作目录与已提交文件——文件归文件，关联归关联）。 */
  async removeOpenApi(id: number): Promise<void> {
    await this.db.exec('DELETE FROM dasep_business_system_openapi WHERE id = ?', [id])
  }

  /** 各系统的契约份数（清单页一列；无契约的系统不在结果里）。 */
  async countOpenApiBySystem(): Promise<Map<string, number>> {
    const rows = await this.db.query<{ system_id: string; n: number }>(
      'SELECT system_id, COUNT(*) AS n FROM dasep_business_system_openapi GROUP BY system_id',
    )
    return new Map(rows.map((r) => [r.system_id, r.n]))
  }
}
