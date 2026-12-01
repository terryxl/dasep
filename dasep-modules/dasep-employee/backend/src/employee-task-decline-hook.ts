/**
 * 任务会话「员工明确拒接」钩子的进程级注册表（2026-12-01）。
 *
 * 为什么用注册表而不是直接注入：
 *  - 信号产生方是 **employee-assembly / employee-reply**（回写链路，只有回复与窄 taskBoard 接口）；
 *  - 而「回收任务 → 播报 → 弹真人选人问询 → 改派/建人」需要任务板 store、mailbox、
 *    employeeStore / teamStore、建员工能力与用户问询通道 —— 这些只在 **index.ts 的 apply** 里装配。
 * 两处属于同一进程的两个插件实例，互相拿不到对方依赖 —— 与 `employee-task-attempt-hook`
 * 同款解法：模块级单例，apply 时注册、回写链路触发。
 *
 * 未注册时钩子为 undefined：回写链路照旧，只是拒接不立即处置（仍靠 SLA 到点回收）。
 */
import type { TaskDeclineEvent } from './employee-reply.ts'

export type TaskDeclineHook = (event: TaskDeclineEvent) => void

let current: TaskDeclineHook | undefined

/** 注册实现（index.ts 的 apply 里调用；重复调用以最后一次为准）。 */
export function setTaskDeclineHook(hook: TaskDeclineHook | undefined): void {
    current = hook
}

/** 取当前实现（未注册返回 undefined）。 */
export function getTaskDeclineHook(): TaskDeclineHook | undefined {
    return current
}
