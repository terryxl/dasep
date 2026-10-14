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
 *   3. 清理持久化投影缓存：**sqlite 后端**（本 profile 现行）经 `sessionProjectionCache`
 *      已打开的 `sessions` 表（storage-domain KvTable）`delete('session-<id>')` ——
 *      走 DSH 自己的写链，主库行（`u_session_projcache_sessions`）与内存 records 一起收敛；
 *      json 后端的历史残留文档 `storages/session_projcache/sessions/session-<id>.json` 一并删除
 *      （两者都幂等，见 docs/dasep/session-delete.zh.md）。
 *   4. 清 DASEP 元数据：dasep_session_meta 行 + dasep_message_meta 全部行
 *      （复用 dasep-meta 的 DAO 单例；DAO 未初始化则跳过 —— 幂等）。
 *
 * 不做的事：DSH 的会话全文搜索索引（session-query-sqlite）不在这里清 —— 它在独立的派生
 * 库里、本 profile 未启用（openAt: never），而且本身自愈（会话日志删除后下一次查询即收敛）。
 * 详见 removeProjectionCacheFile 上方注释。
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

/**
 * 清理持久化投影缓存文档（json 后端布局的历史残留）；文件不存在 = 幂等成功。
 *
 * 文件名 = 域 key + `.json`，而 key 自带 `session-` 前缀（DSH 会话键统一为 `session-<uuid>`：
 * sqlite 后端 `u_session_projcache_sessions.key`、workspace 记录的 `sessionIds` 都是这个形态）
 * —— 所以是 `session-<id>.json`，此前写成 `<id>.json` 永远命中不到。
 *
 * sqlite 后端（本 profile 现行）下该域落在主库（`u_session_projcache_sessions` 表），
 * 不再写上述 json 文件 —— 权威清理由 {@link clearProjectionCacheRow} 走
 * `sessionProjectionCache` 服务的 KvTable 完成（磁盘行 + 内存 records 一起收敛）；
 * 本函数只兜底清 json 后端的历史残留，两者都幂等。
 */
async function removeProjectionCacheFile(sessionId: string): Promise<void> {
  const cacheFile = join(dshHome(), 'storages', 'session_projcache', 'sessions', `session-${sessionId}.json`)
  try {
    await rm(cacheFile, { force: true })
  } catch (error) {
    // 不可删（权限等）：无害，缓存非权威、读时自动失效。
    logCatch(log(), { ...WHERE, fn: 'removeProjectionCacheFile' }, error, { sessionId, cacheFile })
  }
}

/**
 * `sessionProjectionCache.sessions` 表的结构子集（storage-domain KvTable）。
 *
 * 只声明需要的两面：`keys()` 供孤儿清点、`delete(key)` 供删行。delete 走 DSH
 * **自己的写链**（域层先查内存 records、再 `DELETE FROM u_session_projcache_sessions`
 * 并移除内存映射、广播 changed 事件，见 storage-domain/src/domain.ts）——
 * 刻意**不**直连 main.db 改表：那会让 DSH 的内存 records 与磁盘失同步，
 * 之后同 key 的 put 又会把旧行写回来。
 */
interface ProjectionCacheTableLike {
  keys(): IterableIterator<string>
  delete(key: string): Promise<boolean>
}

/**
 * 已就绪的投影缓存 `sessions` 表句柄：
 * `undefined` = 服务尚未就绪（inject 未回调），`null` = 服务在但表不可用，非空 = 可用。
 */
let projcacheTable: ProjectionCacheTableLike | null | undefined = undefined

/** 从 scoped ctx 结构化取 `sessionProjectionCache` 的表；取不到返回 false（排队 inject 兜底）。 */
function adoptProjectionCache(scoped: unknown): boolean {
  const svc = (scoped as { sessionProjectionCache?: unknown } | undefined)?.sessionProjectionCache
  const table = (svc as { table?: ProjectionCacheTableLike } | undefined)?.table
  if (table === undefined || typeof table.delete !== 'function' || typeof table.keys !== 'function') {
    return false
  }
  projcacheTable = table
  log().debug('投影缓存表句柄就绪（sessionProjectionCache.sessions）', { where: `${WHERE.file}#adoptProjectionCache` })
  return true
}

/**
 * 清理 sqlite 后端的投影缓存域行：`u_session_projcache_sessions` 中
 * `key = 'session-<id>'` 的那行，经 `sessionProjectionCache` 的 KvTable.delete 删除。
 *
 * 服务未就绪 / 表不可用 / 单次删除失败都**不阻断删除**（投影缓存非权威，
 * 读时 identity 校验会自动失效该行）——但都落日志，便于发现「服务一直没就绪」这类问题。
 */
async function clearProjectionCacheRow(sessionId: string): Promise<void> {
  const table = projcacheTable
  if (table === undefined || table === null) {
    log().debug('投影缓存服务不可用，跳过 sqlite 域行清理（非权威，读时自失效）', {
      where: `${WHERE.file}#clearProjectionCacheRow`,
      fields: { sessionId, state: table === undefined ? 'not-ready' : 'unavailable' },
    })
    return
  }
  try {
    // DSH 会话键统一带 `session-` 前缀：域 key = `session-<uuid>`（不带前缀会静默不命中）。
    const removed = await table.delete(`session-${sessionId}`)
    log().debug(removed ? '已清投影缓存域行（u_session_projcache_sessions）' : '投影缓存无该会话的域行（幂等）', {
      where: `${WHERE.file}#clearProjectionCacheRow`,
      fields: { sessionId, removed },
    })
  } catch (error: unknown) {
    logCatch(log(), { ...WHERE, fn: 'clearProjectionCacheRow' }, error, { sessionId })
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

/**
 * 刻意**不**清 DSH 的会话全文搜索索引（`session-query-sqlite` 的 `persisted_sessions` /
 * `persisted_docs`）。三条理由，任一条都足以否决这步：
 *
 *  1. 库不对：该索引在**独立的派生库**里（插件配置项 `path`），不在
 *     `storages/sqlite/main.db`。本项目 profile 更没启用搜索 —— base 与 web-app 两层
 *     都是 `path: ':memory:'` + `openAt: 'never'`（此时一个 `persisted_*` 表都不会建），
 *     实测主库只有 registry KV（`units` / `u_workspace_workspaces` / `u_session_projcache_sessions`）
 *     与 `dasep_*` 元数据表。
 *  2. 不需要：索引是**自愈**的。`SqliteSessionQueryEngine._reconcile()` 每次查询前用
 *     `persistence.list()` 对账，索引里有、会话日志文件里没有的条目会被 `_deleteSession()`
 *     删掉并推进 `search_state.global_generation`。第 3 步删掉会话目录后，索引下一次查询
 *     即自行收敛，不会留下命中。
 *  3. 不该绕：绕过服务直接连库改，还会漏掉 generation 递增（游标有效性靠它判定），
 *     反而制造出服务看不见的不一致。
 *
 * 历史包袱：这里曾用 `require('node:sqlite')` 直连 main.db 删表 —— 本仓是 ESM
 * （package.json `type: module`），`require` 未定义，一调用即 ReferenceError
 * （即日志里的「清理搜索索引失败（不阻断删除）」）；即便补上 import，表也不存在。
 * 整步已移除。
 */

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
    /** 惰性依赖注入（dasep-meta 同款）：服务未就绪时排队，就绪后回调。 */
    inject?: (deps: readonly string[], callback: (scoped: unknown) => void) => unknown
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

  // 解析 sessionProjectionCache（清 sqlite 投影缓存域行用）：先当场试（多数情况已就绪），
  // 没成就 ctx.inject 排队等它。刻意**不**写进模块级 inject —— 那会让整个删除桥
  // 卡在等这个非核心服务，服务缺席时整桥不加载。
  if (!adoptProjectionCache(c) && typeof c.inject === 'function') {
    try {
      c.inject(['sessionProjectionCache'], (scoped) => { adoptProjectionCache(scoped) })
      log().debug('sessionProjectionCache 尚未就绪，已排入 inject 等待', { where: `${WHERE.file}#apply()` })
    } catch (error: unknown) {
      // 排不进等待队列 = sqlite 域行清理将不可用（读时自失效兜底）：error 级 + 调用栈。
      logCatch(log(), { ...WHERE, fn: 'apply.inject' }, error, { deps: ['sessionProjectionCache'] })
    }
  }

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
        // 4) 清投影缓存：sqlite 后端域行（sessionProjectionCache 的 KvTable，非阻断）
        //    + json 后端历史残留文件（幂等）。
        await clearProjectionCacheRow(sessionId)
        await removeProjectionCacheFile(sessionId)
        // 5) 清 DASEP 元数据（DAO 未初始化 / 单步失败不阻断，幂等）。
        await clearMeta(sessionId)
        // 注意：DSH 的会话搜索索引无需（也不该）在这里清 —— 派生库自愈，见上方注释。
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
