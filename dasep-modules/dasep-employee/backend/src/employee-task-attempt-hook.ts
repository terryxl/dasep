/**
 * 任务会话「一轮结束」钩子的进程级注册表（2026-11-26）。
 *
 * 为什么用注册表而不是直接注入：
 *  - 终态信号的产生方是 **employee-assembly**（plugin 的 session/event 监听，构造 ReplySinkDeps 的地方）；
 *  - 而「写执行历史 → 失败自动重试 → 耗尽退回待认领」需要 mailbox 投喂、任务板 store、群播报，
 *    这些只在 **index.ts 的模块 apply** 里装配。
 * 这两处属于同一个进程的两个插件实例，互相拿不到对方依赖 —— 与 `employee-running-turns`
 * 的「进程内唯一实例」同款解法：模块级单例，apply 时注册、assembly 构造 deps 时转发。
 *
 * 未注册时钩子为 undefined：回写链路照旧，只是不记执行历史（降级安全）。
 */
import type { TaskTurnEndEvent } from './employee-reply.ts'

export type TaskTurnEndHook = (event: TaskTurnEndEvent) => void | Promise<void>

let current: TaskTurnEndHook | undefined

/** 注册实现（index.ts 的 apply 里调用；重复调用以最后一次为准）。 */
export function setTaskTurnEndHook(hook: TaskTurnEndHook | undefined): void {
    current = hook
}

/** 取当前实现（未注册返回 undefined）。 */
export function getTaskTurnEndHook(): TaskTurnEndHook | undefined {
    return current
}
