/**
 * dasep-message-delete —— DASEP「会话内消息批量删除」的 host 桥。
 *
 * 结论（详见 docs/dasep/message-batch-delete.zh.md）：DSH **没有**消息级删除端点
 * （session-controller 只有 create/rename/fork/prompt/cancel 等；`feedback/message-delete`
 * 只是删除「消息反馈条目」，与会话历史无关）；会话是追加式不可变日志，官方唯一能把
 * 「某段消息从模型上下文移除」的机制是 **surface replace 协议**（compaction 系：
 * `compaction-tool-result-pruner` 的 pruneSession 即官方模板）。因此本桥注册独立
 * DSH 插件，按该协议把选中消息的 surface 节点逐条替换为空 `system/message`：
 *
 *   1. 遍历 `session.surface.nodes`（当前 surface 顺序），`session.eventAt(seq)` 读事件，
 *      按 messageId 定位目标节点（user/message → data.id；assistant/message → data.message.id）。
 *   2. 对每个目标节点（按 surface 顺序，一次快照内定位）：
 *        a. `session.append('compaction/prune', { shadowedRange, shadowedSeqs, shadowedTokenCount })`
 *           —— 影子定价事件（log-only，不进 surface），token 计量消费方可据此扣除被删内容；
 *        b. `session.append('system/message', { turn, step,
 *           message: { id, role:'system', content: [] } },
 *           { surfaceOp: { op:'replace', startSeq, endSeq }, sourceEventSeqs })`
 *           —— 空内容 system/message 被 `deriveEventMessage` 投影为 null（surface.ts
 *           120-158 行），该节点从 `deriveMessages()` 输出消失 = 从模型上下文真正移除；
 *           `sourceEventSeqs` 覆盖被影射节点（`assertSourceEventReferences` 要求）。
 *           ⚠️ turn/step/id 三个字段是 v4 持久化格式硬性要求（2026-11-02 修复，
 *           详见 shellTurnStep 注释）——缺失会导致删除后该会话所有新 turn 秒死。
 *   3. 视图移除**无需前端新代码**：useChatSession.ts#applyEvent 已原生处理
 *      `surfaceOp=replace`（为 compaction 折叠前缀而建），收到即从视图移除
 *      seq∈[startSeq,endSeq] 的消息；替换事件本身（system/message）不渲染气泡。
 *   4. 同步清理 `dasep_message_meta` 对应行（收藏/标签/投票/摘要/隐藏标记全部清掉，
 *      与会话删除 clearMeta 同口径）：被删消息的 meta 行不清理会变成「幽灵行」——
 *      消息已不在视图，收藏/标签却仍在表里、可被收藏列表等场景读到。幂等；
 *      DAO 未初始化 / 单步失败不阻断删除（与 dasep-session-delete 同款）。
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
// P1-1 主程序阶段 2：消息删除联动清理长会话消息镜像（dasep.db/dasep_session_message；
// 与 dasep_message_meta 幽灵清理同口径——被 surface replace 移除的消息，镜像一并删）。
import { getMainMessageStore } from './dasep-main-longconv.ts'

export const name = 'dasep-message-delete'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-message-delete.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用：顶层解析会缓存住 console 兜底，且 DSH 侧无 ctx.dasepLogger）。 */
const log = () => getDefaultLogger('dasep-message-delete')

/** cordis inject 依赖：webServer 挂路由 + sessions 读 live Session + tokenMeter 影子定价 + connection 鉴权。 */
export const inject = ['webServer', 'sessions', 'tokenMeter', 'connection']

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

/** 可投影消息的最小形状（tokenMeter 定价用）。 */
interface MessageLike {
  role: string
  content: unknown
}

/** live Session 的最小结构子集（只声明删除编排用到的面）。 */
interface SessionLike {
  readonly id: string
  /** 当前 surface 节点 seq 列表（surface 顺序）。 */
  readonly surface: { readonly nodes: readonly number[] }
  /** 读取事件（按 seq；deprecated 但 pruner 同款在用）。 */
  eventAt(seq: number): EventLike | undefined
  /** 投影出模型可见消息（空 system/developer/assistant → null）。 */
  deriveEventMessage(event: EventLike): MessageLike | null | undefined
  /**
   * 追加事件。surface 事件必须带 surfaceOp + sourceEventSeqs；append 内部做
   * 全部权威校验（序列化、surface 契约、source 覆盖、位置有效性），失败即抛。
   */
  append(type: string, data: unknown, opts?: { surfaceOp?: unknown; sourceEventSeqs?: readonly number[] }): unknown
}

/** sessions registry 最小面。 */
interface SessionsLike {
  get(sessionId: string): SessionLike | undefined
}

/** token-meter 最小面（启发式定价，compaction/prune 载荷用）。 */
interface TokenMeterLike {
  estimateMessage(message: MessageLike): number
}

/**
 * 推断替换壳事件必须携带的 v4 持久化格式字段（turn/step）。
 *
 * 为什么必须有：v4 会话格式编码器对**每一条** `system/message` 事件强制
 * `data.turn` / `data.step` 为正整数（session-format-v3-to-v4 的
 * `assertV4SystemMessageFields` → `sessionFormatCount`），且 `message.id`
 * 必须为非空字符串。缺失时持久化编码抛
 * 「system/message turn must be a non-negative safe integer」——异常沿 append
 * 冒泡，把触发编码的那次 append 一并炸掉（2026-11-02 实测：整会话删除后，
 * 该会话所有新 turn 全部秒死、消息有去无回，且磁盘 jsonl 永久停在删除前）。
 *
 * 取值口径：`assistant/message` 自带 turn/step（直接继承）；`user/message`
 * 不带 turn（user 事件不在 step 作用域内），从该节点向前扫描日志取最近一个
 * 携带 turn 的事件（上限 500 行，防超大日志）；全新会话无任何 turn 时回落
 * 1/1。壳事件是零内容占位（投影为 null、不进模型上下文），turn/step 仅满足
 * 持久化格式契约，不参与任何运行时不变量。
 */
function shellTurnStep(session: SessionLike, seq: number, event: EventLike): { turn: number; step: number } {
  if (event.type === 'assistant/message') {
    const d = event.data as { turn?: unknown; step?: unknown }
    if (typeof d.turn === 'number' && Number.isSafeInteger(d.turn) && d.turn >= 1) {
      return { turn: d.turn, step: typeof d.step === 'number' && Number.isSafeInteger(d.step) && d.step >= 1 ? d.step : 1 }
    }
  }
  const floor = Math.max(0, seq - 500)
  for (let s = seq - 1; s >= floor; s--) {
    const e = session.eventAt(s)
    if (e === undefined) continue
    const t = (e.data as { turn?: unknown }).turn
    if (typeof t === 'number' && Number.isSafeInteger(t) && t >= 1) return { turn: t, step: 1 }
  }
  return { turn: 1, step: 1 }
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
    tokenMeter: TokenMeterLike
    connection: {
      requestRejection(request: unknown): 401 | 403 | undefined
    }
  }
  const sessions = c.sessions
  const tokenMeter = c.tokenMeter
  const dasepConnection = c.connection

  const respond = (res: ServerResponse, envelope: ResponseEnvelope): void => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(envelope))
  }

  /** 按 messageId 定位当前 surface 中的目标节点（一次快照定位，按 surface 顺序）。 */
  function locateTargets(session: SessionLike, wanted: ReadonlySet<string>): { seq: number; event: EventLike }[] {
    const targets: { seq: number; event: EventLike }[] = []
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq)
      if (event === undefined) continue
      const id = messageIdOf(event)
      if (id === undefined || !wanted.has(id)) continue
      targets.push({ seq, event })
    }
    return targets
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
        const missing = [...wanted].filter((id) => !targets.some((t) => messageIdOf(t.event) === id))
        const removedIds: string[] = []
        let removed = 0
        for (const { seq, event } of targets) {
          const original = session.deriveEventMessage(event)
          const tokenCount = original === null || original === undefined
            ? 0
            : tokenMeter.estimateMessage(original)
          // 影子定价事件（log-only，不进 surface）——与官方 pruneSession 同协议。
          session.append('compaction/prune', {
            shadowedRange: { start: seq, end: seq },
            shadowedSeqs: [seq],
            shadowedTokenCount: tokenCount,
          })
          // 空 system/message 替换：该节点从模型上下文投影消失；sourceEventSeqs
          // 必须覆盖被影射节点（surface.ts assertSourceEventReferences）。
          // ⚠️ v4 持久化格式要求 system/message 事件必须带正整数 turn/step 与
          // 非空 message.id（assertV4SystemMessageFields）——2026-11-02 之前缺
          // 这三个字段，导致删除后该会话所有新 turn 在落盘编码时秒死。
          const shell = shellTurnStep(session, seq, event)
          session.append('system/message', {
            turn: shell.turn,
            step: shell.step,
            message: { id: randomUUID(), role: 'system', content: [] },
          }, {
            surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
            sourceEventSeqs: [seq],
          })
          const id = messageIdOf(event)
          if (id !== undefined) removedIds.push(id)
          removed += 1
        }
        // 同步清理 dasep_message_meta 对应行（幽灵行治理）：删除成功的消息，其
        // 收藏/标签/投票/摘要/隐藏标记一并清除。幂等；DAO 未初始化 / 单步失败不阻断。
        if (removedIds.length > 0) {
          const metaStore = getMessageMetaStore()
          if (metaStore !== null) {
            await Promise.all(removedIds.map((id) => metaStore.remove(sessionId, id).catch((error: unknown) => {
              // 单条 meta 清理失败不阻断删除（消息本身已从上下文移除），但要留在日志里：
              // 落 error 级 + 调用栈，带 sessionId / messageId 便于事后补清幽灵行。
              logCatch(log(), { ...WHERE, fn: 'apply.handler.clearMeta' }, error, {
                channel: CHANNEL,
                sessionId,
                messageId: id,
              })
            })))
          }
          // P1-1：同步清理长会话消息镜像（dasep_session_message 对应行，幂等；单步失败不阻断）。
          const mainStore = getMainMessageStore()
          if (mainStore !== null) {
            await mainStore.removeByIds(sessionId, removedIds).catch((error: unknown) => {
              logCatch(log(), { ...WHERE, fn: 'apply.handler.clearMainMessage' }, error, {
                channel: CHANNEL,
                sessionId,
                messageIdCount: removedIds.length,
              })
            })
          }
        }
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: true, value: { removed, missing } },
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
