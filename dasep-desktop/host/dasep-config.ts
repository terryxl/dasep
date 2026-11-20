/**
 * dasep-config —— DASEP Desktop **自身偏好**的本地配置存储桥（channel=dasep-config）。
 *
 * 背景：「默认工作空间」等是桌面端自己的偏好，曾经错误地走了 DSH settings 命名空间
 * （dasep-models.defaultWorkspace）；而 DSH 把用户段回写到 cordis.patch.yml，该文件
 * 每次 dev-all 重启都会被整体重写 → 设置重启即丢（见排查记录）。这些设置是「咱们自己的」，
 * 不该绕道 DSH，于是落到**独立 yml 文件**，由本宿主桥读写。
 *
 * 机制与 dasep-workspaces 同款：逻辑直接放 host 插件内、channel 字符串镜像、不引任何
 * DSH 运行时服务（只依赖 node 标准库 + yaml）。前端经 src/services/client.ts 的
 * getDesktopConfig() / setDesktopConfig() 调用（信封风格与 dasep-tools 一致）。
 *
 * 落盘位置（刻意避开 DSH 管理的 profiles 目录，dev-all 不会重写，重启不丢）：
 *   - 环境变量 DASEP_DESKTOP_CONFIG 指向的整文件路径（可选）；
 *   - 否则 ~/.dasep/dasep-desktop/config.yml。
 *
 * 语义（通用键值存储，便于后续把更多「咱们自己的设置」挪过来）：
 *   - get  → 返回整份配置对象（缺文件/损坏回落 {}）；
 *   - set  → 浅合并顶层键后原子落盘（tmp 写再 rename），返回合并后整份。
 *
 * ## 日志口径
 *
 * 与根目录 `host/`（宿主进程）**同款**：catch 统一走 dasep-common 的 `logCatch`
 * （`LogWhere = { file, cls?, fn }`，error 级且**自动附带调用栈**），fields 带本次入参；
 * 普通输出走 `debug`（默认 info 阈值下不刷屏，排查时把 logging.level 调到 debug 才可见）。
 *
 * ⚠️ logger 来源与根 host 不同：根 host 的插件由 `host/loader.ts` 逐插件注入
 * `ctx.dasepLogger`；而本插件跑在 **DSH 进程**，那里 `ctx.dasepLogger` 从未被 provide
 * （访问必然抛，见同目录 dasep-approval.ts 的说明），故沿用进程级默认 logger，且**惰性取用**
 * （顶层解析会缓存住 console 兜底）。落盘由 dasep-logging 绑定的 FileLogStore 负责。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { patchDesktopConfig, readDesktopConfig, resolveDesktopConfigPath } from '@dasep-ai/storage'
import { getDefaultLogger, getDbRoot, logCatch, normalizeLogConfig, PREFERENCE_FILENAME } from '@dasep-ai/common'
import { syncCompactionPatch } from './compaction-patch-sync.ts'

/**
 * §4.2 R5：全局日志级别（config/app.json `logging.level`）。
 *
 * 与 dasep-core `dasep-tools` 的 `log/level` **同一真源、同一归一化函数**，只是换了出口：
 * 启动期 `dasep-config/get` 本来就要发一次（前端 `getDesktopConfig()` 有模块级单飞缓存），
 * 把级别捎带回去，前端 `initUiLogLevel` 就不再单独发 `dasep/log/level`，省一次启动往返。
 */
function readGlobalLogLevel(): string {
  try {
    const dir = typeof process.env.DASEP_CONFIG_DIR === 'string' ? process.env.DASEP_CONFIG_DIR : ''
    if (dir === '') return 'info'
    const raw = JSON.parse(readFileSync(join(dir, 'app.json'), 'utf8')) as { logging?: unknown }
    const level = normalizeLogConfig(raw?.logging).level
    // trace 前端不收（RANK 无 trace），映射到 debug（前端最低级）——语义一致：全收。
    return level === 'trace' ? 'debug' : level
  } catch {
    // 配置缺失 / 损坏：回落 info（与 dasep-core getLogLevel 的默认一致）。
    return 'info'
  }
}

export const name = 'dasep-config'

/**
 * cordis `inject` 依赖名（vendor 官方注册名，不可改）。
 * 本桥不读 DSH 的数据服务，但**要借 `connection` 的鉴权裁决**：我们的路由前缀
 * `/api/dasep-config` 比官方 `/api` 长，webServer 按最长前缀匹配 → 官方那条带鉴权的
 * 路由永远不命中我们，必须自己调 `requestRejection`（见 apply 内 handler 顶部）。
 */
export const inject = ['webServer', 'connection']

/** 独立 prefix 的 channel（与 /api/dasep、/api/dasep-workspaces 不冲突）。 */
const CHANNEL = 'dasep-config'

/** 请求体上限（一个信封足够小；防流式灌入）。 */
const MAX_BODY = 64 * 1024

/** 日志定位（与根 host 的 LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-config.ts', fn: 'apply' }

/** 进程级默认 logger（⚠️ 惰性取用，理由见文件头「日志口径」）。 */
const log = () => getDefaultLogger('dasep-config')

/**
 * 读取请求 body（JSON 信封；非 JSON / 超大限流返回 null）。
 */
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

/**
 * 原子写：同目录写 tmp 再 rename（与 dasep-storage PreferenceStore.writeAtomic 同款）。
 * 个人偏好是用户长期攒的数据，崩溃写坏一次等于白攒；tmp+rename 保证要么全成要么全不成。
 */
function writePreferenceAtomic(target: string, content: string): void {
  const dirEnd = Math.max(target.lastIndexOf('\\'), target.lastIndexOf('/'))
  mkdirSync(dirEnd <= 0 ? '.' : target.slice(0, dirEnd), { recursive: true })
  const tmp = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, target)
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* 清不掉就算了，别让清理失败盖掉原始错误 */
    }
    throw err
  }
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

/** 解析 client-request 信封；结构不对返回 null。 */
function parseEnvelope(raw: string): RequestEnvelope | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    // 信封解析失败是客户端入参问题：记 error 级（自带调用栈）+ 截断原文，便于复现。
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

/** 装配：挂 /api/dasep-config 前缀路由，提供 get / set。 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    webServer: {
      register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
    }
    connection: {
      /** 鉴权裁决：403 = Host/Origin 栅栏拒绝；401 = 无有效浏览器 cookie；undefined = 放行。 */
      requestRejection(request: unknown): 401 | 403 | undefined
    }
  }
  const dasepConnection = c.connection

  const respond = (res: ServerResponse, envelope: ResponseEnvelope): void => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(envelope))
  }

  const configPath = resolveDesktopConfigPath()
  log().debug(`配置 yml：${configPath}`)

  c.effect(() => c.webServer.register({
    kind: 'prefix',
    path: `/api/${CHANNEL}`,
    handler: async (req, res) => {
      const r = req as IncomingMessage
      const s = res as ServerResponse
      // 鉴权：与 DSH 官方 /api 通道同一套裁决（Host/Origin 栅栏 → 403；浏览器 cookie → 401）。
      // 必须自己调（我们的前缀更长，官方那条带鉴权的路由不会命中我们），见文件头注释。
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
      try {
        if (key === 'get') {
          // 返回「默认值叠加 + 类型校验」后的完整生效配置（统一走 storage desktop-config 的
          // readDesktopConfig），前端各 store 直接读字段、保留各自业务兜底，不再各写读文件。
          // §4.2 R5：额外捎带 logLevel（真源 config/app.json），合并掉启动期 dasep/log/level。
          const value = { ...(readDesktopConfig() as unknown as Record<string, unknown>), logLevel: readGlobalLogLevel() }
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value } })
          return
        }
        if (key === 'set') {
          const patch = envelope.args.patch
          if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
            respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error: { code: 'INVALID_ARGS', message: 'patch 必须是对象', details: {} } } })
            return
          }
          // 写路径：统一走 storage desktop-config 的 patchDesktopConfig（schema 校验非法项
          // 整体拒绝 + 深合并用户补丁 + 原子落盘），返回合并后的生效配置。
          try {
            const next = patchDesktopConfig(patch as Record<string, unknown>)
            respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: next } })
          } catch (error) {
            respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error: { code: 'INVALID_PATCH', message: (error instanceof Error ? error.message : String(error)).slice(0, 800), details: {} } } })
          }
          return
        }
        // 「长会话 · 压缩参数」保存后的补写：config.yml 只是**设置值**，DSH 真正装配的是
        // profile patch 里那三条顶层覆盖行（dev-all 启动时快照一次）。不补写 → 改完保存、
        // 重启前压缩仍按旧值跑（#9）。这里只手术式改被托管的三条 id，其余行原样保留。
        if (key === 'syncCompaction') {
          const result = syncCompactionPatch()
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: result } })
          return
        }
        // 个人偏好（~/.dasep/storage/PREFERENCE.md）**原始文本**读写：设置页「我的偏好」用。
        // 读 = 整份原文（文件不存在返回空串）；写 = 原文原样原子落盘（不做行解析 / 上限
        // 截断——那是 PreferenceStore 喂模型用的语义，设置页直接编辑用户原始 markdown）。
        if (key === 'readPreference') {
          const prefPath = join(getDbRoot(), PREFERENCE_FILENAME)
          const value = existsSync(prefPath) ? readFileSync(prefPath, 'utf8') : ''
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value } })
          return
        }
        if (key === 'writePreference') {
          const text = envelope.args.text
          if (typeof text !== 'string') {
            respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error: { code: 'INVALID_ARGS', message: 'text 必须是字符串', details: {} } } })
            return
          }
          const prefPath = join(getDbRoot(), PREFERENCE_FILENAME)
          writePreferenceAtomic(prefPath, text)
          log().info(`保存个人偏好（${text.length} 字符）`, { where: { ...WHERE, fn: 'apply.handler.writePreference' }, fields: { path: prefPath, chars: text.length } })
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { ok: true, chars: text.length } } })
          return
        }
        // 主程序长期记忆文件（~/.dasep/storage/MAIN.md）路径与存在性：设置页「打开 MAIN.md」按钮用。
        if (key === 'getMainMdPath') {
          const p = join(getDbRoot(), 'MAIN.md')
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { path: p, exists: existsSync(p) } } })
          return
        }
        respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error: { code: 'UNKNOWN_METHOD', message: `未知方法：${CHANNEL}/${key}`, details: {} } } })
      } catch (error) {
        // 落标准日志（error 级，自带调用栈 + 入参），不再只打 console（console 不进日志文件）。
        logCatch(log(), { ...WHERE, fn: `apply.handler.${key}` }, error, {
          channel: CHANNEL,
          key,
          rpcId: envelope.rpcId,
          args: envelope.args,
          configPath,
        })
        respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error: { code: 'DASEP_CONFIG_ERROR', message: (error instanceof Error ? error.message : String(error)).slice(0, 800), details: {} } } })
      }
    },
  }), 'dasep-config: /api/dasep-config/* get/set')
}
