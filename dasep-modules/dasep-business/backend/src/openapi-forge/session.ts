/**
 * 录制会话管理（headful Chromium + 旁观抓包），**模块级单例**。
 *
 * 形态对齐 `tools/office/llm.ts`：模块级状态 + 由 host 桥/工具驱动；
 * 不把进程句柄散在 `host/` 里 —— host 只负责装配、审计与 ctx.tools。
 *
 * ★ sidecar 放在 `tools/openapi-forge/recorder/`（本插件自包含），不是模块 backend。
 *   若录制链继续膨胀（多浏览器内核 / 多协议），应整体迁到模块 backend（见文档 §18.6）。
 *
 * ★ 进程是**长驻**的：浏览器要在用户操作期间一直开着，`record_stop` 才回收。
 *   与 video-hub「一任务一进程」不同，因为录制天然是交互式的。
 *
 * ★ 零外部依赖：只用 node:child_process / node:fs / node:path / node:readline。
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getForgeConfig } from './config.ts'
import type { ForgeToolExec, RecordSession } from './types.ts'

/** 本次录制的临时 profile 目录（非 null 时在 stop 后清掉）。 */
let tempProfileDir: string | null = null

interface RpcError {
  code: string
  message: string
}

interface RpcResult {
  ok: boolean
  value?: unknown
  error?: RpcError
}

interface Sidecar {
  child: ChildProcessWithoutNullStreams
  pending: Map<string, (result: RpcResult) => void>
  stderr: string[]
  exited: boolean
}

/** 进程内唯一活跃会话。同一时刻只允许一个录制：多会话会污染覆盖报告与语料。 */
let current: RecordSession | null = null
let sidecar: Sidecar | null = null
let lastError = ''

export function activeSession(): RecordSession | undefined {
  return current ?? undefined
}

/** 会话状态（供前端进度条 / 排障用）。 */
export function sessionStatus(): RecordSession | undefined {
  return current ?? undefined
}

/** 最近一次 sidecar 崩溃原因（排查「录到一半浏览器没了」用）。 */
export function lastSidecarError(): string {
  return lastError
}

function recorderDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'recorder')
}

/**
 * 定位解释器：显式环境变量 → 本目录 .venv → 系统 python。
 * 用 `--version` 真跑一次，而不是 `existsSync`（PATH 里的命令没有路径）。
 */
function resolvePython(): string | undefined {
  const candidates: string[] = []
  const explicit = process.env.DASEP_OPENAPI_FORGE_PYTHON
  if (explicit) candidates.push(explicit)

  const venv =
    process.platform === 'win32'
      ? join(recorderDir(), '.venv', 'Scripts', 'python.exe')
      : join(recorderDir(), '.venv', 'bin', 'python')
  candidates.push(venv, 'python3', 'python', 'py')

  for (const c of candidates) {
    const hasPath = c.includes('/') || c.includes('\\')
    if (hasPath && !existsSync(c)) continue
    try {
      const probe = spawnSync(c, ['--version'], { timeout: 5000, windowsHide: true })
      if (probe.status === 0) return c
    } catch {
      // 继续试下一个
    }
  }
  return undefined
}

function attach(s: Sidecar): void {
  s.child.stdout.setEncoding('utf8')
  const rl = createInterface({ input: s.child.stdout })
  rl.on('line', (line) => {
    const text = line.trim()
    if (!text) return
    let env: Record<string, unknown>
    try {
      env = JSON.parse(text) as Record<string, unknown>
    } catch {
      return // sidecar 偶尔有非 JSON 输出（如浏览器 stderr 混入），忽略即可
    }

    // 进度事件：只更新滚动计数，不参与 RPC
    if (env.type === 'forge-event') {
      const counts = env.counts as { exchanges?: number; pages?: number } | undefined
      if (current && counts) {
        current.captured = Number(counts.exchanges ?? current.captured)
        current.visitedUrls = Number(counts.pages ?? current.visitedUrls)
      }
      return
    }

    if (env.type !== 'server-response') return
    const rpcId = String(env.rpcId ?? '')
    const waiter = s.pending.get(rpcId)
    if (!waiter) return
    s.pending.delete(rpcId)
    waiter((env.result ?? { ok: false, error: { code: '[protocol]', message: '缺少 result' } }) as RpcResult)
  })

  s.child.stderr.setEncoding('utf8')
  s.child.stderr.on('data', (chunk: string) => {
    s.stderr.push(chunk)
    if (s.stderr.length > 200) s.stderr.shift()
  })

  s.child.on('exit', (code, signal) => {
    s.exited = true
    const tail = s.stderr.join('').slice(-800)
    lastError = `sidecar 退出（code=${code}, signal=${signal}）${tail ? `：${tail}` : ''}`
    for (const [, waiter] of s.pending) {
      waiter({ ok: false, error: { code: 'EXITED', message: lastError } })
    }
    s.pending.clear()
    if (sidecar === s) sidecar = null
    // 浏览器没了，会话也就没了 —— 不能留着假会话让后续工具以为还在录
    if (current && current.pid === s.child.pid) current = null
  })
}

function send(s: Sidecar, method: string, args: Record<string, unknown>, timeoutMs: number): Promise<RpcResult> {
  return new Promise((done) => {
    if (s.exited) {
      done({ ok: false, error: { code: 'EXITED', message: lastError || 'sidecar 已退出' } })
      return
    }
    const rpcId = randomUUID()
    const timer = setTimeout(() => {
      s.pending.delete(rpcId)
      done({ ok: false, error: { code: 'TIMEOUT', message: `${method} 超时（${timeoutMs}ms 无响应）` } })
    }, timeoutMs)

    s.pending.set(rpcId, (result) => {
      clearTimeout(timer)
      done(result)
    })

    try {
      s.child.stdin.write(`${JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } })}\n`)
    } catch (err) {
      clearTimeout(timer)
      s.pending.delete(rpcId)
      done({ ok: false, error: { code: '[stdin]', message: String(err) } })
    }
  })
}

function waitExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((done) => {
    const timer = setTimeout(() => done(false), ms)
    child.once('exit', () => {
      clearTimeout(timer)
      done(true)
    })
  })
}

async function dispose(s: Sidecar): Promise<void> {
  try {
    s.child.stdin.end()
  } catch {
    // stdin 已关
  }
  const clean = await waitExit(s.child, 3000)
  if (!clean) {
    try {
      s.child.kill('SIGKILL')
    } catch {
      // 已死
    }
    await waitExit(s.child, 1000)
  }
  if (sidecar === s) sidecar = null
}

/**
 * 开始录制。
 *
 * 关键约束：
 *   - **不代输账号密码、不自动填表**：浏览器交给用户，sidecar 只旁观抓包；
 *   - 只留 XHR/Fetch，其余资源只计数（噪声判定交给 corpus.ts，边采边丢会失去可回溯性）；
 *   - 语料一律落 `<workspace>/openapi-forge/<systemId>/corpus/`；
 *   - 已有活跃会话 → 直接拒绝，不做隐式替换。
 */
export async function startRecording(input: {
  targetUrl: string
  systemId: string
  corpusDir: string
  /** 仅测试用：无头运行，不弹窗口。生产必须 headful（用户要登录）。 */
  headless?: boolean
  /**
   * 浏览器 profile 目录。
   * 省略时按配置 `keepLogin` 决定：false（默认）= 临时目录，停止即删 —— **本技能不替用户存登录态**；
   * true = `~/.dasep/openapi-forge/browser-profile`，同一系统第二次录制免重登。
   */
  profileDir?: string
  exec?: ForgeToolExec
}): Promise<{ ok: boolean; session?: RecordSession; mode?: string; browser?: string; note?: string; warning?: string; error?: string }> {
  if (current !== null) {
    return { ok: false, error: `已有活跃录制会话 ${current.id}，请先调用 openapi_record_stop` }
  }

  const python = resolvePython()
  if (!python) {
    return {
      ok: false,
      error: '找不到可用的 python 解释器：可设置 DASEP_OPENAPI_FORGE_PYTHON，或在 recorder 目录建 .venv',
    }
  }

  const mainPy = join(recorderDir(), 'main.py')
  if (!existsSync(mainPy)) {
    return { ok: false, error: `录制脚本缺失：${mainPy}` }
  }

  const corpusDir = resolve(input.corpusDir)
  mkdirSync(corpusDir, { recursive: true })

  // profile：显式给了就用它；否则按配置决定"持久登录态"还是"临时目录"。
  // 临时目录放语料目录同级，stop 后整目录删掉——cookie 不留在客户机器上。
  const keepLogin = getForgeConfig().keepLogin
  let profileDir = input.profileDir
  tempProfileDir = null
  if (profileDir === undefined) {
    profileDir = keepLogin
      ? join(homedir(), '.dasep', 'openapi-forge', 'browser-profile')
      : join(dirname(corpusDir), `.profile-tmp-${Date.now().toString(36)}`)
    if (!keepLogin) tempProfileDir = profileDir
  }

  const child = spawn(python, ['-X', 'utf8', mainPy], {
    cwd: recorderDir(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  }) as ChildProcessWithoutNullStreams

  const s: Sidecar = { child, pending: new Map(), stderr: [], exited: false }
  attach(s)
  sidecar = s

  const health = await send(s, 'health', { cwd: corpusDir }, 20_000)
  if (!health.ok) {
    await dispose(s)
    return { ok: false, error: `录制组件启动失败：${health.error?.message ?? '未知原因'}` }
  }
  const h = health.value as { playwright?: boolean; python?: string }
  if (!h.playwright) {
    await dispose(s)
    return {
      ok: false,
      error: 'python 环境缺少 playwright：请执行 `pip install playwright` 与 `python -m playwright install chromium`',
    }
  }

  const sessionId = `${input.systemId}-${Date.now().toString(36)}`
  const started = await send(
    s,
    'record_start',
    {
      sessionId,
      corpusDir,
      targetUrl: input.targetUrl,
      headless: input.headless === true,
      maxBodyBytes: 32 * 1024,
      ...(profileDir ? { profileDir } : {}),
    },
    90_000,
  )

  if (!started.ok) {
    await dispose(s)
    cleanupTempProfile()
    const msg = started.error?.message ?? '未知原因'
    return { ok: false, error: `录制未能开始：${msg}` }
  }

  const value = started.value as
    | { sessionId?: string; warn?: string; mode?: string; browser?: string; note?: string }
    | undefined
  current = {
    id: value?.sessionId ?? sessionId,
    targetUrl: input.targetUrl,
    startedAt: Date.now(),
    corpusDir,
    pid: child.pid ?? undefined,
    captured: 0,
    visitedUrls: 0,
  }

  return {
    ok: true,
    session: current,
    mode: value?.mode,
    browser: value?.browser,
    note: value?.note,
    warning: value?.warn,
  }
}

/**
 * 清掉本次录制的临时 profile（含 cookie 的浏览器数据目录）。
 * 失败只忽略：目录可能被浏览器进程短暂占用，最坏是留一份临时目录，不影响交付。
 */
function cleanupTempProfile(): void {
  const dir = tempProfileDir
  tempProfileDir = null
  if (dir === null) return
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // 留给系统清理（临时目录名带时间戳，不会覆盖下一次）
  }
}

/**
 * 停止录制并回收 sidecar。
 *
 * 顺序固定：`record_stop`（flush + 关浏览器）→ 关 stdin → 等 3s → SIGKILL。
 * 先 flush 再杀进程，否则 har/compile 会读到半截行（「契约少一半」的经典故障）。
 */
export async function stopRecording(_input: {
  exec?: ForgeToolExec
}): Promise<{ ok: boolean; session?: RecordSession; counts?: { exchanges: number; pages: number; bypassed: number }; error?: string }> {
  const session = current
  if (session === null) return { ok: false, error: '当前没有活跃录制会话' }

  const s = sidecar
  if (s === null) {
    current = null
    cleanupTempProfile()
    return { ok: false, error: `录制组件已退出（${lastError || '浏览器被关闭'}），语料已按已采集部分保留` }
  }

  const stopped = await send(s, 'record_stop', {}, 60_000)
  const counts = (stopped.value as { counts?: { exchanges: number; pages: number; bypassed: number } } | undefined)?.counts

  if (counts) {
    session.captured = counts.exchanges
    session.visitedUrls = counts.pages
  }

  await dispose(s)
  current = null
  cleanupTempProfile()

  if (!stopped.ok) {
    return {
      ok: false,
      session,
      counts,
      error: `停止时出错：${stopped.error?.message ?? '未知原因'}（已采集部分已保留）`,
    }
  }
  return { ok: true, session, counts }
}
