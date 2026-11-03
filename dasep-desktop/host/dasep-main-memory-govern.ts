/**
 * dasep-main-memory-govern —— 主程序「记忆管理」设置页的 MAIN.md 蒸馏段治理桥（P1-4）。
 *
 * 背景：蒸馏插件 dasep-main-memory-distill 会把主程序跨会话有价值的信息整段写进
 * `~/.dasep/storage/MAIN.md` 的 `## 自动蒸馏` 段。用户需要在设置里看到、改、删这些
 * 条目，且**人改优先于蒸馏重写**（tombstone）：治理操作后置手动锁，蒸馏写段遇锁
 * 跳过整段替换（见 main-memory-store.ts / 蒸馏插件 flushReply ⑥ 闸门）。
 *
 * 通道：`/api/dasep-main-memory-govern/*`（信封风格，与 dasep-config / dasep-meta /
 * dasep-main-longconv 同款）；方法：
 *   list       → 读 MAIN.md 蒸馏段条目（带来源标注【蒸馏/手动】）+ 锁定状态 + 文件路径；
 *   add        {text}                   人新增一条 → 追加到段尾 + 置手动锁；
 *   edit       {index, text}            改一条 → 写回 + 置手动锁；
 *   remove     {index}                  删一条 → 写回 + 置手动锁（删空则整段清空）；
 *   clear                             清空整个蒸馏段 → 置手动锁；
 *   lockStatus                        查锁定状态（不读 MAIN.md 段）；
 *   unlock                            解锁（删锁文件；此后蒸馏可正常整段替换）。
 *
 * 边界纪律（硬约束）：
 *   - 只读写 ~/.dasep/storage/MAIN.md 与其相邻锁文件；**不碰会话消息、不碰员工域
 *     SELF/TEAM 文件**；
 *   - 删 MAIN 记忆不影响主程序聊天历史（消息镜像在 SQLite，本桥不开库）；
 *   - 不新增配置键、不改默认关蒸馏行为（锁不存在时蒸馏照旧）。
 */
import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import {
  mainMdPath,
  readMainMd,
  parseDistillEntries,
  appendDistillEntry,
  normalizeEntryText,
  writeDistillNotesAtomic,
  clearDistillSection,
  readLock,
  markLocked,
  unlockMainDistill,
  type MainDistillLock,
} from './main-memory-store.ts'

export const name = 'dasep-main-memory-govern'

/** cordis inject 依赖：借 webServer 挂前缀路由 + connection 的鉴权裁决（与 dasep-config 同款）。 */
export const inject = ['webServer', 'connection']

/** 独立 prefix 的 channel。 */
const CHANNEL = 'dasep-main-memory-govern'

/** 请求体上限（治理请求都很小；防异常灌入）。 */
const MAX_BODY = 64 * 1024

/** 单条条目正文上限（LLM 蒸馏条目通常几十字；人工放宽到 2000）。 */
const TEXT_MAX = 2000

const WHERE = { file: 'dasep-desktop/host/dasep-main-memory-govern.ts', fn: 'apply' }
const log = () => getDefaultLogger(name)

/** 列表条目视图（来源标注：distill=自动蒸馏写入；manual=被人手动编辑过）。 */
interface MainMemoryEntryView {
  index: number
  text: string
  source: 'distill' | 'manual'
}

/** list / edit / remove / clear 共用返回（治理后前端直接刷新，不再二次拉取）。 */
interface MainMemoryListResult {
  path: string
  exists: boolean
  entries: MainMemoryEntryView[]
  lock: MainDistillLock
}

/** 读 MAIN.md 蒸馏段 → 条目视图（按当前锁的 manual 集合标注来源）。 */
function buildListResult(): MainMemoryListResult {
  const md = readMainMd()
  const entries = parseDistillEntries(md)
  const lock = readLock()
  return {
    path: mainMdPath(),
    exists: existsSync(mainMdPath()),
    entries: entries.map((text, index) => ({
      index,
      text,
      source: lock.manual.includes(text) ? 'manual' : 'distill',
    })),
    lock,
  }
}

/** 把条目列表整体写回蒸馏段（保留 MAIN.md 其它段）。 */
function writeEntries(entries: string[]): void {
  writeDistillNotesAtomic(entries.map((e) => `- ${e}`).join('\n'))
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

/**
 * 装配：挂 `/api/dasep-main-memory-govern` 前缀路由（信封风格；与 dasep-config 同款鉴权）。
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
      try {
        // 读：MAIN 记忆列表（条目 + 来源标注 + 路径 + 锁定状态）。
        if (key === 'list') {
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: buildListResult() } })
          return
        }
        // 新增一条人手写的记忆：追加到蒸馏段末尾 + 置手动锁（此后蒸馏不再整段替换）。
        if (key === 'add') {
          const text = envelope.args.text
          const norm = typeof text === 'string' ? normalizeEntryText(text) : ''
          if (norm === '' || norm.length > TEXT_MAX) {
            fail('INVALID_TEXT', `条目正文必须为非空字符串且不超过 ${TEXT_MAX} 字`)
            return
          }
          const entries = appendDistillEntry(norm)
          // 人写的条目进【手动】集合（来源标注用）；同文本去重，避免重复点击堆重复项。
          const manual = readLock().manual.concat(norm).filter((t, i, arr) => arr.indexOf(t) === i)
          markLocked('add', manual)
          log().info(name + ': 已手动新增 MAIN 记忆条目并置锁定', {
            where: { ...WHERE, fn: 'handler.add' },
            fields: { chars: norm.length, total: entries.length },
          })
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: buildListResult() } })
          return
        }
        // 改一条：写回整段 + 置手动锁（新文本进【手动】集合，旧文本出集合）。
        if (key === 'edit') {
          const index = envelope.args.index
          const text = envelope.args.text
          const entries = parseDistillEntries(readMainMd())
          if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= entries.length) {
            fail('INVALID_INDEX', 'index 越界（条目列表已变化，请刷新后重试）')
            return
          }
          if (typeof text !== 'string' || text.trim() === '' || text.trim().length > TEXT_MAX) {
            fail('INVALID_TEXT', `条目正文必须为非空字符串且不超过 ${TEXT_MAX} 字`)
            return
          }
          const oldText = entries[index]!
          const nextText = normalizeEntryText(text)
          if (nextText === '') {
            fail('INVALID_TEXT', '条目正文不能只有空白')
            return
          }
          entries[index] = nextText
          writeEntries(entries)
          const manual = readLock().manual.filter((t) => t !== oldText).concat(nextText)
          markLocked('edit', manual)
          log().info(name + ': 已手动编辑 MAIN 蒸馏条目并置锁定', {
            where: { ...WHERE, fn: 'handler.edit' },
            fields: { index, oldChars: oldText.length, newChars: nextText.length },
          })
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: buildListResult() } })
          return
        }
        // 删一条：写回整段 + 置手动锁；删空则整段清空（manual 集合同步剔除）。
        if (key === 'remove') {
          const index = envelope.args.index
          const entries = parseDistillEntries(readMainMd())
          if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= entries.length) {
            fail('INVALID_INDEX', 'index 越界（条目列表已变化，请刷新后重试）')
            return
          }
          const removed = entries[index]!
          entries.splice(index, 1)
          const manual = readLock().manual.filter((t) => t !== removed)
          if (entries.length === 0) {
            clearDistillSection()
            markLocked('clear', [])
          } else {
            writeEntries(entries)
            markLocked('remove', manual)
          }
          log().info(name + ': 已手动删除 MAIN 蒸馏条目并置锁定', {
            where: { ...WHERE, fn: 'handler.remove' },
            fields: { index, removedChars: removed.length, remaining: entries.length },
          })
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: buildListResult() } })
          return
        }
        // 清空整个蒸馏段：置手动锁（manual 集合清空）。
        if (key === 'clear') {
          clearDistillSection()
          markLocked('clear', [])
          log().info(name + ': 已清空 MAIN 蒸馏段并置锁定', { where: { ...WHERE, fn: 'handler.clear' }, fields: {} })
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: buildListResult() } })
          return
        }
        // 锁定状态查询（不读 MAIN.md 段）。
        if (key === 'lockStatus') {
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: readLock() } })
          return
        }
        // 解锁：删锁文件；此后蒸馏可正常整段替换。
        if (key === 'unlock') {
          unlockMainDistill()
          log().info(name + ': MAIN 蒸馏段已解锁', { where: { ...WHERE, fn: 'handler.unlock' }, fields: {} })
          respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: readLock() } })
          return
        }
        fail('UNKNOWN_METHOD', `未知方法：${CHANNEL}/${key}`)
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        logCatch(log(), { ...WHERE, fn: `apply.handler.${key}` }, error, { channel: CHANNEL, key })
        respond(s, {
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: false, error: { code: 'DASEP_MAIN_MEMORY_GOVERN_ERROR', message: message.slice(0, 800), details: {} } },
        })
      }
    },
  }), 'dasep-main-memory-govern: /api/dasep-main-memory-govern/* MAIN 蒸馏段治理')
}
