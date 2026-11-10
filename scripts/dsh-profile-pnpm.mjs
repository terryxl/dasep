/**
 * dsh-profile-pnpm —— DSH profile 的 pnpm 版本 / modules 布局一致性保障。
 *
 * 供 `scripts/dev-all.js#ensureDshEnvironment()` 调用；安装器落地后应直接复用同一入口，
 * 保证「装完 dasep 就能装插件」在 dev 与生产是同一套口径。
 *
 * ## 为什么需要
 *
 * DSH 的 pluginManager 在 **profile 目录**（`~/.dasep/dsh/profiles/dasep`）直接 spawn
 * `pnpm add <spec>`（见 vendor `packages/boot/plugin-manager/src/operations.ts#runProfilePnpm`）。
 * pnpm 启动时会先跑 `validateModules()`，把 `node_modules/.modules.yaml` 里记录的布局
 * 与本次执行配置逐项比对，不一致立刻抛错，连依赖解析 / 联网都不会做：
 *   - ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF（pnpm 9 默认 120 / pnpm 11 默认 60）
 *   - ERR_PNPM_PUBLIC_HOIST_PATTERN_DIFF、ERR_PNPM_MODULES_BREAKING_CHANGE …
 * 表现为「任何插件都装不上，且报错与包名无关」。
 *
 * 典型分裂：profile 的 node_modules 早先用全局 pnpm 9 创建（maxLength=120、isolated），
 * 而 DSH 从 `vendor/deepseek-harness` 启动、其 `package.json#packageManager` 声明
 * pnpm 11（maxLength=60、dev-all 写的 nodeLinker=hoisted）。
 *
 * ## 修复策略（不改 vendor，且**不破坏已有布局**）
 *
 * 1. **配置对齐，而非强制迁移**：读现有 `.modules.yaml`，把 `nodeLinker` /
 *    `virtualStoreDirMaxLength` / `publicHoistPattern` / `hoistPattern` 按实际布局写回
 *    profile 的 `pnpm-workspace.yaml`。pnpm 10+ 只认 pnpm-workspace.yaml 里的这些设置，
 *    **写 .npmrc 是无效的**（实测 `pnpm config get virtual-store-dir-max-length` 仍为 undefined）；
 *    `.npmrc` 仅为兼容老版本 pnpm 同步写一份。
 *    → 老 profile 不用动 node_modules，已装插件保持可用，`pnpm add` 直接成功。
 * 2. 新装机 / node_modules 丢失：按 DSH 默认值（hoisted + 60）写配置，再用
 *    `pnpm install --no-frozen-lockfile` 从 lockfile 把已声明依赖装回来。
 *    **不能带 CI=true**：pnpm 在 CI 下默认 frozen-lockfile，profile 的
 *    `autoInstallPeers=false` 与旧 lockfile 的 `true` 不一致会抛
 *    ERR_PNPM_LOCKFILE_CONFIG_MISMATCH，且 pnpm 在报错前已清空 node_modules。
 * 3. package.json#packageManager 跟随 DSH vendor 声明，保证 profile 里执行的 pnpm
 *    与 DSH 是同一个版本（pnpm 的自动版本管理按 cwd 的 packageManager 切版本）。
 * 4. 重建前把 node_modules 改名备份；重建失败或依赖校验不通过就**整体回滚**，并重新按
 *    备份里的布局对齐配置 —— 绝不会再出现「修一次、把用户已装插件弄丢」。
 *
 * 幂等：布局存在且配置已对齐时只读几个小文件，不 spawn、不写盘。
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

/** 新装机（没有 .modules.yaml）时使用的布局：与 DSH 自带 pnpm 11 默认值一致。 */
export const DEFAULT_NODE_LINKER = 'hoisted'
export const DEFAULT_MAX_LENGTH = 60
/** 新装机时 pnpm 11 + hoisted 的默认 hoist 配置；显式写出可让首次安装后配置立即稳定（幂等）。 */
export const DEFAULT_PUBLIC_HOIST_PATTERN = []
export const DEFAULT_HOIST_PATTERN = ['*']
/** pnpm 9/10/11 的 modules 布局版本；跨代时才需要重建。 */
const SUPPORTED_LAYOUT_VERSION = 5
/** pnpm-workspace.yaml 里由本模块托管的顶层键（其它键原样保留）。 */
const WORKSPACE_MANAGED_KEYS = ['nodeLinker', 'virtualStoreDirMaxLength', 'publicHoistPattern', 'hoistPattern']
/** .npmrc 里由本模块托管的键（其它行原样保留）。 */
const NPMRC_MANAGED_KEYS = ['node-linker', 'virtual-store-dir-max-length']

/** 去掉 YAML/JSON 标量的引号与尾逗号。 */
function unquote(value) {
  const v = value.trim().replace(/,$/, '').trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1)
  return v
}

/**
 * 解析 `.modules.yaml`：pnpm 11 写的是合法 JSON，pnpm 9 写的是普通 YAML。
 * 只需要标量 + 字符串数组，故自带极简解析，不引入第三方依赖。
 */
export function parseModulesYaml(text) {
  try {
    const parsed = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    /* pnpm 9: 走下面的 YAML 子集解析 */
  }
  const out = {}
  let listKey = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    if (line.trim() === '') continue
    const item = line.match(/^\s+-\s+(.+)$/)
    if (item !== null && listKey !== null) {
      out[listKey].push(unquote(item[1]))
      continue
    }
    const kv = line.match(/^([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/)
    if (kv === null) continue
    const [, key, rest] = kv
    if (rest.trim() === '') {
      out[key] = []
      listKey = key
      continue
    }
    listKey = null
    out[key] = rest.trim() === '[]' ? [] : unquote(rest)
  }
  return out
}

/**
 * 读 DSH 自身声明的 pnpm 版本（形如 `pnpm@11.7.0`）。
 * @param dshRoot vendor/deepseek-harness 目录
 * @returns 版本字符串；缺失 / 不合法返回 null（此时不写 packageManager）
 */
export function readDshPnpmVersion(dshRoot) {
  try {
    const pkg = JSON.parse(readFileSync(join(dshRoot, 'package.json'), 'utf8'))
    const value = typeof pkg.packageManager === 'string' ? pkg.packageManager.trim() : ''
    return /^pnpm@\d+\.\d+\.\d+/.test(value) ? value : null
  } catch {
    return null
  }
}

/**
 * 读 profile 的 modules 布局。
 * @returns 布局对象；node_modules/.modules.yaml 不存在返回 null
 */
export function readProfileLayout(profileDir) {
  const path = join(profileDir, 'node_modules', '.modules.yaml')
  if (!existsSync(path)) return null
  let raw
  try {
    raw = parseModulesYaml(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
  const asNumber = (value) => {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  const asList = (value) => (Array.isArray(value) ? value.map((item) => unquote(String(item))) : null)
  return {
    nodeLinker: typeof raw.nodeLinker === 'string' ? raw.nodeLinker : null,
    maxLength: asNumber(raw.virtualStoreDirMaxLength),
    publicHoistPattern: asList(raw.publicHoistPattern),
    hoistPattern: asList(raw.hoistPattern),
    layoutVersion: asNumber(raw.layoutVersion),
    packageManager: typeof raw.packageManager === 'string' ? raw.packageManager : null,
  }
}

/** 由布局推导应写入的配置；布局为空时用新装机默认值。 */
export function resolveProfileConfig(layout) {
  if (layout === null) {
    return {
      nodeLinker: DEFAULT_NODE_LINKER,
      maxLength: DEFAULT_MAX_LENGTH,
      publicHoistPattern: [...DEFAULT_PUBLIC_HOIST_PATTERN],
      hoistPattern: [...DEFAULT_HOIST_PATTERN],
      aligned: false,
    }
  }
  return {
    nodeLinker: layout.nodeLinker ?? DEFAULT_NODE_LINKER,
    maxLength: layout.maxLength ?? DEFAULT_MAX_LENGTH,
    publicHoistPattern: layout.publicHoistPattern,
    hoistPattern: layout.hoistPattern,
    aligned: true,
  }
}

/** 渲染托管键的 YAML 片段。 */
function renderManagedBlocks(config) {
  const blocks = [
    `nodeLinker: ${config.nodeLinker}`,
    `virtualStoreDirMaxLength: ${config.maxLength}`,
  ]
  const renderList = (key, list) => {
    if (list === null) return null
    if (list.length === 0) return `${key}: []`
    return [`${key}:`, ...list.map((item) => `  - ${JSON.stringify(item)}`)].join('\n')
  }
  // 老布局必须原样写回，否则 validateModules() 会抛 PUBLIC_HOIST_PATTERN_DIFF / HOIST_PATTERN_DIFF；
  // 新装机也显式写出默认值，避免第一次 pnpm add 创建布局后配置再次变化。
  for (const block of [
    renderList('publicHoistPattern', config.publicHoistPattern),
    renderList('hoistPattern', config.hoistPattern),
  ]) {
    if (block !== null) blocks.push(block)
  }
  return blocks
}

/**
 * 幂等写 pnpm-workspace.yaml：替换托管顶层键，保留 packages / autoInstallPeers / allowBuilds 等其它配置。
 * pnpm 10+ 的布局相关设置**只认这个文件**，写 .npmrc 无效。
 */
export function ensureProfileWorkspaceConfig(profileDir, config) {
  const path = join(profileDir, 'pnpm-workspace.yaml')
  const before = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const lines = before === '' ? [] : before.split(/\r?\n/)
  const kept = []
  let current = null
  for (const line of lines) {
    const key = line.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:/)
    if (key !== null) {
      current = { key: key[1], lines: [line] }
      kept.push(current)
    } else if (current !== null) {
      current.lines.push(line)
    } else {
      kept.push({ key: null, lines: [line] })
    }
  }
  const remaining = kept.filter((block) => block.key === null || !WORKSPACE_MANAGED_KEYS.includes(block.key))
  const chunks = remaining.map((block) => block.lines.join('\n'))
  chunks.push(...renderManagedBlocks(config))
  const next = `${chunks.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
  if (next === before) return false
  writeFileSync(path, next, 'utf8')
  return true
}

/** 幂等写 profile/.npmrc（兼容老 pnpm；pnpm 10+ 以 pnpm-workspace.yaml 为准）。 */
export function ensureProfileNpmrc(profileDir, config) {
  const path = join(profileDir, '.npmrc')
  const before = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const kept = before.split(/\r?\n/).filter(
    (line) => line.trim() !== '' && !NPMRC_MANAGED_KEYS.some((key) => line.trim().startsWith(`${key}=`)),
  )
  const next = [
    ...kept,
    `node-linker=${config.nodeLinker}`,
    `virtual-store-dir-max-length=${config.maxLength}`,
    '',
  ].join('\n')
  if (next === before) return false
  writeFileSync(path, next, 'utf8')
  return true
}

/** 幂等写 profile/package.json 的 packageManager（保留 dependencies / dsh.profile.bundles 等全部字段）。 */
export function ensureProfilePackageManager(profileDir, version) {
  if (version === null) return false
  const path = join(profileDir, 'package.json')
  let pkg
  try {
    pkg = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return false
  }
  if (pkg.packageManager === version) return false
  pkg.packageManager = version
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  return true
}

/** profile 是否有需要装回来的直接依赖。 */
function hasDirectDependencies(profileDir) {
  try {
    const pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    return Object.keys(pkg.dependencies ?? {}).length > 0
  } catch {
    return false
  }
}

/** 重建后校验：布局文件存在 + 每个直接依赖在 node_modules 下可解析。 */
export function verifyProfileModules(profileDir) {
  if (readProfileLayout(profileDir) === null) return 'node_modules/.modules.yaml 未生成'
  let deps = {}
  try {
    deps = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')).dependencies ?? {}
  } catch {
    return '无法读取 profile/package.json'
  }
  const missing = Object.keys(deps).filter(
    (name) => !existsSync(join(profileDir, 'node_modules', ...name.split('/'), 'package.json')),
  )
  return missing.length === 0 ? null : `依赖缺失：${missing.join(', ')}`
}

/** 把现有 node_modules 改名备份，返回备份路径（无目录 / 改名失败返回 null）。 */
function backupModules(profileDir) {
  const modules = join(profileDir, 'node_modules')
  if (!existsSync(modules)) return null
  const backup = join(profileDir, `node_modules.dasep-backup-${Date.now()}`)
  try {
    renameSync(modules, backup)
    return backup
  } catch {
    return null
  }
}

/** 恢复备份：移除重建产生的半成品，再把备份改回 node_modules。 */
function restoreModules(profileDir, backup) {
  if (backup === null) return false
  try {
    if (existsSync(join(profileDir, 'node_modules'))) rmSync(join(profileDir, 'node_modules'), { recursive: true, force: true })
    renameSync(backup, join(profileDir, 'node_modules'))
    return true
  } catch {
    return false
  }
}

/** 丢弃备份（重建成功后）；删不掉只留个无害目录，不影响功能。 */
function discardModulesBackup(backup) {
  if (backup === null) return
  try {
    rmSync(backup, { recursive: true, force: true })
  } catch {
    /* 沙箱 / 文件占用：留待下次清理，不阻断 */
  }
}

/**
 * 用与 DSH 相同的 pnpm 安装 / 重建 profile 的 modules 目录。
 *
 * cwd = profileDir：pnpm 的自动版本管理依据**进程 cwd** 的 packageManager 切版本，
 * 与 DSH pluginManager spawn `pnpm add` 的环境完全一致。
 * 关键：**不设 CI**（CI=true ⇒ frozen-lockfile），并显式 `--no-frozen-lockfile`，
 * 否则 profile 的 autoInstallPeers 与旧 lockfile 不一致会抛
 * ERR_PNPM_LOCKFILE_CONFIG_MISMATCH，而 pnpm 在抛错前已经清空了 node_modules。
 */
export function rebuildProfileModules({ profileDir, timeoutMs = 180_000 }) {
  const env = { ...process.env }
  delete env.CI
  const result = spawnSync('pnpm', ['install', '--no-frozen-lockfile', '--config.confirmModulesPurge=false'], {
    cwd: profileDir,
    env,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
    timeout: timeoutMs,
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  return {
    ok: result.status === 0,
    output,
    error: result.error?.message ?? (result.status === null ? `超时 ${timeoutMs}ms` : `exit=${String(result.status)}`),
  }
}

/**
 * 装配入口：对齐配置 → 必要时重建 → 复核（失败自动回滚）。
 * 不抛异常，由调用方记日志（不能因为自愈失败阻断整套启动）。
 * @returns `{ version, writes, reason, rebuilt, rolledBack, ok, warning, output, config }`
 */
export function ensureProfilePnpmLayout({ profileDir, dshRoot, log = () => {} }) {
  const version = readDshPnpmVersion(dshRoot)
  const layout = readProfileLayout(profileDir)
  const config = resolveProfileConfig(layout)
  const writes = []
  if (ensureProfileWorkspaceConfig(profileDir, config)) writes.push('pnpm-workspace.yaml')
  if (ensureProfileNpmrc(profileDir, config)) writes.push('.npmrc')
  if (ensureProfilePackageManager(profileDir, version)) writes.push('package.json#packageManager')

  const result = {
    version,
    writes,
    config,
    reason: null,
    rebuilt: false,
    rolledBack: false,
    ok: true,
    warning: null,
    output: '',
  }

  // 已有布局且配置已对齐：什么都不用做（老 profile 的已装插件保持原样）。
  if (layout !== null && layout.layoutVersion === SUPPORTED_LAYOUT_VERSION && writes.length === 0) return result
  if (layout === null && !hasDirectDependencies(profileDir) && !existsSync(join(profileDir, 'node_modules'))) {
    // 全新 profile 且无依赖：第一次点安装时 pnpm add 会自然创建布局，不必现在 spawn。
    return result
  }

  result.reason = layout === null
    ? 'node_modules 缺失或不完整'
    : layout.layoutVersion !== SUPPORTED_LAYOUT_VERSION
      ? `layoutVersion=${String(layout.layoutVersion)} 不兼容`
      : '配置刚对齐，交给 pnpm 复核'
  log(`profile pnpm 配置检查（${result.reason}），用 ${version ?? '当前 pnpm'} 复核 node_modules …`)

  const backup = backupModules(profileDir)
  const run = rebuildProfileModules({ profileDir })
  result.output = run.output
  result.rebuilt = true
  const verify = run.ok ? verifyProfileModules(profileDir) : `pnpm install 失败（${run.error}）`
  if (verify === null) {
    discardModulesBackup(backup)
    return result
  }

  // 重建失败：整体回滚，并重新按备份布局写配置 —— 保证 profile 仍可正常装插件。
  const restored = restoreModules(profileDir, backup)
  if (restored) {
    const restoredLayout = readProfileLayout(profileDir)
    const restoredConfig = resolveProfileConfig(restoredLayout)
    ensureProfileWorkspaceConfig(profileDir, restoredConfig)
    ensureProfileNpmrc(profileDir, restoredConfig)
    result.rolledBack = true
    result.config = restoredConfig
    result.warning = `${verify}；已回滚原 node_modules 并按原布局对齐配置（不影响插件安装）`
  } else {
    result.ok = false
    result.warning = backup === null
      ? `${verify}；且无法备份/回滚 node_modules，请检查 pnpm 是否可用`
      : `${verify}；回滚失败，请检查 pnpm 是否可用`
  }
  return result
}
