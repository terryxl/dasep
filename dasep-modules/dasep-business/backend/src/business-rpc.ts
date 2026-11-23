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
 * - `business/tableQuery`：`queryTableLive` 转发（前端表格页取数走这里；已部署且接真实系统的
 *   表会**真发上游请求**，入参同 `dasep_table_list`，区别只在返回里如实标 `upstream_error`）；
 * - `business/contractList|contractCommit|contractDetail|contractRemove`：契约关联（P1）——
 *   draft 由 openapi_write_contract 自动登记；提交把 spec JSON 固化到
 *   `~/.dasep/openapi-forge/contracts/<system>/<module>/<version>.json` + spec_hash；
 * - `business/specFiles|contractValidate|contractImport`：契约弹出框的「多次上传」——
 *   列工作空间 + ~/.dasep/openapi-forge 下的候选文件、校验 OpenAPI 合法性（不落库）、
 *   通过后按独立 draft 目录**追加**一行关联（永不覆盖已有契约）；
 * - `business/forgeConfigGet|Set`：openapi-forge 配置（真源 `~/.dasep/openapi-forge/config.json`）；
 * - `business/reflectCatalog|reflectQuery`：全域数映（P3）—— 左树真源 = `dasep_business_system`
 *   + 契约行 `module_scope` + 已提交契约编译的 `ResourceSpec`；取数走已部署连接器的真实 HTTP；
 * - `business/deployment`：部署形态（`local` / `saas`）—— **只影响执行侧与云端联通**，
 *   不再影响写操作判定（2026-11-19 起两种形态都走同一套授权 × 审批）；
 * - `business/approvalList`：审批清单（`scope=pending` 待我审批 / `scope=recent` 最近处理，
 *   支持 `systemId` 过滤）。本地写操作现在也会建单。
 */
import { getApprovalCenter, resolveDeploymentMode, type ModuleRpcMethods } from '@dasep-ai/core'
import { matchesApprover, businessApprovalConfigPath, loadBusinessApprovalConfig } from '@dasep-ai/common'
import { getDefaultLogger, approvalAuditPath, readRecentApprovalAudit } from '@dasep-ai/common'
import { loadApprovalOverrides, saveApprovalOverrides, approvalOverridesPath, removeApprovalOverrides } from '@dasep-ai/common'
import { currentApprovalScope, effectiveBusinessPolicy } from './business-approval-data.ts'
import { refreshBusinessCatalog } from './catalog-refresh.ts'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { TableQueryError, queryTableLive } from './table-query.ts'
import { aliasOfToolId } from './table-query.ts'
import { businessCatalogState } from './data/business-catalog.ts'
import { businessDispatchHandler } from './approval/dispatch.ts'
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
import { MCP_ROUTE_PATH, readOrCreateMcpToken } from './mcp/http.ts'
import { commitDraftContract, readManifest, resolveDraftPath } from './openapi-forge/contract-commit.ts'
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


/**
 * 页面写操作闸门（「新增 / 修改 / 删除」三个按钮走这里）。
 *
 * 判定与对话窗口完全相同：`businessDispatchHandler` → `judgeTableWrite` → `decideToolExecution`
 * （同一份授权清单 + 同一份审批策略）。差别只有执行时机：
 *
 * - `allow`（授权 + 策略放行）→ 返回 `undefined`，调用方照原样发真实请求；
 * - `approve-required` → **已建单挂起**，返回 `pending` 结果，页面**不发**请求
 *   （批完后由审批执行器 `executeLocal` 走 `callReflectView` 发同一条契约请求）；
 * - `block`（未授权 / 策略禁止）→ 直接拒绝。
 *
 * 契约里查不到该能力（binding 缺失）时不下判断：那种情况 `callReflectView` 会给出
 * 「契约里没有该接口」的明确错误，比闸门替它编一句更准。
 */
async function pageWriteGate(
  viewId: string,
  kind: 'create' | 'update' | 'delete',
  params: Record<string, unknown>,
): Promise<
  { ok: boolean; status: number; body: string; error: string; pending?: boolean; taskId?: string; ticketCode?: string }
  | undefined
> {
  const view = businessCatalogState().views.find((v) => v.viewId === viewId)
  const binding = view?.bindings.find((b) => b.capability === kind)
  if (binding === undefined) return undefined
  const table = aliasOfToolId(binding.toolId)
  // 页面把「新建 / 修改的字段」统一放在 `body`；对话侧入参是 `patch`（修改）/ `body`（新建）。
  // 这里做一次形状对齐，判定与建单里看到的都是同一种字段名。
  const body = params.body
  const out = await businessDispatchHandler({
    moduleId: 'dasep.business',
    toolId: binding.toolId,
    subject: { kind: 'operation', toolId: binding.toolId },
    args: {
      table,
      ...(params.id === undefined ? {} : { id: params.id }),
      ...(kind === 'create' ? { body } : body === undefined ? {} : { patch: body }),
      reason: '页面操作',
    },
    sessionId: 'page',
    callId: `page-${Date.now()}`,
  })
  if (out.verdict === 'allow') return undefined
  return {
    ok: false,
    status: 0,
    body: '',
    error: out.reason ?? '该操作已提交人工审核',
    pending: out.verdict === 'approve-required',
    ...(out.taskId === undefined ? {} : { taskId: out.taskId }),
    ...(out.ticketCode === undefined ? {} : { ticketCode: out.ticketCode }),
  }
}

/** 组装企业业务方法表。 */
export function businessChannelMethods(): ModuleRpcMethods {
  return {
    // MCP 出站端点信息（设置页展示「地址 + token」，客户端配置用）。
    // 地址**同源**：MCP 路由挂在同一个 webserver 的 `/mcp`，所以前端用 `location.origin + path`
    // 拼即可 —— 不在这里猜端口（端口由宿主 webserver 决定，猜错比不猜更糟）。
    'business/mcpOutbound': async () => {
      const record = readOrCreateMcpToken()
      return {
        ready: true,
        path: MCP_ROUTE_PATH,
        token: record.token,
        tokenGeneratedAt: record.generatedAt,
        auth: 'bearer',
      }
    },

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

    // 删除系统（连带契约关联行 + 凭据 vault 条目 + **自定义审批档位文件**）
    'business/systemRemove': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const id = typeof a.id === 'string' ? a.id : ''
      if (id === '') throw new Error('缺少系统 id')
      const store = requireStore()
      const row = await store.getSystem(id)
      if (row === null) return { ok: true as const, removed: false }
      deleteForgeCredential(credentialRefOf(row))
      await store.removeSystem(id)
      // ★ 档位文件按 systemId 独立存放：系统删了必须一起删，否则同名系统重建会"复活旧档位"。
      //   删失败不阻塞删除系统本身（只留 warn），但要把结果回给调用方便于排查。
      const overridesRemoved = removeApprovalOverrides(id)
      await refreshBusinessCatalog(store)
      getDefaultLogger('dasep-business-store').info('业务系统已删除（契约行 / 凭据 / 审批档位一并清理）', {
        where: 'dasep-business/backend/src/business-rpc.ts#systemRemove',
        fields: { systemId: id, systemCode: row.system_code, overridesRemoved },
      })
      return { ok: true as const, removed: true, overridesRemoved }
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

    // 表格页取数：转发 queryTableLive（真实系统走上游，演示目录走本地行）。
    // 入参同 dasep_table_list 的查询部分；返回 TableQueryResult。
    'business/tableQuery': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const table = typeof a.table === 'string' ? a.table : ''
      try {
        return await queryTableLive(table, {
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
    // draft → committed：与技能工具 `openapi_import_contract` **共用同一实现**
    // （`openapi-forge/contract-commit.ts#commitDraftContract`），口径不会分叉。
    'business/contractCommit': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const contractId = typeof a.contractId === 'number' ? a.contractId : Number.NaN
      if (!Number.isInteger(contractId)) throw new Error('缺少契约 id')
      const store = requireStore()
      const result = await commitDraftContract(store, contractId)
      // ★ P2-1：提交契约 = 新表/新能力 ⇒ 立刻重算目录 + operations/assets/policy（revision 同源），
      //   不必重启；否则页面看得见新表、判定链还停在启动时那份（点了 unknown_table）。
      const revision = await refreshBusinessCatalog(store)
      return { ...result, revision }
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
      // 部署后可能出现新的 op 工具（也可能只改凭据/地址）⇒ 重算目录，判定链立即认新工具
      const revision = await refreshBusinessCatalog(requireStore())
      return { ...result, revision }
    },

    // 本机已部署连接器清单（serverName / systemId / baseUrl / 工具数；前端按 systemId 匹配卡片徽标）
    'business/connectorList': async () => ({ connectors: listLocalConnectors() }),

    // 移除连接器：反注册 op 工具 + 删部署清单 + 删连接器凭据；系统行保留、只解绑
    'business/connectorRemove': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const serverName = typeof a.serverName === 'string' ? a.serverName : ''
      if (serverName === '') throw new Error('缺少 serverName')
      const result = await removeLocalConnector(serverName)
      // 工具被摘掉 ⇒ 目录同步收缩（否则判定链里还留着已不存在的工具，点了报 unknown_table）
      const revision = await refreshBusinessCatalog(requireStore())
      return { ...result, revision }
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
    //
    // ⚠️ 入参形状有历史包袱，别再假设只有一种：前端在不同版本发过
    //    `{viewId,kind,args:{id,body}}`、`{args:{viewId,kind,args:{...}}}`、
    //    `{args:{viewId,args:{...}},kind}` 这几种。只认一层就会出现
    //    「按钮点了每次都报缺少写操作类型，看着像契约没录到」的假象。
    //    这里按层往下走最多三层，逐层捞 viewId / kind / id / body（**只捞，不推断**）。
    'business/reflectCall': async (args) => {
      const asObj = (v: unknown): Record<string, unknown> | undefined =>
        v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
      const seen: string[] = []
      let node = asObj(args) ?? {}
      let viewId = ''
      let kind: unknown
      const params: Record<string, unknown> = {}
      for (let hop = 0; hop < 3; hop += 1) {
        seen.push(Object.keys(node).join(','))
        if (viewId === '' && typeof node.viewId === 'string') viewId = node.viewId
        if (kind === undefined && node.kind !== undefined) kind = node.kind
        for (const key of ['id', 'body'] as const) {
          if (params[key] === undefined && node[key] !== undefined) params[key] = node[key]
        }
        const next = asObj(node.args)
        if (next === undefined) break
        node = next
      }
      const kindStr = typeof kind === 'string' ? kind.trim().toLowerCase() : ''
      if (kindStr !== 'create' && kindStr !== 'update' && kindStr !== 'delete') {
        throw new Error(`缺少写操作类型（收到 ${JSON.stringify(kind ?? null)}；入参层：${seen.join(' → ')}）`)
      }

      // ★ 页面按钮与对话窗口**同一出口**：先过判定（授权 × 审批），只有 `allow` 才真发请求。
      //   以前这里直接 `callReflectView` 写上游 —— 同一个「删除」，页面不问、对话要批，两套待遇。
      const gated = await pageWriteGate(viewId, kindStr, params)
      if (gated !== undefined) return gated

      return callReflectView(requireStore(), { viewId, kind: kindStr, args: params })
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
      // P1-4：按审核人过滤「待我审批」。旧单没有 `approver` 字段（改动前落的）⇒ 不隐藏；
      // 有字段但解析为空 / 解析不到我 ⇒ 不给我看（fail-closed，避免替人裁决）。
      const me = currentApprovalScope()
      const mine = all.filter((t) => {
        if (me === undefined) return true
        if (t.approver === undefined) return true
        return matchesApprover(t.approver.resolved, me)
      })
      const tickets = mine
        .filter((t) => systemId === '' || t.business?.systemId === systemId)
        .map(approvalTicketDto)
      return { mode, available: true as const, tickets }
    },

    // 当前生效审批策略（**只读**）：给审批页/设置页展示"这套规则从哪来、长什么样"。
    // 本地用户可以照 `filePath` 直接改磁盘文件（下一次判定即生效），所以这里把路径一起回。
    'business/approvalPolicy': async () => {
      const mode = resolveDeploymentMode()
      const policy = effectiveBusinessPolicy()
      if (policy === undefined) return { mode, available: false as const }
      const filePath = businessApprovalConfigPath()
      const fileExists = existsSync(filePath)
      // 本地方才读得到 defaults / fallback / 文件 mtime；云端只有下发规则
      const config = mode === 'saas' ? undefined : loadBusinessApprovalConfig()
      const source = mode === 'saas' ? 'cloud' : fileExists ? 'config-file' : 'builtin'
      const rules = policy.rules.map((r) => ({
        ruleId: r.ruleId,
        layer: r.match.layer,
        action: r.action,
        verb: r.match.verb ?? [],
        risk: r.match.risk ?? [],
        assetId: r.match.asset?.id ?? '',
        action_name: r.match.action ?? '',
        reason: r.reason,
        level: r.level,
        approver: r.approver?.resolve ?? '',
        timeout: r.approver?.timeout ?? '',
      }))
      const defaults =
        config === undefined
          ? []
          : Object.entries(config.defaults).map(([verb, d]) => ({
              verb,
              decision: d?.decision ?? 'pass',
              approver: d?.approver ?? '',
              risk: d?.risk ?? '',
            }))
      return {
        mode,
        available: true as const,
        source,
        filePath,
        fileExists,
        updatedAt: fileExists ? statSync(filePath).mtimeMs : undefined,
        revision: policy.revision,
        policyRevision: policy.policyRevision,
        defaultAction: policy.defaultAction,
        identity: {
          userId: policy.userId,
          userName: policy.userName ?? '',
          merchantId: policy.merchantId,
          departmentId: policy.departmentId,
          roles: policy.roles ?? [],
        },
        notify: policy.notify ?? null,
        fallback: config?.fallback.unlistedWriteLike ?? '',
        defaults,
        rules,
      }
    },

    // 某业务系统的**自定义档位**（一个系统一个文件）：读回来给「页面功能按钮」用。
    // `ops` 的键是按钮的能力 id（toolId），值是 `approve | pass | block`；没有的键 = 跟随默认。
    'business/approvalOverridesGet': async (args) => {
      const systemId = typeof args.systemId === 'string' ? args.systemId.trim() : ''
      if (systemId === '') return { error: '缺少 systemId' }
      const filePath = approvalOverridesPath(systemId)
      const file = loadApprovalOverrides(systemId)
      // 关键节点：页面打开时的档位快照（"我设了怎么还审"先看这行）
      getDefaultLogger('dasep-business-store').info('读取系统审批档位', {
        where: 'dasep-modules/dasep-business/backend/src/business-rpc.ts#approvalOverridesGet',
        fields: {
          systemId,
          mode: resolveDeploymentMode(),
          exists: file !== undefined,
          count: Object.keys(file?.ops ?? {}).length,
        },
      })
      return {
        mode: resolveDeploymentMode(),
        systemId,
        filePath, // 本地用户可以直接照着这个路径手改（改完下一次判定即生效）
        exists: file !== undefined,
        updatedAt: file?.updatedAt ?? 0,
        ops: file?.ops ?? {},
      }
    },

    // 设置一个按钮的档位（`effect: null` = 删掉该键，回到跟随默认）。
    // 写成功后**立刻刷新业务目录**：策略版本（policyRevision 含档位哈希）随之变化，
    // 注册进审批中枢的声明要用新策略，否则"设了不生效"。
    'business/approvalOverridesSet': async (args) => {
      if (resolveDeploymentMode() === 'saas') {
        return { error: 'SaaS 形态下审批档位以云端下发为准，本地自定义不生效' }
      }
      const systemId = typeof args.systemId === 'string' ? args.systemId.trim() : ''
      const toolId = typeof args.toolId === 'string' ? args.toolId.trim() : ''
      const effect = args.effect === null || args.effect === undefined ? null : String(args.effect)
      if (systemId === '') return { error: '缺少 systemId' }
      if (toolId === '') return { error: '缺少 toolId' }
      if (effect !== null && !['approve', 'pass', 'block'].includes(effect)) {
        return { error: `不支持的档位「${effect}」（只接受 approve / pass / block）` }
      }
      const current = loadApprovalOverrides(systemId)?.ops ?? {}
      const next: Record<string, string> = { ...current }
      if (effect === null) delete next[toolId]
      else next[toolId] = effect
      try {
        saveApprovalOverrides(systemId, next)
      } catch (err) {
        getDefaultLogger('dasep-business-approval').error('保存自定义审批档位失败', {
          where: 'dasep-business/backend/src/business-rpc.ts#approvalOverridesSet',
          fields: { systemId, toolId, effect, error: String(err) },
        })
        return { error: `保存失败：${String(err)}` }
      }
      const store = requireStore()
      const revision = await refreshBusinessCatalog(store)
      getDefaultLogger('dasep-business-approval').info('自定义审批档位已更新并刷新业务目录', {
        where: 'dasep-business/backend/src/business-rpc.ts#approvalOverridesSet',
        fields: { systemId, toolId, effect: effect ?? 'default', count: Object.keys(next).length, revision },
      })
      return {
        ok: true as const,
        systemId,
        toolId,
        override: effect,
        ops: loadApprovalOverrides(systemId, { refresh: true })?.ops ?? {},
        revision,
      }
    },

    // 拒绝留痕（**只读**）：审批页「最近被拒绝」列表。数据来自
    // `<数据根>/logs/business-approval-audit.log`（结构化 JSONL，按大小轮转，见 common 的同名模块）。
    'business/approvalAuditRecent': async (args) => {
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 50
      return { filePath: approvalAuditPath(), records: readRecentApprovalAudit({ limit }) }
    },
  }
}

