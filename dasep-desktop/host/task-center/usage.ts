/**
 * task-center/usage —— T9-lite「token 用量计量」（**可见指标**；不是账单，也不是硬闸）。
 *
 * ★ 为什么形态是「用量」而不是「预算」（docs/dasep/concurrency-and-tasks.zh.md §4.5）：
 *   DASEP **不提供模型**，模型由用户自带（智谱 / 通义 / 硅基流动 / 火山方舟 / Ollama /
 *   LM Studio / vLLM，见 `src/services/modelProfile.ts` 的 DEFAULT_PROTOCOL 说明）。
 *   ⇒ **单价不可知**：本地 Ollama 免费、订阅制不算增量、按量计费各网关各不同。
 *   ⇒ vendor 侧**全仓无货币定价**（`packages/llm/token-meter` 里的 "pricing" 是
 *     **请求压力 / 表层 token 定价**，服务的是上下文压缩，不是账单；全仓搜
 *     `usd|per million|价格表` 为空）。
 *   ⇒ 做「按钱的日预算」只能让用户手填单价 —— 门槛高、易错，而且**用户自己就是付款人**，
 *     DASEP 替他管钱包既不准也没立场。
 *   所以只做 **token 数**的按日累计 + 可见指标。阈值（`dailyTokenThreshold`）**仅用于提示**
 *   —— 超了只翻一个 `exceeded` 标志给前端，**不拦任何任务、不中断在飞回合**。
 *
 * ★ 数据源：`ctx.on('session/event')` 广播的 `assistant/message` 事件里的 `data.usage`
 *   （DSH 的 TokenUsage：inputTokens / outputTokens / totalTokens / …）——
 *   这是**供应商上报的精确值**（不是启发式估算）。与前端 `chatProjection.usageOf` 同一份数据，
 *   区别是**这里在 host 侧收全部会话**（含没被打开过的后台会话）；前端只在渲染某会话时才看得到
 *   它的 usage（`ExecutionBlock` 页脚那行「输入 N tok · 输出 M tok」）。
 *   这也正是本模块必须落在 host 而不是前端 store 的原因：任务中心要监控的**恰恰是后台会话**。
 *
 * ★ 刻意不做的事：
 *   ① **不回溯**桥启用前的历史。会话日志是**多帧 zstd**（`session.v4.jsonl.zstd`，
 *      `zstdDecompressSync` 只解得出第一帧 = session header），逐帧遍历脆弱；且
 *      `ctx.sessions.list()` 只含「本进程 attach 过的活会话」，同样不全。
 *      **宁可少算启动前的量，也不做不可靠的补数** —— 落盘已经保证「桥跑过之后的累计不丢」。
 *   ② **不按钱**（见上）。
 *   ③ **不硬闸**（见上）。
 *   ④ **不订阅工具的 token** —— 工具的 token 消耗同样经模型回合产生，已经包含在
 *      `assistant/message.usage` 里，重复计会翻倍。
 *
 * ★ 幂等：键 = `<sessionId>#<seq>`（seq 是**持久事件序号**，单调唯一）。
 *   重复投递 / 越域重复监听 / 重放都不会重复计数。
 *
 * 落盘（与 gate/heartbeat/projection 同款：`<dasep home>/`，仅结构性变化才写）：
 *   - `dasep-token-usage.json`  ← **数据**：`{ v, days: { 'YYYY-MM-DD': DayUsage } }`，保留 31 天
 *   - `dasep-task-usage.json`   ← **配置**：`{ v, dailyTokenThreshold }`，**手改即生效**（mtime 热加载）
 *   两份分开的理由：数据文件是程序高频写的，若与配置同文件，手改的阈值会被下一次写盘覆盖。
 */

import { readFile, stat } from 'node:fs/promises'
import { getDefaultLogger, logCatch, errText } from '@dasep-ai/common'
import { taskCenterFilePath, writeTextFile } from './paths.ts'

/** 数据文件版本（结构不兼容时 +1，读侧按版本丢弃旧数据）。 */
const USAGE_VERSION = 1

/** 配置文件的版本（与数据文件各自独立演进）。 */
const USAGE_CONFIG_VERSION = 1

/** 按日保留窗口：超过这么多天的桶在写盘前被剪掉（防文件无限增长）。 */
const USAGE_RETAIN_DAYS = 31

/** 写盘合并窗口：`assistant/message` 可能每秒好几条，逐条落盘没必要。 */
const PERSIST_DEBOUNCE_MS = 1000

/** 阈值合法上限（手写配置防呆）。0 = 未设阈值。 */
const THRESHOLD_MAX = 1_000_000_000_000

const log = () => getDefaultLogger('dasep-task-usage')

const WHERE = { file: 'dasep-desktop/host/task-center/usage.ts' }

/** 用量数据文件：`<dasep home>/dasep-token-usage.json`（home 口径见 paths.ts）。 */
function usagePath(): string {
  return taskCenterFilePath('dasep-token-usage.json')
}

/** 用量配置文件：`<dasep home>/dasep-task-usage.json`（手改即生效）。 */
function usageConfigPath(): string {
  return taskCenterFilePath('dasep-task-usage.json')
}

/**
 * 事件时间 → **本地日**字符串（`YYYY-MM-DD`）。
 *
 * 为什么不用 UTC：面板说的是「今日」，用户看的是自己的日历。跨时区/跨夏令时的边界
 * 就按本机时区算 —— 这与 `<dasep home>` 下其他按日产物（日志目录 `logs/<日期>`）同口径。
 */
function localDateOf(at: number): string {
  const d = new Date(at)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 一个会话当日的用量。
 *
 * 2026-11-26 从裸数字升级成对象：原来 `bySession` 只记 total，于是「按会话拆输入/输出」
 * 根本无解（唯一的补丁是「某日只有一条会话时才把日级 input/output 归给它」，多会话的日子
 * 就只能显示 0 —— 用户实报「审计里输入输出 token 都是 0」就是这个）。
 */
interface DaySessionUsage {
  total: number
  input: number
  output: number
}

/** 老账本里 `bySession` 的值是裸数字（只有 total）—— 读侧必须继续认它。 */
type BySessionValue = number | DaySessionUsage

/** 一天的用量聚合。 */
interface DayUsage {
  /** 未缓存输入 token 合计（供应商口径的 inputTokens）。 */
  input: number
  output: number
  /** 合计（供应商给 totalTokens 时用它的和；缺失时回落 input + output）。 */
  total: number
  /** sessionId → 当日用量（新版本是对象，老账本是裸 total 数字）。 */
  bySession: Record<string, BySessionValue>
  /** 已计入的幂等键（`<sessionId>#<seq>`）。 */
  seen: string[]
}

interface UsageFile {
  v: number
  days: Record<string, DayUsage>
}

interface UsageConfigFile {
  v: number
  /** 日 token 阈值；0 = 未设（面板不显示占比条）。**只是提示线，不是闸门。** */
  dailyTokenThreshold: number
}

/** 前端消费的视图（并进 `dasep-task/list` 的响应，不另开端点 —— 一拍拿全）。 */
export interface UsageStatusView {
  /** 本地日（YYYY-MM-DD）。 */
  date: string
  input: number
  output: number
  total: number
  /** 按会话分解（total 降序）。input/output 为 0 表示「老账本没记分项」，不是真的没用量。 */
  bySession: readonly { sessionId: string; total: number; input: number; output: number }[]
  /** 日阈值（token 数）；0 = 未设。 */
  threshold: number
  /** `total >= threshold` 且阈值已设。**仅提示**，不影响任何任务。 */
  exceeded: boolean
  /** 订阅是否已挂上（false = 计量降级，面板显示「用量不可用」而不是 0）。 */
  available: boolean
  generatedAt: number
}

/** `assistant/message` 的一次用量（全部字段可缺；全缺即不计）。 */
export interface UsageSample {
  input: number
  output: number
  total: number
}

/* ── 会话 / 事件的结构化窄化（不 import vendor 类型，与 dasep-session-delete 同纪律） ── */

/** 会话 id：`session.id` 与 `session.header.id` 两种形态都见得到（acp 用后者，history 用前者）。 */
function sessionIdOf(session: unknown): string {
  const s = session as { id?: unknown; header?: { id?: unknown } } | null | undefined
  const direct = s?.id
  if (typeof direct === 'string' && direct.length > 0) return direct
  const nested = s?.header?.id
  if (typeof nested === 'string' && nested.length > 0) return nested
  return 'unknown'
}

/** 事件里能取到的字段（`type` / `seq` / `time` / `data.usage`）。 */
function sampleOf(event: unknown): { seq: number; at: number; usage: UsageSample } | null {
  if (event === null || typeof event !== 'object') return null
  const ev = event as { type?: unknown; seq?: unknown; time?: unknown; data?: unknown }
  if (ev.type !== 'assistant/message') return null
  const seq = typeof ev.seq === 'number' ? ev.seq : undefined
  if (seq === undefined) return null
  const data = ev.data as { usage?: unknown } | null | undefined
  const raw = data?.usage
  if (raw === null || typeof raw !== 'object') return null
  const u = raw as { inputTokens?: unknown; outputTokens?: unknown; totalTokens?: unknown }
  const input = typeof u.inputTokens === 'number' ? u.inputTokens : 0
  const output = typeof u.outputTokens === 'number' ? u.outputTokens : 0
  const declared = typeof u.totalTokens === 'number' ? u.totalTokens : undefined
  const total = declared ?? input + output
  // 三项全 0：供应商没报（或该 provider 不报）→ 不记账，免得把「0」写成一条无意义的条目。
  if (input === 0 && output === 0 && total === 0) return null
  return { seq, at: typeof ev.time === 'number' ? ev.time : Date.now(), usage: { input, output, total } }
}

/* ── 计量器 ── */

/**
 * 按日累计 token 用量的账本（内存 + 落盘）。
 *
 * 生命周期：桥 `apply()` 里 new 一个，注入订阅；`status()` 被 list 请求调用（每 3s 一拍）。
 * 所有方法幂等、可并发调用（写盘串行化）。
 */
export class UsageMeter {
  private file: UsageFile = { v: USAGE_VERSION, days: {} }
  /** 每日期 → 幂等键集合（惰性从 `file.days[date].seen` 构建，避免每次 record 扫数组）。 */
  private seenByDay = new Map<string, Set<string>>()
  private loaded = false
  private available = false
  /** 配置文件的 mtime（热加载判据）。 */
  private configMtime = 0
  private threshold = 0
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private persistChain: Promise<void> = Promise.resolve()

  /** 订阅挂上后调用（`available` 供前端区分「0」与「拿不到」）。 */
  markAvailable(): void {
    this.available = true
  }

  /** 订阅挂不上时调用（降级：面板显示「用量不可用」，不是错误）。 */
  markUnavailable(): void {
    this.available = false
  }

  /** 读盘（幂等，只做一次；文件缺失/损坏都按空账本重建，不抛）。 */
  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    const path = usagePath()
    try {
      const raw = await readFile(path, 'utf8')
      const parsed = JSON.parse(raw) as Partial<UsageFile>
      if (parsed !== null && typeof parsed === 'object' && parsed.v === USAGE_VERSION && typeof parsed.days === 'object' && parsed.days !== null) {
        this.file = { v: USAGE_VERSION, days: parsed.days as Record<string, DayUsage> }
        log().info('用量账本已载入', {
          where: `${WHERE.file}#ensureLoaded`,
          fields: { path, days: Object.keys(this.file.days).length },
        })
      } else {
        log().info('用量文件版本不符 / 结构非法，按空账本重建', {
          where: `${WHERE.file}#ensureLoaded`,
          fields: { path, version: (parsed as { v?: unknown })?.v },
        })
      }
    } catch (error: unknown) {
      // ENOENT = 首次运行（正常）；其余也**不阻断** —— 计量是可见指标，坏了不该拖垮任务中心。
      const code = (error as { code?: unknown })?.code
      if (code !== 'ENOENT') {
        logCatch(log(), { ...WHERE, fn: 'ensureLoaded' }, error, { path })
      }
    }
    await this.refreshConfig()
  }

  /** 阈值配置热加载（mtime 变才重读；每拍 status 都会来看一眼，开销是一次 stat）。 */
  async refreshConfig(): Promise<void> {
    const path = usageConfigPath()
    try {
      const info = await stat(path)
      const mtime = info.mtimeMs
      if (mtime === this.configMtime) return
      const raw = await readFile(path, 'utf8')
      const parsed = JSON.parse(raw) as Partial<UsageConfigFile>
      const next = typeof parsed?.dailyTokenThreshold === 'number' ? parsed.dailyTokenThreshold : 0
      // 手写配置防呆：负数/超界一律夹回合法域（不能让荒唐值把提示线打成恒亮或恒灭）。
      this.threshold = Math.min(Math.max(Math.floor(next), 0), THRESHOLD_MAX)
      this.configMtime = mtime
      log().info('用量阈值配置已刷新', {
        where: `${WHERE.file}#refreshConfig`,
        fields: { path, threshold: this.threshold },
      })
    } catch (error: unknown) {
      const code = (error as { code?: unknown })?.code
      // 无配置文件 = 未设阈值（默认 0），是正常状态，不刷日志。
      if (code === 'ENOENT') {
        this.threshold = 0
        return
      }
      logCatch(log(), { ...WHERE, fn: 'refreshConfig' }, error, { path })
    }
  }

  /**
   * 记一笔用量（幂等）。
   *
   * @param sessionId - 归因会话（面板按会话分解用；取不到就归 `unknown`）。
   * @param seq - 该 `assistant/message` 的**持久事件序号**（幂等键的一半）。
   * @param at - 事件时间（epoch ms）→ 决定落在哪个本地日桶。
   * @param usage - 供应商上报的 token 数。
   */
  async record(sessionId: string, seq: number, at: number, usage: UsageSample): Promise<void> {
    await this.ensureLoaded()
    const date = localDateOf(at)
    const key = `${sessionId}#${seq}`
    let seen = this.seenByDay.get(date)
    if (seen === undefined) {
      seen = new Set(this.file.days[date]?.seen ?? [])
      this.seenByDay.set(date, seen)
    }
    if (seen.has(key)) return
    seen.add(key)
    const day = this.file.days[date] ?? {
      input: 0,
      output: 0,
      total: 0,
      bySession: {},
      seen: [],
    }
    this.file.days[date] = day
    day.input += usage.input
    day.output += usage.output
    day.total += usage.total
    // 会话维度同时记分项（2026-11-26）：审计页要按任务/会话展示输入/输出，只记 total 是不够的。
    // 老账本里这一格是裸数字（只有 total），升级时按「分项未知」读成 0，后续累加自然补齐。
    const prev = day.bySession[sessionId]
    const prevTotal = typeof prev === 'number' ? prev : typeof prev === 'object' && prev !== null ? prev.total : 0
    const prevInput = typeof prev === 'object' && prev !== null ? prev.input : 0
    const prevOutput = typeof prev === 'object' && prev !== null ? prev.output : 0
    day.bySession[sessionId] = {
      total: prevTotal + usage.total,
      input: prevInput + usage.input,
      output: prevOutput + usage.output,
    }
    day.seen.push(key)
    this.prune()
    this.schedulePersist()
  }

  /** 剪掉超出保留窗口的日桶（顺带清内存里的幂等集合）。 */
  private prune(): void {
    const dates = Object.keys(this.file.days)
    if (dates.length <= USAGE_RETAIN_DAYS) return
    // 日期串是 YYYY-MM-DD ⇒ 字典序即时间序，排序后砍掉最老的那批。
    dates.sort()
    const drop = dates.slice(0, dates.length - USAGE_RETAIN_DAYS)
    for (const date of drop) {
      delete this.file.days[date]
      this.seenByDay.delete(date)
    }
    log().info('用量账本超出保留窗口，已剪掉最早的日桶', {
      where: `${WHERE.file}#prune`,
      fields: { retainDays: USAGE_RETAIN_DAYS, dropped: drop },
    })
  }

  /** 合并写盘（debounce）：`assistant/message` 高峰每秒好几条，逐条落盘没意义。 */
  private schedulePersist(): void {
    if (this.persistTimer !== null) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persistChain = this.persistChain.then(() => this.persistNow()).catch(() => undefined)
    }, PERSIST_DEBOUNCE_MS)
  }

  private async persistNow(): Promise<void> {
    const path = usagePath()
    try {
      await writeTextFile(path, JSON.stringify(this.file, null, 2))
    } catch (error: unknown) {
      // 写盘失败只告警：内存账本仍然正确，下一笔会再试。
      logCatch(log(), { ...WHERE, fn: 'persistNow' }, error, { path })
    }
  }

  /**
   * 立即把合并窗口内的改动刷下去（面板关闭 / 进程退出前可调）。
   *
   * ★ 先 `ensureLoaded()`：**必须先读盘再写盘** —— 否则在「还没加载过」的实例上调 flush
   *   会把内存里的空账本写下去，**覆盖掉磁盘上已有的累计**（冒烟测出过）。
   */
  async flush(): Promise<void> {
    await this.ensureLoaded()
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    await this.persistChain
    await this.persistNow()
  }

  /** 当日用量视图（list 请求每拍调一次）。 */
  async status(): Promise<UsageStatusView> {
    await this.ensureLoaded()
    await this.refreshConfig()
    const now = Date.now()
    const date = localDateOf(now)
    const day = this.file.days[date]
    const bySession = Object.entries(day?.bySession ?? {})
      .map(([sessionId, v]) => {
        // 兼容老账本（裸 total）：分项读不到就给 0，不伪造。
        if (typeof v === 'number') return { sessionId, total: v, input: 0, output: 0 }
        return { sessionId, total: v.total, input: v.input, output: v.output }
      })
      .sort((a, b) => b.total - a.total)
    const total = day?.total ?? 0
    return {
      date,
      input: day?.input ?? 0,
      output: day?.output ?? 0,
      total,
      bySession,
      threshold: this.threshold,
      exceeded: this.threshold > 0 && total >= this.threshold,
      available: this.available,
      generatedAt: now,
    }
  }
}

/* ── 订阅接线 ── */

/** cordis ctx 的用量面（结构化断言：只取 `on`，cordis 必带、无需 inject）。 */
interface UsageHostLike {
  on?(event: string, listener: (session: unknown, event: unknown) => void, options?: { global?: boolean }): unknown
}

/**
 * 把计量器接到 DSH 的会话事件广播上。
 *
 * `session/event` 是 DSH 对**所有**会话事件的无差别广播（vendor 侧现成消费者：
 * `packages/acp/acp/src/index.ts`、`packages/api/session-controller/src/history.ts`）。
 * `{ global: true }` 是跨隔离域监听的开关（history.ts 用的就是它）—— 带上更稳，
 * 万一重复投递也不会重复计数（幂等键 `sessionId#seq`）。
 *
 * @returns 是否挂上（false = 计量降级，不抛错 —— 缺了它任务中心其余能力照常）。
 */
export function attachUsageSubscription(ctx: unknown, meter: UsageMeter): boolean {
  const c = ctx as UsageHostLike
  if (typeof c.on !== 'function') {
    log().warn('ctx 无 on 方法，token 用量计量降级（订阅未挂）', { where: `${WHERE.file}#attachUsageSubscription` })
    return false
  }
  try {
    c.on(
      'session/event',
      (session: unknown, event: unknown): void => {
        const sample = sampleOf(event)
        if (sample === null) return
        // 记账是异步且可能写盘；这里**不 await**（事件广播是热路径，不能拖住模型回合），
        // 失败由 record 内部兜底（写盘失败只告警，账本在内存里仍然正确）。
        void meter.record(sessionIdOf(session), sample.seq, sample.at, sample.usage).catch((error: unknown) => {
          logCatch(log(), { ...WHERE, fn: 'attachUsageSubscription.record' }, error, {})
        })
      },
      { global: true },
    )
    meter.markAvailable()
    log().info('token 用量计量已挂上（订阅 session/event 的 assistant/message）', {
      where: `${WHERE.file}#attachUsageSubscription`,
    })
    return true
  } catch (error: unknown) {
    logCatch(log(), { ...WHERE, fn: 'attachUsageSubscription' }, error, {})
    return false
  }
}
