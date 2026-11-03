/**
 * dasep-main-memory-inject —— 主程序任务对话「检索记忆段」systemPrompt 注入桥（P1-3 Step 1）。
 *
 * 背景：P1-3 Step 1 主程序侧最后一块 —— 主程序任务对话消息已双写进 SQLite
 * （用户消息：Chat.tsx#mirrorMainMessage；assistant 回复：host/dasep-main-assistant-mirror.ts），
 * 且员工侧 FTS 检索器已支持 scope.level='main'（JOIN dasep_main_session）。
 * 本插件把该检索结果作为一段 systemPrompt 注入主程序每轮会话装配。
 *
 * 骨架照 dasep-preference-inject.ts：
 *   1) cordis `ctx.get('systemPrompt')` 取 DSH 官方系统提示词注册服务（取不到递增重试）；
 *   2) 注册 `dasep:main-memory` 段：`text` 是每次装配现取的同步函数。
 *
 * ★ 同步 text 回调里不能跑异步 FTS（vendor SystemPrompt.assemble 对 text 函数不 await）
 *   → 采用「pre-step 预热缓存 + 同步回调读缓存」模式：
 *   - `agent/pre-step`（waterfall，每 step 一次）：按当前会话最新用户提问异步跑一次
 *     buildRetrievalSection，结果按 sessionId 进缓存（30s TTL，in-flight 去重）；
 *   - section text 回调：从 AssembleContext 反解 agent → sessionId，同步读缓存返回。
 *   首步缓存未暖 → 返回空串（fail-open，该步不注入；下一步起命中缓存）。
 *
 * 开关纪律（硬约束）：读 config.yml 顶层 `longConversation.memory.retrieval.enabled`
 *   （主程序独立配置，默认 false）。**关 = text 回调恒返回空串 = 不注入任何段，
 *   系统行为与 P1-3 Step 1 前完全一致**。库未就绪 / 检索异常 / 非主程序会话 → 同样不注入。
 *
 * 段上限：与 dasep:preference 同口径 1375 字符（buildRetrievalSection 内部已按
 *   charBudget 截断，这里再按插件段上限兜一刀，防配置把预算调大后撑爆段）。
 */
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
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
  createLongConvFtsRetriever,
  type LongConvFtsRetriever,
} from '../../dasep-modules/dasep-employee/backend/src/db/index.ts'
import { sessionIdOf, agentOfAssembleContext } from './dasep-capability.ts'

const NAME = 'dasep-main-memory-inject'
export const name = NAME
const WHERE = { file: 'dasep-desktop/host/dasep-main-memory-inject.ts', fn: 'apply' }
const log = () => getDefaultLogger(NAME)

/** 注入段名 / 排序位（紧随 dasep:preference=100 之后）/ 段截断上限。 */
const SECTION_NAME = 'dasep:main-memory'
const SECTION_ORDER = 101
const DEFAULT_MAX_CHARS = 1375

/** 主程序侧默认值：长期记忆默认关（与 longConversationSettingsStore.ts 同口径）。 */
const MAIN_DEFAULTS = createDefaultLongConversationConfig({ memory: { enabled: false } })

/** 预热缓存 TTL（ms）：一轮对话通常几秒内多 step；30s 平衡新鲜度与重复检索开销。 */
const CACHE_TTL_MS = 30_000
/** 取不到用户提问时的兜底 query（按员工侧 `团队/员工历史对话` 同款静态主题词口径）。 */
const FALLBACK_QUERY = '主程序任务对话的历史讨论与决策'

/** 插件 apply 收到的 cordis 上下文（照 preference-inject 最小声明）。 */
interface PluginContext {
  get?: (name: string, strict?: boolean) => unknown
  provide?: (name: string, value: unknown) => unknown
  on?: (event: string, listener: (...args: never[]) => unknown, options?: { global?: boolean }) => () => void
}

/** DSH 官方 systemPrompt.section 的入参面（照 vendor dsh-system-prompt PromptSection）。 */
interface SystemPromptService {
  section?: (section: {
    name: string
    order: number
    text: string | ((context: unknown) => string)
    interpolate?: boolean
    complete?: boolean
  }) => () => void
}

/** 预热缓存条目。 */
interface CacheEntry {
  text: string
  at: number
}

/** 模块级 DAO 句柄（单例；与 dasep-main-longconv / assistant-mirror 各自一条 WAL 连接）。 */
let db: IAppDb | null = null
let retriever: LongConvFtsRetriever | null = null
let openingStores: Promise<boolean> | undefined

/** sessionId → 预热段文本；sessionId → in-flight 预热 promise（去重并发 prewarm）。 */
const sectionCache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<void>>()

/** 开库失败 / 未就绪时递增重试延迟（照 preference-inject：4 次约 4.9s 覆盖装配窗口）。 */
const RETRY_DELAYS = [300, 700, 1400, 2500]
let retryCount = 0
let registered = false

/** 应用业务库路径（同库：~/.dasep/storage/dasep.db）。 */
function resolveDbPath(): string {
  return join(getDbRoot(), 'dasep.db')
}

/** 惰性开库 + ensure + 建 FTS 检索器。失败回落 false（fail-open：检索注入静默关闭）。 */
async function ensureStores(): Promise<boolean> {
  if (retriever !== null && db !== null) return true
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
      retriever = createLongConvFtsRetriever(opened)
      return true
    } catch (err) {
      logCatch(log(), { ...WHERE, fn: 'ensureStores' }, err, { note: '主程序检索记忆库打开失败（注入关闭，主程序行为不变）' })
      db = null
      retriever = null
      return false
    } finally {
      openingStores = undefined
    }
  })()
  return openingStores
}

/** 该会话是否为「主程序任务对话会话」（dasep_main_session 映射行命中；员工会话无此行）。 */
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
 * 热读 config.yml 顶层 `longConversation.memory.retrieval.*`（与设置页同一份文件）。
 * 读不出 / 键缺失 → 逐字段清洗回落默认（默认 enabled=false = 等价现状）。绝不抛错。
 */
function readRetrieval(): { enabled: boolean; topK: number; charBudget: number } {
  try {
    const raw = readDesktopConfigRaw()
    const cfg = parseLongConversationConfig(raw.longConversation, MAIN_DEFAULTS)
    return {
      enabled: cfg.memory.retrieval.enabled,
      topK: cfg.memory.retrieval.topK,
      charBudget: cfg.memory.retrieval.charBudget,
    }
  } catch {
    return { enabled: false, topK: 5, charBudget: 1200 }
  }
}

/** 从 pre-step messages 里取最新一条用户文本（与 dasep-auto-tool-profile#lastUserText 同形状）。 */
function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown }
    if (m?.role !== 'user') continue
    const c = m.content
    if (typeof c === 'string') return c.trim()
    if (Array.isArray(c)) {
      return c
        .filter(
          (b) => b != null && typeof b === 'object' &&
            (b as { type?: unknown }).type === 'text' &&
            typeof (b as { text?: unknown }).text === 'string',
        )
        .map((b) => (b as { text: string }).text)
        .join('')
        .trim()
    }
    return ''
  }
  return ''
}

/** 段文本兜底截断（照 dasep:preference 的段上限口径）。 */
function clampToMaxChars(text: string): string {
  if (text.length <= DEFAULT_MAX_CHARS) return text
  return `${text.slice(0, DEFAULT_MAX_CHARS)}\n…（检索记忆较长，已截断）`
}

/**
 * 预热某会话的检索记忆段（fire-and-forget；异常只 warn，绝不阻断 pre-step 链路）。
 * 关 / 非主程序会话 / 库未就绪 → 直接返回（不注入 = 等价现状）。
 */
function prewarm(sessionId: string, query: string): void {
  if (sessionId === '') return
  const cfg = readRetrieval()
  if (!cfg.enabled) return
  const pending = inflight.get(sessionId)
  if (pending !== undefined) return
  const task = (async () => {
    try {
      if (!(await ensureStores()) || retriever === null) return
      if (!(await isMainSession(sessionId))) return
      const q = query !== '' ? query : FALLBACK_QUERY
      const section = await retriever.buildRetrievalSection(
        q,
        { level: 'main' },
        cfg.topK,
        cfg.charBudget,
      )
      sectionCache.set(sessionId, {
        text: section === null ? '' : clampToMaxChars(section.text),
        at: Date.now(),
      })
      if (sectionCache.size > 500) {
        // 缓存上限保护：超容量清最旧（纯兜底，主程序会话量级远达不到）。
        const oldest = [...sectionCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (oldest !== undefined) sectionCache.delete(oldest[0])
      }
    } catch (err) {
      logCatch(log(), { ...WHERE, fn: 'prewarm' }, err, { sessionId, note: '主程序检索记忆段预热失败（fail-open，本轮不注入）' })
    } finally {
      inflight.delete(sessionId)
    }
  })()
  inflight.set(sessionId, task)
}

/**
 * section text 同步回调：读预热缓存。
 * 关 / 会话反解失败 / 缓存未暖（首步）→ 空串（DSH 渲染时空段自动消失）。
 */
function sectionText(context: unknown): string {
  try {
    const cfg = readRetrieval()
    if (!cfg.enabled) return ''
    const agent = agentOfAssembleContext(context)
    const sessionId = agent === undefined ? '' : sessionIdOf(agent)
    if (sessionId === '') return ''
    const hit = sectionCache.get(sessionId)
    if (hit === undefined) return ''
    if (Date.now() - hit.at > CACHE_TTL_MS) return '' // 过期不注入（prewarm 正在异步刷新）
    return hit.text
  } catch {
    return ''
  }
}

/** 注册 systemPrompt 段；失败返回 undefined（由调用方决定放弃或重试）。 */
function tryAttachSystemPrompt(ctx: PluginContext): (() => void) | undefined {
  let systemPrompt: SystemPromptService | undefined
  try {
    const found = ctx.get?.call(ctx, 'systemPrompt')
    if (found && typeof (found as { section?: unknown }).section === 'function') {
      systemPrompt = found as SystemPromptService
    }
  } catch {
    systemPrompt = undefined
  }
  if (!systemPrompt) {
    log().warn(NAME + ': 未取到 DSH 官方 systemPrompt 服务，检索记忆注入不可用（不影响 DSH 其他能力）')
    return undefined
  }
  try {
    const dispose = systemPrompt.section!({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      text: (context: unknown) => sectionText(context),
    })
    registered = true
    log().info(NAME + ': 已装配 dasep:main-memory 注入段（DSH 官方 systemPrompt），retrieval 开关热读即时生效')
    return typeof dispose === 'function' ? dispose : undefined
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'tryAttachSystemPrompt' }, error, { note: '注入段注册失败，检索记忆不可用' })
    return undefined
  }
}

/** 取不到 systemPrompt 时递增延迟重试（与 preference-inject 同策略）。 */
function scheduleRetry(ctx: PluginContext): void {
  const delay = RETRY_DELAYS[retryCount]
  if (delay === undefined) {
    log().warn(NAME + ': 多次重试仍未取到 DSH 官方 systemPrompt 服务，放弃本次启动注入（重启后自动重试）')
    return
  }
  retryCount += 1
  setTimeout(() => {
    if (registered) return
    const dispose = tryAttachSystemPrompt(ctx)
    if (dispose) {
      log().info(NAME + ': 重试成功——已装配 dasep:main-memory 注入段')
    } else {
      scheduleRetry(ctx)
    }
  }, delay)
}

export function apply(ctx?: PluginContext): void {
  if (ctx === undefined) return
  const self = ctx as PluginContext

  // ① 注册 systemPrompt 段（取不到服务 → 递增重试）。
  const dispose = tryAttachSystemPrompt(self)
  if (dispose) return void dispose
  scheduleRetry(self)

  // ② agent/pre-step：异步预热当前会话的检索记忆段缓存（waterfall，必须放行 next）。
  if (typeof self.on === 'function') {
    const on = self.on.bind(self)
    on(
      'agent/pre-step',
      ((payload: unknown, next?: () => Promise<unknown>) => {
        void (async () => {
          try {
            const p = payload as { agent?: object; messages?: unknown } | undefined
            const agent = p?.agent
            if (agent === undefined || agent === null) return
            const sessionId = sessionIdOf(agent)
            prewarm(sessionId, lastUserText(p?.messages))
          } catch (err) {
            logCatch(log(), { ...WHERE, fn: 'agent/pre-step' }, err, { note: '主程序检索记忆预热触发失败（忽略）' })
          }
        })()
        return typeof next === 'function' ? next() : undefined
      }) as (...args: never[]) => unknown,
    )

    // ③ agent/disposed：会话销毁时清掉该会话的预热缓存（防缓存无限增长）。
    on(
      'agent/disposed',
      ((payload: unknown) => {
        try {
          const p = payload as { agent?: object } | undefined
          const sessionId = p?.agent === undefined ? '' : sessionIdOf(p.agent)
          if (sessionId !== '') {
            sectionCache.delete(sessionId)
            inflight.delete(sessionId)
          }
        } catch {
          // 清理失败无影响。
        }
      }) as (...args: never[]) => unknown,
      { global: true },
    )
  }
}
