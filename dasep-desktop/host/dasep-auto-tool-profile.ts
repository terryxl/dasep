/**
 * dasep-auto-tool-profile —— auto 模式下「按用户输入动态选工具档 + 思考强度」+
 * 「light 档本地工具不存在」的保守兜底。
 *
 * ## 它解决什么
 * 桌面端「动态工具集」的 DSH 进程侧落地（docs/dasep/token-cost-and-tool-profile.zh.md §七.2）。
 * mode=auto 时（用户没在 UI 显式选思考强度）：
 *   - 每次用户发消息 → 取最后一条用户文本 → selectToolProfile(text) → light / strong；
 *   - light → 仅保留 5 个核心本地工具（read/write/edit/glob/grep），其余本地工具
 *     从模型可见清单摘除（restrict）；
 *   - strong → 完整工具集。
 *
 * mode=manual 时不干预（用户显式选的档由 DSH 直接承载）；若从 auto 切回 manual，自动恢复全工具。
 *
 * ⚠️ **本插件不改 reasoningEffort**：effort 是否下发、发哪一档，取决于「添加模型时保存下来的
 * 能力」（`reasoningEfforts` / `defaultEffort`），由前端读目录后随请求下发。host 侧读不到这份
 * 已保存的能力 → 按「不支持」处理，一个字都不发（详见文末 agent/request 处的说明）。
 *
 * ## 三个事件的分工（缺一不可）
 *  - `agent/pre-step`（payload 含 messages + agent，每个 step 一次）：算 profile + **restrict 工具**
 *    （restrict 需要 agent.ctx.tools，pre-step 里 agent 已就绪）。同时维护本 agent 的
 *    `hiddenByUs`（我们藏掉的本地工具名）与 `availableByUs`（保留的本地工具名）。
 *  - `system-prompt/assemble`（装配完成后的水瀑）：**补刀裁 wire tools**——preStep() 是先
 *    assemble（采集工具定义）再派发 pre-step，所以档位刚生效的那一步（典型：会话第一轮）
 *    请求仍带全量工具快照；这里直接改写 assembly.tools，保证每次请求的工具清单与当前档一致。
 *  - `tools/pre-execute`（每次工具调用前）：**保守兜底**——若模型调用了 `hiddenByUs` 里的本地工具
 *    （即「当前会话不可用」的工具），直接 deny 并回灌合成结果「工具 X 不存在，当前会话可用工具：…」，
 *    让模型重新思考、只用现有工具继续。**绝不自动扩容到 strong**。
 *
 * （`agent/request` 曾被用来写 reasoningEffort，现已移除——理由见上「不改 reasoningEffort」。）
 *
 * ## 与 dasep-skill-guard 的关系（⚠️ 关键边界）
 * skill-guard 的 hide 是**沙箱档位轴**（read-only/write/danger）兼**未来云端 MCP 工具的权限轴**；
 * 本插件是**任务复杂度轴**（light/strong）兼**本地工具的 not-found 兜底**。两者各自独立、最终都汇到
 * `agent.ctx.tools.restrict({ deny })`，互不冲突。
 *
 * **本插件的 not-found 兜底只对 `hiddenByUs`（我们自己藏掉的本地工具名）生效。云端 MCP 工具**
 * （以后经 skill-guard / approval 走独立权限逻辑）**永远不在 `hiddenByUs` 里**，因此本插件对它们
 * 一律 `next()` 放行，**完全不碰云端工具的调用权限逻辑**。这是用户明确要求的硬边界。
 *
 * ## 失败口径（与 tool-hiding / skill-guard 同款）
 * 任何一步失败不抛、不阻断调用，只 warn 并退化（藏不住 → 模型仍可见，由既有策略兜底裁决）。
 *
 * ## 加载
 * 由 host/dasep-frontend.patch.yml 的 insert 块挂载（与 dasep-prompt / dasep-skill-guard 同款）。
 */

import { getDefaultLogger } from 'dasep-common'
import { selectToolProfile, toolsToHide, type ToolProfileId } from '../src/lib/tool-profile.ts'
import { readConfigFile, resolveConfigPath } from './dasep-config-file.ts'
// 哨兵 / banner 文案 / 阈值：host 与前端唯一真源见 src/lib/toolNotFound.ts（避免两端各写一份漂移）。
import { NOT_FOUND_SENTINEL, USER_BANNER_TEXT, MAX_CONSECUTIVE_NOT_FOUND } from '../src/lib/toolNotFound.ts'

export const name = 'dasep-auto-tool-profile'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-desktop/host/dasep-auto-tool-profile.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-auto-tool-profile')

// 哨兵 / banner 文案 / 阈值：host 与前端唯一真源在 src/lib/toolNotFound.ts。
// 这里仅 re-export 供既有测试从 host 模块引用（实现逻辑见 buildNotFoundReason 仍在本文件）。
export {
  NOT_FOUND_SENTINEL,
  USER_BANNER_TEXT,
  MAX_CONSECUTIVE_NOT_FOUND,
} from '../src/lib/toolNotFound.ts'

/** 进程内配置路径（与 gate / dasep-config 同文件；mode 字段由 UI / 手改 yml 写入）。 */
let configPath = ''

/** pre-step payload 形状的一次性 info 日志（首次见到 pre-step 打一次，确认 turn 序号来源）。 */
let turnShapeLogged = false

/** mode 读取缓存（每 250ms 最多落盘读一次，避免高频 step 反复同步读小文件）。 */
let cachedMode: 'auto' | 'manual' = 'auto'
let cachedAt = 0

/** 取当前 mode：auto | manual（缺省 auto）。 */
function currentMode(): 'auto' | 'manual' {
  const now = Date.now()
  if (now - cachedAt < 250) return cachedMode
  cachedAt = now
  try {
    const mode = readConfigFile(configPath).mode
    cachedMode = mode === 'manual' ? 'manual' : 'auto'
  } catch {
    cachedMode = 'auto'
  }
  return cachedMode
}

/** agent 级状态：已生效的隐藏 disposer + 当前档 + 我们藏掉的本地工具集合 + 连续 not-found 计数。 */
interface ProfileState {
  disposer: (() => void) | null
  profileId: ToolProfileId | null
  /** 当前 light 档被我们 restrict 摘掉的本地工具名（not-found 兜底只对这里面的名字生效）。 */
  hiddenByUs: Set<string>
  /** 当前 light 档保留给模型的本地工具名（用于合成结果文案）。 */
  availableByUs: string[]
  /** 连续「调用 hiddenByUs 内工具」的次数——**按轮次累计**：新 turn 归零（见 pre-step 的
   *  turn 边界检测）。不按「成功调用归零」：实测模型会交替「todo_write 失败 / write 成功」，
   *  成功归零导致永远到不了上限、死循环到 loop-breaker 的 50 次硬顶才停（2026-10-16 实测）。 */
  consecutiveNotFound: number
  /** 上次见到 pre-step 的 turn 序号（检测新轮次用；-1 = 尚未见过）。 */
  lastTurn: number
}

/** 只用到的面（结构化断言，不依赖 vendor 类型）。 */
interface MinimalCtx {
  on?(event: string, listener: (...args: never[]) => unknown): unknown
  effect?(fn: () => () => void, label?: string): unknown
  inject?(deps: string[], cb: (scoped: unknown) => void): void
  tools?: { schemas(scope?: unknown): readonly { name: string }[] }
  agents?: { list(): readonly unknown[] }
}

/** agent 作用域上的 tools.restrict。 */
interface AgentLike {
  ctx?: {
    tools?: {
      restrict(filter: { deny: readonly string[] }): () => void
    }
  }
}

/**
 * 从 messages 取最后一条 user 文本。兼容 content 为字符串 / 数组两种形态
 * （同 dasep-input-gate 的 extractUserInput 范式，但改为「从后往前找第一条 user」）。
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

/**
 * 纯函数：构造「工具不存在」的合成结果文案。
 * @param name 模型尝试调用但不可用的工具名
 * @param available 当前会话可用工具名列表（用于提示）
 * @param hitCap 是否已触发连续上限（true → 改为要求模型直接自然语言回答）
 */
export function buildNotFoundReason(name: string, available: readonly string[], hitCap: boolean): string {
  const avail = available.join(', ')
  if (hitCap) {
    return (
      `${NOT_FOUND_SENTINEL} 你已多次尝试调用当前会话未启用的工具。请停止调用工具，` +
      `直接用自然语言回答用户的问题。当前可用工具：${avail}。`
    )
  }
  return `${NOT_FOUND_SENTINEL} 工具 ${name} 在当前会话未启用（轻量模式下隐藏），当前可用工具：${avail}`
}

/** PTC 模式下唯一的呈现传输工具：wire schemas 在 ptc 模式下只剩它，绝不能裁（裁了 = 工具集为空）。 */
const RUN_CODE_NAME = 'run_code'

/** 工具 schema / section 的 `name` 都在顶层；取不到就当无名（不参与裁剪）。 */
function toolNameOf(t: unknown): string | undefined {
  if (t === null || typeof t !== 'object') return undefined
  const n = (t as { name?: unknown }).name
  return typeof n === 'string' ? n : undefined
}

/**
 * 纯函数：按档位过滤装配结果里的 wire tools（schema 的 `name` 在顶层；
 * 没有 name 的项原样保留，不误删）。便于单测回归「请求里仍是全量工具」的漏裁问题。
 *
 * ⚠️ 两个绝不裁：`run_code`（PTC 呈现传输，vendor 的 `restrict()` 也禁止点名它；
 * 且 `ptc` 模式下 wire schemas **只有它一个**，裁掉 = 模型拿到空工具集）与
 * `restrict` 管不到的保留项同理 —— 见调用处注释。
 */
export function filterAssemblyTools(tools: readonly unknown[], profileId: ToolProfileId): unknown[] {
  const names = tools.map(toolNameOf).filter((n): n is string => n !== undefined)
  const hidden = new Set(toolsToHide(names, profileId))
  hidden.delete(RUN_CODE_NAME)
  if (hidden.size === 0) return [...tools]
  return tools.filter((t) => {
    const n = toolNameOf(t)
    return n === undefined || !hidden.has(n)
  })
}

/**
 * 纯函数：裁掉**被隐藏工具自带的提示词段落**。
 *
 * vendor 约定「工具用法说明挂在工具插件里当 prompt section，不写进 persona」
 * （`tool-workflow/src/index.ts` 注释原文），section 名形如 `tool:<工具名>`（`tool:workflow`、
 * `tool:lsp`）。只裁工具 schema 不裁这些段 ⇒ 提示词一边教模型用 `workflow`、工具清单里
 * 却根本没有它（省不到 token，还给模型喂矛盾）。见 `filterAssemblyTools` 的同款口径。
 */
export function filterAssemblySections(
  sections: readonly unknown[],
  hiddenToolNames: ReadonlySet<string>,
): unknown[] {
  if (hiddenToolNames.size === 0) return [...sections]
  return sections.filter((s) => {
    if (s === null || typeof s !== 'object') return true
    const n = (s as { name?: unknown }).name
    if (typeof n !== 'string' || !n.startsWith('tool:')) return true
    return !hiddenToolNames.has(n.slice('tool:'.length))
  })
}

/**
 * 装配 auto 工具档逻辑。ctx 应已就绪 `tools` 服务（由 apply 的 inject 保证；若走兜底直接装，
 * 内部会对 tools 缺失 warn 降级）。pluginCtx = 插件自身 ctx：`system-prompt/assemble` 监听
 * **必须**挂在这里（见 apply 内注释——挂在服务 scoped ctx 上收不到该事件）。
 */
export function installAutoToolProfile(ctx: unknown, pluginCtx?: unknown): void {
  const c = ctx as MinimalCtx
  if (typeof c.on !== 'function') {
    log().warn('ctx 不支持事件订阅，auto 工具档不可用（退化成 DSH 默认全工具）', {
      where: 'dasep-auto-tool-profile/install',
    })
    return
  }
  configPath = resolveConfigPath()

  const states = new Map<object, ProfileState>()
  /** 正在同步中（restrict 会触发 tools/change，避免递归补挂）。 */
  let syncing = false
  /**
   * 最近一次 pre-step 见到的 agent（assemble 瀑布里只给 scope 不给 agent 对象，
   * 用它做「档位状态」的兜底映射；桌面端同一时刻基本只有主会话在装配，够用）。
   */
  let lastAgent: object | undefined

  /** 该 agent 当前档应当摘除的本地工具名（与真实注册名求交集，未注册名不摘）。 */
  const denyFor = (agent: object, profileId: ToolProfileId): string[] => {
    const tools = c.tools
    if (tools === undefined || typeof tools.schemas !== 'function') return []
    const names = tools.schemas(agent).map((s) => s.name)
    return toolsToHide(names, profileId)
  }

  /** 让单 agent 的隐藏集合与给定档一致（幂等：档没变就不动）。 */
  const applyProfile = (agent: object, profileId: ToolProfileId | null): void => {
    const state = states.get(agent) ?? {
      disposer: null,
      profileId: null,
      hiddenByUs: new Set<string>(),
      availableByUs: [],
      consecutiveNotFound: 0,
      lastTurn: -1,
    }
    states.set(agent, state)

    // 无档 / strong → 不隐藏：先 lift 旧限制（切回全工具），清状态。
    if (profileId === null || profileId === 'strong') {
      if (state.disposer !== null) {
        try {
          state.disposer()
        } catch {
          /* ignore */
        }
        state.disposer = null
      }
      state.profileId = profileId
      state.hiddenByUs.clear()
      state.availableByUs = []
      state.consecutiveNotFound = 0
      return
    }
    // light 且已是 light → 幂等跳过（避免每个 step 重复 lift+restrict）。
    if (state.profileId === 'light' && state.disposer !== null) return

    // 先 lift 旧的（避免叠加）。
    if (state.disposer !== null) {
      try {
        state.disposer()
      } catch {
        /* ignore */
      }
      state.disposer = null
      state.profileId = null
    }

    const deny = denyFor(agent, 'light')
    if (deny.length === 0) {
      state.profileId = 'light'
      state.hiddenByUs.clear()
      state.availableByUs = []
      state.consecutiveNotFound = 0
      return
    }

    const agentTools = (agent as AgentLike).ctx?.tools
    const restrict = agentTools?.restrict
    if (agentTools === undefined || typeof restrict !== 'function') {
      log().warn('agent.ctx.tools.restrict 不可用，auto 隐藏降级（模型仍可见非核心工具）', {
        where: 'dasep-auto-tool-profile/applyProfile',
        fields: { wanted: deny.length },
      })
      state.profileId = 'light'
      return
    }
    try {
      // 裸函数调用：restrict 内部用 this.ctx 解析作用域，解构会丢 this（同 tool-hiding）。
      const disposer = restrict.call(agentTools, { deny: [...deny] })
      state.disposer = disposer
      state.profileId = 'light'
      // 记录「我们藏掉的本地工具」与「保留给模型的本地工具」——not-found 兜底只认这俩。
      state.hiddenByUs = new Set(deny)
      const allNames = c.tools!.schemas(agent).map((s) => s.name)
      state.availableByUs = allNames.filter((n) => !state.hiddenByUs.has(n))
      state.consecutiveNotFound = 0
      log().info('auto 工具档=light：已从模型可见清单摘除非核心工具', {
        where: 'dasep-auto-tool-profile/applyProfile',
        fields: { count: deny.length, tools: deny },
      })
    } catch (err) {
      log().warn('auto 隐藏失败（模型仍可见非核心工具，由既有策略兜底）', {
        where: 'dasep-auto-tool-profile/applyProfile',
        fields: { wanted: deny, error: String(err) },
      })
      state.profileId = 'light'
    }
  }

  /** agent/pre-step：算 profile + restrict（auto 模式才动态；manual 仅恢复全工具）。 */
  c.on(
    'agent/pre-step',
    (async (payload: unknown, next?: () => Promise<unknown>) => {
      try {
        const agent = (payload as { agent?: object } | undefined)?.agent
        if (agent === undefined || agent === null) return typeof next === 'function' ? next() : undefined
        lastAgent = agent

        if (currentMode() === 'manual') {
          // 手动档不自动判定；若之前 auto 残留了 light 隐藏，这里恢复全工具。
          const st = states.get(agent)
          if (st && st.profileId === 'light') applyProfile(agent, null)
          return typeof next === 'function' ? next() : undefined
        }

        // 轮次边界：vendor preStep 派发的 payload——注释曾写 position: {turn, step}，实测需确认
        // 是顶层 turn 还是 position.turn。这里两层兼容读取；两处都拿不到 → not-found 计数跨轮
        // 累计（更保守，不会复发死循环，但「按轮归零」语义失效）。首次 pre-step 打一条 info
        // 日志记录实际 payload 形状，供上线后核对（2026-10-16 遗留确认项）。
        const rawPayload = payload as { turn?: unknown; position?: { turn?: unknown } }
        const turnNum =
          typeof rawPayload.turn === 'number'
            ? rawPayload.turn
            : typeof rawPayload.position?.turn === 'number'
              ? rawPayload.position.turn
              : undefined
        if (!turnShapeLogged) {
          turnShapeLogged = true
          log().info('pre-step payload 形状核对', {
            where: 'dasep-auto-tool-profile/agent-pre-step',
            fields: {
              topLevelTurn: rawPayload.turn,
              positionTurn: rawPayload.position?.turn,
              payloadKeys: Object.keys(payload as object),
            },
          })
        }
        const st = states.get(agent)
        // turn 边界：仅当 state 尚未建立（首步）或 turn 号变化时，才据「用户最新输入」重算档位；
        // 同一 turn 内其余 step 沿用本 turn 首步算出的档位，绝不重算。
        // 否则回合中途注入的 user 消息（审批恢复 / 合并提示）会被当成「最新用户输入」→
        // strong 误降 light → 请求工具 24→5 → 模型调第一步可见的 todo_write 被判 not-found →
        // 反复重试磨到 loop-breaker（对应现象 #1 / #4 / #5）。
        const isNewTurn =
          st !== undefined && typeof turnNum === 'number' && st.lastTurn !== turnNum
        if (isNewTurn) {
          st.lastTurn = turnNum
          st.consecutiveNotFound = 0
        }
        if (st === undefined || isNewTurn) {
          const text = lastUserText((payload as { messages?: unknown } | undefined)?.messages)
          const profile = selectToolProfile(text)
          applyProfile(agent, profile.id)
          // 首步建立 state：把 lastTurn 对齐当前 turn，避免同 turn 后续 step 误判为新 turn 而重算。
          if (st === undefined && typeof turnNum === 'number') {
            const fresh = states.get(agent)
            if (fresh !== undefined) fresh.lastTurn = turnNum
          }
        }
      } catch (err) {
        // pre-step 出错绝不能打断回合装配。
        log().warn('auto 工具档 pre-step 失败（退化全工具 + DSH 默认 effort）', {
          where: 'dasep-auto-tool-profile/agent-pre-step',
          fields: { error: String(err) },
        })
      }
      return typeof next === 'function' ? next() : undefined
    }) as never,
  )

  /**
   * tools/pre-execute：light 档「本地工具不存在」保守兜底。
   * - mode=auto 且当前为 light 档，且被调工具名 ∈ hiddenByUs（我们自己藏掉的本地工具）才拦；
   * - 其余一律 next() 放行（含未来云端 MCP 工具——它们永远不在 hiddenByUs）。
   * - 命中：consecutiveNotFound++（**按轮累计**，新 turn 归零），回灌合成结果「工具 X 不存在，
   *   当前会话可用工具：…」，模型重新思考、只用现有工具继续；**不自动扩容到 strong**。
   * - 本轮累计达到 MAX_CONSECUTIVE_NOT_FOUND：改为要求模型直接自然语言回答（终止工具循环幻觉），
   *   前端据哨兵累计弹出 banner。
   */
  c.on(
    'tools/pre-execute',
    (async (execRaw: unknown, next?: () => Promise<unknown>) => {
      try {
        if (currentMode() !== 'auto') return typeof next === 'function' ? next() : undefined
        const agent = (execRaw as { agent?: object } | undefined)?.agent
        const name = typeof (execRaw as { name?: unknown })?.name === 'string'
          ? ((execRaw as { name: string }).name)
          : ''
        if (agent === undefined || agent === null || name === '') {
          return typeof next === 'function' ? next() : undefined
        }
        const st = states.get(agent)
        // 只在 light 档、且被调工具是「我们藏掉的本地工具」时才拦；否则放行（含云端 MCP）。
        if (st === undefined || st.profileId !== 'light' || !st.hiddenByUs.has(name)) {
          return typeof next === 'function' ? next() : undefined
        }
        // 模型调用了当前会话不可用的本地工具 → 保守拦截，不执行，回灌合成结果。
        st.consecutiveNotFound += 1
        const hitCap = st.consecutiveNotFound > MAX_CONSECUTIVE_NOT_FOUND
        // 底层 debug 日志：记录模型试图调用哪个不可用工具（供排查，不暴露给用户）。
        log().debug('模型尝试调用当前会话不可用的本地工具（已保守拦截，回灌合成结果）', {
          where: 'dasep-auto-tool-profile/pre-execute',
          fields: { name, consecutive: st.consecutiveNotFound, hitCap },
        })
        const reason = buildNotFoundReason(name, st.availableByUs, hitCap)
        return { kind: 'deny', reason }
      } catch (err) {
        // 兜底失败绝不阻断回合：放行本次，交由既有策略裁决。
        log().warn('auto 工具不存在拦截失败（放行本次调用，交由既有策略）', {
          where: 'dasep-auto-tool-profile/pre-execute',
          fields: { error: String(err) },
        })
        return typeof next === 'function' ? next() : undefined
      }
    }) as never,
  )

  /**
   * system-prompt/assemble：装配完成后按当前档**再裁一次 wire tools**。
   *
   * 为什么必须在这一层补刀：agent-loop 的 preStep() 顺序是
   * 「systemPrompt.assemble()（此刻经 tools provider 采集 wireSchemas）→ 再派发
   * agent/pre-step 瀑布」，而请求用的正是这份 assembly.tools 快照。仅有 restrict 时，
   * **档位刚生效的那一步**（典型：会话第一轮，或 light↔strong 切换轮）的请求
   * 仍带着裁剪前的全量工具（表现：日志记了「已摘除 19 个」，请求里却还是 24 个）。
   * 这里直接改写 assembly.tools，保证**每一次请求**的工具清单都与当前档一致。
   *
   * ⚠️ 注册位置：**必须挂 pluginCtx（插件自身 ctx）**。该事件由 system-prompt 服务的
   * ctx 派发（vendor core/system-prompt index.ts#assemble → ctx.waterfall），挂在
   * tools 服务 scoped ctx 上的监听收不到（2026-10-16 实测踩坑：补刀一次都没触发）。
   * 写法照抄 dasep-prompt：effect 包裹 + `{ prepend: true }`。
   *
   * 档位来源：pre-step 算好的 state（跨步/跨轮持久）；state 还没算过（进程/会话
   * 第一步）→ 按用户口径「auto 且没声明」默认 light。strong 原样放行。
   * 失败口径同全文：任何异常都原样返回装配结果，绝不打断装配。
   */
  const assembleHookCtx = (pluginCtx ?? c) as {
    on(
      event: string,
      listener: (
        assembly: unknown,
        context: unknown,
        next: () => Promise<unknown>,
      ) => Promise<unknown>,
      options?: { prepend?: boolean },
    ): () => void
    effect?(fn: () => () => void, label?: string): void
  }
  const registerAssembleHook = (): (() => void) =>
    assembleHookCtx.on(
      'system-prompt/assemble',
      (async (_assembly: unknown, _context: unknown, next: () => Promise<unknown>) => {
        const result = (await next()) as { tools?: unknown; sections?: unknown } | null | undefined
        try {
          if (currentMode() !== 'auto') return result
          if (result === null || typeof result !== 'object' || !Array.isArray(result.tools)) return result
          // 档位来源（fail-open）：优先从 assemble 上下文解析「当前 agent」（个别 vendor 版本
          // 会带 agent / ctx.agent —— 能拿到就用它，比全局 lastAgent 精确）；拿不到再回退
          // 全局 lastAgent。**两者都拿不到就不裁**：错裁（把 strong 任务的请求裁成 5 工具）
          // 比多带几个工具定义更伤体验；同时避免换会话/多会话并发时，用上一个会话/agent
          // 残留的档位误裁本轮请求（2026-10-16 遗留确认项：pre-step 的「payload 形状核对」
          // info 日志可进一步确认 assemble 上下文是否携带 agent；若 vendor 恒不带，本处即为
          // lastAgent 回退路径，fail-open 兜住取不到的情况）。
          const ctxRec = (_context ?? {}) as { agent?: unknown; ctx?: { agent?: unknown } }
          const ctxAgent = ctxRec.agent ?? ctxRec.ctx?.agent
          const agentForAssemble = (ctxAgent ?? lastAgent) as object | undefined
          const state = agentForAssemble === undefined ? undefined : states.get(agentForAssemble)
          if (state?.profileId !== 'light') return result
          // 从装配结果自身的工具名算该摘哪些（不依赖 agent 对象，规避 scope→agent 映射）。
          const before = result.tools.length
          const allNames = result.tools.map(toolNameOf).filter((n): n is string => n !== undefined)
          const kept = filterAssemblyTools(result.tools, 'light')
          result.tools = kept
          // 顺带裁掉被隐藏工具自带的提示词段落（section 名 `tool:<工具名>`）——
          // 否则提示词仍在教模型用 workflow / lsp 这类已被裁掉的工具。
          let sectionsBefore = 0
          let sectionsAfter = 0
          const rawSections = result.sections
          if (Array.isArray(rawSections)) {
            const keptNames = new Set(kept.map(toolNameOf).filter((n): n is string => n !== undefined))
            const hiddenNames = new Set(allNames.filter((n) => !keptNames.has(n)))
            const nextSections = filterAssemblySections(rawSections, hiddenNames)
            result.sections = nextSections
            sectionsBefore = rawSections.length
            sectionsAfter = nextSections.length
          }
          // 用 info 级：default logger 的 debug 不落文件，之前用它导致「补刀是否生效」无法从日志验证。
          log().info('assemble 补刀：已按档裁剪本轮请求的工具清单与工具用法段落', {
            where: 'dasep-auto-tool-profile/system-prompt-assemble',
            fields: {
              before,
              after: kept.length,
              sectionsBefore,
              sectionsAfter,
              agentSource: ctxAgent !== undefined ? 'ctx' : 'lastAgent',
            },
          })
        } catch {
          /* 裁剪失败不影响装配结果 */
        }
        return result
      }) as never,
      { prepend: true },
    )
  if (typeof assembleHookCtx.effect === 'function') {
    assembleHookCtx.effect(registerAssembleHook, 'dasep-auto-tool-profile: assemble 补刀（裁 wire tools + 工具段落）')
  } else {
    registerAssembleHook()
  }

  // ⚠️ 本插件**不再**在 agent/request 里写 reasoningEffort（原 light=low / strong=high 已删除）。
  // 口径（用户明确）：**支持的才加，读不到配置就是不支持**。而「支持什么」是**添加模型时**
  // 就落盘的能力字段（`reasoningEfforts` / `defaultEffort`），由前端读目录后随请求下发
  // （ModelPicker 存 selection.reasoningEffort → useChatSession 带上）。
  // host 侧拿不到这份已保存的能力，按口径即「不支持」→ 一个字都不下发。
  // 反例（别再走回去）：vendor `llm/src/index.ts#resolveCallWithInfo` 对「传了 effort 但模型
  // 不支持」是**硬抛** UNSUPPORTED_REASONING_EFFORT，整轮直接失败——所以宁可不发，不能猜。

  /** 生命周期：agent 销毁 → lift 限制 + 清状态。 */
  c.on(
    'agent/disposed',
    ((payload: { agent?: object }) => {
      const agent = payload?.agent
      if (agent === undefined || agent === null) return
      const st = states.get(agent)
      if (st !== undefined && st.disposer !== null) {
        try {
          st.disposer()
        } catch {
          /* ignore */
        }
      }
      states.delete(agent)
    }) as never,
  )

  /** 补挂：工具可能晚于 pre-step 注册完成（schemas 空 → 隐藏集空），tools/change 时重算。 */
  c.on(
    'tools/change',
    (() => {
      if (syncing) return
      if (states.size === 0) return
      syncing = true
      try {
        for (const [agent, st] of states) {
          if (st.profileId !== null) applyProfile(agent, st.profileId)
        }
      } finally {
        syncing = false
      }
    }) as never,
  )

  /** 启动兜底：插件晚于已有 agent 载入时补挂一次。 */
  try {
    for (const agent of c.agents?.list() ?? []) {
      if (agent !== null && typeof agent === 'object') {
        states.set(agent, {
          disposer: null,
          profileId: null,
          hiddenByUs: new Set<string>(),
          availableByUs: [],
          consecutiveNotFound: 0,
          lastTurn: -1,
        })
      }
    }
  } catch {
    /* ignore */
  }

  /** 插件销毁：lift 全部限制。 */
  c.effect?.(
    () => () => {
      for (const [, st] of states) {
        if (st.disposer !== null) {
          try {
            st.disposer()
          } catch {
            /* ignore */
          }
        }
      }
      states.clear()
    },
    'dasep-auto-tool-profile: tool profile auto-switch',
  )
}

/**
 * cordis 装配入口。与 dasep-skill-guard 同款：不写 `inject: ['tools']`（避免等 tools 就绪才激活
 * 导致整个插件失效），改为在 installAutoToolProfile 内部按需读 c.tools（运行时 agent 已就绪）。
 * 若 ctx 支持 inject，则等 tools 就绪再装（更稳）；否则直接装（tools 缺失时内部 warn 降级）。
 */
export function apply(ctx: unknown): void {
  const c = ctx as MinimalCtx
  if (typeof c.inject === 'function') {
    // ⚠️ 第二个参数 = 插件自身 ctx。`system-prompt/assemble` 由 system-prompt **服务**的 ctx 派发，
    // 只有挂在插件层（与服务 ctx 同级/祖先）的监听才收得到——挂在 tools scoped ctx 上永远收不到
    // （2026-10-16 实测：pre-step / pre-execute 都正常、唯独 assemble 补刀一次都没触发，首请求仍 24 工具）。
    c.inject(['tools'], (scoped) => installAutoToolProfile(scoped, c))
    return
  }
  try {
    installAutoToolProfile(ctx, ctx)
  } catch (err) {
    log().warn('auto 工具档装配失败（退化全工具 + DSH 默认 effort）', {
      ...WHERE,
      fields: { error: String(err) },
    })
  }
}
