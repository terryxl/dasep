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
  deriveFromOpenApiDocument,
  getDefaultLogger,
  logCatch,
  type AuthorizationEntry,
  type CapabilityKind,
  type ConnectorDescriptor,
  type ResourceSpec,
  type ViewBinding,
  type ViewDescriptor,
} from '@dasep-ai/common'
import { listDeployments } from '@dasep-ai/storage'
import { callForgeOp } from './call-tool.ts'
import { sanitizeId, toServerName } from './connector.ts'
import { BusinessSystemStore, type BusinessSystemOpenApiRow } from './schema.ts'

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

/** 读已提交契约里的裸 spec（文件不存在 / 损坏 → undefined，不抛）。 */
function readCommittedSpec(row: BusinessSystemOpenApiRow): Record<string, unknown> | undefined {
  if (row.committed_path === '' || !existsSync(row.committed_path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(row.committed_path, 'utf8')) as { spec?: Record<string, unknown> }
    if (parsed.spec !== undefined && parsed.spec !== null) return parsed.spec
    // 兼容「直接存裸 spec」的旧文件
    return parsed as Record<string, unknown>
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'readCommittedSpec' }, error, { path: row.committed_path })
    return undefined
  }
}

/** 系统行 `modules` JSON → 模块 code 列表。 */
function modulesOf(row: { modules: string }): string[] {
  try {
    const parsed: unknown = JSON.parse(row.modules)
    return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === 'string' && m !== '') : []
  } catch {
    return []
  }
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
        derived = deriveFromOpenApiDocument(doc as never, { serverId })
      } catch (error) {
        logCatch(log(), { ...WHERE, fn: 'collect#derive' }, error, { contractId: c.id, systemId: row.id })
        continue
      }
      const moduleId = c.module_scope
      if (moduleId !== '' && !modNames.has(moduleId)) modNames.set(moduleId, moduleId)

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

        const bindings: ViewBinding[] = caps.map((capability) => ({
          capability,
          toolId: `${sanitizeId(rs.id)}_${capability}`,
          target: 'tool',
        }))

        views.push({
          viewId,
          connectorId: row.id,
          ...(moduleId === '' ? {} : { moduleId }),
          title: rs.title,
          source: 'openapi',
          capabilities: caps,
          bindings,
        })
        ownViews.push(views[views.length - 1])

        // 本地模式：登记即授权（不写 deny / dataScope；要收窄留给后续「本地权限」）
        for (const binding of bindings) {
          assets.push({
            assetId: binding.toolId,
            kind: 'operation',
            name: `${rs.title} · ${CAP_LABEL[binding.capability]}`,
            effect: 'allow',
            subject: { kind: 'merchant', id: 'local' },
            origin: 'local-import',
            installState: 'installed',
          })
        }

        specs.push(viewId === rs.id ? rs : { ...rs, id: viewId })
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
  const src = sources.get(viewId)
  if (src === undefined) return { deployed: false, rows: [], error: `视图不存在（契约可能已删除 / 未提交）：${viewId}` }

  const dep = listDeployments().find((d) => d.systemId === src.systemId)
  if (dep === undefined) {
    return { deployed: false, rows: [], error: '该系统还没生成工具：先到「设置 → 业务系统 → 系统接入」点「生成工具」' }
  }

  const op = (src.spec.ops as Record<string, {
    target: { method: string; path: string }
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

  const text = await callForgeOp({
    baseUrl: dep.baseUrl,
    op: {
      kind: 'list',
      method: op.target.method,
      path: op.target.path,
      paramIn: op.paramIn,
      resultPath: op.resultPath,
      idField: op.idField,
      pagination: op.pagination,
    },
    args: qArgs,
    credRef: dep.credRef,
  })

  const nl = text.indexOf('\n')
  const head = nl === -1 ? text : text.slice(0, nl)
  const body = nl === -1 ? '' : text.slice(nl + 1).replace(/^-{3,}\r?\n/, '')
  const statusMatch = /^HTTP\s+(\d{3})/.exec(head)
  if (statusMatch !== null) {
    const status = Number(statusMatch[1])
    if (status >= 400) {
      return { deployed: true, rows: [], error: `${head}：${body.slice(0, 300)}` }
    }
  }
  if (head.startsWith('请求失败')) {
    return { deployed: true, rows: [], error: text.slice(0, 300) }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return { deployed: true, rows: [], error: `响应不是 JSON：${body.slice(0, 200)}` }
  }
  const rows = extractRows(parsed, op.resultPath)
  return { deployed: true, rows: rows.slice(0, size) }
}
