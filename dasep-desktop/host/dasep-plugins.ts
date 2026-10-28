/**
 * dasep-plugins —— 插件管理桥（DSH 进程侧，cordis 插件）。
 *
 * ## 定位：DSH 插件安装/加载/启停/卸载的**管理面**（不自研插件运行时）
 *
 * 插件能力完全走 DSH 内置闭环：DSH 官方 `plugin-manager` 服务（@deepseek-ai/dsh-plugin-manager，
 * base bundle 装配，dasep profile 可用）负责全部执行——pnpm add → manifest（dependencies +
 * dsh.profile.bundles）变更 → 版本兼容校验 → patch 加载 → HMR 热重载。本桥只做 **RPC 透传**：
 *
 * 1. 挂 RPC channel `dasep-plugins`（webServer prefix + connection 鉴权，与 dasep-connector-market 同款）：
 *    listBundles / listPlugins / inspect / install / setBundleEnabled / setPluginEnabled /
 *    remove / registries / cancelInstall；
 * 2. `pluginManager` 走 `ctx.inject` 内层 fiber 订阅（**不写进顶层 inject**：cordis 的
 *    inject 只有 required 语义，缺服务会把整个 fiber 卡在 PENDING、channel 也挂不上）。
 *    服务就绪后接管；未就绪则方法抛 `[plugin_manager_unavailable]`，channel 照常挂载
 *    （fail-open，不阻断页面其余 tab）。
 *
 * 与官方「插件」页（DSH 侧栏 ui-plugin-manager）的关系：两者操作同一 profile manifest，
 * 本桥是 dasep 市场「插件」tab 的入口；官方页仍是另一入口，结果互通（DSH 闭环）。
 *
 * 事件（plugin-manager/install-log / install-state / changed）P0 不转发——installBundle
 * 本身 await 到 settle，ChangeResult.packageResult.output 即完整安装日志，前端一次展示。
 */
import { randomUUID } from 'node:crypto'
import { IncomingMessage, ServerResponse } from 'node:http'
import {
  getDefaultLogger,
  logCatch,
  type PluginBundleInfo,
  type PluginChangeResult,
  type PluginInfo,
  type PluginInstallCancellation,
  type PluginInstallOptions,
  type PluginInstallOutcome,
  type PluginInspectOptions,
  type PluginRegistries,
  type PluginSpecInspection,
} from '@dasep-ai/common'
export const name = 'dasep-plugins'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）—— 与 dasep-connector-market 同款。 */
export const inject = ['webServer', 'connection']

const WHERE = { file: 'dasep-desktop/host/dasep-plugins.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-plugins')

/** RPC channel（前端 createDshRpc().call('dasep-plugins/…')）。 */
const CHANNEL = 'dasep-plugins'

/** HTTP body 上限（spec 小报文，16MB 富余）。 */
const MAX_BODY = 16 * 1024 * 1024

/** 结构化错误（前端可按 code 区分展示）。 */
export class PluginsBridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'PluginsBridgeError'
  }
}

// ---------------------------------------------------------------------------
// RPC 信封（与 dasep-connector-market / dasep-prompt-market 同款）
// ---------------------------------------------------------------------------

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

function argOptionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'boolean') throw new Error(`${key} 必须是布尔值`)
  return v
}

// ---------------------------------------------------------------------------
// DSH pluginManager 的访问面（运行期判空，不 inject —— 缺服务时 fail-open）
// ---------------------------------------------------------------------------

/** DSH pluginManager 的最小方法面（TypertRemoteService；签名见 vendor boot/plugin-manager）。 */
interface PluginManagerLike {
  listBundles(): Promise<PluginBundleInfo[]>
  listPlugins(): Promise<PluginInfo[]>
  registries(): Promise<PluginRegistries>
  inspect(spec: string, options?: PluginInspectOptions): Promise<PluginSpecInspection>
  installBundle(spec: string, options?: { enabled?: boolean; requestId?: string; registry?: string | null }): Promise<PluginChangeResult>
  setBundleEnabled(name: string, enabled: boolean): Promise<PluginChangeResult>
  setPluginEnabled(id: string, enabled: boolean): Promise<PluginChangeResult>
  removeBundle(name: string): Promise<PluginChangeResult>
  cancelInstall(requestId: string): Promise<PluginInstallCancellation>
}

let pluginManager: PluginManagerLike | null = null

function requireManager(): PluginManagerLike {
  if (pluginManager === null) {
    throw new PluginsBridgeError('plugin_manager_unavailable', 'DSH 插件管理服务未就绪（profile 可能缺少 @deepseek-ai/dsh-base）')
  }
  return pluginManager
}

// ---------------------------------------------------------------------------
// RPC 方法（透传 DSH pluginManager —— 安装/加载/启停/卸载全走 DSH 闭环）
// ---------------------------------------------------------------------------

/** 校验安装 spec：拒绝空串与以 - 开头的（防把选项当包名传给 pnpm）。 */
function assertSpec(value: string): string {
  const v = value.trim()
  if (v === '') throw new PluginsBridgeError('invalid-spec', '安装 spec 不能为空')
  if (v.startsWith('-')) throw new PluginsBridgeError('invalid-spec', `安装 spec 不能以 - 开头：${v}`)
  return v
}

/** 是否显示 DSH 安装自带的内置 bundle（installed=false）。默认隐藏；设 DASEP_SHOW_BUILTIN_PLUGINS=1 才全量。 */
function showBuiltinPlugins(): boolean {
  const v = process.env.DASEP_SHOW_BUILTIN_PLUGINS
  return v === '1' || v === 'true' || v === 'yes'
}

async function listBundles(): Promise<PluginBundleInfo[]> {
  const all = await requireManager().listBundles()
  // 默认只回「用户自己安装」的 bundle（installed=true）；DSH 安装包自带的内置 bundle
  // （installed=false，如 @deepseek-ai/dsh-base 等）默认隐藏，避免插件市场被一堆核心包淹没。
  // 设 DASEP_SHOW_BUILTIN_PLUGINS=1 可显示全部（调试/启用内置可选包用）。
  if (showBuiltinPlugins()) return all
  return all.filter((b) => b.installed)
}

async function listPlugins(): Promise<PluginInfo[]> {
  return await requireManager().listPlugins()
}

async function registries(): Promise<PluginRegistries> {
  return await requireManager().registries()
}

async function inspect(args: Record<string, unknown>): Promise<PluginSpecInspection> {
  const spec = assertSpec(argString(args, 'spec'))
  const options: PluginInspectOptions | undefined = argOptionalString(args, 'registry') === undefined ? undefined : { registry: argOptionalString(args, 'registry') }
  return await requireManager().inspect(spec, options)
}

async function install(args: Record<string, unknown>): Promise<PluginInstallOutcome> {
  const spec = assertSpec(argString(args, 'spec'))
  const options: PluginInstallOptions | undefined =
    argOptionalBoolean(args, 'enabled') === undefined && argOptionalString(args, 'registry') === undefined
      ? undefined
      : {
          ...(argOptionalBoolean(args, 'enabled') === undefined ? {} : { enabled: argOptionalBoolean(args, 'enabled') }),
          ...(argOptionalString(args, 'registry') === undefined ? {} : { registry: argOptionalString(args, 'registry') }),
        }
  const requestId = randomUUID()
  const result = await requireManager().installBundle(spec, { ...options, requestId })
  return { requestId, result }
}

async function setBundleEnabled(args: Record<string, unknown>): Promise<PluginChangeResult> {
  const name = argString(args, 'name').trim()
  if (name === '') throw new PluginsBridgeError('invalid-name', 'bundle 名不能为空')
  const enabled = argOptionalBoolean(args, 'enabled') ?? true
  return await requireManager().setBundleEnabled(name, enabled)
}

async function setPluginEnabled(args: Record<string, unknown>): Promise<PluginChangeResult> {
  const id = argString(args, 'id').trim()
  if (id === '') throw new PluginsBridgeError('invalid-name', '插件 entryId 不能为空')
  const enabled = argOptionalBoolean(args, 'enabled') ?? true
  return await requireManager().setPluginEnabled(id, enabled)
}

async function remove(args: Record<string, unknown>): Promise<PluginChangeResult> {
  const name = argString(args, 'name').trim()
  if (name === '') throw new PluginsBridgeError('invalid-name', 'bundle 名不能为空')
  return await requireManager().removeBundle(name)
}

async function cancelInstall(args: Record<string, unknown>): Promise<PluginInstallCancellation> {
  const requestId = argString(args, 'requestId').trim()
  return await requireManager().cancelInstall(requestId)
}

async function dispatch(envelope: RequestEnvelope): Promise<unknown> {
  const key = envelope.method.startsWith(`${CHANNEL}/`) ? envelope.method.slice(`${CHANNEL}/`.length) : envelope.method
  switch (key) {
    case 'listBundles':
      return await listBundles()
    case 'listPlugins':
      return await listPlugins()
    case 'registries':
      return await registries()
    case 'inspect':
      return await inspect(envelope.args)
    case 'install':
      return await install(envelope.args)
    case 'setBundleEnabled':
      return await setBundleEnabled(envelope.args)
    case 'setPluginEnabled':
      return await setPluginEnabled(envelope.args)
    case 'remove':
      return await remove(envelope.args)
    case 'cancelInstall':
      return await cancelInstall(envelope.args)
    default:
      throw new Error(`未知方法：${CHANNEL}/${key}`)
  }
}

// ---------------------------------------------------------------------------
// 插件装配
// ---------------------------------------------------------------------------

/** cordis `ctx.inject(deps, cb)` 的宽松签名（不 import DSH 类型，避免类型面错位）。 */
type InjectFn = (deps: readonly string[], callback: (child: unknown) => void) => unknown

/**
 * 订阅可选的 `pluginManager` 服务。
 *
 * 为什么不放进 `export const inject`：cordis 的 inject 只有 required 语义，
 * 服务不可用时 fiber 停在 PENDING，**连 channel 都挂不上**（前端拿 404）。
 * 内层 fiber 只在服务就绪时执行回调，缺服务则静默不执行，channel 保持可用。
 */
function subscribePluginManager(ctx: unknown): void {
  const injectFn = (ctx as { inject?: InjectFn }).inject
  if (typeof injectFn !== 'function') {
    log().warn('ctx.inject 不可用，pluginManager 保持未就绪（RPC 将返回 plugin_manager_unavailable）', {
      where: `${WHERE.file}#apply`,
    })
    return
  }
  try {
    void injectFn.call(ctx, ['pluginManager'], (child: unknown) => {
      const manager = (child as { pluginManager?: PluginManagerLike }).pluginManager ?? null
      pluginManager = manager
      log().info(
        manager === null
          ? 'pluginManager 服务缺失，插件管理 RPC 保持 fail-open'
          : 'pluginManager 服务已就绪，插件管理 RPC 可用',
        { where: `${WHERE.file}#subscribePluginManager`, channel: CHANNEL },
      )
    })
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'subscribePluginManager' }, error, { channel: CHANNEL })
  }
}

/** 装配：先挂 RPC（不依赖 pluginManager）→ 再订阅可选 pluginManager。 */
export async function apply(ctx: unknown): Promise<void> {
  const c = ctx as {
    pluginManager?: PluginManagerLike
    webServer?: {
      register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
    }
    connection?: { requestRejection(request: unknown): 401 | 403 | undefined }
  }
  try {
    const webServer = c.webServer
    const connection = c.connection
    if (webServer === undefined) {
      log().warn('webServer 不可用，插件管理 RPC 未挂载（不影响 DSH 其他能力）', { where: `${WHERE.file}#apply` })
      return
    }
    // pluginManager 是**可选**服务：不写进顶层 `export const inject`。
    // cordis 的 inject 只有 required 语义——缺服务会让整个 fiber 停在 PENDING，
    // 连 webServer 路由都挂不上（前端直吃 404）。这里用 ctx.inject 开内层 fiber：
    // 服务就绪时赋值；未就绪则保持 null，各 RPC 由 requireManager() 抛
    // plugin_manager_unavailable（fail-open，不阻断页面其余 tab）。
    subscribePluginManager(ctx)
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
          const code = error instanceof PluginsBridgeError ? error.code : 'rpc'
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
    log().info(`插件管理 RPC 已挂载：channel=${CHANNEL}（pluginManager 由内层 fiber 订阅，就绪后自动接管）`, { where: `${WHERE.file}#apply` })
  } catch (error) {
    logCatch(log(), WHERE, error, { channel: CHANNEL })
  }
}
