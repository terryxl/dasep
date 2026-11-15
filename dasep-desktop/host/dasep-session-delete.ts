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
 *   5. 落「已删除」持久墓碑（`<dasep home>/session-tombstones.json`）—— 见下方墓碑段落：
 *      DSH 的内存活会话不会被删文件影响，`session/list` 仍会返回它，只能靠墓碑过滤。
 *
 * 不做的事：DSH 的会话全文搜索索引（session-query-sqlite）不在这里清 —— 它在独立的派生
 * 库里、本 profile 未启用（openAt: never），而且本身自愈（会话日志删除后下一次查询即收敛）。
 * 详见 removeProjectionCacheFile 上方注释。
 *
 * 与 dasep-workspaces 同形态：inject 写全、结构化类型访问 DSH 运行时服务
 * （不 import @deepseek-ai 包）、`connection.requestRejection` 补鉴权裁决。
 * 挂载见 dasep-frontend.patch.yml 的 `dasep-session-delete` 行。
 *
 * 前端只见 `client.deleteSession(sessionId)` / `listDeletedSessions()` / `clearDeletedSessions(ids)`
 * （src/services/client.ts）；channel 常量两端各自维护（与 dasep-workspaces 同款：字符串镜像）。
 */

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getSessionMetaStore, getMessageMetaStore } from './dasep-meta.ts'
// 2026-11-14：把「批量清会话」实现登记到进程内单例，供模块后端（数字员工删除级联）取用。
// 同一路径的 file:// import = 同一 ESM 实例，比 cordis 服务可见性更可靠（见该文件头注释）。
import { clearSessionPurge, registerSessionPurge } from './dasep-session-purge-bridge.ts'
// P1-1 主程序阶段 2：会话真删除联动清理长会话消息镜像（dasep.db/dasep_session_message +
// 主程序映射表 dasep_main_session；员工会话同库同表一并清理，语义与消息删除联动一致）。
import { getMainMessageStore, clearMainSessionRow } from './dasep-main-longconv.ts'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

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

/**
 * 把调用方传入的会话标识**规范化为 DSH 全键** `session-<uuid>`。
 *
 * 实际调用方（前端 `AiSidebarWorkspaces#doRemoveSession` 等）传的**已经是全键**
 * （`session-<uuid>`，与 workspace 记录 `sessionIds`、投影缓存域 key 同形态）；
 * 也兼容裸 uuid（自动拼上前缀）。后续所有落点都直接用规范键，**禁止再拼 `session-`**
 * —— 2026-10-14 踩过：三处 `session-${sessionId}` 对全键输入叠出 `session-session-…`，
 * 目录与投影缓存行全部静默不命中，而 `clearMeta`（用原样键）却删成功了，
 * 表现为「我们的表清了、DSH 的没清」且全程无报错日志。
 */
function canonicalSessionKey(sessionId: string): string {
  return sessionId.startsWith('session-') ? sessionId : `session-${sessionId}`
}

/** workspaceRegistry 服务的结构子集（只声明删除编排用到的面）。 */
interface RegistryLike {
  /**
   * Durable archive；stopActivity=true 时先写归档集合、再请求全部
   * `workspace/session-stop` provider 停止并等待 settle。会话不存在抛错。
   */
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>
  /** 全部 workspace 登记（含 path + sessionIds）——批量清理按目录找会话用。 */
  list?(): readonly PurgeWorkspaceLike[]
  /** 摘除一个 workspace 登记（保留文件与会话）。 */
  delete?(id: string): Promise<boolean>
}

/** workspace 登记的最小面（`WorkspaceRegistry.list()` 的运行时形态）。 */
interface PurgeWorkspaceLike {
  readonly id: string
  readonly path: string
  readonly sessionIds: readonly string[]
}

/** DSH home 解析：DASEP_DSH_HOME 优先（与 dasep-meta 同口径），再 DSH_HOME，最后默认。 */
function dshHome(): string {
  const env = process.env.DASEP_DSH_HOME?.trim() || process.env.DSH_HOME?.trim()
  return env || join(homedir(), '.dasep', 'dsh')
}

// ---------------------------------------------------------------------------
// 「已删除会话」持久墓碑（真删除是绕过 DSH 删文件，DSH 内存/索引并不知道）
// ---------------------------------------------------------------------------
/**
 * 为什么需要它：`session/list` 的数据源是
 *   `persistence.list()`（磁盘扫描） ∪ `ctx.sessions.list()`（本进程 attach 过的活会话）
 * ——活会话那一路**不看磁盘文件**，删文件删不掉它；而 DSH 没有驱逐/关闭会话的远端 API
 * （session 通道只有 list/open/create/prompt/fork/rename/selectModel/page/search…，
 * 归档 `workspace/archiveSession` 也只写归档集合并停活，不驱逐对象）。于是「删完刷新又回来」。
 *
 * 所以「删过」这件事必须由我们自己记住，并在 `session/list` 结果里过滤掉。记录点有两个：
 *   1. 前端 localStorage（即时、但当次页面内有效，且 **1420 / 18818 / Tauri 三个 origin 各一份**）；
 *   2. 这里 —— 落盘到 `<dasep home>/session-tombstones.json`，跨 origin / 跨浏览器 / 清缓存都还在。
 * 前端 union 两者后过滤（见 src/store/sessionListStore.ts）。
 *
 * 过期（prune）判据由**前端**给：某 id 已不再出现在 `session/list` ⇒ 它真的没了 ⇒
 * 前端调 `clearDeleted` 让这里删掉该条（DSH 重启后活会话消失即触发）。
 * host 侧不自己判断「还在不在」——判据只有「DSH 是否还返回」这一条，而 host 拿不到干净的列表视图。
 */
const TOMBSTONE_VERSION = 1

/** 墓碑文件路径：`<dasep home>/session-tombstones.json`（DSH home 的上一级 = dasep home）。 */
function tombstonePath(): string {
  return join(dirname(dshHome()), 'session-tombstones.json')
}

/** 内存缓存（undefined = 尚未从磁盘加载；加载失败按空表处理，不阻断删除）。 */
let tombstoneCache: Map<string, number> | undefined = undefined

/** 写盘串行链：并发 add/remove 不互相覆盖（读-改-写全程排队）。 */
let tombstoneQueue: Promise<void> = Promise.resolve()

/** 从磁盘加载墓碑表（幂等；文件不存在 / 坏 JSON 都视为空表）。 */
async function loadTombstones(): Promise<Map<string, number>> {
  if (tombstoneCache !== undefined) return tombstoneCache
  const map = new Map<string, number>()
  try {
    const raw = await readFile(tombstonePath(), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object') {
      const ids = (parsed as { ids?: unknown }).ids
      if (ids !== null && typeof ids === 'object') {
        for (const [id, at] of Object.entries(ids as Record<string, unknown>)) {
          if (SESSION_ID_RE.test(id)) map.set(id, typeof at === 'number' ? at : 0)
        }
      }
    }
  } catch (error: unknown) {
    // 文件不存在（首次运行）是常态；真读不了也只是退化为「无墓碑」，不影响删除主流程。
    const code = (error as { code?: unknown }).code
    if (code !== 'ENOENT') {
      logCatch(log(), { ...WHERE, fn: 'loadTombstones' }, error, { path: tombstonePath() })
    }
  }
  tombstoneCache = map
  return map
}

/** 把墓碑表落盘（经串行链；写失败只记日志，不影响调用方）。 */
function persistTombstones(): void {
  const snapshot = tombstoneCache ?? new Map<string, number>()
  tombstoneQueue = tombstoneQueue.then(async () => {
    const path = tombstonePath()
    const ids: Record<string, number> = {}
    for (const [id, at] of snapshot) ids[id] = at
    const body = JSON.stringify({ version: TOMBSTONE_VERSION, ids }, null, 2)
    try {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, body, 'utf8')
    } catch (error: unknown) {
      logCatch(log(), { ...WHERE, fn: 'persistTombstones' }, error, { path, count: snapshot.size })
    }
  })
}

/** 登记一条墓碑（真删除成功后调用；幂等）。 */
async function addTombstone(sessionId: string): Promise<void> {
  const map = await loadTombstones()
  map.set(sessionId, Date.now())
  persistTombstones()
  log().info('已登记删除墓碑（跨 origin 生效，防 DSH 活会话僵尸复活）', {
    where: `${WHERE.file}#addTombstone`,
    fields: { sessionId, path: tombstonePath(), total: map.size },
  })
}

/** 清掉若干墓碑（前端确认这些 id 已不在 session/list 里 = 真没了）；返回实际删除条数。 */
async function removeTombstones(ids: readonly string[]): Promise<number> {
  const map = await loadTombstones()
  let removed = 0
  for (const id of ids) {
    if (map.delete(id)) removed += 1
  }
  if (removed > 0) persistTombstones()
  return removed
}

/** 当前全部墓碑 id（供前端 union 过滤）。 */
async function listTombstones(): Promise<string[]> {
  const map = await loadTombstones()
  return [...map.keys()]
}

/**
 * 删除会话目录：`<home>/sessions/<projectKey>/<sessionKey>/`。
 * 目录名就是**会话全键**（`session-<uuid>`，与投影缓存域 key、workspace `sessionIds` 同形态）；
 * 入参必须是 canonicalSessionKey 规范化后的全键（handler 入口已做），这里**不再拼前缀**。
 * 两层扫描（projectKey 目录数有限），精确匹配目录名；找不到 = 幂等成功（返回 false，调用方只记录不报错）。
 *
 * 删完会话目录后**顺手清掉变空的 projectKey 目录**（`sessions/--E-xxx--/`）：
 * 它是 DSH 按 cwd 编码出来的容器目录，会话全删光后留着会让用户看着像「没删干净」——
 * 实测用户就是盯着这个残留目录判断「文件没删」的。删空目录失败（非空 = 期间又建了会话）静默跳过。
 */
async function removeSessionDir(sessionId: string): Promise<boolean> {
  const sessionsRoot = join(dshHome(), 'sessions')
  let projectDirs: import('node:fs').Dirent[]
  try {
    projectDirs = await readdir(sessionsRoot, { withFileTypes: true })
  } catch (error) {
    // sessions 根不存在 / 不可读：会话数据本就不在，幂等成功（仍记日志便于区分「无数据」与「扫不到」）。
    logCatch(log(), { ...WHERE, fn: 'removeSessionDir.readdirRoot' }, error, { sessionId, sessionsRoot })
    log().info('sessions 根目录不可读，跳过目录清理（幂等）', {
      where: `${WHERE.file}#removeSessionDir`,
      fields: { sessionId, sessionsRoot },
    })
    return false
  }
  const targetName = sessionId
  for (const entry of projectDirs) {
    if (!entry.isDirectory()) continue
    const projectDir = join(sessionsRoot, entry.name)
    try {
      const inner = await readdir(projectDir, { withFileTypes: true })
      const target = inner.find((d) => d.isDirectory() && d.name === targetName)
      if (target === undefined) continue
      const targetDir = join(projectDir, target.name)
      log().info('命中会话目录，开始删除', {
        where: `${WHERE.file}#removeSessionDir`,
        fields: { sessionId, projectDir: entry.name, targetDir },
      })
      await rm(targetDir, { recursive: true, force: true })
      // 会话目录删掉后 projectKey 容器目录可能空了 —— 一并清掉（失败 = 还有别的会话，跳过）。
      const left = await readdir(projectDir)
      if (left.length === 0) {
        try {
          await rmdir(projectDir)
          log().info('会话目录已删除，空的工作空间容器目录已一并清理', {
            where: `${WHERE.file}#removeSessionDir`,
            fields: { sessionId, projectDir: entry.name },
          })
        } catch (error: unknown) {
          log().info('容器目录未能删除（可能刚被并发写入），保留', {
            where: `${WHERE.file}#removeSessionDir`,
            fields: {
              sessionId,
              projectDir: entry.name,
              error: error instanceof Error ? error.message : String(error),
            },
          })
        }
      } else {
        log().info('会话目录已删除，容器目录仍剩其它会话，保留', {
          where: `${WHERE.file}#removeSessionDir`,
          fields: { sessionId, projectDir: entry.name, remaining: left.length },
        })
      }
      return true
    } catch (error: unknown) {
      // 单个 project 目录不可读/删除失败：记录但不中断（继续扫其它 project）。
      logCatch(log(), { ...WHERE, fn: 'removeSessionDir.removeDir' }, error, {
        sessionId,
        projectDir: join(sessionsRoot, entry.name),
      })
    }
  }
  log().info('未找到该会话的磁盘目录（可能已删或从未落盘），按幂等成功处理', {
    where: `${WHERE.file}#removeSessionDir`,
    fields: { sessionId, sessionsRoot },
  })
  return false
}

/**
 * 清理持久化投影缓存文档（json 后端布局的历史残留）；文件不存在 = 幂等成功。
 *
 * 文件名 = 域 key + `.json`，域 key 即**会话全键** `session-<uuid>`（DSH 会话键统一形态：
 * sqlite 后端 `u_session_projcache_sessions.key`、workspace 记录的 `sessionIds` 都是这个形态）
 * —— 入参必须是规范化后的全键（handler 入口已做），这里直接拼 `.json`，不再叠前缀
 * （历史两次踩坑：先写成 `<id>.json` 命中不到；后对全键输入又拼 `session-` 变成双前缀）。
 *
 * sqlite 后端（本 profile 现行）下该域落在主库（`u_session_projcache_sessions` 表），
 * 不再写上述 json 文件 —— 权威清理由 {@link clearProjectionCacheRow} 走
 * `sessionProjectionCache` 服务的 KvTable 完成（磁盘行 + 内存 records 一起收敛）；
 * 本函数只兜底清 json 后端的历史残留，两者都幂等。
 */
async function removeProjectionCacheFile(sessionId: string): Promise<void> {
  const cacheFile = join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  try {
    await rm(cacheFile, { force: true })
    log().info('已清理 json 后端投影缓存残留文档（不存在也算幂等成功）', {
      where: `${WHERE.file}#removeProjectionCacheFile`,
      fields: { sessionId, cacheFile },
    })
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
 * 已就绪的投影缓存 `sessions` 表句柄。
 *
 * `undefined` = 尚不可用（服务没就绪 / 表还没开 / 压根没挂载）——**不区分**这几种：
 * 三种情况的可观测后果与处理方式完全一致（跳过清理、落日志、下次请求再试），
 * 多一个 `null` 状态只会多一条没人走的死分支。
 */
let projcacheTable: ProjectionCacheTableLike | undefined = undefined

/**
 * 兜底重取器（apply 时装上）：删行时若句柄仍没就绪，再当场解析一次。
 *
 * 为什么不只靠 inject 回调：`ctx.inject` 只是排队，服务若因任何原因没走到回调，
 * 回调永不触发 —— 那清理会**静默**永久失效。删除请求发来时进程早已装配完毕，
 * 此刻再取一次命中率极高，把「回调空转」这条失效路径堵死。
 */
let projcacheResolve: (() => boolean) | undefined = undefined

/** `sessionProjectionCache` 服务的最小面（只用到私有的已开表句柄 `table`）。 */
interface ProjectionCacheLike {
  table?: ProjectionCacheTableLike
}

/**
 * 该服务实例上「已打开的 `sessions` 表」句柄（`private table?`，运行时就是普通属性）。
 *
 * 为什么要碰私有字段：该服务**没有**公开的删除/失效 API（公开面只有 `write(session)`），
 * 而域表的 `delete()` 才是唯一能把「磁盘行 + 内存 records + changed 事件」一起收敛的入口。
 * 因此取它的私有 `table`（TS 的 `private` 关键字不留运行时痕迹，字段名未被压扁，
 * 见 lib/index.js 的 `this.table = domain.table("sessions")`），而不是直连 main.db 改表。
 */
function projectionCacheService(scoped: unknown): ProjectionCacheLike | undefined {
  const s = scoped as {
    get?: (name: string, strict?: boolean) => unknown
    root?: { get?: (name: string, strict?: boolean) => unknown }
    sessionProjectionCache?: unknown
  } | undefined
  // 递进策略（同 dasep-meta 的 llmService）：ctx 是惰性代理，未 inject 时**直读属性会抛错**
  // （`cannot get property "sessionProjectionCache" without inject`）—— 这个错误曾把整个
  // 插件的 apply 打断，删除路由整条没注册。所以每一条都单独 try，失败**静默**试下一条。
  const reads: (() => unknown)[] = [
    () => s?.get?.('sessionProjectionCache'),
    () => s?.get?.('sessionProjectionCache', false),
    () => s?.root?.get?.('sessionProjectionCache'),
    () => s?.sessionProjectionCache,
  ]
  for (const read of reads) {
    try {
      const value = read()
      if (value !== null && typeof value === 'object') return value as ProjectionCacheLike
    } catch {
      // 该策略不可用（未 inject / 跨隔离域）—— 预期失败，静默试下一条。
      // 刻意不落日志：第 4 条直读必抛、前 3 条失败只是返回 undefined，只给最后一条记
      // 带 `error`/`stack` 的日志会让正常的挂载时序在终端里呈现成「启动报错」（同 dasep-models）。
      // 「服务没就绪」由调用方表达：apply() 打「已排入 inject 等待」，删行时打「跳过清理」。
    }
  }
  return undefined
}

/** 从 scoped ctx 取出「已就绪的」投影缓存表；取不到返回 false（排队 inject 兜底）。 */
function adoptProjectionCache(scoped: unknown): boolean {
  const svc = projectionCacheService(scoped)
  if (svc === undefined) return false
  const table = svc.table
  if (table === undefined || typeof table.delete !== 'function' || typeof table.keys !== 'function') {
    // 服务在但表还没开（`[Service.init]` 未跑完）—— 交给 inject 回调再取一次。
    return false
  }
  projcacheTable = table
  log().info('投影缓存表句柄就绪（sessionProjectionCache.sessions）', { where: `${WHERE.file}#adoptProjectionCache` })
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
  // 句柄还没就绪就先缓一步：当场再解析一次（inject 回调可能压根没触发）。
  if (projcacheTable === undefined) projcacheResolve?.()
  const table = projcacheTable
  if (table === undefined) {
    // info 级（不是 debug）：这行是「库里那行还在」的最常见原因，必须能在默认阈值下落盘可见。
    log().info('投影缓存表不可用，跳过 sqlite 域行清理（非权威，读时自失效）', {
      where: `${WHERE.file}#clearProjectionCacheRow`,
      fields: { sessionId, projcacheResolveReady: typeof projcacheResolve === 'function' },
    })
    return
  }
  try {
    // 入参是 canonicalSessionKey 规范化后的全键（= 域 key 本身），直接删，**不再拼前缀**
    // （2026-10-14 踩：对全键输入再拼 `session-` 变 `session-session-…`，静默不命中）。
    const removed = await table.delete(sessionId)
    log().info(removed ? '已清投影缓存域行（u_session_projcache_sessions）' : '投影缓存无该会话的域行（幂等）', {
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
      log().info('已清会话元数据行（dasep_session_meta）', {
        where: `${WHERE.file}#clearMeta.sessionMeta`,
        fields: { sessionId },
      })
    } catch (error: unknown) {
      logCatch(log(), { ...WHERE, fn: 'clearMeta.sessionMeta' }, error, { sessionId })
    }
  } else {
    log().info('会话语义元数据 DAO 未初始化，跳过（幂等）', {
      where: `${WHERE.file}#clearMeta.sessionMeta`,
      fields: { sessionId },
    })
  }
  const messageMeta = getMessageMetaStore()
  if (messageMeta !== null) {
    try {
      await messageMeta.removeBySession(sessionId)
      log().info('已清该会话全部消息元数据行（dasep_message_meta）', {
        where: `${WHERE.file}#clearMeta.messageMeta`,
        fields: { sessionId },
      })
    } catch (error: unknown) {
      logCatch(log(), { ...WHERE, fn: 'clearMeta.messageMeta' }, error, { sessionId })
    }
  } else {
    log().info('消息元数据 DAO 未初始化，跳过（幂等）', {
      where: `${WHERE.file}#clearMeta.messageMeta`,
      fields: { sessionId },
    })
  }
  // P1-1：长会话消息镜像清理（会话维度消息表 + 主程序映射行；DAO 未初始化则跳过，幂等）。
  const mainStore = getMainMessageStore()
  if (mainStore !== null) {
    try {
      await mainStore.removeBySession(sessionId)
      log().info('已清该会话长会话消息镜像（dasep_session_message）', {
        where: `${WHERE.file}#clearMeta.mainMessage`,
        fields: { sessionId },
      })
    } catch (error: unknown) {
      logCatch(log(), { ...WHERE, fn: 'clearMeta.mainMessage' }, error, { sessionId })
    }
  } else {
    log().info('长会话消息镜像 DAO 未初始化，跳过（幂等）', {
      where: `${WHERE.file}#clearMeta.mainMessage`,
      fields: { sessionId },
    })
  }
  // P1-1：清主程序会话映射行（dasep_main_session；库未就绪静默，幂等）。
  await clearMainSessionRow(sessionId)
}

// ---------------------------------------------------------------------------
// 共享的「单会话删除」编排（HTTP `delete` 与模块侧批量清理 `dasepSessionPurge` 同一份）
// ---------------------------------------------------------------------------
/** 单会话删除结果（内部用）。 */
interface SessionDeleteOutcome {
  readonly sessionId: string
  readonly dirRemoved: boolean
  /** 归档阶段报错（多半是「会话本来就不存在」）；有值时仍尝试了磁盘清理。 */
  readonly archiveError?: string
}

/**
 * 一条会话的完整删除编排：归档停活 → 排空 → 删会话目录 → 清投影缓存 → 清 meta → 墓碑。
 *
 * @param strictArchive - true（HTTP 单个删除）：归档抛错即中止、不动文件——避免把仍在跑的
 *   会话删了；false（批量清理）：归档报错只记录，继续删磁盘（业务实体都没了，留下孤儿更糟）。
 */
async function deleteOneSession(
  registry: RegistryLike,
  sessionId: string,
  strictArchive: boolean,
): Promise<SessionDeleteOutcome> {
  let archiveError: string | undefined
  try {
    await registry.archiveSession(sessionId, { stopActivity: true })
  } catch (error: unknown) {
    if (strictArchive) throw error
    archiveError = error instanceof Error ? error.message : String(error)
    log().warn('归档阶段报错（批量清理继续删磁盘，业务实体已删）', {
      where: `${WHERE.file}#deleteOneSession`,
      fields: { sessionId, error: archiveError },
    })
  }
  // 给追加式 JSONL writer 一个排空窗口（兜底，不影响成功语义）。
  await new Promise((resolve) => {
    setTimeout(resolve, DRAIN_DELAY_MS)
  })
  const dirRemoved = await removeSessionDir(sessionId)
  await clearProjectionCacheRow(sessionId)
  await removeProjectionCacheFile(sessionId)
  await clearMeta(sessionId)
  // 落「已删除」持久墓碑：DSH 仍会在 `session/list` 里返回这条活会话僵尸（它不看磁盘文件），
  // 前端靠墓碑把它滤掉；删文件删不掉 DSH 的内存对象。
  await addTombstone(sessionId)
  return { sessionId, dirRemoved, ...(archiveError === undefined ? {} : { archiveError }) }
}

/** Windows 大小写不敏感：目录前缀比较统一规范化（小写 + 正斜杠 + 无尾分隔符）。 */
function normalizeDirKey(dir: string): string {
  const trimmed = dir.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** `path` 是否落在 `prefix` 目录内（含目录本身）。 */
function isUnderDir(path: string, prefix: string): boolean {
  const p = normalizeDirKey(path)
  const base = normalizeDirKey(prefix)
  if (p === '' || base === '') return false
  return p === base || p.startsWith(`${base}/`)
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
 * 装配：挂 `/api/dasep-session` 前缀路由，提供 `delete` / `listDeleted` / `clearDeleted`。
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
  // 没成就 ctx.inject 排队等它 + 装兜底重取器。
  //
  // ⚠️ 只能走 `ctx.get('sessionProjectionCache')` 这类**安全读**（见 projectionCacheService）：
  // 直接读 `ctx.sessionProjectionCache` 在未 inject 时按 cordis 设计**抛错**
  // （reflect.ts 的 `cannot get property "..." without inject`），而 apply 里任何一处抛出
  // 都会让整个插件装配失败 —— 后果是删除路由整条不注册（前端 delete 直接 404/400）。
  // 所以本块整体包在 try 里，且投影缓存拿不到**绝不**影响删除主流程。
  projcacheResolve = () => adoptProjectionCache(c)
  if (!projcacheResolve() && typeof c.inject === 'function') {
    try {
      c.inject(['sessionProjectionCache'], (scoped) => {
        if (adoptProjectionCache(scoped)) return
        log().info('sessionProjectionCache 已注入但表仍未打开（域未就绪）', {
          where: `${WHERE.file}#apply.inject`,
          fields: { dep: 'sessionProjectionCache' },
        })
      })
      log().info('sessionProjectionCache 尚未就绪，已排入 inject 等待', { where: `${WHERE.file}#apply()` })
    } catch (error: unknown) {
      // 排不进等待队列 = sqlite 域行清理将不可用（读时自失效兜底）：error 级 + 调用栈。
      logCatch(log(), { ...WHERE, fn: 'apply.inject' }, error, { deps: ['sessionProjectionCache'] })
    }
  } else if (projcacheTable !== undefined) {
    log().info('投影缓存表在装配期即就绪，删除链路可清理 sqlite 域行', { where: `${WHERE.file}#apply()` })
  }

  const respond = (res: ServerResponse, envelope: ResponseEnvelope): void => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(envelope))
  }

  // -------------------------------------------------------------------------
  // 批量清理服务（cordis provide `dasepSessionPurge`）——给模块后端删业务实体用
  // -------------------------------------------------------------------------
  // 为什么 must：数字员工删除（员工/群/任务）是模块 backend 的 RPC，但聊天正文落在 DSH 的
  // jsonl + 投影缓存 + meta 里，只有宿主侧拿得到 workspaceRegistry / sessionProjectionCache。
  // 没有它，删员工/删群只能删业务行 → 「员工没了、聊天还在」，正是 2026-11-14 用户报的问题。
  //
  // 目录前缀一路是**唯一真源**：映射表（dasep_employee_session）可能漏记（试聊、旧会话、
  // fork 出来的），而 DSH workspace 记录的 path 一定是会话真实 cwd。删群时群共享区在
  // `team-*/shared/`、任务区在 `team-*/tasks/*/`，都在团队根之下，一个前缀全覆盖。
  const purgeApi = {
    async purgeSessions(request: {
      sessionIds?: readonly string[]
      cwdPrefixes?: readonly string[]
      removeWorkspaces?: boolean
    }) {
      const startedAt = Date.now()
      const ids = new Set<string>()
      for (const raw of request.sessionIds ?? []) {
        if (typeof raw !== 'string') continue
        const value = raw.trim()
        // 非法格式直接跳过（会话 id 只允许 `[\w-]`）：绝不把可疑字符串拼进路径。
        if (value === '' || !SESSION_ID_RE.test(value)) continue
        ids.add(canonicalSessionKey(value))
      }
      const prefixes = (request.cwdPrefixes ?? [])
        .filter((p): p is string => typeof p === 'string')
        .map((p) => p.trim())
        .filter((p) => p !== '')
      let workspacesRemoved = 0
      if (prefixes.length > 0 && typeof registry.list === 'function') {
        let workspaces: readonly PurgeWorkspaceLike[] = []
        try {
          workspaces = registry.list()
        } catch (error: unknown) {
          logCatch(log(), { ...WHERE, fn: 'purgeSessions.list' }, error, { prefixes })
        }
        for (const ws of workspaces) {
          if (!prefixes.some((prefix) => isUnderDir(ws.path, prefix))) continue
          for (const sid of ws.sessionIds) {
            if (SESSION_ID_RE.test(sid)) ids.add(canonicalSessionKey(sid))
          }
          if (request.removeWorkspaces !== false && typeof registry.delete === 'function') {
            try {
              if (await registry.delete(ws.id)) workspacesRemoved += 1
            } catch (error: unknown) {
              // 摘登记失败不影响会话清理（登记本身是展示层；文件才是数据）。
              logCatch(log(), { ...WHERE, fn: 'purgeSessions.deleteWorkspace' }, error, {
                workspaceId: ws.id,
                path: ws.path,
              })
            }
          }
        }
      }
      const deleted: string[] = []
      const failed: { sessionId: string; error: string }[] = []
      const archiveErrors: { sessionId: string; error: string }[] = []
      for (const sessionId of ids) {
        try {
          // strictArchive=false：会话可能已被归档/从未注册（归档会抛），此时仍要删磁盘残留。
          const outcome = await deleteOneSession(registry, sessionId, false)
          deleted.push(sessionId)
          if (outcome.archiveError !== undefined) {
            archiveErrors.push({ sessionId, error: outcome.archiveError })
          }
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          failed.push({ sessionId, error: message })
          logCatch(log(), { ...WHERE, fn: 'purgeSessions.deleteOne' }, error, { sessionId })
        }
      }
      log().info('会话落盘数据批量清理完成', {
        where: `${WHERE.file}#purgeSessions`,
        fields: {
          requested: (request.sessionIds ?? []).length,
          matched: ids.size,
          deleted: deleted.length,
          failed: failed.length,
          archiveErrors: archiveErrors.length,
          workspacesRemoved,
          prefixes: prefixes.length,
          elapsedMs: Date.now() - startedAt,
        },
      })
      return { deleted, failed, archiveErrors, workspacesRemoved }
    },
  }
  const provider = c as unknown as { provide?: (name: string, value: unknown) => unknown }
  // 进程内单例注册（主通道）：模块后端每次调用时现取，与装配顺序/作用域无关。
  registerSessionPurge(purgeApi)
  c.effect(() => () => clearSessionPurge(purgeApi), 'dasep-session-delete: purge bridge')
  if (typeof provider.provide === 'function') {
    try {
      provider.provide.call(c, 'dasepSessionPurge', purgeApi)
      log().info('已提供 dasepSessionPurge 服务（模块后端删除业务实体时级联清会话）', {
        where: `${WHERE.file}#apply()`,
      })
    } catch (error: unknown) {
      // 提供失败只影响模块侧级联（前端单个删除仍走 HTTP），不阻断插件。
      logCatch(log(), { ...WHERE, fn: 'apply.provide' }, error, { service: 'dasepSessionPurge' })
    }
  } else {
    log().warn('ctx.provide 不可用，dasepSessionPurge 未装配（模块删除将只清业务行）', {
      where: `${WHERE.file}#apply()`,
    })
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

      // `listDeleted`：返回全部「已删除」会话 id，前端 union localStorage 后过滤 session/list。
      if (key === 'listDeleted') {
        const ids = await listTombstones()
        respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { ids } } })
        return
      }

      // `clearDeleted`：前端确认这些 id 已不再出现在 session/list（= 真没了）后清墓碑。
      if (key === 'clearDeleted') {
        const raw = envelope.args.ids
        const ids = (Array.isArray(raw) ? raw : [])
          .filter((x): x is string => typeof x === 'string' && SESSION_ID_RE.test(x))
          .map(canonicalSessionKey)
        const removed = await removeTombstones(ids)
        log().info('清理过期删除墓碑', {
          where: `${WHERE.file}#apply.handler.clearDeleted`,
          fields: { rpcId: envelope.rpcId, requested: ids.length, removed },
        })
        respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { removed } } })
        return
      }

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
      // 校验通过后规范化为全键（见 canonicalSessionKey 注释：防双前缀静默不命中）。
      const rawSessionId = sessionId
      sessionId = canonicalSessionKey(sessionId)

      // 整条链路按步骤打 info（默认日志阈值就是 info，debug 落不了盘 —— 2026-10-14
      // 删除「静默无效」时就是因为在默认阈值下看不到任何一步，只能靠事后翻磁盘猜）。
      const startedAt = Date.now()
      const elapsed = (): number => Date.now() - startedAt
      log().info('收到会话删除请求', {
        where: `${WHERE.file}#apply.handler.delete`,
        fields: { rpcId: envelope.rpcId, rawSessionId, sessionId, normalized: rawSessionId !== sessionId },
      })

      try {
        // 归档停活 → 排空 → 删目录 → 清投影缓存 → 清 meta → 墓碑（共享编排，见 deleteOneSession）。
        // strictArchive=true：归档抛错（会话不存在 / registry 拒绝）即中止、不动文件。
        const outcome = await deleteOneSession(registry, sessionId, true)
        log().info('✅ 会话删除链路全部完成', {
          where: `${WHERE.file}#apply.handler.delete`,
          fields: { sessionId, rpcId: envelope.rpcId, dirRemoved: outcome.dirRemoved, elapsedMs: elapsed() },
        })
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: true, value: { deleted: true } },
        })
      } catch (error: unknown) {
        // 归档阶段失败（会话不存在 / registry 拒绝等）：不动文件，如实报错。
        const message = error instanceof Error ? error.message : String(error)
        log().error('❌ 会话删除失败（归档阶段抛错，文件与缓存未动）', {
          where: `${WHERE.file}#apply.handler.delete`,
          fields: { rpcId: envelope.rpcId, sessionId, elapsedMs: elapsed(), message, stack: error instanceof Error ? error.stack : undefined },
        })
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
