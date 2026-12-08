/**
 * 「引用已收回任务 + 空指令重试」→ 弹负责人选择框 的进程级注册表（2026-12-08）。
 *
 * 为什么用注册表而不是直接注入：
 *  - 信号产生方是 **employee-rpc.ts**（群聊消息落库后判定「引用历史任务 + 重试」，
 *    手里只有任务板 store，没有问询通道 / 建人 / 投喂能力）；
 *  - 处置方是 **index.ts 的 apply**（装配了 chooser：任务板、mailbox、员工/团队 store、
 *    askUserQuestion 全套）。
 * 两处属于同一进程的不同装配点，互相拿不到对方依赖 —— 沿用 `employee-task-attempt-hook`
 * 同款「模块级单例」解法：apply 时注册，employee-rpc 构造消息时转发。
 *
 * 未注册时 hook 为 undefined：重试消息照旧走原链路（降级安全）。
 */

/** 一次「引用已收回任务 + 重试」事件（由 employee-rpc 构造）。 */
export interface TaskRetryChooserEvent {
    teamId: string
    /** 被引用的历史任务（当前应处于待认领 pending —— 刚被收回）。 */
    taskId: string
    taskTitle: string
    /**
     * 该任务收回前的执行人（`lastReclaimOwnerId`）。选择框超时未作答时，
     * 系统自动把原任务重新 claim 回这个人继续跑；为空则保持待认领并如实播报。
     */
    previousOwnerId: string | null
    /** 真人这条消息的发言人（选择框抬头 / 播报口径）。 */
    senderName: string
    /** 团队管家（选择框建单闸门 / 派活回执口径）。 */
    leadEmployeeId: string
}

export type TaskRetryChooserHook = (event: TaskRetryChooserEvent) => void | Promise<void>

let current: TaskRetryChooserHook | undefined

/** 注册实现（index.ts 的 apply 里调用；重复调用以最后一次为准）。 */
export function setTaskRetryChooserHook(hook: TaskRetryChooserHook | undefined): void {
    current = hook
}

/** 取当前实现（未注册返回 undefined）。 */
export function getTaskRetryChooserHook(): TaskRetryChooserHook | undefined {
    return current
}
