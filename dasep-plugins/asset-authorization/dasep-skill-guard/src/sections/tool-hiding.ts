/**
 * `hide` 决策的**执行段**：把该档配成 `hide` 的工具真正**从模型可见清单里摘除**。
 *
 * ## 为什么要单独一段
 *
 * `tools/pre-execute`（`guards.ts`）只能做到「模型看得见、一调就被拒」——模型仍会花 token
 * 尝试一个永远不可能成功的工具，还会把「被拒」写进推理链。矩阵里 `hide` 的语义比 `deny` 强
 * 一格：**根本不出现在 tool 清单里**。这需要 vendor 的 `ctx.tools.restrict({ deny })`，
 * 而它是**按 agent scope**生效的（`agent.ctx.tools.restrict`，返回一个 lift 用的 disposer），
 * 不在 `pre-execute` 的单次调用语境里，故独立成段。
 *
 * ## 时机与生命周期
 *
 * - `agent/created` → 按**当前档**为该 agent 算隐藏集合并挂限制；
 * - `sandbox-mode-store` 的档位订阅 → 切档后**立刻**重算（先 lift 旧限制，再挂新的）：
 *   只读档切到可写档，被藏起来的 `write`/`pwsh` 会重新出现；
 * - `agent/disposed` → lift 该 agent 的限制并清状态（不让 disposer 泄漏）；
 * - 插件销毁（cordis effect cleanup）→ lift 全部。
 *
 * 启动时用 `ctx.agents.list()` 兜一次既有 agent；另订阅 `tools/change` 做**补挂**（preset 的
 * 工具可能晚于 `agent/created` 注册完成；只做一次、不递归 —— 见下方 `syncing` 守卫）。
 *
 * ## 失败口径（关键）
 *
 * **任何一步失败都不抛异常、不阻断工具调用**，只打 warn 并**回落到 `guards.ts` 的硬拒**：
 * `hide` 在拦截层本来就按 `deny` 处理，所以「藏不住」只会退化成现状（模型看得见、调用被拒），
 * 不会变成「放开」。这条是为了不重演 2026-10-13「拦截器抛异常 → 工具失败 → 模型反复重试」。
 *
 * ⚠️ `tools.restrict()` 对**未注册的工具名会直接抛异常**，所以隐藏集合必须与
 * `ctx.tools.schemas(agent)` 返回的真实工具名求交集（`hiddenToolNames(matrix, mode, names)`）。
 */

import {
    getDefaultLogger,
    getSandboxMode,
    hiddenToolNames,
    isBusinessTableTool,
    loadPermissionMatrix,
    subscribeSandboxMode,
    type SandboxMode,
} from '@dasep-ai/common'

/** 只用到的面：工具服务 + 生命周期事件 + effect。结构化断言，不依赖 vendor 类型。 */
interface MinimalCtx {
    on?(event: string, listener: (...args: never[]) => unknown): unknown
    effect?(fn: () => () => void, label?: string): unknown
    agents?: { list(): readonly unknown[] }
    tools?: {
        schemas(scope?: unknown): readonly { name: string }[]
    }
}

/** agent 侧只用到的面：作用域 ctx 上的 `tools.restrict`。 */
interface AgentLike {
    ctx?: {
        tools?: { restrict(filter: { deny: readonly string[] }): () => void }
    }
}

interface HidingState {
    /** lift 本次限制（`restrict` 的返回值）；无限制时为 null。 */
    disposer: (() => void) | null
    /** 已生效的隐藏集合（排序后），用于「没变就不重挂」的幂等判断。 */
    applied: readonly string[]
}

const log = () => getDefaultLogger('dasep-skill-guard')

/** 集合比较（两侧均已排序）。 */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
}

/**
 * agent → DSH SessionId（与 `dasep-capability#sessionIdOf` 同款判定）。
 *
 * 为什么本段自己要：档位自 2026-10-29 起**按会话**存，本段为每个 agent 算隐藏集时
 * 必须知道它是哪个会话，否则又退回「全进程一个档」。
 */
function sessionIdOfAgent(agent: object): string | undefined {
    const a = agent as { id?: unknown; session?: { id?: unknown } }
    if (typeof a.id === 'string' && a.id !== '') return a.id
    const nested = a.session?.id
    return typeof nested === 'string' && nested !== '' ? nested : undefined
}

/**
 * 装配 `hide` 执行段。`ctx` 是 DSH 注入的 cordis Context（需已就绪 `tools` 服务，
 * 由装配入口的 `inject` 保证）。
 */
export function installToolHiding(ctx: unknown): void {
    const c = ctx as MinimalCtx
    const tools = c.tools
    if (tools === undefined || typeof tools.schemas !== 'function' || typeof c.on !== 'function') {
        log().warn('tools 服务未就绪，hide 决策降级为硬拒（deny 兜底仍然生效）', {
            where: 'dasep-skill-guard/tool-hiding',
        })
        return
    }

    const states = new Map<object, HidingState>()
    /** 正在同步中：此间 `tools/change`（由我们自己的 restrict 触发）不应再触发补挂。 */
    let syncing = false

    /** 该 agent 当前**应当**隐藏的工具名（与真实注册名求交集后的排序结果）。 */
    const desiredFor = (agent: object): readonly string[] => {
        const names = tools.schemas(agent).map((s) => s.name)
        const matrix = loadPermissionMatrix()
        // ⭐ 业务轴工具（查询 / 导出 / 改 / 删）不受沙箱档位管辖：即便旧运行期矩阵副本里
        // 还留着 `dasepDataWrite: hide` 这种组，也必须从隐藏集里剔掉（口径见 guards.ts 文件头）。
        // ⭐ 档位按**会话**读（2026-10-29）：员工会话可以有自己独立的档。
        return hiddenToolNames(matrix, getSandboxMode(sessionIdOfAgent(agent)) as SandboxMode, names).filter((n) => !isBusinessTableTool(n))
    }

    /** 让单个 agent 的隐藏状态与当前档一致（幂等：没变化就直接返回）。 */
    const sync = (agent: object): void => {
        const state = states.get(agent) ?? { disposer: null, applied: [] }
        states.set(agent, state)
        // 日志里的档位必须是**这个会话**的档（per-session 后一格不再代表全部）。
        const mode = getSandboxMode(sessionIdOfAgent(agent))

        let desired: readonly string[]
        try {
            desired = desiredFor(agent)
        } catch (err) {
            // schemas() 异常（agent 正在销毁等）：保持现状，不打断任何调用。
            log().warn('读取 agent 工具清单失败，hide 保持现状', {
                where: 'dasep-skill-guard/tool-hiding#sync',
                fields: { error: String(err) },
            })
            return
        }
        if (sameSet(state.applied, desired)) return

        // 先摘旧限制：切档（如只读 → 可写）必须让被藏的工具重新出现。
        if (state.disposer !== null) {
            try {
                state.disposer()
            } catch (err) {
                log().warn('解除旧的工具隐藏失败（继续挂新集合）', {
                    where: 'dasep-skill-guard/tool-hiding#sync',
                    fields: { error: String(err) },
                })
            }
            state.disposer = null
        }
        state.applied = []

        if (desired.length === 0) return

        const agentTools = (agent as AgentLike).ctx?.tools
        const restrict = agentTools?.restrict
        if (agentTools === undefined || typeof restrict !== 'function') {
            log().warn('agent 作用域不可用（agent.ctx.tools.restrict 缺失），hide 降级为硬拒', {
                where: 'dasep-skill-guard/tool-hiding#sync',
                fields: { mode, wanted: desired.length },
            })
            return
        }
        try {
            // 传裸函数调用：restrict 内部用 this.ctx 解析作用域，解构会丢 this。
            const disposer = restrict.call(agentTools, { deny: [...desired] })
            state.disposer = disposer
            state.applied = desired
            log().info('hide 生效：已从模型可见清单摘除工具', {
                where: 'dasep-skill-guard/tool-hiding#sync',
                fields: { mode, count: desired.length, tools: desired },
            })
        } catch (err) {
            // 未注册名 / 保留名等：回落到 guards.ts 的 deny（模型仍调不到）。
            log().warn('hide 失败：工具未能隐藏，已回落为硬拒', {
                where: 'dasep-skill-guard/tool-hiding#sync',
                fields: { mode, wanted: desired, error: String(err) },
            })
        }
    }

    const syncAll = (): void => {
        syncing = true
        try {
            for (const agent of states.keys()) sync(agent)
        } finally {
            syncing = false
        }
    }

    const forget = (agent: object): void => {
        const state = states.get(agent)
        if (state === undefined) return
        states.delete(agent)
        if (state.disposer !== null) {
            try {
                state.disposer()
            } catch {
                // agent 销毁路径，限制层随之消失，忽略。
            }
        }
    }

    c.on('agent/created', ((payload: { agent?: object }) => {
        const agent = payload?.agent
        if (agent === undefined || agent === null) return
        states.set(agent, { disposer: null, applied: [] })
        sync(agent)
    }) as never)

    c.on('agent/disposed', ((payload: { agent?: object }) => {
        if (payload?.agent !== undefined && payload.agent !== null) forget(payload.agent)
    }) as never)

    // 补挂：preset 的工具可能晚于 agent/created 注册完成（此时 schemas 还是空的）。
    // 我们自己的 restrict 也会发 tools/change —— 用 syncing 守卫避免递归。
    c.on('tools/change', (() => {
        if (syncing) return
        if (states.size === 0) return
        queueMicrotask(() => {
            if (!syncing) syncAll()
        })
    }) as never)

    // 切档：立刻让「隐藏集」跟着变（只读↔可写↔完全访问）。
    // 只重算该会话（sessionId 有值）或全部（默认档变了）——syncAll 是幂等的，成本可忽略，
    // 但日志要能区分「谁切的档」。
    const unsubscribe = subscribeSandboxMode((mode, sessionId) => {
        log().info('档位变化，重算工具隐藏集合', {
            where: 'dasep-skill-guard/tool-hiding#subscribeSandboxMode',
            fields: { mode, sessionId: sessionId ?? '（默认档）', agents: states.size },
        })
        syncAll()
    })

    // 启动兜底：插件晚于已有 agent 载入时补挂一次。
    // ⚠️ `ctx.agents` 需要 cordis `inject('agents')` 才能读；装配入口（host/dasep-skill-guard.ts）
    // 只注入了 tools。未注入时 cordis Proxy 读取会抛 `cannot get property "agents" without inject`
    // —— 这是**正常降级**（既有会话靠 tools/change 补挂、新会话走 agent/created），不再是异常：
    // 降为 debug 级，消除每次 DSH 启动都打 warn 的噪音（2026-10-16）。
    try {
        let existing: readonly unknown[] = []
        try {
            existing = (c as { agents?: { list(): readonly unknown[] } }).agents?.list() ?? []
        } catch {
            existing = []
        }
        for (const agent of existing) {
            if (agent !== null && typeof agent === 'object') {
                states.set(agent, { disposer: null, applied: [] })
            }
        }
        syncAll()
    } catch (err) {
        log().debug?.('枚举既有 agent 失败（hide 对新会话仍生效）', {
            where: 'dasep-skill-guard/tool-hiding#install',
            fields: { error: String(err) },
        })
    }

    c.effect?.(() => () => {
        unsubscribe()
        for (const agent of [...states.keys()]) forget(agent)
    }, 'dasep-skill-guard: tool hiding')
}
