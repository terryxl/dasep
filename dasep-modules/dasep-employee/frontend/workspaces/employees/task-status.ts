import type { TeamTaskWire } from './services/employee.rpc'

/**
 * 任务「阶段」的唯一判定口径。
 *
 * 为什么要抽这一层（2026-11-01）：验收态 / 派发态都是**叠在 `status` 上的一层标注**
 * （`review_state`、`dispatch_state`），而不是第 4、第 5 种 `status` —— 所以任何只看 `status`
 * 的地方都会把「待验收」说成「进行中」、「待派发」说成「待认领」、「打回返工」说成普通的「进行中」。
 * 任务板、任务详情页、侧栏任务浮层各有一份映射时，必然只改一处、漏两处，
 * 于是同一条任务在三个地方显示三个说法。
 *
 * 这里只做语义判定，不碰样式：各组件自己的 `module.scss` 类名不同，
 * 由调用方把 phase 映射到自己的类，避免把 CSS Modules 的类名绑进公共判定。
 */
export type TaskPhase = 'cancelled' | 'dead_letter' | 'submitted' | 'dispatch' | 'waiting' | 'rework' | 'pending' | 'in_progress' | 'completed'

/**
 * 阶段判定。优先级按「谁在等谁」排：
 *   叫停 / 死信（终态） > 待验收（人等员工交的活已在手） > 待派发（人等点头才开工）
 *   > 等待答复（员工等人回话，SLA 已暂停） > 待认领 > 返工中 > 进行中 > 已完成。
 *
 * 2026-11-07：`status` 已是独立终态值，但 `cancelledAt` 仍兼容旧库渲染判据，两者都认。
 */
export function taskPhase(
  t: Pick<TeamTaskWire, 'cancelledAt' | 'status' | 'reviewState' | 'dispatchState'> & { askState?: 'waiting' | null },
): TaskPhase {
  if (t.status === 'dead_letter') return 'dead_letter'
  if (t.status === 'cancelled' || t.cancelledAt !== null) return 'cancelled'
  // 待验收：员工已交付、人还没点头。此时 status 仍是 in_progress（人该动的态，SLA 不催）。
  if (t.reviewState === 'submitted') return 'submitted'
  // 待派发：Lead 提了草案、人还没点头。此时 status 仍是 pending —— 但它**不是**「待认领」，
  // 谁也不能去认领（claim 有守卫），说成「待认领」会让人以为员工没动静。
  if (t.status === 'pending' && t.dispatchState === 'proposed') return 'dispatch'
  if (t.status === 'pending') return 'pending'
  // 等待答复：员工卡住了、把人问住，任务挂起（SLA 暂停）。说成「进行中」会让真人以为
  // 活在他那儿正常推进，其实就是没人回他一句话 —— 这是最该被发现的一种「停」。
  if (t.status === 'in_progress' && t.askState === 'waiting') return 'waiting'
  if (t.status === 'in_progress') return t.reviewState === 'rejected' ? 'rework' : 'in_progress'
  return 'completed'
}

/** 统一中文文案（看板 / 详情 / 侧栏共用，避免同一个态出现两种说法）。 */
export const TASK_PHASE_LABEL: Record<TaskPhase, string> = {
  cancelled: '已叫停',
  dead_letter: '已转死信',
  submitted: '待验收',
  dispatch: '待派发',
  waiting: '等待答复',
  rework: '返工中',
  pending: '待认领',
  in_progress: '进行中',
  completed: '已完成',
}
