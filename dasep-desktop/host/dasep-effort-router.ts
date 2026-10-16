/**
 * dasep-effort-router —— Auto 推理档位的 host 侧路由（cordis 插件，薄壳）。
 *
 * ## 它解决什么
 * 产品口径：**默认 Auto** —— 按用户输入自动选低 / 中 / 高档；高级面板可手动覆盖。
 * 内核（DSH）原生没有自动选 effort 的能力（`docs/dasep/auto-reasoning-effort.zh.md` §一），
 * 我们挂两个官方水瀑实现：
 *   - `agent/pre-step`（payload 含 agent + messages，每个 step 一次）：auto 模式下取
 *     本轮用户文本，按 agent 存进模块级 Map（按 turn 覆盖、消费后清理，避免串轮）；
 *   - `agent/request`（每次请求前的水瀑）：`await next()` 拿到 LlmCallConfig，
 *     仅 auto 模式且拿到文本时，用 `pickEffort(text)` 判定 → 保守夹取 → 改写
 *     `resolved.reasoningEffort`；手动档一律放行 DSH 的值。
 *
 * ## 与 dasep-auto-tool-profile 的边界（⚠️ 两个独立开关，别混）
 * - auto-tool-profile 读 config 的 `mode`（**工具档** auto/manual），决定 light/strong 工具集；
 * - 本插件读 config 的 `reasoningEffortMode`（**推理档** auto/manual）+ `reasoningEffortManual`，
 *   只改每请求的 effort。两条轴解耦（文档 §八.1「与工具档的关系 = 现状解耦」）。
 *
 * ## agent/request 的挂载位置（为什么 per-agent）
 * `agent/request` 的 waterfall payload 只有 `{ turn, step, signal }` —— **没有 agent 字段**
 * （vendor `core/agent-loop/src/agent.ts:559-562`），而文本 Map 是 per-agent 的。
 * 官方可抄写法是挂在 **agent scope 的 ctx** 上（`model-selection.ts` 的 `agentCtx.on('agent/request')`）。
 * 做法：pre-step 里拿到 agent 对象后**惰性**在其 `ctx` 上挂一次 listener（闭包直接绑定该
 * agent，多会话并发零串扰）；`agent.ctx.on` 不可用的退化路径才走 root ctx 全局 listener
 * （payload 无 agent → 用最近一次 pre-step 的文本，有并发串扰风险，首次命中 warn 提示）。
 *
 * ## 夹取（文档 §4.4）
 * host 侧拿不到「该模型支持的档位清单」（§五.2 前置），判定结果做保守夹取：
 * `max → high`（激进档回落普适档，宁可不省也不能打挂请求）；`low / high` 原样下发。
 * vendor 的 effort 降级补丁（`scripts/patch-pi-ai-effort.mjs`）保证：即使模型不支持下发档位，
 * 也只是「去 effort 正常调用」，请求不会整轮失败 —— 故 low 可以保留（省成本核心）。
 *
 * ## 装配
 * 由 `scripts/dev-all.js` 的 `DASEP_HOST_PLUGINS` 挂进 profile（cordis.patch.yml，insert 块），
 * 改动后跑 `node scripts/dev-all.js --ensure-dsh-env` 即热重载 —— 与 dasep-auto-tool-profile /
 * dasep-approval 同款。不 import 任何 @deepseek-ai 运行时包；listener 最小结构化断言。
 */

import { getDefaultLogger } from 'dasep-common'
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
let cachedPolicy: { mode: 'auto' | 'manual'; manual: string | undefined; at: number } = {
  mode: 'auto',
  manual: undefined,
  at: 0,
}

interface EffortPolicy {
  mode: 'auto' | 'manual'
  manual: string | undefined
}

/** 读当前推理档策略：auto | manual（缺省 auto，代码兜底；不吃 config 也能跑）。 */
function currentPolicy(): EffortPolicy {
  const now = Date.now()
  if (now - cachedPolicy.at < 250) return { mode: cachedPolicy.mode, manual: cachedPolicy.manual }
  try {
    const cfg = readConfigFile(configPath)
    const mode = cfg.reasoningEffortMode === 'manual' ? 'manual' : 'auto'
    const manualRaw = cfg.reasoningEffortManual
    cachedPolicy = {
      mode,
      manual: typeof manualRaw === 'string' && manualRaw !== '' ? manualRaw : undefined,
      at: now,
    }
  } catch {
    cachedPolicy = { mode: 'auto', manual: undefined, at: now }
  }
  return { mode: cachedPolicy.mode, manual: cachedPolicy.manual }
}

/**
 * 保守夹取：判定结果 → 实际下发的 effort。
 * `max → high`（host 拿不到模型支持清单，激进档回落普适档——文档 §4.4 口径）；
 * `low / high` 原样（vendor 补丁保证不支持时不失败，low 是 Auto 省成本的核心，保留）。
 */
export const CLAMP: Record<AutoEffort, string> = { low: 'low', high: 'high', max: 'high' }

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

/** per-agent 的文本状态（按 turn 覆盖）。 */
interface EffortState {
  lastTurn: number | undefined
  userText: string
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
  /** 退化路径用的最近文本（仅当 agent.ctx.on 不可用；首见 warn 提示并发风险）。 */
  let fallbackText = ''
  let fallbackWarned = false

  /** pre-step payload 形状的一次性 info 日志（确认 turn 序号来源；文档 §五.1 前置验证）。 */
  let turnShapeLogged = false
  /** agent/request payload 形状的一次性 info 日志（确认有无 agent 字段，验证走哪条路径）。 */
  let requestShapeLogged = false

  /** 挂 per-agent 的 agent/request listener（官方写法 agentCtx.on('agent/request')）。 */
  const attachRequestListener = (agent: object): void => {
    if (attached.has(agent)) return
    const actx = (agent as { ctx?: unknown }).ctx
    const canOn = actx !== null && typeof actx === 'object' && typeof (actx as { on?: unknown }).on === 'function'
    if (!canOn) {
      if (!fallbackWarned) {
        fallbackWarned = true
        log().warn('agent.ctx.on 不可用：agent/request 走 root 兜底（最近文本），多会话并发可能串档', {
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
          const policy = currentPolicy()
          const st = states.get(agent)
          if (policy.mode !== 'auto' || st === undefined || st.userText === '') return resolved
          const judged = pickEffort({ text: st.userText })
          if (!requestShapeLogged) {
            requestShapeLogged = true
            log().info('agent/request payload 形状核对（per-agent 路径）', {
              where: 'dasep-effort-router/agent-request',
              fields: { payloadKeys: Object.keys((payload ?? {}) as object) },
            })
          }
          const nextEffort = CLAMP[judged.effort]
          log().info('auto effort：已按用户输入改写本次请求的 reasoningEffort', {
            where: 'dasep-effort-router/agent-request',
            fields: {
              effort: nextEffort,
              judged: judged.effort,
              reason: judged.reason,
              textLen: st.userText.length,
            },
          })
          return { ...(resolved as object), reasoningEffort: nextEffort }
        } catch (err) {
          log().warn('auto effort 改写失败（放行 DSH 原值，不影响请求）', {
            where: 'dasep-effort-router/agent-request',
            fields: { error: String(err) },
          })
          return resolved
        }
      },
    )
  }

  /** agent/pre-step：auto 模式存文本（按 turn 覆盖）+ 惰性挂 per-agent request listener。 */
  c.on(
    'agent/pre-step',
    (async (payload: unknown, next?: () => Promise<unknown>) => {
      try {
        const agent = (payload as { agent?: object } | undefined)?.agent
        if (agent === undefined || agent === null) return typeof next === 'function' ? next() : undefined
        const policy = currentPolicy()
        if (policy.mode !== 'auto') {
          // 手动档：不干预（放行 DSH 持久化的档位）；清掉残留状态，避免切回 auto 时串上一轮。
          states.delete(agent)
          return typeof next === 'function' ? next() : undefined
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
        const st = states.get(agent) ?? { lastTurn: undefined, userText: '' }
        // turn 可取 → 仅新轮覆盖；turn 取不到 → 每步覆盖（保守：以最新文本为准，多轮长会话不锁死）。
        if (typeof turnNum !== 'number' || st.lastTurn !== turnNum) {
          st.lastTurn = typeof turnNum === 'number' ? turnNum : undefined
          st.userText = text
          states.set(agent, st)
        }
        fallbackText = text
        return typeof next === 'function' ? next() : undefined
      } catch (err) {
        log().warn('auto effort pre-step 失败（放行 DSH 原值）', {
          where: 'dasep-effort-router/agent-pre-step',
          fields: { error: String(err) },
        })
        return typeof next === 'function' ? next() : undefined
      }
    }) as never,
    { prepend: true },
  )

  /** 退化路径：agent.ctx.on 不可用时，root ctx 挂全局 listener（payload 无 agent → 最近文本）。 */
  c.on(
    'agent/request',
    (async (payload: unknown, next?: () => Promise<unknown>) => {
      const resolved = await (typeof next === 'function' ? next() : Promise.resolve(undefined))
      try {
        const agent = (payload as { agent?: unknown } | undefined)?.agent
        if (agent !== undefined && agent !== null) return resolved // 有 agent → per-agent 路径已处理
        const policy = currentPolicy()
        if (policy.mode !== 'auto' || fallbackText === '') return resolved
        const judged = pickEffort({ text: fallbackText })
        log().info('auto effort（root 兜底路径）：按最近用户文本改写本次请求', {
          where: 'dasep-effort-router/agent-request-fallback',
          fields: { effort: CLAMP[judged.effort], judged: judged.effort, reason: judged.reason },
        })
        return { ...(resolved as object), reasoningEffort: CLAMP[judged.effort] }
      } catch (err) {
        log().warn('auto effort（root 兜底）改写失败（放行原值）', {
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
    'dasep-effort-router: auto reasoning-effort routing',
  )
}
