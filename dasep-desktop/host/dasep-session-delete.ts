/**
 * dasep-session-delete —— DASEP「会话（对话）真删除」的 host 桥。
 *
 * 背景：DSH（vendor/deepseek-harness）没有会话硬删除 API —— session 级只有
 * `workspace/archiveSession`（归档 = 只隐藏 + 停止活动，磁盘数据仍在、可撤销）。
 * 本桥在不修改 DSH 源码的前提下，把「删除」编排成一段幂等流水线：
 *
 *   1. `workspaceRegistry.archiveSession(id, { stopActivity: true })`
 *      —— DSH 权威操作：durable 归档（写入 archivedSessionIds）并请求所有
 *      `workspace/session-stop` provider 停止该会话的运行工作（ctx.parallel
 *      等待全部 listener settle，见 workspace/src/index.ts#stopSessionActivity）；
 *      归档集合是 agent/pre-step gate 的读取依据，停止后不会再有新唤醒写文件。
 *   2. 删除会话目录 `~/.dasep/dsh/sessions/<projectKey>/session-<id>/`
 *      （含 session.vN.jsonl.zstd；追加式存储，删即消失）。按 sessionId 在
 *      sessions 根下两层扫描匹配，无需复刻 DSH 的 projectKey 编码规则。
 *   3. 清理持久化投影缓存文档 `storages/session_projcache/sessions/<id>.json`
 *      （json 后端布局；幂等，不存在跳过。投影缓存非权威，sqlite 后端下域记录
 *      读时 identity 校验自动失效、无需也不便清理，见 docs/dasep/session-delete.zh.md）。
 *   4. 清 DASEP 元数据：dasep_session_meta 行 + dasep_message_meta 全部行
 *      （复用 dasep-meta 的 DAO 单例；DAO 未初始化则跳过 —— 幂等）。
 *
 * 与 dasep-workspaces 同形态：inject 写全、结构化类型访问 DSH 运行时服务
 * （不 import @deepseek-ai 包）、`connection.requestRejection` 补鉴权裁决。
 * 挂载见 dasep-frontend.patch.yml 的 `dasep-session-delete` 行。
 *
 * 前端只见 `client.deleteSession(sessionId)`（src/dsh/client.ts）；
 * channel 常量两端各自维护（与 dasep-workspaces 同款：字符串镜像）。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { readdir, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getSessionMetaStore, getMessageMetaStore } from './dasep-meta.ts'
import { getDefaultLogger, logCatch } from '../../dasep-common/dist/index.js'

export const name = 'dasep-session-delete'

/** cordis inject 依赖：webServer 挂路由 + workspaceRegistry 调 DSH 归档 + connection 鉴权。 */
export const inject = ['webServer', 'workspaceRegistry', 'connection']

/** 独立 prefix 的 channel（与 dasep-workspaces 不冲突：块字符分隔）。 */
const CHANNEL = 'dasep-session'

/** 请求体上限（一个信封足够小；防流式灌入）。 */
const MAX_BODY = 64 * 1024

/** 日志定位（LogWhere：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-session-delete.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用：DSH 里 ctx.dasepLogger 未被 provide，取顶层会缓存 console 兜底）。 */
const log = () => getDefaultLogger('dasep-session-delete')

/** 停止活动后给 JSONL writer 排空的等待（毫秒）：归档的 stop 已 settle，这拍只是兜底。 */
const DRAIN_DELAY_MS = 150

/**
 * sessionId 安全格式：DSH 会话 id 运行上是 uuid（目录名 `session-<uuid>`）。
 * 只允许字母数字、下划线、连字符（`\w` 不含点，`..` 含点被排除）→ 拼接目录名
 * 不可能产生路径穿越。防注入校验在删文件前必须通过，失败直接拒绝。
 */
const SESSION_ID_RE = /^[\w-]{1,64}$/

/** workspaceRegistry 服务的结构子集（只声明删除编排用到的面）。 */
interface RegistryLike {
  /**
   * Durable archive；stopActivity=true 时先写归档集合、再请求全部
   * `workspace/session-stop` provider 停止并等待 settle。会话不存在抛错。
   */
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>
}

/** DSH home 解析：DASEP_DSH_HOME 优先（与 dasep-meta 同口径），再 DSH_HOME，最后默认。 */
function dshHome(): string {
  const env = process.env.DASEP_DSH_HOME?.trim() || process.env.DSH_HOME?.trim()
  return env || join(homedir(), '.dasep', 'dsh')
}

/**
 * 删除会话目录：`<home>/sessions/<projectKey>/session-<id>/`。
 * 两层扫描（projectKey 目录数有限），精确匹配目录名 `session-<id>`；
 * 找不到 = 幂等成功（返回 false，调用方只记录不报错）。
 */
async function removeSessionDir(sessionId: string): Promise<boolean> {
  const sessionsRoot = join(dshHome(), 'sessions')
  let projectDirs: import('node:fs').Dirent[]
  try {
    projectDirs = await readdir(sessionsRoot, { withFileTypes: true })
  } catch (error) {
    // sessions 根不存在 / 不可读：会话数据本就不在，幂等成功（仍记日志便于区分「无数据」与「扫不到」）。
    logCatch(log(), { ...WHERE, fn: 'removeSessionDir.readdirRoot' }, error, { sessionId, sessionsRoot })
    return false
  }
  const targetName = `session-${sessionId}`
  for (const entry of projectDirs) {
    if (!entry.isDirectory()) continue
    try {
      const inner = await readdir(join(sessionsRoot, entry.name), { withFileTypes: true })
      const target = inner.find((d) => d.isDirectory() && d.name === targetName)
      if (target === undefined) continue
      await rm(join(sessionsRoot, entry.name, target.name), { recursive: true, force: true })
      return true
    } catch (error: unknown) {
      // 单个 project 目录不可读/删除失败：记录但不中断（继续扫其它 project）。
      logCatch(log(), { ...WHERE, fn: 'removeSessionDir.removeDir' }, error, {
        sessionId,
        projectDir: join(sessionsRoot, entry.name),
      })
    }
  }
  return false
}

/** 清理持久化投影缓存文档（json 后端布局）；文件不存在 = 幂等成功。 */
async function removeProjectionCacheFile(sessionId: string): Promise<void> {
  const cacheFile = join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  try {
    await rm(cacheFile, { force: true })
  } catch (error) {
    // 不可删（权限等）：无害，缓存非权威、读时自动失效。
    logCatch(log(), { ...WHERE, fn: 'removeProjectionCacheFile' }, error, { sessionId, cacheFile })
  }
}

/** 清 DASEP 元数据：会话行 + 该会话全部消息行；DAO 未初始化则跳过（幂等）。 */
async function clearMeta(sessionId: string): Promise<void> {
  const sessionMeta = getSessionMetaStore()
  if (sessionMeta !== null) {
    try {
      await sessionMeta.remove(sessionId)
    } catch (error: unknown) {
      logCatch(log(), { ...WHERE, fn: 'clearMeta.sessionMeta' }, error, { sessionId })
    }
  }
  const messageMeta = getMessageMetaStore()
  if (messageMeta !== null) {
    try {
      await messageMeta.removeBySession(sessionId)
    } catch (error: unknown) {
      logCatch(log(), { ...WHERE, fn: 'clearMeta.messageMeta' }, error, { sessionId })
    }
  }
}

/** 从 SQLite 搜索索引中删除会话记录（persisted_sessions + persisted_docs FTS）。 */
function removeFromSearchIndex(sessionId: string): void {
  try {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite')
    const dbPath = join(dshHome(), 'storages', 'sqlite', 'main.db')
    const db = new DatabaseSync(dbPath)
    try {
      // persisted_sessions：会话索引主表
      db.prepare('DELETE FROM persisted_sessions WHERE id = ?').run(sessionId)
      // persisted_docs：FTS5 全文搜索索引（按 session_id 删）
      db.prepare('DELETE FROM persisted_docs WHERE session_id = ?').run(sessionId)
    } finally {
      db.close()
    }
  } catch (error: unknown) {
    // 表不存在 / 数据库未打开：幂等成功，不阻断删除。
    logCatch(log(), { ...WHERE, fn: 'removeFromSearchIndex' }, error, { sessionId })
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
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'parseEnvelope' }, error, { raw: raw.slice(0, 500) })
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

function argString(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  if (typeof v !== 'string') throw new Error(`${key} 必须是字符串`)
  return v
}

/**
 * 装配：挂 `/api/dasep-session` 前缀路由，只提供 `delete`。
 * 编排见文件头注释；任一步失败（除幂等项）→ 返回 ok:false + 稳定错误码，绝不半删假装成功。
 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    webServer: {
      register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
    }
    workspaceRegistry: RegistryLike
    connection: {
      requestRejection(request: unknown): 401 | 403 | undefined
    }
  }
  const registry = c.workspaceRegistry
  const dasepConnection = c.connection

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
      // 鉴权：与 DSH 官方 /api 通道同一套裁决（Host/Origin 栅栏 → 403；浏览器 cookie → 401）。
      // 必须自己调（我们的前缀更长，官方那条带鉴权的路由不会命中我们），见 dasep-workspaces.ts 头注释。
      const rejected = dasepConnection.requestRejection(r)
      if (rejected !== undefined) {
        s.writeHead(rejected, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        s.end(rejected === 401 ? 'unauthorized' : 'forbidden')
        return
      }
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
      if (key !== 'delete') {
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: false, error: { code: 'UNKNOWN_METHOD', message: `未知方法：${CHANNEL}/${key}`, details: {} } },
        })
        return
      }

      let sessionId: string
      try {
        sessionId = argString(envelope.args, 'sessionId')
      } catch (error: unknown) {
        logCatch(log(), { ...WHERE, fn: 'apply.handler.argString' }, error, {
          rpcId: envelope.rpcId,
          args: envelope.args,
        })
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: {
            ok: false,
            error: { code: 'INVALID_ARGUMENT', message: error instanceof Error ? error.message : String(error), details: {} },
          },
        })
        return
      }
      if (!SESSION_ID_RE.test(sessionId)) {
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: {
            ok: false,
            error: { code: 'INVALID_SESSION_ID', message: 'sessionId 格式非法', details: { sessionId } },
          },
        })
        return
      }

      try {
        // 1) 停活 + 归档（DSH 权威操作；stop 全部发出并等待 settle；会话不存在在此抛错）。
        await registry.archiveSession(sessionId, { stopActivity: true })
        // 2) 给追加式 JSONL writer 一个排空窗口（兜底，不影响成功语义）。
        await new Promise((resolve) => {
          setTimeout(resolve, DRAIN_DELAY_MS)
        })
        // 3) 删会话目录（找不到 = 幂等成功）。
        await removeSessionDir(sessionId)
        // 4) 清持久化投影缓存文件（json 后端；幂等）。
        await removeProjectionCacheFile(sessionId)
        // 5) 清 DASEP 元数据（DAO 未初始化 / 单步失败不阻断，幂等）。
        await clearMeta(sessionId)
        // 6) 清 SQLite 搜索索引（persisted_sessions + FTS docs；表不存在 = 幂等成功）。
        removeFromSearchIndex(sessionId)
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: true, value: { deleted: true } },
        })
      } catch (error: unknown) {
        // 归档阶段失败（会话不存在 / registry 拒绝等）：不动文件，如实报错。
        const message = error instanceof Error ? error.message : String(error)
        logCatch(log(), { ...WHERE, fn: 'apply.handler.delete' }, error, {
          rpcId: envelope.rpcId,
          sessionId,
        })
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: false, error: { code: 'DASEP_SESSION_DELETE_ERROR', message, details: { sessionId } } },
        })
      }
    },
  }), 'dasep-session-delete: /api/dasep-session/delete 会话真删除')
}

/** 本插件带副作用（注册路由），无需默认导出（与 dasep-workspaces 同形态：具名导出）。 */
