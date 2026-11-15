/**
 * dasep-sessions —— DASEP「会话列表」的 host 瘦身端点（channel=`dasep-sessions`，method=`list`）。
 *
 * ## 为什么需要它
 *
 * DSH 官方 `POST /api/session/list` 返回**全量** `SessionSummary[]`：抓包里 281 行 /
 * 198,181 B，其中 `projections` 占 60.8%（16 个投影键），且**每次打开会话**都要重付一次
 * （审计报告 `docs/dasep/task-chat-request-audit.zh.md` §14）。官方 UI 自己也是首屏全量、
 * 之后靠 `$events` 增量 —— 全量本身是设计，但 dasep 侧栏只需要「id / 标题 / 时间 / 状态」，
 * 剩下 93% 的行（数字员工与团队会话）压根不该出现在主程序侧栏。
 *
 * 本插件在 host 侧先**按 cwd 剔除非主程序会话**，再只带 2 个投影键（`title` /
 * `sessionListMetadata`）出门：281 行 198 KB → 约 20 行 4–10 KB（见方案 §5）。
 * `projections` 是**部分投影**（vendor `manager.ts:434-437`：「A list block is partial」），
 * 少给键在契约内，客户端按声明面（`SessionListItem`）解析即可。
 *
 * ## 口径
 *
 * - 列表语义仍以 DSH 为准：可见 = `sessionQuery.listSessions()`（live + 已持久化），按
 *   `updatedAt = max(header.createdAt, sessionListMetadata.lastPromptAt)` 倒序。
 * - `cwd` 给了就只返回该工作空间（Windows 路径大小写不敏感）；没给就排除
 *   `<资源根>/workspaces/{employee-,team-}*`（与前端 `isEmployeeWorkspaceCwd` 同一判据，
 *   资源根取自桌面配置 `employeeModule.storage.resourceRoot`，默认 `~/.dasep`）。
 * - 只读：不激活 Agent、不 seed 折叠（与 `ApiSessionList.list` 同款；冷行投影走缓存）。
 * - 复用：基线（`listSessions` 结果）在进程内做 3s 单飞缓存（`LIST_TTL_MS`），
 *   写操作后的校正带 `args.fresh` 绕过 —— 见该常量注释。
 *
 * ⚠️ 官方 `session/list` **保留**为兜底：本端点失败 / 未装配时前端自动回落（见
 * `dasep-component/src/chat-view/services/client.ts#listSessions`），不给首屏留单点。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { sep } from 'node:path'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { readDesktopConfig } from '@dasep-ai/storage'

export const name = 'dasep-sessions'

/** 日志定位（LogWhere 同款），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-sessions.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用：DSH 侧无 `ctx.dasepLogger`）。 */
const log = () => getDefaultLogger('dasep-sessions')

/**
 * 依赖的 DSH 运行时服务（官方注册名，不可改）：
 * - `webServer`  —— 挂 `/api/<CHANNEL>` 前缀路由；
 * - `connection` —— 只借鉴权裁决（我们前缀更长，官方带鉴权的 `/api` 路由不会命中）；
 * - `sessionQuery` —— `listSessions()`：全部可见会话的 header（不激活 Agent）；
 * - `sessions`    —— live 会话对象（有 `header`，投影快照要它）；
 * - `agents`      —— `status === 'running'` / `session === session` 判活；
 * - `sessionProjections` —— `summaryKeys()` + `snapshot()`：只取 title / listMetadata。
 */
export const inject = ['webServer', 'connection', 'sessionQuery', 'sessions', 'agents', 'sessionProjections']

/** 独立 prefix 的 channel（与 `/api/dasep-workspaces` 同款，块字符分隔不冲突）。 */
const CHANNEL = 'dasep-sessions'

/** 请求体上限（信封极小；防流式灌入）。 */
const MAX_BODY = 64 * 1024

/** 默认返回条数：侧栏一屏 + 缓冲，够用且把 198 KB 压到 KB 级。 */
const DEFAULT_LIMIT = 60

/**
 * 基线复用窗口（ms）：`sessionQuery.listSessions()` 是「把全部会话 jsonl 枚举一遍」的
 * 全量扫描（实测 281 文件、450–1450 ms，**与返回体积无关** —— 瘦身只是把包变小），
 * 而侧栏 / 工作空间浮层 / 会话搜索常在同一个窗口里各打一发，每发都在扫同一批文件。
 *
 * 窗口内的第二发直接复用上一批 records；在途时并发请求共享同一个 Promise（单飞）——
 * 与 vendor `ClientSessions.refreshList` 的「单飞 + 基线」同款。
 *
 * ⚠️ 写入后必须能立刻看到（新建 / 改名 / 删除 / 撤销归档）：前端写操作后的真值校正会带
 * `args.fresh = true` 绕过本缓存（见 `sessionListStore.ts#refreshSessionList({force})`）；
 * 即便漏传，最多也滞后一个窗口。
 */
const LIST_TTL_MS = 3_000

/** 单次最多返回条数（防前端把 limit 传成 Infinity 把优势吃掉）。 */
const MAX_LIMIT = 500

/** 只带这两个投影键（其余 14 个全仓零消费，见方案 §5 表）。 */
const KEPT_PROJECTION_KEYS = ['title', 'sessionListMetadata'] as const

/** 员工 / 团队工作空间 cwd 判据（与前端 `isEmployeeWorkspaceCwd` 对齐）。 */
const EMP_WORKSPACE_CWD_RE = /[/\\]\.dasep[/\\]workspaces[/\\](?:employee-|team-)/i

// ── 结构化类型子集（不引 @deepseek-ai 运行时包：host 插件按 vendor 契约读字段即可） ─────────

interface SessionHeaderLike {
  readonly id: string
  readonly cwd?: string
  readonly createdAt: number
  readonly parentSession?: string
  readonly origin?: string
}

interface SessionRecordLike {
  readonly header: SessionHeaderLike
  readonly formatStatus?: string
}

interface SessionLike {
  readonly id: string
  readonly header: SessionHeaderLike
}

interface ProjectionBlockLike {
  readonly asOfSeq: number
  readonly values: Record<string, unknown>
}

interface SummaryLike {
  /**
   * 摘要投影的 key 集合（只含注册了 summary 的键）。
   *
   * ⚠️ 运行期实测**不一定是数组**：`ApiSessionList.projectionsFor` 只把它当可迭代/可透传的
   * 值用（`summaryKeys()` → `snapshot(session, keys)`），vendor 实现返回的是 `ReadonlySet`。
   * 所以这里按 `Iterable<string>` 归一化，别直接 `.filter()`（会 TypeError 并把整行投影吞掉）。
   */
  summaryKeys(): unknown
  snapshot(session: unknown, keys: readonly string[]): ProjectionBlockLike | undefined
}

interface ProjectionCacheLike {
  cachedSnapshot(header: unknown, keys: readonly string[]): ProjectionBlockLike | undefined
}

interface CtxLike {
  effect(fn: () => () => void, label?: string): void
  webServer: {
    register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
  }
  connection: { requestRejection(request: unknown): 401 | 403 | undefined }
  sessionQuery: { listSessions(signal?: AbortSignal): Promise<readonly SessionRecordLike[]> }
  sessions: { get(id: string): SessionLike | undefined }
  agents: { get(id: string): { status?: string; session?: unknown } | undefined }
  sessionProjections: SummaryLike
  /** 冷行投影缓存（`@deepseek-ai/dsh-session-projection-cache`，可选挂载）。 */
  get?(name: string): unknown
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

/** 一条瘦身行（= 前端 `SessionListItem` + 两个投影键）。 */
interface SessionRow {
  sessionId: string
  updatedAt: number
  blank: boolean
  running: boolean
  formatStatus?: string
  agentAvailable?: boolean
  cwd?: string
  parentSessionId?: string
  origin?: string
  projections?: { kind: string; asOfSeq: number; values: Record<string, unknown> }
}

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

function parseEnvelope(raw: string): RequestEnvelope | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'parseEnvelope' }, error, {
      channel: CHANNEL,
      raw: raw.slice(0, 500),
      rawLength: raw.length,
    })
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

/** 归一化路径用于 cwd 比较（Windows 大小写不敏感 + 分隔符统一）。 */
function canonical(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 读桌面配置里的员工资源根下的 `<root>/workspaces` 前缀（canonical，正斜杠 + 小写）。 */
function employeeWorkspacePrefixes(): readonly string[] {
  try {
    const cfg = readDesktopConfig() as unknown as Record<string, unknown>
    const mod = cfg.employeeModule
    const storage = mod !== null && typeof mod === 'object' ? (mod as Record<string, unknown>).storage : undefined
    const raw = storage !== null && typeof storage === 'object' ? (storage as Record<string, unknown>).resourceRoot : undefined
    const root = typeof raw === 'string' ? canonical(raw.trim()) : ''
    // 默认根不需要进表：硬编码正则已覆盖 `.dasep`（含带用户名的绝对路径）。
    if (root === '' || root.endsWith('/.dasep')) return []
    return [`${root}/workspaces`]
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'employeeWorkspacePrefixes' }, error, {})
    return []
  }
}

/** 该 cwd 是否属于员工 / 团队工作空间（= 主程序侧栏不展示的那批）。 */
function isForeignWorkspaceCwd(cwd: string | undefined, prefixes: readonly string[]): boolean {
  if (typeof cwd !== 'string' || cwd === '') return false
  if (EMP_WORKSPACE_CWD_RE.test(cwd)) return true
  if (prefixes.length === 0) return false
  const n = canonical(cwd)
  return prefixes.some((pre) => n.startsWith(`${pre}/employee-`) || n.startsWith(`${pre}/team-`))
}

/**
 * 装配：挂 `/api/dasep-sessions` 前缀路由，只提供 `list`。
 *
 * 入参 `args`：
 * - `cwd?: string`  只看某个工作空间（不传 = 排除员工/团队后全量）；
 * - `limit?: number` 返回条数上限（默认 60，封顶 500）。
 */
export function apply(ctx: unknown): void {
  const c = ctx as CtxLike
  const dasepConnection = c.connection
  const query = c.sessionQuery
  const sessions = c.sessions
  const agents = c.agents
  const projections = c.sessionProjections

  const respond = (res: ServerResponse, envelope: ResponseEnvelope): void => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(envelope))
  }

  /** 上一批基线（TTL 内复用）。与 `baselineInflight` 一起构成「单飞 + 短缓存」。 */
  let baseline: { at: number; records: readonly SessionRecordLike[] } | null = null
  let baselineInflight: Promise<readonly SessionRecordLike[]> | null = null
  /** 扫描代际：只让**最新**一次扫描的写进缓存（见 readBaseline 的并发说明）。 */
  let baselineSeq = 0

  /**
   * 取基线（会话 records）：TTL 内直接复用，在途时共享同一 Promise。
   * @param fresh 绕过 TTL 与在途请求（写操作后的真值校正必须看到刚写进去的东西）。
   * @returns `reused` = 本次没有真去扫磁盘（命中缓存或搭了在途请求的车）。
   *
   * 并发细节：`fresh` 会**另起一次扫描**而不是搭在途的车 —— 在途那次可能开始于写入之前。
   * 于是同时可能有两次扫描，用 `baselineSeq` 保证「先发起、后完成」的旧结果不会覆盖
   * 新结果写进缓存（否则后续 3s 又会返旧数据）。
   */
  const readBaseline = async (
    fresh: boolean,
  ): Promise<{ records: readonly SessionRecordLike[]; reused: boolean }> => {
    if (!fresh && baseline !== null && Date.now() - baseline.at < LIST_TTL_MS) {
      return { records: baseline.records, reused: true }
    }
    if (!fresh && baselineInflight !== null) return { records: await baselineInflight, reused: true }
    const seq = ++baselineSeq
    const request = query
      .listSessions()
      .then((records) => {
        if (seq === baselineSeq) baseline = { at: Date.now(), records }
        return records
      })
      .finally(() => {
        if (baselineInflight === request) baselineInflight = null
      })
    baselineInflight = request
    return { records: await request, reused: false }
  }

  const fail = (res: ServerResponse, rpcId: string, code: string, message: string): void => {
    respond(res, { type: 'server-response', rpcId, result: { ok: false, error: { code, message, details: {} } } })
  }

  /** `summaryKeys()` 的返回值归一化成字符串数组（数组 / Set / 任意可迭代都吃）。 */
  const summaryKeyList = (): readonly string[] => {
    const raw = projections.summaryKeys()
    if (raw === null || typeof raw !== 'object') return []
    if (Array.isArray(raw)) return raw.filter((k): k is string => typeof k === 'string')
    if (typeof (raw as Iterable<unknown>)[Symbol.iterator] === 'function') {
      return [...(raw as Iterable<unknown>)].filter((k): k is string => typeof k === 'string')
    }
    return []
  }

  /** 只取 title / sessionListMetadata 的投影块（失败时不带投影，保持行可用）。 */
  const narrowProjections = (
    header: SessionHeaderLike,
    live: SessionLike | undefined,
  ): SessionRow['projections'] => {
    try {
      const keys = summaryKeyList().filter((k) => (KEPT_PROJECTION_KEYS as readonly string[]).includes(k))
      if (keys.length === 0) return undefined
      const block = live !== undefined
        ? projections.snapshot(live, keys)
        : (c.get?.('sessionProjectionCache') as ProjectionCacheLike | undefined)?.cachedSnapshot(header, keys)
      if (block === undefined || Object.keys(block.values).length === 0) return undefined
      const values: Record<string, unknown> = {}
      for (const k of keys) if (k in block.values) values[k] = block.values[k]
      if (Object.keys(values).length === 0) return undefined
      return { kind: 'sequenced', asOfSeq: block.asOfSeq, values }
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'narrowProjections' }, error, { sessionId: header.id })
      return undefined
    }
  }

  const buildRow = (record: SessionRecordLike): SessionRow => {
    const header = record.header
    const live = sessions.get(header.id)
    const projectionsBlock = narrowProjections(header, live)
    const metadata = projectionsBlock?.values.sessionListMetadata as
      | { blank?: unknown; lastPromptAt?: unknown }
      | undefined
    const blankValue = typeof metadata?.blank === 'boolean' ? metadata.blank : false
    const lastPromptAt = typeof metadata?.lastPromptAt === 'number' ? metadata.lastPromptAt : 0
    const agent = agents.get(header.id)
    return {
      sessionId: header.id,
      updatedAt: Math.max(header.createdAt, lastPromptAt),
      blank: blankValue,
      running: agent?.status === 'running',
      ...(typeof record.formatStatus === 'string' ? { formatStatus: record.formatStatus } : {}),
      ...(agent === undefined ? {} : { agentAvailable: live !== undefined && agent.session === live }),
      ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
      ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
      ...(header.origin === undefined ? {} : { origin: header.origin }),
      ...(projectionsBlock === undefined ? {} : { projections: projectionsBlock }),
    }
  }

  c.effect(() => c.webServer.register({
    kind: 'prefix',
    path: `/api/${CHANNEL}`,
    handler: async (req, res) => {
      const r = req as IncomingMessage
      const s = res as ServerResponse
      // 鉴权：与 DSH 官方 /api 通道同一套裁决（Host/Origin 栅栏 → 403；浏览器 cookie → 401）。
      const rejected = dasepConnection.requestRejection(r)
      if (rejected !== undefined) {
        s.writeHead(rejected, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        s.end(rejected === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      if (r.method !== 'POST') {
        fail(s, '', 'METHOD_NOT_ALLOWED', 'method not allowed')
        return
      }
      const raw = await readBody(r)
      if (raw === null) {
        fail(s, '', 'INVALID_BODY', 'invalid body')
        return
      }
      const envelope = parseEnvelope(raw)
      if (envelope === null) {
        fail(s, '', 'MALFORMED_ENVELOPE', 'malformed envelope')
        return
      }
      const key = envelope.method.startsWith(`${CHANNEL}/`) ? envelope.method.slice(`${CHANNEL}/`.length) : envelope.method
      if (key !== 'list') {
        fail(s, envelope.rpcId, 'UNKNOWN_METHOD', `未知方法：${CHANNEL}/${key}`)
        return
      }

      const cwdArg = envelope.args.cwd
      const wantedCwd = typeof cwdArg === 'string' && cwdArg.trim() !== '' ? canonical(cwdArg) : undefined
      const limitArg = envelope.args.limit
      const limit = typeof limitArg === 'number' && Number.isFinite(limitArg)
        ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(limitArg)))
        : DEFAULT_LIMIT
      /** 写操作后的真值校正（绕过 3s 复用窗口）；其它调用一律允许复用。 */
      const fresh = envelope.args.fresh === true

      try {
        const { records, reused } = await readBaseline(fresh)
        const prefixes = wantedCwd === undefined ? employeeWorkspacePrefixes() : []
        const visible = records.filter((record) => {
          const cwd = record.header.cwd
          if (wantedCwd !== undefined) return cwd !== undefined && canonical(cwd) === wantedCwd
          return !isForeignWorkspaceCwd(cwd, prefixes)
        })
        const rows = visible.map(buildRow).sort((a, b) => b.updatedAt - a.updatedAt)
        const items = rows.slice(0, limit)
        log().info('会话列表瘦身端点被调用', {
          where: `${WHERE.file}#list`,
          fields: {
            total: records.length,
            visible: rows.length,
            returned: items.length,
            cwd: wantedCwd ?? null,
            fresh,
            reused,
            sep,
            bytes: JSON.stringify(items).length,
          },
        })
        respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { items, total: rows.length } } })
      } catch (error) {
        logCatch(log(), { ...WHERE, fn: 'list' }, error, { args: envelope.args })
        fail(s, envelope.rpcId, 'LIST_FAILED', 'session list failed')
      }
    },
  }), 'dasep-sessions: /api/dasep-sessions/* slim list')
}
