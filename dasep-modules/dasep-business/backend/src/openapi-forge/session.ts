/**
 * 录制会话管理（headful Chromium + 旁观抓包），**模块级单例**。
 *
 * 形态对齐 `tools/office/llm.ts`：模块级状态 + 由 host 桥/工具驱动；
 * 不把进程句柄散在 `host/` 里 —— host 只负责装配、审计与 ctx.tools。
 *
 * ★ sidecar（recorder/main.py）是**随模块源码分发的静态资源**，不是 TS 编译产物：
 *   真源 `dasep-modules/dasep-business/backend/src/openapi-forge/recorder/`，
 *   与 `dasep-modules/<module>/skills/<skill>/SKILL.md` 同形态 —— 整个 dasep-modules 源码树随程序安装分发。
 *   `backend/dist/` 只是 tsc 输出且被 .gitignore，里面永远不会有 .py；运行时加载的又是 dist，
 *   所以必须能从 dist 反查回 src（见 recorderDir 的候选解析），不能按 import.meta.url 同级找。
 *   构建脚本同时把静态资源复制进 dist，兼容「只分发产物」的安装形态。
 *   若录制链继续膨胀（多浏览器内核 / 多协议），应整体迁到独立 helper（见 recorder/README.md）。
 *
 * ★ 进程是**长驻**的：浏览器要在用户操作期间一直开着，`record_stop` 才回收。
 *   与 video-hub「一任务一进程」不同，因为录制天然是交互式的。
 *
 * ★ 零外部依赖：只用 node:child_process / node:fs / node:path / node:readline。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createNodeRuntimeIO,
  loadRuntimeManifest,
  resolveCapability,
  resolveRuntime,
  overrideEnvName,
} from '@dasep-ai/common/runtime'
import { getForgeConfig } from './config.ts'
import type { ForgeToolExec, RecordSession } from './types.ts'

/**
 * P1（2026-11-15）：解释器解析统一走 `@dasep-ai/common/runtime`。
 * 旧 env DASEP_OPENAPI_FORGE_PYTHON 作为**过渡别名**保留（overrideExecutable），
 * 新的统一名是 overrideEnvName('python') = DASEP_PYTHON_EXECUTABLE。
 * 报错文案一律取 resolveCapability() 的 hint，不再各自写 pip install。
 */
const LEGACY_PYTHON_ENV = 'DASEP_OPENAPI_FORGE_PYTHON'
const CAPABILITY_ID = 'browser-capture'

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

/**
 * 部署可覆盖：安装包把录制组件放到别处时，用环境变量直接指到含 main.py 的目录。
 * 与模块根 `DASEP_MODULES_ROOT` 不冲突 —— 那个只改模块树位置，dist 反查仍生效。
 */
const RECORDER_DIR_ENV = 'DASEP_OPENAPI_FORGE_RECORDER_DIR'

/**
 * 候选目录（按优先级）：
 *  1. 显式环境变量（自定义部署 / 排查时用）；
 *  2. JS 同级 `recorder/` —— 源码直跑，或构建脚本已把资源复制进 dist 的形态；
 *  3. `../../src/openapi-forge/recorder` —— 运行时加载 backend/dist 时反查源码真源
 *     （dist/openapi-forge → dist → backend → src/openapi-forge/recorder）。
 *
 * 这里**不假定 .py 在 dist 下**：tsc 不产出 python，dist 又是被忽略的构建产物。
 * 导出供回归守卫直接验证「安装形态下能否定位到 main.py」，纯函数、零副作用。
 */
export function recorderCandidates(): string[] {
  const here = dirname(fileURLToPath(import.meta.url))
  const raw = [process.env[RECORDER_DIR_ENV], join(here, 'recorder'), join(here, '..', '..', 'src', 'openapi-forge', 'recorder')]
  return [...new Set(raw.filter((p): p is string => typeof p === 'string' && p.length > 0).map((p) => resolve(p)))]
}

/** 返回真正含 main.py 的目录；一个都没有时返回首候选（供错误信息列出查找路径）。 */
function recorderDir(): string {
  const dirs = recorderCandidates()
  return dirs.find((d) => existsSync(join(d, 'main.py'))) ?? dirs[0] ?? join(dirname(fileURLToPath(import.meta.url)), 'recorder')
}

/**
 * 兼容旧部署：私有 env DASEP_OPENAPI_FORGE_PYTHON 与 recorder/.venv 作为 override
 * 交给统一解析器。新统一名 DASEP_PYTHON_EXECUTABLE 由 resolveRuntime() 自己读。
 */
function legacyPythonOverride(): string | undefined {
  const legacy = process.env[LEGACY_PYTHON_ENV]
  if (legacy) return legacy
  const venv =
    process.platform === 'win32'
      ? join(recorderDir(), '.venv', 'Scripts', 'python.exe')
      : join(recorderDir(), '.venv', 'bin', 'python')
  return existsSync(venv) ? venv : undefined
}

/**
 * 统一解析：读运行期清单 runtime.json（构建期由 prepare-runtime.mjs 从仓库根
 * runtime-dependencies.yml 编译），再走 resolveRuntime('python')。
 * 清单缺失/运行时不就绪 → 结构化错误，不再静默回落到系统 python。
 */
function pythonRuntime(): { executable?: string; error?: string } {
  const loaded = loadRuntimeManifest()
  if (!loaded.manifest) {
    return { error: `运行时清单未就绪：${loaded.errors.join('；')}` }
  }
  const r = resolveRuntime('python', {
    manifest: loaded.manifest,
    io: createNodeRuntimeIO(),
    overrideExecutable: legacyPythonOverride(),
  })
  if (!r.ready) return { error: r.hint ?? r.missing.join('；') }
  return { executable: r.executable }
}

/** 能力级统一 hint（含「安装依赖」目标 id），不再各自写 pip install。 */
function capabilityHint(): string {
  const loaded = loadRuntimeManifest()
  if (!loaded.manifest) return `运行时清单未就绪：${loaded.errors.join('；')}`
  const r = resolveCapability(CAPABILITY_ID, {
    manifest: loaded.manifest,
    io: createNodeRuntimeIO(),
  })
  return r.hint ?? r.missing.join('；')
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
  /**
   * 自动遍历开关。开启后 sidecar 会在 `crawlWaitLoginSec` 之后接管窗口，
   * 从入口地址同源广度遍历（只导航，不点危险按钮），每页顺带采集 DOM 元信息。
   * 默认关闭：录制的主路径仍然是「用户自己点，技能只旁观」。
   */
  autoCrawl?: boolean
  /** 额外入口地址（用户从聊天里直接给的页面 URL），与 targetUrl 一起作为遍历起点。 */
  extraUrls?: string[]
  /** 遍历页数上限，默认 60（防止把整站几千页拖一遍）。 */
  crawlMaxPages?: number
  /** 启动前等待秒数：留给用户登录，最小 10 秒。 */
  crawlWaitLoginSec?: number
  /** 只读按钮白名单（如 ["查询","搜索","刷新"]）；危险文字始终被黑名单拦住。 */
  crawlActions?: string[]
  /**
   * 侧边栏/导航容器选择器（可选）。系统结构千差万别，不传时录制器按
   * 「语义标签 → 结构特征」两层自动识别；传了就只按这个选择器点。
   */
  crawlNavSelector?: string
  /**
   * 自动登录凭据（**只在内存中**传递）：填表 +（可选）点登录。
   * 值不写进语料、不进日志、不进会话返回值；`stopRecording` 之后随进程消失。
   */
  login?: { username: string; password: string; autoSubmit?: boolean; source?: string }
  exec?: ForgeToolExec
}): Promise<{
  ok: boolean
  session?: RecordSession
  mode?: string
  browser?: string
  note?: string
  warning?: string
  /** 自动遍历的启动说明（未开启时为空）。 */
  crawl?: string
  /** 自动登录结果（未开启时为空；只回状态与掩码用户名，不回密码）。 */
  login?: { attempted: boolean; ok: boolean; source: string; usernameMasked: string; message?: string }
  error?: string
}> {
  if (current !== null) {
    return { ok: false, error: `已有正在进行的录制会话（${current.id}），请先停止当前录制，再开始新的录制` }
  }

  const py = pythonRuntime()
  if (!py.executable) {
    return { ok: false, error: py.error ?? 'python 运行时未就绪' }
  }
  const python = py.executable

  const mainPy = join(recorderDir(), 'main.py')
  if (!existsSync(mainPy)) {
    const searched = recorderCandidates().join(' | ')
    return {
      ok: false,
      error:
        `录制脚本缺失：${mainPy}。已查找：${searched}。` +
        `录制组件属于模块源码资源（backend/src/openapi-forge/recorder），请确认安装包含完整 dasep-modules 目录；` +
        `自定义部署可用 ${RECORDER_DIR_ENV} 指向含 main.py 的目录。`,
    }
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
  const h = health.value as { playwright?: boolean; python?: string; nativeBrowser?: string }
  if (!h.playwright) {
    await dispose(s)
    const browsers = h.nativeBrowser
      ? `已检测到系统浏览器 ${h.nativeBrowser}（真源声明复用系统浏览器，无需下载 chromium）`
      : '系统里也没有 Chrome/Edge，浏览器能力同样未就绪'
    return {
      ok: false,
      error:
        `${capabilityHint()}（当前解释器 ${python}；${browsers}；` +
        `能力 id=${CAPABILITY_ID}，覆盖解释器可用 ${overrideEnvName('python')} 或旧别名 ${LEGACY_PYTHON_ENV}）`,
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
      ...(input.autoCrawl === true
        ? {
            autoCrawl: true,
            extraUrls: (input.extraUrls ?? []).filter((u) => typeof u === 'string' && u.startsWith('http')),
            crawlMaxPages: input.crawlMaxPages ?? 60,
            crawlWaitLoginSec: input.crawlWaitLoginSec ?? 20,
            // 自动遍历不点任何按钮（用户 2026-11-17 定规则）；字段留着只为兼容旧调用方
            crawlActions: [],
            ...(typeof input.crawlNavSelector === 'string' && input.crawlNavSelector.trim()
              ? { crawlNavSelector: input.crawlNavSelector.trim() }
              : {}),
          }
        : {}),
      ...(profileDir ? { profileDir, keepProfile: keepLogin } : {}),
      ...(input.login
        ? {
            autoLogin: {
              username: input.login.username,
              password: input.login.password,
              autoSubmit: input.login.autoSubmit !== false,
              source: input.login.source ?? '',
            },
          }
        : {}),
    },
    90_000,
  )

  if (!started.ok) {
    await dispose(s)
    const profileLeftBehind = await cleanupTempProfile()
    const msg = started.error?.message ?? '未知原因'
    return {
      ok: false,
      error: `录制未能开始：${msg}`,
      ...(profileLeftBehind ? { profileLeftBehind } : {}),
    }
  }

  const value = started.value as
    | {
        sessionId?: string
        warn?: string
        mode?: string
        browser?: string
        note?: string
        crawl?: string
        login?: { attempted?: boolean; ok?: boolean; source?: string; usernameMasked?: string; message?: string }
      }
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
    ...(value?.crawl ? { crawl: value.crawl } : {}),
    ...(value?.login
      ? {
          login: {
            attempted: value.login.attempted === true,
            ok: value.login.ok === true,
            source: value.login.source ?? '',
            usernameMasked: value.login.usernameMasked ?? '',
            ...(value.login.message ? { message: value.login.message } : {}),
          },
        }
      : {}),
  }
}

/**
 * 清掉本次录制的临时 profile（含 cookie 的浏览器数据目录）。
 *
 * Windows 上浏览器退出后文件句柄不会立刻释放，第一次 `rmSync` 常常 EPERM/EBUSY。
 * 旧实现只试一次并吞掉异常 → 临时 profile（带 cookie）**静默留在用户机器上**，
 * 与「不保存登录态」的承诺相反。现在重试几次；仍失败就把路径返回给调用方，
 * 让它写进工具输出，而不是当没发生。
 */
async function cleanupTempProfile(): Promise<string | null> {
  const dir = tempProfileDir
  tempProfileDir = null
  if (dir === null) return null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return null
    } catch {
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  return dir
}

/**
 * 停止录制并回收 sidecar。
 *
 * 顺序固定：`record_stop`（flush + 关浏览器）→ 关 stdin → 等 3s → SIGKILL。
 * 先 flush 再杀进程，否则 har/compile 会读到半截行（「契约少一半」的经典故障）。
 */
export async function stopRecording(_input: {
  exec?: ForgeToolExec
}): Promise<{
  ok: boolean
  session?: RecordSession
  counts?: { exchanges: number; pages: number; bypassed: number }
  /** 临时 profile 没能删掉时的绝对路径（含 cookie，必须让用户看到）。 */
  profileLeftBehind?: string
  error?: string
}> {
  const session = current
  if (session === null) return { ok: false, error: '当前没有活跃录制会话' }

  const s = sidecar
  if (s === null) {
    current = null
    const left = await cleanupTempProfile()
    return {
      ok: false,
      error: `录制组件已退出（${lastError || '浏览器被关闭'}），语料已按已采集部分保留`,
      ...(left ? { profileLeftBehind: left } : {}),
    }
  }

  const stopped = await send(s, 'record_stop', {}, 60_000)
  const counts = (stopped.value as { counts?: { exchanges: number; pages: number; bypassed: number } } | undefined)?.counts

  if (counts) {
    session.captured = counts.exchanges
    session.visitedUrls = counts.pages
  }

  await dispose(s)
  current = null
  const left = await cleanupTempProfile()

  if (!stopped.ok) {
    return {
      ok: false,
      session,
      counts,
      ...(left ? { profileLeftBehind: left } : {}),
      error: `停止时出错：${stopped.error?.message ?? '未知原因'}（已采集部分已保留）`,
    }
  }
  return { ok: true, session, counts, ...(left ? { profileLeftBehind: left } : {}) }
}
