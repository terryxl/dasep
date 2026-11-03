/**
 * dasep-main-memory-distill —— 主程序任务对话「长期记忆自动蒸馏」桥（P1-3 Step 3）。
 *
 * 背景：主程序任务对话的 assistant 回复已镜像进 SQLite（dasep-main-assistant-mirror.ts），
 * FTS 检索已注入 systemPrompt（dasep-main-memory-inject.ts）。本插件在此基础上做
 * **模型蒸馏**：把主程序一轮回复里「跨会话有价值」的持久信息抽出来，写进
 * `~/.dasep/storage/MAIN.md` 的 `## 自动蒸馏` 段——与员工侧 SELF.md/TEAM.md 的
 * 蒸馏段同格式、同算法。
 *
 * 触发（与 assistant-mirror 各自独立监听同一事件，不冲突）：
 *   1) 挂 `agent/assistant-stream`（global:true），按 `${sessionId}:${turn}` 聚合
 *      start/chunk/end（attemptId 反查 turn，同 assistant-mirror 骨架）；
 *   2) end 帧 debounce 500ms 异步触发蒸馏；
 *   3) `agent/disposed` 补偿 flush（end 帧可能不到达）。
 *
 * 主程序会话闸门：`dasep_main_session` 映射行命中才蒸馏（员工会话无此行 → 不蒸馏，
 * 避免与员工侧蒸馏双写）。
 *
 * 开关：复用 `longConversation.memory.enabled`（默认 false，parseLongConversationConfig
 * 读 config.yml 顶层 longConversation）。**enabled=false → 不蒸馏不写盘 = 行为与 Step 3 前
 * 完全一致**；不新增配置键。
 *
 * LLM 通道：优先用员工侧 `getDistillLlm()`（globalThis 注册，由
 * dasep-employee-assembly.ts 在 apply 时注入 generateText）；未注册则跳过（fail-open）。
 *
 * 计费（P1-3 补缺口）：runDistill 成功后复用员工侧 `recordMemoryBilling` 写一条
 * `memory/distill`（detail_json.kind=distill-main）到同库 dasep_audit，自动进员工侧
 * memoryCostMonthly 月度聚合。审计句柄由本插件自己的 db 连接 `createAuditStore` 构建；
 * recordMemoryBilling fire-and-forget，写失败只 warn、绝不影响蒸馏/对话主链路（fail-open）。
 *
 * fail-open：LLM 不可用 / 读 MAIN.md 失败 / 蒸馏异常 / 写盘失败 → 只 warn 不抛，
 * 绝不影响主程序会话主链路。
 */
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  getDefaultLogger,
  logCatch,
  getDbRoot,
  createDefaultLongConversationConfig,
  parseLongConversationConfig,
  type IAppDb,
} from '@dasep-ai/common'
import { createAppDbAt, readDesktopConfigRaw } from '@dasep-ai/storage'
import {
  ensureDigitalEmployeeSchema,
  createSessionMessageStore,
  createAuditStore,
  type SessionMessageStore,
} from '../../dasep-modules/dasep-employee/backend/src/db/index.ts'
import {
  getDistillLlm,
  runDistill,
  DISTILL_SYSTEM,
} from '../../dasep-modules/dasep-employee/backend/src/employee-memory-distill.ts'
import {
  recordMemoryBilling,
  MEMORY_BILLING_ACTIONS,
} from '../../dasep-modules/dasep-employee/backend/src/memory-billing.ts'
import { sessionIdOf } from './dasep-capability.ts'
import {
  DISTILL_HEADING,
  readMainMd,
  extractSection,
  writeDistillNotesAtomic,
  isMainDistillLocked,
} from './main-memory-store.ts'

export const name = 'dasep-main-memory-distill'

const WHERE = { file: 'dasep-desktop/host/dasep-main-memory-distill.ts', fn: 'apply' }
const log = () => getDefaultLogger(name)

/** 回复正文截断上限（与 assistant-mirror 同口径）。 */
const CONTENT_MAX = 8000

/** 主程序侧默认值：长期记忆默认关。 */
const MAIN_DEFAULTS = createDefaultLongConversationConfig({ memory: { enabled: false } })

/** DSH 插件 ctx（与 assistant-mirror 同款最小声明）。 */
interface PluginCtx {
  on?: (event: string, listener: (...args: never[]) => unknown, options?: { global?: boolean }) => () => void
}

/** S25 流帧（与 assistant-mirror 同形状）。 */
interface StreamFrame {
  type?: string
  attemptId?: unknown
  turn?: number
  chunk?: {
    type?: string
    text?: unknown
    block?: { type?: string; text?: unknown }
  }
}

interface ReplyAgg {
  text: string
  timer: ReturnType<typeof setTimeout> | null
  flushed: boolean
}

/** 模块级 DAO 句柄（单例；与 assistant-mirror 各自一条 WAL 连接）。 */
let db: IAppDb | null = null
let messageStore: SessionMessageStore | null = null
/** 审计写入句柄（绑定本插件自己的 db 连接；写同库 dasep_audit，进员工侧 memoryCostMonthly 聚合）。 */
let audit: ReturnType<typeof createAuditStore> | null = null
let openingStores: Promise<boolean> | undefined

/** `${sessionId}:${turn}` 聚合态。 */
const replyAggs = new Map<string, ReplyAgg>()
/** attemptId → turn（chunk/end 帧不带 turn，start 帧登记后反查）。 */
const attemptTurns = new Map<string, number>()

/** 应用业务库路径（与 assistant-mirror 同库：~/.dasep/storage/dasep.db）。 */
function resolveDbPath(): string {
  return join(getDbRoot(), 'dasep.db')
}

/** 惰性打开 dasep.db + ensure + 建 DAO（仅用于查 dasep_main_session 闸门）。 */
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
      // P1-3 计费桥：绑定本连接的审计 DAO（dasep_audit 表已由 ensureDigitalEmployeeSchema 建好）。
      audit = createAuditStore(opened)
      return true
    } catch (err) {
      logCatch(log(), { ...WHERE, fn: 'ensureStores' }, err, { note: '主程序蒸馏库打开失败（蒸馏关闭，主程序行为不变）' })
      db = null
      messageStore = null
      audit = null
      return false
    } finally {
      openingStores = undefined
    }
  })()
  return openingStores
}

/** 该会话是否为「主程序任务对话会话」。 */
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

/** 热读 longConversation.memory.enabled（默认 false = 等价现状）。 */
function readMemoryEnabled(): boolean {
  try {
    const raw = readDesktopConfigRaw()
    const cfg = parseLongConversationConfig(raw.longConversation, MAIN_DEFAULTS)
    return cfg.memory.enabled
  } catch {
    return false
  }
}

// ── MAIN.md 蒸馏段读写（共用 host/main-memory-store.ts，与 employee-state-store.ts 同算法） ──

// ── 蒸馏触发 ──────────────────────────────────────────────────────────────

const SCOPE_LABEL = '主程序任务对话的长期记忆（用户与主程序的跨会话上下文）'

/**
 * flush 一个 turn 的聚合回复：检查开关 → 主程序会话闸门 → 读 MAIN.md → runDistill → 写回。
 * 全链路 best-effort：任何失败只 warn，绝不影响会话主链路。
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
      // ① 开关门控：关 = 不蒸馏不写盘（等价现状）。
      if (!readMemoryEnabled()) return
      // ② 库就绪 + 主程序会话闸门。
      if (!(await ensureStores()) || db === null) return
      if (!(await isMainSession(sessionId))) return
      // ③ LLM 通道：优先员工侧 getDistillLlm（已由 employee-assembly 注册）。
      const llm = getDistillLlm()
      if (llm === null) {
        log().debug(name + ': getDistillLlm 未注册，本次蒸馏跳过（fail-open）')
        return
      }
      // ④ 读 MAIN.md 已有蒸馏笔记。
      const existing = extractSection(readMainMd(), DISTILL_HEADING) ?? ''
      // ⑤ 调 runDistill。
      const content = text.length > CONTENT_MAX ? text.slice(0, CONTENT_MAX) : text
      const notes = await runDistill({
        llm,
        scopeLabel: SCOPE_LABEL,
        existingNotes: existing,
        replyText: content,
      })
      if (notes === null) return
      // ⑥ 写回 MAIN.md（保留其它内容）—— 手动锁定闸门（P1-4 tombstone）：
      //    设置页治理过（删/改/清空）后，锁文件存在 → 跳过整段替换、不写不计费，
      //    人改优先于蒸馏重写；被删条目不复活。锁不存在时行为与重构前逐字节一致。
      if (isMainDistillLocked()) {
        log().info(name + ': MAIN.md 蒸馏段已被手动锁定，跳过整段替换（人改优先，不覆盖治理结果）', {
          where: `${WHERE.file}#flushReply`,
          fields: { sessionId, chars: notes.length },
        })
        return
      }
      writeDistillNotesAtomic(notes)
      // ⑦ P1-3 计费桥：蒸馏 LLM 成本落 dasep_audit（memory/distill；kind=distill-main 区分来源）。
      //    复用员工侧 recordMemoryBilling（fire-and-forget、写失败只 warn），写同库 dasep_audit，
      //    自动进员工侧 memoryCostMonthly 的 `action LIKE 'memory/%'` 月度聚合。
      recordMemoryBilling(audit, {
        action: MEMORY_BILLING_ACTIONS.distill,
        // 对等口径：与员工侧 team-history 摘要同为「无单一员工归属的后台 LLM 成本」→
        // actorKind=employee、employeeId=null、userId=user:local；差异用 detail_json.kind=distill-main 标注。
        actorKind: 'employee',
        employeeId: null,
        userId: 'user:local',
        teamId: null,
        target: sessionId,
        kind: 'distill-main',
        // 估算口径与员工侧 distillOneScope 逐字节一致：system + 回复截 6000 / notes 长度。
        inputChars: DISTILL_SYSTEM.length + Math.min(content.trim().length, 6000),
        outputChars: notes.length,
        note: '主程序任务对话长期记忆蒸馏',
      })
      log().info(name + ': 主程序长期记忆蒸馏已写入 MAIN.md', {
        where: `${WHERE.file}#flushReply`,
        fields: { sessionId, chars: notes.length },
      })
    } catch (err) {
      logCatch(log(), { ...WHERE, fn: 'flushReply' }, err, { sessionId, note: '主程序长期记忆蒸馏失败（fail-open，不影响会话）' })
    }
  })()
}

export function apply(ctx?: PluginCtx): void {
  if (ctx === undefined || typeof ctx.on !== 'function') return
  const on = ctx.on.bind(ctx)

  // ---------- agent/assistant-stream：聚合回复文本 → 蒸馏 ----------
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
        if (typeof turn !== 'number') return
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
            agg.text = ''
            agg.flushed = false
          }
          return
        }
        if (frame.type === 'chunk') {
          const agg = replyAggs.get(key)
          const ch = frame.chunk
          if (agg !== undefined && !agg.flushed && ch !== undefined && ch !== null) {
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
        logCatch(log(), { ...WHERE, fn: 'assistant-stream' }, err, { note: '主程序蒸馏帧处理失败（忽略）' })
      }
    }) as (...args: never[]) => unknown,
    { global: true },
  )

  // ---------- agent/disposed：会话销毁补偿 flush ----------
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
        logCatch(log(), { ...WHERE, fn: 'agent/disposed' }, err, { note: '主程序蒸馏 disposed 补偿失败（忽略）' })
      }
    }) as (...args: never[]) => unknown,
    { global: true },
  )
}
