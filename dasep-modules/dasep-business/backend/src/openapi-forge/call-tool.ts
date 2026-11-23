/**
 * openapi-forge 本地连接器 —— 单 op 的真实 HTTP 执行（模块版，替代桌面 local-mcp-server.mjs 子进程）。
 *
 * 桌面版用一个 stdio MCP server 子进程跑这份逻辑，经 env 传凭据引用。
 * 模块版不再拉子进程：把逻辑抽成纯函数，由 connector.ts 在「部署时」把每个 op 编译成
 * 一个 DSH 工具直接注册，调用时实时从 forge 保险库（dasep-storage）解密凭据注入鉴权头。
 *
 * 只依赖 @dasep-ai/storage（拿凭据）与 node 原生 fetch —— 不引任何 vendor / cordis。
 */
import { getForgeCredential, type ForgeOpSpec } from '@dasep-ai/storage'
import { createCipheriv } from 'node:crypto'
import { stringifyJsonLossless, tryParseJsonLossless } from './lossless-json.ts'

/** 凭据形态（与 secrets.json 条目一致）。 */
export interface ForgeCredential {
  kind?: string
  username?: string
  password?: string
  token?: string
  headerName?: string
  headerValue?: string
  /** kind=login：登录接口路径（默认 `/api/platform/login/`，相对连接器 baseUrl）。 */
  loginPath?: string
  /** kind=login：取 AES 密钥的接口路径（默认 `/api/platform/getaeskey`）。 */
  aesKeyPath?: string
  /** kind=login：登录密码的加密方式。`aes-ecb`（默认，苍穹/迈达类系统）或 `plain`。 */
  passwordCipher?: string
}

/** 凭据引用 → 解密后的凭据对象（引用不存在 / 密文损坏 → null）。 */
function loadCredential(credRef?: string): ForgeCredential | null {
  if (!credRef || credRef === '') return null
  const cred = getForgeCredential(credRef)
  return (cred as ForgeCredential | null) ?? null
}

/** 凭据 → 鉴权头（与桌面 authHeaders 一致）。 */
function authHeaders(cred: ForgeCredential | null): Record<string, string> {
  if (!cred) return {}
  switch (cred.kind) {
    case 'basic':
      return {
        Authorization:
          'Basic ' + Buffer.from(`${cred.username ?? ''}:${cred.password ?? ''}`).toString('base64'),
      }
    case 'bearer':
      return { Authorization: `Bearer ${cred.token ?? ''}` }
    case 'apikey':
      return { [cred.headerName ?? 'Authorization']: cred.headerValue ?? '' }
    default:
      return {}
  }
}

/** 登录换来的 token 缓存：credRef + baseUrl → { token, expMs }（expMs=0 表示不知道有效期）。 */
const loginTokenCache = new Map<string, { token: string; expMs: number }>()
const LOGIN_EXPIRY_MARGIN_MS = 60_000

/** JWT 里取 exp（毫秒）；解析不出来返回 0。 */
function jwtExpMs(token: string): number {
  const parts = token.split('.')
  if (parts.length !== 3) return 0
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: number }
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0
  } catch {
    return 0
  }
}

/** 登录密码加密（苍穹系平台的固定 AES 密钥 + AES/ECB/PKCS7，与前端 crypto-js 同结果）。 */
function encryptLoginPassword(password: string, aesKey: string): string {
  const key = Buffer.from(aesKey, 'utf8')
  const algo = key.length === 32 ? 'aes-256-ecb' : key.length === 24 ? 'aes-192-ecb' : 'aes-128-ecb'
  const cipher = createCipheriv(algo, key, null)
  return Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]).toString('base64')
}

/** 先取平台下发的 AES 密钥（拿不到就用内置常量兜底）。 */
async function fetchAesKey(base: string, path: string): Promise<string> {
  try {
    const r = await fetch(new URL(path, base).toString(), { headers: { accept: 'application/json' } })
    if (r.ok) {
      const j = (await r.json()) as { data?: unknown }
      if (typeof j?.data === 'string' && j.data !== '') return j.data
    }
  } catch {
    /* 取不到 → 兜底常量 */
  }
  // 实测该平台 getaeskey 返回的固定密钥（语料两次登录一致）
  return 'SCUIMP2024TempAesKeyFixedValue01'
}

/**
 * kind=login：用「账号 + 密码」换 token（2026-11-17）。
 *
 * 背景：语料里的系统凭据本来就是 `{kind:'login', username, password}`，而旧 `authHeaders`
 * 只认 basic/bearer/apikey —— `login` 落到 default 分支返回空头，请求裸奔 ⇒ 服务端一律 401
 * （用户实报「接口访问不了」）。这里补上登录换 token，并按 JWT exp 缓存，避免每次调用都登录。
 */
async function loginAuthHeaders(
  cred: ForgeCredential,
  base: string,
  credRef: string,
): Promise<Record<string, string>> {
  const cacheKey = `${credRef}@${base}`
  const now = Date.now()
  const hit = loginTokenCache.get(cacheKey)
  if (hit && (hit.expMs === 0 || hit.expMs - LOGIN_EXPIRY_MARGIN_MS > now)) {
    return { Authorization: `Bearer ${hit.token}` }
  }
  const loginPath = cred.loginPath ?? '/api/platform/login/'
  const aesKeyPath = cred.aesKeyPath ?? '/api/platform/getaeskey'
  const username = cred.username ?? ''
  const password = cred.password ?? ''
  if (username === '' || password === '') return {}
  const cipher = cred.passwordCipher ?? 'aes-ecb'
  const encPwd =
    cipher === 'plain' ? password : encryptLoginPassword(password, await fetchAesKey(base, aesKeyPath))
  try {
    const r = await fetch(new URL(loginPath, base).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ username, password: encPwd, client: 'WEB' }),
    })
    const j = (await r.json()) as { status?: boolean; data?: { token?: string } }
    const token = j?.data?.token ?? ''
    if (!r.ok || token === '') return {}
    loginTokenCache.set(cacheKey, { token, expMs: jwtExpMs(token) })
    return { Authorization: `Bearer ${token}` }
  } catch {
    return {}
  }
}

/** 路径参数替换 + 去掉未替换的占位（可选路径参数缺失）。 */
export function buildUrl(baseUrl: string, op: ForgeOpSpec, args: Record<string, unknown>): URL {
  let path = op.path
  const pathParams = Object.entries(op.paramIn ?? {}).filter(([, loc]) => loc === 'path')
  for (const [name] of pathParams) {
    const v = args[name]
    if (v !== undefined && v !== null) path = path.replace(`{${name}}`, encodeURIComponent(String(v)))
  }
  // 去掉未替换的占位（可选路径参数缺失）—— 同桌面 buildUrl
  path = path.replace(/\/{[^/]+}/g, '')
  try {
    return new URL(path, baseUrl)
  } catch {
    // baseUrl 可能不含 scheme，兜底直接拼
    return new URL(path, baseUrl + (baseUrl.endsWith('/') ? '' : '/'))
  }
}

/** query 参数（含 list 分页）。 */
export function buildQuery(op: ForgeOpSpec, args: Record<string, unknown>): URLSearchParams {
  const q = new URLSearchParams()
  for (const [name, loc] of Object.entries(op.paramIn ?? {})) {
    if (loc === 'query' && args[name] !== undefined && args[name] !== null) {
      q.set(name, String(args[name]))
    }
  }
  if (op.kind === 'list' && op.pagination) {
    const p = op.pagination as { pageParam?: string; sizeParam?: string; cursorParam?: string }
    if (p.pageParam && args[p.pageParam] !== undefined) q.set(p.pageParam, String(args[p.pageParam]))
    if (p.sizeParam && args[p.sizeParam] !== undefined) q.set(p.sizeParam, String(args[p.sizeParam]))
    if (p.cursorParam && args[p.cursorParam] !== undefined) q.set(p.cursorParam, String(args[p.cursorParam]))
  }
  // ★ 2026-11-23：裸写类 op（契约没声明任何参数，见 derive 的「最小标识字段」）。
  //   这类工具只带一个可选 `id`，而上面两个循环都只发"声明过的参数" —— 不补这一步，
  //   `id` 会被静默丢掉，请求打出去什么都没带，用户看到"调用成功"但业务上没删掉。
  //   只在**完全没声明参数**时兜底（有声明时多传的参数仍不发，避免污染既有请求）。
  if (Object.keys(op.paramIn ?? {}).length === 0) {
    for (const [k, v] of Object.entries(args)) {
      if (v === undefined || v === null) continue
      if (k === 'body') continue
      if (!q.has(k)) q.set(k, String(v))
    }
  }
  return q
}

/** body（create/update）：显式 body 优先，否则把非保留字段收成对象。 */
export function buildBody(op: ForgeOpSpec, args: Record<string, unknown>): string | undefined {
  if (op.kind !== 'create' && op.kind !== 'update') return undefined
  if (args.body !== undefined && args.body !== null) return stringifyJsonLossless(args.body)
  const reserved = new Set<string>(['body'])
  for (const [n, loc] of Object.entries(op.paramIn ?? {})) if (loc === 'path') reserved.add(n)
  const obj: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (!reserved.has(k) && v !== undefined) obj[k] = v
  }
  return Object.keys(obj).length > 0 ? stringifyJsonLossless(obj) : undefined
}

export interface CallForgeOpArgs {
  baseUrl: string
  op: ForgeOpSpec
  args: Record<string, unknown>
  credRef?: string
  signal?: AbortSignal
}

/**
 * 执行一个 op：解密凭据 → 拼 URL/头/体 → fetch → 返回可读文本（含 HTTP 状态行）。
 * 30s 超时；失败返回错误信息文本（不抛，便于模型读到失败原因）。
 */
export async function callForgeOp(args: CallForgeOpArgs): Promise<string> {
  const cred = loadCredential(args.credRef)
  // op 自带 origin 优先（前后端分端口系统：API 在 7011、页面在 3000），否则用连接器 baseUrl
  const effectiveBaseUrl =
    typeof args.op.baseUrl === 'string' && args.op.baseUrl !== '' ? args.op.baseUrl : args.baseUrl
  const url = buildUrl(effectiveBaseUrl, args.op, args.args)
  const q = buildQuery(args.op, args.args)
  if ([...q.keys()].length > 0) url.search = q.toString()

  // kind=login 的凭据要先登录换 token（同步 authHeaders 拿不到这类凭据的头）
  const loginHeads =
    cred !== null && cred.kind === 'login'
      ? await loginAuthHeaders(cred, effectiveBaseUrl, args.credRef ?? '')
      : {}
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...authHeaders(cred),
    ...loginHeads,
  }
  const body = buildBody(args.op, args.args)
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 30_000)
  const onAbort = (): void => ctrl.abort()
  if (args.signal) args.signal.addEventListener('abort', onAbort)
  try {
    const resp = await fetch(url.toString(), {
      method: args.op.method,
      headers,
      body,
      signal: ctrl.signal,
    })
    const text = await resp.text()
    let pretty = text
    const parsedBody = tryParseJsonLossless(text)
    if (parsedBody !== undefined) {
      // 无损再序列化：19 位行 id 保持精确（直接 JSON.parse 会把末几位舍掉）
      pretty = stringifyJsonLossless(parsedBody, { restoreIds: false, indent: 2 })
    }
    // 401 兜底：token 过期 / 被服务端注销 → 清缓存重登一次再试
    if (resp.status === 401 && cred !== null && cred.kind === 'login') {
      loginTokenCache.delete(`${args.credRef ?? ''}@${effectiveBaseUrl}`)
      const retryHeads = await loginAuthHeaders(cred, effectiveBaseUrl, args.credRef ?? '')
      if (Object.keys(retryHeads).length > 0) {
        const retry = await fetch(url.toString(), {
          method: args.op.method,
          headers: { ...headers, ...retryHeads },
          body,
          signal: ctrl.signal,
        })
        const retryText = await retry.text()
        let retryPretty = retryText
        const retryBody = tryParseJsonLossless(retryText)
        if (retryBody !== undefined) {
          retryPretty = stringifyJsonLossless(retryBody, { restoreIds: false, indent: 2 })
        }
        return `HTTP ${retry.status} ${retry.statusText}\n${'-'.repeat(40)}\n${retryPretty}`
      }
    }
    return `HTTP ${resp.status} ${resp.statusText}\n${'-'.repeat(40)}\n${pretty}`
  } catch (e) {
    return `请求失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    clearTimeout(timer)
    if (args.signal) args.signal.removeEventListener('abort', onAbort)
  }
}

/** 一次 op 执行的结构化结果（`callForgeOp` 的文本协议只在这一处解析）。 */
export interface ExecForgeOpResult {
  /** 网络成功且 HTTP < 400。 */
  ok: boolean
  /** HTTP 状态码；0 = 没拿到状态行（网络失败 / 超时）。 */
  status: number
  /** 状态行（`HTTP 200 OK`）或失败首行（`请求失败：…`）。 */
  head: string
  /** 响应体原文（JSON 已 pretty）。 */
  text: string
  /** 响应体能解析成 JSON 时给对象，否则 undefined（非 JSON 响应不算错，由调用方决定）。 */
  json: unknown
  /** `ok=false` 时的人话（`${head}：${正文摘要}`）。 */
  error?: string
}

/**
 * **执行内核**：所有「真发一次 op」的地方都走这里。
 *
 * 以前 `queryReflectView` / `callReflectView` / `readReflectRefOptions` 各自把
 * `"HTTP 200 OK\n----\n{…}"` 这段文本再切一遍（三份重复解析，口径还会漂）。
 * 现在解析只发生在这一处：`callForgeOp` 负责发，`execForgeOp` 负责读懂结果。
 * 后续把业务表工具（`dasep_table_*`）接到真接口时，也应该从这里进来 —— 单出口。
 */
export async function execForgeOp(args: CallForgeOpArgs): Promise<ExecForgeOpResult> {
  const raw = await callForgeOp(args)
  const nl = raw.indexOf('\n')
  const head = nl === -1 ? raw : raw.slice(0, nl)
  const text = nl === -1 ? '' : raw.slice(nl + 1).replace(/^-{3,}\r?\n/, '')
  const statusMatch = /^HTTP\s+(\d{3})/.exec(head)
  const status = statusMatch === null ? 0 : Number(statusMatch[1])
  const ok = statusMatch !== null && status < 400 && !head.startsWith('请求失败')
  let json: unknown
  if (ok && text !== '') {
    // 无损解析：结果里的 19 位 id 是精确字符串，下游（页面 / 模型 / MCP）拿到就能原样回写
    json = tryParseJsonLossless(text)
  }
  return {
    ok,
    status,
    head,
    text,
    json,
    ...(ok ? {} : { error: statusMatch === null ? raw.slice(0, 300) : `${head}：${text.slice(0, 300)}` }),
  }
}
