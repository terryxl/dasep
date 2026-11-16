/**
 * video-hub python sidecar 调用（nodejs ↔ python 通讯）。
 *
 * 按需 spawn `backend/main.py`：写一行 NDJSON 请求信封到 stdin，读一行响应信封到 stdout，
 * 处理完即退出（一任务一进程，任务型能力首选）。python 解释器优先用 `backend/.venv`
 * （用户约定：所有内容放 video-hub 下），缺省回退 `VIDEO_HUB_PYTHON` 或系统 `python`。
 *
 * 请求信封:  {"type":"client-request","rpcId":"<uuid>","method":"extract|meta","payload":{"args":{...}}}
 * 响应信封:  {"type":"server-response","rpcId":"<same>","result":{ ok:true, value } | { ok:false, error }}
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDefaultLogger } from '@dasep-ai/common'
import {
  createNodeRuntimeIO,
  loadRuntimeManifest,
  overrideEnvName,
  resolveRuntime,
} from '@dasep-ai/common/runtime'

// backend/dist → video-hub/；入口 backend/main.py
const HERE = dirname(fileURLToPath(import.meta.url))
const MODULE_ROOT = join(HERE, '..', '..')
const ENTRY = join(MODULE_ROOT, 'backend', 'main.py')

const log = () => getDefaultLogger('dasep-video-hub')

/**
 * P1（2026-11-15）：解释器解析统一走 `@dasep-ai/common/runtime`。
 * 旧 VIDEO_HUB_PYTHON 与模块内 backend/.venv 作为过渡 override 保留；
 * 新的统一名是 overrideEnvName('python') = DASEP_PYTHON_EXECUTABLE。
 */
const LEGACY_PYTHON_ENV = 'VIDEO_HUB_PYTHON'

function legacyPythonOverride(): string | undefined {
  const legacy = process.env[LEGACY_PYTHON_ENV]
  if (legacy) return legacy
  const win = process.platform === 'win32'
  const venv = win
    ? join(MODULE_ROOT, 'backend', '.venv', 'Scripts', 'python.exe')
    : join(MODULE_ROOT, 'backend', '.venv', 'bin', 'python')
  return existsSync(venv) ? venv : undefined
}

/** 返回统一解析出的 python；失败时给 ok:false 信封而不是裸抛。 */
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

/** sidecar 统一结果（与 DSH 信封 result 同构）。 */
export interface SidecarResult {
  ok: boolean
  value?: unknown
  error?: { code?: string; message?: string; details?: unknown }
}

/** 调用一次 python sidecar 能力；失败兜底为 ok:false 信封，不裸抛。 */
export function callSidecar(method: string, args: Record<string, unknown>): Promise<SidecarResult> {
  const py = pythonRuntime()
  const python = py.executable
  if (!python) {
    return Promise.resolve({
      ok: false,
      error: { code: '[runtime]', message: py.error ?? 'python 运行时未就绪' },
    })
  }
  return new Promise((resolve) => {
    const proc = spawn(python, [ENTRY], {
      cwd: dirname(ENTRY),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const rpcId = randomUUID()
    proc.stdin.write(JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }) + '\n')
    proc.stdin.end()

    let out = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (c: string) => (out += c))
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (c: string) => log().warn(`[video-hub:py] ${c.trimEnd()}`))

    proc.on('error', (err) => {
      resolve({ ok: false, error: { code: '[sidecar]', message: `启动 python 失败：${err.message}` } })
    })
    proc.on('close', (code) => {
      const line = out.split('\n')[0]
      if (!line) {
        resolve({ ok: false, error: { code: '[sidecar]', message: `python 无响应（exit=${code}）` } })
        return
      }
      try {
        const env = JSON.parse(line) as { result: SidecarResult }
        resolve(env.result)
      } catch {
        resolve({ ok: false, error: { code: '[sidecar]', message: 'python 响应不是合法 NDJSON 信封' } })
      }
    })
  })
}
