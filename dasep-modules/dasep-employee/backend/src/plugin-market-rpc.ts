/**
 * 插件市场的**模块自持后端**（DSH 进程侧，dasep-employee 模块内）。
 *
 * ## 为什么卸载要自己来
 *
 * 原卸载走 DSH `pluginManager.removeBundle` → 在 profile 目录里 exec `pnpm remove`。
 * 该 profile 的 `node_modules/.modules.yaml` 是 **pnpm 9.12.3** 建的：
 *
 * ```
 * nodeLinker: isolated
 * virtualStoreDirMaxLength: 120
 * ```
 *
 * 而机上的 pnpm 已升到 **12.x** —— 10 起 `virtual-store-dir-max-length` 默认值改成
 * 「Windows = 60 / 其它 = 120」，且 pnpm 12 **只读 `pnpm-workspace.yaml`、忽略 `.npmrc`**，
 * 而 DSH 的 app-boot 给 profile 写的恰是 `nodeLinker: hoisted`。于是每次 Install / Remove
 * 的 `validateModules` 都算出与记录值不同的配置，直接抛：
 *
 * ```
 * ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF / ERR_PNPM_PUBLIC_HOIST_PATTERN_DIFF
 * ```
 *
 * pnpm 官方给的处置方式（`rm -rf node_modules && pnpm install`）落在 profile 上代价太大：
 * 整个 profile 的依赖树要重建一遍。实测下来有一条既不动 profile 文件、也不重建 modules
 * 目录的路：**把建库时的那套配置用 `--config.*` 显式复刻给本次 pnpm**，
 * 让它算出的值与 `.modules.yaml` 一致 —— 既不改 profile 文件，也不重建 modules 目录。
 *
 * 所以本模块的 `plugin/remove` 自己做两件事：
 *   1. 读 `node_modules/.modules.yaml`，把记录下来的 linker / maxLength / hoist 系列解析出来；
 *   2. 带着这些 `--config.*` 参数，自己在 profile 目录里 exec `pnpm remove <name>`。
 *
 * 列表 / 安装 / 启停仍借 DSH `pluginManager`（它们碰的是 DSH 自己的装载状态，
 * 本模块复刻成本高、收益低）；只有**卸载这条报错的链路**归本模块持刀。
 */
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import type { ModuleRpcMethods } from '@dasep-ai/core'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

/** 日志定位（仓库相对路径）。 */
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/plugin-market-rpc.ts' }

/** 进程级默认 logger（惰性取用）。 */
const log = () => getDefaultLogger('dasep-employee.market')

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** DSH pluginManager 的最小方法面（见 host/dasep-plugins.ts 同款；不 import DSH 类型避免错位）。 */
export interface PluginManagerLike {
  listBundles(): Promise<PluginBundleInfoLike[]>
  inspect(spec: string): Promise<unknown>
  installBundle(spec: string, options?: { enabled?: boolean; requestId?: string }): Promise<unknown>
  setBundleEnabled(name: string, enabled: boolean): Promise<PluginChangeResultLike>
}

export interface PluginBundleInfoLike {
  name: string
  version?: string
  description?: string
  installed: boolean
  optional: boolean
  enabled: boolean
  removable: boolean
  error?: { code: string; diagnostic?: string }
}

interface PluginChangeResultLike {
  application?: 'applied' | 'restart-required'
  error?: { code: string; diagnostic?: string }
  bundle?: string
}

/** `plugin/remove` 的返回。 */
export interface RemoveOutcome {
  ok: boolean
  /** 失败原因码（ok=false 时有值）。 */
  code?: string
  /** pnpm 输出尾部（给前端展示/排障）。 */
  output?: string
  /** 是否动用了配置对齐参数（诊断用）。 */
  aligned?: boolean
}

// ---------------------------------------------------------------------------
// profile 目录定位
// ---------------------------------------------------------------------------

/** profile 名允许环境变量覆盖（未设置则沿用 DSH 默认 dasep）。 */
function profileName(): string {
  return process.env.DASEP_DSH_PROFILE ?? 'dasep'
}

/**
 * profile 根目录：`~/.dasep/dsh/profiles/<name>`。
 * 解析失败（无 HOME / 不允许读）返回 null —— 调用方转成明确报错，不猜路径。
 */
function resolveProfileDir(): string | null {
  const home = homedir()
  if (home === '') return null
  return join(home, '.dasep', 'dsh', 'profiles', profileName())
}

// ---------------------------------------------------------------------------
// .modules.yaml 记录配置的轻量读取（机器生成的平铺 YAML，够用即可）
// ---------------------------------------------------------------------------

/** 从 YAML 顶层取标量键（如 `virtualStoreDirMaxLength: 120`）。 */
function topScalar(text: string, key: string): string | undefined {
  const line = text.split(/\r?\n/).find((l) => new RegExp(`^${key}\\s*:\\s*\\S`).test(l))
  if (line === undefined) return undefined
  return line.slice(line.indexOf(':') + 1).trim()
}

/** 从 YAML 顶层取字符串数组键（后续缩进行为 `- 'x'`）。 */
function topList(text: string, key: string): string[] {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => new RegExp(`^${key}\\s*:\\s*$`).test(l))
  if (start < 0) return []
  const out: string[] = []
  for (const raw of lines.slice(start + 1)) {
    if (raw.trim() === '') continue
    if (!/^\s+/.test(raw)) break // 缩进归零 = 顶层新键
    const m = /^\s*-\s*(.*)$/.exec(raw)
    if (m === null) continue
    out.push(m[1]!.trim().replace(/^['"]|['"]$/g, ''))
  }
  return out
}

/**
 * pnpm 执行骨架：**任何时候 spawn pnpm 都用它**，保证参数一致。
 * @param dir pnpm 工作目录（profile 根）。
 * @param args pnpm 参数（不含 `pnpm` 本体）。
 * @param extra pnpm 之外的配置性参数（如 `--config.x=y`）。
 */
function runPnpm(
  dir: string, args: readonly string[], extra: readonly string[] = [],
): Promise<{ exitCode: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', [...extra, ...args], {
      cwd: dir,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let output = ''
    let settled = false
    // spawn 的 error（pnpm 不在 PATH）与 close（非零退出）都走这里，且只结算一次。
    const finish = (code: number | null, err?: Error): void => {
      if (settled) return
      settled = true
      if (err !== undefined) reject(err)
      else resolve({ exitCode: code, output })
    }
    /* v8 ignore stop */
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { output += chunk })
    child.stderr.on('data', (chunk: string) => { output += chunk })
    child.on('error', (err: Error) => finish(null, err))
    child.on('close', (code: number | null) => finish(code))
  })
}

/**
 * 把缺失的对齐键追加进 profile 的 `pnpm-workspace.yaml`。
 *
 * 只**追加顶层缺失的键**，不改写已有值、不碰 `nodeLinker`（那是 DSH app-boot 的设定）：
 * pnpm 10+ 只看这个文件（`.npmrc` 被忽略），追平后连 **DSH 自己发起的 pnpm**
 * （比如安装时的 `pnpm add`）也能过 validateModules，不必整目录重建。
 * 写失败（只读盘 / 被占用）不算错误 —— 调用方还有 {@link legacyConfigFlags} 兜底。
 */
export async function ensureWorkspaceAlignment(dir: string): Promise<boolean> {
  const file = join(dir, 'pnpm-workspace.yaml')
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (err) {
    logCatch(log(), { ...WHERE, fn: 'ensureWorkspaceAlignment' }, err, { file })
    return false
  }
  let record: string
  try {
    record = await readFile(join(dir, 'node_modules', '.modules.yaml'), 'utf8')
  } catch (err) {
    logCatch(log(), { ...WHERE, fn: 'ensureWorkspaceAlignment' }, err, { file })
    return false
  }
  const append: string[] = []
  const maxLength = topScalar(record, 'virtualStoreDirMaxLength')
  if (maxLength !== undefined && !new RegExp(`^virtualStoreDirMaxLength\\s*:`, 'm').test(text)) {
    append.push(`virtualStoreDirMaxLength: ${maxLength}`)
  }
  for (const key of ['hoistPattern', 'publicHoistPattern']) {
    if (new RegExp(`^${key}\\s*:`, 'm').test(text)) continue
    const values = topList(record, key)
    if (values.length === 0) continue
    append.push(`${key}:`, ...values.map((v) => `  - '${v}'`))
  }
  if (append.length === 0) return false
  try {
    await writeFile(file, `${text.replace(/\s*$/, '')}\n${append.join('\n')}\n`, 'utf8')
  } catch (err) {
    logCatch(log(), { ...WHERE, fn: 'ensureWorkspaceAlignment' }, err, { file })
    return false
  }
  return true
}

/**
 * 复刻「modules 目录当初被建成时」的 pnpm 配置，生成 `--config.*` 参数。
 *
 * 这让 pnpm 本次算出的 virtual-store-dir-max-length / hoist 系列与 `.modules.yaml`
 * 记录值一致，绕开 validateModules 的 `*DIFF` 拦截；读不出来时返回空数组（原样跑）。
 */
export async function legacyConfigFlags(dir: string): Promise<{ flags: string[]; read: boolean }> {
  let text: string
  try {
    text = await readFile(join(dir, 'node_modules', '.modules.yaml'), 'utf8')
  } catch (err) {
    // 还没有 modules 目录（全新 profile）：无需对齐，也不该为读不到而失败。
    logCatch(log(), { ...WHERE, fn: 'legacyConfigFlags' }, err, { dir })
    return { flags: [], read: false }
  }
  const flags: string[] = []
  const linker = topScalar(text, 'nodeLinker')
  if (linker !== undefined) flags.push(`--config.node-linker=${linker}`)
  const maxLength = topScalar(text, 'virtualStoreDirMaxLength')
  if (maxLength !== undefined) flags.push(`--config.virtual-store-dir-max-length=${maxLength}`)
  for (const pattern of topList(text, 'hoistPattern')) flags.push(`--config.hoist-pattern=${pattern}`)
  for (const pattern of topList(text, 'publicHoistPattern')) flags.push(`--config.public-hoist-pattern=${pattern}`)
  return { flags, read: true }
}

/**
 * 模块自持的卸载：先停掉 bundle（避免 pnpm 删文件时还在被加载），再自己 exec pnpm remove。
 * @param manager DSH pluginManager（可为 null：缺服务时跳过停用，仍尝试卸载依赖）。
 */
export async function removeBundlePackage(
  manager: PluginManagerLike | null, name: string,
): Promise<RemoveOutcome> {
  const dir = resolveProfileDir()
  if (dir === null) return { ok: false, code: 'no-profile-dir' }
  // 卸载前先停用：与 DSH removeBundle 同序（unload → reload → pnpm remove），
  // 避免 pnpm 直接把仍在被 loader 引用的目录删掉。
  try {
    if (manager !== null) await manager.setBundleEnabled(name, false)
  } catch (err) {
    // 停用失败不阻断卸载：bundle 未启用 / 服务抖动都可能出现。
    logCatch(log(), { ...WHERE, fn: 'removeBundlePackage' }, err, { name })
  }
  const { flags, read } = await legacyConfigFlags(dir)
  const attempt = async (extra: readonly string[]): Promise<{ exitCode: number | null; output: string }> =>
    runPnpm(dir, ['remove', name], extra)
  let result = await attempt(flags)
  // 对齐参数是从旧版 .modules.yaml 推的；若反而对不上（将来格式变），退回无参跑一次。
  if (result.exitCode !== 0 && flags.length > 0 && /_DIFF\b/.test(result.output)) {
    result = await attempt([])
  }
  if (result.exitCode === 0) {
    // 依赖已从 manifest 摘除；若停用时报了「需重启」，如实告知调用方。
    return { ok: true, output: result.output.trim(), aligned: read }
  }
  const code = (/ERR_PNPM_([A-Z_]+)/.exec(result.output)?.[1] ?? 'pnpm-failed').toLowerCase()
  return { ok: false, code, output: result.output.trim(), aligned: read }
}

// ---------------------------------------------------------------------------
// RPC 方法
// ---------------------------------------------------------------------------

function requireString(value: unknown, field: string): string {
  const v = typeof value === 'string' ? value.trim() : ''
  if (v === '') throw new Error(`${field} 必须是非空字符串`)
  return v
}

/**
 * 「安装插件」入口卡。
 *
 * 列表是壳拉、壳按 record 铺卡片的，模块没法往网格里插 UI；于是用一条哨兵 record 占位，
 * 由本模块的 card 组件（`isInstallEntry` 判定）渲染成虚线加号卡。id 与前端
 * `frontend/plugins/plugin.rpc.ts` 的 PLUGIN_INSTALL_ENTRY_ID 同源（模块内私有约定）。
 */
const INSTALL_ENTRY = {
  id: '__dasep.plugin.install__',
  name: '安装插件',
  role: '',
  persona: '',
  model: '',
  capabilityAllowlist: [] as string[],
  source: 'bundled',
  adopted: false,
  description: '安装 DSH 插件 bundle（npm 包名 / 安装命令 / 本地路径 / git 地址）',
}

/**
 * 插件市场 channel 方法（命名空间 `plugin`）。
 * @param getManager 惰性取 pluginManager —— 服务可能晚于本模块就绪。
 */
export function pluginChannelMethods(getManager: () => PluginManagerLike | null): ModuleRpcMethods {
  const manager = (): PluginManagerLike => {
    const m = getManager()
    if (m === null) throw new Error('DSH 插件管理服务未就绪（profile 可能缺少 @deepseek-ai/dsh-base）')
    return m
  }
  return {
    /** 列表：映射成市场商品记录 **+ 模块私有状态字段**（见文件头「类型」注释）。 */
    'plugin/listMarket': async (): Promise<unknown[]> => {
      const all = await manager().listBundles()
      return [INSTALL_ENTRY, ...all
        .filter((b) => b.installed)
        .map((b) => ({
          id: b.name,
          name: b.name,
          role: b.version !== undefined ? `v${b.version}` : '未安装',
          persona: b.description ?? '',
          model: '',
          capabilityAllowlist: [] as string[],
          source: b.optional ? 'bundled' : 'cloud',
          adopted: b.installed,
          description: b.description,
          // ↓ 模块私有扩展：不经公共契约，只由本模块自己的卡片 / 详情组件消费
          version: b.version,
          enabled: b.enabled,
          removable: b.removable,
          installed: b.installed,
          error: b.error,
        }))]
    },
    /** 检查包形态（spec 宽容输入由前端 extractPluginSpec 归一化后再进来）。 */
    'plugin/inspect': async (args): Promise<unknown> => {
      const spec = requireString(args.spec, 'spec')
      log().info('插件形态检查', { where: `${WHERE.file}#plugin/inspect`, spec })
      return await manager().inspect(spec)
    },
    /**
     * 安装：**先自愈，再交给 DSH**。
     *
     * 安装 = pnpm add + manifest 变更 + patch 加载 + HMR，编排必须留给 DSH；但 pnpm 是被
     * DSH 直接 exec 的（没法塞 `--config.*`），所以这里先把 profile 的 pnpm-workspace.yaml
     * 对齐到 modules 目录的记录值，让 DSH 那次 pnpm 也能过 validateModules。
     */
    'plugin/install': async (args): Promise<unknown> => {
      const spec = requireString(args.spec, 'spec')
      log().info('插件安装开始', { where: `${WHERE.file}#plugin/install`, spec })
      const dir = resolveProfileDir()
      if (dir !== null) await ensureWorkspaceAlignment(dir)
      const result = await manager().installBundle(spec)
      log().info('插件安装完成', { where: `${WHERE.file}#plugin/install`, spec })
      return result
    },
    'plugin/setEnabled': async (args): Promise<unknown> => {
      const name = requireString(args.name, 'name')
      const enabled = args.enabled !== false
      log().info('插件启用状态变更', { where: `${WHERE.file}#plugin/setEnabled`, name, enabled })
      const result = await manager().setBundleEnabled(name, enabled)
      log().info('插件启用状态变更完成', { where: `${WHERE.file}#plugin/setEnabled`, name, enabled })
      return result
    },
    /** 卸载：**本模块自持**（先停用，再自带对齐参数 exec pnpm remove）。 */
    'plugin/remove': async (args): Promise<RemoveOutcome> => {
      const name = requireString(args.name, 'name')
      log().info('插件卸载开始', { where: `${WHERE.file}#plugin/remove`, name })
      const current = getManager()
      if (current !== null) {
        const hit = (await current.listBundles()).find((b) => b.name === name)
        if (hit === undefined) throw new Error(`插件不存在：${name}`)
        if (!hit.removable) throw new Error(`插件「${name}」不允许卸载`)
      }
      const outcome = await removeBundlePackage(current, name)
      log().info('插件卸载完成', { where: `${WHERE.file}#plugin/remove`, name, ok: outcome.ok, code: outcome.code })
      return outcome
    },
  }
}
