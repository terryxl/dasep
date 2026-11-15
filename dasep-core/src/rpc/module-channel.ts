/**
 * registerModuleChannel —— 功能模块后端 RPC 的通用宿主（DSH 进程侧）。
 *
 * 把「在 webserver 上挂 `/api/<channel>/*` 前缀路由 + 鉴权 + 信封解析 + 按方法表分发 +
 * 统一错误信封」这套样板收敛成一次，功能模块 backend 只声明方法表即可暴露一个独立
 * RPC channel（走 dasepRPC：自定义 channel，非 DSH 官方 @Remote）。
 *
 * 信封格式与 DSH 官方一致（client-request / server-response + `<channel>/<method>` 斜杠命名），
 * 前端经 dasep-common 的 `createDshRpc().call('<channel>/<method>', { args })` 调用（通用调用器）。
 *
 * 与 dasep-tools（dasep channel）的区别：
 *  - dasep-tools 是**壳的工具 API**（logs/fs/approval/meta/task，channel 固定 `dasep`）；
 *  - 本宿主是**给功能模块用**的——每个模块一个独立 channel（如 `dasep-automation`），
 *    模块 apply() 时挂载、dispose 时卸载，天然配合 ModuleRegistry 的 enable/disable。
 *
 * ⚠️ 生命周期：本函数**只返回路由卸载函数（disposer）**，不自行接入 cordis effect。
 * 因为模块 backend 的 apply 是 async（要 await 开库/建表），cordis 的 activeScope 在
 * await 后不可靠；统一由装配器（dasep-module-backend host 插件）在 sync 段收集 disposer
 * 并接入生命周期，避免时序坑。
 *
 * ⚠️ 依赖注入：cordis 插件（如自动化 backend）用 `inject: ['webServer', 'connection']` 拿
 * 这两个 DSH 服务后传入；本函数不依赖 DSH vendor 类型（窄接口 cast）。
 */
import { type DshToolsRequestEnvelope, type DshToolsResponseEnvelope, type DasepCommandService, type ILogger, getDefaultLogger } from '@dasep-ai/common'

/** DSH webserver 的窄接口（cordis 注入面，运行时同源）。 */
export interface ModuleRpcWebServer {
  register(opts: {
    kind: 'prefix'
    path: string
    handler: (req: unknown, res: unknown) => void | Promise<void>
  }): () => void
}

/** DSH connection 的窄接口（鉴权裁决，运行时同源）。 */
export interface ModuleRpcConnection {
  /** 403 = Host/Origin 栅栏拒绝；401 = 无有效浏览器 cookie；undefined = 放行。 */
  requestRejection(request: unknown): 401 | 403 | undefined
}

/**
 * 会话落盘数据清理请求（2026-11-14 数字员工删除级联）。
 *
 * 语义 = 「这些会话从此不存在」：DSH 归档停活 → 删会话目录（jsonl）→ 清投影缓存域行 →
 * 清 DASEP 元数据（dasep_session_meta / dasep_message_meta / 长会话镜像）→ 落删除墓碑。
 */
export interface DasepSessionPurgeRequest {
  /** 显式会话 id（`session-<uuid>` 全键或裸 uuid，宿主内自行规范化）。 */
  readonly sessionIds?: readonly string[]
  /**
   * 按工作空间目录前缀清理：命中 DSH workspace 记录（`path` 在该目录内）的全部会话一并删除。
   * 用于「删员工 / 删群」——映射表可能漏记，但目录是唯一真源（群里所有对话都在 `shared/`、
   * 任务对话在 `tasks/<taskId8>-<slug>/`）。
   */
  readonly cwdPrefixes?: readonly string[]
  /** 命中 cwdPrefixes 的 DSH workspace 登记是否一并摘除（默认 true）。 */
  readonly removeWorkspaces?: boolean
}

/** 会话落盘数据清理结果。 */
export interface DasepSessionPurgeResult {
  /** 清理链路走完的会话 id（含磁盘本来就不存在的幂等成功）。 */
  readonly deleted: readonly string[]
  /** 未能清理的会话（文件被占用 / 权限等）：调用方只需记录，不阻断业务删除。 */
  readonly failed: readonly { readonly sessionId: string; readonly error: string }[]
  /** 归档阶段报错的会话（多半是「会话本来就不存在」）：仍尝试了磁盘清理。 */
  readonly archiveErrors: readonly { readonly sessionId: string; readonly error: string }[]
  /** 摘掉的 DSH workspace 登记数。 */
  readonly workspacesRemoved: number
}

/**
 * 宿主「会话真删除」桥（`dasep-session-delete` 插件 provide 的 cordis 服务，可选）。
 *
 * 为什么模块后端需要它：数字员工删除是**业务侧**动作（模块 backend 里的 RPC），但会话正文
 * 落在 DSH 的 jsonl / 投影缓存 / meta 里，只有宿主侧才拿得到 `workspaceRegistry` 与
 * `sessionProjectionCache`。模块后端拿不到就退化为「只删业务行」，会留下「员工删了、聊天还在」
 * 的孤儿（2026-11-14 用户报的正是这个）。缺省 undefined = 宿主未装配该桥，模块侧记日志降级。
 */
export interface DasepSessionPurgePort {
  purgeSessions(request: DasepSessionPurgeRequest): Promise<DasepSessionPurgeResult>
}

/** registerModuleChannel 所需的 cordis 上下文子集（webServer / connection 必需）。 */
export interface ModuleRpcContext {
  webServer: ModuleRpcWebServer
  connection: ModuleRpcConnection
  /** 已注入的日志器；缺省回退进程级默认 logger。 */
  dasepLogger?: ILogger
  /**
   * 已装配的命令注册表（dasep-common command），宿主把 `ctx.dasepCommands` 透传给模块，
   * 模块 backend 可在 apply 里 `register()` 自己的 slash 命令（如 /视频下载）。缺省可空。
   */
  dasepCommands?: DasepCommandService
  /**
   * 会话落盘数据清理桥。模块删除业务实体（员工/群/任务）时用它连带清 DSH 侧落盘数据；
   * 缺省 = 宿主未装配（模块侧记日志、只删业务行）。
   */
  dasepSessionPurge?: DasepSessionPurgePort
}

/** 一个 RPC handler：入参为信封 payload.args，返回任意 JSON 值。 */
export type ModuleRpcHandler = (args: Record<string, unknown>) => Promise<unknown>

/** 方法表：`<namespace>/<method>` 键 → handler。 */
export type ModuleRpcMethods = Record<string, ModuleRpcHandler>

/** 读取请求 body（JSON 信封；非 JSON / 超大限流返回 null）。 */
function readBody(req: import('node:http').IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 64 * 1024) {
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

/**
 * 在 webserver 上挂一个 `/api/<channel>/*` 前缀路由并分发到方法表。
 * @param ctx - cordis 上下文子集（webServer / connection）。
 * @param channel - channel 名（如 `dasep-automation`）；路由挂在 `/api/<channel>`。
 * @param methods - 方法表（键 `<namespace>/<method>`，前端 `call('<channel>/<method>')` 命中）。
 * @returns 卸载函数（卸路由）；ctx.effect 存在时自动接入 cordis 生命周期。
 */
export function registerModuleChannel(
  ctx: ModuleRpcContext,
  channel: string,
  methods: ModuleRpcMethods,
): () => void {
  // cordis 的 ctx 是 Proxy：未声明 `dasepLogger` 注入时，访问 `ctx.dasepLogger` 会抛
  // "cannot get property ... without inject"，导致挂载直接崩（见审批中枢激活失败）。
  // 这里兜底：拿不到就回退进程级默认 logger，不影响 RPC 挂载。
  const log = () => {
    try {
      return ctx.dasepLogger ?? getDefaultLogger(`dasep-${channel}`)
    } catch {
      return getDefaultLogger(`dasep-${channel}`)
    }
  }
  const routePath = `/api/${channel}`

  // 响应信封与官方完全一致：result = { ok:true, value } | { ok:false, error:{code,message,details} }
  // （前端 rpc.ts 的 parseResponse 按此解析，前端无需差异分支）
  const respond = (res: import('node:http').ServerResponse, dto: DshToolsResponseEnvelope): void => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(dto))
  }
  const respondError = (
    res: import('node:http').ServerResponse,
    rpcId: string,
    code: string,
    message: string,
  ): void => {
    respond(res, {
      type: 'server-response',
      rpcId,
      result: { ok: false, error: { code, message, details: {} } },
    })
  }

  const dispose = ctx.webServer.register({
    kind: 'prefix',
    path: routePath,
    handler: async (req, res) => {
      const r = req as import('node:http').IncomingMessage
      const s = res as import('node:http').ServerResponse
      // 鉴权：与 DSH 官方 /api 通道同一套裁决（Host/Origin 栅栏 → 403；浏览器 cookie → 401）。
      // 必须自己调：我们的前缀 `/api/<channel>` 比官方 `/api` 长，webServer 按最长前缀匹配
      // → 官方那条带 connection.admit 的路由永不命中我们。
      const rejected = ctx.connection.requestRejection(r)
      if (rejected !== undefined) {
        s.writeHead(rejected, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        s.end(rejected === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      if (r.method !== 'POST') {
        respondError(s, '', 'METHOD_NOT_ALLOWED', 'method not allowed')
        return
      }
      const raw = await readBody(r)
      if (raw === null) {
        respondError(s, '', 'INVALID_BODY', 'invalid body')
        return
      }
      let envelope: DshToolsRequestEnvelope | null = null
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed !== null && typeof parsed === 'object') {
          const m = parsed as Record<string, unknown>
          if (m.type === 'client-request' && typeof m.method === 'string' && typeof m.rpcId === 'string') {
            envelope = {
              type: 'client-request',
              rpcId: m.rpcId,
              method: m.method,
              payload: m.payload !== null && typeof m.payload === 'object'
                ? (m.payload as { args: Record<string, unknown> })
                : { args: {} },
            }
          }
        }
      } catch {
        envelope = null
      }
      if (envelope === null) {
        respondError(s, '', 'MALFORMED_ENVELOPE', 'malformed envelope')
        return
      }
      const { rpcId, method, payload } = envelope
      // 信封 method 形如 `<channel>/<namespace>/<method>`；方法表键 = 去掉 channel 前缀
      const key = method.startsWith(`${channel}/`) ? method.slice(`${channel}/`.length) : method
      const handler = methods[key]
      if (typeof handler !== 'function') {
        respondError(s, rpcId, 'UNKNOWN_METHOD', `未知方法：${channel}/${key}`)
        return
      }
      try {
        const result = await handler(payload.args)
        respond(s, { type: 'server-response', rpcId, result: { ok: true, value: result } })
      } catch (error) {
        log().error(`[${channel}] ${key} 失败`, {
          channel,
          key,
          rpcId,
          error: error instanceof Error ? error.message : String(error),
        })
        respondError(s, rpcId, 'MODULE_RPC_ERROR', (error instanceof Error ? error.message : String(error)).slice(0, 800))
      }
    },
  })

  log().debug(`模块 RPC 已挂载：${routePath}/*（channel=${channel}）`)

  return dispose
}
