/**
 * 原生规范探测与路由（evidence.kind = 'native'）。
 *
 * 职责边界：只做「找到并取回规范原文」，**不做清洗、不做转换**（清洗在 normalize.ts，
 * swagger2 → 3.x 在 compile.ts 的 convertSwagger2）。
 *
 * ★ 本文件零外部依赖：只用 Node 内置 `fetch`，不 import 主程序任何模块。
 */
import type { ForgeToolExec, ProbeAttempt, SourceDecision, SourceProbeResult } from './types.ts'
import { getForgeConfig } from './config.ts'
import { parseYaml, yamlErrorMessage } from './yaml.ts'

/** 常见规范地址：按命中率排序。 */
export const DEFAULT_CANDIDATES: readonly string[] = [
  '/openapi.json',
  '/swagger.json',
  '/v3/api-docs',
  '/v2/api-docs',
  '/api/openapi.json',
  '/api-docs',
  '/swagger/v1/swagger.json',
]

/** 单个候选地址的超时（毫秒）。默认取配置，调用方仍受工具 timeoutMs 约束。 */
const PER_ATTEMPT_TIMEOUT_MS = 8_000

function perAttemptTimeout(): number {
  return getForgeConfig().probeTimeoutMs || PER_ATTEMPT_TIMEOUT_MS
}
/** 响应体上限：规范文件通常几百 KB，超过这个量级基本不是规范。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path}`
}

function normalizeHeaders(input?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {
    accept: 'application/json, text/plain;q=0.5',
    'user-agent': 'dasep-openapi-forge/0.1 (+probe)',
  }
  for (const [k, v] of Object.entries(input ?? {})) out[k.toLowerCase()] = v
  return out
}

interface FetchOutcome {
  status: number
  contentType: string
  text: string
}

class FetchFailure extends Error {
  readonly kind: 'network' | 'timeout' | 'aborted'

  constructor(message: string, kind: 'network' | 'timeout' | 'aborted') {
    super(message)
    this.kind = kind
  }
}

/** 取回文本。网络错误 / 超时用 FetchFailure 区分，HTTP 状态码交给调用方判。 */
async function fetchText(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<FetchOutcome> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const onOuterAbort = () => ctrl.abort()
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
  try {
    const res = await fetch(url, { headers, redirect: 'follow', signal: ctrl.signal })
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > MAX_BODY_BYTES) {
      throw new FetchFailure(`响应体 ${buf.byteLength} 字节，超出上限`, 'network')
    }
    return { status: res.status, contentType, text: buf.toString('utf8') }
  } catch (err) {
    if (err instanceof FetchFailure) throw err
    if (ctrl.signal.aborted) {
      throw new FetchFailure(
        outerSignal?.aborted ? '调用被取消' : `超时（${timeoutMs}ms）`,
        outerSignal?.aborted ? 'aborted' : 'timeout',
      )
    }
    throw new FetchFailure(err instanceof Error ? err.message : String(err), 'network')
  } finally {
    clearTimeout(timer)
    outerSignal?.removeEventListener('abort', onOuterAbort)
  }
}

/** 规范体检结果。 */
type Inspection =
  | { kind: 'spec'; specVersion: string; convertedFromSwagger2: boolean; pathCount: number }
  | { kind: 'not-json'; detail?: string }
  | { kind: 'no-paths' }
  | { kind: 'auth' }

/**
 * 解析候选内容 → 对象。
 *
 * 先按 JSON 解（绝大多数系统是 JSON），失败再按 YAML 解（`openapi.yaml` / 手写 Swagger）。
 * 两者都不成立就是「不是规范」——注意这里**不能**把解析失败当成「系统没有规范」，
 * 调用方会把 not-json 记成候选未命中，最终由 decideRoute 决定是 reverse 还是 unknown。
 */
function parseSpecCandidate(text: string): { doc: unknown; format: 'json' | 'yaml' } | null {
  const body = text.replace(/^\ufeff/, '')
  try {
    return { doc: JSON.parse(body), format: 'json' }
  } catch {
    // 落到 YAML
  }
  try {
    return { doc: parseYaml(body), format: 'yaml' }
  } catch (err) {
    const detail = yamlErrorMessage(err)
    // HTML 登录页会在 YAML 解析处失败：这属于"不是规范"，不是"系统没有规范"
    return null
  }
}

function inspect(status: number, _contentType: string, text: string): Inspection {
  if (status === 401 || status === 403) return { kind: 'auth' }

  const parsed = parseSpecCandidate(text)
  if (parsed === null) {
    // 快速判定：明显是 HTML 的，直接说"不是规范"，避免把登录页当规范解析
    const head = text.slice(0, 200).toLowerCase()
    const detail = head.includes('<!doctype html') || head.includes('<html')
      ? '返回的是 HTML 页面（可能是登录页或兜底页）'
      : '既不是 JSON 也不是可解析的 YAML'
    return { kind: 'not-json', detail }
  }

  const body = parsed.doc
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { kind: 'no-paths' }

  const doc = body as Record<string, unknown>
  const paths = doc.paths
  if (typeof paths !== 'object' || paths === null) return { kind: 'no-paths' }

  // 只认「方法级」条目：有的系统在 paths 下放 x- 扩展或 $ref，不算接口。
  const methods = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'])
  let pathCount = 0
  for (const item of Object.values(paths as Record<string, unknown>)) {
    if (item && typeof item === 'object') {
      for (const key of Object.keys(item as Record<string, unknown>)) {
        if (methods.has(key.toLowerCase())) {
          pathCount++
          break
        }
      }
    }
  }
  if (pathCount === 0) return { kind: 'no-paths' }

  if (doc.swagger === '2.0') {
    return { kind: 'spec', specVersion: 'swagger-2.0', convertedFromSwagger2: true, pathCount }
  }
  if (typeof doc.openapi === 'string') {
    return { kind: 'spec', specVersion: doc.openapi, convertedFromSwagger2: false, pathCount }
  }
  // 既无 openapi 也无 swagger，但确实有路径：按未知版本收下，由编译阶段标注。
  return { kind: 'spec', specVersion: 'unknown', convertedFromSwagger2: false, pathCount }
}

/**
 * 探测 baseUrl 上的原生规范。
 *
 * 规则（都在返回值里可核对，不吞异常）：
 *  1. 逐个候选地址 GET，**必须**是 JSON 且含方法级 paths —— 很多站点 200 返回登录页 HTML；
 *  2. `swagger: '2.0'` 只标记 `convertedFromSwagger2`，转换交给 compile.ts；
 *  3. 认证只接受调用方传入的 header（bearer / apiKey）；401/403 记为「需鉴权」；
 *  4. 网络错误 / 超时归 `NETWORK`，不得当成「没有规范」。
 */
export async function probeSource(input: {
  baseUrl: string
  /** 用户显式指定的规范地址（跳过探测）。 */
  specUrl?: string
  headers?: Record<string, string>
  exec?: ForgeToolExec
}): Promise<SourceProbeResult> {
  const attempts: ProbeAttempt[] = []
  const headers = normalizeHeaders(input.headers)
  const signal = input.exec?.signal

  // —— 显式 specUrl：只试这一个，失败即 INVALID_SPEC（用户给的地址就错，不替他猜）
  if (input.specUrl) {
    const url = /^https?:\/\//i.test(input.specUrl) ? input.specUrl : joinUrl(input.baseUrl, input.specUrl)
    try {
      const res = await fetchText(url, headers, perAttemptTimeout(), signal)
      const ins = inspect(res.status, res.contentType, res.text)
      if (ins.kind === 'spec') {
        attempts.push({ url, status: res.status, note: `命中（${ins.specVersion}，${ins.pathCount} 个 path）` })
        return {
          ok: true,
          specUrl: url,
          specVersion: ins.specVersion,
          convertedFromSwagger2: ins.convertedFromSwagger2,
          pathCount: ins.pathCount,
          attempts,
        }
      }
      const note =
        ins.kind === 'auth'
          ? `HTTP ${res.status}：需鉴权`
          : ins.kind === 'not-json'
            ? `HTTP ${res.status}：${ins.detail ?? '不是规范'}`
            : `HTTP ${res.status}：有 paths 但没有方法级操作`
      attempts.push({ url, status: res.status, note })
      return { ok: false, attempts, errorCode: 'INVALID_SPEC', error: `用户指定的规范地址不可用：${note}` }
    } catch (err) {
      const f = err as FetchFailure
      attempts.push({ url, note: `未取到：${f.message}` })
      return {
        ok: false,
        attempts,
        errorCode: 'NETWORK',
        error: `指定的规范地址取不到（${f.kind}）：${f.message}`,
      }
    }
  }

  // —— 自动探测
  const base = input.baseUrl.replace(/\/+$/, '')
  let sawAuth = false
  let sawTimeout = false
  let sawNetwork = false

  for (const candidate of DEFAULT_CANDIDATES) {
    const url = `${base}${candidate}`
    try {
      const res = await fetchText(url, headers, perAttemptTimeout(), signal)
      const ins = inspect(res.status, res.contentType, res.text)

      if (ins.kind === 'spec') {
        attempts.push({ url, status: res.status, note: `命中（${ins.specVersion}，${ins.pathCount} 个 path）` })
        return {
          ok: true,
          specUrl: url,
          specVersion: ins.specVersion,
          convertedFromSwagger2: ins.convertedFromSwagger2,
          pathCount: ins.pathCount,
          attempts,
        }
      }

      if (ins.kind === 'auth') {
        sawAuth = true
        attempts.push({ url, status: res.status, note: `HTTP ${res.status}：需鉴权` })
      } else if (ins.kind === 'not-json') {
        attempts.push({ url, status: res.status, note: `HTTP ${res.status}：${ins.detail ?? '不是规范'}` })
      } else {
        attempts.push({ url, status: res.status, note: `HTTP ${res.status}：有 paths 但没有方法级操作` })
      }
    } catch (err) {
      const f = err as FetchFailure
      if (f.kind === 'timeout') sawTimeout = true
      else if (f.kind === 'network') sawNetwork = true
      attempts.push({ url, note: `${f.kind === 'timeout' ? '超时' : '网络失败'}：${f.message}` })
      if (f.kind === 'aborted') {
        return { ok: false, attempts, errorCode: 'NETWORK', error: '探测被取消' }
      }
    }
  }

  if (sawAuth) {
    return {
      ok: false,
      attempts,
      errorCode: 'INVALID_SPEC',
      error: '约定地址存在但要求鉴权（401/403）：无法判断规范内容，请提供认证头或直接给出 specUrl',
    }
  }
  if (sawTimeout || sawNetwork) {
    return {
      ok: false,
      attempts,
      errorCode: 'NETWORK',
      error: '约定地址存在网络失败/超时：目标可能不可达，不能据此判定它没有规范',
    }
  }
  return {
    ok: false,
    attempts,
    errorCode: 'NOT_FOUND',
    error: `已尝试 ${DEFAULT_CANDIDATES.length} 个约定地址，均未返回可用规范`,
  }
}

/**
 * 取回规范原文（`openapi_build_spec` 的 native 分支用）。
 *
 * 与探测的区别：这里**假定地址已知**，只负责取回文本；鉴权失败 / 非 200 直接报错，
 * 不再退回探测（用户已经点名了这个地址）。
 */
export async function fetchSpecText(
  url: string,
  headers?: Record<string, string>,
  exec?: ForgeToolExec,
): Promise<{ ok: boolean; text?: string; status?: number; error?: string }> {
  try {
    const res = await fetchText(url, normalizeHeaders(headers), perAttemptTimeout(), exec?.signal)
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}：规范地址未返回可读内容` }
    }
    if (!res.text.trim()) return { ok: false, status: res.status, error: '规范地址返回空响应' }
    return { ok: true, text: res.text, status: res.status }
  } catch (err) {
    const f = err as FetchFailure
    return { ok: false, error: `取规范失败（${f.kind}）：${f.message}` }
  }
}

/**
 * 探测结果 → 分支路由。**纯函数，不发起任何 IO**。
 *
 * | 探测结果                        | route   | next          |
 * |--------------------------------|---------|---------------|
 * | ok 且 pathCount > 0            | native  | build_spec    |
 * | ok 但 pathCount = 0 / 非规范    | reverse | record_start  |
 * | NOT_FOUND（候选全落空）          | reverse | record_start  |
 * | INVALID_SPEC（需鉴权/解析失败）  | unknown | ask_user      |
 * | NETWORK / 超时 / 取消            | unknown | ask_user      |
 * | NOT_IMPLEMENTED / 未分类        | unknown | ask_user      |
 *
 * 后三种都是「探测没做成」，不是「系统没有规范」——直接转录制等于把故障伪装成结论。
 */
export function decideRoute(probe: SourceProbeResult): SourceDecision {
  const attempts = probe.attempts ?? []

  if (probe.ok && (probe.pathCount ?? 0) > 0) {
    return {
      route: 'native',
      specUrl: probe.specUrl,
      specVersion: probe.specVersion,
      convertedFromSwagger2: probe.convertedFromSwagger2,
      pathCount: probe.pathCount,
      reason: `命中规范 ${probe.specUrl ?? '(未知地址)'}（${probe.specVersion ?? '未知版本'}，${probe.pathCount} 个 path）`,
      attempts,
      next: 'build_spec',
    }
  }

  if (probe.ok) {
    return {
      route: 'reverse',
      reason: '候选地址有响应，但内容不含可用 paths（不是规范，可能是登录页或兜底页）',
      attempts,
      next: 'record_start',
    }
  }

  switch (probe.errorCode) {
    case 'NOT_FOUND':
      return { route: 'reverse', reason: '约定地址逐个尝试后均未返回可用规范', attempts, next: 'record_start' }
    case 'INVALID_SPEC':
      return {
        route: 'unknown',
        reason: probe.error ?? '发现疑似规范但不可用（可能残缺或需鉴权）',
        attempts,
        next: 'ask_user',
      }
    case 'NETWORK':
      return {
        route: 'unknown',
        reason: probe.error ?? '目标系统不可达（网络 / 超时），不能据此判定它没有规范',
        attempts,
        next: 'ask_user',
      }
    case 'NOT_IMPLEMENTED':
      return {
        route: 'unknown',
        reason: '探测能力尚未实现（骨架阶段），无法判断该系统是否自带规范',
        attempts,
        next: 'ask_user',
      }
    default:
      return { route: 'unknown', reason: probe.error ?? '探测未给出可判定的结果', attempts, next: 'ask_user' }
  }
}

/**
 * 技能的唯一入口：**用户只提供一个系统地址**，其余由这里决定。
 *
 * 1. 用户给了 specUrl → 直接 native（跳过探测，也跳过录制）
 * 2. 否则自动探测（openapi.json / swagger.json / v3 api-docs …）
 * 3. 探测命中 → native；确认没有 → reverse（转录制）；探测失败 → unknown（不猜）
 */
export async function resolveSourceEntry(input: {
  baseUrl: string
  specUrl?: string
  headers?: Record<string, string>
  exec?: ForgeToolExec
}): Promise<SourceDecision> {
  const probe = await probeSource(input)
  const decision = decideRoute(probe)
  if (input.specUrl && decision.route === 'native') {
    return { ...decision, reason: '用户显式指定了规范地址，跳过探测与录制' }
  }
  return decision
}
