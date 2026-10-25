/**
 * dasep-preference-collector —— DSH 进程偏好自动收集（方案A：每 N 条用户消息 → LLM 提取稳定偏好）。
 *
 * 背景：原收集器挂在 dasep-input-gate（host 进程）的 `agent/pre-step` 上，而真实 agent 流程
 * 跑在 DSH 进程——host 侧事件从不触发，收集从未运行（与偏好注入修复前同病根）。本插件是
 * DSH 侧的真实装配点：
 *   1) 挂 DSH 官方 `agent/pre-step`（载荷 `{ agent, messages: UserMessage[], turn, step, signal }`，
 *      vendor packages/core/scope/src/scoped-events.generated.ts），从 `payload.messages` 取用户消息入队；
 *   2) 达到阈值（默认 5 条）→ 异步提取（不阻塞当前模型 step）：
 *      模型 = `ctx.agentDefaultModel.currentSelection()`（DSH 默认模型，settings 驱动），
 *      调用 = `ctx.llm.stream()`（DSH 官方 LLM 服务，走路由/重试/凭证正规链路）；
 *   3) 提取结果逐行 `ctx.dasepPreference.add`（trim + 去重 + 原子落盘，PREFERENCE.md 与设置页同文件）。
 *
 * 开关（热读 config.yml，设置页「我的偏好」即时生效，不重启）：
 *   - `preferenceEnabled=false`（启用 / 禁用）→ 不触发提取（总开关）
 *   - `preferenceInjectPrompt=false`（自动收集）→ 不触发提取
 * 与注入桥（dasep-preference-inject）职责划分一致：注入只受 `preferenceEnabled` 控制；
 * 「自动收集」只管提取。
 *
 * 游标：`~/.dasep/storage/preference-collector.json`（审计信息）；增量语义由内存队列承担——
 * 提取结束清空队列，重启后从新消息重新积累，不重提旧消息。
 *
 * 挂载点：dasep-frontend.patch.yml（DSH overlay）。失败容忍：依赖判空 / 提取失败记日志，不阻断 DSH 启动。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDbRoot, getDefaultLogger } from '@dasep-ai/common'
import { readDesktopSwitches } from './dasep-preference-shared.ts'

const NAME = 'dasep-preference-collector'
/** cordis 插件 id，须与 dasep-frontend.patch.yml 中该项 id 一致。 */
export const name = NAME
const log = () => getDefaultLogger(NAME)

/** 多少条用户消息触发一次提取（默认 5；无插件 yml 配置，代码默认）。 */
const COLLECT_EVERY = 5
/** 待提队列内存上限，超出截断最旧（防长会话膨胀）。 */
const COLLECT_QUEUE_MAX = 20
/** 提取采样温度（低 = 稳定）。 */
const COLLECT_TEMPERATURE = 0.2
/** 提取请求超时 ms。 */
const COLLECT_TIMEOUT_MS = 20_000

/** 提取用系统提示词（稳定偏好 vs 一次性任务指令的边界）。 */
const EXTRACT_SYSTEM_PROMPT =
    '你是用户偏好提炼器。从下面的用户消息中，提取用户稳定的、跨任务可复用的偏好（沟通风格、' +
    '回复格式、工作习惯、领域背景、语言习惯等）。规则：每行一条，用简洁的祈使句；' +
    '排除一次性任务指令、与单条消息绑定的临时要求、重复或含糊内容；' +
    '若无可提取的内容，输出空。不要输出任何解释或前缀。'

/** 插件 apply 收到的 cordis 上下文（只声明用到的面）。 */
interface PluginContext {
  get?: (name: string, strict?: boolean) => unknown
  on?: (event: string, listener: (...args: unknown[]) => unknown) => () => void
}

/** 待提队列（内存游标：收集后清空 = 已处理）。 */
const pendingQueue: string[] = []
/** 自上次收集以来累计的用户消息数（触发阈值用；队列截断不减计数）。 */
let pendingCount = 0
/** 是否正在提取（防并发叠提取）。 */
let collecting = false
/** 累计提取次数（游标持久化用）。 */
let totalCollected = 0

/** 游标文件（getDbRoot()/preference-collector.json）。 */
function cursorPath(): string {
  return join(getDbRoot(), 'preference-collector.json')
}

/** 读取持久化游标（失败忽略——只是审计信息，不影响正确性）。 */
function readCursor(): void {
  try {
    const p = cursorPath()
    if (!existsSync(p)) return
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as { totalCollected?: number }
    if (typeof parsed.totalCollected === 'number') totalCollected = parsed.totalCollected
  } catch {
    /* 游标读坏不阻断收集 */
  }
}

/** 持久化游标（记录最近一次收集：时间 / 本次条数 / 累计次数）。 */
function writeCursor(collected: number): void {
  try {
    const p = cursorPath()
    mkdirSync(p.slice(0, Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'))), { recursive: true })
    writeFileSync(
      p,
      JSON.stringify({
        lastCollectedAt: new Date().toISOString(),
        lastCollectedCount: collected,
        totalCollected: totalCollected + 1,
      }),
      'utf8',
    )
  } catch {
    /* 游标写失败不影响主流程 */
  }
}

/**
 * 从 `agent/pre-step` 载荷提取用户消息文本。
 * 载荷形状对齐 DSH 官方事件：`{ agent, messages: UserMessage[], turn, step, signal }`；
 * `UserMessage.content` 兼容 string 与多模态块数组（取 text 块）。宽容解析，取不到返回空数组。
 */
function extractUserTexts(payload: unknown): string[] {
  const messages = (payload as { messages?: unknown })?.messages
  if (!Array.isArray(messages)) return []
  const out: string[] = []
  for (const msg of messages) {
    const content = (msg as { content?: unknown })?.content
    if (typeof content === 'string') {
      const t = content.trim()
      if (t !== '') out.push(t)
      continue
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        const text = (block as { type?: string; text?: string })?.text
        if (typeof text === 'string' && text.trim() !== '') out.push(text.trim())
      }
    }
  }
  return out
}

/**
 * 解析模型输出为偏好行：去掉行首 `-` `*` `1.` 等列表前缀，trim，过滤空行。
 * 与 PREFERENCE.md 的行语义（每行一条）对齐，交给 PreferenceStore.add 时自带去重。
 */
export function parseExtractedLines(content: string): string[] {
  const lines: string[] = []
  for (const raw of content.split(/\r?\n/)) {
    const t = raw.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim()
    if (t !== '') lines.push(t)
  }
  return lines
}

/** 执行一次收集：LLM 提取 → 逐条写入偏好 → 记游标 → 清队列。 */
async function collect(
  ctx: PluginContext,
  llm: { stream: (options: object) => AsyncIterable<unknown> },
  selection: { provider: string; model: string },
  preference: { add: (line: string) => Promise<unknown> },
): Promise<void> {
  const messages = pendingQueue.slice()
  try {
    const chunks: string[] = []
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      system: EXTRACT_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: messages.map((m, i) => `[消息${i + 1}] ${m}`).join('\n') }],
      temperature: COLLECT_TEMPERATURE,
      maxTokens: 400,
      signal: AbortSignal.timeout(COLLECT_TIMEOUT_MS),
    })) {
      const c = chunk as { type?: string; text?: string }
      if (c?.type === 'text-delta' && typeof c.text === 'string') chunks.push(c.text)
    }
    const content = chunks.join('')
    const lines = parseExtractedLines(content)
    let written = 0
    for (const line of lines) {
      try {
        await preference.add(line)
        written += 1
      } catch (err) {
        // 超限或写盘失败：停在这一条，不让一条坏数据阻断后续积累（队列已清，下轮重新积累）。
        log().warn(NAME + ': 写入偏好失败，中断本次追加', {
          where: NAME + '#collect',
          fields: { line, error: (err as Error)?.message ?? String(err) },
        })
        break
      }
    }
    writeCursor(written)
    log().info(NAME + ': 提取完成（输入 ' + messages.length + ' 条消息，新增 ' + written + ' 条偏好）', {
      where: NAME + '#collect',
      fields: { messages: messages.length, written, totalCollected: totalCollected + 1 },
    })
  } catch (err) {
    log().warn(NAME + ': 提取失败（本次跳过，下轮继续积累）', {
      where: NAME + '#collect',
      fields: { error: (err as Error)?.message ?? String(err) },
    })
  } finally {
    pendingQueue.length = 0 // 提取结束即清空：增量游标
    pendingCount = 0
  }
}

/**
 * 触发时动态获取依赖（llm / agentDefaultModel / dasepPreference）。
 * 依赖延迟到事件触发而非 apply 时获取：插件 apply 顺序无保证（本插件可能先于
 * dasep-preference-inject 装配、甚至先于 DSH 核心服务注册），apply 时判空会误报
 * 「不可用」并永久放弃；事件触发时核心服务与偏好存储均已就绪，天然免疫时序问题。
 */
function resolveDeps(
  get: (name: string, strict?: boolean) => unknown,
  owner: unknown,
): { llm: { stream: (options: object) => AsyncIterable<unknown> }; selection: { provider: string; model: string }; preference: { add: (line: string) => Promise<unknown> } } | undefined {
  try {
    const foundLlm = get.call(owner, 'llm')
    if (!foundLlm || typeof (foundLlm as { stream?: unknown }).stream !== 'function') return undefined
    const foundModel = get.call(owner, 'agentDefaultModel')
    const cur = typeof (foundModel as { currentSelection?: unknown })?.currentSelection === 'function'
      ? (foundModel as { currentSelection: () => unknown }).currentSelection.call(foundModel)
      : undefined
    const p = (cur as { provider?: unknown })?.provider
    const m = (cur as { model?: unknown })?.model
    if (typeof p !== 'string' || p === '' || typeof m !== 'string' || m === '') return undefined
    const foundPreference = get.call(owner, 'dasepPreference')
    if (!foundPreference || typeof (foundPreference as { add?: unknown }).add !== 'function') return undefined
    return {
      llm: foundLlm as { stream: (options: object) => AsyncIterable<unknown> },
      selection: { provider: p, model: m },
      preference: foundPreference as { add: (line: string) => Promise<unknown> },
    }
  } catch {
    return undefined
  }
}

export function apply(ctx?: PluginContext): void {
  if (ctx === undefined) return
  const self = ctx as unknown as PluginContext
  const get = self.get
  const on = self.on
  if (typeof get !== 'function' || typeof on !== 'function') {
    log().warn(NAME + ': ctx.get/on 不可用，跳过偏好自动收集（不影响 DSH 其他能力）')
    return
  }

  readCursor()

  // 挂 DSH 真实 agent/pre-step：用户消息入队，达到阈值异步提取。
  const dispose = on.call(ctx, 'agent/pre-step', async (...args: unknown[]) => {
    const payload = args[0]
    const next = (args[1] ?? (async () => undefined)) as () => Promise<unknown>
    const texts = extractUserTexts(payload)
    if (texts.length === 0) return next()

    // 热读开关（即时生效）：总开关或自动收集任一关闭 → 只积累不触发（开关回来继续）。
    const sw = readDesktopSwitches()
    const enabled = sw.enabled ?? false
    const injectPrompt = sw.injectPrompt ?? false
    const active = enabled && injectPrompt

    for (const t of texts) {
      pendingQueue.push(t)
      pendingCount += 1
    }
    if (pendingQueue.length > COLLECT_QUEUE_MAX) pendingQueue.splice(0, pendingQueue.length - COLLECT_QUEUE_MAX)

    // 触发阈值看累计计数（截断只减内容、不减计数），避免「队列上限 < 阈值」永不触发。
    if (active && pendingCount >= COLLECT_EVERY && !collecting) {
      // 依赖延迟到触发时取：apply 早于依赖装配也 OK；仍缺则本轮跳过（日志 debug），下轮继续。
      const deps = resolveDeps(get, ctx)
      if (!deps) {
        log().debug(NAME + ': 提取依赖未就绪（本轮跳过，下轮继续积累）')
        return next()
      }
      collecting = true
      void collect(ctx, deps.llm, deps.selection, deps.preference).finally(() => {
        collecting = false
      })
    }
    return next()
  })

  log().info(NAME + ': 已装配（DSH agent/pre-step，每 ' + COLLECT_EVERY + ' 条用户消息触发提取；依赖延迟到触发时解析，开关热读即时生效）')
  if (typeof dispose === 'function') return void dispose
}
