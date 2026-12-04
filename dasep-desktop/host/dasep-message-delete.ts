/**
 * dasep-message-delete —— DASEP「会话内消息批量删除」的 host 桥。
 *
 * 结论（详见 docs/dasep/message-batch-delete.zh.md）：DSH **没有**消息级删除端点
 * （session-controller 只有 create/rename/fork/prompt/cancel 等；`feedback/message-delete`
 * 只是删除「消息反馈条目」，与会话历史无关）；会话是追加式不可变日志，官方唯一能把
 * 「某段消息从模型上下文移除」的机制是 **surface replace 协议**（compaction 系）。因此本桥
 * 注册独立 DSH 插件，按该协议把选中消息的 surface 节点逐区间追加替换载体：
 *
 *   1. 遍历 `session.surface.nodes`（当前 surface 顺序），`session.eventAt(seq)` 读事件，
 *      按 messageId 定位目标节点（user/message → data.id；assistant/message → data.message.id），
 *      并把 surface 上**相邻**的目标合并成连续区间（一个扇区一条替换事件，少事件少校验）。
 *   2. 对每个连续区间追加一条 **turn-less `user/message` 替换载体**（2026-11-04 配方，
 *      与官方 compaction 的 checkpoint 同一形状，见 compaction-basic/src/region.ts
 *      `commitCompactionBody`）：
 *        session.append('user/message',
 *          { id, role:'user', source:{kind:'dasep-message-delete'},
 *            content:[{ type:'text', text:'\u200B' }] },
 *          { surfaceOp:{ op:'replace', startSeq, endSeq }, sourceEventSeqs:[...被遮蔽 seq] })
 *        —— `user/message` 是 v4 里**唯一 turn-free** 的 surface 类型，读写两侧校验都放行；
 *        替换事件不渲染（前端 eventToEntry / chatProjection 只认 source.kind==='user'），
 *        被遮蔽节点从 `deriveMessages()` 消失 = 模型上下文真正移除。
 *        ⚠️ 三条历史教训（2026-11-02/03 单聊事故，写时无感、读时整份 corrupt）仍然成立：
 *          a. **绝不开合成 turn+step** 安放空 system/message —— 外部开的回合号会被 agent
 *             loop 的下一个真实回合复用，冷读报 `turn/start does not open the expected turn`；
 *          b. **空内容数组会被网关 400**（user message must have content），可读标记会被
 *             模型复述 —— 载体内容用**单个零宽空格**（校验器非空、模型无字面文本）；
 *          c. assistant/message 不许带 sourceEventSeqs、system/message 必须 system-prompt
 *             source + 当前打开 turn —— 都不可用作替换载体。
 *        该配方与开源插件 dsh-delete-turn（DDDMUC）的实现互相印证；本桥为自研实现，零依赖。
 *   3. flush：append 后调 `sessions.flush(session)` 等持久化检查点（fail-open：flush 失败
 *      不回滚 —— append 落地即权威，缓冲落盘由 DSH 检查点策略兜底）。
 *   4. 视图移除**无需前端新代码**：useChatSession#applyEvent 原生处理 `surfaceOp=replace`
 *      （增量就地剔除），快照/翻页路径 collectReplaceRanges+dropReplaced 同样折叠，
 *      刷新/切回/重开都不复活。
 *   5. 同步清理 `dasep_message_meta` 对应行（收藏/标签/投票/摘要/隐藏标记全部清掉，
 *      与会话删除 clearMeta 同口径）：被删消息的 meta 行不清理会变成「幽灵行」——
 *      消息已不在视图，收藏/标签却仍在表里、可被收藏列表等场景读到。幂等；
 *      DAO 未初始化 / 单步失败不阻断删除（与 dasep-session-delete 同款）。
 *      注：`dasep_session_message` 镜像行主键是自生成 UUID、无 DSH messageId 列，
 *      无法按条映射删除；该镜像只服务检索/交接摘要，不影响显示与模型上下文（残影边界）。
 *
 * 语义边界（设计使然，非缺陷）：
 *   - 原始 user/message、assistant/message 事件仍在日志（append-only，日志即事实，
 *     可审计）；「删除」= 模型上下文移除 + 视图隐藏，DSH 架构下没有也不应有物理抹除。
 *   - 不改变 seq 连续性、不重写任何既有事件；与官方 compaction 同一协议。
 *   - 幂等：目标节点已被替换/折叠/不存在 → 不在 surface.nodes → 跳过并计入 missing。
 *   - 会话必须处于打开状态（live session）才能 append；删除入口只在打开的聊天页，
 *     满足前提。会话未打开 → 返回 SESSION_NOT_FOUND（前端引导重开）。
 *
 * 挂载见 dasep-frontend.patch.yml 的 `dasep-message-delete` 行；前端只见
 * `client.removeMessages(sessionId, messageIds)`（src/services/client.ts），
 * channel 常量两端各自维护（与 dasep-session-delete 同款：字符串镜像）。
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { getMessageMetaStore } from './dasep-meta.ts'

export const name = 'dasep-message-delete'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-message-delete.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用：顶层解析会缓存住 console 兜底，且 DSH 侧无 ctx.dasepLogger）。 */
const log = () => getDefaultLogger('dasep-message-delete')

/** cordis inject 依赖：webServer 挂路由 + sessions 读 live Session + connection 鉴权。 */
export const inject = ['webServer', 'sessions', 'connection']

/** 独立 prefix 的 channel（与 dasep-session / dasep-meta 不冲突：块字符分隔）。 */
const CHANNEL = 'dasep-message'

/** 请求体上限（批量删除的信封；防流式灌入）。 */
const MAX_BODY = 128 * 1024

/** 单次删除消息数上限（防一次性打爆 surface 与请求体）。 */
const MAX_MESSAGE_IDS = 200

/** sessionId 安全格式：DSH 会话 id 运行上是 uuid，只允许字母数字/下划线/连字符。 */
const SESSION_ID_RE = /^[\w-]{1,64}$/

/** messageId 安全格式：DSH MessageId（uuid 或 slug），禁止控制字符与超长。 */
const MESSAGE_ID_RE = /^[\w.-]{1,128}$/

/** 会话事件的最小结构子集（只声明定位与投影用到的面）。 */
interface EventLike {
  type: string
  seq: number
  data: Record<string, unknown>
}

/** live Session 的最小结构子集（只声明定位消息与追加替换载体用到的面）。 */
interface SessionLike {
  readonly id: string
  /** 当前 surface 节点 seq 列表（surface 顺序）。 */
  readonly surface: { readonly nodes: readonly number[] }
  /** 读取事件（按 seq；deprecated 但 pruner 同款在用）。 */
  eventAt(seq: number): EventLike | undefined
  /**
   * 追加事件（surface replace 载体用）。append 内部做序列化 + surface 契约 +
   * source 覆盖 + 位置有效性全套权威校验，协议违规即抛（如实上报，绝不假装成功）。
   */
  append(
    type: string,
    data: Record<string, unknown>,
    options?: { surfaceOp?: unknown; sourceEventSeqs?: number[] },
  ): unknown
}

/** sessions registry 最小面。 */
interface SessionsLike {
  get(sessionId: string): SessionLike | undefined
  /**
   * 持久化检查点（SessionStore#flush，可选面）：等缓冲事件落盘。
   * 缺失 / 失败都不阻断删除 —— append 落地即权威，落盘由 DSH 检查点策略兜底。
   */
  flush?(session: SessionLike): Promise<boolean>
}

/** 从事件里取 DSH MessageId；非消息事件返回 undefined。 */
function messageIdOf(event: EventLike): string | undefined {
  if (event.type === 'user/message') {
    const id = event.data.id
    return typeof id === 'string' ? id : undefined
  }
  if (event.type === 'assistant/message') {
    const msg = event.data.message
    const id = msg === null || typeof msg !== 'object' ? undefined : (msg as Record<string, unknown>).id
    return typeof id === 'string' ? id : undefined
  }
  return undefined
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
    // 信封不是合法 JSON = 客户端入参问题：落 error 级 + 调用栈，原文截断保留便于复现。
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

/**
 * 装配：挂 `/api/dasep-message` 前缀路由，只提供 `removeMany`。
 * 编排见文件头注释；append 校验失败（协议违规）如实报错，绝不假装成功。
 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    webServer: {
      register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
    }
    sessions: SessionsLike
    connection: {
      requestRejection(request: unknown): 401 | 403 | undefined
    }
  }
  const sessions = c.sessions
  const dasepConnection = c.connection

  const respond = (res: ServerResponse, envelope: ResponseEnvelope): void => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(envelope))
  }

  /**
   * 按 messageId 定位目标节点。
   *
   * 2026-12-04：只扫 `surface.nodes` 会漏掉**已被自动压缩折叠、但视图仍刻意保留**的历史消息
   * （useChatSession 明确不按 compaction replace 剔视图）。用户照样能勾选它们，宿主却回
   * `missing`，表现就是「删不了」。因此除了当前 surface，还要按 seq 扫一遍事件历史，
   * 对压缩前的原事件补一条删除载体；model context 里本来就没有它们，补 replace 只修视图。
   */
  function locateTargets(
    session: SessionLike,
    wanted: ReadonlySet<string>,
  ): { seq: number; idx: number; event: EventLike }[] {
    const found = new Map<number, { seq: number; idx: number; event: EventLike }>()
    let idx = 0
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq)
      if (event !== undefined) {
        const id = messageIdOf(event)
        if (id !== undefined && wanted.has(id)) found.set(seq, { seq, idx, event })
      }
      idx += 1
    }
    // 历史补扫：上限取当前 surface 的最大 seq —— 被压缩掉的原事件 seq 一定小于它。
    const maxSeq = session.surface.nodes.reduce((m, s) => Math.max(m, s), 0)
    for (let seq = 1; seq <= maxSeq; seq += 1) {
      if (found.has(seq)) continue
      const event = session.eventAt(seq)
      if (event === undefined) continue
      const id = messageIdOf(event)
      if (id !== undefined && wanted.has(id)) found.set(seq, { seq, idx: seq, event })
    }
    return [...found.values()].sort((a, b) => a.seq - b.seq)
  }

  /** 一段连续扇区：seq 相邻的目标节点合并成一次范围替换（含被压缩折叠的历史节点）。 */
  interface TargetRun {
    /** 替换区间（surface 位置 span，start≤end，单节点时相等）。 */
    start: number
    end: number
    /** 扇区末节点在 surface.nodes 里的下标（判邻接用）。 */
    endIdx: number
    /** 被遮蔽的全部 surface 节点 seq（sourceEventSeqs）。 */
    seqs: number[]
    /** 扇区内被删消息的 DSH messageId（计 removed 用）。 */
    messageIds: string[]
  }

  /** 把按 surface 顺序排好的目标合并成连续扇区（idx 连续即相邻）。 */
  function groupRuns(targets: { seq: number; idx: number; event: EventLike }[]): TargetRun[] {
    const runs: TargetRun[] = []
    for (const t of targets) {
      const id = messageIdOf(t.event)
      const last = runs[runs.length - 1]
      if (last !== undefined && t.seq === last.end + 1) {
        last.end = t.seq
        last.endIdx = t.idx
        last.seqs.push(t.seq)
        if (id !== undefined) last.messageIds.push(id)
      } else {
        runs.push({
          start: t.seq,
          end: t.seq,
          endIdx: t.idx,
          seqs: [t.seq],
          messageIds: id !== undefined ? [id] : [],
        })
      }
    }
    return runs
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
      if (key !== 'removeMany') {
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: false, error: { code: 'UNKNOWN_METHOD', message: `未知方法：${CHANNEL}/${key}`, details: {} } },
        })
        return
      }

      const { sessionId, messageIds } = envelope.args
      if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: false, error: { code: 'INVALID_SESSION_ID', message: 'sessionId 格式非法', details: {} } },
        })
        return
      }
      const ids = Array.isArray(messageIds) ? messageIds : null
      if (ids === null || ids.length === 0 || ids.length > MAX_MESSAGE_IDS || ids.some((v) => typeof v !== 'string' || !MESSAGE_ID_RE.test(v))) {
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: {
            ok: false,
            error: {
              code: 'INVALID_ARGUMENT',
              message: `messageIds 必须是 1~${MAX_MESSAGE_IDS} 个合法消息 id`,
              details: {},
            },
          },
        })
        return
      }

      try {
        const session = sessions.get(sessionId)
        if (session === undefined) {
          respond(s, {
            type: 'server-response',
            rpcId: envelope.rpcId,
            result: {
              ok: false,
              error: {
                code: 'SESSION_NOT_FOUND',
                message: '会话未在运行中（可能已关闭或归档），请重新打开会话后再试',
                details: { sessionId },
              },
            },
          })
          return
        }
        const wanted = new Set<string>(ids as string[])
        const targets = locateTargets(session, wanted)
        const surfaceSeqs = new Set(session.surface.nodes)
        const initialMissing = [...wanted].filter((id) => !targets.some((t) => messageIdOf(t.event) === id))
        /* ── 2026-11-04 恢复写入：turn-less user/message 替换载体（compaction checkpoint 同形）──
         * 2026-11-03 曾因「v4 无合法回合外删除」整体停写（见文件头三条教训：合成 turn 复用、
         * 空 system/message 无合法 source、assistant 不许带 sourceEventSeqs）。本配方绕开全部
         * 三条：载体是 **turn-less 的 user/message**（v4 唯一 turn-free 的 surface 类型，读写
         * 两侧校验都放行），内容为零宽空格（空数组被网关 400、可读标记被模型复述），source
         * 标记为本插件（前端只渲染 source.kind==='user'，载体不渲染；重放时 replace 区间由
         * collectReplaceRanges 折叠，被删消息不复活）。与官方 compaction 的 checkpoint 写入
         * （compaction-basic/src/region.ts commitCompactionBody）同一形状，日志只会追加、
         * 不重写任何既有事件。
         * ────────────────────────────────────────────────────────────────────────────── */
        const removedIds: string[] = []
        const runs = groupRuns(targets)
        for (const run of runs) {
          const historyOnly = run.seqs.every((seq) => !surfaceSeqs.has(seq))
          try {
            session.append('user/message', {
              // 载体自成一条消息：id 用全新 uuid，source 标记删除插件（不渲染的依据之一）。
              id: randomUUID(),
              role: 'user',
              source: { kind: 'dasep-message-delete' },
              // 零宽空格：校验器非空、对模型无字面文本（文件头教训 b）。
              content: [{ type: 'text', text: '\u200B' }],
            }, {
              surfaceOp: { op: 'replace', startSeq: run.start, endSeq: run.end },
              sourceEventSeqs: run.seqs,
            })
            removedIds.push(...run.messageIds)
          } catch (err) {
            // 压缩前的历史节点不在当前 surface：DSH 若拒绝补 replace，不阻断本次删除，
            // 这些 id 继续计入 missing（前端可据此从本地视图剔除），当前 surface 的目标照常删。
            if (!historyOnly) throw err
            log().warn('压缩历史消息的删除载体追加失败（保留 missing，不阻断本次删除）', {
              where: `${WHERE.file}#${WHERE.fn}.historyReplace`,
              fields: { sessionId, seqs: run.seqs, error: err instanceof Error ? err.message : String(err) },
            })
          }
        }
        const missing = [...new Set([...initialMissing, ...[...wanted].filter((id) => !removedIds.includes(id))])]
        if (removedIds.length > 0) {
          // 持久化检查点（fail-open）：等缓冲事件落盘；失败不回滚 —— append 落地即权威，
          // 落盘由 DSH 检查点策略兜底（进程崩溃最多丢最后一批未检查点事件，与官方行为一致）。
          try {
            await sessions.flush?.(session)
          } catch (flushError: unknown) {
            log().warn('session/flush 失败（不阻断删除，落盘由检查点策略兜底）', {
              where: `${WHERE.file}#${WHERE.fn}.flush`,
              fields: { sessionId, error: String(flushError) },
            })
          }
          // 清理被删消息的 meta 行（幽灵行防护；幂等、单条失败不阻断）。
          const messageMeta = getMessageMetaStore()
          if (messageMeta !== null) {
            for (const mid of removedIds) {
              try {
                await messageMeta.remove(sessionId, mid)
              } catch (metaError: unknown) {
                logCatch(log(), { ...WHERE, fn: 'apply.handler.removeMeta' }, metaError, { sessionId, messageId: mid })
              }
            }
          }
          log().info('消息删除已落地（surface replace 载体）', {
            where: `${WHERE.file}#${WHERE.fn}.applied`,
            fields: { sessionId, runs: runs.length, removed: removedIds.length, missing: missing.length },
          })
        }
        // 没有任何可定位目标（全被删过 / id 不属于本会话）：不算错误，如实回 0（幂等）。
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: true, value: { removed: removedIds.length, missing } },
        })
      } catch (error: unknown) {
        // append 权威校验失败（协议违规 / 序列化拒绝等）：如实报错，不回滚已落地的替换。
        // 落 error 级 + 调用栈，带方法名 / rpcId / 入参（sessionId + 请求的 id 数与首末几个 id）。
        const message = error instanceof Error ? error.message : String(error)
        logCatch(log(), { ...WHERE, fn: `apply.handler.${envelope.method}` }, error, {
          channel: CHANNEL,
          method: envelope.method,
          rpcId: envelope.rpcId,
          sessionId,
          messageIdCount: Array.isArray(messageIds) ? messageIds.length : 0,
          messageIds: Array.isArray(messageIds) ? (messageIds as unknown[]).slice(0, 20) : messageIds,
        })
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: false, error: { code: 'DASEP_MESSAGE_DELETE_ERROR', message, details: { sessionId } } },
        })
      }
    },
  }), 'dasep-message-delete: /api/dasep-message/removeMany 会话内消息批量删除')
}

/** 本插件带副作用（注册路由），无需默认导出（与 dasep-session-delete 同形态：具名导出）。 */
