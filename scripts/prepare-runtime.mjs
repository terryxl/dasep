#!/usr/bin/env node
/**
 * 运行时依赖准备（构建期固化 + dev 自举）—— P2。
 *
 * 真源 = **仓库根目录** `runtime-dependencies.yml`（不是 config/，那是会被播种到
 * ~/.dasep/config/ 的用户运行时配置）。本脚本读它，产出运行期唯一消费的 `runtime.json`。
 *
 * 用法：
 *   node scripts/prepare-runtime.mjs --emit              # 只编译清单（毫秒级，dev-all 每次启动调）
 *   node scripts/prepare-runtime.mjs --emit --install    # 编译 + 建 venv/装 core 包（可后台）
 *   node scripts/prepare-runtime.mjs --verify            # 隔离 PATH 跑 probe，验证 payload 不依赖系统
 *   node scripts/prepare-runtime.mjs --payload [dir]     # 阶段 A：收集静态资源进 payload（默认 .build/runtime-payload/resources）
 *
 * 设计约束：
 *  - `--emit` **绝不联网、绝不阻塞启动**：只做 yml → 校验 → 写 runtime.json / status。
 *  - `--install` 才联网，由 bootstrap 后台 spawn，失败只写 status，不影响主程序。
 *  - 幂等：digest 相同且 core 能力 ready → 零操作；版本变化 → 新建 digest 目录，旧目录保留。
 *  - 不碰系统 Python / 全局 PATH：venv 落在用户可写根 ~/.dasep/runtime/<slot>/<digest>/。
 *  - 不下载 chromium：真源里 playwright 的 postInstall=none，复用系统 Chrome/Edge。
 *
 * ★ node / pnpm 版本来自 vendor 声明（>=24.9.0 / 11.28.5），不是本机 `node -v`；
 *   validateManifest() 与 tests/runtime-dependencies.test.mjs 都会校验 source 锚点。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, copyFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import { basename, dirname, join, resolve, relative, extname } from 'node:path'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const yaml = require('js-yaml')
const ROOT = resolve(import.meta.dirname, '..')
const SRC = join(ROOT, 'runtime-dependencies.yml')
/**
 * tauri.conf.json#bundle.resources 指向这个目录；**Tauri 的 build script 在编译期就检查
 * 路径存在**（实测 `cargo check` 报 `resource path ... doesn't exist`），所以 --emit 必须
 * 保证它存在，否则 dev 下连壳都编不过。这里只写一个 runtime.json（毫秒级），
 * 真正的资源收集由 --payload 触发，避免 dev 每次启动复制几千个文件。
 */
const DEFAULT_PAYLOAD = join(ROOT, '.build/runtime-payload/resources')

const R = await import(pathToFileURL(join(ROOT, 'dasep-common/dist/runtime/index.js')).href)
const { validateManifest, manifestDigest, digestInput, normalizedPackages, resolveCapability, resolveAllCapabilities,
  clearProbeCache, defaultRuntimeRoot, runtimeSlot, createNodeRuntimeIO } = R

const args = new Set(process.argv.slice(2))
const argValue = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

function log(msg) { console.log(`[prepare-runtime] ${msg}`) }
function warn(msg) { console.warn(`[prepare-runtime] ⚠ ${msg}`) }

/** 读真源并校验；失败列出全部问题后退出（不静默降级）。 */
function readManifest() {
  if (!existsSync(SRC)) throw new Error(`缺少真源 ${SRC}（应位于仓库根目录，不是 config/）`)
  const raw = yaml.load(readFileSync(SRC, 'utf8'))
  const r = validateManifest(raw)
  if (!r.ok) throw new Error(`真源校验失败：\n  - ${r.errors.join('\n  - ')}`)
  return r.value
}

/** 用户运行时根：<dataRoot>/runtime/<platform>-<arch>/<digest>/ */
function runtimeRootOf(manifest, io) {
  return defaultRuntimeRoot(manifest, io, runtimeSlot(io))
}

function sha256(text) { return createHash('sha256').update(text).digest('hex') }

/**
 * runtime.json：对齐 vendor `runtime.json` 契约（platform / arch / payloadDigest / components），
 * 内嵌校验通过的 manifest —— loadRuntimeManifest() 会优先取 .manifest 字段。
 */
function buildRuntimeJson(manifest, io) {
  const coreCaps = Object.entries(manifest.capabilities).filter(([, c]) => c.bundle === 'core')
  const pythonPackages = coreCaps.flatMap(([, c]) => normalizedPackages(c).map((p) => ({
    name: p.name,
    ...(p.version ? { version: p.version } : {}),
    ...(p.postInstall ? { postInstall: p.postInstall } : {}),
  })))
  return {
    desktopVersion: '0.1.0',
    source: 'runtime-dependencies.yml',
    generatedAt: new Date().toISOString(),
    platform: io.platform,
    arch: io.arch,
    manifestDigest: manifestDigest(manifest),
    // 与 manifestDigest 同源：只哈希影响安装结果的字段，改 probe/comment 不触发重装
    payloadDigest: sha256(JSON.stringify(digestInput(manifest))),
    components: Object.fromEntries(Object.entries(manifest.runtimes).map(([k, v]) => [k, {
      version: v.version,
      ...(v.source ? { source: v.source } : {}),
      bundle: v.bundle,
    }])),
    pythonPackages,
    manifest,
  }
}

/** 写 runtime.json 到用户根（loadRuntimeManifest 的默认候选）+ 可选 payload 目录。 */
function emit(manifest, io, payloadDir) {
  const json = buildRuntimeJson(manifest, io)
  const text = JSON.stringify(json, null, 2) + '\n'
  const userRuntimeDir = io.join(io.dataRoot, 'runtime')
  mkdirSync(userRuntimeDir, { recursive: true })
  const userFile = join(userRuntimeDir, 'runtime.json')
  writeFileSync(userFile, text, 'utf8')
  log(`runtime.json → ${userFile}（digest=${json.manifestDigest}）`)
  // 无条件保证 tauri bundle.resources 的路径存在（编译期校验），且内容与用户根一致。
  // 不复制其它资源 —— 那是 --payload 的职责。
  mkdirSync(DEFAULT_PAYLOAD, { recursive: true })
  writeFileSync(join(DEFAULT_PAYLOAD, 'runtime.json'), text, 'utf8')
  if (payloadDir && resolve(payloadDir) !== DEFAULT_PAYLOAD) {
    mkdirSync(payloadDir, { recursive: true })
    writeFileSync(join(payloadDir, 'runtime.json'), text, 'utf8')
    log(`payload runtime.json → ${join(payloadDir, 'runtime.json')}`)
  }
  return json
}

/** 能力状态落盘：runtime-status.json（供 UI 与 resolveCapability 的 capabilityReady 读取）。 */
function writeStatus(manifest, io, root, extra = {}) {
  clearProbeCache()
  const statuses = resolveAllCapabilities({ manifest, io, dev: isDev() })
  const body = {
    digest: manifestDigest(manifest),
    slot: runtimeSlot(io),
    updatedAt: new Date().toISOString(),
    capabilities: Object.fromEntries(statuses.map((s) => [s.id, {
      state: s.state,
      missing: s.missing,
      ...(s.hint ? { hint: s.hint } : {}),
      ...(s.runtime ? { runtime: { source: s.runtime.source, executable: s.runtime.executable } } : {}),
    }])),
    ...extra,
  }
  const dir = io.join(io.dataRoot, 'runtime')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'runtime-status.json'), JSON.stringify(body, null, 2) + '\n', 'utf8')
  return body
}

function isDev() {
  const env = process.env.DASEP_ENV ?? process.env.NODE_ENV ?? ''
  return env === 'dev' || env === 'development' || !process.env.DASEP_RESOURCE_DIR
}

/** 找可用来建 venv 的系统 python（**仅 dev** 允许回落；release 一律用 payload 里的内置解释器）。 */
function systemPython(io) {
  // release 干净机本来就没有系统 Python，且联网 pip 违反「断网装完即用」；
  // 回落只会导致「装得上但装的是另一个解释器」的假成功，故直接拒绝。
  if (!isDev()) return null
  for (const cmd of io.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']) {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    if (r.status === 0) return cmd
  }
  return null
}

/** 建 venv + 装 core 包。返回 { ok, note }，任何失败都不抛给启动流程。 */
function installCore(manifest, io, root) {
  clearProbeCache()
  const core = Object.entries(manifest.capabilities).filter(([, c]) => c.bundle === 'core')
  // ★ 不能硬编码 dev:true —— release 下会放行系统解释器回落，把「干净机缺依赖」
  //   误判成 ready（装完即用的假成功）。dev 才允许回落 + 联网 pip。
  const dev = isDev()
  const already = core.every(([id]) => resolveCapability(id, { manifest, io, dev }).state === 'ready')
  if (already) return { ok: true, note: 'core 能力已就绪，跳过安装（随包 payload 已带内置 Python 与离线 wheel）' }

  const venvDir = io.join(root, 'dependencies', 'python')
  const venvPy = io.platform === 'win32'
    ? io.join(venvDir, 'Scripts', 'python.exe')
    : io.join(venvDir, 'bin', 'python')
  if (!io.exists(venvPy)) {
    const base = systemPython(io)
    if (!base) {
      return dev
        ? { ok: false, note: '找不到系统 python，无法创建 venv；可设 DASEP_PYTHON_EXECUTABLE 指向已有解释器' }
        : { ok: false, note: 'release 形态缺少随包内置 Python（dependencies/python/python.exe），禁止回落系统解释器或联网 pip。请检查 payload 是否被 bootstrap 复制到 ~/.dasep/runtime/<slot>/<digest>/' }
    }
    log(`创建 venv：${venvDir}（基于 ${base}）`)
    const r = spawnSync(base, ['-m', 'venv', venvDir], { encoding: 'utf8', windowsHide: true, timeout: 180_000 })
    if (r.status !== 0) return { ok: false, note: `python -m venv 失败：${String(r.stderr ?? '').slice(0, 400)}` }
  }
  if (!io.exists(venvPy)) return { ok: false, note: `venv 解释器未生成：${venvPy}` }

  const pkgs = core.flatMap(([, c]) => normalizedPackages(c))
  const specs = pkgs.map((p) => (p.version ? `${p.name}==${p.version}` : p.name))
  if (specs.length === 0) return { ok: true, note: '真源未声明 core Python 包，无需 pip' }
  log(`安装 core 包：${specs.join(' ')}`)
  const r = spawnSync(venvPy, ['-m', 'pip', 'install', ...specs], {
    encoding: 'utf8', windowsHide: true, timeout: 600_000,
  })
  if (r.status !== 0) return { ok: false, note: `pip install 失败：${String(r.stderr ?? r.stdout ?? '').slice(0, 600)}` }
  // postInstall=none 的包（playwright）明确跳过 install chromium；系统 Chrome/Edge 由 main.py 探测。
  const skipped = pkgs.filter((p) => p.postInstall === 'none').map((p) => p.name)
  return { ok: true, note: `已安装 ${specs.join(', ')}${skipped.length ? `；跳过 ${skipped.join(',')} 的浏览器下载（复用系统 Chrome/Edge）` : ''}` }
}

/** 阶段 A：把清单声明的静态资源收集进 payload（不做 node_modules / .venv）。 */
function collectResources(manifest, payloadDir) {
  const SKIP = new Set(['node_modules', '.venv', '__pycache__', 'target', '.git'])
  // ★ 必须含 .ts/.tsx：host 插件由 DSH 以 file:// 直接加载 .ts 源码，
  //   release 也要带；模块前端/后端产物是 .js，但技能与 host 源码是 .ts。
  const EXTS = new Set(['.py', '.md', '.json', '.yaml', '.yml', '.txt', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.css', '.html', '.svg', '.png'])
  let files = 0
  const walk = (from, to) => {
    if (!existsSync(from)) return
    const st = statSync(from)
    if (st.isDirectory()) {
      for (const e of readdirSync(from, { withFileTypes: true })) {
        if (SKIP.has(e.name)) continue
        walk(join(from, e.name), join(to, e.name))
      }
    } else if (st.isFile() && (EXTS.has(extname(from).toLowerCase()) || basename(from) === 'SKILL.md')) {
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
      files++
    }
  }
  for (const r of manifest.resources) {
    if (r.from.includes('<module>')) {
      // 占位符：展开 dasep-modules/<module>/skills/ 目录
      const base = join(ROOT, 'dasep-modules')
      if (!existsSync(base)) continue
      for (const id of readdirSync(base, { withFileTypes: true })) {
        if (!id.isDirectory()) continue
        const from = join(base, id.name, 'skills')
        if (existsSync(from)) walk(from, join(payloadDir, r.to, id.name))
      }
      continue
    }
    walk(join(ROOT, r.from), join(payloadDir, r.to))
  }
  return files
}

function verify(manifest, io) {
  clearProbeCache()
  const statuses = resolveAllCapabilities({ manifest, io, dev: false })
  const bad = statuses.filter((s) => s.state === 'missing')
  return { ok: bad.length === 0, statuses }
}

// ---------------- 主流程 ----------------
const manifest = readManifest()
const io = createNodeRuntimeIO()
const root = runtimeRootOf(manifest, io)
// --payload 可带目录参数；不带就用 tauri.conf.json#bundle.resources 指向的默认目录。
const payloadFlag = process.argv.indexOf('--payload')
const payloadDir = payloadFlag >= 0
  ? resolve(process.argv[payloadFlag + 1] && !process.argv[payloadFlag + 1].startsWith('--')
      ? process.argv[payloadFlag + 1]
      : DEFAULT_PAYLOAD)
  : undefined
const json = emit(manifest, io, payloadDir)

if (payloadDir) {
  const n = collectResources(manifest, payloadDir)
  log(`payload 静态资源 ${n} 个 → ${payloadDir}`)
}

if (args.has('--install')) {
  mkdirSync(root, { recursive: true })
  const r = installCore(manifest, io, root)
  log(r.ok ? `安装完成：${r.note}` : `安装未完成：${r.note}`)
  writeStatus(manifest, io, root, { lastInstall: r })
} else if (args.has('--verify')) {
  const v = verify(manifest, io)
  for (const s of v.statuses) log(`  ${s.id}: ${s.state}${s.missing.length ? ` (${s.missing[0]})` : ''}`)
  if (!v.ok) { warn('verify 未通过：release 形态仍有 core 能力缺失'); process.exitCode = 1 }
} else {
  // 默认（dev-all 调用）：只刷新状态，不联网、不安装、不阻塞启动
  writeStatus(manifest, io, root)
  const statuses = resolveAllCapabilities({ manifest, io, dev: isDev() })
  const missing = statuses.filter((s) => s.state === 'missing')
  log(`能力状态：${statuses.length} 项，缺失 ${missing.length} 项${missing.length ? `（${missing.map((s) => s.id).join(', ')}）` : ''}`)
}
