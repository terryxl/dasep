/**
 * 回合级授权记忆的**边界维护段**：把「用户批准的授权只在当前回合有效」这件事落到实处。
 *
 * ## 为什么需要单独一段
 *
 * `guards.ts` 在每次 `tools/pre-execute` 读 `hasGrant(sessionId, source)` 决定「这一格本回合
 * / 本会话是否已获批准」。但**回合什么时候结束**，只有 agent 循环自己知道 —— 于是这一段订阅
 * `agent/pre-step`，用它的载荷把「当前回合号」写进 `approval-store`：
 *
 *   agent/pre-step({ agent, turn, step })  →  noteTurn(agent.id, turn)
 *                                              └─ turn 变化 ⇒ 清空该会话**回合级**格子集合
 *
 * 于是语义就是用户要的那条：**一次授权覆盖本回合内同格（同一工具组 / 命令类 / 保护路径）的
 * 后续询问；用户下一条消息（新回合）重新开始询问。**
 *
 * ⚠️ 2026-11-10 起多了一档「始终允许」（会话级记忆）：`noteTurn` **不清**它，
 * `agent/disposed` → `clearTurnMarks` 才清。所以本文件也负责「本会话」的生命周期边界，
 * 不要把 `noteTurn` 改成清空全部授权表 —— 那会让第三个选项退化成「本回合允许」。
 *
 * ## 为什么用 `agent/pre-step`
 *
 * 它是 vendor 暴露的、**载荷里带 `turn` 号**的钩子（`core/agent/src/runtime-types.ts`：
 * `{ agent, messages, turn, step, signal }`），且**每个 step 都会来一次**。后者很关键：
 * 同一个回合里多个 step（模型多次工具调用）`turn` 号不变，`noteTurn` 幂等 —— 授权不会被
 * 自己回合的后续 step 冲掉。`turn/start` 那类是**会话日志事件**（`session.append`），
 * 不是 cordis 瀑布，挂不上。
 *
 * ## 失败口径
 *
 * 这个监听器挂在**每个回合的装配路径**上，出错会连累模型请求本身 ⇒ **只允许静默 + warn**：
 * `noteTurn` 包在 try 里，任何异常都不影响 `next()`（授权记忆退化成「每次都问」，不会更松）。
 */

import { clearTurnMarks, getDefaultLogger, noteTurn } from '@dasep-ai/common'

/** 只用到的面：事件订阅。结构化断言，不依赖 vendor 类型。 */
interface MinimalCtx {
    on?(event: string, listener: (...args: never[]) => unknown): unknown
}

const log = () => getDefaultLogger('dasep-skill-guard')

/** 从 pre-step 载荷里取会话 id（agent.id = SessionId）。 */
function sessionIdOf(payload: unknown): string | undefined {
    const agent = (payload as { agent?: unknown } | undefined)?.agent
    const id = (agent as { id?: unknown } | undefined)?.id
    return typeof id === 'string' && id !== '' ? id : undefined
}

/** 装配回合边界维护段（与 `guards.ts` 同进程：共享同一个 `approval-store` 单例）。 */
export function installTurnGrants(ctx: unknown): void {
    const c = ctx as MinimalCtx
    if (typeof c.on !== 'function') {
        log().warn('ctx 不支持事件订阅，回合级授权记忆不可用（退化为每次询问）', {
            where: 'dasep-skill-guard/turn-grants',
        })
        return
    }

    // `agent/pre-step` 是**瀑布**：必须把 next() 的结果原样返回，否则回合装配被截断。
    c.on('agent/pre-step', (async (payload: unknown, next?: () => Promise<unknown>) => {
        try {
            const sessionId = sessionIdOf(payload)
            const turn = (payload as { turn?: unknown } | undefined)?.turn
            if (sessionId !== undefined && typeof turn === 'number') {
                noteTurn(sessionId, turn)
            }
        } catch (err) {
            // 绝不能因为记录回合号失败而打断回合装配。
            log().warn('记录回合号失败（本回合授权记忆不可用，退化为每次询问）', {
                where: 'dasep-skill-guard/turn-grants#agent-pre-step',
                fields: { error: String(err) },
            })
        }
        return typeof next === 'function' ? next() : undefined
    }) as never)

    // 会话结束：丢掉该会话的记忆，避免长跑进程里无界增长。
    c.on('agent/disposed', ((payload: unknown) => {
        try {
            const sessionId = sessionIdOf(payload)
            if (sessionId !== undefined) clearTurnMarks(sessionId)
        } catch {
            // 销毁路径，忽略。
        }
    }) as never)
}
