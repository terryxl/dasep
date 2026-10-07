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
 * （~/.dasep/logs/<日期>/app.log，scope=dev-all / dev-all.host / dev-all.dsh /
 * dev-all.desktop），控制台同步输出。
 *
 * 用法：仓库根 `pnpm dev:all`（或 `node ./scripts/dev-all.js`）。
 */
import { spawnSync } from 'node:child_process'
import net from 'node:net'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger, getLogRoot } from 'dasep-common'
import { createFileLogStore } from 'dasep-storage'
import { ProcessGuard } from '../dasep-core/dist/process/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_ROOT = join(ROOT, 'vendor', 'deepseek-harness')
const DESKTOP_DIR = join(ROOT, 'dasep-desktop')
const DSH_HOME = join(homedir(), '.dasep', 'dsh')
const DSH_PATCH = join(ROOT, 'dasep-desktop', 'host', 'dasep-frontend.patch.yml')
const DSH_PORT = 19387

const guards = []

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
  log = (msg) => { console.log(`[dev-all] ${msg}`); logger.info(msg) }
  const logError = (msg) => { console.error(`[dev-all] ${msg}`); logger.error(msg) }

  logger.info(`dev-all 启动，DSH 数据目录=${DSH_HOME}`)

  // 1) 先出最新前端产物（DSH 托管的是 dist，必须先 build:web）
  log('构建前端产物（build:web）…')
  runSync('pnpm', ['--dir', DESKTOP_DIR, 'build:web'])

  // 1.5) dasep 宿主（host：装配 ctx 服务 + 挂载 dasep.patch.yml 全部插件 + 初始化编排）。
  //      node 22 直接跑 .ts 源码（host 的相对 import 全带 .ts 后缀），无需编译。
  log('启动 dasep 宿主（host：装配服务 + 挂载 36 插件 + 初始化）…')
  const host = new ProcessGuard({
    name: 'host',
    command: 'node',
    args: [join(ROOT, 'host', 'bin', 'start-host.ts')],
    cwd: ROOT,
    env: { DASEP_ENV: 'dev' },
    restart: { maxRestarts: 3, backoffMs: 1000 },
    logger: logger.child('host'),
  })
  host.start()
  guards.push(host)

  // 2) DSH 托管进程（带守卫，崩溃自动重启）
  if (await isPortListening(DSH_PORT)) {
    log(`127.0.0.1:${DSH_PORT} 已有 DSH 在运行 —— 跳过守护（使用现有实例）`)
  } else {
    log(`启动 DSH 托管进程（127.0.0.1:${DSH_PORT}，崩溃自动重启）…`)
    const dsh = new ProcessGuard({
      name: 'dsh',
      command: 'pnpm',
      args: ['dsh', '--profile', 'dasep', '--patch', DSH_PATCH],
      cwd: DSH_ROOT,
      env: { DSH_HOME },
      restart: { maxRestarts: 8, backoffMs: 1000 },
      logger: logger.child('dsh'),
    })
    dsh.on('giveup', () => logError('DSH 连续崩溃超过上限，已放弃自动重启（检查 patch/配置后重启 dev:all）'))
    dsh.start()
    guards.push(dsh)
  }

  // 3) dasep-desktop 壳（tauri dev；不自动重启，退出即收尾）
  log('启动 dasep-desktop 壳（pnpm dev：Vite + Tauri 窗口）…')
  const desktop = new ProcessGuard({
    name: 'desktop',
    command: 'pnpm',
    args: ['--dir', DESKTOP_DIR, 'dev'],
    cwd: ROOT,
    restart: { maxRestarts: 0 },
    logger: logger.child('desktop'),
  })
  desktop.on('exit', async () => {
    log('桌面壳已退出，正在停止其余子进程 …')
    await stopAll()
  })
  desktop.start()
  guards.push(desktop)

  log('全部已拉起：宿主(host) + DSH(19387) + 桌面壳。Ctrl+C 停止全部；日志见 ~/.dasep/logs/<日期>/app.log（宿主/DSH/桌面壳 scope 分列）。')
}

async function stopAll() {
  await Promise.all(guards.map((g) => g.stop().catch((error) => {
    const msg = `停止子进程失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
    console.error(`[dev-all] ${msg}`)
    logger?.error(msg)
  })))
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

main().catch(async (error) => {
  console.error('[dev-all] 启动失败：', error)
  logger?.error(`启动失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  await store?.dispose()
  process.exit(1)
})
