/**
 * 企业业务模块 RPC channel（走 dasepRPC：自定义 channel，非 DSH 官方 @Remote）。
 *
 * channel 名 `dasep-business` + 方法表 `<namespace>/<method>`（business/…）。经 dasep-core
 * 的 `registerModuleChannel` 挂到 `/api/dasep-business/*`；前端用 dasep-common 的
 * `createDshRpc().call('dasep-business/business/…', …)`。
 *
 * ⚠️ 契约归属：channel/方法常量与 DTO **只在本模块**（backend 与 frontend 各一份，靠模块内
 * 约定对齐），不放进 dasep-common——企业业务是独立模块。
 *
 * 方法：
 * - `business/systemList`：**唯一真源 `dasep_business_system` 表**（系统接入页维护）；
 *   表为空就返回空清单，**不再回落 mock 投影**（示例数据只存在于种子目录，不进真实清单）；
 * - `business/systemUpsert|systemRemove|systemSetState`：系统清单 CRUD（P0）；
 * - `business/credentialSet|credentialStatus`：系统登录凭据 —— 密文只进 forge 保险库
 *   （`~/.dasep/openapi-forge/secrets.json`，AES-256-GCM）；**credentialStatus 绝不回
 *   密码/token**，只回「已配置/未配置 + 用户名」；
 * - `business/tableQuery`：`queryTable` 转发（前端表格页取数走这里，入参同 `dasep_table_list`）；
 * - `business/contractList|contractCommit|contractDetail|contractRemove`：契约关联（P1）——
 *   draft 由 openapi_write_contract 自动登记；提交把 spec JSON 固化到
 *   `~/.dasep/openapi-forge/contracts/<system>/<module>/<version>.json` + spec_hash；
 * - `business/specFiles|contractValidate|contractImport`：契约弹出框的「多次上传」——
 *   列工作空间 + ~/.dasep/openapi-forge 下的候选文件、校验 OpenAPI 合法性（不落库）、
 *   通过后按独立 draft 目录**追加**一行关联（永不覆盖已有契约）；
 * - `business/forgeConfigGet|Set`：openapi-forge 配置（真源 `~/.dasep/openapi-forge/config.json`）；
 * - `business/reflectCatalog|reflectQuery`：全域数映（P3）—— 左树真源 = `dasep_business_system`
 *   + 契约行 `module_scope` + 已提交契约编译的 `ResourceSpec`；取数走已部署连接器的真实 HTTP；
 * - `business/deployment`：部署形态（`local` / `saas`）—— 与写操作闸门**同一个函数**
 *   （`dasep-core#resolveDeploymentMode`）。本地不做人工审批，SaaS 才建审批单；
 * - `business/approvalList`：审批清单（`scope=pending` 待我审批 / `scope=recent` 最近处理，
 *   支持 `systemId` 过滤）。本地模式不会产生新单，历史单仍可查。
 */
import { getApprovalCenter, resolveDeploymentMode, type ModuleRpcMethods } from '@dasep-ai/core'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { TableQueryError, queryTable } from './table-query.ts'
import {
  deleteForgeCredential,
  forgeSystemContractFile,
  forgeSystemContractHistoryDir,
  getForgeCredential,
  readForgeConfig,
  setForgeCredential,
  writeForgeConfig,
} from '@dasep-ai/storage'
import {
  deployLocalConnector,
  getForgeDb,
  listLocalConnectors,
  removeLocalConnector,
} from './openapi-forge/connector.ts'
import {
  buildReflectCatalog,
  callReflectView,
  queryReflectView,
  readReflectActions,
  readReflectRefOptions,
} from './openapi-forge/reflect-catalog.ts'
import { listViewLayouts, readViewLayout, saveViewLayout, systemIdOfView } from './openapi-forge/view-layout.ts'
import { readContractSource, saveContractSource } from './openapi-forge/contract-source.ts'
import { hashContent } from './openapi-forge/contract.ts'
import { mergeOpenApiSpec } from './openapi-forge/merge-spec.ts'
import {
  listWorkspaceSpecs,
  persistImportedSpec,
  resolveWorkspaceSpecPath,
  validateSpecSource,
} from './openapi-forge/contract-import.ts'
import {
  BusinessSystemStore,
  type BusinessSystemOpenApiRow,
  type BusinessSystemRow,
} from './openapi-forge/schema.ts'

/** 企业业务 RPC channel（与 plugin.manifest.yml 的 backend.rpc.channel 同源）。 */
export const BUSINESS_CHANNEL = 'dasep-business' as const

/** 方法命名空间（信封 method 形如 `<channel>/<namespace>/<method>`）。 */
export const BUSINESS_NS = 'business' as const

/** 方法常量（前端 `createDshRpc().call(\`${BUSINESS_CHANNEL}/${BUSINESS_NS}/…\`, …)` 同源）。 */
export const BUSINESS_METHODS = {
  systemList: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/systemList`,
  systemUpsert: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/systemUpsert`,
  systemRemove: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/systemRemove`,
  systemSetState: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/systemSetState`,
  credentialSet: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/credentialSet`,
  credentialClear: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/credentialClear`,
  credentialStatus: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/credentialStatus`,
  tableQuery: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/tableQuery`,
  contractList: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/contractList`,
  contractCommit: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/contractCommit`,
  contractDetail: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/contractDetail`,
  contractRemove: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/contractRemove`,
  contractValidate: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/contractValidate`,
  contractImport: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/contractImport`,
  specFiles: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/specFiles`,
  connectorDeploy: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/connectorDeploy`,
  connectorList: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/connectorList`,
  connectorRemove: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/connectorRemove`,
  reflectCatalog: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/reflectCatalog`,
  reflectQuery: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/reflectQuery`,
  viewLayoutGet: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/viewLayoutGet`,
  viewLayoutList: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/viewLayoutList`,
  viewLayoutSave: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/viewLayoutSave`,
  reflectActions: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/reflectActions`,
  reflectCall: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/reflectCall`,
  contractSourceGet: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/contractSourceGet`,
  contractSourceSave: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/contractSourceSave`,
  forgeConfigGet: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/forgeConfigGet`,
  forgeConfigSet: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/forgeConfigSet`,
  deployment: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/deployment`,
  approvalList: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/approvalList`,
} as const

/** 系统合法状态（configured=仅登记 / enabled=启用 / disabled=停用）。 */
const SYSTEM_STATES = new Set(['configured', 'enabled', 'disabled'])

/** 凭据 vault ref 规则：行上有 credential_ref（部署连接器时=serverName）用它；否则系统自有 ref。 */
function credentialRefOf(row: Pick<BusinessSystemRow, 'id' | 'credential_ref'>): string {
  return row.credential_ref !== '' ? row.credential_ref : `business-system/${row.id}`
}

/** 系统列表 DTO（真表投影；mock 兜底时也归一到这个形状，前端零分支）。 */
export interface SystemDto {
  id: string
  name: string
  systemCode: string
  instanceName: string
  /** 模块作用域（如 ['finance','supply']）。 */
  modules: string[]
  note: string
  /** 系统入口地址（录制时按 origin 认系统、取凭据；未填则只能按 id 认）。 */
  baseUrl: string
  /** configured / enabled / disabled。 */
  state: string
  /** 来源：user（界面登记）/ cloud（云端下发）。 */
  source: string
  /** 已关联 OpenAPI 契约份数。 */
  contractCount: number
  /** 凭据状态（只回「是否已配置 + 用户名」，密文不出库）。 */
  credential: { configured: boolean; username: string }
  updatedAt: number
}

/** 行 + 契约计数 → DTO（凭据读保险库，只取 username）。 */
function systemDto(row: BusinessSystemRow, contractCount: number): SystemDto {
  const cred = getForgeCredential(credentialRefOf(row))
  const username = typeof cred?.username === 'string' ? cred.username : ''
  const hasSecret = cred !== null && (cred.password !== undefined || cred.token !== undefined || username !== '')
  let modules: string[] = []
  try {
    const parsed: unknown = JSON.parse(row.modules)
    if (Array.isArray(parsed)) modules = parsed.filter((m): m is string => typeof m === 'string')
  } catch {
    /* modules 存坏 → 视为空 */
  }
  return {
    id: row.id,
    name: row.name,
    systemCode: row.system_code,
    instanceName: row.instance_name,
    modules,
    note: row.note,
    baseUrl: row.base_url ?? '',
    state: row.state,
    source: row.source,
    contractCount,
    credential: { configured: hasSecret, username },
    updatedAt: row.updated_at,
  }
}

/** 业务库（index.ts apply 时注入；RPC 期一定已就绪，防御一下给明确报错）。 */
function requireStore(): BusinessSystemStore {
  const db = getForgeDb()
  if (db === null) throw new Error('业务库未注入（模块 backend 未完成 apply），无法操作系统清单')
  return new BusinessSystemStore(db)
}

// ── P1 契约（dasep_business_system_openapi）──────────────────────────────────

/** 契约关联 DTO（清单 / 详情共用形状）。 */
export interface ContractDto {
  id: number
  systemId: string
  /** 模块作用域（'' 显示为 default）。 */
  moduleScope: string
  version: string
  /** draft / committed / approved。 */
  status: string
  specHash: string
  endpoints: number
  /** 覆盖率 0~1；未跑覆盖报告 = 0。 */
  coverageRatio: number
  coverageGaps: number
  draftPath: string
  committedPath: string
  updatedAt: number
}

function contractDto(row: BusinessSystemOpenApiRow): ContractDto {
  return {
    id: row.id,
    systemId: row.system_id,
    moduleScope: row.module_scope,
    version: row.version,
    status: row.status,
    specHash: row.spec_hash,
    endpoints: row.endpoints,
    coverageRatio: row.coverage_ratio,
    coverageGaps: row.coverage_gaps,
    draftPath: row.draft_path,
    committedPath: row.committed_path,
    updatedAt: row.updated_at,
  }
}

/** 审批单 DTO（清单页用；只给展示字段，`args` 完整入参不出库）。 */
export interface ApprovalTicketDto {
  taskId: string
  ticketCode: string
  /** pending / approved / rejected / transferred / expired。 */
  status: string
  taskKind: string
  toolName: string
  risk: string
  /** 被审对象的标题（如「凭证」）。 */
  title: string
  /** 业务单据号。 */
  businessId: string
  /** 所属业务系统（可能为空：契约坐标反查不到系统行）。 */
  systemId: string
  systemName: string
  diff: { before: string; after: string } | null
  argsSummary: string
  askedAt: number
  expiresAt: string
  sessionId: string
  decision: { outcome: string; by: string; at: string; comment: string } | null
}

function approvalTicketDto(t: {
  taskId: string
  ticketCode: string
  status: string
  taskKind: string
  toolName: string
  risk: string
  business?: { id?: string; title?: string; systemId?: string; systemName?: string }
  diff?: { before: string; after: string }
  argsSummary?: string
  askedAt: number
  expiresAt: string
  sessionId: string
  decision?: { outcome: string; by: string; at: string; comment?: string }
}): ApprovalTicketDto {
  return {
    taskId: t.taskId,
    ticketCode: t.ticketCode,
    status: t.status,
    taskKind: t.taskKind,
    toolName: t.toolName,
    risk: t.risk,
    title: t.business?.title ?? '',
    businessId: t.business?.id ?? '',
    systemId: t.business?.systemId ?? '',
    systemName: t.business?.systemName ?? '',
    diff: t.diff ?? null,
    argsSummary: t.argsSummary ?? '',
    askedAt: t.askedAt,
    expiresAt: t.expiresAt,
    sessionId: t.sessionId,
    decision:
      t.decision === undefined
        ? null
        : { outcome: t.decision.outcome, by: t.decision.by, at: t.decision.at, comment: t.decision.comment ?? '' },
  }
}

/** 路径段消毒（systemId / moduleScope 拼文件路径前先过一遍，防穿越）。 */
function safeSegment(input: string): string {
  const s = input.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_{2,}/g, '_')
  return s === '' ? 'default' : s.slice(0, 64)
}

/** draft_path 相对 cwd 时解析成绝对路径（write_contract 在 DSH 进程 cwd 下写相对路径）。 */
function resolveDraftPath(p: string): string {
  return isAbsolute(p) ? p : join(process.cwd(), p)
}

/** 合并后的正式契约指纹：对规范化 JSON 文本求 hash（与 write_contract 的 specHash 同源算法）。 */
function specHashOf(spec: Record<string, unknown>): string {
  return hashContent(`${JSON.stringify(spec, null, 2)}\n`)
}

/** history 目录里选一个不冲突的落点（同名加 -2 / -3 …，不覆盖已有归档）。 */
function uniqueArchivePath(dir: string, fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName
  const ext = dot > 0 ? fileName.slice(dot) : ''
  let candidate = join(dir, fileName)
  let n = 2
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem}-${n}${ext}`)
    n += 1
  }
  return candidate
}

/** 读已有正式契约里的 mergedVersions（坏文件 / 没有 → 空数组）。 */
function readMergedVersions(canonicalPath: string): string[] {
  if (!existsSync(canonicalPath)) return []
  try {
    const parsed = JSON.parse(readFileSync(canonicalPath, 'utf8')) as { mergedVersions?: unknown }
    return Array.isArray(parsed.mergedVersions)
      ? parsed.mergedVersions.filter((v): v is string => typeof v === 'string')
      : []
  } catch {
    return []
  }
}

interface ContractManifestLike {
  version?: string
  specHash?: string
  generatedAt?: string
  risk?: Record<string, number>
  coverage?: { ratio?: number; gaps?: number }
}

/** 读契约 manifest（draft 目录下 contract-manifest.json；缺文件返回 null）。 */
function readManifest(draftDir: string): ContractManifestLike | null {
  try {
    return JSON.parse(readFileSync(join(draftDir, 'contract-manifest.json'), 'utf8')) as ContractManifestLike
  } catch {
    return null
  }
}

/** 组装企业业务方法表。 */
export function businessChannelMethods(): ModuleRpcMethods {
  return {
    // 系统列表：唯一真源 dasep_business_system；表为空 = 空清单（不回落 mock 种子）
    'business/systemList': async () => {
      const store = requireStore()
      const [rows, counts] = await Promise.all([store.listSystems(), store.countOpenApiBySystem()])
      return { systems: rows.map((r) => systemDto(r, counts.get(r.id) ?? 0)) }
    },

    // 新建 / 编辑系统（id 空 = 新建；编辑保留 credential_ref / source / state，不被表单覆盖）
    'business/systemUpsert': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const name = typeof a.name === 'string' ? a.name.trim() : ''
      if (name === '') throw new Error('系统名称不能为空')
      const store = requireStore()
      let id = typeof a.id === 'string' ? a.id.trim() : ''
      const prev = id !== '' ? await store.getSystem(id) : null
      if (id !== '' && prev === null) throw new Error(`业务系统不存在: ${id}`)
      if (id === '') id = `sys-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`
      const modules = Array.isArray(a.modules)
        ? a.modules.filter((m): m is string => typeof m === 'string' && m.trim() !== '').map((m) => m.trim())
        : []
      await store.upsertSystem({
        id,
        name,
        systemCode: typeof a.systemCode === 'string' ? a.systemCode.trim() : '',
        instanceName: typeof a.instanceName === 'string' ? a.instanceName.trim() : '',
        modules,
        note: typeof a.note === 'string' ? a.note : '',
        // 入口地址：显式传了就以它为准；没传保留原值（编辑弹框不填不该清空）
        baseUrl: typeof a.baseUrl === 'string' ? a.baseUrl.trim() : (prev?.base_url ?? ''),
        // 编辑时保留既有归属列（凭据 ref / 来源 / 状态只由各自的 RPC 与部署链路改）
        credentialRef: prev?.credential_ref ?? '',
        source: prev?.source ?? 'user',
        state: prev?.state ?? 'configured',
      })
      // upsert 的 base_url 只在 INSERT 生效，编辑已有行需要单独落一次
      const baseUrlNext = typeof a.baseUrl === 'string' ? a.baseUrl.trim() : ''
      if (prev !== null && baseUrlNext !== '' && baseUrlNext !== (prev.base_url ?? '')) {
        await store.setBaseUrl(id, baseUrlNext)
      }
      return { ok: true as const, id }
    },

    // 删除系统（连带契约关联行 + 凭据 vault 条目；连接器部署清理属 P2，这里不动）
    'business/systemRemove': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const id = typeof a.id === 'string' ? a.id : ''
      if (id === '') throw new Error('缺少系统 id')
      const store = requireStore()
      const row = await store.getSystem(id)
      if (row === null) return { ok: true as const, removed: false }
      deleteForgeCredential(credentialRefOf(row))
      await store.removeSystem(id)
      return { ok: true as const, removed: true }
    },

    // 启停（configured=仅登记 / enabled / disabled）
    'business/systemSetState': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const id = typeof a.id === 'string' ? a.id : ''
      const state = typeof a.state === 'string' ? a.state : ''
      if (id === '') throw new Error('缺少系统 id')
      if (!SYSTEM_STATES.has(state)) throw new Error(`非法状态: ${state}（应为 configured / enabled / disabled）`)
      const store = requireStore()
      if ((await store.getSystem(id)) === null) throw new Error(`业务系统不存在: ${id}`)
      await store.setSystemState(id, state as 'configured' | 'enabled' | 'disabled')
      return { ok: true as const }
    },

    // 保存登录凭据：**合并语义**（留空的字段保留旧值，想改哪项填哪项）；密文只进保险库。
    // 首次保存把 ref 固化到行上。已部署连接器的系统（ref=serverName）不允许在系统页改凭据，
    // 避免覆盖连接器部署时写入的凭据形状 —— 那份清理由连接器管理负责（P2）。
    'business/credentialSet': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const id = typeof a.systemId === 'string' ? a.systemId : ''
      if (id === '') throw new Error('缺少系统 id')
      const store = requireStore()
      const row = await store.getSystem(id)
      if (row === null) throw new Error(`业务系统不存在: ${id}`)
      const username = typeof a.username === 'string' ? a.username.trim() : ''
      const password = typeof a.password === 'string' ? a.password : ''
      const token = typeof a.token === 'string' ? a.token.trim() : ''
      const ref = credentialRefOf(row)
      if (row.credential_ref !== '' && !row.credential_ref.startsWith('business-system/')) {
        throw new Error(`该系统的凭据由连接器 ${row.credential_ref} 管理，请在连接器管理中修改`)
      }
      if (username === '' && password === '' && token === '' && getForgeCredential(ref) === null) {
        throw new Error('至少填写用户名 / 密码 / token 其中一项')
      }
      const cred: Record<string, unknown> = { ...(getForgeCredential(ref) ?? {}), kind: 'login' }
      if (username !== '') cred.username = username
      if (password !== '') cred.password = password
      if (token !== '') cred.token = token
      setForgeCredential(ref, cred)
      if (row.credential_ref === '') await store.setCredentialRef(id, ref)
      return { ok: true as const }
    },

    // 清除凭据：只允许清「系统自有」的凭据（ref 为空或 business-system/ 前缀）；连接器管理的凭据不归这里。
    'business/credentialClear': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const id = typeof a.systemId === 'string' ? a.systemId : ''
      if (id === '') throw new Error('缺少系统 id')
      const store = requireStore()
      const row = await store.getSystem(id)
      if (row === null) throw new Error(`业务系统不存在: ${id}`)
      if (row.credential_ref !== '' && !row.credential_ref.startsWith('business-system/')) {
        throw new Error(`该系统的凭据由连接器 ${row.credential_ref} 管理，请在连接器管理中清除`)
      }
      deleteForgeCredential(credentialRefOf(row))
      if (row.credential_ref !== '') await store.setCredentialRef(id, '')
      return { ok: true as const }
    },

    // 凭据状态：只回「是否已配置 + 用户名」——密码 / token 的任何形态都不出库
    'business/credentialStatus': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const id = typeof a.systemId === 'string' ? a.systemId : ''
      if (id === '') throw new Error('缺少系统 id')
      const store = requireStore()
      const row = await store.getSystem(id)
      if (row === null) throw new Error(`业务系统不存在: ${id}`)
      const cred = getForgeCredential(credentialRefOf(row))
      const username = typeof cred?.username === 'string' ? cred.username : ''
      const configured =
        cred !== null && (username !== '' || cred.password !== undefined || cred.token !== undefined)
      return { configured, username, hasPassword: cred?.password !== undefined, hasToken: cred?.token !== undefined }
    },

    // 表格页取数：转发 queryTable（入参同 dasep_table_list 的查询部分；返回 TableQueryResult）
    'business/tableQuery': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const table = typeof a.table === 'string' ? a.table : ''
      try {
        return queryTable(table, {
          ...(Array.isArray(a.filter) ? { filter: a.filter as never } : {}),
          ...(a.orderBy !== undefined && a.orderBy !== null ? { orderBy: a.orderBy as never } : {}),
          ...(typeof a.limit === 'number' ? { limit: a.limit } : {}),
          ...(typeof a.offset === 'number' ? { offset: a.offset } : {}),
          ...(Array.isArray(a.fields) ? { fields: a.fields as readonly string[] } : {}),
        })
      } catch (error) {
        if (error instanceof TableQueryError) throw new Error(`[${error.code}] ${error.message}`)
        throw error
      }
    },

    // ── P1 契约关联 ────────────────────────────────────────────────────────

    // 一个系统的全部契约（分模块；draft 由 write_contract 自动登记，committed 由 contractCommit 固化）
    'business/contractList': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const systemId = typeof a.systemId === 'string' ? a.systemId : ''
      if (systemId === '') throw new Error('缺少系统 id')
      const rows = await requireStore().listOpenApi(systemId)
      return { contracts: rows.map(contractDto) }
    },

    // draft → committed：读 draft 目录的 manifest 定版，**合并**进系统的唯一正式契约
    // ~/.dasep/openapi-forge/contracts/<system>/contract.json（多次导入 = 一份最全的），
    // 本次导入的原始版本归档到 contracts/<system>/history/<version>.json。
    'business/contractCommit': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const contractId = typeof a.contractId === 'number' ? a.contractId : Number.NaN
      if (!Number.isInteger(contractId)) throw new Error('缺少契约 id')
      const store = requireStore()
      const row = await store.getOpenApi(contractId)
      if (row === null) throw new Error(`契约关联不存在: ${contractId}`)
      if (row.status !== 'draft') throw new Error(`该契约已是 ${row.status}，无需重复提交`)

      const draftDir = dirname(resolveDraftPath(row.draft_path))
      const manifest = readManifest(draftDir)
      const version = (manifest?.version ?? '').trim() || row.version || 'v1'
      const specHash = (manifest?.specHash ?? '').trim() || row.spec_hash

      const draftJsonPath = join(draftDir, 'draft.json')
      if (!existsSync(draftJsonPath)) {
        throw new Error(`找不到契约草稿（${draftJsonPath}）：请先在「设置 → 业务系统 → 系统接入 → 契约」里重新导入契约，再提交`)
      }
      let incoming: unknown
      try {
        incoming = JSON.parse(readFileSync(draftJsonPath, 'utf8'))
      } catch (err) {
        throw new Error(`draft.json 损坏：${err instanceof Error ? err.message : String(err)}`)
      }
      if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming)) {
        throw new Error('draft.json 不是 OpenAPI 对象（{openapi, info, paths, …}）')
      }
      const incomingSpec = incoming as Record<string, unknown>

      const canonicalPath = forgeSystemContractFile(row.system_id)
      const historyDir = forgeSystemContractHistoryDir(row.system_id)
      mkdirSync(historyDir, { recursive: true })

      // 已有正式契约 → 与本次导入合并（读坏了就当没有，坏文件会被下面归档进 history 不覆盖丢失）
      let baseSpec: Record<string, unknown> | undefined
      if (existsSync(canonicalPath)) {
        try {
          const parsed = JSON.parse(readFileSync(canonicalPath, 'utf8')) as { spec?: Record<string, unknown> }
          const doc = parsed.spec !== undefined && parsed.spec !== null ? parsed.spec : (parsed as Record<string, unknown>)
          if (doc !== null && typeof doc === 'object' && !Array.isArray(doc)) baseSpec = doc
        } catch {
          baseSpec = undefined
        }
      }
      const merged = mergeOpenApiSpec(baseSpec, incomingSpec)
      const mergedHash = specHashOf(merged.spec)

      // 本次导入的原始版本留档（同名不覆盖：加序号），同时把顶层旧版本文件收进 history
      const archivePath = uniqueArchivePath(historyDir, `v-${safeSegment(version)}.json`)
      writeFileSync(archivePath, `${JSON.stringify(incomingSpec, null, 2)}\n`, 'utf8')
      const keptPaths = new Set<string>([canonicalPath])
      const sysRows = await store.listOpenApi(row.system_id)
      for (const r of sysRows) {
        if (r.status === 'approved' && r.committed_path !== '') keptPaths.add(r.committed_path)
      }
      for (const f of readdirSync(dirname(canonicalPath))) {
        const full = join(dirname(canonicalPath), f)
        if (!f.endsWith('.json') || full === canonicalPath) continue
        if (keptPaths.has(full)) continue
        try {
          renameSync(full, uniqueArchivePath(historyDir, f))
        } catch {
          /* 归档失败不阻塞提交：文件留在原地即可 */
        }
      }

      const mergedVersions = readMergedVersions(canonicalPath)
      if (!mergedVersions.includes(version)) mergedVersions.push(version)
      const committed = {
        systemId: row.system_id,
        version,
        specHash: mergedHash,
        committedAt: new Date().toISOString(),
        /** 这份正式契约由哪些版本合并而来（审计用；文件本身只有一份）。 */
        mergedVersions,
        spec: merged.spec,
      }
      writeFileSync(canonicalPath, `${JSON.stringify(committed, null, 2)}\n`, 'utf8')
      await store.commitOpenApi(row.id, { version, committedPath: canonicalPath, specHash: mergedHash })
      const repointed = await store.repointCommittedOpenApi(row.system_id, canonicalPath)
      // 刚提交的这条就是「当前契约」，其余已提交行退成 superseded（用户 2026-11-18：
      // 多条已提交记录一律以最新为准，不再让界面显示两条"已提交"）
      const superseded = await store.supersedeOtherCommits(row.system_id, row.id)
      return {
        ok: true as const,
        committedPath: canonicalPath,
        version,
        specHash: mergedHash,
        merged: {
          ...merged.stats,
          mergedVersions,
          repointedContracts: repointed,
          supersededContracts: superseded,
          archivePath,
        },
      }
    },

    // 契约详情：manifest（风险分布 / 生成时间）+ 覆盖报告原文（有才有，没有如实说明）
    'business/contractDetail': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const contractId = typeof a.contractId === 'number' ? a.contractId : Number.NaN
      if (!Number.isInteger(contractId)) throw new Error('缺少契约 id')
      const row = await requireStore().getOpenApi(contractId)
      if (row === null) throw new Error(`契约关联不存在: ${contractId}`)

      const draftDir = dirname(resolveDraftPath(row.draft_path))
      const manifest = readManifest(draftDir)
      // 覆盖报告：导入目录里带着副本（<upload-*>/coverage-report.md）先用它；
      // 技能原始产物在 openapi-forge/<systemId>/（draft 目录的上两级）里，其次再找。
      const reportCandidates = [draftDir, dirname(draftDir), join(dirname(draftDir), '..')]
      let coverageReport: string | undefined
      let coverageReportPath: string | undefined
      let covPath = ''
      for (const baseDir of reportCandidates) {
        const reportPath = join(baseDir, 'coverage-report.md')
        if (coverageReport === undefined && existsSync(reportPath)) {
          try {
            coverageReport = readFileSync(reportPath, 'utf8')
            coverageReportPath = reportPath
          } catch {
            /* 读失败 = 没有报告 */
          }
        }
        if (covPath === '' && existsSync(join(baseDir, 'coverage.json'))) covPath = join(baseDir, 'coverage.json')
      }
      let coverageJson: { ratio?: number; gaps?: unknown[] } | undefined
      if (covPath !== '') {
        try {
          coverageJson = JSON.parse(readFileSync(covPath, 'utf8')) as { ratio?: number; gaps?: unknown[] }
        } catch {
          /* ignore */
        }
      }
      return {
        contract: contractDto(row),
        manifest: manifest ?? undefined,
        coverage: coverageJson !== undefined
          ? { ratio: Number(coverageJson.ratio ?? 0), gaps: Array.isArray(coverageJson.gaps) ? coverageJson.gaps.length : 0 }
          : undefined,
        coverageReport,
        coverageReportPath,
      }
    },

    // 删除一条契约关联记录（只删表行；工作目录 draft 与已提交的 contracts 文件不动——文件归文件）
    'business/contractRemove': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const contractId = typeof a.contractId === 'number' ? a.contractId : Number.NaN
      if (!Number.isInteger(contractId)) throw new Error('缺少契约 id')
      await requireStore().removeOpenApi(contractId)
      return { ok: true as const }
    },

    // ── 契约上传 / 验证（契约弹出框：多次上传 + 合法性检查）──────────────────

    // 工作空间下可选作契约的 OpenAPI 文件（/openapi 技能产物 + 根目录里命名像规范的文档）。
    // `workspaceDir` = 当前对话用户选择的工作空间（前端传会话 cwd）；不传则用配置 / 进程 cwd。
    'business/specFiles': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const ws = typeof a.workspaceDir === 'string' ? a.workspaceDir.trim() : ''
      return { files: listWorkspaceSpecs(ws) }
    },

    // 只校验、不落库：text（本地选的文件内容）或 path（工作空间内文件路径）二选一。
    'business/contractValidate': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const ws = typeof a.workspaceDir === 'string' ? a.workspaceDir.trim() : ''
      const r = validateSpecSource({
        ...(typeof a.text === 'string' ? { text: a.text } : {}),
        ...(typeof a.path === 'string' ? { path: a.path } : {}),
        ...(ws !== '' ? { workspace: ws } : {}),
      })
      const { spec: _spec, ...dto } = r
      return dto
    },

    // 导入：校验通过 → 独立 draft 目录 → 追加一行关联（不覆盖已有草稿，可反复上传多份）。
    'business/contractImport': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const systemId = typeof a.systemId === 'string' ? a.systemId.trim() : ''
      if (systemId === '') throw new Error('缺少系统 id')
      const store = requireStore()
      if ((await store.getSystem(systemId)) === null) throw new Error(`业务系统不存在: ${systemId}`)
      const path = typeof a.path === 'string' ? a.path.trim() : ''
      let text = typeof a.text === 'string' ? a.text : ''
      let resolvedPath = ''
      if (text.trim() === '' && path === '') throw new Error('没有可导入的内容：请选择工作空间文件或本地文件')
      if (text.trim() === '' && path !== '') {
        const ws = typeof a.workspaceDir === 'string' ? a.workspaceDir.trim() : ''
        resolvedPath = resolveWorkspaceSpecPath(path, ws)
        text = readFileSync(resolvedPath, 'utf8')
      }
      const checked = validateSpecSource({ text })
      if (!checked.ok || checked.spec === null) {
        throw new Error(`OpenAPI 校验未通过：${checked.errors.join('；') || '文档不合法'}`)
      }
      const moduleScope = typeof a.moduleScope === 'string' ? a.moduleScope.trim() : ''
      const version = typeof a.version === 'string' && a.version.trim() !== ''
        ? a.version.trim()
        : `v${Date.now().toString(36)}`
      const sourceName = typeof a.sourceName === 'string' ? a.sourceName : path !== '' ? basename(path) : 'pasted'
      // 只选主文件即可：关联文件（manifest / 覆盖报告）按源目录自动一起导入
      const sourceDir = resolvedPath !== '' ? dirname(resolvedPath) : undefined
      const saved = persistImportedSpec({
        systemId,
        moduleScope,
        version,
        spec: checked.spec,
        validation: checked,
        sourceText: text,
        sourceName,
        ...(sourceDir !== undefined ? { sourceDir } : {}),
      })
      await store.addOpenApi({
        systemId,
        moduleScope,
        version,
        draftPath: saved.draftPath,
        status: 'draft',
        specHash: saved.specHash,
        endpoints: saved.endpoints,
      })
      return {
        ok: true as const,
        systemId,
        moduleScope,
        version,
        draftPath: saved.draftPath,
        specHash: saved.specHash,
        endpoints: saved.endpoints,
        /** 随主文件一起导进来的关联文件名（前端如实提示，不用用户再选） */
        bundled: saved.bundled,
      }
    },

    // ── P2 一键生成工具 / 移除工具 ──────────────────────────────────────────

    // 把系统名下已提交 / 草稿的契约编译成 op 工具并注册（deployLocalConnector）。
    // 凭据：优先取系统保险库里已有的那份（business-system/<id> 或连接器旧 ref），部署时复制到 serverName。
    'business/connectorDeploy': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const systemId = typeof a.systemId === 'string' ? a.systemId : ''
      if (systemId === '') throw new Error('缺少系统 id')
      const store = requireStore()
      const row = await store.getSystem(systemId)
      if (row === null) throw new Error(`业务系统不存在: ${systemId}`)
      const cred = getForgeCredential(credentialRefOf(row))
      // 契约来源：只认「设置·业务系统里导入/提交后真正生效」的那些文件 ——
      // committed 行 → 任意行的 committed_path → draft_path → contracts/<系统>/contract.json。
      // 不再依赖工作空间目录名和 systemId 同名（技能产物目录是按 origin 起的名字，如 localhost-3000）。
      const ctRows = await store.listOpenApi(systemId)
      const candidates: string[] = []
      for (const r of ctRows) {
        if (r.status === 'committed' && r.committed_path !== '') candidates.push(r.committed_path)
      }
      for (const r of ctRows) {
        if (r.committed_path !== '') candidates.push(r.committed_path)
      }
      for (const r of ctRows) {
        if (r.draft_path !== '') candidates.push(r.draft_path)
      }
      candidates.push(forgeSystemContractFile(systemId))
      const specPath = candidates.find((p) => existsSync(p))
      // baseUrl：显式 override → 契约 op 的 API origin（连接器内部按此优先级算）→ 系统地址兜底。
      // ★ 2026-11-17：行里的 base_url 是**系统地址**（用户浏览的站点，录制/认系统用），
      //   不再当作 API 地址强塞给连接器 —— 否则站点 3000 / 接口 7011 的系统会被打到 404。
      const explicitBaseUrl =
        typeof a.baseUrlOverride === 'string' ? a.baseUrlOverride.trim() : ''
      const systemBaseUrl = explicitBaseUrl !== '' ? explicitBaseUrl : row.base_url.trim()
      const result = await deployLocalConnector({
        systemId,
        name: row.name,
        credential:
          cred !== null && Object.keys(cred).length > 0 ? (cred as Record<string, unknown>) : undefined,
        ...(specPath !== undefined ? { specPath } : {}),
        ...(explicitBaseUrl !== '' ? { baseUrlOverride: explicitBaseUrl } : {}),
        ...(systemBaseUrl !== '' ? { systemBaseUrl } : {}),
      })
      return result
    },

    // 本机已部署连接器清单（serverName / systemId / baseUrl / 工具数；前端按 systemId 匹配卡片徽标）
    'business/connectorList': async () => ({ connectors: listLocalConnectors() }),

    // 移除连接器：反注册 op 工具 + 删部署清单 + 删连接器凭据；系统行保留、只解绑
    'business/connectorRemove': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const serverName = typeof a.serverName === 'string' ? a.serverName : ''
      if (serverName === '') throw new Error('缺少 serverName')
      return removeLocalConnector(serverName)
    },

    // ── P3 全域数映（真实目录）───────────────────────────────────────────────

    // 左树真源：dasep_business_system（系统）+ 契约行 module_scope（模块）+
    // 已提交契约编译出的 ResourceSpec（表单）。只收 committed（draft 还在工作目录）。
    // 表为空 / 没有 committed 契约 → 空目录，前端自动回落 mock 目录。
    'business/reflectCatalog': async () => buildReflectCatalog(requireStore()),

    // 列表页取数：按 viewId 找回契约 list op，经已部署连接器（baseUrl + 保险库凭据）真发一次请求。
    'business/reflectQuery': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      return queryReflectView(requireStore(), {
        viewId: typeof a.viewId === 'string' ? a.viewId : '',
        ...(typeof a.page === 'number' ? { page: a.page } : {}),
        ...(typeof a.size === 'number' ? { size: a.size } : {}),
        ...(typeof a.search === 'string' ? { search: a.search } : {}),
      })
    },

    // 显示设置（列表列顺序 / 列名）：读当前口径 + 可加入的字段
    // 真源是契约里的 x-i18n.display / fields，不是另存一份 UI 配置 —— 保存后 op 工具与导出同口径。
    'business/viewLayoutGet': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const viewId = typeof a.viewId === 'string' ? a.viewId : ''
      if (viewId === '') throw new Error('缺少视图 id')
      const systemId = typeof a.systemId === 'string' ? a.systemId.trim() : ''
      const store = requireStore()
      const system = systemId !== '' ? systemId : (await systemIdOfView(store, viewId))
      return readViewLayout(store, { systemId: system, viewId })
    },

    // 保存显示设置：写回 contract.json（旧版本留档 history/，版本号与 spec_hash 前移）
    'business/viewLayoutSave': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const viewId = typeof a.viewId === 'string' ? a.viewId : ''
      if (viewId === '') throw new Error('缺少视图 id')
      const columns = Array.isArray(a.columns)
        ? (a.columns as Array<Record<string, unknown>>).map((c) => ({
            field: String(c?.field ?? ''),
            label: String(c?.label ?? ''),
          }))
        : []
      const systemId = typeof a.systemId === 'string' ? a.systemId.trim() : ''
      const title = typeof a.title === 'string' ? a.title.trim() : ''
      const order = Array.isArray(a.order)
        ? (a.order as unknown[]).filter((v): v is string => typeof v === 'string' && v !== '')
        : undefined
      const hidden = typeof a.hidden === 'boolean' ? a.hidden : undefined
      const hiddenActions = Array.isArray(a.hiddenActions)
        ? (a.hiddenActions as unknown[]).filter((v): v is string => typeof v === 'string')
        : undefined
      const store = requireStore()
      const system = systemId !== '' ? systemId : (await systemIdOfView(store, viewId))
      return saveViewLayout(store, {
        systemId: system,
        viewId,
        columns,
        ...(title !== '' ? { title } : {}),
        ...(order !== undefined && order.length > 0 ? { order } : {}),
        ...(hidden !== undefined ? { hidden } : {}),
        ...(hiddenActions !== undefined ? { hiddenActions } : {}),
      })
    },

    // 这张表单在契约里具备的「页面功能按钮」（新增 / 修改 / 删除）+ 各自的显隐
    // ⚠️ 入参兼容 `{viewId}` 与 `{args:{viewId}}`：前端早期两种写法都出现过，
    //    只认一种就会出现「按钮清单永远为空、还以为是契约没录到」的假象。
    'business/reflectActions': async (args) => {
      const raw = (args ?? {}) as Record<string, unknown>
      const nested = raw.args !== null && typeof raw.args === 'object' ? (raw.args as Record<string, unknown>) : undefined
      const a = typeof nested?.viewId === 'string' ? nested : raw
      const viewId = typeof a.viewId === 'string' ? a.viewId : ''
      return readReflectActions(requireStore(), { viewId })
    },

    // 执行一次真实写操作（新增 / 修改 / 删除）：只认契约里真有的 op，缺接口明确拒绝
    'business/reflectCall': async (args) => {
      const raw = (args ?? {}) as Record<string, unknown>
      const nested = raw.args !== null && typeof raw.args === 'object' ? (raw.args as Record<string, unknown>) : undefined
      // 只当 `args` 里真的带着 viewId 才把它当成上一层容器；否则 `args` 就是写操作自己的参数
      const a = typeof nested?.viewId === 'string' ? nested : raw
      const viewId = typeof a.viewId === 'string' ? a.viewId : ''
      const kind = raw.kind ?? a.kind
      if (kind !== 'create' && kind !== 'update' && kind !== 'delete') throw new Error('缺少写操作类型')
      const callArgs = typeof nested?.viewId === 'string'
        ? ((nested.args ?? {}) as Record<string, unknown>)
        : (nested ?? {})
      return callReflectView(requireStore(), { viewId, kind, args: callArgs })
    },

    // 关联字段的**实时选项**（`company_id` → 公司列表）：契约 `x-refs` 指向哪个接口就查哪个，
    // 每次打开表单都重查，所以业务系统里新建的记录立刻能选到（不是录制快照）。
    'business/reflectRefOptions': async (args) => {
      const raw = (args ?? {}) as Record<string, unknown>
      const nested = raw.args !== null && typeof raw.args === 'object' ? (raw.args as Record<string, unknown>) : undefined
      const a = typeof nested?.viewId === 'string' ? nested : raw
      const viewId = typeof a.viewId === 'string' ? a.viewId : ''
      return readReflectRefOptions(requireStore(), {
        viewId,
        ...(typeof a.size === 'number' ? { size: a.size } : {}),
      })
    },

    // 契约**整份源码**（「契约源码」页签）：读原文 / 整体保存。
    // 与显示设置共用同一份正式文件；保存同样留档 history/、版本与 spec_hash 前移。
    'business/contractSourceGet': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const systemId = typeof a.systemId === 'string' ? a.systemId.trim() : ''
      if (systemId === '') throw new Error('缺少系统 id')
      return readContractSource(requireStore(), { systemId })
    },

    'business/contractSourceSave': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const systemId = typeof a.systemId === 'string' ? a.systemId.trim() : ''
      if (systemId === '') throw new Error('缺少系统 id')
      const text = typeof a.text === 'string' ? a.text : ''
      if (text === '') throw new Error('缺少契约内容')
      return saveContractSource(requireStore(), { systemId, text })
    },

    // 显示设置左侧菜单：该系统的**全部**表单（含已隐藏的）。    // 与左树不同——左树不列隐藏项，但设置页必须还能把它们捞回来。
    'business/viewLayoutList': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const systemId = typeof a.systemId === 'string' ? a.systemId.trim() : ''
      if (systemId === '') throw new Error('缺少系统 id')
      return listViewLayouts(requireStore(), { systemId })
    },

    // 契约生成配置（openapi-forge）：真源 ~/.dasep/openapi-forge/config.json（dasep-storage）。
    // 读损坏 / 缺文件 → 回落空对象（registerForgeModuleTools 里 applyForgeConfig 会再钳一次）。
    'business/forgeConfigGet': async () => ({ config: readForgeConfig() }),

    // 整体覆盖写回（调用方已用 UI 钳制过；这里不再二次钳）。
    'business/forgeConfigSet': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const config =
        a.config !== null && typeof a.config === 'object'
          ? (a.config as Record<string, unknown>)
          : {}
      writeForgeConfig(config)
      return { ok: true as const }
    },

    // ── 部署形态 + 审批清单 ──────────────────────────────────────────────────

    // 部署形态（local / saas）。前端据此决定「业务审批」二级页是否出现。
    // 与写操作闸门**同一个函数**（dasep-core#resolveDeploymentMode），不另起口径。
    'business/deployment': async () => ({ mode: resolveDeploymentMode() }),

    // 审批清单：scope=pending（默认，待我审批）/ scope=recent（最近 N 条，含已裁决）。
    // 本地模式不会产生新单，但历史单仍能看到（不隐藏数据）；systemId 过滤走内存
    // （business_json 里的快照字段，不值得为它加列 / 建索引）。
    'business/approvalList': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const mode = resolveDeploymentMode()
      const store = getApprovalCenter()?.store
      if (store === undefined) return { mode, available: false as const, tickets: [] }
      const scope = a.scope === 'recent' ? 'recent' : 'pending'
      const limit = typeof a.limit === 'number' ? a.limit : 30
      const systemId = typeof a.systemId === 'string' ? a.systemId.trim() : ''
      const all = scope === 'recent' ? await store.listRecent(limit) : await store.listPending()
      const tickets = all
        .filter((t) => systemId === '' || t.business?.systemId === systemId)
        .map(approvalTicketDto)
      return { mode, available: true as const, tickets }
    },
  }
}
