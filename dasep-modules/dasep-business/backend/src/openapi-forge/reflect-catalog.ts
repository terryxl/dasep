/**
 * 全域数映 · **真实目录构建**（P3，替代 `frontend/.../data/permission-catalog.ts` 的 mock）。
 *
 * 数据来源（全部是本地真源，不再有第二份手写目录）：
 *
 * | 树的一层 | 真源 |
 * |---|---|
 * | 业务系统（连接器实例） | `dasep_business_system` 行（系统接入页维护） |
 * | 业务模块 | 契约行的 `module_scope`（分模块生成）+ 系统行 `modules` 声明 |
 * | 表单（叶子） | **已提交契约**（`contracts/<system>/<module>/<version>.json`）经 `deriveFromOpenApiDocument` 编译出的 `ResourceSpec` |
 *
 * ★ 只收 `status='committed'` 的契约：draft 仍在工作目录、随时可被重录，不适合作为「可用数据视图」
 *   进左树（draft 的状态在「设置 → 业务系统 → 契约生成」里看）。这条口径与 P1 的
 *   「draft 自动登记 → 人工提交才算数」一致。
 *
 * ★ 口径与 mock 完全一致（复用 `dasep-common` 的同一套求值）：
 *   本文件只产出 `ReflectTreeInput`（connectors / views / assets / revision）与每张表单的
 *   `ResourceSpec`，**树仍由前端 `buildReflectTree()` 派生** —— 不造第二份树结构。
 *   本地模式 = 「我自己登记的系统我自己全都能用」，所以 assets 一律 `allow`（无 deny / 无 dataScope）。
 *
 * ★ 取数（`queryReflectView`）：按 viewId 找回契约的 `ops.list`，用**已部署连接器**的
 *   baseUrl / 凭据（`~/.dasep/openapi-forge/deployments/<serverName>.json`）实时发一次真实请求。
 *   未部署 → `deployed:false` + 明确提示，不假装有数据。
 *
 * ⚠️ 本文件不碰 DSH / cordis：只吃 `BusinessSystemStore` 与文件系统，便于 node:sqlite 冒烟。
 */
import { existsSync, readFileSync } from 'node:fs'
import {
  assetEffectOf,
  contractRiskOf,
  decideApproval,
  deriveFromOpenApiDocument,
  getDefaultLogger,
  isQueryPost,
  loadApprovalOverrides,
  logCatch,
  type AuthorizationEntry,
  type CapabilityKind,
  type ConnectorDescriptor,
  type ResourceSpec,
  type RiskLevel,
  type ViewBinding,
  type ViewConfig,
  type ViewDescriptor,
} from '@dasep-ai/common'
import { listDeployments } from '@dasep-ai/storage'
import { execForgeOp } from './call-tool.ts'
import { attachOpOrigins, attachSpecTitles } from './compile.ts'
import { currentOverrideEffect, effectiveActionOfTool } from '../business-approval-data.ts'
import { sanitizeId, toServerName } from './connector.ts'
import { tryParseJsonLossless } from './lossless-json.ts'
import { BusinessSystemStore, type BusinessSystemOpenApiRow, pickCurrentCommit } from './schema.ts'

const WHERE = { file: 'dasep-business/backend/src/openapi-forge/reflect-catalog.ts', fn: 'buildReflectCatalog' }
const log = () => getDefaultLogger('dasep-business-forge-reflect')

/** 表单能力（顺序稳定，与 `CAPABILITY_KINDS` 前五项一致）。 */
const CAPS: readonly CapabilityKind[] = ['list', 'get', 'create', 'update', 'delete']

/** 能力展示文案（授权条目 name 用）。 */
const CAP_LABEL: Readonly<Record<CapabilityKind, string>> = {
  list: '查询',
  get: '查看',
  create: '新建',
  update: '编辑',
  delete: '删除',
  export: '导出',
  import: '导入',
}

/** RPC 返回给前端的目录（前端只做 `buildReflectTree()` + `compose()`，不自己拼树）。 */
export interface ReflectCatalogDto {
  /** 版本戳（= 系统行 / 契约行的最大 updated_at；树与授权同版）。 */
  revision: string
  connectors: ConnectorDescriptor[]
  views: ViewDescriptor[]
  assets: AuthorizationEntry[]
  /** 每张表单的契约（`id` 已对齐 `viewId`，供右侧 `compose()` 直接用）。 */
  specs: ResourceSpec[]
  /**
   * 每张表单的**展示意图**（来自契约里的 `x-i18n.display`：DOM 采到的表头顺序与中文列名）。
   * 前端把它当 `ViewConfig` 喂给 `compose()` —— 于是列表就按页面上从左到右的顺序出列，
   * 而不是「按接口字段顺序取前 8 个」。没有 DOM 证据的视图不在这里出现（前端走默认布局）。
   */
  layouts: Record<string, ViewConfig>
  /**
   * 每个 toolId 在**契约里声明的**风险等级（`x-risk-level` 归一成 `low|medium|high`）。
   *
   * 只收录契约真的写了的（无声明就不出现），给 `buildOperationsOf` 当"事实输入"；
   * 没声明的 toolId 由它自己回落配置 / 内置兜底。
   */
  risks?: Record<string, RiskLevel>
}

/**
 * 审计 / 系统列：由服务端维护或只作行标识，**不是人要在表单里填的字段**。
 *
 * 为什么要这条规则（现场：永逊MES 公司A 的「编辑」弹窗）：`/update` 的请求体带着
 * `id` + `create_user` / `create_time` / `modify_user` / `modify_time`，它们来自语料里
 * 一次真实提交，于是被当成「要填的字段」画了出来。但它们只读、且提交时由整行原值带回，
 * 所以从**表单白名单**里剔掉是安全的（不影响更新请求）。
 */
const SYSTEM_COLUMN_RE =
  /^(id|tenant_id|deleted|is_deleted|version|row_version|gmt_create|gmt_modified|((create|modify|update|delete|erase)_(user|time|by|at|date|id|name))|(erp_(create|modify)_(date|time)))$/i

function isSystemColumn(name: string): boolean {
  return SYSTEM_COLUMN_RE.test(name)
}

/**
 * 契约里的 `x-i18n.display` → `ViewConfig`：列表列（表头顺序 + 中文列名）、
 * 表单字段顺序（请求体字段）、详情字段顺序（响应记录字段）。
 * 三项都没有证据时返回 `undefined`，前端退默认布局。
 */
export function layoutOf(
  doc: Record<string, unknown>,
  rs: ResourceSpec,
): ViewConfig | undefined {
  const paths = doc.paths as Record<string, Record<string, Record<string, unknown> | undefined>> | undefined
  type OpRef = { target?: { method?: unknown; path?: unknown } } | undefined
  const ops = rs.ops as Record<string, OpRef>
  const i18nOf = (
    op: OpRef,
  ): { fields?: Record<string, unknown>; display?: { list?: unknown; detail?: unknown; edit?: unknown } } | undefined => {
    const method = op?.target?.method
    const path = op?.target?.path
    if (typeof method !== 'string' || typeof path !== 'string') return undefined
    return paths?.[path]?.[method.toLowerCase()]?.['x-i18n'] as
      | { fields?: Record<string, unknown>; display?: { list?: unknown; detail?: unknown; edit?: unknown } }
      | undefined
  }
  const names = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '') : []
  const known = new Set(rs.fields.map((f) => f.name))
  const keep = (list: string[]): string[] => list.filter((n) => known.has(n))

  const out: ViewConfig = { resourceId: rs.id }
  let touched = false

  const listI18n = i18nOf(ops.list)
  const listNames = names(listI18n?.display?.list)
  if (listNames.length > 0) {
    const fields = listI18n?.fields ?? {}
    const columns = keep(listNames).map((name) => {
      const label = fields[name]
      return typeof label === 'string' && label !== '' ? { field: name, label } : { field: name }
    })
    if (columns.length > 0) {
      out.list = { columns }
      touched = true
    }
  }

  // 表单：新建 / 编辑**各有一份**「要填的字段」（顺序即请求体字段顺序）。
  // ★ 以前这里只取能拿到的那份（create 优先，缺了回落 update）并写进 `order`，
  //   但 `order` 的语义是「排序」不是「白名单」，渲染层仍会把整表字段全部画出来 ——
  //   于是公司的新建弹窗显示出编辑才该有的 7 个字段（含 create_user / create_time 等审计列）。
  //   现在把两套字段集分别写进 `createFields` / `editFields`，由 compose 按 mode 裁。
  //
  // ★ 再补一刀（用户 2026-11-19：「编辑还是显示所有字段，处理不了就优先与创建保持一致」）：
  //   `/update` 的请求体里必然带 id 和审计列（服务端回填 / 只读），它们不是「要填的字段」，
  //   不该画在编辑表单上。所以两套字段集都先剔掉审计 / 系统列；剔空了才退回原集合，
  //   实在没有可用字段时按创建那份走（保持新建与编辑一致）。
  //   剔掉不影响提交：编辑提交的 body 来自整行原值（`{...record}`），id 另由路径参数补位。
  const createRaw = keep(names(i18nOf(ops.create)?.display?.edit))
  const updateRaw = keep(names(i18nOf(ops.update)?.display?.edit))
  const createNames = createRaw.filter((name) => !isSystemColumn(name))
  const updateNames = updateRaw.filter((name) => !isSystemColumn(name))
  const createSet = createNames.length > 0 ? createNames : createRaw
  const editSet = updateNames.length > 0 ? updateNames : createSet.length > 0 ? createSet : updateRaw
  const editNames = createSet.length > 0 ? createSet : editSet
  if (editNames.length > 0) {
    const form: NonNullable<ViewConfig['form']> & { order: string[] } = { order: editNames }
    if (createSet.length > 0) form.createFields = createSet
    if (editSet.length > 0) form.editFields = editSet
    out.form = form
    touched = true
  }

  // 详情：接口返回的记录字段（顺序即响应字段顺序）
  const detailNames = keep(names(i18nOf(ops.get)?.display?.detail))
  if (detailNames.length > 0) {
    out.detail = { sections: [{ fields: detailNames }] }
    touched = true
  }

  return touched ? out : undefined
}

/** 视图 → 后端内部归属（`queryReflectView` 找系统 + 契约原文用）。 */
interface ViewSource {
  systemId: string
  moduleId: string
  /** 原始 `ResourceSpec`（`ops.list` 的 method/path 是取数依据；id 可能是 disambiguate 前的值） */
  spec: ResourceSpec
}

interface Collected {
  dto: ReflectCatalogDto
  sources: Map<string, ViewSource>
}

/**
 * 读一份「承载业务行」的 JSON 文件（已提交契约 / 部署清单），**大整数按字符串保留**。
 *
 * 为什么不用 `JSON.parse`（#11）：契约的 `examples`、`default` 里可能就写着真实主键
 * （19 位 `2123379708786774016`），`JSON.parse` 会先舍成 `2123379708786774000`，
 * 之后无论怎么转字符串都回不来了。这类文件只在「读侧」出现几次（本文件 2 处 +
 * view-layout 3 处），收口到这里，别处不改 —— 别处的 JSON 里没有行主键
 * （token 文件、coverage 统计、modules 列表），换了只会平白多一层转换风险。
 * 文件不存在 / 损坏返回 undefined（调用方自己兜底，不抛）。
 */
export function readContractJsonFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined
  try {
    const parsed = tryParseJsonLossless(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'readContractJsonFile' }, error, { path })
    return undefined
  }
}

/** 读已提交契约里的裸 spec（文件不存在 / 损坏 → undefined，不抛）。 */
function readCommittedSpec(row: BusinessSystemOpenApiRow): Record<string, unknown> | undefined {
  if (row.committed_path === '' || !existsSync(row.committed_path)) return undefined
  try {
    const parsed = readContractJsonFile(row.committed_path)
    if (parsed === undefined) return undefined
    const spec = parsed.spec
    if (spec !== undefined && spec !== null && typeof spec === 'object') return spec as Record<string, unknown>
    // 兼容「直接存裸 spec」的旧文件
    return parsed
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'readCommittedSpec' }, error, { path: row.committed_path })
    return undefined
  }
}

/** 系统行 `modules` JSON → 模块 code 列表（模块 code 是字符串，无大整数，故保持 JSON.parse）。 */
function modulesOf(row: { modules: string }): string[] {
  try {
    const parsed: unknown = JSON.parse(row.modules)
    return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === 'string' && m !== '') : []
  } catch {
    return []
  }
}

// ── 左树降噪：同一资源合并、平台内部接口剔除（2026-11-17 用户实报）──────────────────
/**
 * `deriveFromOpenApiDocument` 的 family 规则面向 REST（`/pets/{id}`），而这类国产 MES 是 RPC
 * 风格（`/api/archive/mat/getlist_v10`）——**一条接口编译出一个 spec**，于是左树里同一个业务
 * 出现两三次（物料×2、车间×2、机种×2），还混进 `Getlist` / `Systeminfo` 这种没意义的名字。
 *
 * 这里按「页面标题」把同资源的 spec 合成一个表单视图：
 *  - ops 取并集，同一能力优先保留更像「集合查询」的那条路径（`getlist` > `list` > 其它）；
 *  - `/api/platform/**`（登录 / 取密钥 / 系统信息 / 用户日志）、`/__nextjs**` 这类平台自身
 *    基础设施接口整条剔掉 —— 它们是连接器内部调用，不是给用户点选的业务表单。
 */
const INFRA_PATH_PREFIXES = ['/api/platform/', '/__nextjs', '/__next', '/openapi.json', '/health']

/** 该 spec 的所有操作是否都落在平台基础设施路径上。 */
function isInfraSpec(rs: ResourceSpec): boolean {
  const paths = Object.values(rs.ops as Partial<Record<string, { target?: { path?: string } }>>)
    .map((op) => String(op?.target?.path ?? ''))
    .filter((p) => p !== '')
  if (paths.length === 0) return false
  return paths.every((p) => INFRA_PATH_PREFIXES.some((prefix) => p.startsWith(prefix)))
}

/** 同一能力的两条候选接口，谁更该当「列表/详情」入口：集合查询类优先。 */
function opPathScore(op: { target?: { path?: string } } | undefined): number {
  const path = String(op?.target?.path ?? '').toLowerCase()
  if (path.includes('getlist')) return 4
  if (path.endsWith('/list') || path.includes('/list')) return 3
  if (path.includes('page')) return 2
  return 1
}

/**
 * 路径末段的「动词」——`/api/archive/company/getlist`、`.../update`、`.../delete/{id}`
 * 后面那段不是资源名，是动作名。合并资源时要把它剥掉，才能认出这几条是同一张表单。
 */
const OP_TAIL_VERBS = new Set([
  'get', 'getlist', 'getlistbypage', 'getbyid', 'getbykey', 'list', 'page', 'paged', 'query', 'search',
  'add', 'create', 'save', 'insert', 'update', 'edit', 'modify', 'submit', 'delete', 'del', 'remove',
  'export', 'import', 'detail', 'info', 'tree', 'options', 'batch', 'getpage',
])

/**
 * 动词类前缀：`get` / `list` / `query` … 打头的末段同样是"动作"，不是资源名。
 *
 * ★ 2026-11-19 用户实报（截图：永逊MES 左树出现两个「车间」、两个「物料」）：
 *   这些国产 RPC 接口的末段往往不是标准动词，而是「动词 + 名词」或带版本后缀：
 *     `/api/archive/line/getworkshoptree`   ← `getworkshoptree` 不在动词表 → 自成一条资源，
 *                                              标题取 x-i18n「车间」⇒ 与 `/workshop/getlist` 重名
 *     `/api/archive/mat/getbykpn`           ← `getbykpn` 同理 → 与 `mat/getlist_v10` 重名
 *     `/api/archive/mat/getlist_v10`        ← 带版本后缀，精确匹配也失败
 *   于是一个业务在左树里出现两次。识别规则改成「去掉版本后缀 + 动词前缀」之后，
 *   它们都会回落到同一个族键（`api/archive/line` / `api/archive/mat`），由 `absorbSpec`
 *   按 `opPathScore` 择优保留真正的集合查询当作列表入口，辅助查询自然被吸收掉。
 */
const OP_TAIL_PREFIXES = [
  'get', 'list', 'query', 'search', 'find', 'fetch', 'load',
  'save', 'create', 'insert', 'update', 'edit', 'modify', 'submit', 'delete', 'del', 'remove', 'add',
]

/** 末段是否是「动作名」：去版本后缀（`_v10` / `_2`）后精确命中动词表，或动词前缀打头。 */
function isVerbTail(seg: string): boolean {
  const bare = seg.toLowerCase().replace(/(_v?\d+)+$/, '')
  if (OP_TAIL_VERBS.has(bare)) return true
  return OP_TAIL_PREFIXES.some((prefix) => bare.startsWith(prefix) && bare.length > prefix.length)
}

/** spec 的代表路径：优先列表接口，其次详情 / 写接口。 */
function specPathOf(rs: ResourceSpec): string {
  const ops = rs.ops as Partial<Record<string, { target?: { path?: string } }>>
  for (const kind of ['list', 'get', 'create', 'update', 'delete']) {
    const path = String(ops[kind as keyof typeof ops]?.target?.path ?? '')
    if (path !== '') return path
  }
  return ''
}

/**
 * 资源分组键 = 去掉动词末段与 `{param}` 段后的路径。
 *
 *   `/api/archive/company/getlist`      → `api/archive/company`
 *   `/api/archive/company/update`       → `api/archive/company`
 *   `/api/archive/company/delete/{id}`  → `api/archive/company`
 *
 * ★ 2026-11-18 用户实报：契约把每个 op 编译成独立 spec（`Getlist` / `Add` / `Update` 三条），
 *   左树列表那条只有 `list`，于是**编辑页根本建不出来**，而按钮清单又是按路径前缀扫出来的
 *   ⇒ 点「修改」没有任何反应、点「新增」直接拿默认值提交。按前缀合并成一张表单才是对的。
 * 只剥「明确的动词末段」，不认识的段一律保留，避免把 `.../company` 和 `.../company/import`
 * 这类真有子资源的路径误并。
 */
export function groupKeyOf(rs: ResourceSpec): string {
  const path = specPathOf(rs)
  if (path === '') return ''
  const segs = path.split('/').filter((seg) => seg !== '')
  while (segs.length > 0) {
    const last = segs[segs.length - 1]
    if (last.startsWith('{') || isVerbTail(last)) {
      segs.pop()
      continue
    }
    break
  }
  return segs.join('/')
}

/** 把其他 spec 里多出来的字段并进来（同名以先到的为准，只补缺）。 */
function unionFields(base: ResourceSpec, extra: ResourceSpec): ResourceSpec {
  const known = new Set(base.fields.map((field) => field.name))
  const added = extra.fields.filter((field) => !known.has(field.name))
  if (added.length === 0) return base
  return { ...base, fields: [...base.fields, ...added] }
}

/**
 * 按路径动词把 POST 的写接口重新归类：`/update` → `update`、`/delete/{id}` → `delete`。
 *
 * ★ 编译侧（`derive-openapi.ts`）把 POST 一律当 `create`（`add` 与 `update` 都是 POST，
 *   光看 method 分不出来）。合并资源时必须按动词改判，否则一张表单只有「新增」能力：
 *   左树看得到「修改 / 删除」按钮（按部署清单扫出来的），但契约里没有对应 op，
 *   编辑页和删除链路都建不出来。
 */
function reclassifyWriteOps(rs: ResourceSpec): ResourceSpec {
  const ops = rs.ops as Record<string, { target?: { path?: string } } | undefined>
  const moved: Record<string, unknown> = { ...ops }
  for (const [cap, op] of Object.entries(ops)) {
    if (cap !== 'create' || op === undefined) continue
    const path = String(op?.target?.path ?? '')
    if (path === '') continue
    const segs = path.split('/').filter((seg) => seg !== '' && !seg.startsWith('{'))
    const verb = (segs[segs.length - 1] ?? '').toLowerCase()
    const nextCap = verb === 'update' || verb === 'edit' || verb === 'modify'
      ? 'update'
      : verb === 'delete' || verb === 'del' || verb === 'remove'
        ? 'delete'
        : ''
    if (nextCap === '') continue
    if (moved[nextCap] === undefined) moved[nextCap] = op
    delete moved.create
  }
  return { ...rs, ops: moved as ResourceSpec['ops'] }
}

/** 把 `extra` 的能力 op 并进 `base`（同能力按 `opPathScore` 择优，缺的补上），返回新 spec。 */
function absorbSpec(base: ResourceSpec, extra: ResourceSpec): ResourceSpec {
  const merged = unionFields(base, extra)
  const prevOps = merged.ops as Record<string, { target?: { path?: string } } | undefined>
  const nextOps = extra.ops as Record<string, { target?: { path?: string } } | undefined>
  const outOps: Record<string, unknown> = { ...prevOps }
  for (const [cap, next] of Object.entries(nextOps)) {
    if (next === undefined) continue
    const cur = outOps[cap] as { target?: { path?: string } } | undefined
    if (cur === undefined || opPathScore(next) > opPathScore(cur)) outOps[cap] = next
  }
  return { ...merged, ops: outOps as ResourceSpec['ops'] }
}

/** 合并同一资源（同路径前缀）的 spec（保留列表那条的 id / 字段 / 标题，ops 按能力择优补齐）。 */
export function mergeDerivedSpecs(list: readonly ResourceSpec[]): ResourceSpec[] {
  const byKey = new Map<string, ResourceSpec>()
  /** 分组顺序（先出现的组排在前面，与契约顺序一致） */
  const order: string[] = []
  for (const raw of list) {
    if (isInfraSpec(raw)) continue
    const rs = reclassifyWriteOps(raw)
    const key = groupKeyOf(rs) || `title:${(rs.title ?? '').trim() || rs.id}`
    const prev = byKey.get(key)
    if (prev === undefined) {
      byKey.set(key, rs)
      order.push(key)
      continue
    }
    // 基准始终是「有 list」的那条（左树点开就是它，id / 标题不能变）；两边都有就把已有能力并过去
    const preferNew = rs.ops.list !== undefined && prev.ops.list === undefined
    const base = preferNew ? rs : prev
    const extra = preferNew ? prev : rs
    byKey.set(key, absorbSpec(base, extra))
  }
  const out: ResourceSpec[] = []
  for (const key of order) {
    const spec = byKey.get(key)
    if (spec !== undefined) out.push(spec)
  }
  return out.map(promoteQueryCreate)
}

/**
 * 「POST 但其实是分页查询」的接口（`POST /api/archive/station/getlistbypage`）从 `create`
 * 改判成 `list`。
 *
 * ★ 2026-11-17 用户实报：左树点「工位 / Getlistbypage」报「没有可用的查询接口（list）」。
 *   根因是编译侧把 POST 一律当新增；但**不能**在 `derive` 里改判 —— 那种接口的响应体
 *   常常是空数组，当作 list 会因为「列表没字段」把整条 spec 丢掉（左树里连这一项都没了）。
 *   所以在目录侧只改能力标签，spec 本身照旧保留。
 */
function promoteQueryCreate(rs: ResourceSpec): ResourceSpec {
  const ops = rs.ops as Partial<Record<string, { target?: { path?: unknown } }>>
  const createPath = String(ops.create?.target?.path ?? '')
  if (createPath === '' || ops.list !== undefined || !isQueryPost(createPath)) return rs
  const moved = { ...rs, ops: { ...ops, list: ops.create } } as ResourceSpec
  delete (moved.ops as Record<string, unknown>).create
  return moved
}

/**
 * 按用户拖好的左菜单顺序排 spec（顺序存在契约文档级 `x-dasep-view-order`）。
 *
 * 存的是**与系统无关的尾部**（`api_archive_plant_getlist`）：左树 id 前缀是连接器 / 实例名，
 * 契约里的 id 前缀是系统 id，存整串会错位。没登记的 spec 保持原顺序、排在后面。
 */
function tailOfView(id: string): string {
  const hit = /^openapi:\S+?_?(api_[\s\S]*)$/.exec(id)
  return hit === null ? id : hit[1]
}

/**
 * 按 viewId 找回对应 ResourceSpec。
 *
 * ★ 两种 id 前缀同时存在：目录/左树用 `openapi:oas-<实例>_api_…`，
 *   显示设置的菜单来自 `viewLayoutList`（按系统 id 生成 `openapi:<系统id>_api_…`）。
 *   同一个表单会有两个写法，只做精确匹配就会出现「视图不存在」这种假错误，
 *   所以退化到**尾部**（`api_…`）配对。
 */
function sourceOf(sources: Map<string, ViewSource>, viewId: string): ViewSource | undefined {
  const exact = sources.get(viewId)
  if (exact !== undefined) return exact
  const tail = tailOfView(viewId)
  if (tail === viewId) return undefined
  for (const [key, src] of sources) {
    if (tailOfView(key) === tail) return src
  }
  return undefined
}

/**
 * 用户在「显示设置」里隐藏掉的视图（`x-dasep-view-hidden`，存与系统无关的尾部）。
 *
 * 隐藏只影响**展示**：spec 与契约都原样留着，设置页里还能再点出来恢复；
 * 但左树 / 全域数映不再列它，读取时也不必再解析一遍它的字段。
 */
function applyViewHidden(doc: Record<string, unknown>, list: ResourceSpec[]): ResourceSpec[] {
  const raw = doc['x-dasep-view-hidden']
  if (!Array.isArray(raw)) return list
  const hidden = new Set(raw.filter((t): t is string => typeof t === 'string' && t !== ''))
  if (hidden.size === 0) return list
  return list.filter((rs) => !hidden.has(tailOfView(rs.id)))
}

/**
 * 按用户拖好的左菜单顺序排 spec（顺序存在契约文档级 `x-dasep-view-order`）。
 *
 * 存的是**与系统无关的尾部**（`api_archive_plant_getlist`）：左树 id 前缀是连接器 / 实例名，
 * 契约里的 id 前缀是系统 id，存整串会错位。没登记的 spec 保持原顺序、排在后面。
 */
function applyViewOrder(doc: Record<string, unknown>, list: ResourceSpec[]): ResourceSpec[] {
  const raw = doc['x-dasep-view-order']
  if (!Array.isArray(raw)) return list
  const index = new Map<string, number>()
  raw.forEach((tail, i) => {
    if (typeof tail === 'string' && tail !== '') index.set(tail, i)
  })
  if (index.size === 0) return list
  const rank = (rs: ResourceSpec): number => {
    const hit = index.get(tailOfView(rs.id))
    return hit === undefined ? Number.MAX_SAFE_INTEGER : hit
  }
  return [...list].sort((a, b) => rank(a) - rank(b))
}

/**
 * 收集真实目录：系统行 → 契约行 → 编译 `ResourceSpec` → 目录四类（连接器 / 表单 / 授权 / 契约）。
 *
 * `viewId` 生成规则：默认 = `spec.id`（`openapi:<serverId>_<tag>`）；同一系统内两个模块出现
 * 相同 tag 时追加 `~<module>` 保证唯一（此时返回给前端的 spec 副本 `id` 也改成 viewId）。
 */
async function collect(store: BusinessSystemStore): Promise<Collected> {
  const rows = (await store.listSystems()).filter((r) => r.state !== 'disabled')
  const connectors: ConnectorDescriptor[] = []
  const views: ViewDescriptor[] = []
  const assets: AuthorizationEntry[] = []
  const specs: ResourceSpec[] = []
  const layouts: Record<string, ViewConfig> = {}
  /** toolId → 契约声明的风险（只收契约真写了的；没写了就不出现在这里）。 */
  const risks: Record<string, RiskLevel> = {}
  const sources = new Map<string, ViewSource>()
  const used = new Set<string>()
  let maxStamp = 0

  for (const row of rows) {
    maxStamp = Math.max(maxStamp, row.updated_at)
    const serverId = toServerName(row.id)
    const contracts = await store.listOpenApi(row.id)
    if (contracts.length === 0) continue

    /** moduleId（'' = 无模块层）→ 模块展示名 */
    const modNames = new Map<string, string>()
    for (const code of modulesOf(row)) modNames.set(code, code)

    const ownViews: ViewDescriptor[] = []
    /** 已读过的正式契约文件：一个系统只有一份（合并后的最全），多行会指向同一路径 —— 只解析一次。 */
    const seenFiles = new Set<string>()
    for (const c of contracts) {
      maxStamp = Math.max(maxStamp, c.updated_at)
      if (c.status !== 'committed') continue
      if (c.committed_path !== '' && seenFiles.has(c.committed_path)) continue
      const doc = readCommittedSpec(c)
      if (doc === undefined) {
        log().warn('已提交契约读不到 spec 文件，跳过（重新提交一次即可修复）', {
          ...WHERE,
          fn: 'collect',
          contractId: c.id,
          path: c.committed_path,
        })
        continue
      }
      if (c.committed_path !== '') seenFiles.add(c.committed_path)
      let derived: ResourceSpec[]
      try {
        // 每个 op 补自己的 origin（前后端分端口的系统：API 不在页面端口上）+ 契约里的中文标题
        derived = attachSpecTitles(
          doc,
          attachOpOrigins(doc, deriveFromOpenApiDocument(doc as never, { serverId })),
        )
        // 同一业务被拆成多条接口 → 合成一个表单；平台内部接口不进左树
        derived = mergeDerivedSpecs(derived)
        // 用户拖过的左菜单顺序（契约里的 x-dasep-view-order）
        derived = applyViewOrder(doc, derived)
        // 用户在显示设置里隐藏掉的表单（契约里的 x-dasep-view-hidden）
        derived = applyViewHidden(doc, derived)
      } catch (error) {
        logCatch(log(), { ...WHERE, fn: 'collect#derive' }, error, { contractId: c.id, systemId: row.id })
        continue
      }
      const moduleId = c.module_scope
      if (moduleId !== '' && !modNames.has(moduleId)) modNames.set(moduleId, moduleId)

      const deployed = listDeployments()
      /**
       * 路径 + 动词 → **部署清单里的真实工具名**。
       *
       * ★ 为什么必须查部署（2026-11-20 实报）：目录里拼出来的名字与 `/mcp` 的工具名不是一条规则。
       * 部署（`compileOps`）按**路径族**命名 —— `company/getlist`、`company/add`、
       * `company/delete/{id}` 各是一族，名 = `<族 id>_<动词>`，所以同一表单的四种能力
       * 长成 `…_company_getlist_list` / `…_company_add_create` / `…_company_delete_delete`。
       * 而目录这里是**合并后**的 spec（id 只剩列表族），拼出来是 `…_company_getlist_delete` ——
       * 这个工具在部署里根本不存在，写闸门反查必然落空（`unknown_table`）。
       *
       * 所以绑定名一律**取部署清单的名字**（同名同源，不再两套规则）；没部署就没有这个名字，
       * 也就不绑（页面能点但工具不存在的能力不该出现在目录里）。
       */
      const deployedNameOf = (kind: CapabilityKind, path: string): string => {
        if (path === '') return ''
        const norm = (p: string) => p.replace(/\{[^}]*\}/g, '{}')
        for (const dep of deployed) {
          for (const op of dep.ops) {
            if (op.op?.kind !== kind) continue
            const opPath = typeof op.op?.path === 'string' ? op.op.path : ''
            if (opPath === path || norm(opPath) === norm(path)) return op.name
          }
        }
        return ''
      }

      /**
       * 写能力的兄弟族：派生按「路径族」切分，`company/getlist`、`company/add`、
       * `company/delete/{id}` 是**三条独立的 ResourceSpec**（各自只有一种能力）。
       * 若只按 `rs` 自己的 ops 生成 bindings，表单里就永远没有 create/update/delete 条目 ——
       * 于是「页面能删、工具/对话删不了」（2026-11-20 实报：MCP delete 500 `unknown_table`）。
       *
       * 这里按**资源前缀**把写族挂回列表表单，名字取部署清单（见 `deployedNameOf`）。
       */
      const writeBindingsOf = (
        listPath: string,
      ): { capability: CapabilityKind; toolId: string; path: string; method: string }[] => {
        const prefix = resourcePrefixOf(listPath)
        if (prefix === '') return []
        const out: { capability: CapabilityKind; toolId: string; path: string; method: string }[] = []
        for (const other of derived) {
          for (const kind of ['create', 'update', 'delete'] as const) {
            const target = (
              other.ops as Record<string, { target?: { path?: string; method?: string } } | undefined>
            )[kind]?.target
            const path = typeof target?.path === 'string' ? target.path : ''
            if (path === '' || !path.startsWith(prefix)) continue
            if (!WRITE_HINTS[kind].some((h) => tailMatchesWrite(path, prefix, h))) continue
            const name = deployedNameOf(kind, path)
            if (name === '') continue
            out.push({
              capability: kind,
              toolId: name,
              path,
              method: typeof target?.method === 'string' ? target.method : 'post',
            })
          }
        }
        return out
      }

      /** 契约给这个 toolId 声明的风险 → 记进 DTO（契约没写就什么都不做，交给下游回落）。 */
      const noteRisk = (toolId: string, method: string, path: string): void => {
        const level = contractRiskOf(doc, method, path)
        if (level !== undefined) risks[toolId] = level
      }

      for (const rs of derived) {
        const caps = CAPS.filter((kind) => (rs.ops as Record<string, unknown>)[kind] !== undefined)
        // 没有查询能力的表单不进树（与 mock 的 §6.9.1 同一条：没有 list = 没有列表页）
        if (!caps.includes('list')) continue

        // viewId 唯一化：同 tag 跨模块时补模块后缀
        let viewId = rs.id
        if (used.has(viewId)) viewId = `${rs.id}~${sanitizeId(moduleId === '' ? 'default' : moduleId)}`
        let n = 2
        while (used.has(viewId)) viewId = `${rs.id}~${sanitizeId(moduleId === '' ? 'default' : moduleId)}_${n++}`
        used.add(viewId)

        const listPath = String(
          (rs.ops as { list?: { target?: { path?: string } } }).list?.target?.path ?? '',
        )
        const writes = writeBindingsOf(listPath)
        const readBindings: ViewBinding[] = caps.map((capability) => {
          const target = (
            rs.ops as Record<string, { target?: { path?: string; method?: string } } | undefined>
          )[capability]?.target
          const path = typeof target?.path === 'string' ? target.path : ''
          const deployedName = deployedNameOf(capability, path)
          const toolId = deployedName !== '' ? deployedName : `${sanitizeId(rs.id)}_${capability}`
          noteRisk(toolId, typeof target?.method === 'string' ? target.method : 'get', path)
          return {
            capability,
            // 有部署就取真实工具名（同一表单的四种能力可能来自四个不同路径族）
            toolId,
            target: 'tool',
          }
        })
        const bindings: ViewBinding[] = [...readBindings]
        for (const w of writes) {
          // 同一能力只留一条（合并派生后可能重复命中）
          if (bindings.some((b) => b.capability === w.capability)) continue
          noteRisk(w.toolId, w.method, w.path)
          bindings.push({ capability: w.capability, toolId: w.toolId, target: 'tool' })
        }
        const allCaps = CAPS.filter((kind) => bindings.some((b) => b.capability === kind))

        views.push({
          viewId,
          connectorId: row.id,
          ...(moduleId === '' ? {} : { moduleId }),
          title: rs.title,
          source: 'openapi',
          capabilities: allCaps,
          bindings,
        })
        ownViews.push(views[views.length - 1])

        // 本地模式：登记即授权（不写 deny / dataScope；要收窄留给后续「本地权限」）
        for (const binding of bindings) {
          // P1-3：`config/business-approval.json#authorization` 可按系统 / 能力 / 工具名收窄。
          // 默认仍是 allow（= 现状）；deny 会落到 `effect:'deny'`，执行判定 fail-closed（连审批单都不建）。
          const effect = assetEffectOf({ systemId: row.id, toolId: binding.toolId, capability: binding.capability })
          assets.push({
            assetId: binding.toolId,
            kind: 'operation',
            name: `${rs.title} · ${CAP_LABEL[binding.capability]}`,
            effect,
            subject: { kind: 'merchant', id: 'local' },
            origin: 'local-import',
            installState: 'installed',
            ...(effect === 'deny' ? { highRisk: true } : {}),
          })
        }

        specs.push(viewId === rs.id ? rs : { ...rs, id: viewId })
        // 展示意图（列表列顺序 + 中文列名）取自契约的 `x-i18n.display`
        const layout = layoutOf(doc, rs)
        if (layout !== undefined) layouts[viewId] = layout
        sources.set(viewId, { systemId: row.id, moduleId, spec: rs })
      }
    }

    if (ownViews.length === 0) continue
    connectors.push({
      connectorId: row.id,
      systemCode: row.system_code === '' ? row.id : row.system_code,
      systemName: row.name,
      instanceName: row.name,
      modules: [...modNames.entries()]
        .filter(([id]) => id !== '')
        .map(([moduleId, name]) => ({ moduleId, name })),
      displayPath: row.name,
    })
  }

  return {
    dto: {
      revision: `rev-local-${maxStamp}`,
      connectors,
      views,
      assets,
      specs,
      layouts,
      ...(Object.keys(risks).length === 0 ? {} : { risks }),
    },
    sources,
  }
}

/** 构建真实目录（RPC `reflectCatalog`；表为空时返回空目录，前端自动回落 mock）。 */
export async function buildReflectCatalog(store: BusinessSystemStore): Promise<ReflectCatalogDto> {
  return (await collect(store)).dto
}

// ── 取数（列表页）────────────────────────────────────────────────────────────

/** 取数结果（前端只在 `rows` 非空时覆盖首帧，避免空白闪烁）。 */
export interface ReflectQueryResult {
  /** 该系统是否已部署连接器（未部署 = 无法真实取数） */
  deployed: boolean
  rows: unknown[]
  error?: string
}

/** 从响应体里找「行数组」：数组本身 / 常见包装键 / `resultPath` 指定路径。 */
function extractRows(data: unknown, resultPath?: string): unknown[] {
  const walk = (value: unknown, depth: number): unknown[] => {
    if (depth > 4 || value === null || value === undefined) return []
    if (Array.isArray(value)) return value
    if (typeof value !== 'object') return []
    const obj = value as Record<string, unknown>
    if (typeof resultPath === 'string' && resultPath !== '') {
      let cur: unknown = obj
      for (const seg of resultPath.split('.').filter((s) => s !== '')) {
        if (cur === null || typeof cur !== 'object') return []
        cur = (cur as Record<string, unknown>)[seg]
      }
      const hit = walk(cur, depth + 1)
      if (hit.length > 0) return hit
    }
    for (const key of ['rows', 'items', 'records', 'list', 'content', 'data', 'result']) {
      const hit = walk(obj[key], depth + 1)
      if (hit.length > 0) return hit
    }
    return []
  }
  return walk(data, 0)
}

/**
 * 按 `viewId` 真实取数：找回契约的 `ops.list` → 用已部署连接器的 baseUrl / 凭据发请求。
 *
 * 返回 `rows: []` 的三种情况用 `error` 区分（前端文案直接用它）：
 * - 未部署连接器（`deployed:false`）：先「生成工具」再取数
 * - 契约没有 list 能力
 * - 请求失败 / HTTP 4xx/5xx（原始报文截断进 error）
 */
export async function queryReflectView(
  store: BusinessSystemStore,
  args: { viewId: string; page?: number; size?: number; search?: string },
): Promise<ReflectQueryResult> {
  const viewId = typeof args.viewId === 'string' ? args.viewId : ''
  if (viewId === '') return { deployed: false, rows: [], error: '缺少 viewId' }

  const { sources } = await collect(store)
  const src = sourceOf(sources, viewId)
  if (src === undefined) return { deployed: false, rows: [], error: `视图不存在（契约可能已删除 / 未提交）：${viewId}` }

  const dep = listDeployments().find((d) => d.systemId === src.systemId)
  if (dep === undefined) {
    return { deployed: false, rows: [], error: '该系统还没生成工具：先到「设置 → 业务系统 → 系统接入」点「生成工具」' }
  }

  const op = (src.spec.ops as Record<string, {
    target: { method: string; path: string }
    baseUrl?: string
    paramIn?: Record<string, string>
    resultPath?: string
    idField?: string
    pagination?: unknown
  } | undefined>).list
  if (op === undefined) return { deployed: true, rows: [], error: '该表单没有「查询（list）」能力' }

  // 分页参数名以契约为准（不同系统 page/pageNo/_page 各异）
  const qArgs: Record<string, unknown> = {}
  const pag = op.pagination as { pageParam?: string; sizeParam?: string; cursorParam?: string } | undefined
  const size = typeof args.size === 'number' && args.size > 0 ? Math.min(args.size, 500) : 200
  if (pag?.pageParam !== undefined) qArgs[pag.pageParam] = typeof args.page === 'number' && args.page > 0 ? args.page : 1
  if (pag?.sizeParam !== undefined) qArgs[pag.sizeParam] = size
  if (typeof args.search === 'string' && args.search !== '') qArgs.search = args.search

  const res = await execForgeOp({
    baseUrl: dep.baseUrl,
    op: {
      kind: 'list',
      method: op.target.method,
      path: op.target.path,
      paramIn: op.paramIn,
      resultPath: op.resultPath,
      idField: op.idField,
      pagination: op.pagination,
      ...(op.baseUrl !== undefined && op.baseUrl !== '' ? { baseUrl: op.baseUrl } : {}),
    },
    args: qArgs,
    credRef: dep.credRef,
  })

  if (!res.ok) return { deployed: true, rows: [], error: res.error ?? res.head }
  if (res.json === undefined) {
    return { deployed: true, rows: [], error: `响应不是 JSON：${res.text.slice(0, 200)}` }
  }
  const rows = extractRows(res.json, op.resultPath)
  return { deployed: true, rows: rows.slice(0, size) }
}

/** 写能力（新增 / 修改 / 删除）——全域数映列表上的按钮就按这份清单出。 */
export interface ReflectActionOp {
  /** create = 新增、update = 修改、delete = 删除 */
  kind: 'create' | 'update' | 'delete'
  method: string
  path: string
  /** 契约里的中文名（x-i18n.title 优先，其次 summary） */
  label: string
  /** x-risk-level（空 = 契约没标） */
  riskLevel: string
  /** 该按钮被用户在「显示设置」里关掉了吗（关掉的仍然返回，供设置页翻回来） */
  hidden: boolean
  /**
   * 这个按钮对应的**能力 id**（`<systemId>.<resource>.<kind>`）。
   *
   * 设置页把"必须审核 / 不审核 / 直接拒绝"存到自定义档位时，键就用它 —— 这是按钮的稳定身份，
   * 与 method/path 无关（改接口路径不会让档位失效）。取不到（工具没生成）时为空串。
   */
  toolId: string
  /** 当前生效的自定义档位；`null` = 跟随全局默认（该文件里没这个键）。 */
  override: 'approve' | 'pass' | 'block' | null
  /** 当前**实际生效**的判定动作（自定义优先，其次全局默认），用于 UI 上"现在是什么状态"。 */
  effective: 'approve' | 'pass' | 'block' | 'redact' | 'limit' | 'unknown'
}

/** 一次写调用的结果：直接拿后端真实 HTTP 状态与响应体（前端只做提示，不编结果）。 */
export interface ReflectCallResult {
  ok: boolean
  status: number
  /** 原始响应体（截断 500 字） */
  body: string
  /** 出错时的整句提示（HTTP 4xx/5xx / 网络失败 / 缺接口） */
  error?: string
  /**
   * 写操作**没有真正执行**，而是挂起等人工审核（页面按钮与对话同一出口）。
   *
   * `ok=false` + `pending=true`：不是失败，是「已提交审核」——前端照常展示 `error` 文案即可，
   * 需要跳审批页时用 `taskId` / `ticketCode`。
   */
  pending?: boolean
  taskId?: string
  ticketCode?: string
  method?: string
  path?: string
}

/** 写接口的「语义识别」：路径末段带这些词就归到对应能力（契约里没有就整条不出现）。 */
const WRITE_HINTS: Record<'create' | 'update' | 'delete', readonly string[]> = {
  create: ['add', 'adds', 'save', 'insert', 'create', 'new'],
  update: ['update', 'modify', 'edit', 'set'],
  delete: ['delete', 'remove', 'del'],
}

interface WriteOp {
  kind: 'create' | 'update' | 'delete'
  method: string
  path: string
  /** 路径里的参数名（前端只给 id 时，后端按它补位） */
  pathParams: string[]
}

/** 列表路径 → 同资源前缀（去掉末段动词）：`/api/archive/company/getlist` → `/api/archive/company/`。 */
function resourcePrefixOf(listPath: string): string {
  const segs = listPath.split('/').filter((s) => s !== '')
  const prefix = `/${segs.slice(0, Math.max(0, segs.length - 1)).join('/')}/`
  return prefix === '/' ? '' : prefix
}

/** 相对前缀的末段是否以某写动词开头（`delete/{id}`、`deletebyid` 都算 delete）。 */
function tailMatchesWrite(path: string, prefix: string, hint: string): boolean {
  const tail = path.slice(prefix.length).toLowerCase()
  const head = tail.split('/')[0] ?? ''
  return head === hint || head.startsWith(hint)
}

/**
 * 从契约文档里找列表接口**同一资源前缀**下的写接口。
 *
 * 为什么不能只看视图自己的 `spec.ops`：派生是按「路径族」切分的，
 * `/api/archive/company/getlist`、`/company/update`、`/company/add`、`/company/delete/{deleteId}`
 * 各成一条 ResourceSpec，列表那条里天然只有 `list`。所以这里按前缀扫整份契约。
 */
function writeOpsOf(doc: Record<string, unknown> | null, listPath: string): WriteOp[] {
  if (doc === null || listPath === '') return []
  const paths = doc.paths as Record<string, Record<string, unknown> | undefined> | undefined
  if (paths === undefined) return []
  const prefix = resourcePrefixOf(listPath)
  if (prefix === '') return []
  const out: WriteOp[] = []
  for (const [path, item] of Object.entries(paths)) {
    if (!path.startsWith(prefix) || item === null || typeof item !== 'object') continue
    for (const method of Object.keys(item)) {
      const upper = method.toLowerCase()
      if (upper !== 'post' && upper !== 'put' && upper !== 'patch' && upper !== 'delete') continue
      const kind = (['create', 'update', 'delete'] as const).find((k) =>
        WRITE_HINTS[k].some((h) => tailMatchesWrite(path, prefix, h)),
      )
      if (kind === undefined) continue
      const pathParams = [...path.matchAll(/{([^}/]+)}/g)].map((m) => m[1] ?? '').filter((n) => n !== '')
      out.push({ kind, method: method.toUpperCase(), path, pathParams })
    }
  }
  // 同一能力命中多条时取路径最短的（`delete` 优先于 `deletebyid` 这类）
  return out.sort((a, b) => a.path.length - b.path.length)
}

/** 某张表单在契约里具备的写能力（不猜：只有契约真有的 op 才出现在清单里）。 */
/**
 * 在已部署清单里找「这张表单这个按钮」对应的能力 id。
 *
 * 配准顺序：**method + path** 精确配对（路径按忽略大小写、去尾斜杠比较）→
 * 对不上才退回"按 `kind` 取第一条"（老清单可能改写过 route），并让调用方留痕。
 *
 * 为什么不直接按 kind：清单是按录制顺序排的，一个系统里有多张表时，
 * 按 kind 取第一条会把**所有表单的新增**都绑到第一张表的新增能力 ——
 * 档位就设到了别的表的按钮上，本表单的按钮还会因能力不属于本表单而算成 `unknown`。
 *
 * @returns `matched`：`route` 精确命中 / `kind` 退回按 kind（需告警）/ `none` 找不到
 */
export function deployedCapabilityIdFor(
  ops: readonly { op: { kind?: string; method?: string; path?: string }; capabilityId?: string }[],
  kind: string,
  method: string,
  path: string,
): { toolId: string; matched: 'route' | 'kind' | 'none' } {
  const normPath = (p: unknown): string => String(p ?? '').trim().replace(/\/+$/, '').toLowerCase()
  const sameRoute = (d: (typeof ops)[number]): boolean =>
    String(d.op.method ?? '').toUpperCase() === String(method ?? '').toUpperCase()
    && normPath(d.op.path) === normPath(path)
  const exact = ops.find(sameRoute)
  if (exact !== undefined && (exact.capabilityId ?? '') !== '') {
    return { toolId: exact.capabilityId ?? '', matched: 'route' }
  }
  const byKind = ops.find((d) => d.op.kind === kind && (d.capabilityId ?? '') !== '')
  if (byKind !== undefined) return { toolId: byKind.capabilityId ?? '', matched: 'kind' }
  return { toolId: '', matched: 'none' }
}

export async function readReflectActions(
  store: BusinessSystemStore,
  args: { viewId: string },
): Promise<{ deployed: boolean; viewId: string; ops: ReflectActionOp[]; error?: string }> {
  const viewId = typeof args.viewId === 'string' ? args.viewId : ''
  if (viewId === '') return { deployed: false, viewId, ops: [], error: '缺少 viewId' }
  const { sources } = await collect(store)
  const src = sourceOf(sources, viewId)
  if (src === undefined) {
    return { deployed: false, viewId, ops: [], error: `视图不存在（契约可能已删除 / 未提交）：${viewId}` }
  }
  const dep = listDeployments().find((d) => d.systemId === src.systemId)
  if (dep === undefined) {
    return { deployed: false, viewId, ops: [], error: '该系统还没生成工具：先到「设置 → 业务系统 → 系统接入」点「生成工具」' }
  }
  const doc = await currentContractDoc(store, src.systemId)
  const hiddenList = hiddenActionsOf(doc, tailOfView(viewId))
  const listTarget = (src.spec.ops.list as { target?: { path?: string } } | undefined)?.target
  const listPath = typeof listTarget?.path === 'string' ? listTarget.path : ''
  const found = writeOpsOf(doc, listPath)
  const list: ReflectActionOp[] = []
  for (const kind of ['create', 'update', 'delete'] as const) {
    const op = found.find((w) => w.kind === kind)
    if (op === undefined) continue
    const meta = contractOpMeta(doc, op.path, op.method)
    // 按钮的稳定身份 = 已部署连接器里**这个接口**对应的能力 id（`<systemId>.<resource>.<kind>`）。
    //
    // ⚠️ 必须按 method + path 精确配对（2026-11-23 实报「新增 显示未知、设了档位也不生效」）：
    //    这里原先只按 `kind` 取**整份清单里第一条**，而清单是按录制顺序排的 —— 于是每张表单的
    //    「新增」都被绑到清单第一张表的新增能力（本例 `Nextjs_original_stack_frames.create`）：
    //    该能力不属于本表单 ⇒ 目录查不到 ⇒ 生效动作算成 `unknown`，档位规则也永不命中。
    const picked = deployedCapabilityIdFor(dep.ops, kind, op.method, op.path)
    if (picked.matched === 'kind') {
      // 老清单里方法/路径可能被改写过（对不上就退回按 kind 取第一条），必须留痕：
      // 一旦出现这行，档位很可能绑错了按钮
      getDefaultLogger('dasep-business-store').warn('按钮能力 id 未能按 method+path 配对，退回按 kind 取第一条', {
        where: 'dasep-modules/dasep-business/backend/src/openapi-forge/reflect-catalog.ts#readReflectActions',
        fields: { viewId, kind, method: op.method, path: op.path, picked: picked.toolId },
      })
    }
    const toolId = picked.toolId
    list.push({
      kind,
      method: op.method,
      path: op.path,
      label: meta.label,
      riskLevel: meta.riskLevel,
      hidden: hiddenList.includes(kind),
      toolId,
      override: currentOverrideEffect(toolId),
      effective: effectiveActionOfTool(toolId),
    })
  }
  // 关键节点：这次读到的按钮清单（档位/生效动作，出问题时先看这一行）
  getDefaultLogger('dasep-business-store').info('已读取页面功能按钮的审批档位与生效动作', {
    where: 'dasep-modules/dasep-business/backend/src/openapi-forge/reflect-catalog.ts#readReflectActions',
    fields: {
      viewId,
      systemId: src.systemId,
      ops: list.map((o) => `${o.kind}:${o.toolId}:${o.override ?? '-'}->${o.effective}`).join(','),
    },
  })
  return { deployed: true, viewId, ops: list }
}

/** 该系统最新已提交契约的文档（读不到就 null；不猜、不造）。 */
async function currentContractDoc(store: BusinessSystemStore, systemId: string): Promise<Record<string, unknown> | null> {
  const rows = await store.listOpenApi(systemId)
  const row = pickCurrentCommit(rows, { requireFile: true, exists: (p) => existsSync(p) })
  if (row === undefined) return null
  try {
    const raw = readContractJsonFile(row.committed_path)
    if (raw === undefined) return null
    const spec = raw.spec
    return spec !== null && typeof spec === 'object' ? (spec as Record<string, unknown>) : raw
  } catch {
    return null
  }
}

/** 这张视图被关掉的「页面功能按钮」（与 view-layout 的 `x-dasep-action-hidden` 同一份存储）。 */
function hiddenActionsOf(doc: Record<string, unknown> | null, tail: string): string[] {
  if (doc === null) return []
  const map = doc['x-dasep-action-hidden']
  if (map === null || typeof map !== 'object' || Array.isArray(map)) return []
  const list = (map as Record<string, unknown>)[tail]
  return Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string' && n !== '') : []
}

/** 契约里该 op 的中文名与风险等级（读正式文件；读不到就留空，不猜）。 */
function contractOpMeta(
  doc: Record<string, unknown> | null,
  path: string,
  method: string,
): { label: string; riskLevel: string } {
  if (doc === null) return { label: '', riskLevel: '' }
  const paths = doc.paths as Record<string, Record<string, Record<string, unknown> | undefined>> | undefined
  const op = paths?.[path]?.[method.toLowerCase()]
  if (op === undefined) return { label: '', riskLevel: '' }
  const i18n = (op['x-i18n'] ?? {}) as Record<string, unknown>
  const title = typeof i18n.title === 'string' ? i18n.title : ''
  const summary = typeof op.summary === 'string' ? op.summary : ''
  const risk = op['x-risk-level']
  return { label: title !== '' ? title : summary, riskLevel: typeof risk === 'string' ? risk : '' }
}

/**
 * 执行一次写操作：新增 / 修改 / 删除。
 *
 * 与取数同一条链路（已部署连接器的 baseUrl + 凭据；鉴权 401 会自动重登），
 * 但**只允许契约里真实存在的 op**：清单里没有的 kind 一律拒绝，不做猜测性调用。
 */
/**
 * 写操作该打哪个地址：同一个系统常常「页面一个端口、接口另一个端口」
 * （MES：页面 3000 / API 7011）。只认 deployment 顶层的 `baseUrl` 会打到前端页面上，
 * 回来的是一段 Next.js 的 404 HTML —— 看着像接口不存在，其实是地址错了。
 *
 * 依次取：部署清单里同 path+method 那条 op 自带的 `baseUrl`
 *      → 契约里该 op 的 `x-origin`（录制时记下的真实 origin）
 *      → deployment 顶层 `baseUrl`（最后兜底）。
 */
function originForWrite(
  dep: { baseUrl: string; ops?: ReadonlyArray<{ op?: { method?: string; path?: string; baseUrl?: string } }> },
  doc: unknown,
  path: string,
  method: string,
): string {
  const m = method.toUpperCase()
  const hit = (dep.ops ?? []).find((o) => (o.op?.method ?? '').toUpperCase() === m && o.op?.path === path)
  const own = typeof hit?.op?.baseUrl === 'string' ? hit.op.baseUrl.trim() : ''
  if (own !== '') return own.replace(/\/+$/, '')
  const node = ((doc as { paths?: Record<string, Record<string, Record<string, unknown>>> } | undefined)?.paths ?? {})[path]?.[method.toLowerCase()]
  const origin = node?.['x-origin']
  if (typeof origin === 'string' && origin !== '') return origin.replace(/\/+$/, '')
  return dep.baseUrl
}

export async function callReflectView(
  store: BusinessSystemStore,
  args: { viewId: string; kind: 'create' | 'update' | 'delete'; args?: Record<string, unknown> },
): Promise<ReflectCallResult> {
  const viewId = typeof args.viewId === 'string' ? args.viewId : ''
  const kind = args.kind
  if (viewId === '') return { ok: false, status: 0, body: '', error: '缺少 viewId' }
  if (kind !== 'create' && kind !== 'update' && kind !== 'delete') {
    return { ok: false, status: 0, body: '', error: `不认识的写操作：${String(kind)}` }
  }
  const { sources } = await collect(store)
  const src = sourceOf(sources, viewId)
  if (src === undefined) return { ok: false, status: 0, body: '', error: `视图不存在：${viewId}` }
  const dep = listDeployments().find((d) => d.systemId === src.systemId)
  if (dep === undefined) return { ok: false, status: 0, body: '', error: '该系统还没生成工具：先点「生成工具」' }

 const doc = await currentContractDoc(store, src.systemId)
  const listTarget = (src.spec.ops.list as { target?: { path?: string } } | undefined)?.target
  const listPath = typeof listTarget?.path === 'string' ? listTarget.path : ''
  const found = writeOpsOf(doc, listPath).find((w) => w.kind === kind)
  if (found === undefined) {
    const cn = kind === 'create' ? '新增' : kind === 'update' ? '修改' : '删除'
    return {
      ok: false,
      status: 0,
      body: '',
      error: `该表单没有「${cn}」能力：契约里没有 ${kind} 接口（重录一遍并手动点一次${cn}按钮即可补上）`,
    }
  }

  const listOp = src.spec.ops.list as
    | { paramIn?: Record<string, string>; idField?: string; baseUrl?: string }
    | undefined
  const paramIn: Record<string, string> = {}
  for (const name of found.pathParams) paramIn[name] = 'path'
  const op = {
    method: found.method,
    path: found.path,
    paramIn: Object.keys(paramIn).length > 0 ? paramIn : undefined,
    idField: kind === 'create' ? undefined : (listOp?.idField ?? 'id'),
  }

  // 前端只给「行主键」时，由后端按契约的路径参数名 / 主键字段自动补位（不让前端猜 deleteId 叫什么）
  const argObj: Record<string, unknown> = { ...((args.args ?? {}) as Record<string, unknown>) }
  const rowId = argObj.id
  if (rowId !== undefined && rowId !== null) {
    for (const name of found.pathParams) if (argObj[name] === undefined) argObj[name] = rowId
    const body = argObj.body
    if (kind === 'update' && body !== null && typeof body === 'object' && !Array.isArray(body)) {
      const idKey = op.idField ?? ''
      const bodyObj = body as Record<string, unknown>
      if (idKey !== '' && bodyObj[idKey] === undefined) bodyObj[idKey] = rowId
    }
  }

  const res = await execForgeOp({
    baseUrl: originForWrite(dep, doc, found.path, found.method),
    op: {
      kind,
      method: op.method,
      path: op.path,
      paramIn: op.paramIn,
      ...(op.idField !== undefined ? { idField: op.idField } : {}),
    },
    args: argObj,
    credRef: dep.credRef,
  })

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      body: res.text.slice(0, 500),
      error: res.error ?? res.head,
      method: op.method,
      path: op.path,
    }
  }
  return { ok: true, status: res.status, body: res.text.slice(0, 500), method: op.method, path: op.path }
}

/** 一个关联字段的选项（运行期实时取的，不是录制快照）。 */
export interface ReflectRefOptions {
  /** 字段名 → `{value,label}[]` */
  options: Record<string, { value: string; label: string }[]>
  /** 字段名 → 证据来源说明（界面上可以显示「选项来自哪个接口」） */
  sources: Record<string, string>
  /** 字段名 → 取数失败原因（有它就不出下拉，退回普通输入框） */
  errors: Record<string, string>
}

/**
 * 关联字段（`company_id` 这种）的**实时选项**。
 *
 * 契约里有 `x-refs`（录制时用下拉选项对上了某个 GET 接口才写），这里按它去真实接口取：
 * 每次打开表单都重查 → 业务系统里新建的公司立刻出现，不依赖录制当时的名单。
 *
 * 没有任何 `x-refs` 就返回空 —— 该字段继续是普通输入框，不编关系。
 */
export async function readReflectRefOptions(
  store: BusinessSystemStore,
  args: { viewId: string; size?: number },
): Promise<ReflectRefOptions> {
  const empty: ReflectRefOptions = { options: {}, sources: {}, errors: {} }
  const viewId = typeof args.viewId === 'string' ? args.viewId : ''
  if (viewId === '') return { ...empty, errors: { '': '缺少 viewId' } }

  const { sources } = await collect(store)
  const src = sourceOf(sources, viewId)
  if (src === undefined) return { ...empty, errors: { '': `视图不存在：${viewId}` } }
  const dep = listDeployments().find((d) => d.systemId === src.systemId)
  if (dep === undefined) return { ...empty, errors: { '': '该系统还没生成工具：先点「生成工具」' } }

  const doc = await currentContractDoc(store, src.systemId)
  const listTarget = (src.spec.ops.list as { target?: { path?: string } } | undefined)?.target
  const listPath = typeof listTarget?.path === 'string' ? listTarget.path : ''
  const prefix = listPath.replace(/\/[^/]+$/, '/')

  // 同一资源前缀下的写接口里找 x-refs（update/add 都有就合并，同字段取先出现的）
  const refs: Record<string, { path?: string; method?: string; valueField?: string; labelField?: string; source?: string }> = {}
  const paths = doc?.paths
  if (paths !== null && typeof paths === 'object') {
    for (const [path, node] of Object.entries(paths as Record<string, unknown>)) {
      if (prefix !== '' && !path.startsWith(prefix)) continue
      if (node === null || typeof node !== 'object') continue
      for (const op of Object.values(node as Record<string, unknown>)) {
        if (op === null || typeof op !== 'object') continue
        const hit = (op as Record<string, unknown>)['x-refs']
        if (hit === null || typeof hit !== 'object' || Array.isArray(hit)) continue
        for (const [field, ref] of Object.entries(hit as Record<string, unknown>)) {
          if (refs[field] !== undefined || ref === null || typeof ref !== 'object') continue
          refs[field] = ref as Record<string, string>
        }
      }
    }
  }
  if (Object.keys(refs).length === 0) return empty

  const size = typeof args.size === 'number' && args.size > 0 ? Math.min(args.size, 500) : 200
  for (const [field, ref] of Object.entries(refs)) {
    const path = typeof ref.path === 'string' ? ref.path : ''
    const valueField = typeof ref.valueField === 'string' ? ref.valueField : ''
    const labelField = typeof ref.labelField === 'string' ? ref.labelField : ''
    if (path === '' || valueField === '' || labelField === '') {
      empty.errors[field] = '契约里的 x-refs 不完整（缺 path / value / label）'
      continue
    }
    const res = await execForgeOp({
      baseUrl: dep.baseUrl,
      op: { kind: 'list', method: typeof ref.method === 'string' && ref.method !== '' ? ref.method : 'GET', path, resultPath: undefined },
      args: {},
      credRef: dep.credRef,
    })
    if (!res.ok) {
      empty.errors[field] = (res.error ?? res.head).slice(0, 300)
      continue
    }
    if (res.json === undefined) {
      empty.errors[field] = `响应不是 JSON：${res.text.slice(0, 150)}`
      continue
    }
    const rows = extractRows(res.json)
    const options: { value: string; label: string }[] = []
    const seen = new Set<string>()
    for (const row of rows.slice(0, size)) {
      if (row === null || typeof row !== 'object') continue
      const obj = row as Record<string, unknown>
      const value = String(obj[valueField] ?? '')
      if (value === '' || seen.has(value)) continue
      seen.add(value)
      options.push({ value, label: String(obj[labelField] ?? value) })
    }
    empty.options[field] = options
    empty.sources[field] = `GET ${path}（${valueField} → ${labelField}）`
  }
  return empty
}

