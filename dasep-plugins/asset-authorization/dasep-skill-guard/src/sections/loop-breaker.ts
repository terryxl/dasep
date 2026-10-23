/**
 * 工具调用循环护栏（健壮性兜底，与权限判定正交）。
 *
 * ## 为什么需要
 *
 * vendor 的 agent-loop 是裸奔的 `while(true)`：没有单回合步数上限、没有重复调用检测
 * （见 `.workbuddy/memory/2026-10-14.md` 的 write→read 无限循环取证）。弱模型（如
 * intern-s1 采样退化）拿到工具结果后不认「已成功」，会反复调用同工具，烧 token 直到用户手动打断。
 *
 * 这一层在 `tools/pre-execute` 对每个工具调用做一次**纯内存**、**无副作用**的检查，命中即
 * 返回 `{ kind: 'deny', reason }`，把「检测到循环，请停止」作为工具结果回给模型，跳出循环。
 *
 * ## 检测策略（针对截图里 write 16 / read 15 交替循环设计）
 *
 * 纯「连续相同参数」检测抓不到**交替循环**（write→read→write→read 的相邻 key 不同）。
 * 故采用**周期循环检测**：维护本回合最近 N 次调用的「工具名 + 规范化参数」序列，若出现
 * 长度 ≤ PERIOD_MAX 的循环节重复 ≥ CYCLE_REPEATS 次（如 [write,read]×3），即判定循环。
 * 同时用**单回合调用数硬上限**兜底极端的非周期狂调。
 *
 * ## 状态边界
 *
 * - 周期检测 / 硬上限计数都按「会话 + 回合」维度：`agent/pre-step` 的 `turn` 号变化时重置
 *   本回合历史（避免跨回合误累积）；`agent/disposed` 清理会话级状态（防长跑进程无界增长）。
 * - 无 `sessionId`（取不到 agent.id）时无法区分会话 → **放行**，不做任何检测（宁可漏判也不误伤）。
 * - 全部纯内存，进程重启即清零；任意异常都按「放行」处理，绝不阻断正常工具调用。
 */

import { getDefaultLogger } from '@dasep-ai/common'

// ── 可调参数（常量，后续如需接 config 在此暴露） ──────────────────────────────
const HISTORY_LIMIT = 24 // 本回合保留的最近调用序列长度
const PERIOD_MAX = 6 // 可检测的循环节最大长度
const CYCLE_REPEATS = 3 // 循环节至少重复多少次才判定为循环
const TURN_CALL_LIMIT = 50 // 单回合工具调用硬上限（兜底非周期狂调）

interface LoopState {
    /** 当前回合号（来自 agent/pre-step）；null 表示尚未观察到 pre-step。 */
    turn: number | null
    /** 本回合最近的调用 key 序列。 */
    history: string[]
    /** 本回合累计工具调用数（用于硬上限）。 */
    turnCalls: number
}

const states = new Map<string, LoopState>()
const latestTurn = new Map<string, number>()

/** pre-step payload 形状是否已核对过（只打一次，避免每个 step 刷屏）。 */
let turnShapeLogged = false
/** 放行分支（sessionId 缺失）是否已警告过（限频：只留痕一次）。 */
let noSessionWarned = false

const log = () => getDefaultLogger('dasep-skill-guard')

/** 把任意参数归一化为可比较、与 key 顺序无关的稳定字符串。 */
function stableKey(name: string, args: unknown): string {
    let norm: string
    try {
        norm = JSON.stringify(sortObjectKeys(args))
    } catch {
        norm = String(args)
    }
    return `${name}#${norm}`
}

/** 递归对对象 key 排序（数组顺序保留，因为工具参数顺序通常有语义）。 */
function sortObjectKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortObjectKeys)
    if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>
        const sorted: Record<string, unknown> = {}
        for (const k of Object.keys(obj).sort()) sorted[k] = sortObjectKeys(obj[k])
        return sorted
    }
    return value
}

/**
 * 从 agent/pre-step 载荷里取会话 id 与回合号（与 turn-grants.ts 同口径：agent.id = SessionId）。
 *
 * ⚠️ turn 两层兼容：vendor 的 preStep payload 形状实测不确定（auto-tool-profile 同处必须写
 * `payload.turn ?? payload.position.turn` 并专加日志核对），这里同样兼容顶层与 position 两层；
 * 两处都拿不到 → 回合边界无法记录（保守：turn 恒 null → 本回合历史不重置、跨回合累计，
 * 周期检测更敏感而非失效；不误伤正常调用）。
 */
function sessionAndTurn(payload: unknown): { sessionId?: string; turn?: number } {
    const raw = payload as { agent?: unknown; turn?: unknown; position?: { turn?: unknown } } | undefined
    const agent = raw?.agent
    const id = (agent as { id?: unknown } | undefined)?.id
    const topTurn = raw?.turn
    const positionTurn = raw?.position?.turn
    const turn =
        typeof topTurn === 'number' && Number.isFinite(topTurn)
            ? topTurn
            : typeof positionTurn === 'number' && Number.isFinite(positionTurn)
              ? positionTurn
              : undefined
    return {
        sessionId: typeof id === 'string' && id !== '' ? id : undefined,
        turn,
    }
}

/** agent/pre-step：记录该会话当前回合号，供 pre-execute 判定回合边界。 */
export function noteLoopTurn(sessionId: string | undefined, turn: unknown): void {
    if (!sessionId) return
    if (typeof turn === 'number' && Number.isFinite(turn)) latestTurn.set(sessionId, turn)
}

/** agent/disposed：清理会话级状态，避免长跑进程无界增长。 */
export function clearLoopState(sessionId: string | undefined): void {
    if (!sessionId) return
    states.delete(sessionId)
    latestTurn.delete(sessionId)
}

export interface LoopCheck {
    blocked: boolean
    reason?: string
}

/**
 * 检查本次工具调用是否构成循环 / 超额。
 * 同时会**推进内部计数状态**（history / turnCalls），调用方无需关心状态维护。
 */
export function checkLoop(sessionId: string | undefined, name: string, args: unknown): LoopCheck {
    if (!sessionId) {
        // 2026-10-16 诊断：取不到会话 id（exec.agent.id 缺失）→ 周期检测对本会话失效。
        // 历史上这里静默放行、没有任何日志，是「write→read 循环 9 分钟不拦」的疑点路径之一。
        // 限频留痕一次（高频调用不刷屏），配合 pre-step 的 turn 形状日志可区分两条失效路径。
        if (!noSessionWarned) {
            noSessionWarned = true
            log().warn('循环护栏放行：取不到会话 id（exec.agent.id 缺失），周期检测对该会话失效', {
                where: 'dasep-skill-guard/loop-breaker#checkLoop',
                fields: { tool: name },
            })
        }
        return { blocked: false } // 无法区分会话 → 放行
    }

    let st = states.get(sessionId)
    const turn = latestTurn.get(sessionId) ?? null
    if (!st) {
        st = { turn, history: [], turnCalls: 0 }
        states.set(sessionId, st)
    }
    // 回合边界：turn 变化（含首个 pre-step）重置本回合历史与计数。
    if (turn !== st.turn) {
        st.turn = turn
        st.history = []
        st.turnCalls = 0
    }

    st.turnCalls += 1
    const key = stableKey(name, args)
    st.history.push(key)
    if (st.history.length > HISTORY_LIMIT) st.history.shift()

    // 1) 周期循环检测：末尾寻找 period p∈[1,PERIOD_MAX]，使最后 CYCLE_REPEATS*p 个 key
    //    等于某长度为 p 的循环节重复 → 判定循环。
    const h = st.history
    for (let p = 1; p <= PERIOD_MAX; p++) {
        const len = p * CYCLE_REPEATS
        if (h.length < len) continue
        const tail = h.slice(h.length - len)
        const pattern = tail.slice(0, p)
        let repeats = true
        for (let rep = 1; rep < CYCLE_REPEATS; rep++) {
            const seg = tail.slice(rep * p, rep * p + p)
            for (let i = 0; i < p; i++) {
                if (seg[i] !== pattern[i]) {
                    repeats = false
                    break
                }
            }
            if (!repeats) break
        }
        if (repeats) {
            return {
                blocked: true,
                reason:
                    `检测到重复调用循环：工具（如 ${name}）已周期性重复 ${CYCLE_REPEATS} 次以上而无进展。` +
                    `请停止调用工具，直接基于已有信息向用户总结结果；若必须继续，请换一种不重复的方式推进任务。`,
            }
        }
    }

    // 2) 单回合硬上限兜底。
    if (st.turnCalls > TURN_CALL_LIMIT) {
        return {
            blocked: true,
            reason:
                `本次会话同一回合内工具调用次数已达上限（${TURN_CALL_LIMIT}）。` +
                `请停止调用工具，直接向用户总结当前进展与结果。`,
        }
    }

    return { blocked: false }
}

/** 装配循环护栏的事件订阅（与 guards.ts 同进程，共享 states 单例）。 */
export function installLoopBreaker(ctx: unknown): void {
    const c = ctx as { on?: (event: string, listener: (...args: never[]) => unknown) => unknown }
    if (typeof c.on !== 'function') {
        log().warn('ctx 不支持事件订阅，循环护栏不可用（退化为不拦截）', { where: 'dasep-skill-guard/loop-breaker' })
        return
    }

    // agent/pre-step 是瀑布：必须把 next() 结果原样返回，否则回合装配被截断。
    c.on('agent/pre-step', (async (payload: unknown, next?: () => Promise<unknown>) => {
        try {
            const { sessionId, turn } = sessionAndTurn(payload)
            // 2026-10-16 诊断：周期检测依赖 sessionId/turn 能取到；两条静默失效路径
            // （exec.agent.id 取不到 / turn 形状不是顶层数字）都会让累积历史异常。
            // 这里打一次 payload 形状核对（区分「agent 取不全」还是「turn 形状不对」）。
            if (!turnShapeLogged) {
                turnShapeLogged = true
                log().info('循环护栏 pre-step payload 形状核对', {
                    where: 'dasep-skill-guard/loop-breaker#agent-pre-step',
                    fields: {
                        sessionId,
                        turn,
                        payloadKeys: Object.keys(payload as object),
                    },
                })
            }
            noteLoopTurn(sessionId, turn)
        } catch (err) {
            // 记录失败绝不影响回合装配。
            log().warn('记录循环护栏回合数失败（退化为不重置）', {
                where: 'dasep-skill-guard/loop-breaker#agent-pre-step',
                fields: { error: String(err) },
            })
        }
        return typeof next === 'function' ? next() : undefined
    }) as never)

    // agent/disposed：清理会话级状态。
    c.on('agent/disposed', ((payload: unknown) => {
        try {
            const { sessionId } = sessionAndTurn(payload)
            clearLoopState(sessionId)
        } catch {
            // 销毁路径忽略。
        }
    }) as never)
}
