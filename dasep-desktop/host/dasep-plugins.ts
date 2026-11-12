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
 *    listBundles / listPlugins / clientBundles / inspect / install / setBundleEnabled /
 *    setPluginEnabled / remove / registries / cancelInstall；
 *    clientBundles 不经过 pluginManager，直接读 profile manifest（壳「插件配置」页数据源）；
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
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { IncomingMessage, ServerResponse, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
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

// ---------------------------------------------------------------------------
// npm 公共源故障兜底（2026-11-09）
// ---------------------------------------------------------------------------
// DSH plugin-manager 自带「多源依次尝试」，但默认 fallbackRegistries 只有 npmmirror；
// 当用户全局 .npmrc 也指向 npmmirror 时，候选列表去重后只剩这一个源，镜像站一挂
// （例如 500 ER_NO_SUCH_TABLE）就没有任何回退，pnpm add 必然失败。
// 这里只在两个公共源之间互切；私有源 / 用户显式指定的源一律不干预。

const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org/'
const NPMMIRROR_REGISTRY = 'https://registry.npmmirror.com/'

/** 只有 registry 形态的 spec 才需要探源；git / tarball / 本地路径不走 npm 源。 */
function registryPackageName(spec: string): string | null {
  const matched = /^(@[^/\s]+\/)?([a-z0-9._~-]+)(?:@[^\s@]+)?$/i.exec(spec.trim())
  if (matched === null) return null
  return `${matched[1] ?? ''}${matched[2]}`
}

function publicRegistryKind(url: string): 'official' | 'mirror' | null {
  try {
    const host = new URL(url).hostname.toLowerCase()
    if (host === 'registry.npmjs.org') return 'official'
    if (host === 'registry.npmmirror.com' || host === 'registry.npm.taobao.org') return 'mirror'
    return null
  } catch {
    return null
  }
}

/** 取一次包元数据：5xx / 超时 / 网络错误 = 源故障；4xx 是「源活着但没这个包」，不切源。 */
function probeRegistry(registryUrl: string, packageName: string, timeoutMs = 2500): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false
    const done = (healthy: boolean): void => {
      if (settled) return
      settled = true
      resolvePromise(healthy)
    }
    try {
      const base = registryUrl.endsWith('/') ? registryUrl : `${registryUrl}/`
      // scoped 包在元数据路径里写作 @scope%2fname
      const target = new URL(encodeURIComponent(packageName).replace('%40', '@'), base)
      const onResponse = (res: IncomingMessage): void => {
        res.resume()
        done((res.statusCode ?? 500) < 500)
      }
      const options = { method: 'GET', signal: AbortSignal.timeout(timeoutMs) }
      // 分开调用：http.request / https.request 的重载不能直接组成联合类型再调用
      const req = target.protocol === 'https:'
        ? httpsRequest(target, options, onResponse)
        : httpRequest(target, options, onResponse)
      req.on('error', () => done(false))
      req.end()
    } catch {
      done(false)
    }
  })
}

interface RegistryChoice {
  registry?: string
  /** 默认源是健康的公共源：若 pnpm 实际仍撞上源故障，换这个备用公共源重试一次。 */
  fallbackTo?: string
}

/**
 * 决定本次请求使用的源。探测只做一次轻量元数据请求（2.5s），
 * 拿不到配置 / 备用源也坏 / 非公共源时一律保持原行为，不给正常路径添乱。
 */
async function chooseRegistry(spec: string, requested?: string): Promise<RegistryChoice> {
  if (requested !== undefined && requested.trim() !== '') return { registry: requested }
  const name = registryPackageName(spec)
  if (name === null) return {}
  let current = ''
  try {
    const configured = await requireManager().registries()
    current = configured.resolved ?? configured.registry ?? ''
  } catch {
    return {}
  }
  const kind = publicRegistryKind(current)
  if (current === '' || kind === null) return {}
  const alternative = kind === 'official' ? NPMMIRROR_REGISTRY : OFFICIAL_NPM_REGISTRY
  if (await probeRegistry(current, name)) return { fallbackTo: alternative }
  if (!(await probeRegistry(alternative, name))) return {}
  log().info('默认 npm 源不可用，插件安装自动切换到备用公共源', {
    where: `${WHERE.file}#chooseRegistry`, from: current, to: alternative,
  })
  return { registry: alternative }
}

/** pnpm 输出里指向源侧故障的错误（与 vendor install-failure.ts 的 network 分类对齐）。 */
const REGISTRY_FAILURE_RE = /ERR_PNPM_FETCH_5\d\d|ERR_PNPM_FETCH_404|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_TIMEOUT|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|FETCH_ERROR/i

function isRegistryFailure(result: PluginChangeResult): boolean {
  if (result.error === undefined) return false
  const text = `${result.error.code} ${result.error.diagnostic ?? ''} ${result.packageResult?.output ?? ''}`
  return REGISTRY_FAILURE_RE.test(text)
}

async function inspect(args: Record<string, unknown>): Promise<PluginSpecInspection> {
  const spec = assertSpec(argString(args, 'spec'))
  const requested = argOptionalString(args, 'registry')
  const choice = await chooseRegistry(spec, requested)
  const options: PluginInspectOptions | undefined = choice.registry === undefined ? undefined : { registry: choice.registry }
  return await requireManager().inspect(spec, options)
}

// ---------------------------------------------------------------------------
// profile pnpm 布局自愈（DSH pluginManager 在 profile 目录直接 spawn `pnpm add`）
// ---------------------------------------------------------------------------

/** 与 scripts/dsh-profile-pnpm.mjs 的 DEFAULT_MAX_LENGTH 一致；老 profile 无配置文件时回落此值。 */
const FALLBACK_MAX_LENGTH = '60'

/** profile 目录：优先环境变量（dev-all 注入 DSH_HOME），回落默认安装位置。 */
function profileDir(): string {
  const home = process.env.DASEP_DSH_HOME?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dasep', 'dsh')
  return join(home, 'profiles', 'dasep')
}

/**
 * 比较 profile 配置与 .modules.yaml 实际值；一致返回 null。
 * pnpm 10+ 只认 pnpm-workspace.yaml 的 virtualStoreDirMaxLength（写 .npmrc 无效），
 * 故优先读它；装配层（dev-all / 未来安装器）负责写配置，这里只做运行时兜底。
 */
function profileLayoutMismatch(dir: string): string | null {
  try {
    const workspace = join(dir, 'pnpm-workspace.yaml')
    const npmrc = join(dir, '.npmrc')
    const fromWorkspace = existsSync(workspace)
      ? readFileSync(workspace, 'utf8').match(/^\s*virtualStoreDirMaxLength\s*:\s*(\d+)/m)?.[1]
      : undefined
    const fromNpmrc = existsSync(npmrc)
      ? readFileSync(npmrc, 'utf8').match(/^\s*virtual-store-dir-max-length\s*=\s*(\S+)/m)?.[1]
      : undefined
    const expected = fromWorkspace ?? fromNpmrc ?? FALLBACK_MAX_LENGTH
    const modules = join(dir, 'node_modules', '.modules.yaml')
    if (!existsSync(modules)) return 'node_modules 尚未创建'
    const actual = readFileSync(modules, 'utf8').match(/"?virtualStoreDirMaxLength"?\s*:\s*"?(\d+)"?/)?.[1] ?? null
    return actual === expected ? null : `virtualStoreDirMaxLength=${actual ?? '缺失'}，期望 ${expected}`
  } catch (error) {
    log().warn('读取 profile pnpm 布局失败，跳过安装前自愈', { where: `${WHERE.file}#profileLayoutMismatch`, error: String(error) })
    return null
  }
}

/**
 * 安装 / 重建 profile modules。
 * cwd = profileDir：pnpm 按该目录 package.json#packageManager 自动切到与 DSH 相同的版本。
 * 必须 `--no-frozen-lockfile` 且不能设 CI：CI=true 会启用 frozen-lockfile，profile 的
 * autoInstallPeers 与旧 lockfile 不一致时抛 ERR_PNPM_LOCKFILE_CONFIG_MISMATCH，
 * 而 pnpm 在抛错前已经清空了 node_modules（会把用户已装插件弄丢）。
 */
function rebuildProfileModules(dir: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const env = { ...process.env }
    delete env.CI
    const child = spawn('pnpm', ['install', '--no-frozen-lockfile', '--config.confirmModulesPurge=false'], {
      cwd: dir,
      env,
      shell: process.platform === 'win32',
      windowsHide: true,
      stdio: 'ignore',
    })
    child.on('error', rejectPromise)
    child.on('exit', (code) => {
      if (code === 0) resolvePromise()
      else rejectPromise(new Error(`pnpm install exit=${String(code)}`))
    })
  })
}

/**
 * 安装前兜底：即便用户没跑过新版装配（老 profile / 独立启动的 DSH），
 * 也不会把 ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF 原样抛给客户。
 * 布局一致时只读两个小文件，不 spawn、不写盘。
 */
async function ensureProfilePnpmLayout(): Promise<void> {
  const dir = profileDir()
  const reason = profileLayoutMismatch(dir)
  if (reason === null) return
  log().info('插件安装前检测到 profile pnpm 布局不一致，自动重建 node_modules', { where: `${WHERE.file}#ensureProfilePnpmLayout`, reason })
  try {
    await rebuildProfileModules(dir)
  } catch (error) {
    throw new PluginsBridgeError('profile-layout-rebuild-failed',
      `插件运行环境自动修复失败（${error instanceof Error ? error.message : String(error)}），请重启 dasep 后重试`)
  }
  const still = profileLayoutMismatch(dir)
  if (still !== null) {
    throw new PluginsBridgeError('profile-layout-rebuild-failed', `插件运行环境重建后仍不一致：${still}，请重启 dasep 后重试`)
  }
}

async function install(args: Record<string, unknown>): Promise<PluginInstallOutcome> {
  const spec = assertSpec(argString(args, 'spec'))
  const enabled = argOptionalBoolean(args, 'enabled')
  const requested = argOptionalString(args, 'registry')
  const choice = await chooseRegistry(spec, requested)
  const effectiveRegistry = choice.registry ?? requested
  const options: PluginInstallOptions = {
    ...(enabled === undefined ? {} : { enabled }),
    ...(effectiveRegistry === undefined ? {} : { registry: effectiveRegistry }),
  }
  await ensureProfilePnpmLayout()
  let requestId = randomUUID()
  let result = await requireManager().installBundle(spec, { ...options, requestId })
  // 探测没预判到、但 pnpm 实际撞上源故障：换备用公共源重试一次。
  // vendor 的候选列表在这种配置下只有一个源，自己不会回退；重试结论写进 warnings 供前端展示。
  if (choice.fallbackTo !== undefined && choice.registry === undefined && isRegistryFailure(result)) {
    requestId = randomUUID()
    const retried = await requireManager().installBundle(spec, {
      ...options, registry: choice.fallbackTo, requestId,
    })
    result = {
      ...retried,
      warnings: [
        ...(retried.warnings ?? []),
        retried.error === undefined
          ? '默认 npm 源不可用，已自动切换到备用公共源重试成功'
          : '默认 npm 源不可用，已用备用公共源重试；仍失败，详见下方日志',
      ],
    }
  }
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

// ---------------------------------------------------------------------------
// 插件客户端半身（dsh.client / settings.section）—— 壳「插件配置」页的数据源
// ---------------------------------------------------------------------------
// DSH 官方 web shell 用 window.__ModuleLoader__ 装配各包的 client.js，插件在其中通过
// ctx.slots.inject('settings.section', …) 贡献自己的设置页。dasep 壳替换了官方 web UI，
// 这些浏览器半身没有宿主可挂 —— 由本桥把「当前已安装且启用」的 bundle 源码读出，
// 壳侧用最小兼容层执行并投影成二级 tab。
//
// 唯一真源 = profile manifest 的 dsh.profile.bundles ∩ dependencies：
//   · 新装插件写入这两处 → 下次打开设置页自动出现；
//   · 卸载 / 停用后不再写入（或目录被 pnpm 移除）→ 自动消失，无需壳侧维护清单。
// 不读 DSH 内部 clientModules graph（需要 rev 签名 URL，且生产 index 已被壳替换）。

/** 与壳侧 dasep-desktop/src/pages/setting/pluginClientRuntime.ts 同形的最小描述。 */
export interface PluginClientBundle {
  /** 包名（bundle 名）。 */
  name: string
  version: string
  description: string
  /** package.json dsh.client 声明的 web 客户端脚本源码（ModuleLoader bundle）。 */
  source: string
  /** 源码读取失败原因；有值时 source 为空串，壳侧按「无可用设置页」展示。 */
  error?: string
}

/** 合法 npm 包名（含 scoped），同时挡住 `..` / 路径穿越。 */
const PACKAGE_NAME_RE = /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i
/** 单个客户端脚本上限：正常插件几百 KB，防止异常大文件把 RPC 撑爆。 */
const MAX_CLIENT_SOURCE = 2 * 1024 * 1024

interface ProfileManifestLike {
  dependencies?: Record<string, unknown>
  dsh?: { profile?: { bundles?: unknown } }
}

/** profile manifest 里「用户自己装 + 当前启用」的 bundle 名（按声明顺序）。 */
function enabledBundleNames(dir: string): string[] {
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) return []
  let manifest: ProfileManifestLike
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ProfileManifestLike
  } catch {
    return []
  }
  const listed = manifest.dsh?.profile?.bundles
  if (!Array.isArray(listed)) return []
  const dependencies = manifest.dependencies ?? {}
  const out: string[] = []
  for (const raw of listed as unknown[]) {
    if (typeof raw !== 'string') continue
    const name = raw.trim()
    if (!PACKAGE_NAME_RE.test(name)) continue
    // 只认 profile 自己 dependencies 持有的包：DSH 安装包自带的内置 bundle 不进设置页。
    if (!(name in dependencies)) continue
    if (!out.includes(name)) out.push(name)
  }
  return out
}

/** 解析 package.json 的 ./client 导出（字符串 / 条件导出对象）；缺省 ./client.js。 */
function clientEntryPath(pkg: Record<string, unknown>): string {
  const exportsMap = pkg.exports as Record<string, unknown> | undefined
  const pick = (value: unknown): string | null => {
    if (typeof value === 'string') return value
    if (value === null || typeof value !== 'object') return null
    const obj = value as Record<string, unknown>
    for (const key of ['default', 'browser', 'import', 'require']) {
      const found = pick(obj[key])
      if (found !== null) return found
    }
    return null
  }
  return pick(exportsMap?.['./client']) ?? './client.js'
}

/**
 * 列出当前可投影到「插件配置」页的插件客户端半身。
 * 单个包解析失败不影响其它包：带上 error 返回，壳侧展示「此插件设置页不可用」。
 */
function clientBundles(): PluginClientBundle[] {
  const dir = profileDir()
  const out: PluginClientBundle[] = []
  for (const name of enabledBundleNames(dir)) {
    const pkgDir = join(dir, 'node_modules', name)
    const pkgPath = join(pkgDir, 'package.json')
    if (!existsSync(pkgPath)) continue // 已卸载 / 安装未完成
    let pkg: Record<string, unknown>
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
    } catch {
      continue
    }
    const dsh = pkg.dsh as Record<string, unknown> | undefined
    const decl = dsh?.client
    if (decl === undefined || decl === null || typeof decl !== 'object') continue
    // 只有 web 客户端半身能在壳里挂载；electron / node 等平台跳过。
    if ((decl as Record<string, unknown>).platform !== 'web') continue
    const entry = clientEntryPath(pkg)
    if (!entry.startsWith('./') || entry.includes('..')) continue
    const item: PluginClientBundle = {
      name,
      version: typeof pkg.version === 'string' ? pkg.version : '',
      description: typeof pkg.description === 'string' ? pkg.description : '',
      source: '',
    }
    try {
      const sourcePath = join(pkgDir, entry)
      if (!existsSync(sourcePath)) throw new Error(`缺少客户端入口 ${entry}`)
      const source = readFileSync(sourcePath, 'utf8')
      if (Buffer.byteLength(source, 'utf8') > MAX_CLIENT_SOURCE) throw new Error('客户端脚本超过 2MB')
      item.source = source
    } catch (error) {
      item.error = error instanceof Error ? error.message : String(error)
      log().warn('插件客户端脚本读取失败', {
        where: `${WHERE.file}#clientBundles`, name, error: item.error,
      })
    }
    out.push(item)
  }
  return out
}

/**
 * 卸载：先走 DSH 闭环；DSH 拒绝时（`bundle-in-use` / `stop-profile` / `unaddressable`）走壳侧兜底。
 *
 * 为什么需要兜底（真机 `dsh-workbuddy-xdpool` 实测）：
 * 这类包**没有**被写进 profile manifest 的 `dsh.profile.bundles`，而是靠 `cordis.patch.yml`
 * 里一条**顶层条目**（`- id: <row> / name: <pkg> / config: …`）直接装载 —— 于是：
 *  - `listPlugins` 把它判成 `unaddressable`（顶层条目的父层不是 `include`），
 *    `setPluginEnabled` 无法停用它 → fiber 永远 live；
 *  - `removeBundle` 因此走到 live-fiber 检查，稳定抛 `bundle-in-use`（且 `bundle.enabled`
 *    本来就是 false，`selectBundle(false)` 那一步根本不会执行）。
 * 结果就是「点卸载没反应」。
 *
 * 兜底步骤（任何第三方 bundle 通用，无插件字面量）：
 *  ① 从 profile patch 摘掉 `name: <pkg>` 的顶层条目（它的 config 是该插件的设置，随卸载作废）；
 *  ② 从 profile manifest 的 `dsh.profile.bundles` 摘掉该名字（若在）；
 *  ③ 在 profile 目录自己跑 `pnpm remove <pkg>`（带 legacy 对齐参数，绕开 validateModules）；
 *  ④ 返回 `restart-required` —— 运行中的 DSH 还持有旧 fiber，重启后彻底消失。
 */
async function remove(args: Record<string, unknown>): Promise<PluginChangeResult> {
  const name = argString(args, 'name').trim()
  if (name === '') throw new PluginsBridgeError('invalid-name', 'bundle 名不能为空')
  if (!PACKAGE_NAME_RE.test(name)) throw new PluginsBridgeError('invalid-name', `非法包名：${name}`)
  const manager = requireManager()
  const first = await manager.removeBundle(name)
  if (first.error === undefined) return first
  if (!REMOVAL_REFUSALS.has(first.error.code)) return first
  log().info('插件卸载被 DSH 拒绝，改走壳侧兜底', {
    where: `${WHERE.file}#remove`, name, code: first.error.code,
  })
  return await removeOutsideBundles(name)
}

/** DSH 拒绝卸载、但可以由壳侧「摘行 + pnpm remove」兜底的错误码。 */
const REMOVAL_REFUSALS = new Set(['bundle-in-use', 'stop-profile', 'unaddressable'])

/**
 * 从 profile patch 里删除声明 `name: <pkg>` 的**顶层条目**整块（含其紧邻上方的注释）。
 *
 * 只匹配第 0 列的 `- ` 起始项；`- insert:` 的子行有更深的缩进，天然不会被误删。
 * 其余条目、注释、空行原样保留（这个文件是 dev-all 与人手共写的，不能被重排）。
 */
function stripTopLevelRow(patchPath: string, pkg: string): boolean {
  let text: string
  try {
    text = readFileSync(patchPath, 'utf8')
  } catch (error) {
    log().warn('读取 profile patch 失败，跳过摘行', { where: `${WHERE.file}#stripTopLevelRow`, error: String(error) })
    return false
  }
  const lines = text.split('\n')
  const isItemStart = (line: string): boolean => /^-(?:\s|$)/.test(line)
  const nameLine = new RegExp(`^\\s{1,4}name:\\s*['"]?${pkg.replaceAll(/[$()*+.?[\\\]^{|}]/g, '\\$&')}['"]?\\s*$`)
  const drop = new Set<number>()
  for (let i = 0; i < lines.length; i++) {
    if (!isItemStart(lines[i]!)) continue
    let j = i + 1
    let hit = false
    while (j < lines.length && !isItemStart(lines[j]!)) {
      if (nameLine.test(lines[j]!)) hit = true
      j++
    }
    if (!hit) continue
    // 连带上方的注释块（那是给这一条写的说明）。
    let start = i
    while (start - 1 >= 0 && /^#/.test(lines[start - 1]!)) start--
    for (let k = start; k < j; k++) drop.add(k)
  }
  if (drop.size === 0) return false
  const kept = lines.filter((_, index) => !drop.has(index))
  writeFileSync(patchPath, kept.join('\n'), 'utf8')
  return true
}

/** 从 profile manifest 的 `dsh.profile.bundles` 摘掉该名字；返回是否改动。 */
function unselectBundle(dir: string, pkg: string): boolean {
  const path = join(dir, 'package.json')
  let manifest: ProfileManifestLike
  let text: string
  try {
    text = readFileSync(path, 'utf8')
    manifest = JSON.parse(text) as ProfileManifestLike
  } catch (error) {
    log().warn('读取 profile manifest 失败，跳过 bundle 取消选择', { where: `${WHERE.file}#unselectBundle`, error: String(error) })
    return false
  }
  const bundles = manifest.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return false
  const next = bundles.filter((item) => item !== pkg)
  if (next.length === bundles.length) return false
  manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: next } }
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return true
}

/**
 * 读 profile 的 `node_modules/.modules.yaml`，复刻建库时的 pnpm 配置参数。
 * 不带这些参数，pnpm 会按当前默认值算出不同的 virtual-store 布局并报 `*_DIFF`。
 */
function legacyPnpmFlags(dir: string): string[] {
  let text: string
  try {
    text = readFileSync(join(dir, 'node_modules', '.modules.yaml'), 'utf8')
  } catch {
    return []
  }
  const flags: string[] = []
  const linkers = /^\s*nodeLinker:\s*['"]?([^'"\n]+?)['"]?\s*$/m.exec(text)?.[1]
  if (linkers !== undefined) flags.push(`--config.node-linker=${linkers}`)
  const maxLength = /^\s*virtualStoreDirMaxLength:\s*['"]?(\d+)['"]?\s*$/m.exec(text)?.[1]
  if (maxLength !== undefined) flags.push(`--config.virtual-store-dir-max-length=${maxLength}`)
  const listOf = (key: string): string[] => {
    const block = new RegExp(`^\\s*${key}:\\s*\\n((?:\\s*-\\s*['"]?[^'"\\n]+['"]?\\s*\\n?)+)`, 'm').exec(text)?.[1]
    if (block === undefined) return []
    return block.split('\n').map((line) => line.replace(/^\s*-\s*['"]?/, '').replace(/['"]\s*$/, '').trim()).filter((v) => v !== '')
  }
  for (const pattern of listOf('hoistPattern')) flags.push(`--config.hoist-pattern=${pattern}`)
  for (const pattern of listOf('publicHoistPattern')) flags.push(`--config.public-hoist-pattern=${pattern}`)
  return flags
}

/** 在 profile 目录跑 `pnpm remove <pkg>`（cwd=profileDir，与 DSH 自己 spawn 的位置一致）。 */
function pnpmRemove(dir: string, pkg: string, flags: readonly string[]): Promise<{ exitCode: number | null; output: string }> {
  return new Promise((resolvePromise) => {
    const env = { ...process.env }
    delete env.CI
    const child = spawn('pnpm', ['remove', pkg, ...flags], { cwd: dir, env, shell: true })
    let output = ''
    let done = false
    const finish = (exitCode: number | null): void => {
      if (done) return
      done = true
      resolvePromise({ exitCode, output })
    }
    child.stdout?.on('data', (chunk: Buffer) => { output += String(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { output += String(chunk) })
    child.on('error', (error: Error) => { output += `\n${error.message}`; finish(null) })
    child.on('close', (code: number | null) => finish(code))
  })
}

/** 壳侧兜底卸载（见 {@link remove} 的说明）。 */
async function removeOutsideBundles(pkg: string): Promise<PluginChangeResult> {
  const dir = profileDir()
  const stripped = stripTopLevelRow(join(dir, 'cordis.patch.yml'), pkg)
  const unselected = unselectBundle(dir, pkg)
  const flags = legacyPnpmFlags(dir)
  let run = await pnpmRemove(dir, pkg, flags)
  if (run.exitCode !== 0 && flags.length > 0 && /_DIFF\b/.test(run.output)) {
    run = await pnpmRemove(dir, pkg, [])
  }
  if (run.exitCode !== 0) {
    return {
      stage: 'remove',
      target: pkg,
      changed: stripped || unselected,
      application: 'failed',
      error: {
        code: 'operation-error',
        diagnostic: `/ERR_PNPM_${(/ERR_PNPM_([A-Z_]+)/.exec(run.output)?.[1] ?? 'PNPM_FAILED').toLowerCase()} ${run.output.trim().slice(-2000)}`,
      },
    }
  }
  log().info('插件已由壳侧兜底卸载', {
    where: `${WHERE.file}#removeOutsideBundles`, name: pkg, stripped, unselected,
  })
  return {
    stage: 'remove',
    target: pkg,
    changed: true,
    application: 'restart-required',
    packageResult: {
      exitCode: 0,
      output: run.output.trim().slice(-2000),
      truncated: false,
      logPath: join(dir, '.plugin-manager', 'logs', 'pnpm-remove.log'),
    },
    warnings: ['已摘除 profile 里的装载行并移除依赖；重启 dasep 后该插件彻底消失'],
  }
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
    // 壳「插件配置」页：读 profile 里已安装启用插件的 web 客户端半身（不依赖 pluginManager）。
    case 'clientBundles':
      return clientBundles()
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
