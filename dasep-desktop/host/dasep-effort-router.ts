/**
 * dasep-effort-router —— 推理档位的 host 侧路由（cordis 插件，薄壳）。
 *
 * ## 它解决什么
 * 产品口径：**默认按模型**——每个模型在 config `reasoningEffortByModel` 里独立声明自己的档位
 * 策略：`auto`（按用户输入自动选低/中/高档）或具体档位（手动）；没写的模型用目录
 * `defaultEffort`（不干预）。内核（DSH）原生没有自动选 effort 的能力
 * （`docs/dasep/auto-reasoning-effort.zh.md` §一），我们挂两个官方水瀑实现：
 *   - `agent/pre-step`（payload 含 agent + messages，每个 step 一次）：取本轮用户文本与
 *     当前模型路由（`agent.options.provider/model`），按 agent 存进模块级 Map
 *     （按 turn 覆盖、消费后清理，避免串轮）；
 *   - `agent/request`（每次请求前的水瀑）：`await next()` 拿到 LlmCallConfig，
 *     按该 agent 的模型路由查 `reasoningEffortByModel`：
 *       - 值 `auto` → `pickEffort(text)` 判定 → 保守夹取 → 改写 `resolved.reasoningEffort`；
 *       - 值 = 具体档位 → 直接改写为该档位（模型不支持时 vendor 补丁去 effort 正常调用）；
 *       - 没写 / 空 → 放行 DSH 的值（目录 defaultEffort）。
 *
 * ⚠️ **没有全局 mode**（2026-10-17 从 `reasoningEffortMode: auto|manual` 改为 per-model）：
 * 全局开关会让「给模型 A 设 auto → 所有模型都被自动覆盖」；每个模型自己的档位策略互不干扰。
 *
 * ## 与 dasep-auto-tool-profile 的边界（⚠️ 两个独立开关，别混）
 * - auto-tool-profile 读 config 的 `mode`（**工具档** auto/manual），决定 light/strong 工具集；
 * - 本插件读 config 的 `reasoningEffortByModel`（**推理档 per-model**），只改每请求的 effort。
 *   两条轴解耦（文档 §八.1「与工具档的关系 = 现状解耦」）。
 *
 * ## agent/request 的挂载位置（为什么 per-agent）
 * `agent/request` 的 waterfall payload 只有 `{ turn, step, signal }` —— **没有 agent 字段**
 * （vendor `core/agent-loop/src/agent.ts:559-562`），而文本/模型 Map 是 per-agent 的。
 * 官方可抄写法是挂在 **agent scope 的 ctx** 上（`model-selection.ts` 的 `agentCtx.on('agent/request')`）。
 * 做法：pre-step 里拿到 agent 对象后**惰性**在其 `ctx` 上挂一次 listener（闭包直接绑定该
 * agent，多会话并发零串扰）；`agent.ctx.on` 不可用的退化路径才走 root ctx 全局 listener
 * （payload 无 agent → 用最近一次 pre-step 的文本+模型，有并发串扰风险，首次命中 warn 提示）。
 *
 * ## 当前模型路由怎么拿（per-model 干预的前提）
 * `Agent` 实例暴露 `public readonly options: AgentOptions`，含 `provider` / `model`
 * （vendor agent.ts:125/541）——pre-step 的 `agent` 对象就是 Agent 实例（`agent.ctx` 已验证
 * 可用），故从中取 `agent.options.provider/model` 存 per-agent；request 时用它拼模型 key
 * （`provider:model`，与 config `reasoningEffortByModel` 的 key 同格式）。取不到 → 放行 + warn。
 *
 * ## 夹取（文档 §4.4）
 * host 侧拿不到「该模型支持的档位清单」（§五.2 前置），auto 判定结果做保守夹取：
 * `max → high`（激进档回落普适档，宁可不省也不能打挂请求）；`low / high` 原样下发。
 * vendor 的 effort 降级补丁（`scripts/patch-pi-ai-effort.mjs`）保证：即使模型不支持下发档位，
 * 也只是「去 effort 正常调用」，请求不会整轮失败 —— 故 low 可以保留（省成本核心）。
 * 手动档值同样受该补丁保护（模型不支持时去 effort，不炸）。
 *
 * ## 装配
 * 由 `scripts/dev-all.js` 的 `DASEP_HOST_PLUGINS` 挂进 profile（cordis.patch.yml，insert 块），
 * 改动后跑 `node scripts/dev-all.js --ensure-dsh-env` 即热重载 —— 与 dasep-auto-tool-profile /
 * dasep-approval 同款。不 import 任何 @deepseek-ai 运行时包；listener 最小结构化断言。
 */

import { getDefaultLogger } from '@dasep-ai/common'
import { pickEffort, type AutoEffort } from '../src/lib/reasoning-effort.ts'
import { readConfigFile, resolveConfigPath } from './dasep-config-file.ts'

export const name = 'dasep-effort-router'

/** 日志定位（LogWhere 同款）。 */
const WHERE = { file: 'dasep-desktop/host/dasep-effort-router.ts', fn: 'apply' }

/** 进程级默认 logger（⚠️ 惰性取用：顶层解析会缓存住 console 兜底，同 dasep-approval）。 */
const log = () => getDefaultLogger('dasep-effort-router')

/** 进程内配置路径（与 dasep-config / dasep-auto-tool-profile 同文件）。 */
let configPath = ''

/** 策略读取缓存（每 250ms 最多落盘读一次，避免高频 step 反复同步读小文件）。 */
let cachedByModel: { map: Record<string, string>; at: number } = { map: {}, at: 0 }

/**
 * 读当前 per-model 推理档策略表：config `reasoningEffortByModel`
 * （key = `provider:model`，值 = `auto` | 具体档位；缺省用目录 defaultEffort）。
 */
function currentByModel(): Record<string, string> {
  const now = Date.now()
  if (now - cachedByModel.at < 250) return cachedByModel.map
  try {
    const cfg = readConfigFile(configPath)
    const raw = cfg.reasoningEffortByModel
    cachedByModel = {
      map:
        raw !== null && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, string>)
          : {},
      at: now,
    }
  } catch {
    cachedByModel = { map: {}, at: now }
  }
  return cachedByModel.map
}

/**
 * 保守夹取：判定结果 → 实际下发的 effort。
 * `max → high`（host 拿不到模型支持清单，激进档回落普适档——文档 §4.4 口径）；
 * `low / high` 原样（vendor 补丁保证不支持时不失败，low 是 Auto 省成本的核心，保留）。
 */
export const CLAMP: Record<AutoEffort, string> = { low: 'low', high: 'high', max: 'high' }

/** 模型路由 key（`provider:model`，与 config reasoningEffortByModel 同格式）。 */
function modelKey(provider: unknown, model: unknown): string {
  if (typeof provider !== 'string' || provider === '') return ''
  if (typeof model !== 'string' || model === '') return ''
  return `${provider}:${model}`
}

/**
 * 从 messages 取最后一条 user 文本（与 dasep-auto-tool-profile#lastUserText 同款：
 * 兼容 content 为字符串 / 数组两种形态，从后往前找第一条 user）。
 */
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
          (b) =>
            b != null &&
            typeof b === 'object' &&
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

/** per-agent 的状态（按 turn 覆盖）。 */
interface EffortState {
  lastTurn: number | undefined
  userText: string
  /** 该 agent 当前模型路由 key（provider:model）；拿不到 = '' → 不干预。 */
  modelKey: string
}

/** cordis 装配入口。ctx 具备 on / effect；pre-step 需能从 root 收到（auto-tool-profile 实证可收）。 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    on(
      event: string,
      listener: (payload: unknown, next?: () => Promise<unknown>) => unknown,
      options?: { prepend?: boolean },
    ): () => void
  }
  configPath = resolveConfigPath()

  const states = new Map<object, EffortState>()
  /** 已在该 agent 的 ctx 上挂过 request listener（防重复挂）。 */
  const attached = new Set<object>()
  /** 退化路径用的最近文本 / 模型（仅当 agent.ctx.on 不可用；首见 warn 提示并发风险）。 */
  let fallbackText = ''
  let fallbackModelKey = ''
  let fallbackWarned = false

  /** pre-step payload 形状的一次性 info 日志（确认 turn 序号来源；文档 §五.1 前置验证）。 */
  let turnShapeLogged = false
  /** agent/request payload 形状的一次性 info 日志（确认有无 agent 字段，验证走哪条路径）。 */
  let requestShapeLogged = false
  /** agent.options 形状的一次性 info 日志（确认当前模型路由可拿；per-model 干预的前提）。 */
  let optionsShapeLogged = false

  /** 挂 per-agent 的 agent/request listener（官方写法 agentCtx.on('agent/request')）。 */
  const attachRequestListener = (agent: object): void => {
    if (attached.has(agent)) return
    const actx = (agent as { ctx?: unknown }).ctx
    const canOn = actx !== null && typeof actx === 'object' && typeof (actx as { on?: unknown }).on === 'function'
    if (!canOn) {
      if (!fallbackWarned) {
        fallbackWarned = true
        log().warn('agent.ctx.on 不可用：agent/request 走 root 兜底（最近文本+模型），多会话并发可能串档', {
          where: 'dasep-effort-router/attachRequestListener',
        })
      }
      return
    }
    attached.add(agent)
    ;(actx as { on(event: string, listener: (payload: unknown, next?: () => Promise<unknown>) => unknown): void }).on(
      'agent/request',
      async (payload: unknown, next?: () => Promise<unknown>) => {
        const resolved = await (typeof next === 'function' ? next() : Promise.resolve(undefined))
        try {
          const st = states.get(agent)
          if (st === undefined || st.modelKey === '' || st.userText === '') return resolved
          const byModel = currentByModel()
          const entry = byModel[st.modelKey]
          // 模型没在表里 / 空值 → 放行 DSH 的值（目录 defaultEffort），不干预。
          if (entry === undefined || entry === '') return resolved
          if (!requestShapeLogged) {
            requestShapeLogged = true
            log().info('agent/request payload 形状核对（per-agent 路径）', {
              where: 'dasep-effort-router/agent-request',
              fields: { payloadKeys: Object.keys((payload ?? {}) as object) },
            })
          }
          if (entry === 'auto') {
            // auto：按用户文本自动判定
            const judged = pickEffort({ text: st.userText })
            const nextEffort = CLAMP[judged.effort]
            log().info('auto effort：已按用户输入改写本次请求的 reasoningEffort', {
              where: 'dasep-effort-router/agent-request',
              fields: {
                modelKey: st.modelKey,
                effort: nextEffort,
                judged: judged.effort,
                reason: judged.reason,
                textLen: st.userText.length,
              },
            })
            return { ...(resolved as object), reasoningEffort: nextEffort }
          }
          // 手动档：直接改写为该档位（模型不支持时 vendor 补丁去 effort 正常调用，不炸）
          log().info('manual effort：按模型档位表改写本次请求的 reasoningEffort', {
            where: 'dasep-effort-router/agent-request',
            fields: { modelKey: st.modelKey, effort: entry, textLen: st.userText.length },
          })
          return { ...(resolved as object), reasoningEffort: entry }
        } catch (err) {
          log().warn('effort 改写失败（放行 DSH 原值，不影响请求）', {
            where: 'dasep-effort-router/agent-request',
            fields: { error: String(err) },
          })
          return resolved
        }
      },
    )
  }

  /** agent/pre-step：存文本 + 当前模型路由（按 turn 覆盖）+ 惰性挂 per-agent request listener。 */
  c.on(
    'agent/pre-step',
    (async (payload: unknown, next?: () => Promise<unknown>) => {
      try {
        const agent = (payload as { agent?: object } | undefined)?.agent
        if (agent === undefined || agent === null) return typeof next === 'function' ? next() : undefined

        // 当前模型路由：agent.options.provider/model（Agent 实例 public 字段）
        const opts = (agent as { options?: { provider?: unknown; model?: unknown } }).options
        const mk = modelKey(opts?.provider, opts?.model)
        if (!optionsShapeLogged) {
          optionsShapeLogged = true
          log().info('agent.options 形状核对（当前模型路由可拿性）', {
            where: 'dasep-effort-router/agent-pre-step',
            fields: {
              hasOptions: opts !== null && typeof opts === 'object',
              providerType: typeof opts?.provider,
              modelType: typeof opts?.model,
              modelKey: mk,
              agentKeys: Object.keys(agent as object).slice(0, 20),
            },
          })
        }
        attachRequestListener(agent)

        // 轮次边界：两层兼容读取 turn（顶层 / position.turn，同 auto-tool-profile 的遗留确认项）；
        // 首次打 info 记录实际形状。
        const rawPayload = payload as { turn?: unknown; position?: { turn?: unknown } }
        const turnNum =
          typeof rawPayload.turn === 'number'
            ? rawPayload.turn
            : typeof rawPayload.position?.turn === 'number'
              ? rawPayload.position.turn
              : undefined
        if (!turnShapeLogged) {
          turnShapeLogged = true
          log().info('pre-step payload 形状核对（effort-router）', {
            where: 'dasep-effort-router/agent-pre-step',
            fields: {
              topLevelTurn: rawPayload.turn,
              positionTurn: rawPayload.position?.turn,
              payloadKeys: Object.keys(payload as object),
            },
          })
        }
        const text = lastUserText((payload as { messages?: unknown } | undefined)?.messages)
        const st = states.get(agent) ?? { lastTurn: undefined, userText: '', modelKey: '' }
        // turn 可取 → 仅新轮覆盖；turn 取不到 → 每步覆盖（保守：以最新文本为准，多轮长会话不锁死）。
        if (typeof turnNum !== 'number' || st.lastTurn !== turnNum) {
          st.lastTurn = typeof turnNum === 'number' ? turnNum : undefined
          st.userText = text
        }
        // 模型路由：每次 pre-step 都刷新（切换模型后下一次 pre-step 即用新路由）
        st.modelKey = mk
        states.set(agent, st)
        fallbackText = text
        fallbackModelKey = mk
        return typeof next === 'function' ? next() : undefined
      } catch (err) {
        log().warn('effort pre-step 失败（放行 DSH 原值）', {
          where: 'dasep-effort-router/agent-pre-step',
          fields: { error: String(err) },
        })
        return typeof next === 'function' ? next() : undefined
      }
    }) as never,
    { prepend: true },
  )

  /** 退化路径：agent.ctx.on 不可用时，root ctx 挂全局 listener（payload 无 agent → 最近文本+模型）。 */
  c.on(
    'agent/request',
    (async (payload: unknown, next?: () => Promise<unknown>) => {
      const resolved = await (typeof next === 'function' ? next() : Promise.resolve(undefined))
      try {
        const agent = (payload as { agent?: unknown } | undefined)?.agent
        if (agent !== undefined && agent !== null) return resolved // 有 agent → per-agent 路径已处理
        if (fallbackModelKey === '' || fallbackText === '') return resolved
        const byModel = currentByModel()
        const entry = byModel[fallbackModelKey]
        if (entry === undefined || entry === '') return resolved
        if (entry === 'auto') {
          const judged = pickEffort({ text: fallbackText })
          log().info('auto effort（root 兜底路径）：按最近用户文本改写本次请求', {
            where: 'dasep-effort-router/agent-request-fallback',
            fields: { modelKey: fallbackModelKey, effort: CLAMP[judged.effort], judged: judged.effort, reason: judged.reason },
          })
          return { ...(resolved as object), reasoningEffort: CLAMP[judged.effort] }
        }
        log().info('manual effort（root 兜底路径）：按模型档位表改写本次请求', {
          where: 'dasep-effort-router/agent-request-fallback',
          fields: { modelKey: fallbackModelKey, effort: entry },
        })
        return { ...(resolved as object), reasoningEffort: entry }
      } catch (err) {
        log().warn('effort（root 兜底）改写失败（放行原值）', {
          where: 'dasep-effort-router/agent-request-fallback',
          fields: { error: String(err) },
        })
        return resolved
      }
    }) as never,
    { prepend: true },
  )

  /** 生命周期：agent 销毁 → 清文本状态（attached 的 request listener 随 scoped ctx 自动清理）。 */
  c.on(
    'agent/disposed',
    ((payload: { agent?: object }) => {
      const agent = payload?.agent
      if (agent === undefined || agent === null) return
      states.delete(agent)
      attached.delete(agent)
    }) as never,
  )

  c.effect(
    () => () => {
      states.clear()
      attached.clear()
    },
    'dasep-effort-router: per-model reasoning-effort routing',
  )
}
