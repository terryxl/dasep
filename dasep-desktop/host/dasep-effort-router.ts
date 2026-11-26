/**
 * dasep-effort-router —— 推理档位的 host 侧路由（cordis 插件，薄壳）。
 *
 * ## 它解决什么
 * 产品口径：**默认按模型**——每个模型在 config `reasoningEffortByModel` 里独立声明自己的档位
 * 策略：`auto`（按用户输入自动选低/中/高档）或具体档位（手动）；没写的模型用目录
 * `defaultEffort`（不干预）。内核（DSH）原生没有自动选 effort 的能力
 * （`docs/dasep/auto-reasoning-effort.zh.md` §一），我们挂官方水瀑实现：
 *   - `agent/pre-step`（payload 含 agent + messages + 本步 modelSelection，每个 step 一次）：
 *     取本轮用户文本与模型路由，按该模型查 `reasoningEffortByModel`：
 *       - 值 `auto` → `pickEffort(text)` 判定 → 保守夹取；
 *       - 值 = 具体档位 → 直接用该档位；
 *       - 没写 / 空 → 不干预；
 *     然后用 **`agent.model.select({ provider, model, reasoningEffort })`** 写入模型选择。
 *
 * ⚠️ **不再改 `agent/request` 的 payload**（2026-11-26 内核不变量）：
 * 内核在 step preparation 时就冻结了本步的 `ModelSelection`，`agent/request` 水瀑若返回
 * 不同的 `provider/model/reasoningEffort` 会直接抛错，整轮失败：
 *
 * > agent/request proposed reasoning effort "low" after step preparation fixed "adapter default";
 * > use agent.model.select() before step preparation
 *
 * （vendor `core/agent-loop/src/agent.ts:635-640`）。因此本插件的唯一正确姿势是在
 * `agent/pre-step` 里 `agent.model.select()`。代价：`selection` 在 pre-step 派发**之前**
 * 已被捕获（agent.ts:288），所以**本次 step 仍用原档，下一次 step 起生效**；多步执行
 * （员工/任务轮次基本都多步）实际影响可忽略，且一旦写入即持久（`model/selection` 事件）。
 *
 * ⚠️ **没有全局 mode**（2026-10-17 从 `reasoningEffortMode: auto|manual` 改为 per-model）：
 * 全局开关会让「给模型 A 设 auto → 所有模型都被自动覆盖」；每个模型自己的档位策略互不干扰。
 *
 * ## 与 dasep-auto-tool-profile 的边界（⚠️ 两个独立开关，别混）
 * - auto-tool-profile 读 config 的 `mode`（**工具档** auto/manual），决定 light/strong 工具集；
 * - 本插件读 config 的 `reasoningEffortByModel`（**推理档 per-model**），只改每请求的 effort。
 *   两条轴解耦（文档 §八.1「与工具档的关系 = 现状解耦」）。
 *
 * ## agent/model.select 的调用时机（为什么在 pre-step）
 * `agent.model.select({ provider, model, reasoningEffort })` 是内核唯一受支持的「改模型/档位」
 * 入口（vendor `core/agent/src/model-selection.ts:112`，写 `model/selection` 会话事件）。
 * pre-step 的 payload 自带本步 `modelSelection`（provider/model 已定），我们只在其上补
 * `reasoningEffort`，因此 provider/model 不会被误改（那也是内核会抛错的字段）。
 * 取不到 provider/model → 放行 + warn，绝不瞎写。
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
import { readDesktopConfig, resolveDesktopConfigPath } from '@dasep-ai/storage'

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
    // 统一走 storage readDesktopConfig：reasoningEffortByModel 已按 schema 叠加默认（{}），
    // 非对象/缺失一律回落默认；此处保留 250ms 缓存（高频 step 不反复同步读盘）。
    cachedByModel = { map: readDesktopConfig(configPath).reasoningEffortByModel, at: now }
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
  configPath = resolveDesktopConfigPath()

  const states = new Map<object, EffortState>()

  /** pre-step payload 形状的一次性 info 日志（确认 turn 序号来源；文档 §五.1 前置验证）。 */
  let turnShapeLogged = false
  /** agent.options 形状的一次性 info 日志（确认当前模型路由可拿；per-model 干预的前提）。 */
  let optionsShapeLogged = false

  /**
   * 该 agent / 该轮应下发的 effort；`undefined` = 不干预（没配 / 配置为空 / 文本缺失）。
   * 只做纯计算，不碰 agent，便于出错时整段放行。
   */
  const desiredEffort = (st: EffortState): { effort: string; judged?: string; reason?: string } | undefined => {
    if (st.modelKey === '' || st.userText === '') return undefined
    const entry = currentByModel()[st.modelKey]
    if (entry === undefined || entry === '') return undefined
    if (entry === 'auto') {
      const judged = pickEffort({ text: st.userText })
      return { effort: CLAMP[judged.effort], judged: judged.effort, reason: judged.reason }
    }
    return { effort: entry }
  }

  /**
   * 把档位写进模型选择（内核唯一受支持入口）。
   *
   * ⚠️ 2026-11-26：**不能**再在 `agent/request` 里返回 `reasoningEffort` —— 内核在本步
   * step preparation 时已冻结 selection，`agent/request` 提出不同值会抛错整轮失败
   * （vendor `core/agent-loop/src/agent.ts:635-640`）。改在 pre-step 里 `model.select()`：
   * 本次 step 仍用旧档（selection 已捕获），**下一 step 起生效**，且写入即持久。
   */
  const selectEffort = (agent: object, selection: Readonly<Record<string, unknown>>, st: EffortState): void => {
    try {
      const want = desiredEffort(st)
      if (want === undefined) return
      const provider = selection.provider
      const model = selection.model
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
        log().warn('模型路由缺失：跳过 effort 写入（保持内核默认档）', {
          where: 'dasep-effort-router/selectEffort',
          fields: { modelKey: st.modelKey, providerType: typeof provider, modelType: typeof model },
        })
        return
      }
      if (selection.reasoningEffort === want.effort) return
      const target = agent as { model?: { select?: (s: unknown) => void } }
      if (typeof target.model?.select !== 'function') {
        log().warn('agent.model.select 不可用：跳过 effort 写入（保持内核默认档）', {
          where: 'dasep-effort-router/selectEffort',
          fields: { modelKey: st.modelKey, effort: want.effort },
        })
        return
      }
      target.model.select({ provider, model, reasoningEffort: want.effort })
      log().info('effort 已写入模型选择（下一 step 起生效）', {
        where: 'dasep-effort-router/selectEffort',
        fields: {
          modelKey: st.modelKey,
          effort: want.effort,
          judged: want.judged,
          reason: want.reason,
          previous: selection.reasoningEffort ?? 'adapter default',
          textLen: st.userText.length,
        },
      })
    } catch (err) {
      // 写入失败绝不阻断请求：保持内核默认档继续跑。
      log().warn('effort 写入失败（保持内核默认档，不影响请求）', {
        where: 'dasep-effort-router/selectEffort',
        fields: { modelKey: st.modelKey, error: String(err) },
      })
    }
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
        // 档位写入（内核唯一受支持入口；本次 step 已冻结 selection，下一 step 起生效）。
        const selection = (payload as { modelSelection?: unknown } | undefined)?.modelSelection
        selectEffort(agent, (selection !== null && typeof selection === 'object' ? selection : {}) as Record<string, unknown>, st)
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

  /**
   * 注：**不再挂 `agent/request` 监听**（2026-11-26）。
   * 内核在 step preparation 时冻结本步 `ModelSelection`，`agent/request` 返回不同的
   * provider/model/reasoningEffort 会直接抛错整轮失败；档位只能走 pre-step 的
   * `agent.model.select()`。保留这段说明是为了让后来者不要把它当作「漏了兜底」补回去。
   */

  /** 生命周期：agent 销毁 → 清文本状态。 */
  c.on(
    'agent/disposed',
    ((payload: { agent?: object }) => {
      const agent = payload?.agent
      if (agent === undefined || agent === null) return
      states.delete(agent)
    }) as never,
  )

  c.effect(
    () => () => {
      states.clear()
    },
    'dasep-effort-router: per-model reasoning-effort routing',
  )
}
