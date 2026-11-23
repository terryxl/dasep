/**
 * openapi-forge 本地连接器桥（dasep-business 模块版）。
 *
 * 替代桌面 `dasep-desktop/host/dasep-openapi-connector.ts`：
 * 桌面版用 syncMcpPatchFile + local-mcp-server.mjs 子进程 + env 传凭据；模块版改为
 * 「契约 → deriveFromOpenApiDocument 编译 ops → 直接注册成 DSH 工具」，凭据运行时从
 * forge 保险库（dasep-storage）解密注入。整个功能随 dasep-business 模块注入而加载，
 * 模块不加载则没有任何 openapi-forge 代码（与桌面侧强绑定）。
 *
 * 落盘分工（均走公共库，满足「往 .dasep 存储归公共库」）：
 *   - 凭据：dasep-storage/forge-vault（加解密在 dasep-common/crypto）
 *   - 部署清单：dasep-storage/forge-deploy（~/.dasep/openapi-forge/deployments/<serverName>.json）
 *   - 业务系统行：dasep_business_system（schema.ts 定义，执行走 dasep-storage 的 IAppDb）
 *
 * ⚠️ ToolRegistry 与 db 在 apply 阶段由 register.ts / index.ts 注入（DSH 进程侧）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  contractRiskOf,
  deriveFromOpenApiDocument,
  getDefaultLogger,
  logCatch,
  type IAppDb,
} from '@dasep-ai/common'
import {
  capabilityIdFromToolName,
  capabilityIdOf,
  deleteForgeCredential,
  getForgeCredential,
  listDeployments,
  readDeployment,
  removeDeployment,
  setForgeCredential,
  writeDeployment,
  type ForgeDeployment,
  type ForgeOpSpec,
  type StoredOp,
} from '@dasep-ai/storage'
import { textOutput, type ForgeToolDefinition, type JsonSchemaNode } from './types.ts'
import { execForgeOp } from './call-tool.ts'
import { attachOpOrigins, attachSpecTitles } from './compile.ts'
import { BusinessSystemStore } from './schema.ts'
import { forgeWorkspace } from './paths.ts'

const WHERE = { file: 'dasep-business/backend/src/openapi-forge/connector.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-business-forge-connector')

/** DSH `ctx.tools` 最小面（register 即注册入口；options.when = 步骤准入条件）。 */
export type ToolRegistry = {
  register(tool: ForgeToolDefinition, options?: { when?: (context: { agent?: unknown }) => boolean }): unknown
}

// ── 进程级注入（apply 时由 register.ts / index.ts 设置）──────────────────
let toolRegistry: ToolRegistry | null = null
let dbInstance: IAppDb | null = null
/** serverName → op 工具注销句柄（DSH register 若返回 dispose 则用，否则靠 enabledServers 阻止调用）。 */
const opDisposers = new Map<string, Array<() => void>>()
/** 当前仍启用的 serverName 集合（调用期守卫，remove 后拒绝服务）。 */
const enabledServers = new Set<string>()
/**
 * op 工具的准入闸门（由 register.ts 注入，与 openapi-forge 技能工具同一份 `when`）。
 *
 * ★ 已部署连接器恢复出来的 op 工具也属于「技能的工具」：用户本轮没手动使用技能时
 *   一律不进 wire。旧实现 `reg.register(..., {})` 恒可见，部署过一次就永久常驻上下文。
 *   未注入时（非 DSH 进程 / 单测直调）保持不绑 when 的旧行为，由调用方自行兜底。
 */
let opToolGate: ((context: { agent?: unknown }) => boolean) | undefined = undefined

/** 注入 op 工具准入闸门；registerForgeModuleTools 在恢复 op 工具之前调用。 */
export function setOpToolGate(gate: ((context: { agent?: unknown }) => boolean) | undefined): void {
  opToolGate = gate
}

export function setForgeToolRegistry(reg: ToolRegistry | null): void {
  toolRegistry = reg
}
export function setForgeDb(db: IAppDb | null): void {
  dbInstance = db
}
/** RPC 层取业务库（index.ts apply 时已注入；未注入返回 null，调用方自行报错）。 */
export function getForgeDb(): IAppDb | null {
  return dbInstance
}

// ── 工具化辅助 ───────────────────────────────────────────────────────────────
export function sanitizeId(input: string): string {
  return input.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_{2,}/g, '_').replace(/^_+|_+$/g, '')
}

/** 规整 serverName（DSH namespace：[A-Za-z0-9_-]{1,32}）；同时用作契约编译的 serverId。 */
export function toServerName(systemId: string): string {
  const s = ('oas-' + sanitizeId(systemId)).slice(0, 32)
  return /^[A-Za-z0-9]/.test(s) ? s : 'o' + s
}

// ── 契约 → ops 编译（部署期一次，结果落盘，重启复用）──────────────────────
const KINDS = ['list', 'get', 'create', 'update', 'delete'] as const

/**
 * 能力 id 的**资源段**：同一资源的 list/create/update/delete 必须得到同一个值。
 *
 * 取法（依次，取到就用）：
 *   1. `rs.title`（标题计算时已剥掉末段的动词，`/company/delete` → `Company`）；
 *   2. 资源内第一条 op 路径里**最后一个非动词、非 `{param}` 段**（中文标题净化后为空时用）；
 *   3. `rs.id`（最后兜底，保证一定有值）。
 *
 * 不做「标题去重加后缀」：同一系统里两个同名资源是另一个已知问题（左树重复），
 * 这里若偷偷加后缀，审批资产会莫名其妙分成两份，反而更难查。
 */
function resourceSegmentOf(rs: unknown, baseId: string): string {
  const fromTitle = sanitizeId(String((rs as { title?: unknown }).title ?? ''))
  if (fromTitle.length >= 2) return fromTitle
  const ops = (rs as { ops?: Partial<Record<string, { target?: { path?: unknown } } | undefined>> }).ops ?? {}
  for (const kind of KINDS) {
    const path = ops[kind]?.target?.path
    if (typeof path !== 'string' || path === '') continue
    const segs = path.split('/').filter((s) => s !== '' && !s.startsWith('{'))
    // 末段往往是 getlist / add / delete 这类动词或 `getlistbypage`，一路往前剥
    let i = segs.length - 1
    while (i >= 0 && /^(get|list|query|search|find|fetch|load|select|tree|page|detail|view|info|add|create|insert|new|update|edit|modify|delete|remove|del|drop|destroy|save|submit)/i.test(segs[i] ?? '')) i--
    const seg = sanitizeId(segs[i] ?? '')
    if (seg.length >= 2) return seg
  }
  return baseId
}

/**
 * 把 OpenAPI 文档编译成 op 工具清单（每个 op 一个工具）。
 *
 * `systemId` 只用来生成能力 id（`<system>.<resource>.<kind>`）——物理工具名仍是短名，
 * 两者靠 `capabilityId` 对上，审批闸门和表单能力都认它。
 */
export function compileOps(spec: Record<string, unknown>, serverName: string, systemId: string): StoredOp[] {
  const specs = attachSpecTitles(
    spec,
    attachOpOrigins(spec, deriveFromOpenApiDocument(spec as never, { serverId: serverName })),
  )
  const ops: StoredOp[] = []
  const seen = new Set<string>()
  for (const rs of specs) {
    const baseId = sanitizeId(rs.id)
    // ★ 能力 id 的资源段**必须按资源取，不能按族取**：派生按路径族切分，
    //   `company/getlist`、`company/add`、`company/delete` 各是独立 spec，用 rs.id 会让
    //   同一个资源的四种能力落成四个不同"资源"（审批资产就聚不到一起）。
    //   资源名优先用 rs.title（标题计算已把动词段剥掉），中文标题净化后为空再按路径退。
    const resourceId = resourceSegmentOf(rs, baseId)
    for (const kind of KINDS) {
      const op = (rs.ops as Record<string, { target: { method: string; path: string }; baseUrl?: string; paramIn?: Record<string, string>; resultPath?: string; idField?: string; pagination?: unknown } | undefined>)[kind]
      if (!op) continue
      let name = `${baseId}_${kind}`
      while (seen.has(name) || name.length > 64) {
        name = name.length > 60 ? `${name.slice(0, 58)}_${seen.size}` : `${name}_`
      }
      seen.add(name)

      const properties: Record<string, unknown> = {}
      const required: string[] = []
      const paramIn = op.paramIn ?? {}
      for (const [pname, loc] of Object.entries(paramIn)) {
        if (loc === 'path') {
          properties[pname] = { type: 'string', description: `路径参数 ${pname}` }
          required.push(pname)
        } else if (loc === 'query') {
          properties[pname] = { type: 'string', description: `查询参数 ${pname}` }
        }
      }
      if (kind === 'create' || kind === 'update') {
        properties.body = { type: 'object', description: '请求体 JSON（也可逐字段传入，将被组装为 body）' }
        if (kind === 'create') required.push('body')
      }
      // ★ 2026-11-23：裸写类族（契约没有任何字段 / 参数，见 `derive-openapi.ts` 里对应的注释）
      //   会生成一个"零参数"的 delete / update 工具 —— 模型能看见它，却没法说明要动哪一条。
      //   这里补一个**可选** `id`：契约没声明主键参数时，调用方按业务系统主键字段名传即可
      //   （`execForgeOp` 会把它并进 query/body，具体落点由 op 的 method/path 决定）。
      //   保持"可选"而不是 required：有些系统的删除/提交靠会话上下文或服务端固定参数，
      //   硬要 id 反而会让那类接口永远调用失败。
      const idLike = Object.keys(paramIn).some((key) => /^id$|(^|_)id$|(^|_)Id$/.test(key))
      if ((kind === 'delete' || kind === 'update' || kind === 'get') && !idLike) {
        properties.id = { type: 'string', description: '记录主键（该接口契约未声明主键参数；按系统主键字段名传入，如 id / pk_id）' }
      }
      if (kind === 'list' && op.pagination) {
        const p = op.pagination as { pageParam?: string; sizeParam?: string; cursorParam?: string }
        if (p.pageParam) properties[p.pageParam] = { type: 'integer', description: '页码' }
        if (p.sizeParam) properties[p.sizeParam] = { type: 'integer', description: '每页大小' }
        if (p.cursorParam) properties[p.cursorParam] = { type: 'string', description: '游标' }
      }

      /** 契约声明的风险（`x-risk-level`）；没有就是 undefined（不让它变成空字符串）。 */
      const declaredRisk = contractRiskOf(spec, op.target.method, op.target.path)

      ops.push({
        name,
        description: `${kind} ${op.target.method} ${op.target.path} · ${rs.title}`,
        parameters: { type: 'object', properties, required },
        op: {
          kind,
          method: op.target.method,
          path: op.target.path,
          paramIn,
          resultPath: op.resultPath,
          idField: op.idField,
          pagination: op.pagination,
          ...(op.baseUrl !== undefined && op.baseUrl !== '' ? { baseUrl: op.baseUrl } : {}),
        } as ForgeOpSpec,
        capabilityId: capabilityIdOf(systemId, resourceId, kind),
        // 契约里的 `x-risk-level` 原样落到清单：桌面侧目录要按同一个值算风险，
        // 但桌面读不到契约文件（只有部署清单），所以在这里"运输"一次。
        ...(declaredRisk === undefined ? {} : { risk: declaredRisk }),
      })
    }
  }
  return ops
}

// ── 读取契约原文 ──────────────────────────────────────────────────────────────
/**
 * 读一份契约文件并取出裸 OpenAPI 文档。两种落盘形状都支持：
 *   1. 已合并提交的正式文件：`{ systemId, version, specHash, committedAt, mergedVersions, spec }` 外壳；
 *   2. 技能生成的草稿：裸 OpenAPI（`{ openapi, info, paths, ... }`）。
 * 取不出 OpenAPI 文档一律返回 undefined（调用方按「找不到契约」处理，不猜）。
 */
function loadSpecFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    const inner = parsed.spec
    if (inner !== undefined && inner !== null && typeof inner === 'object' && 'openapi' in (inner as Record<string, unknown>)) {
      return inner as Record<string, unknown>
    }
    if ('openapi' in parsed || 'swagger' in parsed) return parsed
    return undefined
  } catch {
    return undefined
  }
}

/**
 * 定位契约原文：**显式 specPath 优先**（设置页导入后真正生效的那份
 * `~/.dasep/openapi-forge/contracts/<系统>/contract.json` 或导入目录里的主文件），
 * 其次才是工作空间里的 `build.json` / `contract/draft.json`。
 */
function readSpec(
  workspaceDir: string,
  systemId: string,
  specPath?: string,
): { spec: Record<string, unknown>; baseUrl: string } | { error: string } {
  const base = join(workspaceDir, 'openapi-forge', systemId)
  const buildPath = join(base, 'build.json')
  const draftJson = join(base, 'contract', 'draft.json')

  const tried: string[] = []
  let spec: Record<string, unknown> | undefined
  if (specPath !== undefined && specPath !== '') {
    tried.push(specPath)
    spec = loadSpecFile(specPath)
  }
  if (!spec) {
    tried.push(buildPath)
    const fromBuild = loadSpecFile(buildPath)
    // build.json 的外壳是 `{ spec: {...} }`，loadSpecFile 已按外壳/裸文档两种形状兼容
    spec = fromBuild
  }
  if (!spec) {
    tried.push(draftJson)
    spec = loadSpecFile(draftJson)
  }
  if (!spec) {
    return {
      error: `系统「${systemId}」还没有可用契约：请先在「设置 → 业务系统 → 系统接入」里给它导入契约（导入后保存为 ~/.dasep/openapi-forge/contracts/<系统>/contract.json），再点「生成工具」。已查找：${tried.join('、')}`,
    }
  }
  const servers = (spec.servers as Array<{ url?: string }> | undefined) ?? []
  return { spec, baseUrl: servers[0]?.url ?? '' }
}

// ── op 工具工厂 + 注册 ────────────────────────────────────────────────────────
function buildOpTool(serverName: string, baseUrl: string, credRef: string, op: StoredOp): ForgeToolDefinition {
  return {
    name: op.name,
    description: op.description,
    parameters: op.parameters as unknown as JsonSchemaNode,
    output: textOutput(),
    timeoutMs: 30_000,
    execute: async (args, exec) => {
      if (!enabledServers.has(serverName)) {
        throw new Error(`[forge_disabled] 连接器 ${serverName} 已停用或不存在（如需恢复请重新部署）`)
      }
      // ★ 统一执行内核：与页面按钮（`business/reflectCall` → `callReflectView`）读同一份
      //   `callForgeOp` 结果，只是这里走 `execForgeOp` 拿结构化状态码。
      //   以前直接 `return callForgeOp(...)`（一段拼好的文本），模型看不到 `status`，
      //   `row_not_found` 这类业务失败只能靠读中文正文猜 —— 与页面侧的判定口径分叉。
      const result = await execForgeOp({
        baseUrl,
        op: op.op,
        args: (args as Record<string, unknown>) ?? {},
        credRef,
        signal: exec?.signal,
      })
      return {
        ok: result.ok,
        status: result.status,
        capabilityId: op.capabilityId ?? '',
        text: result.text,
        ...(result.json === undefined ? {} : { json: result.json }),
        ...(result.error === undefined ? {} : { error: result.error }),
      }
    },
  }
}

function registerOpTools(dep: ForgeDeployment): void {
  const reg = toolRegistry
  if (reg === null) {
    log().warn('openapi-forge connector: 工具注册表未就绪，op 工具暂未注册（重启后会自动恢复）', {
      ...WHERE,
      fn: 'registerOpTools',
      serverName: dep.serverName,
    })
    return
  }
  // ★ 同一个 serverName 再次部署（改契约 → 重新生成 → 重新部署）之前必须先把上一批注销：
  //   工具名由契约派生，旧契约里的 `voucher_update` 在新契约里可能已不存在，或已换了
  //   baseUrl / credRef / risk。以前直接 `opDisposers.set(...)` 覆盖 —— 旧句柄从此无人回收，
  //   旧定义仍留在工具面里，模型可能调到一份**指向旧地址**的过期工具。
  const stale = opDisposers.get(dep.serverName)
  if (stale !== undefined) {
    for (const dispose of stale) {
      try {
        dispose()
      } catch {
        /* 注销句柄可能不存在；忽略 */
      }
    }
    opDisposers.delete(dep.serverName)
    enabledServers.delete(dep.serverName)
  }
  const disposers: Array<() => void> = []
  for (const op of dep.ops) {
    try {
      // 老清单（capabilityId 上线前落的盘）在注册时补算一次：物理名尾部就是 `_<kind>`，
      // 由名字反推资源段，比"重启即失效"强；补算不到就留空（审批侧会判"不认识"而不是错认）。
      if (typeof op.capabilityId !== 'string' || op.capabilityId === '') {
        op.capabilityId = capabilityIdFromToolName(dep.systemId, op.name) ?? undefined
      }
      // ★ op 工具也是「技能的工具」：与契约生产/连接器管理工具共用同一份 when 准入闸门，
      //   用户本轮没手动使用 openapi-forge 技能时一律不进 wire（含重启后恢复的部署实例）。
      const d = reg.register(buildOpTool(dep.serverName, dep.baseUrl, dep.credRef, op),
        opToolGate !== undefined ? { when: opToolGate } : {})
      if (typeof d === 'function') disposers.push(d as () => void)
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'registerOpTools' }, error, { tool: op.name })
    }
  }
  opDisposers.set(dep.serverName, disposers)
  enabledServers.add(dep.serverName)
}

// ── 部署 / 管理 ──────────────────────────────────────────────────────────────
export interface DeployLocalArgs {
  systemId: string
  name?: string
  baseUrlOverride?: string
  /** 系统行上的「系统地址」（站点地址，录制/认系统用）；只在契约里完全没有 API origin 时兜底。 */
  systemBaseUrl?: string
  credential?: Record<string, unknown>
  workspaceDir?: string
  /** 显式契约文件（设置页导入/提交后真正生效的那份）；给了就优先读它。 */
  specPath?: string
}

/** 部署一个本地连接器：契约 → ops → 落部署清单 + 注册 op 工具 + 落业务系统行。 */
export async function deployLocalConnector(args: DeployLocalArgs): Promise<{ ok: boolean; serverName?: string; toolCount?: number; baseUrl?: string; error?: string }> {
  const read = readSpec(args.workspaceDir ?? forgeWorkspace(), args.systemId, args.specPath)
  if ('error' in read) return { ok: false, error: read.error }

  const serverName = toServerName(args.systemId)

  const ops = compileOps(read.spec, serverName, args.systemId)
  if (ops.length === 0) {
    return { ok: false, error: `未能从契约推导出任何可调用 op（systemId=${args.systemId}）` }
  }

  // ★ 2026-11-17 用户口径：「系统地址」是**用户在浏览器打开的站点**（录制、认系统、取凭据用它），
  //   真正发请求的 API 常常在另一个端口（如站点 3000 / 接口 7011）。契约里每个 op 的
  //   `x-origin` 才是 API 的权威地址，所以这里把 API origin 排在系统地址**前面**：
  //   显式 override → 契约 op 的 origin → servers[0].url → 系统地址（最后兜底）。
  //   以前直接拿系统地址当 baseUrl → 全部打到前端页面上，回来一堆 404 HTML。
  const originFromOps = ops.find((o) => typeof o.op.baseUrl === 'string' && o.op.baseUrl !== '')?.op.baseUrl
  const baseUrl = args.baseUrlOverride?.trim() || originFromOps || read.baseUrl || args.systemBaseUrl?.trim() || ''
  if (!baseUrl) {
    return { ok: false, error: '无法确定业务系统 baseUrl：契约里没有 servers[0].url / op 的 origin，请在部署时传 baseUrlOverride' }
  }

  if (args.credential && typeof args.credential === 'object') {
    setForgeCredential(serverName, args.credential)
  }

  const dep: ForgeDeployment = { serverName, systemId: args.systemId, baseUrl, credRef: serverName, ops }
  writeDeployment(dep)
  registerOpTools(dep)

  const store = dbInstance !== null ? new BusinessSystemStore(dbInstance) : null
  if (store !== null) {
    try {
      // ★ 系统行是用户实体（系统接入页维护）：已有行时**保留** name/systemCode/modules/note，
      //   只把实例名 / 凭据引用切到连接器、状态置 enabled；没有行才用默认值兜底造一行。
      const prev = await store.getSystem(args.systemId)
      let prevModules: string[] = []
      if (prev !== null) {
        try {
          const parsed: unknown = JSON.parse(prev.modules)
          if (Array.isArray(parsed)) prevModules = parsed.filter((m): m is string => typeof m === 'string')
        } catch {
          /* modules 存坏 → 视为空 */
        }
      }
      await store.upsertSystem({
        id: args.systemId,
        name: prev?.name ?? args.name?.trim() ?? `OpenAPI:${args.systemId}`,
        systemCode: prev?.system_code ?? args.systemId,
        instanceName: serverName,
        modules: prevModules,
        note: prev?.note ?? '',
        // ★ 2026-11-17：系统行的「系统地址」只接受**站点地址**（systemBaseUrl），
        //   绝不把 API origin 写进去 —— 两者语义不同，写反了用户就再也找不到自己的系统。
        baseUrl: prev?.base_url ?? args.systemBaseUrl?.trim() ?? '',
        credentialRef: serverName,
        source: prev?.source ?? 'user',
        state: 'enabled',
      })
      // 已有行但地址为空 → 用站点地址回填，录制时才能按 origin 认到这个系统
      const siteUrl = args.systemBaseUrl?.trim() ?? ''
      if ((prev?.base_url ?? '') === '' && siteUrl !== '') await store.setBaseUrl(args.systemId, siteUrl)
      // 实例绑定（防御式）：dasep_connector_instance 若存在同名实例行（云端 / 手工建的 MCP 实例），
      // 补 system_id 关联列——本地 op 工具部署不造该表行，无行则本 UPDATE 为空操作。
      if (dbInstance !== null) {
        try {
          await dbInstance.exec(
            'UPDATE dasep_connector_instance SET system_id = ? WHERE server_name = ?',
            [args.systemId, serverName],
          )
        } catch {
          /* 列未迁移 / 表不存在 → 绑定失败不影响部署 */
        }
      }
    } catch (error) {
      // op 工具已注册、部署清单已落盘，仅系统行未落库：降级记日志，不阻断部署成功
      logCatch(log(), { ...WHERE, fn: 'deployLocalConnector' }, error, {
        note: 'upsertSystem 失败（op 工具已注册，系统行未落库）',
        systemId: args.systemId,
      })
    }
  }

  log().info(`本地连接器已部署：${serverName}（${ops.length} 个工具，baseUrl=${baseUrl}）`, {
    ...WHERE,
    fn: 'deployLocalConnector',
  })
  return { ok: true, serverName, toolCount: ops.length, baseUrl }
}

/** 更新某连接器的凭据。 */
export async function setLocalCredential(serverName: string, credential: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  if (!serverName || !/^[A-Za-z0-9_-]{1,32}$/.test(serverName)) {
    return { ok: false, error: 'serverName 非法（[A-Za-z0-9_-]{1,32}）' }
  }
  const dep = readDeployment(serverName)
  if (!dep) return { ok: false, error: `连接器不存在：${serverName}` }
  setForgeCredential(serverName, credential)
  dep.credRef = serverName
  writeDeployment(dep)
  return { ok: true }
}

/** 列出已部署的本地连接器。 */
export function listLocalConnectors(): Array<{ serverName: string; systemId: string; baseUrl: string; toolCount: number }> {
  return listDeployments().map((d) => ({
    serverName: d.serverName,
    systemId: d.systemId,
    baseUrl: d.baseUrl,
    toolCount: d.ops.length,
  }))
}

/** 移除一个本地连接器（逆部署：反注册 op 工具 + 删部署清单 + 删连接器凭据 + 系统行解绑）。 */
export async function removeLocalConnector(serverName: string): Promise<{ ok: boolean; removed?: boolean; error?: string }> {
  const dep = readDeployment(serverName)
  if (!dep) return { ok: true, removed: false }

  const disposers = opDisposers.get(serverName)
  if (disposers) {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* 注销句柄可能不存在；忽略 */
      }
    }
  }
  opDisposers.delete(serverName)
  enabledServers.delete(serverName)
  removeDeployment(serverName)
  deleteForgeCredential(serverName)

  // ★ 系统行是用户实体：**不删行**，只解绑（实例名 / 凭据引用清空、状态退回 configured）。
  //   仅当行的 credential_ref 确实指向本连接器才动（防误清用户后来手工改过的绑定）。
  const store = dbInstance !== null ? new BusinessSystemStore(dbInstance) : null
  if (store !== null) {
    try {
      await store.detachConnector(dep.systemId, serverName)
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'removeLocalConnector' }, error, { systemId: dep.systemId })
    }
  }

  log().info(`本地连接器已移除：${serverName}`, { ...WHERE, fn: 'removeLocalConnector' })
  return { ok: true, removed: true }
}

/** 启动时恢复已部署连接器的 op 工具（DSH 重启后无需重新部署）。 */
export function restoreForgeOpTools(): void {
  const deps = listDeployments()
  for (const dep of deps) {
    try {
      registerOpTools(dep)
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'restoreForgeOpTools' }, error, { serverName: dep.serverName })
    }
  }
  if (deps.length > 0) {
    log().info(`openapi-forge 已恢复 ${deps.length} 个已部署连接器的 op 工具`, {
      ...WHERE,
      fn: 'restoreForgeOpTools',
    })
  }
}

// ── 管理类工具定义（注册进 ctx.tools，与 openapi-forge 技能同 when 准入，由 register.ts 注册）──
const str = (description: string) => ({ type: 'string', description })
const obj = (description: string) => ({ type: 'object', additionalProperties: true, description })

export function forgeConnectorTools(): ForgeToolDefinition[] {
  const deployTool: ForgeToolDefinition = {
    name: 'openapi_deploy_local_connector',
    description:
      '把本地生成的 OpenAPI 契约接成「本地可用」：用 deriveFromOpenApiDocument 把契约编译成一组 HTTP 工具、直接注册进 DSH 工具面、把用户凭据加密入库（forge 保险库）、把业务系统行落 dasep_business_system。不依赖任何 SaaS / 子进程。',
    parameters: {
      type: 'object',
      properties: {
        systemId: str('系统标识（与生成契约时的 systemId 一致，见「设置 → 业务系统」里的编码）'),
        name: str('可选：连接器展示名 / 业务系统展示名'),
        baseUrlOverride: str('可选：业务系统 base URL（契约无 servers[0].url 时必填，例如 https://api.example.com）'),
        credential: {
          type: 'object',
          description: '可选：用户授权凭据。kind=bearer 传 {kind:"bearer",token:"..."}；kind=basic 传 {kind:"basic",username,password}；kind=apikey 传 {kind:"apikey",headerName,headerValue}',
          properties: { kind: { type: 'string', enum: ['bearer', 'basic', 'apikey', 'none'] } },
          additionalProperties: true,
        },
        workspaceDir: str('可选：工作区根目录（契约 openapi-forge/<systemId> 所在处，默认当前对话工作空间）'),
      },
      required: ['systemId'],
    },
    output: textOutput(),
    timeoutMs: 60_000,
    execute: async (a, exec) => {
      const args = a as DeployLocalArgs
      // 没显式给 workspaceDir 时按当前会话工作空间读契约（不是进程 cwd）
      return deployLocalConnector({ ...args, workspaceDir: args.workspaceDir ?? forgeWorkspace(exec) })
    },
  }

  const credTool: ForgeToolDefinition = {
    name: 'openapi_set_local_credential',
    description: '为已部署的本地连接器设置/更新用户授权凭据（密码或 Token）。凭据经 AES-256-GCM 信封加密入库（dasep-common/crypto + dasep-storage），调用工具时实时解密注入鉴权头。',
    parameters: {
      type: 'object',
      properties: {
        serverName: str('连接器 serverName（由 openapi_deploy_local_connector 返回）'),
        credential: {
          type: 'object',
          description: 'kind=bearer 传 {kind:"bearer",token}；kind=basic 传 {kind:"basic",username,password}；kind=apikey 传 {kind:"apikey",headerName,headerValue}',
          properties: { kind: { type: 'string', enum: ['bearer', 'basic', 'apikey', 'none'] } },
          additionalProperties: true,
        },
      },
      required: ['serverName', 'credential'],
    },
    output: textOutput(),
    timeoutMs: 30_000,
    execute: async (a) => {
      const args = a as { serverName: string; credential: Record<string, unknown> }
      return setLocalCredential(args.serverName, args.credential)
    },
  }

  const listTool: ForgeToolDefinition = {
    name: 'openapi_list_local_connectors',
    description: '列出本机已部署的 openapi-forge 本地连接器（serverName / 系统 / baseUrl / 工具数）。业务库未接入时明确报错，不返回空列表。',
    parameters: { type: 'object', properties: {} },
    output: textOutput(),
    timeoutMs: 30_000,
    execute: async () => {
      // 空数组会把「一个都没部署」和「根本读不到业务库」说成同一件事 —— 后者必须显式失败
      const db = getForgeDb()
      if (!db) return { ok: false, error: '业务库未接入：无法读取连接器清单（宿主未调用 setForgeDb）' }
      return { ok: true, connectors: listLocalConnectors() }
    },
  }

  const removeTool: ForgeToolDefinition = {
    name: 'openapi_remove_local_connector',
    description: '移除一个本地 openapi-forge 连接器（反注册其全部 HTTP 工具、删除部署清单与连接器凭据；业务系统行保留，只解绑实例与凭据引用）。',
    parameters: {
      type: 'object',
      properties: { serverName: str('要移除的连接器 serverName') },
      required: ['serverName'],
    },
    output: textOutput(),
    timeoutMs: 30_000,
    execute: async (a) => {
      const args = a as { serverName: string }
      return removeLocalConnector(args.serverName)
    },
  }

  return [deployTool, credTool, listTool, removeTool]
}
