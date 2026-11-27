/**
 * 「汇总任务」容器（2026-11-26 用户口径）。
 *
 * ## 用户诉求
 *
 * 真人一句话派了 5 件事，任务板里应该看到**一个任务**（对应他那句话），下面挂 5 个子任务 ——
 * 而不是 5 条互不相干的平级行（此前就是这个样子，看着像「我提了 5 个需求」）。
 *
 * ## 做法
 *
 * `task_assign` 一次派 ≥2 条时自动建一条**父容器任务**：负责人 = 派活的 Lead 自己，
 * 立刻 claim 成 in_progress（容器不开工，但要脱离 pending 扫描，否则「待开工老化」会把它
 * 当成漏投喂的任务重新投给 Lead），子任务用 `parentTaskId` 挂上去。
 *
 * ## 为什么用 checkpoint.stage 标识而不是加列
 *
 * 容器不是新的 status（它确实是 in_progress 的一层标注，和 reviewState/askState 同构），
 * 也不该进 SLA：它本身没有可交付的东西，催催办只会给 Lead 刷噪音。用现成的
 * `TeamTaskCheckpoint.stage` 做标记，零 schema 变更、老库无迁移。
 *
 * ## 收口
 *
 * 子任务全部到终态（completed / cancelled / dead_letter）时，在 `unblockDependents`
 * 里把父容器置 completed（见 employee-task-settle.ts）。
 */

/** checkpoint.stage 的容器取值（写死在常量里，别在别处手拼字符串）。 */
export const TASK_CONTAINER_STAGE = 'container'

/** 这条任务是「汇总容器」（不认领、不催办、不验收，只按子任务进度收口）。 */
export function isContainerTask(task: { checkpoint?: { stage?: string } | null }): boolean {
    const stage = task.checkpoint?.stage
    return stage === TASK_CONTAINER_STAGE
}
