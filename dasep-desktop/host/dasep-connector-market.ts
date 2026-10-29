/**
 * dasep-connector-market —— 连接器管理桥（DSH 进程侧，cordis 插件）。
 *
 * ## 定位：DSH MCP 服务器配置的可视化管理（不自研连接器运行时）
 *
 * 连接器 = 用户客户端直接连接三方（MCP server）。DSH 原生 `@deepseek-ai/dsh-mcp-client`
 * 负责全部运行时（连接 / 发现 / 工具注册 `mcp__server__tool` / 权限检查 / 自动重连），
 * 本桥只做**管理面**：
 *
 * 1. 打开**应用业务库**（`~/.dasep/storage/dasep.db`，与 dasep_skill / dasep_prompt 同库），
 *    建 `dasep_connector_profile`（类型目录，预置 seed）+ `dasep_connector_instance`
 *    （用户实例）两张表；
 * 2. 挂 RPC channel `dasep-connectors`：listProfiles / listInstances / create / remove /
 *    setState —— 前端市场页「连接器」tab 数据源；
 * 3. **patch 同步**：enabled 实例 → 生成 `@deepseek-ai/dsh-mcp-client` 配置条目写入
 *    profile 的 `cordis.patch.yml`（`~/.dasep/dsh/profiles/dasep/`）→ DSH 对该文件
 *    HMR 热重载 → 工具注册即时生效；disabled / 删除实例 → 摘除对应条目。
 *
 * ## 权限分层（架构预留，本期不实现）
 *
 * - 本地版：enabled 直接生成配置生效，不校验；
 * - SaaS 版：host 侧在 MCP 工具调用瀑布加拦截层，权限策略由**远端商户配置**拉取；
 *   `permission_policy` 字段本期留空（创建 / update 接受传入，仅存储）。
 *
 * ## 与 dev-all 的协调
 *
 * dev-all 每次 `--ensure-dsh-env` 会重写 cordis.patch.yml，但保留**非托管顶层行**
 * （`readUnmanagedRows`，与 settings 模型档案同机制）——本桥管理的块以
 * `- id: connector-mcp-<serverName>` 开头，dev-all 重写时原样保留；本桥再次同步时
 * 按该 id 前缀识别并增删改。mcp-client 需在 active-packages（config/dsh-web-pkgs.json），
 * 否则 include 行 import 失败 → 控制器不激活。
 *
 * ⚠️ 装配：必须与 DSH 同进程（webServer / connection），挂法与 dasep-meta 同款。
 */
import { mkdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { IncomingMessage, ServerResponse } from 'node:http'
import {
  getDbRoot,
  getDefaultLogger,
  logCatch,
  type ConnectorInstance,
  type ConnectorInstanceConfig,
  type ConnectorProfile,
  type ConnectorScope,
  type ConnectorState,
  type ConnectorTransport,
  type IAppDb,
  type IConnectorStore,
} from '@dasep-ai/common'
import { createAppDbAt, ensureConnectorSchema, createConnectorStore } from '@dasep-ai/storage'
import { resolveProfilePatchPath, syncMcpPatchFile } from '../src/lib/connector-patch.ts'
import { submitForReview } from './asset-auth-store.ts'
import { MOCK_APPROVAL_EXEMPT } from '../data/asset-auth.mock.ts'
export const name = 'dasep-connector-market'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）—— 与 dasep-meta 同款。 */
export const inject = ['webServer', 'connection']

const WHERE = { file: 'dasep-desktop/host/dasep-connector-market.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-connector-market')

/** RPC channel（前端 createDshRpc().call('dasep-connectors/…')）。 */
const CHANNEL = 'dasep-connectors'

/** HTTP body 上限（连接器配置小报文，16MB 富余）。 */
const MAX_BODY = 16 * 1024 * 1024

/** MCP serverName 规则（DSH namespace：`[A-Za-z0-9_-]{1,32}`）。 */
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/

/** 结构化错误（前端可按 code 区分展示）。 */
export class ConnectorStoreError extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message)
        this.name = 'ConnectorStoreError'
    }
}

// ---------------------------------------------------------------------------
// 预置 profile 种子（sqlite）
// ---------------------------------------------------------------------------

/**
 * 预置连接器：记忆测试（MCP Reference Memory，官方 servers 仓库）。
 * - stdio 零外部依赖（无需 LLM / embedding / 云端 / 密钥），本地 JSONL 存储；
 * - 工具齐全（create_entities / search_nodes / open_nodes 等），可完整测通
 *   「连接 → 发现工具 → 模型写入 → 召回」闭环；
 * - 前置条件：`npm install --global @modelcontextprotocol/server-memory`（P0 文档告知）。
 */
const SEED_PROFILES: ReadonlyArray<UpsertProfileSeed> = [
    {
        code: 'mcp-memory',
        name: '记忆测试',
        description: 'MCP Reference Memory（官方 servers）——本地知识图谱记忆，stdio 零外部依赖，可完整测通连接 → 工具 → 写入 → 召回。',
        transport: 'stdio',
        configTemplate: [
            { key: 'serverName', label: '连接器名（MCP namespace）', type: 'text', placeholder: 'mcp-memory', required: true },
            { key: 'command', label: '本地命令', type: 'text', placeholder: 'mcp-server-memory', required: true },
            { key: 'env', label: '环境变量（JSON，可选）', type: 'textarea', placeholder: '{"MEMORY_FILE_PATH":"…"}', required: false },
        ],
        command: 'mcp-server-memory',
        args: [],
        env: {},
        icon: 'plug',
        version: '1.0.0',
        source: 'bundled',
        risk: 'low',
    },
    {
        // 自定义连接器：「＋ 新加 → 连接器」创建的实例统一挂本 profile（宿主校验 profileCode 必须存在）。
        code: 'custom',
        name: '自定义连接器',
        description: '自定义 MCP 连接器——自行填写服务器名称、传输类型与连接配置（字段或 JSON 两种方式），仅在本机使用；其实例聚合展示在本卡片详情中。',
        transport: 'stdio',
        configTemplate: [],
        icon: 'plug',
        version: '1.0.0',
        source: 'user',
        risk: 'low',
    },
]

interface UpsertProfileSeed {
    code: string
    name: string
    description: string
    transport: ConnectorTransport
    configTemplate: ConnectorProfile['configTemplate']
    command?: string
    args?: string[]
    env?: Record<string, string>
    icon?: string
    version?: string
    source?: ConnectorProfile['source']
    risk?: ConnectorProfile['risk']
}

/** 幂等播种预置 profile（已存在跳过）；返回播种条数。 */
async function seedProfiles(store: IConnectorStore): Promise<number> {
    let seeded = 0
    for (const seed of SEED_PROFILES) {
        const existing = await store.getProfile(seed.code)
        if (existing !== undefined) continue
        await store.upsertProfile(seed)
        seeded += 1
    }
    return seeded
}

// ---------------------------------------------------------------------------
// cordis.patch.yml 同步（DSH MCP 配置条目）—— 纯逻辑在 src/lib/connector-patch.ts
// ---------------------------------------------------------------------------

/**
 * 把 enabled 实例同步成 cordis.patch.yml 的 mcp 条目：
 * - patch 不存在（尚未跑 dev:all 生成 profile）→ 跳过并返回 false；
 * - 存在 → 移除全部 `connector-mcp-` 块，追加当前 enabled 条目，原样写回（触发 HMR）。
 * 非本桥管理的顶层行（settings 模型档案等）原样保留。
 */
async function syncMcpPatch(enabled: readonly ConnectorInstance[]): Promise<boolean> {
    const patchPath = resolveProfilePatchPath()
    const synced = syncMcpPatchFile(enabled)
    if (!synced) {
        log().warn('profile cordis.patch.yml 尚不存在，跳过连接器配置同步（请先运行 pnpm dev:all / node scripts/dev-all.js --ensure-dsh-env）', { where: `${WHERE.file}#syncMcpPatch` })
    } else {
        log().info(`连接器配置已同步：${enabled.length} 个 enabled 实例写入 ${patchPath}（DSH HMR 生效）`)
    }
    return synced
}

// ---------------------------------------------------------------------------
// 路径解析 / RPC 信封（与 dasep-prompt-market 同款）
// ---------------------------------------------------------------------------

function resolveDbPath(): string {
    return join(getDbRoot(), 'dasep.db')
}

interface RequestEnvelope {
    type: 'client-request'
    rpcId: string
    method: string
    args: Record<string, unknown>
}

interface ResponseEnvelope {
    type: 'server-response'
    rpcId: string
    result: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }
}

function readBody(req: IncomingMessage): Promise<string | null> {
    return new Promise((resolvePromise) => {
        let size = 0
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_BODY) {
                req.destroy()
                resolvePromise(null)
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')))
        req.on('error', () => resolvePromise(null))
    })
}

function parseEnvelope(raw: string): RequestEnvelope | null {
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        return null
    }
    if (parsed === null || typeof parsed !== 'object') return null
    const m = parsed as Record<string, unknown>
    if (m.type !== 'client-request' || typeof m.method !== 'string' || typeof m.rpcId !== 'string') return null
    const payload = m.payload === null || typeof m.payload !== 'object' ? {} : (m.payload as Record<string, unknown>)
    return {
        type: 'client-request',
        rpcId: m.rpcId,
        method: m.method,
        args: payload.args === null || typeof payload.args !== 'object' ? {} : (payload.args as Record<string, unknown>),
    }
}

function argString(args: Record<string, unknown>, key: string): string {
    const v = args[key]
    if (typeof v !== 'string') throw new Error(`${key} 必须是字符串`)
    return v
}

function argOptionalString(args: Record<string, unknown>, key: string): string | undefined {
    const v = args[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string') throw new Error(`${key} 必须是字符串`)
    return v
}

function argOptionalJson(args: Record<string, unknown>, key: string): string | undefined {
    const v = args[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string') throw new Error(`${key} 必须是 JSON 字符串`)
    return v
}

function argOptionalObject(args: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
    const v = args[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'object' || Array.isArray(v)) throw new Error(`${key} 必须是对象`)
    return v as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// 模块级 DAO 单例（连接由 IAppDb 维持）
// ---------------------------------------------------------------------------

let connectorStore: IConnectorStore | null = null

/** 取连接器管理 DAO（未初始化返回 null —— 调用方惰性处理，不抛）。 */
export function getConnectorStore(): IConnectorStore | null {
    return connectorStore
}

// ---------------------------------------------------------------------------
// RPC 方法
// ---------------------------------------------------------------------------

/** 校验 serverName（MCP namespace 规则）。 */
function assertServerName(value: string): string {
    const v = value.trim()
    if (!SERVER_NAME_RE.test(v)) {
        throw new ConnectorStoreError('invalid-server-name', `连接器名必须为 [A-Za-z0-9_-]{1,32}（DSH MCP namespace）：${v}`)
    }
    return v
}

/** 创建实例：profile 存在校验 + serverName 唯一 + 配置落库 + 若 enabled 同步 patch。 */
async function createInstance(args: Record<string, unknown>): Promise<ConnectorInstance> {
    const store = connectorStore
    if (store === null) throw new Error('[store_unavailable] 连接器存储未就绪')

    const serverName = assertServerName(argString(args, 'serverName'))
    const profileCode = argString(args, 'profileCode').trim()
    const name = argString(args, 'name').trim()
    const transportRaw = argString(args, 'transport').trim()
    if (!(['stdio', 'streamable-http'] as ConnectorTransport[]).includes(transportRaw as ConnectorTransport)) {
        throw new ConnectorStoreError('invalid-transport', `传输方式非法：${transportRaw}`)
    }
    const transport = transportRaw as ConnectorTransport
    if (name === '') throw new ConnectorStoreError('missing-fields', '「名称」不能为空')

    const profile = await store.getProfile(profileCode)
    if (profile === undefined) {
        throw new ConnectorStoreError('profile-not-found', `连接器类型不存在：${profileCode}`)
    }

    const existing = await store.getInstance(serverName)
    if (existing !== undefined) {
        throw new ConnectorStoreError('duplicate-server-name', `连接器名 ${serverName} 已存在`)
    }

    // 配置：stdio{command,args,env} / http{url,headers}；凭据 secret 字段暂存 config 内（vault 后置）
    const configArg = argOptionalObject(args, 'config') ?? {}
    const config: ConnectorInstanceConfig = transport === 'stdio'
        ? {
              command: typeof configArg.command === 'string' ? configArg.command : profile.command ?? '',
              args: Array.isArray(configArg.args) ? (configArg.args as string[]) : (profile.args ?? []),
              env: typeof configArg.env === 'object' && configArg.env !== null ? (configArg.env as Record<string, string>) : (profile.env ?? {}),
          }
        : {
              url: typeof configArg.url === 'string' && configArg.url !== '' ? configArg.url : profile.url ?? '',
              headers: typeof configArg.headers === 'object' && configArg.headers !== null ? (configArg.headers as Record<string, string>) : (profile.headers ?? {}),
          }
    if (transport === 'stdio' && (config.command === undefined || config.command === '')) {
        throw new ConnectorStoreError('missing-fields', 'stdio 连接器需要本地命令（command）')
    }
    if (transport === 'streamable-http' && (config.url === undefined || config.url === '')) {
        throw new ConnectorStoreError('missing-fields', 'HTTP 连接器需要端点 URL')
    }

    const scope = argOptionalString(args, 'scope')
    if (scope !== undefined && !(['user', 'project', 'merchant'] as ConnectorScope[]).includes(scope as ConnectorScope)) {
        throw new ConnectorStoreError('invalid-scope', `scope 非法：${scope}`)
    }
    const stateRaw = argOptionalString(args, 'state') ?? 'created'
    if (!(['created', 'enabled', 'disabled', 'failed'] as ConnectorState[]).includes(stateRaw as ConnectorState)) {
        throw new ConnectorStoreError('invalid-state', `state 非法：${stateRaw}`)
    }
    const state = stateRaw as ConnectorState

    const inst = await store.createInstance({
        serverName,
        profileCode,
        name,
        transport,
        config,
        credentialRef: argOptionalString(args, 'credentialRef') ?? '',
        permissionPolicy: argOptionalJson(args, 'permissionPolicy') ?? '',
        state,
        source: 'user',
        scope: (scope as ConnectorScope | undefined) ?? 'user',
        risk: profile.risk,
        installedBy: argOptionalString(args, 'installedBy'),
    })

    // enabled 实例立即同步 DSH 配置（HMR 生效）
    await syncMcpPatch((await store.listInstances()).filter((i) => i.state === 'enabled'))
    log().info(`连接器实例已创建：${serverName}（${profile.name}，state=${state}）`)
    // 企业态需审：mock 闸门开 + 用户级 connector 不豁免 + 用户自建 → 自动建 pending 单。
    // 单机态或免审用户 → 直接可用，不建单。
    if (
        process.env.DASEP_ASSET_AUTH_MOCK === '1' &&
        (MOCK_APPROVAL_EXEMPT.connectorsApprovalExempt as boolean) === false &&
        inst.source === 'user'
    ) {
        const view = submitForReview('connector', serverName)
        log().info(`连接器已提交审核：${serverName}（状态=${view.state}）`)
    }
    return inst
}

/** 更新实例状态（created/enabled/disabled/failed）：切换 enabled 时同步 patch。 */
async function setInstanceState(args: Record<string, unknown>): Promise<ConnectorInstance | undefined> {
    const store = connectorStore
    if (store === null) throw new Error('[store_unavailable] 连接器存储未就绪')
    const serverName = argString(args, 'serverName').trim()
    const stateRaw = argString(args, 'state').trim()
    if (!(['created', 'enabled', 'disabled', 'failed'] as ConnectorState[]).includes(stateRaw as ConnectorState)) {
        throw new ConnectorStoreError('invalid-state', `state 非法：${stateRaw}`)
    }
    const next = await store.updateInstance(serverName, { state: stateRaw as ConnectorState })
    if (next === undefined) throw new ConnectorStoreError('not-found', `连接器实例不存在：${serverName}`)
    await syncMcpPatch((await store.listInstances()).filter((i) => i.state === 'enabled'))
    return next
}

/**
 * 测试连通性（dasep-connectors/test）：仅探测，不入库、不生成 patch。
 * - streamable-http：GET 请求端点，2xx/3xx 视为成功（4xx/5xx 带状态码返回）；
 * - stdio：拉起命令（合并环境变量），5s 内仍存活 ⇒ 视为服务已启动（成功），立即 SIGTERM；
 *   进程立刻退出 ⇒ 取退出码 + stderr 提示；命令不存在（ENOENT）⇒ 明确失败。
 * 本探测是「best-effort」：stdio 只验证进程可启动，不做完整 MCP 握手（握手开销大、易误判）。
 */
async function testConnection(args: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
    const transportRaw = argString(args, 'transport').trim()
    if (!(['stdio', 'streamable-http'] as ConnectorTransport[]).includes(transportRaw as ConnectorTransport)) {
        return { ok: false, message: `传输方式非法：${transportRaw}` }
    }
    const transport = transportRaw as ConnectorTransport
    const configArg = argOptionalObject(args, 'config') ?? {}

    if (transport === 'streamable-http') {
        const url = typeof configArg.url === 'string' ? configArg.url.trim() : ''
        if (url === '') return { ok: false, message: 'HTTP 连接器需要端点 URL' }
        const headers = typeof configArg.headers === 'object' && configArg.headers !== null ? (configArg.headers as Record<string, string>) : {}
        try {
            const ctrl = new AbortController()
            const timer = setTimeout(() => ctrl.abort(), 8000)
            const resp = await fetch(url, { method: 'GET', signal: ctrl.signal, headers })
            clearTimeout(timer)
            return { ok: resp.status < 500, message: `连接成功（HTTP ${resp.status}）` }
        } catch (e) {
            return { ok: false, message: `连接失败：${e instanceof Error ? e.message : String(e)}` }
        }
    }

    // stdio：拉起命令探测
    const command = typeof configArg.command === 'string' ? configArg.command.trim() : ''
    if (command === '') return { ok: false, message: 'stdio 连接器需要本地命令（command）' }
    const spawnArgs = Array.isArray(configArg.args) ? (configArg.args as string[]) : []
    const env = typeof configArg.env === 'object' && configArg.env !== null ? (configArg.env as Record<string, string>) : {}
    return await new Promise<{ ok: boolean; message: string }>((resolve) => {
        let settled = false
        let stderr = ''
        const done = (r: { ok: boolean; message: string }) => {
            if (!settled) {
                settled = true
                resolve(r)
            }
        }
        const child = spawn(command, spawnArgs, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
        child.stderr?.on('data', (d) => { stderr += String(d) })
        child.on('error', (err) => done({ ok: false, message: `无法启动命令：${err.message}` }))
        child.on('exit', (code, signal) => {
            if (code === 0) done({ ok: true, message: '命令可正常启动' })
            else done({ ok: false, message: `命令退出（code=${code ?? 'null'}${signal ? ', signal=' + signal : ''}）${stderr ? '：' + stderr.slice(0, 200) : ''}` })
        })
        // 5s 内仍存活 ⇒ 视为 MCP server 已启动（常驻进程），判成功并回收
        setTimeout(() => {
            child.kill('SIGTERM')
            done({ ok: true, message: '连接成功（服务进程已启动并保持运行）' })
        }, 5000)
    })
}

/** 更新实例配置（dasep-connectors/update）：改 name/transport/config，重同步 patch（enabled 才生效）。 */
async function updateInstance(args: Record<string, unknown>): Promise<ConnectorInstance> {
    const store = connectorStore
    if (store === null) throw new Error('[store_unavailable] 连接器存储未就绪')

    const serverName = argString(args, 'serverName').trim()
    const existing = await store.getInstance(serverName)
    if (existing === undefined) throw new ConnectorStoreError('not-found', `连接器实例不存在：${serverName}`)
    const profile = await store.getProfile(existing.profileCode)
    if (profile === undefined) throw new ConnectorStoreError('profile-not-found', `连接器类型不存在：${existing.profileCode}`)

    const name = argOptionalString(args, 'name')?.trim() || existing.name
    const transportRaw = argString(args, 'transport').trim()
    if (!(['stdio', 'streamable-http'] as ConnectorTransport[]).includes(transportRaw as ConnectorTransport)) {
        throw new ConnectorStoreError('invalid-transport', `传输方式非法：${transportRaw}`)
    }
    const transport = transportRaw as ConnectorTransport
    const configArg = argOptionalObject(args, 'config') ?? {}
    const config: ConnectorInstanceConfig = transport === 'stdio'
        ? {
              command: typeof configArg.command === 'string' ? configArg.command : profile.command ?? '',
              args: Array.isArray(configArg.args) ? (configArg.args as string[]) : (profile.args ?? []),
              env: typeof configArg.env === 'object' && configArg.env !== null ? (configArg.env as Record<string, string>) : (profile.env ?? {}),
          }
        : {
              url: typeof configArg.url === 'string' && configArg.url !== '' ? configArg.url : profile.url ?? '',
              headers: typeof configArg.headers === 'object' && configArg.headers !== null ? (configArg.headers as Record<string, string>) : (profile.headers ?? {}),
          }

    const next = await store.updateInstance(serverName, { name, transport, config })
    // updateInstance 可能返回 undefined（同名并发删除）—— 显式判空，否则类型与运行期都不安全。
    if (next === undefined) throw new ConnectorStoreError('not-found', `连接器实例不存在：${serverName}`)
    await syncMcpPatch((await store.listInstances()).filter((i) => i.state === 'enabled'))
    log().info(`连接器实例已更新：${serverName}`)
    return next
}

async function dispatch(envelope: RequestEnvelope): Promise<unknown> {
    const store = connectorStore
    if (store === null) throw new Error('[store_unavailable] 连接器存储未就绪')
    const key = envelope.method.startsWith(`${CHANNEL}/`) ? envelope.method.slice(`${CHANNEL}/`.length) : envelope.method
    if (key === 'listProfiles') return await store.listProfiles()
    if (key === 'listInstances') return await store.listInstances()
    if (key === 'create') return await createInstance(envelope.args)
    if (key === 'update') return await updateInstance(envelope.args)
    if (key === 'test') return await testConnection(envelope.args)
    if (key === 'setState') return await setInstanceState(envelope.args)
    if (key === 'remove') {
        const serverName = argString(envelope.args, 'serverName')
        const removed = await store.removeInstance(serverName)
        await syncMcpPatch((await store.listInstances()).filter((i) => i.state === 'enabled'))
        return removed
    }
    throw new Error(`未知方法：${CHANNEL}/${key}`)
}

// ---------------------------------------------------------------------------
// 插件装配
// ---------------------------------------------------------------------------

/** 装配：开库 → 建表 + 播种 profile + DAO → 初始同步 → 挂 RPC。 */
export async function apply(ctx: unknown): Promise<void> {
    const c = ctx as {
        webServer?: {
            register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
        }
        connection?: { requestRejection(request: unknown): 401 | 403 | undefined }
    }
    try {
        const dbPath = resolveDbPath()
        mkdirSync(dirname(dbPath), { recursive: true })
        const db = createAppDbAt(dbPath)
        await db.open()
        const created = await ensureConnectorSchema(db)
        connectorStore = createConnectorStore(db)
        const seeded = await seedProfiles(connectorStore)
        // 初始同步：启动时把 DB 里 enabled 实例落进 patch（覆盖 dev-all 重写后丢条目的场景）
        const synced = await syncMcpPatch((await connectorStore.listInstances()).filter((i) => i.state === 'enabled'))
        log().info(`连接器存储就绪：${dbPath}（${created ? '已建表' : '表已存在'}；seed 预置 ${seeded} 个；patch 同步 ${synced ? '完成' : '跳过（profile 未生成）'}；channel=${CHANNEL}）`)

        const webServer = c.webServer
        const connection = c.connection
        if (webServer === undefined) {
            log().warn('webServer 不可用，连接器 RPC 未挂载（不影响 DSH 其他能力）', { where: `${WHERE.file}#apply` })
            return
        }
        webServer.register({
            kind: 'prefix',
            path: `/api/${CHANNEL}`,
            handler: async (req: unknown, res: unknown) => {
                const r = req as IncomingMessage
                const s = res as ServerResponse
                if (connection !== undefined) {
                    const rejected = connection.requestRejection(r)
                    if (rejected !== undefined) {
                        s.statusCode = rejected
                        s.end()
                        return
                    }
                }
                const raw = await readBody(r)
                if (raw === null) {
                    s.statusCode = 400
                    s.end()
                    return
                }
                const envelope = parseEnvelope(raw)
                if (envelope === null) {
                    s.statusCode = 400
                    s.end()
                    return
                }
                let result: ResponseEnvelope['result']
                try {
                    result = { ok: true, value: await dispatch(envelope) }
                } catch (error) {
                    const code = error instanceof ConnectorStoreError ? error.code : 'rpc'
                    result = {
                        ok: false,
                        error: {
                            code,
                            message: error instanceof Error ? error.message : String(error),
                            details: {},
                        },
                    }
                    logCatch(log(), { ...WHERE, fn: `apply.handler.${envelope.method}` }, error, {
                        channel: CHANNEL,
                        code,
                    })
                }
                const body = JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result } satisfies ResponseEnvelope)
                s.setHeader('Content-Type', 'application/json; charset=utf-8')
                s.end(body)
            },
        })
        log().debug('连接器管理 RPC 已挂载', { where: `${WHERE.file}#apply`, channel: CHANNEL })
    } catch (error) {
        logCatch(log(), WHERE, error, { channel: CHANNEL })
    }
}
