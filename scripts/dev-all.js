/**
 * dev-all —— 一键启动当前项目全套开发环境（带进程守卫）。
 *
 * 启动内容（并行）：
 *  1. dasep 宿主：`node host/bin/start-host.ts` —— 装配 ctx 服务 + 挂载
 *     `dasep.patch.yml` 全部 dasep 插件 + 初始化编排（崩溃自动重启）
 *  2. DSH 托管进程：`pnpm dsh --profile dasep --patch host/dasep-frontend.patch.yml`
 *     （DSH_HOME=~/.dasep/dsh；若 19387 已有 DSH 在监听则跳过，避免与手动实例冲突）
 *  3. dasep-desktop 壳：`pnpm dev`（Tauri dev：Vite + Rust 窗口）
 *
 * 进程守卫（dasep-core/process/ProcessGuard）：
 *  - 宿主 / DSH：崩溃自动重启（退避 + 上限），连续失败超限后放弃并提示；
 *  - 桌面壳不自动重启（Rust 重编译代价大），退出即整体收尾；
 *  - Ctrl+C / kill 时对每个子进程做优雅停止（Windows 下清进程树）。
 *
 * 日志：全部经 dasep-common/dasep-storage 日志体系落盘
 * （~/.dasep/logs/<日期>/app.log，scope=dev-all / dev-all.dasep-host / dev-all.dasep-dsh /
 * dev-all.dasep-desktop），控制台同步输出。
 *
 * 用法：仓库根 `pnpm dev:all`（或 `node ./scripts/dev-all.js`）。
 */
import { spawnSync, execSync } from 'node:child_process'
import net from 'node:net'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createLogger, getLogRoot, initDefaultLogger } from 'dasep-common'
import { createFileLogStore } from 'dasep-storage'
import { ProcessGuard } from '../dasep-core/dist/process/index.js'
import { load, dump } from 'js-yaml'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_ROOT = join(ROOT, 'vendor', 'deepseek-harness')
const DESKTOP_DIR = join(ROOT, 'dasep-desktop')
const DSH_HOME = join(homedir(), '.dasep', 'dsh')
const DSH_PATCH = join(ROOT, 'dasep-desktop', 'host', 'dasep-frontend.patch.yml')
const DSH_PORT = 19387
/** dev-all 捕获 DSH 访问地址（含 token）的落盘位置；Tauri/Vite 代理读取同路径。 */
const LAST_URL_FILE = join(DSH_HOME, 'last-url.txt')

/** 启动时发现的目标端口已有外部实例（非本会话拉起的进程），退出时一并清理（保证「关桌面 = 全部退出」）。 */
const externalPids = []

/** 用 netstat 解析某端口上 LISTENING 的进程 pid；无则返回 null。 */
function findPidOnPort(port) {
  try {
    const out = execSync('netstat -ano', { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    const re = new RegExp(`\\b127\\.0\\.0\\.1:${port}\\b\\s+.*\\bLISTENING\\s+(\\d+)`)
    const m = out.match(re)
    return m !== null ? Number(m[1]) : null
  } catch (error) {
    modError(`解析端口 ${port} 的进程失败（${error instanceof Error ? error.message : String(error)}）`)
    return null
  }
}

/**
 * 从官方 web-app/cordis.patch.yml 的 insert 块解析「包名 → patch 行 id」映射。
 * include 行的 id 不能从包名推导（如 @deepseek-ai/dsh-api-session-controller → id=session-controller、
 * dsh-host-webserver → webserver），必须与官方行 id 一致，避免与 overlay/base 冲突。
 */
function collectOfficialInsertIds() {
  const map = new Map()
  const f = join(DSH_ROOT, 'packages', 'bundle', 'web-app', 'cordis.patch.yml')
  if (!existsSync(f)) return map
  try {
    let inInsert = false
    let currentId = null
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (/^- insert:/.test(line)) { inInsert = true; continue }
      if (!inInsert) continue
      const idMatch = line.match(/^    - id: (\S+)/)
      if (idMatch !== null) { currentId = idMatch[1]; continue }
      const nameMatch = line.match(/^      name: ['"](@deepseek-ai\/[^'"]+)['"]/)
      if (nameMatch !== null && currentId !== null) map.set(nameMatch[1], currentId)
    }
  } catch (error) {
    modError(`解析官方 insert 映射失败（${error instanceof Error ? error.message : String(error)}）`)
  }
  return map
}

/**
 * 生成 profile "dasep" 的 cordis.patch.yml（每次装配按 config/dsh-web-pkgs.json 的
 * active-packages 重写，.dasep 不需要手改）：
 *  - agent-default-model：首页「设置模型」的默认模型（provider/model/reasoningEffort）；
 *  - insert 块：active-packages 对应的 include 行（实例化控制器、挂端点），id 来自官方映射。
 *    必须用 insert 块（顶层条目是 id-targeted 覆盖，新增会 "entry not found" 警告）。
 *
 * 除 active-packages 外，insert 块末尾固定追加 DASEP_HOST_PLUGINS（dasep 自有 host 插件，
 * 以 file:// 直接加载 .ts 源码）。**不要**把它们搬进 dasep-frontend.patch.yml：那个 overlay
 * 不在 dsh-hmr 的监听列表里（HMR 只监听 profile 的 cordis.patch.yml 与 home 的
 * cordis.patch.yml），改它必须重启进程；写在这里则跑 --ensure-dsh-env 即可热重载。
 */
const DASEP_HOST_PLUGINS = [
  // 三类模型中 Embedding / Rerank 的 settings 命名空间（LLM 走 llm-pi-ai.providers）。
  { id: 'dasep-models', file: 'dasep-models.ts' },
]

function buildCordisPatch(activePkgs, idMap) {
  const rows = activePkgs
    .map((name) => {
      const id = idMap.get(name) ?? name.slice('@deepseek-ai/dsh-'.length)
      if (!idMap.has(name)) modError(`active-packages 中的 ${name} 未在官方 insert 映射中找到行 id，暂用 ${id}（若 DSH 启动报错请检查）`)
      return `    - id: ${id}\n      name: "${name}"`
    })
    .join('\n')
  const hostRows = DASEP_HOST_PLUGINS
    .map(({ id, file }) => `    - id: ${id}\n      name: "${pathToFileURL(join(DESKTOP_DIR, 'host', file)).href}"`)
    .join('\n')
  return `# dsh profile "dasep" —— DASEP 项目标准 profile（dev-all 自动生成，勿手改）
# 改 config/dsh-web-pkgs.json 的 active-packages 后重跑：node scripts/dev-all.js --ensure-dsh-env（或 pnpm dev:all）
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-official
    model: deepseek-v4-pro
    reasoningEffort: high
# ── 激活组件（来自 config/dsh-web-pkgs.json → active-packages）──
- insert:
${rows}
${hostRows}
`
}

/** DSH web 依赖闭包的「锚」：apps/cli 的 node_modules/@deepseek-ai（loader 的 installAnchor，
 *  createRuntimeResolution 从这里解析 include 行 import 的包）。缺的包 link 进来即可解析。 */
const WEB_PKGS_ANCHOR = join(DSH_ROOT, 'apps', 'cli', 'node_modules', '@deepseek-ai')

/** 扫描 vendor packages 下两层目录，建立 @deepseek-ai 包名 → 源码目录 索引（一次性，vendor 数百个包很快）。 */
function collectWorkspacePkgIndex() {
  const index = new Map()
  const base = join(DSH_ROOT, 'packages')
  if (!existsSync(base)) return index
  for (const layer of readdirSync(base, { withFileTypes: true })) {
    if (!layer.isDirectory() || layer.name === 'node_modules') continue
    const layerDir = join(base, layer.name)
    let entries
    try { entries = readdirSync(layerDir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      const pkgJson = join(layerDir, ent.name, 'package.json')
      if (!existsSync(pkgJson)) continue
      try {
        const name = JSON.parse(readFileSync(pkgJson, 'utf8')).name
        if (name && name.startsWith('@deepseek-ai/')) index.set(name, join(layerDir, ent.name))
      } catch { /* 单个包元数据损坏不阻断整体 */ }
    }
  }
  return index
}

/** 回退最小清单（session 三包），保证配置读取失败时 session/* 端点不 404。 */
const FALLBACK_WEB_PKGS = [
  '@deepseek-ai/dsh-workspace',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-client-file-upload',
]

/**
 * 读 config/dsh-web-pkgs.json：
 *  - active-packages：当前要「激活」的包（写入 profile include 行）；
 *  - all-packages：全部候选（全部 link 到 node_modules，后续要用哪个就拷贝进 active）。
 * 读取失败回退三包（active=all=三包）。
 */
function readDshPkgConfig() {
  const cfgPath = join(ROOT, 'config', 'dsh-web-pkgs.json')
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
    const clean = (arr) => Array.isArray(arr)
      ? arr.filter((p) => typeof p === 'string' && p.startsWith('@deepseek-ai/'))
      : []
    const all = clean(cfg?.['all-packages'])
    const active = clean(cfg?.['active-packages'])
    if (all.length === 0 && active.length === 0) throw new Error('active/all 均为空')
    return {
      active: active.length > 0 ? active : FALLBACK_WEB_PKGS,
      all: all.length > 0 ? all : FALLBACK_WEB_PKGS,
    }
  } catch (error) {
    modError(`读取 ${cfgPath} 失败（${error instanceof Error ? error.message : String(error)}），回退最小清单（session 三包）`)
    return { active: FALLBACK_WEB_PKGS, all: FALLBACK_WEB_PKGS }
  }
}

/**
 * DSH 环境装配（幂等，可在 DSH 启动前反复执行）：
 *  A. profile "dasep"：package.json / pnpm-workspace.yaml 缺失才创建；
 *     cordis.patch.yml **每次按 active-packages 重写**（.dasep 与仓库配置自动同步，勿手改）；
 *  B. **依赖可解析层**：all-packages 全部 link 到 `apps/cli/node_modules/@deepseek-ai`
 *     （junction/symlink 指向 packages 源码，lib 已编译）。不 link 则对应 include 行 import 失败
 *     → 控制器不激活 → 端点 404（ui-impl §10.7）。
 * 失败逐条 catch 落日志（不阻断整体启动）。
 */
function ensureDshEnvironment() {
  const { active, all } = readDshPkgConfig()
  const idMap = collectOfficialInsertIds()

  // A) profile dasep
  const profileDir = join(DSH_HOME, 'profiles', 'dasep')
  const profilePkg = join(profileDir, 'package.json')
  try {
    const existed = existsSync(profilePkg)
    mkdirSync(profileDir, { recursive: true })
    if (!existed) {
      writeFileSync(profilePkg,
        JSON.stringify({ name: 'dsh-profile-dasep', private: true, dependencies: {},
          dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }, null, 2) + '\n', 'utf8')
      writeFileSync(join(profileDir, 'pnpm-workspace.yaml'),
        'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n', 'utf8')
      log(`DSH profile "dasep" 已创建：${profileDir}（bundles=dsh-base）`)
    } else {
      log(`DSH profile "dasep" 已存在：${profileDir}`)
    }
    writeFileSync(join(profileDir, 'cordis.patch.yml'), buildCordisPatch(active, idMap), 'utf8')
    log(`profile cordis.patch.yml 已同步 active-packages（${active.length} 个：${active.map((n) => idMap.get(n) ?? n).join(', ')}）`)
  } catch (error) {
    modError(`DSH profile "dasep" 装配失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  }

  // B) 依赖可解析层（all-packages 全量 link）
  const index = collectWorkspacePkgIndex()
  const wanted = all
  try {
    mkdirSync(WEB_PKGS_ANCHOR, { recursive: true })
  } catch (error) {
    modError(`创建 web 包锚目录失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    return
  }
  let linked = 0
  let skipped = 0
  let missing = 0
  for (const name of wanted) {
    const short = name.slice('@deepseek-ai/'.length)
    const linkPath = join(WEB_PKGS_ANCHOR, short)
    try {
      if (existsSync(join(linkPath, 'package.json'))) {
        skipped++
        continue
      }
      const target = index.get(name)
      if (!target) {
        missing++
        modError(`workspace 索引未找到包：${name}（vendor packages 结构变化？后续功能引用会 404）`)
        continue
      }
      if (process.platform === 'win32') {
        execSync(`cmd /c mklink /J "${linkPath}" "${target}"`, { stdio: 'pipe' })
      } else {
        symlinkSync(target, linkPath, 'dir')
      }
      linked++
    } catch (error) {
      modError(`链接 web 依赖包失败：${name}（${error instanceof Error ? (error.stack ?? error.message) : String(error)}）`)
    }
  }
  log(`DSH web 依赖闭包装配：all-packages 候选 ${wanted.length} 个；已就位 ${skipped}、新链接 ${linked}、索引缺失 ${missing}`)
}

const guards = []

/** 模块级错误输出（装配阶段 logger 已就绪；独立模式/异常路径下 logger 可能为空）。 */
function modError(msg) {
  console.error(`[dev-all] ${msg}`)
  logger?.error(msg)
}

function log(msg) {
  console.log(`[dev-all] ${msg}`)
}

function runSync(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32', ...opts })
  if (res.status !== 0) {
    const detail = `${cmd} ${args.join(' ')} exit=${res.status} signal=${String(res.signal)} error=${res.error ? (res.error.stack ?? res.error.message) : 'none'}`
    if (logger) { console.error(`[dev-all] 命令失败：${detail}`); logger.error(`命令失败：${detail}`) }
    else console.error(`[dev-all] 命令失败（exit=${res.status}）: ${cmd} ${args.join(' ')}`)
    process.exit(1)
  }
}

/** 端口健康检查：返回 true 表示已有进程在监听（应跳过守护）。 */
function isPortListening(port, host = '127.0.0.1', timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    const done = (ok, why = '') => {
      if (logger && !ok) logger.debug(`端口探测 ${host}:${port} 不可达（${why}）`)
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true, 'connected'))
    socket.once('timeout', () => done(false, 'timeout'))
    socket.once('error', (e) => done(false, e instanceof Error ? e.message : String(e)))
    socket.connect(port, host)
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 等待 DSH 就绪：① 19387 端口已监听；② last-url.txt 已捕获到新 token（非启动前旧值）。
 * DSH 冷启动（pnpm dsh + tsx 全量加载）约 20-40s；就绪前不拉起桌面壳，避免窗口打开即 502。
 */
async function waitForDshReady({ timeoutMs = 90_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  const prevUrl = existsSync(LAST_URL_FILE) ? readFileSync(LAST_URL_FILE, 'utf8').trim() : ''
  let sawPort = false
  while (Date.now() < deadline) {
    if (await isPortListening(DSH_PORT)) {
      sawPort = true
      const now = existsSync(LAST_URL_FILE) ? readFileSync(LAST_URL_FILE, 'utf8').trim() : ''
      if (now !== '' && now !== prevUrl) return { ok: true, reason: '' }
      if (now !== '') {
        // 端口就绪但 last-url 仍是旧 token（外部实例 / 捕获延迟）——不阻塞，代理会自行重试
        return { ok: true, reason: 'last-url 未更新（外部 DSH 或捕获延迟）' }
      }
    } else {
      await sleep(1500)
    }
  }
  return { ok: false, reason: sawPort ? 'last-url 一直未捕获到 token' : '19387 端口始终未监听' }
}

let logger
let store

async function main() {
  // 0) 先保证契约层 / 存储层 / 守卫层已构建（增量编译很快），日志体系才可用
  log('构建 dasep-common / dasep-storage / dasep-core …')
  runSync('node', ['node_modules/typescript/bin/tsc', '-p', 'dasep-common/tsconfig.json'], { cwd: ROOT })
  runSync('node', ['node_modules/typescript/bin/tsc', '-p', 'dasep-storage/tsconfig.json'], { cwd: ROOT })
  runSync('node', ['node_modules/typescript/bin/tsc', '-p', 'dasep-core/tsconfig.json'], { cwd: ROOT })

  // 日志：~/.dasep/logs/<日期>/app.log（scope=dev-all.*），控制台同步
  store = createFileLogStore({ logRoot: getLogRoot() })
  logger = createLogger(store, 'dev-all')
  initDefaultLogger(logger) // 本进程内库代码（dasep-core 等）缺省回落这里（写文件）
  log = (msg) => { console.log(`[dev-all] ${msg}`); logger.info(msg) }
  const logError = (msg) => { console.error(`[dev-all] ${msg}`); logger.error(msg) }

  // 独立模式：只装配 DSH 环境（profile 重建 + session 三包链接），不启动任何进程。
  if (process.argv.includes('--ensure-dsh-env')) {
    ensureDshEnvironment()
    log('DSH 环境装配完成（--ensure-dsh-env 独立模式，不启动进程）。')
    return
  }

  logger.info(`dev-all 启动，DSH 数据目录=${DSH_HOME}`)

  // 1) 先出最新前端产物（DSH 托管的是 dist，必须先 build:web）
  log('构建前端产物（build:web）…')
  runSync('pnpm', ['--dir', DESKTOP_DIR, 'build:web'])

  // 1.5) dasep 宿主（host：装配 ctx 服务 + 挂载 dasep.patch.yml 全部插件 + 初始化编排）。
  //      node 22 直接跑 .ts 源码（host 的相对 import 全带 .ts 后缀），无需编译。
  log('启动 dasep 宿主（host：装配服务 + 挂载 36 插件 + 初始化）…')
  const host = new ProcessGuard({
    name: 'dasep-host',
    command: 'node',
    args: [join(ROOT, 'host', 'bin', 'start-host.ts')],
    cwd: ROOT,
    env: { DASEP_ENV: 'dev' },
    restart: { maxRestarts: 3, backoffMs: 1000 },
    logger: logger.child('dasep-host'),
  })
  host.start()
  guards.push(host)

  // 2) DSH 环境装配（profile 重建 + session 三包链接，幂等）→ 再启动 DSH 托管进程
  ensureDshEnvironment()

  // 2.5) DSH 托管进程（带守卫，崩溃自动重启）
  if (await isPortListening(DSH_PORT)) {
    const pid = findPidOnPort(DSH_PORT)
    if (pid !== null) externalPids.push(pid)
    log(`127.0.0.1:${DSH_PORT} 已有 DSH 在运行（pid=${String(pid)}）—— 跳过守护（使用现有实例；会话退出时会一并停止该实例）`)
  } else {
    log(`启动 DSH 托管进程（127.0.0.1:${DSH_PORT}，崩溃自动重启）…`)
    const dsh = new ProcessGuard({
      name: 'dasep-dsh',
      command: 'pnpm',
      args: ['dsh', '--profile', 'dasep', '--patch', DSH_PATCH],
      cwd: DSH_ROOT,
      // DASEP_CONFIG_DIR：DSH 插件（dasep-tools 工具 API）读它定位 config/app.json（saas.baseUrl 等）
      env: { DSH_HOME, DASEP_CONFIG_DIR: join(ROOT, 'config') },
      restart: { maxRestarts: 8, backoffMs: 1000 },
      logger: logger.child('dasep-dsh'),
      // 捕获 DSH 启动打印的 token URL（形如 `dasep-frontend: http://127.0.0.1:19387/?token=...`），
      // 写入 ~/.dasep/dsh/last-url.txt，供 Tauri 壳启动时读取并导航（桌面壳与浏览器同源 19387）。
      onLine: (stream, line) => {
        const prefixed = `[dasep-dsh] ${line}`
        if (stream === 'stderr') console.error(prefixed)
        else console.log(prefixed)
        if (logger !== undefined) {
          if (stream === 'stderr') logger.warn(line)
          else logger.info(line)
        }
        if (stream === 'stdout' && line.includes('token=')) {
          const m = line.match(/https?:\/\/\S+/)
          if (m !== null) {
            try {
              writeFileSync(LAST_URL_FILE, m[0].trim() + '\n', 'utf8')
              log(`已捕获 DSH 访问地址 → ${LAST_URL_FILE}`)
            } catch (error) {
              modError(`写入 DSH 访问地址失败（${error instanceof Error ? (error.stack ?? error.message) : String(error)}）`)
            }
          }
        }
      },
    })
    dsh.on('giveup', () => logError('DSH 连续崩溃超过上限，已放弃自动重启（检查 patch/配置后重启 dev:all）'))
    dsh.start()
    guards.push(dsh)
  }

  // 3) dasep-desktop 壳（tauri dev；不自动重启，退出即收尾）
  //    先等 DSH 就绪（冷启动约 20-40s），否则窗口打开后 /api 代理会 502；
  //    DSH 已监听 + last-url.txt 已捕获到新 token 才算就绪。
  const ready = await waitForDshReady({ timeoutMs: 90_000 })
  if (!ready.ok) logError(`等待 DSH 就绪超时${ready.reason !== '' ? `（${ready.reason}）` : ''}——仍启动桌面壳，若 /api 502 请检查 DSH 状态后刷新`)
  log('启动 dasep-desktop 壳（pnpm dev：Vite + Tauri 窗口）…')
  const desktop = new ProcessGuard({
    name: 'dasep-desktop',
    command: 'pnpm',
    args: ['--dir', DESKTOP_DIR, 'dev'],
    cwd: ROOT,
    restart: { maxRestarts: 0 },
    logger: logger.child('dasep-desktop'),
  })
  desktop.on('exit', async () => {
    log('桌面壳已退出，正在停止其余子进程 …')
    await stopAll()
    log('全部子进程已停止（host / DSH / 桌面壳）。')
    process.exit(0)
  })
  desktop.start()
  guards.push(desktop)

  log('全部已拉起：宿主(dasep-host) + DSH(dasep-dsh, 19387) + 桌面壳(dasep-desktop)。Ctrl+C 停止全部；日志见 ~/.dasep/logs/<日期>/app.log（scope 分列）。')
}

let stopAllStarted = false
async function stopAll() {
  if (stopAllStarted) return
  stopAllStarted = true
  await Promise.all(guards.map((g) => g.stop().catch((error) => {
    const msg = `停止子进程失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
    console.error(`[dev-all] ${msg}`)
    logger?.error(msg)
  })))
  // 外部复用的实例（如启动前已在跑的 DSH）也要一并停止，保证「关桌面 = 全部退出」
  for (const pid of externalPids) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
      } else {
        process.kill(pid, 'SIGTERM')
      }
      log(`已停止外部实例 pid=${pid}（复用占用）`)
    } catch (error) {
      const msg = `停止外部实例失败 pid=${pid}：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
      console.error(`[dev-all] ${msg}`)
      logger?.error(msg)
    }
  }
  await store?.dispose().catch((error) => {
    console.error(`[dev-all] 日志存储关闭失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  })
}

process.on('SIGINT', async () => {
  log('收到 Ctrl+C，正在停止全部子进程 …')
  await stopAll()
  process.exit(0)
})
process.on('SIGTERM', async () => {
  log('收到 SIGTERM，正在停止全部子进程 …')
  await stopAll()
  process.exit(0)
})

// 独立入口：`node scripts/dev-all.js --ensure-dsh-env` —— 只做 DSH 环境装配（profile 重建 +
// session 三包链接），不启动任何进程；用于「删掉 ~/.dasep 后 / 换机器后」的恢复与验证。
if (process.argv.includes('--ensure-dsh-env')) {
  main().catch(async (error) => {
    console.error('[dev-all] DSH 环境装配失败：', error)
    logger?.error(`DSH 环境装配失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    await store?.dispose()
    process.exit(1)
  })
} else {
  main().catch(async (error) => {
    console.error('[dev-all] 启动失败：', error)
    logger?.error(`启动失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    await store?.dispose()
    process.exit(1)
  })
}
