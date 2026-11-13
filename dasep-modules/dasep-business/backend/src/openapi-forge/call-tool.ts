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

/** 凭据形态（与 secrets.json 条目一致）。 */
export interface ForgeCredential {
  kind?: string
  username?: string
  password?: string
  token?: string
  headerName?: string
  headerValue?: string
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
  return q
}

/** body（create/update）：显式 body 优先，否则把非保留字段收成对象。 */
export function buildBody(op: ForgeOpSpec, args: Record<string, unknown>): string | undefined {
  if (op.kind !== 'create' && op.kind !== 'update') return undefined
  if (args.body !== undefined && args.body !== null) return JSON.stringify(args.body)
  const reserved = new Set<string>(['body'])
  for (const [n, loc] of Object.entries(op.paramIn ?? {})) if (loc === 'path') reserved.add(n)
  const obj: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (!reserved.has(k) && v !== undefined) obj[k] = v
  }
  return Object.keys(obj).length > 0 ? JSON.stringify(obj) : undefined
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
  const url = buildUrl(args.baseUrl, args.op, args.args)
  const q = buildQuery(args.op, args.args)
  if ([...q.keys()].length > 0) url.search = q.toString()

  const headers: Record<string, string> = { Accept: 'application/json', ...authHeaders(cred) }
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
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2)
    } catch {
      /* 非 JSON 原文返回 */
    }
    return `HTTP ${resp.status} ${resp.statusText}\n${'-'.repeat(40)}\n${pretty}`
  } catch (e) {
    return `请求失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    clearTimeout(timer)
    if (args.signal) args.signal.removeEventListener('abort', onAbort)
  }
}
