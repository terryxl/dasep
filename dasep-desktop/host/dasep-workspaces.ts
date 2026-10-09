/**
 * dasep-workspaces —— DASEP「已登记工作空间」列表的 host 桥（unary 一次性读取）。
 *
 * 背景：workspace 控制器没有一个 unary 的列表端点 —— 全量注册表的唯一 RPC 出口是
 * `workspace/follow` 这个流（首帧 baseline = 全部，之后增量）；webview 只有
 * `/api/*` HTTP 通道，读不到 DSH 的 storageDomain 内部表。因此做薄桥：
 * 直接读 DSH 工作空间注册表 `workspaceRegistry.list()`，经 `/api/dasep-workspaces/*`
 * prefix 路由暴露给前端（信封与 dasep-tools 同款：client-request / server-response）。
 *
 * 与 dasep-tools 相反，本插件**有意**依赖 DSH 运行时服务 `workspaceRegistry`：
 * 列表的语义就是「所有经 `workspace/create` **创建/登记过**的工作空间」（注册表
 * display order = 新创建的在前）。只有会话、没登记过的目录（如 dev 环境被
 * `process.cwd()` 带上会话的仓库目录）不入列 —— 这正是「只要创建了就展示出来」
 * 与旧「只要用过（开过会话）才显示」的差别所在。
 *
 * 前端只见 `client.listWorkspaces()`（src/dsh/client.ts）；channel 常量两端各自
 * 维护（与 SETTINGS_CHANNEL 同款：字符串镜像，不引 common 包）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

export const name = 'dasep-workspaces'

/**
 * 依赖两个 DSH 运行时服务（都是 vendor 的**官方注册名**，不可改）：
 * - `webServer` —— 挂 `/api/<CHANNEL>` 前缀路由（见 vendor host/webserver，服务名
 *   由 `super(ctx, 'webServer')` 注册）。**漏了它会在 `c.webServer.register(...)`
 *   处抛 `cannot get property "webServer" without inject`**，`apply` 整体失败 →
 *   路由根本没挂上 → 前端 `listWorkspaces()` 拿到 404 → 列表恒为空
 *   （「创建好了但列表显示不出来」的真因）；
 * - `workspaceRegistry` —— 读工作空间注册表（vendor .../workspace/workspace 的
 *   `WorkspaceRegistry`）。
 *
 * 与 `dasep-tools` / `dasep-frontend` 同一形态：inject 写全，`apply` 内直接
 * `c.webServer` / `c.workspaceRegistry`（cordis 只允许读已 inject 的服务属性）。
 */
export const inject = ['webServer', 'workspaceRegistry']

/** 独立 prefix 的 channel（与 tools 的 `/api/dasep/*` 不冲突：块字符分隔）。 */
const CHANNEL = 'dasep-workspaces'

/** 请求体上限（一个信封足够小；防流式灌入）。 */
const MAX_BODY = 64 * 1024

/** 注册表 `Workspace` 的结构子集（结构化类型，不引 @deepseek-ai 运行时包）。 */
interface WorkspaceLike {
  /** 工作空间 id（DSH 品牌类型，运行上是字符串）。 */
  id: string
  /** 目录绝对路径（判定归属的 canonical 路径）。 */
  path: string
  /** 展示标题（登记时默认目录名；经 workspace/rename 可改）。 */
  title: string
  /** 计入该工作空间目录下的会话 id。 */
  readonly sessionIds: readonly string[]
  createdAt: string
  updatedAt: string
}

/** 注册表服务 `list()` 的结构子集。 */
interface RegistryLike {
  /** 全部登记工作空间（display order：新创建在前）。 */
  list(): readonly WorkspaceLike[]
}

/** 读取请求 body（JSON 信封；非 JSON / 超大限流返回 null）。 */
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

interface RequestEnvelope {
  type: 'client-request'
  rpcId: string
  method: string
  args: Record<string, unknown>
}

interface ResponseEnvelope {
  type: 'server-response'
  rpcId: string
  result:
    | { ok: true; value: unknown }
    | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }
}

function parseEnvelope(raw: string): RequestEnvelope | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const m = parsed as Record<string, unknown>
  if (m.type !== 'client-request' || typeof m.method !== 'string' || typeof m.rpcId !== 'string') return null
  const payload = m.payload === null || typeof m.payload !== 'object' ? {} : (m.payload as Record<string, unknown>)
  return {
    type: 'client-request',
    rpcId: m.rpcId,
    method: m.method,
    args: payload.args === null || typeof payload.args !== 'object' ? {} : (payload.args as Record<string, unknown>),
  }
}

/**
 * 装配：挂 `/api/dasep-workspaces` 前缀路由，只提供 `list`（注册表全量，display order）。
 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    webServer: {
      register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
    }
    workspaceRegistry: RegistryLike
  }
  const registry = c.workspaceRegistry

  const respond = (res: ServerResponse, envelope: ResponseEnvelope): void => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(envelope))
  }

  c.effect(() => c.webServer.register({
    kind: 'prefix',
    path: `/api/${CHANNEL}`,
    handler: async (req, res) => {
      const r = req as IncomingMessage
      const s = res as ServerResponse
      if (r.method !== 'POST') {
        respond(s, {
          type: 'server-response',
          rpcId: '',
          result: { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed', details: {} } },
        })
        return
      }
      const raw = await readBody(r)
      if (raw === null) {
        respond(s, {
          type: 'server-response',
          rpcId: '',
          result: { ok: false, error: { code: 'INVALID_BODY', message: 'invalid body', details: {} } },
        })
        return
      }
      const envelope = parseEnvelope(raw)
      if (envelope === null) {
        respond(s, {
          type: 'server-response',
          rpcId: '',
          result: { ok: false, error: { code: 'MALFORMED_ENVELOPE', message: 'malformed envelope', details: {} } },
        })
        return
      }
      const key = envelope.method.startsWith(`${CHANNEL}/`) ? envelope.method.slice(`${CHANNEL}/`.length) : envelope.method
      if (key !== 'list') {
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: false, error: { code: 'UNKNOWN_METHOD', message: `未知方法：${CHANNEL}/${key}`, details: {} } },
        })
        return
      }
      const workspaces = registry.list().map((w) => ({
        workspaceId: w.id,
        path: w.path,
        title: w.title,
        sessionIds: w.sessionIds,
        createdAt: w.createdAt,
        updatedAt: w.updatedAt,
      }))
      respond(s, {
        type: 'server-response',
        rpcId: envelope.rpcId,
        result: { ok: true, value: { workspaces } },
      })
    },
  }), 'dasep-workspaces: /api/dasep-workspaces/* registry list')
}

/** 本插件带副作用（注册路由），无需默认导出（与 dasep-tools 同形态：具名导出）。 */