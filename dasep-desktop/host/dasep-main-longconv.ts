/**
 * dasep-main-longconv —— 主程序任务对话长会话补写桥（P1-1 = 主程序阶段 2，方案 A）。
 *
 * 职责（存储选型方案 A「SQLite 收口读/审计/检索权威 + 写入双写」的主程序侧落地）：
 *   1. 主程序 Chat.tsx 发送（DSH session/prompt accepted）之后，把该条用户消息镜像到
 *      SQLite —— 与员工侧同库同表（dasep.db / dasep_session_message，员工模块 DAO 复用），
 *      未来 P1-1 检索单库统一；主程序会话映射自建 `dasep_main_session`（员工映射表
 *      chat_kind CHECK 不含 'main'，进不去，故独立小表）。
 *   2. 双写时序纪律与员工侧一致：**只在 DSH accepted 之后补写**、失败 warn 不阻断
 *      （fail-open）、不重复投喂（前端仅在 submit ok 后调一次）；不改变主程序会话行为。
 *   3. 读/审计端点：listByCursor（供审计与 P1-1 检索）；删改联动端点：removeMany /
 *      removeBySession（消息删除桥 dasep-message-delete 与会话删除桥 dasep-session-delete
 *      在各自成功后调用清理，与员工侧「删除后连带清理」口径一致）。
 *
 * 库与表：
 *   - dasep.db（~/.dasep/storage/dasep.db，与员工模块同库）——消息复用 dasep_session_message
 *     （session_id = 主程序 DSH sessionId，全局唯一不与员工会话冲突）；
 *   - dasep_main_session（本桥 ensure 自建，IF NOT EXISTS 幂等）：
 *     session_id PK / scenario / owner / context_key / created_at（mapKey 语义见
 *     dasep-common/long-conversation/types.ts：主程序 = { scenario:'main', owner:'main' }）。
 *
 * 挂载见 dasep-frontend.patch.yml 的 `dasep-main-longconv` 行；前端补写调用见
 * dasep-desktop/src/pages/Chat.tsx#mirrorMainMessage。
 */
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getDefaultLogger, logCatch, getDbRoot, type IAppDb } from '@dasep-ai/common'
import { createAppDbAt } from '@dasep-ai/storage'
import { ensureDigitalEmployeeSchema, createSessionMessageStore, type SessionMessageStore } from '../../dasep-modules/dasep-employee/backend/src/db/index.ts'

export const name = 'dasep-main-longconv'

/** 日志定位。 */
const WHERE = { file: 'dasep-desktop/host/dasep-main-longconv.ts', fn: 'apply' }

/** 进程级默认 logger。 */
const log = () => getDefaultLogger('dasep-main-longconv')

/** cordis inject 依赖：借 webServer 挂前缀路由 + connection 的鉴权裁决（与 dasep-meta 同款）。 */
export const inject = ['webServer', 'connection']

/** 独立 prefix 的 channel。 */
const CHANNEL = 'dasep-main-longconv'

/** 请求体上限（消息正文可达较长，放宽到 512KB）。 */
const MAX_BODY = 512 * 1024

/** sessionId 安全格式（DSH 会话全键）。 */
const SESSION_ID_RE = /^[\w-]{1,64}$/

/** 消息 id 安全格式（uuid 或 slug）。 */
const MESSAGE_ID_RE = /^[\w.-]{1,128}$/

/** 主程序补写消息单条上限（与员工 dasep_chat_message 参数化默认同口径；防异常灌入）。 */
const CONTENT_MAX = 8000

/** 单调递增毫秒（会话内 seq 游标；同毫秒连续写入分先后）。 */
let lastTs = 0
function nextTs(): number {
  const now = Date.now()
  lastTs = Math.max(now, lastTs + 1)
  return lastTs
}

/** 模块级 DAO 句柄（单例）。 */
let messageStore: SessionMessageStore | null = null
let db: IAppDb | null = null

/** 取主程序会话消息镜像 DAO（未初始化返回 null；删除桥联动清理用）。 */
export function getMainMessageStore(): SessionMessageStore | null {
  return messageStore
}

/** 清主程序会话映射行（会话真删除联动；库未就绪静默跳过，幂等）。 */
export async function clearMainSessionRow(sessionId: string): Promise<void> {
  if (db === null) return
  try {
    await db.exec('DELETE FROM dasep_main_session WHERE session_id = ?', [sessionId])
  } catch {
    // 静默：映射行残留无害（会话不重建），不阻断会话删除主流程。
  }
}

/** 应用业务库路径（与员工模块同库：~/.dasep/storage/dasep.db）。 */
function resolveDbPath(): string {
  return join(getDbRoot(), 'dasep.db')
}

/** 主程序会话映射行。 */
interface MainSessionRow {
  sessionId: string
  scenario: string
  owner: string
  contextKey: string
}

/** 惰性打开 dasep.db + ensure（员工消息表 + 主程序映射表）+ 建 DAO。失败回落 null（fail-open）。 */
async function ensureStores(): Promise<boolean> {
  if (messageStore !== null) return true
  try {
    const dbPath = resolveDbPath()
    mkdirSync(dirname(dbPath), { recursive: true })
    const opened = createAppDbAt(dbPath)
    await opened.open()
    // 员工模块同款幂等建表（dasep_session_message 等；dasep-meta 已开「host 侧 ensure 员工库」先例）。
    await ensureDigitalEmployeeSchema(opened)
    // 主程序会话映射小表（chat_kind CHECK 不含 'main'，员工表进不去，故独立建表）。
    await opened.exec(`CREATE TABLE IF NOT EXISTS dasep_main_session (
      session_id  TEXT    NOT NULL,
      scenario    TEXT    NOT NULL DEFAULT 'main',
      owner       TEXT    NOT NULL DEFAULT 'main',
      context_key TEXT    NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
      PRIMARY KEY (session_id)
    ) WITHOUT ROWID;`)
    db = opened
    messageStore = createSessionMessageStore(opened)
    return true
  } catch (err) {
    logCatch(log(), { ...WHERE, fn: 'ensureStores' }, err, { note: '主程序长会话补写库打开失败（补写关闭，主程序消息行为不变）' })
    db = null
    messageStore = null
    return false
  }
}

/** 登记主程序会话映射（INSERT OR IGNORE 幂等；失败只 warn，不阻断消息补写）。 */
async function ensureMainSession(sessionId: string): Promise<void> {
  try {
    await db!.exec(
      'INSERT OR IGNORE INTO dasep_main_session (session_id) VALUES (?)',
      [sessionId],
    )
  } catch (err) {
    logCatch(log(), { ...WHERE, fn: 'ensureMainSession' }, err, { sessionId })
  }
}

/** 反查主程序会话映射（lookup 端点与删除联动用）。 */
async function lookupMainSession(sessionId: string): Promise<MainSessionRow | undefined> {
  if (db === null) return undefined
  const rows = await db.query<Record<string, unknown>>(
    'SELECT session_id, scenario, owner, context_key FROM dasep_main_session WHERE session_id = ?',
    [sessionId],
  )
  if (rows.length === 0) return undefined
  return {
    sessionId: String(rows[0]!.session_id),
    scenario: String(rows[0]!.scenario),
    owner: String(rows[0]!.owner),
    contextKey: String(rows[0]!.context_key),
  }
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

function respond(res: ServerResponse, envelope: ResponseEnvelope): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(envelope))
}

/**
 * 装配：挂 `/api/dasep-main-longconv` 前缀路由。
 * 方法：append（补写点）/ listByCursor（读/审计）/ removeMany（消息删除联动）/
 *       removeBySession（会话删除联动）/ lookup（sessionId → mapKey）。
 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    webServer: {
      register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
    }
    connection: {
      requestRejection(request: unknown): 401 | 403 | undefined
    }
  }
  const dasepConnection = c.connection

  c.effect(() => c.webServer.register({
    kind: 'prefix',
    path: `/api/${CHANNEL}`,
    handler: async (req, res) => {
      const r = req as IncomingMessage
      const s = res as ServerResponse
      const rejected = dasepConnection.requestRejection(r)
      if (rejected !== undefined) {
        s.writeHead(rejected, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        s.end(rejected === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      if (r.method !== 'POST') {
        respond(s, { type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed', details: {} } } })
        return
      }
      const raw = await readBody(r)
      if (raw === null) {
        respond(s, { type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'INVALID_BODY', message: 'invalid body', details: {} } } })
        return
      }
      const envelope = parseEnvelope(raw)
      if (envelope === null) {
        respond(s, { type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'MALFORMED_ENVELOPE', message: 'malformed envelope', details: {} } } })
        return
      }
      const key = envelope.method.startsWith(`${CHANNEL}/`) ? envelope.method.slice(`${CHANNEL}/`.length) : envelope.method
      const fail = (code: string, message: string): void => {
        respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error: { code, message, details: {} } } })
      }
      const sessionId = typeof envelope.args.sessionId === 'string' ? envelope.args.sessionId : ''
      if (!SESSION_ID_RE.test(sessionId)) {
        fail('INVALID_SESSION_ID', 'sessionId 格式非法')
        return
      }
      const ready = await ensureStores()
      if (!ready || messageStore === null || db === null) {
        fail('STORE_UNAVAILABLE', '主程序长会话库未就绪（补写关闭）')
        return
      }
      try {
        if (key === 'append') {
          const { role, content, sender } = envelope.args
          if (role !== 'user' && role !== 'assistant' && role !== 'system') {
            fail('INVALID_ARGUMENT', 'role 必须为 user/assistant/system')
            return
          }
          if (typeof content !== 'string' || content.trim() === '' || content.length > CONTENT_MAX) {
            fail('INVALID_ARGUMENT', 'content 必须为非空字符串且不超过 8000 字')
            return
          }
          await ensureMainSession(sessionId)
          await messageStore.append({
            sessionId,
            role,
            content: content.trim(),
            sender: typeof sender === 'string' && sender.trim() !== '' ? sender.trim() : null,
          })
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { accepted: true } } })
          return
        }
        if (key === 'listByCursor') {
          const { beforeId, afterId, limit } = envelope.args
          const n = typeof limit === 'number' ? Math.min(Math.max(Math.round(limit), 1), 200) : 50
          const rows = await messageStore.listBySession(sessionId, {
            before: typeof beforeId === 'string' ? beforeId : undefined,
            after: typeof afterId === 'string' ? afterId : undefined,
            limit: n,
          })
          respond(s, {
            type: 'server-response',
            rpcId: envelope.rpcId,
            result: { ok: true, value: rows.map((m) => ({ id: m.id, role: m.role, content: m.content, sender: m.sender, createdAt: m.createdAt })) },
          })
          return
        }
        if (key === 'removeMany') {
          const ids = Array.isArray(envelope.args.ids) ? envelope.args.ids : null
          if (ids === null || ids.length === 0 || ids.length > 200 || ids.some((v) => typeof v !== 'string' || !MESSAGE_ID_RE.test(v))) {
            fail('INVALID_ARGUMENT', 'ids 必须是 1~200 个合法消息 id')
            return
          }
          const removed = await messageStore.removeByIds(sessionId, ids as string[])
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { removed } } })
          return
        }
        if (key === 'removeBySession') {
          const removed = await messageStore.removeBySession(sessionId)
          await db.exec('DELETE FROM dasep_main_session WHERE session_id = ?', [sessionId]).catch(() => undefined)
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { removed } } })
          return
        }
        if (key === 'lookup') {
          const row = await lookupMainSession(sessionId)
          respond(s, {
            type: 'server-response',
            rpcId: envelope.rpcId,
            result: { ok: true, value: row ?? null },
          })
          return
        }
        fail('UNKNOWN_METHOD', `未知方法：${CHANNEL}/${key}`)
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        logCatch(log(), { ...WHERE, fn: `apply.handler.${key}` }, error, { sessionId })
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: false, error: { code: 'DASEP_MAIN_LONGCONV_ERROR', message, details: { sessionId } } },
        })
      }
    },
  }), 'dasep-main-longconv: /api/dasep-main-longconv/* 主程序会话消息补写')
}
