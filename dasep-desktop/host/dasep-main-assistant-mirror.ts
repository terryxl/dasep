/**
 * dasep-main-assistant-mirror —— 主程序任务对话「assistant 回复」镜像补写桥（P1-3 Step 1）。
 *
 * 背景：P1-1 主程序阶段 2 只把**用户消息**镜像进 SQLite（前端 Chat.tsx#mirrorMainMessage
 * → POST /api/dasep-main-longconv append，role='user'）；assistant 回复此前不入库 →
 * FTS 检索（P1-3 主程序任务对话检索注入）只能召回到用户侧消息，回复侧上下文缺失。
 *
 * 本插件把主程序 assistant 回复补写进同一张镜像表（dasep.db / dasep_session_message，
 * role='assistant'），与员工侧 `employee-assembly.ts` 的 S25d 捕获器同事件同骨架：
 *   1) 挂 `agent/assistant-stream`（global:true，agent 作用域事件，只有插件层 ctx 收得到）；
 *   2) 按 `${sessionId}:${turn}` 聚合 start/chunk/end（attemptId 反查 turn——chunk/end 帧不带
 *      turn，2026-10-31 员工侧根因教训直接复用：start 帧登记 attemptId→turn，chunk/end 反查）；
 *   3) end 帧 debounce 500ms flush（同 turn 多 step 流收齐）；`agent/disposed` 立即 flush
 *      （会话被销毁时 end 帧可能不到达，补偿丢失路径）。
 *
 * 主程序会话闸门（为什么是「只写主程序会话」）：
 *   本监听是全局的，员工会话的 assistant-stream 帧也会进来。员工侧已有自己的回复回写
 *   （sessionMessageStore.append），这里再写就是双写污染镜像表。判定方式 =
 *   `dasep_main_session` 映射表命中：前端 mirrorMainMessage 在每条用户消息受理后必建该行
 *   （INSERT OR IGNORE），员工会话永远不会有该行 → 自然被挡在外面。
 *
 * 纪律（与用户消息镜像一致）：fail-open（写失败只 warn，绝不影响会话主链路）；
 *   同一回复只写一次（flushed 标志 + 每 turn 聚合天然单次）；不改变主程序会话行为。
 */
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { getDefaultLogger, logCatch, getDbRoot, type IAppDb } from '@dasep-ai/common'
import { createAppDbAt } from '@dasep-ai/storage'
import {
  ensureDigitalEmployeeSchema,
  createSessionMessageStore,
  type SessionMessageStore,
} from '../../dasep-modules/dasep-employee/backend/src/db/index.ts'
import { sessionIdOf } from './dasep-capability.ts'

export const name = 'dasep-main-assistant-mirror'

const WHERE = { file: 'dasep-desktop/host/dasep-main-assistant-mirror.ts', fn: 'apply' }
const log = () => getDefaultLogger(name)

/** 回复正文截断上限（与 /api/dasep-main-longconv append 的 CONTENT_MAX=8000 同口径，防异常灌入）。 */
const CONTENT_MAX = 8000

/** DSH 插件 ctx（只声明用到的面；与 dasep-preference-inject 同款最小声明）。 */
interface PluginCtx {
  on?: (event: string, listener: (...args: never[]) => unknown, options?: { global?: boolean }) => () => void
}

/** S25 流帧（与 employee-assembly.ts S25StreamFrame 同形状；窄取需要的字段）。 */
interface StreamFrame {
  type?: string
  attemptId?: unknown
  turn?: number
  step?: number
  index?: number
  chunk?: {
    type?: string
    text?: unknown
    block?: { type?: string; text?: unknown }
  }
  outcome?: { kind?: string }
}

interface ReplyAgg {
  text: string
  timer: ReturnType<typeof setTimeout> | null
  flushed: boolean
}

/** 模块级 DAO 句柄（单例；与 dasep-main-longconv 各自一条 WAL 连接，SQLite 允许多连接）。 */
let db: IAppDb | null = null
let messageStore: SessionMessageStore | null = null
/** 开库 in-flight promise 复用（首次 ensureStores 并发触发只建一次连接）。 */
let openingStores: Promise<boolean> | undefined

/** `${sessionId}:${turn}` 聚合态。 */
const replyAggs = new Map<string, ReplyAgg>()
/** attemptId → turn（chunk/end 帧不带 turn，start 帧登记后反查）。 */
const attemptTurns = new Map<string, number>()

/** 应用业务库路径（与 dasep-main-longconv / 员工模块同库：~/.dasep/storage/dasep.db）。 */
function resolveDbPath(): string {
  return join(getDbRoot(), 'dasep.db')
}

/**
 * 惰性打开 dasep.db + ensure（员工消息表 + FTS + 主程序映射表）+ 建 DAO。
 * 失败回落 false（fail-open：整个 assistant 补写静默关闭，主程序行为不变）。
 * DDL 与 dasep-main-longconv.ts 保持逐字一致（同库幂等建表，谁先到谁建）。
 */
async function ensureStores(): Promise<boolean> {
  if (messageStore !== null && db !== null) return true
  if (openingStores !== undefined) return openingStores
  openingStores = (async () => {
    try {
      const dbPath = resolveDbPath()
      mkdirSync(dirname(dbPath), { recursive: true })
      const opened = createAppDbAt(dbPath)
      await opened.open()
      await ensureDigitalEmployeeSchema(opened)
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
      logCatch(log(), { ...WHERE, fn: 'ensureStores' }, err, { note: '主程序 assistant 镜像库打开失败（补写关闭，主程序行为不变）' })
      db = null
      messageStore = null
      return false
    } finally {
      openingStores = undefined
    }
  })()
  return openingStores
}

/** 该会话是否为「主程序任务对话会话」（dasep_main_session 映射行命中）。库未就绪 → false。 */
async function isMainSession(sessionId: string): Promise<boolean> {
  if (db === null) return false
  try {
    const rows = await db.query<Record<string, unknown>>(
      'SELECT 1 AS hit FROM dasep_main_session WHERE session_id = ?',
      [sessionId],
    )
    return rows.length > 0
  } catch {
    return false
  }
}

/**
 * flush 一个 turn 的聚合回复：补写 role='assistant' 到镜像表。
 * 幂等：agg.flushed 标志保证同 turn 只写一次；写失败只 warn（fail-open）。
 */
function flushReply(key: string, sessionId: string): void {
  const agg = replyAggs.get(key)
  if (agg === undefined || agg.flushed) return
  agg.flushed = true
  if (agg.timer !== null) {
    clearTimeout(agg.timer)
    agg.timer = null
  }
  const text = agg.text.trim()
  if (text === '') return
  void (async () => {
    try {
      if (!(await ensureStores()) || messageStore === null) return
      // 只处理主程序会话：全局监听会把员工会话帧也带进来，映射表闸门挡掉（员工侧已自写）。
      if (!(await isMainSession(sessionId))) return
      const content = text.length > CONTENT_MAX ? `${text.slice(0, CONTENT_MAX)}\n…（回复较长，已截断入库）` : text
      await messageStore.append({ sessionId, role: 'assistant', content })
    } catch (err) {
      logCatch(log(), { ...WHERE, fn: 'flushReply' }, err, { sessionId, note: '主程序 assistant 回复补写失败（fail-open，不影响会话）' })
    }
  })()
}

export function apply(ctx?: PluginCtx): void {
  if (ctx === undefined || typeof ctx.on !== 'function') return
  const on = ctx.on.bind(ctx)

  // ---------- agent/assistant-stream：聚合回复文本 ----------
  on(
    'agent/assistant-stream',
    ((payload: unknown) => {
      try {
        const p = payload as { agent?: object; frame?: StreamFrame } | undefined
        const agent = p?.agent
        const frame = p?.frame
        if (agent === undefined || agent === null || frame === undefined) return
        const sessionId = sessionIdOf(agent)
        if (sessionId === '') return
        const attemptId = typeof frame.attemptId === 'string' ? frame.attemptId : ''
        let turn = typeof frame.turn === 'number' ? frame.turn : attemptId !== '' ? attemptTurns.get(attemptId) : undefined
        if (typeof turn !== 'number') return // start 必先到；chunk/end 无映射直接丢（与员工侧同纪律）
        const key = `${sessionId}:${turn}`
        if (frame.type === 'start') {
          if (attemptId !== '') {
            if (attemptTurns.size > 500) attemptTurns.clear()
            attemptTurns.set(attemptId, turn)
          }
          const agg = replyAggs.get(key)
          if (agg === undefined) {
            replyAggs.set(key, { text: '', timer: null, flushed: false })
          } else if (agg.flushed) {
            // 已 flush 的 turn 再次出现（罕见重放）：视为新一轮，清空重聚。
            agg.text = ''
            agg.flushed = false
          }
          return
        }
        if (frame.type === 'chunk') {
          const agg = replyAggs.get(key)
          const ch = frame.chunk
          if (agg !== undefined && !agg.flushed && ch !== undefined && ch !== null) {
            // 可见回复正文：① 流式 text-delta 累加；② block-end 一次性给完整 text 块兜底
            // （部分适配器不发 text-delta）。两者不会同时出现，故不重复。
            if (ch.type === 'text-delta' && typeof ch.text === 'string' && ch.text !== '') {
              agg.text += ch.text
            } else if (
              ch.type === 'block-end' &&
              ch.block?.type === 'text' &&
              typeof ch.block.text === 'string' &&
              ch.block.text !== '' &&
              agg.text === ''
            ) {
              agg.text = ch.block.text
            }
          }
          return
        }
        if (frame.type === 'end') {
          if (attemptId !== '') attemptTurns.delete(attemptId)
          const agg = replyAggs.get(key)
          if (agg !== undefined) {
            if (agg.timer !== null) clearTimeout(agg.timer)
            agg.timer = setTimeout(() => flushReply(key, sessionId), 500)
          }
        }
      } catch (err) {
        // 捕获器绝不抛：不影响装配链。
        logCatch(log(), { ...WHERE, fn: 'assistant-stream' }, err, { note: '主程序 assistant 镜像帧处理失败（忽略）' })
      }
    }) as (...args: never[]) => unknown,
    { global: true },
  )

  // ---------- agent/disposed：会话销毁补偿 flush（end 帧可能不到达） ----------
  on(
    'agent/disposed',
    ((payload: unknown) => {
      try {
        const p = payload as { agent?: object } | undefined
        const agent = p?.agent
        if (agent === undefined || agent === null) return
        const sessionId = sessionIdOf(agent)
        if (sessionId === '') return
        for (const key of [...replyAggs.keys()]) {
          if (!key.startsWith(`${sessionId}:`)) continue
          const agg = replyAggs.get(key)
          if (agg === undefined || agg.flushed) continue
          flushReply(key, sessionId)
        }
      } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'agent/disposed' }, err, { note: '主程序 assistant 镜像 disposed 补偿失败（忽略）' })
      }
    }) as (...args: never[]) => unknown,
    { global: true },
  )
}
