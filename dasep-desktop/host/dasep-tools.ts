/**
 * dasep-tools —— DASEP 工具 API 的 DSH 装配插件（cordis 插件，薄层）。
 *
 * 职责：把 dasep-core 的 `createDasepToolsController`（能力实现）挂到 DSH webserver 的
 * **独立 prefix 路由** `/api/dasep/*`，提供「壳 UI ↔ 桌面后台」的标准调用面。
 *
 * 独立性（用户明确约束）：
 *  - 不复用 DSH 已有机制（官方 @Remote / ctx.http / connection 等）；
 *  - 信封格式与 DSH 一致（client-request / server-response + `<channel>/<method>` 斜杠命名），
 *    前端经 src/services/client.ts 统一调用（风格统一、机制独立）；
 *  - 本插件不 import 任何 @deepseek-ai 运行时包（只依赖 node 标准库 + webServer 路由注册），
 *    与 dasep-frontend 同款可被 DSH loader 以任意路径加载。
 *
 * 用法（经 overlay patch 插入，见 dasep-frontend.patch.yml 的 dasep-tools 行）。
 * 配置目录经 dev-all 注入的环境变量 DASEP_CONFIG_DIR 传入（dev=仓库 config / prod=~/.dasep/config）。
 *
 * ## 日志口径
 *
 * 与根目录 `host/`（宿主进程）**同款**：catch 统一走 dasep-common 的 `logCatch`
 * （`LogWhere = { file, cls?, fn }`，error 级且**自动附带调用栈**），fields 带本次入参；
 * 普通输出走 `debug`（默认 info 阈值下不刷屏，排查时把 logging.level 调到 debug 才可见）。
 * 级别约定见 dasep-common `log/trace.ts` 文件头（入口/出口=debug，关键步骤=info，异常=error）。
 *
 * ⚠️ logger 来源与根 host 不同：根 host 的插件由 `host/loader.ts` 逐插件注入
 * `ctx.dasepLogger`；而本插件跑在 **DSH 进程**，那里 `ctx.dasepLogger` 从未被 provide
 * （访问必然抛，见同目录 dasep-approval.ts 的说明），故沿用进程级默认 logger，且**惰性取用**
 * （顶层解析会缓存住 console 兜底）。落盘由 dasep-logging 绑定的 FileLogStore 负责。
 */

import { createDasepToolsController } from '@dasep-ai/core'
import { DASEP_TOOLS_CHANNEL, businessApprovalPolicy, getDefaultLogger, logCatch, type DasepCommandService, type DshToolsRequestEnvelope, type DshToolsResponseEnvelope, type PermissionScope } from '@dasep-ai/common'
// ★ 这份契约的真源已随 17:14 那次重构搬到 **dasep-component**（`src/chat-view/services/`），
//   本文件（Node 侧）跨包相对引过去 —— 保证前后端同一个方法 key 与类型，不再各写一份。
//   为什么用相对路径而不是包名：`@dasep-ai/component` 未列为 dasep-desktop 的依赖（node_modules
//   里没有软链），而 DSH 以 file:// 直读源码，包内 `../src/...` 与跨包 `../../dasep-component/...`
//   同样可解析（同 host/dasep-auto-tool-profile.ts 的写法）。
import { DASEP_LOCAL_METHOD_STAT_LOCAL_FILE, type StatLocalFileResult } from '../../dasep-component/src/chat-view/services/stat-local-file.ts'
import { DASEP_LOCAL_METHOD_LIST_LOCAL_DIR, type ListLocalDirResult, type LocalDirEntry } from '../../dasep-component/src/chat-view/services/list-local-dir.ts'
import { stat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { getApprovalTaskStore } from './dasep-approval-store.ts'

/**
 * 当前裁决主体（**审核人校验**用）：与闸门同源 —— `config/business-approval.json#identity`
 * （`businessApprovalPolicy()` 自带 mtime 缓存与内置降级，永不抛）。
 *
 * 为什么要在这里给：`approval/ticket-respond` 是跨模块通用通道（右上角任务中心 / 审批中心页
 * 都走它），若不带主体就无法判断"这张单该不该我批" —— 之前该通道只校验状态 + 乐观锁，
 * 任何登录用户都能批别人名下的单，与业务模块自身通道口径不一致。
 */
function currentApprovalScope(): PermissionScope | undefined {
  const policy = businessApprovalPolicy()
  return {
    merchantId: policy.merchantId,
    departmentId: policy.departmentId,
    ...(policy.departmentPath === undefined ? {} : { departmentPath: policy.departmentPath }),
    userId: policy.userId,
    ...(policy.userName === undefined ? {} : { userName: policy.userName }),
    ...(policy.roles === undefined ? {} : { roles: policy.roles }),
    ...(policy.teamIds === undefined ? {} : { teamIds: policy.teamIds }),
  }
}

export const name = 'dasep-tools'

/**
 * 依赖 DSH 的两个服务：
 * - `webServer` —— 仅用其路由注册（不动其它）；
 * - `connection` —— 只借它的**鉴权裁决**（`requestRejection`，见 apply）。
 * **注意**：cordis `inject` 依赖名是 DSH **官方注册名**（vendor 契约，不可改）；
 * 代码内统一以 `dasepWebServer` / `dasepConnection` 别名引用（见 apply）。
 */
export const inject = ['webServer', 'connection']

export interface Config {
  /** DASEP 配置目录（dev=仓库 config / prod=~/.dasep/config）；缺省读 DASEP_CONFIG_DIR env。 */
  configDir?: string
}

// channel 常量来自 common 契约（单一事实源，与页面 createDasepClient 同一份）
const TOOLS_CHANNEL = DASEP_TOOLS_CHANNEL

/** 日志定位（与根 host 的 LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-tools.ts', fn: 'apply' }

/** 进程级默认 logger（⚠️ 惰性取用，理由见文件头「日志口径」）。 */
const log = () => getDefaultLogger('dasep-tools')

/* ── 本地扩展方法（不属于 dasep-core 的通用能力）────────────────────────────
 *
 * 第二步业务审批架构迁移：原 `table/query` 本地方法已随业务取数内核迁入
 * `dasep-business/backend`（前端改走模块 RPC `dasep-business/business/tableQuery`），
 * 这里只保留桌面壳 UI 自有能力（fs/statLocalFile、commands/list）。
 * -------------------------------------------------------------------------- */

/**
 * DSH 进程的 dasep 命令注册表（`ctx.dasepCommands`，dasep-commands-dsh provide）。
 * 在 apply 里惰性取用：给前端 `/` 面板的 `commands/list` 提供 video-hub 等模块命令。
 * 单 DSH 进程单实例；DSH 重新启动时重新赋值。
 */
let dasepCommandsGetter: (() => DasepCommandService | undefined) | undefined = undefined

const LOCAL_METHODS: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
  /**
   * `commands/list`：列出 dasep 命令注册表里全部命令（**不含 execute 函数**，只回元数据）。
   *
   * 前端 `/` 面板默认只读 vendor `commands/list`（DSH 官方命令），看不到注册在
   * `ctx.dasepCommands` 的模块命令（如 video-hub 的 `/视频下载 /视频信息 /视频摘要`）。
   * 本方法供前端 useSlashCommands 合并显示：命令功能本就由 dasep-input-gate 的 `/` 分发
   * 处理，这里只是把命令**元数据**暴露给 UI 面板。
   */
  'commands/list': async () =>
    (dasepCommandsGetter?.()?.list() ?? []).map((d) => ({
      name: d.name,
      label: d.label,
      group: d.group ?? 'DASEP',
      pluginId: d.pluginId,
      // 模块展示名（装配器从 plugin.manifest.yml 的 name 动态回填）；前端 / 菜单分节标题用。
      moduleName: d.moduleName,
      description: d.description,
      placeholder: d.placeholder,
      mode: d.mode,
    })),
  /**
   * `fs/statLocalFile`：stat 一个本地文件（**不读内容**）。
   *
   * 前端 FileLink 卡片对 `readLocalFile` 的成功结果做了模块级缓存，但文件可能在缓存
   * 有效期内被删/移动 —— 缓存命中≠文件还在。卡片挂载命中缓存时用本方法便宜地复核
   * 一次存在性，复核失败即淘汰缓存、卡片回退纯文本（「不存在的文件绝不出卡片」）。
   * 桌面端专用，实现在这里（host）而不是 core 控制器。
   */
  [DASEP_LOCAL_METHOD_STAT_LOCAL_FILE]: async (args: Record<string, unknown>): Promise<StatLocalFileResult> => {
    const path = typeof args?.path === 'string' ? args.path.trim() : ''
    if (!path) {
      return { ok: false, path, exists: false, size: 0, mtimeMs: 0, error: 'path 为空' }
    }
    try {
      const st = await stat(path)
      return { ok: true, path, exists: st.isFile(), size: st.size, mtimeMs: st.mtimeMs } satisfies StatLocalFileResult
    } catch (error) {
      return {
        ok: false,
        path,
        exists: false,
        size: 0,
        mtimeMs: 0,
        error: error instanceof Error ? error.message : String(error),
      } satisfies StatLocalFileResult
    }
  },
  /**
   * `fs/listLocalDir`：列一个本地目录的直接子项（目录 + 文件，带 isDir）。
   * 供分屏「目录浏览」视图用；只列一层，不递归。
   */
  [DASEP_LOCAL_METHOD_LIST_LOCAL_DIR]: async (args: Record<string, unknown>): Promise<ListLocalDirResult> => {
    const path = typeof args?.path === 'string' ? args.path.trim() : ''
    if (!path) {
      return { ok: false, path, entries: [], error: 'path 为空' }
    }
    try {
      const dirents = await readdir(path, { withFileTypes: true })
      const entries: LocalDirEntry[] = dirents.map((d) => ({
        name: d.name,
        path: join(path, d.name),
        isDir: d.isDirectory(),
        hidden: d.name.startsWith('.'),
      }))
      entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
      // 子项数量（2026-12-08）：给每个子目录补「直接子文件数 / 直接子文件夹数」，前端列表
      // 直接显示，不必为每个文件夹再发一次列目录请求（N+1）。不递归、不计隐藏项；读不到
      // 记 -1（UI 不显示数量，区别于「0 个子项」）。超大目录只算前 200 个，避免列目录卡住。
      const counted = entries.filter((e) => e.isDir).slice(0, 200)
      await Promise.all(counted.map(async (e) => {
        try {
          const kids = await readdir(e.path, { withFileTypes: true })
          let files = 0
          let dirs = 0
          for (const k of kids) {
            if (k.name.startsWith('.')) continue
            if (k.isDirectory()) dirs += 1
            else files += 1
          }
          e.childFileCount = files
          e.childDirCount = dirs
        } catch {
          e.childFileCount = -1
          e.childDirCount = -1
        }
      }))
      return { ok: true, path, entries } satisfies ListLocalDirResult
    } catch (error) {
      return {
        ok: false,
        path,
        entries: [],
        error: error instanceof Error ? error.message : String(error),
      } satisfies ListLocalDirResult
    }
  },
}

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

/** 装配：挂 /api/dasep/* 前缀路由，解析信封 → 分发 core 控制器 → 回响应信封。 */
export function apply(ctx: unknown, config: Config = {}): void {
  // 注意：cordis 在插件无 config 段时传 undefined（非空对象），必须给默认值，否则激活即炸。
  // 统一命名：cordis 注入的是 DSH 官方注册名 webServer（vendor 契约，运行时只认这个名字），
  // 取用后立即别名 dasepWebServer，之后代码统一 dasep 前缀引用。
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    webServer: {
      register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
    }
    connection: {
      /** 鉴权裁决：403 = Host/Origin 栅栏拒绝；401 = 无有效浏览器 cookie；undefined = 放行。 */
      requestRejection(request: unknown): 401 | 403 | undefined
    }
    get?: (name: string, strict?: boolean) => unknown
  }
  const dasepWebServer = c.webServer
  const dasepConnection = c.connection
  const configDir = config.configDir ?? (typeof process.env.DASEP_CONFIG_DIR === 'string' ? process.env.DASEP_CONFIG_DIR : undefined)
  // 业务审核单 DAO 惰性取用（dasep-approval-store 可能尚未就绪；ticket-list 调用时再取）
  const tools = createDasepToolsController({ configDir, getApprovalTaskStore, getCurrentApprovalScope: currentApprovalScope })
  // 惰性 get：patch 顺序里 dasep-tools 在 dasep-commands-dsh **之前**，apply 此刻命令服务
  // 尚未装配；改为「每次调用时动态取」，保证 `/` 面板拉取时能拿到 video-hub 等命令。
  const self = c as unknown as { get?: (name: string, strict?: boolean) => unknown }
  dasepCommandsGetter = () => {
    if (typeof self.get !== 'function') return undefined
    try {
      return self.get.call(c, 'dasepCommands') as DasepCommandService | undefined
    } catch {
      return undefined
    }
  }

  c.effect(() => dasepWebServer.register({
    kind: 'prefix',
    path: `/api/${TOOLS_CHANNEL}`,
    handler: async (req, res) => {
      const r = req as import('node:http').IncomingMessage
      const s = res as import('node:http').ServerResponse
      // 鉴权：与 DSH 官方 /api 通道同一套裁决（Host/Origin 栅栏 → 403；浏览器 cookie → 401）。
      // 为什么必须自己调：我们的前缀 `/api/dasep` 比官方 `/api` 长，而 webServer 按**最长前缀**
      // 匹配（host/webserver 的 match()）→ 官方那条带 connection.admit 的路由永不命中我们。
      const rejected = dasepConnection.requestRejection(r)
      if (rejected !== undefined) {
        s.writeHead(rejected, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        s.end(rejected === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      if (r.method !== 'POST') {
        s.writeHead(405, { 'content-type': 'application/json' })
        s.end(JSON.stringify({ type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed', details: {} } } }))
        return
      }
      const raw = await readBody(r)
      if (raw === null) {
        s.writeHead(400, { 'content-type': 'application/json' })
        s.end(JSON.stringify({ type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'INVALID_BODY', message: 'invalid body', details: {} } } }))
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
              payload: m.payload !== null && typeof m.payload === 'object' ? (m.payload as { args: Record<string, unknown> }) : { args: {} },
            }
          }
        }
      } catch (error) {
        envelope = null
        // 信封解析失败是客户端入参问题：记 error 级（自带调用栈）+ 截断原文，便于复现。
        logCatch(log(), { ...WHERE, fn: 'apply.handler.parseEnvelope' }, error, {
          channel: TOOLS_CHANNEL,
          raw: raw.slice(0, 500),
        })
      }
      // 响应信封与官方完全一致：result = { ok:true, value } | { ok:false, error:{code,message,details} }
      // （页面 src/services/rpc.ts 的 parseResponse 按此解析，前端无需差异分支）
      const respond = (dto: DshToolsResponseEnvelope): void => {
        s.writeHead(200, { 'content-type': 'application/json' })
        s.end(JSON.stringify(dto))
      }
      if (envelope === null) {
        respond({ type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'MALFORMED_ENVELOPE', message: 'malformed envelope', details: {} } } })
        return
      }
      const { rpcId, method, payload } = envelope
      // 信封 method 形如 `dasep/logs/uploadDay`；controller 方法表用 namespace 键 `logs/uploadDay`（不带 channel）
      const key = method.startsWith(`${TOOLS_CHANNEL}/`) ? method.slice(`${TOOLS_CHANNEL}/`.length) : method
      // 本地扩展优先（`table/query` 等需要 dasep-desktop 数据层的能力），其余交给 core 控制器
      const handler = LOCAL_METHODS[key] ?? (tools.methods as Record<string, unknown>)[key]
      if (typeof handler !== 'function') {
        respond({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'UNKNOWN_METHOD', message: `未知方法：${TOOLS_CHANNEL}/${key}`, details: {} } } })
        return
      }
      try {
        const result = await (handler as (args: Record<string, unknown>) => Promise<unknown>)(payload.args)
        // 第二步业务审批架构迁移：裁决通过后的「自动执行」已归模块审核 channel
        // （dasep.business.approval，由 dasep-business/backend 的 executeLocal 承担）；
        // dasep.tools 的 respond 由 core 控制器处理，不再本地挂执行钩子。
        respond({ type: 'server-response', rpcId, result: { ok: true, value: result } })
      } catch (error) {
        // 能力实现已不抛；这里兜底（信封解析等外层异常）——落标准日志（error 级，自带调用栈 + 入参）
        logCatch(log(), { ...WHERE, fn: `apply.handler.${key}` }, error, {
          channel: TOOLS_CHANNEL,
          key,
          rpcId,
          args: payload.args,
        })
        respond({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'DASEP_TOOLS_ERROR', message: (error instanceof Error ? error.message : String(error)).slice(0, 800), details: {} } } })
      }
    },
  }), 'dasep-tools: /api/dasep/* tools api')

  log().debug(`工具 API 已挂载：/api/${TOOLS_CHANNEL}/*（channel=${TOOLS_CHANNEL}，configDir=${configDir ?? '未指定（回落默认）'}）`)
}
