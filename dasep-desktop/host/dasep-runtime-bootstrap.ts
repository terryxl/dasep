/**
 * dasep-runtime-bootstrap —— 运行时依赖首启自举 + 状态 RPC（P2，P3 注入 env 后自动生效）。
 *
 * 真源：仓库根 `runtime-dependencies.yml` → `scripts/prepare-runtime.mjs` 产出
 * `~/.dasep/runtime/runtime.json` 与 `runtime-status.json`。本插件**不重复实现解析逻辑**，
 * 只负责：
 *  1. 非阻塞地检查状态、必要时后台跑一次 `--emit --install`（dev 首次启动自动装 core 包）；
 *  2. release 形态：`DASEP_RESOURCE_DIR` / `DASEP_BUNDLED_RUNTIME` 存在时把只读 payload
 *     复制到用户可写根（Program Files 不能原地写 venv），完成后刷新状态；
 *  3. 挂 `/api/dasep-runtime` 前缀 RPC：status / install / verify，供设置页展示与手动重试。
 *
 * ★ 全程不阻塞聊天首屏：apply 的 sync 段只注册路由 + 排一个 setTimeout 后台任务；
 *   任何安装失败只写 runtime-status.json 的 lastInstall，主程序、历史渲染照常。
 * ★ 不碰系统 Python / 全局 PATH：venv 只落在 ~/.dasep/runtime/<slot>/<digest>/。
 * ★ 禁止递归删用户目录：digest 变化只新建目录，旧目录保留待回收（沿用删除铁律）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'

export const name = 'dasep-runtime-bootstrap'
export const inject = ['webServer', 'connection']

const CHANNEL = 'dasep-runtime'
/** 本文件位于 <root>/dasep-desktop/host/，与 dasep-module-backend.ts 同口径。 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const PREPARE_SCRIPT = join(ROOT, 'scripts', 'prepare-runtime.mjs')
const DATA_ROOT = process.env.DASEP_DATA_ROOT ?? join(homedir(), '.dasep')
const RUNTIME_DIR = join(DATA_ROOT, 'runtime')
const STATUS_FILE = join(RUNTIME_DIR, 'runtime-status.json')
const MANIFEST_FILE = join(RUNTIME_DIR, 'runtime.json')

interface Envelope {
  type: 'client-request'
  rpcId: string
  method: string
  args: Record<string, unknown>
}

function respond(res: ServerResponse, rpcId: string, result: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'server-response', rpcId, result }))
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((done) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      if (chunks.reduce((n, b) => n + b.length, 0) > 256 * 1024) { done(null); return }
      chunks.push(c)
    })
    req.on('end', () => done(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => done(null))
  })
}

function parseEnvelope(raw: string): Envelope | null {
  let v: unknown
  try { v = JSON.parse(raw) } catch { return null }
  if (!v || typeof v !== 'object') return null
  const m = v as Record<string, unknown>
  if (m.type !== 'client-request' || typeof m.method !== 'string' || typeof m.rpcId !== 'string') return null
  const payload = m.payload && typeof m.payload === 'object' ? (m.payload as Record<string, unknown>) : {}
  const args = payload.args && typeof payload.args === 'object' ? (payload.args as Record<string, unknown>) : {}
  return { type: 'client-request', rpcId: m.rpcId, method: m.method, args }
}

function readStatus(): Record<string, unknown> | null {
  try { return JSON.parse(readFileSync(STATUS_FILE, 'utf8')) as Record<string, unknown> } catch { return null }
}

/** 跑一次 prepare-runtime.mjs；超时/失败都不抛，返回结构化结果。 */
function runPrepare(extra: string[], timeoutMs = 600_000): Promise<{ ok: boolean; output: string }> {
  return new Promise((done) => {
    if (!existsSync(PREPARE_SCRIPT)) {
      done({ ok: false, output: `缺少脚本 ${PREPARE_SCRIPT}` })
      return
    }
    const child = spawn(process.execPath, [PREPARE_SCRIPT, '--emit', ...extra], {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    })
    let output = ''
    const timer = setTimeout(() => { child.kill(); done({ ok: false, output: `${output}\n超时（${timeoutMs}ms）` }) }, timeoutMs)
    child.stdout?.on('data', (c: Buffer) => { output += c.toString() })
    child.stderr?.on('data', (c: Buffer) => { output += c.toString() })
    child.on('error', (e) => { clearTimeout(timer); done({ ok: false, output: e.message }) })
    child.on('close', (code) => { clearTimeout(timer); done({ ok: code === 0, output }) })
  })
}

/** 写一条 lastBootstrap 到状态文件（失败隔离，不覆盖能力状态）。 */
function noteStatus(note: string): void {
  try {
    const cur = readStatus() ?? {}
    mkdirSync(RUNTIME_DIR, { recursive: true })
    writeFileSync(STATUS_FILE, JSON.stringify({ ...cur, lastBootstrap: { at: new Date().toISOString(), note } }, null, 2) + '\n', 'utf8')
  } catch { /* 状态不可写不影响运行 */ }
}

/**
 * release：把只读 payload 复制到用户可写根。
 * 只在 `DASEP_RESOURCE_DIR`/`DASEP_BUNDLED_RUNTIME` 存在且目标 digest 目录尚不存在时执行；
 * 用 .staging-<ts> 原子 rename（不做递归删除），用户显式 DASEP_RUNTIME_ROOT 时完全跳过。
 */
function copyBundledPayload(): string | null {
  const resourceDir = process.env.DASEP_RESOURCE_DIR
  if (!resourceDir) return null
  const bundled = process.env.DASEP_BUNDLED_RUNTIME ?? resourceDir
  const srcRuntimeJson = join(bundled, 'runtime.json')
  if (!existsSync(srcRuntimeJson)) return `payload 缺少 ${srcRuntimeJson}`
  if (process.env.DASEP_RUNTIME_ROOT) return '用户显式指定 DASEP_RUNTIME_ROOT，跳过复制'
  let digest = 'unknown'
  try { digest = String((JSON.parse(readFileSync(srcRuntimeJson, 'utf8')) as { manifestDigest?: string }).manifestDigest ?? 'unknown') } catch { /* 用 unknown */ }
  const slot = `${process.platform}-${process.arch}`
  const target = join(RUNTIME_DIR, slot, digest)
  const depsSrc = join(bundled, 'dependencies')
  const targetDeps = join(target, 'dependencies')

  /**
   * ★ 幂等不能只看「dependencies 目录存在」：dev 装过 venv 的机器、或旧版 payload
   *   （只有静态资源、没内置 node/python）都会留下这个目录，但 manifestDigest 没变
   *   ⇒ 旧判断直接跳过，干净机上 resolveRuntime 找不到随包解释器。
   *   改为按「物料锁声明的关键文件」判定齐备；缺则**增量补齐**（覆盖同名，绝不删旧目录）。
   */
  const keyFiles = ['node/node.exe', 'python/python.exe', 'pnpm/bin/pnpm.cjs']
  const isComplete = () => keyFiles.every((f) => existsSync(join(targetDeps, ...f.split('/'))))
  if (existsSync(target) && isComplete()) return `digest=${digest} 内置运行时齐备，零操作`
  if (!existsSync(depsSrc)) return `payload 缺少 ${depsSrc}（内置 node/python/pnpm 未随包）`

  if (existsSync(target)) {
    try {
      cpSync(depsSrc, targetDeps, { recursive: true, force: true })
      return `digest=${digest} 已存在但缺内置运行时，已增量补齐到 ${targetDeps}`
    } catch (e) {
      return `payload 增量补齐失败：${e instanceof Error ? e.message : String(e)}`
    }
  }

  const staging = join(RUNTIME_DIR, `.staging-${Date.now().toString(36)}`)
  try {
    mkdirSync(staging, { recursive: true })
    cpSync(depsSrc, join(staging, 'dependencies'), { recursive: true })
    mkdirSync(RUNTIME_DIR, { recursive: true })
    // 原子切换；rename 失败时 staging 保留供排障，旧 digest 目录不删
    mkdirSync(dirname(target), { recursive: true })
    renameSync(staging, target)
    return `payload 已复制到 ${target}`
  } catch (e) {
    return `payload 复制失败：${e instanceof Error ? e.message : String(e)}`
  }
}

/** 后台首启任务：release 复制 → 刷新状态 → 缺 core 时自动装（dev 默认开）。 */
async function bootstrapAsync(): Promise<void> {
  const copied = copyBundledPayload()
  if (copied) noteStatus(copied)
  const status = readStatus()
  const caps = (status?.capabilities ?? {}) as Record<string, { state?: string }>
  const missing = Object.entries(caps).filter(([, v]) => v.state === 'missing').map(([k]) => k)
  const autoInstall = process.env.DASEP_RUNTIME_AUTO_INSTALL !== '0'
  if (missing.length === 0 || !autoInstall) {
    noteStatus(missing.length === 0 ? 'core 依赖已就绪，零操作' : `自动安装已关闭（DASEP_RUNTIME_AUTO_INSTALL=0），缺失：${missing.join(', ')}`)
    return
  }
  noteStatus(`开始自动安装：${missing.join(', ')}`)
  const r = await runPrepare(['--install'], 600_000)
  noteStatus(r.ok ? '自动安装完成' : `自动安装失败（可重试）：${r.output.slice(-600)}`)
}

export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    webServer: { register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void }
    connection: { requestRejection(request: unknown): 401 | 403 | undefined }
  }

  c.effect(() => c.webServer.register({
    kind: 'prefix',
    path: `/api/${CHANNEL}`,
    handler: async (req, res) => {
      const r = req as IncomingMessage
      const s = res as ServerResponse
      const rejected = c.connection.requestRejection(r)
      if (rejected !== undefined) {
        s.writeHead(rejected, { 'content-type': 'text/plain; charset=utf-8' })
        s.end(rejected === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      if (r.method !== 'POST') { respond(s, '', { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed', details: {} } }); return }
      const raw = await readBody(r)
      const env = raw === null ? null : parseEnvelope(raw)
      if (!env) { respond(s, '', { ok: false, error: { code: 'MALFORMED_ENVELOPE', message: 'malformed envelope', details: {} } }); return }
      const key = env.method.startsWith(`${CHANNEL}/`) ? env.method.slice(`${CHANNEL}/`.length) : env.method
      try {
        if (key === 'status') {
          const status = readStatus()
          const manifest = existsSync(MANIFEST_FILE) ? JSON.parse(readFileSync(MANIFEST_FILE, 'utf8')) as Record<string, unknown> : null
          respond(s, env.rpcId, { ok: true, value: {
            status,
            manifest: manifest ? { manifestDigest: manifest.manifestDigest, components: manifest.components, pythonPackages: manifest.pythonPackages } : null,
            resourceDir: process.env.DASEP_RESOURCE_DIR ?? null,
            bundledRuntime: process.env.DASEP_BUNDLED_RUNTIME ?? null,
            autoInstall: process.env.DASEP_RUNTIME_AUTO_INSTALL !== '0',
          } })
          return
        }
        if (key === 'install') {
          const r2 = await runPrepare(['--install'], 600_000)
          if (r2.ok) respond(s, env.rpcId, { ok: true, value: { output: r2.output.slice(-4000), status: readStatus() } })
          else respond(s, env.rpcId, { ok: false, error: { code: 'INSTALL_FAILED', message: r2.output.slice(-2000), details: {} } })
          return
        }
        if (key === 'verify') {
          const r2 = await runPrepare(['--verify'], 60_000)
          if (r2.ok) respond(s, env.rpcId, { ok: true, value: { output: r2.output.slice(-4000) } })
          else respond(s, env.rpcId, { ok: false, error: { code: 'VERIFY_FAILED', message: r2.output.slice(-2000), details: {} } })
          return
        }
        respond(s, env.rpcId, { ok: false, error: { code: 'UNKNOWN_METHOD', message: `未知方法 ${key}`, details: {} } })
      } catch (error) {
        respond(s, env.rpcId, { ok: false, error: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error), details: {} } })
      }
    },
  }))

  // 非阻塞：让 DSH 先把服务装配完、聊天首屏可用，再跑依赖检查/安装。
  const timer = setTimeout(() => { void bootstrapAsync() }, 1500)
  timer.unref?.()
}
