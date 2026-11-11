/**
 * dev-desktop-medium —— 以「正常权限（MEDIUM/0x2000）」拉起 dasep-desktop 开发壳。
 *
 * 为什么不直接用 `tauri dev`：
 * 2026-11-10 实测，`dasep-desktop\src-tauri\target\debug\dasep-desktop.exe` 这个**具体路径**
 * 上的可执行文件会被外部安全策略钉成 LOW(0x1000) 低完整性进程（本机装有 360 实时防护 +
 * 主动防御，托盘退出后后台服务仍在）。低完整性带来两个必然结果：
 *   1) `Shell_NotifyIcon` 发往 Medium 的 `explorer.exe` 被 UIPI 丢弃 → 托盘图标永远不出现；
 *   2) 它拉起的浏览器同样是 Low，读不到自己的 profile，起来就死 → 用户看到「点了没反应」。
 *
 * 对照实验（同一份 exe、同一个父进程）：原路径 = LOW；同样目录树下的
 * `target\dbg-copy\`、`dist-test\`、`%TEMP%` 副本 = MEDIUM。即换输出目录就正常。
 *
 * 因此本脚本：先把 exe 编出来（仍用原来的 target，保持增量编译速度），再把 exe 复制到
 * `dasep-desktop\.devbuild\` 并以**这个副本**启动 —— 副本路径没有被钉死，进程是 MEDIUM。
 *
 * 代价：Rust 侧不再热编译（改 .rs 需重跑 dev:all），前端仍是 Vite HMR。
 *
 * 用法：由 `scripts/dev-all.js` 调用；也可单独 `node scripts/dev-desktop-medium.js`。
 */
import { execSync, spawn } from 'node:child_process'
import net from 'node:net'
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DESKTOP_DIR = join(ROOT, 'dasep-desktop')
const TAURI_DIR = join(DESKTOP_DIR, 'src-tauri')
const TARGET_DEBUG = join(TAURI_DIR, 'target', 'debug')
const MEDIUM_DIR = join(DESKTOP_DIR, '.devbuild')
const BINARIES = ['dasep-desktop.exe', 'dasep-open-helper.exe']
/** Vite 端口：与 tauri.conf.json 的 devUrl / vite.config.ts 的 strictPort 保持一致。 */
const VITE_PORT = 1420

/** cargo 不在 PATH 时的兜底路径（本机实测位置）。 */
const CARGO_BIN_DIR = 'C:\\Program Files\\Rust stable MSVC 1.99\\bin'

const log = (msg) => console.log(`[dev-desktop-medium] ${msg}`)

/**
 * 结束仍在运行的 `.devbuild` 副本实例。
 *
 * 为什么必须做：Windows 会**独占锁定**正在运行的可执行文件，只要上一轮的副本还活着
 * （比如用户把它点成「隐藏到托盘」、或 dev:all 半路被杀），`copyFileSync` 覆写就会
 * 直接 `EPERM, Permission denied`，整轮启动失败。只杀 `.devbuild` 路径下的实例，
 * 不动用户在 `target\debug` 下用 cargo 手起的进程。
 */
function stopDevbuildInstances() {
  const escaped = MEDIUM_DIR.replaceAll("'", "''")
  // 用 -ErrorAction SilentlyContinue + Where-Object 过滤路径，避免误杀同名但不同路径的进程。
  const script =
    `Get-Process -Name dasep-desktop,dasep-open-helper -ErrorAction SilentlyContinue | ` +
    `Where-Object { $_.Path -like '${escaped}*' } | ` +
    `ForEach-Object { $pid0 = $_.Id; $_.Kill(); "已结束旧副本实例 pid=$pid0 $($_.Path)" }`
  return new Promise((resolve) => {
    const child = spawn(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { stdio: 'inherit' },
    )
    child.on('exit', () => resolve())
    child.on('error', () => resolve())
  })
}

/** 复制失败时重试：文件句柄解锁有延迟（杀进程后通常几十毫秒内释放）。 */
async function copyWithRetry(source, target, attempts = 20, delayMs = 300) {
  let lastError = null
  for (let i = 0; i < attempts; i += 1) {
    try {
      if (existsSync(target)) rmSync(target, { force: true })
      copyFileSync(source, target)
      return
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
  throw lastError
}

/** 兜底：按进程名结束（有些低完整性实例读不到 Path，只能按名字下手）。 */
function killByName() {
  const names = BINARIES.map((n) => n.replace(/\.exe$/i, ''))
  const script = names
    .map((n) => `taskkill /F /IM ${n}.exe /T 2>$null | Out-Null`)
    .join('; ')
  return new Promise((resolve) => {
    const child = spawn('cmd', ['/c', script], { stdio: 'ignore' })
    child.on('exit', () => resolve())
    child.on('error', () => resolve())
  })
}

/**
 * 复制一个产物；首次 EPERM 时先按进程名清场再重试。
 * 之所以分成两段而不是一开始就 taskkill：正常路径下不该动用户在其他目录手起的实例，
 * 只有「确实被占用」才升级到按名强杀。
 */
async function copyBinary(source, target, name) {
  try {
    await copyWithRetry(source, target, 4, 250)
    return
  } catch (error) {
    log(`复制 ${name} 首次失败（${error?.code ?? 'EPERM'}），按进程名结束占用实例后重试…`)
  }
  await killByName()
  await copyWithRetry(source, target, 20, 300)
}

/** 子进程环境：把 cargo 目录补进 PATH。 */
function envWithCargo() {
  const env = { ...process.env }
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path'
  const current = env[pathKey] ?? ''
  if (/[\\/]Rust stable MSVC/.test(current) === false && existsSync(CARGO_BIN_DIR)) {
    env[pathKey] = `${CARGO_BIN_DIR};${current}`
  }
  return env
}

/** 跑一个命令并把它作为 Promise 等完（输出直接继承到终端）。 */
function run(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options })
    child.on('exit', (code) => resolve(code ?? 1))
    child.on('error', (error) => {
      log(`启动失败：${command} ${args.join(' ')} —— ${error.message}`)
      resolve(1)
    })
  })
}

/**
 * 某个端口上是否有进程在监听。
 *
 * ⚠️ 不能用 `netstat -ano` 解析：本机实测 Vite 只绑定 `[::1]:1420`（IPv6 回环），
 * netstat 的启动输出里**根本不出现这一行**（Get-NetTCPConnection 才看得到），
 * 于是「端口被占用」被判成「空闲」，Vite 二次启动报 EADDRINUSE。改为真连一次。
 */
function isListening(port) {
  const tryHost = (host) =>
    new Promise((resolve) => {
      const socket = net.connect({ host, port })
      const done = (value) => {
        socket.removeAllListeners()
        socket.destroy()
        resolve(value)
      }
      socket.setTimeout(800)
      socket.once('connect', () => done(true))
      socket.once('timeout', () => done(false))
      socket.once('error', () => done(false))
    })
  return (async () => (await tryHost('127.0.0.1')) || (await tryHost('::1')))()
}

/** 取监听该端口的 pid（走 Get-NetTCPConnection，netstat 看不到 IPv6 回环监听）。 */
function findPidOnPort(port) {
  const psCommand =
    `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue ` +
    '| Select-Object -First 1 -ExpandProperty OwningProcess'
  try {
    const out = execSync(
      `powershell -NoProfile -NonInteractive -Command "${psCommand}"`,
      { encoding: 'utf8', windowsHide: true },
    ).trim()
    const pid = Number(out.split(/\s+/).pop())
    return Number.isFinite(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/**
 * 保证 1420 空闲再起 Vite。
 *
 * 为什么必须有这一步：Vite 配了 strictPort，1420 被上一轮残留的 Vite 占着时会直接
 * `EADDRINUSE → [ELIFECYCLE] Command failed with exit code 1`，而 dev-all 把这段
 * 子进程失败当成整体启动失败（用户看到的就是「起不来」，但端口上其实还跑着一个旧前端）。
 * 这里只清理**占用该端口的进程**，并把结果打出来，避免静默踩坑。
 */
async function ensurePortFree(port) {
  if ((await isListening(port)) === false) return true
  const pid = findPidOnPort(port)
  log(`端口 ${port} 已被占用${pid === null ? '' : `（pid=${pid}，多半是上一轮残留的 Vite）`}，先结束它…`)
  if (pid !== null) {
    try {
      execSync(`taskkill /F /PID ${pid} /T`, { stdio: 'ignore', windowsHide: true })
    } catch (error) {
      log(`结束 pid=${pid} 失败：${error.message}`)
    }
  }
  for (let i = 0; i < 25; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    if ((await isListening(port)) === false) {
      log(`端口 ${port} 已释放`)
      return true
    }
  }
  log(`端口 ${port} 仍被占用，Vite 无法启动`)
  return false
}

/** 等 Vite 真正开始监听（超过时限说明它已经挂了，不该继续起壳）。 */
async function waitPortListening(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isListening(port)) return true
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return false
}

async function main() {
  // 1) Vite（前端 HMR）—— tauri dev 原本会代跑 beforeDevCommand，这里自己起。
  //    先确认 1420 空闲：strictPort 下被残留 Vite 占住会 EADDRINUSE → 整链「起不来」。
  if ((await ensurePortFree(VITE_PORT)) === false) {
    process.exit(1)
  }
  log('启动 Vite（pnpm dev:web）…')
  const vite = spawn('pnpm', ['--dir', DESKTOP_DIR, 'dev:web'], { stdio: 'inherit', shell: true })
  // Vite 起不来就没有前端可加载，继续起壳只会得到一个白/空窗口，直接判失败。
  if ((await waitPortListening(VITE_PORT)) === false) {
    log(`Vite 未能在 ${VITE_PORT} 上监听（多半是启动报错，见上方输出），不启动桌面壳`)
    try {
      vite.kill()
    } catch {}
    process.exit(1)
  }

  let app = null
  let shuttingDown = false
  /**
   * 结束一个子进程及其整棵进程树。
   *
   * ⚠️ 不能只用 `.kill()`：Vite 是以 `shell: true` 起的（`pnpm` → cmd → node vite.js），
   * `.kill()` 只杀掉 cmd 包装层，孙进程 `vite.js` 继续活着并占着 1420 —— 下次启动就
   * always「端口已被占用」+「旧 exe 被锁 EPERM」。所以统一走 `taskkill /T`。
   */
  const killTree = (child) => {
    if (child === null || child.exitCode !== null || child.pid === undefined) return
    if (process.platform === 'win32') {
      try {
        execSync(`taskkill /F /T /PID ${child.pid}`, { stdio: 'ignore', windowsHide: true })
      } catch {}
      return
    }
    try {
      child.kill()
    } catch {}
  }
  const stopAll = () => {
    if (shuttingDown) return
    shuttingDown = true
    killTree(app)
    killTree(vite)
  }
  process.on('SIGINT', () => {
    stopAll()
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    stopAll()
    process.exit(0)
  })

  // 2) 编译（沿用原 target，保持增量；产物随后复制到 .devbuild 再启动）
  log('编译 Rust 壳（cargo build --no-default-features）…')
  const cargoCode = await run('cargo', ['build', '--no-default-features'], {
    cwd: TAURI_DIR,
    env: envWithCargo(),
  })
  if (cargoCode !== 0) {
    log(`编译失败（exit ${cargoCode}），不启动桌面壳`)
    stopAll()
    process.exit(cargoCode)
  }

  // 3) 复制到未被低完整性策略钉住的路径
  //    先清掉上一轮的副本实例：运行中的 exe 被 Windows 独占锁定，覆写会 EPERM。
  await stopDevbuildInstances()
  mkdirSync(MEDIUM_DIR, { recursive: true })
  for (const name of BINARIES) {
    const source = join(TARGET_DEBUG, name)
    if (!existsSync(source)) {
      log(`缺少构建产物：${source}`)
      stopAll()
      process.exit(1)
    }
    const target = join(MEDIUM_DIR, name)
    try {
      await copyBinary(source, target, name)
    } catch (error) {
      log(
        `复制 ${name} 失败（旧实例仍在占用，请从托盘右键「退出」后重跑）：${error.message}`,
      )
      stopAll()
      process.exit(1)
    }
  }

  // 4) 以副本启动（MEDIUM）
  const exe = join(MEDIUM_DIR, 'dasep-desktop.exe')
  log(`启动桌面壳（MEDIUM 副本）：${exe}`)
  app = spawn(exe, [], { cwd: DESKTOP_DIR, stdio: 'inherit' })

  const code = await new Promise((resolve) => {
    app.on('exit', (value) => resolve(value ?? 0))
    app.on('error', (error) => {
      log(`桌面壳启动失败：${error.message}`)
      resolve(1)
    })
  })
  log(`桌面壳已退出（exit ${code}）`)
  stopAll()
  process.exit(code)
}

main().catch((error) => {
  log(`未捕获错误：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  process.exit(1)
})
