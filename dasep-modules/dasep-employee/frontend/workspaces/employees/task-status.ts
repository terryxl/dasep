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
export type TaskPhase = 'cancelled' | 'dead_letter' | 'submitted' | 'dispatch' | 'waiting' | 'rework' | 'blocked' | 'assigned' | 'pending' | 'in_progress' | 'completed'

/**
 * 阶段判定。优先级按「谁在等谁」排：
 *   叫停 / 死信（终态） > 待验收（人等员工交的活已在手） > 待派发（人等点头才开工）
 *   > 等待前置（串行链，等前面的任务完成） > 等待答复（员工等人回话，SLA 已暂停）
 *   > 待认领 > 返工中 > 进行中 > 已完成。
 *
 * 2026-11-07：`status` 已是独立终态值，但 `cancelledAt` 仍兼容旧库渲染判据，两者都认。
 * 2026-12-04：新增「等待前置」——带 `blockedBy` 的串行子任务已经有负责人，不该被说成
 *   「没人接的待认领」。`task_assign` 对这类子任务刻意先不认领（`notified:'deferred'`），
 *   前置任务一完成就由 `unblockDependents()` 自动认领开工。
 */
export function taskPhase(
  t: Pick<TeamTaskWire, 'cancelledAt' | 'status' | 'reviewState' | 'dispatchState'> & {
    askState?: 'waiting' | null
    /** 前置依赖任务 id（wire 里本来就有；这里设为可选以兼容测试里的字面量 fixture）。 */
    blockedBy?: string[]
    ownerId?: string | null
  },
): TaskPhase {
  if (t.status === 'dead_letter') return 'dead_letter'
  if (t.status === 'cancelled' || t.cancelledAt !== null) return 'cancelled'
  // 待验收：员工已交付、人还没点头。此时 status 仍是 in_progress（人该动的态，SLA 不催）。
  if (t.reviewState === 'submitted') return 'submitted'
  // 待派发：Lead 提了草案、人还没点头。此时 status 仍是 pending —— 但它**不是**「待认领」，
  // 谁也不能去认领（claim 有守卫），说成「待认领」会让人以为员工没动静。
  if (t.status === 'pending' && t.dispatchState === 'proposed') return 'dispatch'
  // 等待前置（2026-12-04）：串行链上的子任务，负责人已指派、还没开工，是在等前置任务收口。
  // 判据必须同时要「有负责人」+「有前置依赖」：只有依赖没负责人 = 真·待认领，只有负责人没依赖
  // = 已指派但没人认领（也是待认领），都不能算「等待前置」。
  if (t.status === 'pending' && (t.ownerId ?? null) !== null && (t.blockedBy?.length ?? 0) > 0) return 'blocked'
  // 已指派待开工（2026-12-05）：负责人已经定了、也没有前置依赖，只是还没人点认领。
  // 这和「待认领」（ownerId 为空、谁都可以接）是两回事，不能混用一个文案。
  if (t.status === 'pending' && (t.ownerId ?? null) !== null) return 'assigned'
  if (t.status === 'pending') return 'pending'
  // 等待答复：员工卡住了、把人问住，任务挂起（SLA 暂停）。说成「进行中」会让真人以为
  // 活在他那儿正常推进，其实就是没人回他一句话 —— 这是最该被发现的一种「停」。
  if (t.status === 'in_progress' && t.askState === 'waiting') return 'waiting'
  if (t.status === 'in_progress') return t.reviewState === 'rejected' ? 'rework' : 'in_progress'
  return 'completed'
}

/** 终态：已完成 / 已叫停 / 已转死信（不再算「执行中」，归到历史任务）。 */
export function isTerminalPhase(phase: TaskPhase): boolean {
  return phase === 'completed' || phase === 'cancelled' || phase === 'dead_letter'
}

/** 统一中文文案（看板 / 详情 / 侧栏共用，避免同一个态出现两种说法）。 */
export const TASK_PHASE_LABEL: Record<TaskPhase, string> = {
  cancelled: '已叫停',
  dead_letter: '已转死信',
  submitted: '待验收',
  dispatch: '待派发',
  waiting: '等待答复',
  rework: '返工中',
  blocked: '等待前置',
  assigned: '待开工',
  pending: '待认领',
  in_progress: '进行中',
  completed: '已完成',
}

/**
 * 状态悬浮说明（2026-12-03）：每个状态都要说清「现在在等谁 / 为什么停在这」和「真人下一步怎么做」。
 *
 * 放这里而不是各组件里：看板 / 详情 / 侧栏 / 审计都读同一份，避免同一个状态四种解释。
 * 文案按后端真实状态机写——`dead_letter` 是终态且不能再改派（employee-task-reassign 会拒绝），
 * `submitted` / `dispatch` / `waiting` 的 status 分别仍是 in_progress / pending / in_progress，
 * 只是叠了一层标注；说错一句就会让人去点一个根本不存在的按钮。
 */
export interface TaskPhaseHelp {
  /** 这个状态到底是什么意思（人话，不堆字段名）。 */
  meaning: string
  /** 真人现在该做什么（对应界面上真实存在的按钮 / tab）。 */
  next: string
}

export const TASK_PHASE_HELP: Record<TaskPhase, TaskPhaseHelp> = {
  cancelled: {
    meaning: '任务已终止，不会再执行。常见原因：真人点了「叫停」，或它的前置任务被叫停/转死信后被连带叫停；员工手上正在跑的轮次会被打断。',
    next: '叫停不可逆，不用等它自己恢复。还要做就在群里重新派一条；想查谁叫停的，点「审计」看操作记录。',
  },
  dead_letter: {
    meaning: '自动处理失败到上限，系统已停止重试：瞬态失败重试 3 次仍不成、业务错误（参数/权限/逻辑），或超时被连续回收 3 次仍未完成。它不会再自动跑，也不会解锁后继任务，需真人介入。',
    next: '点「查看」看失败原因、点「审计」看调用链；修好环境或前置条件后让管家重新派一条新任务。这条死信本身不能改派（后端会拒绝）。',
  },
  submitted: {
    meaning: '员工已交付、真人还没点头。任务状态仍是进行中，但 SLA 已停止催办——球在你手里。',
    next: '点「产物」看交付文件：满意点「通过」，任务结算并解锁后继串行任务；不满意点「打回」并写清原因，员工会返工。',
  },
  dispatch: {
    meaning: '管家拆好了派发草案，等你点头才开工。此时任务还没认领，谁也不能抢跑（认领有守卫）。',
    next: '人选中就点「批准」放行并叫醒负责人；人不对口点「建人」按任务内容新建员工来接；不认可点「驳回」并写原因给管家。',
  },
  waiting: {
    meaning: '员工干活时被卡住，向你或管家提了问题，任务已挂起、SLA 暂停计时。它不是正常的「进行中」——没人答就一直停着。',
    next: '到「待答复」tab 或任务详情里回答他的问题，答复后会自动恢复计时并叫他继续；问题正文在详情页。',
  },
  rework: {
    meaning: '上次交付被真人打回，员工正在按你写的原因返工。它仍是进行中，SLA 继续计时；返工不计入失败重试次数。',
    next: '等员工重新交付后会再回到「待验收」。急的话点「对话」补充要求；打回原因写得越具体，返工越准。',
  },
  blocked: {
    meaning: '负责人已经指派好了，但这条任务是串行链上的一环，要等它前面的任务完成才会自动开工。派活时对带前置依赖的子任务刻意先不认领，前置一收口就会自动解锁并叫醒负责人——不是没人接，也不是卡住了。',
    next: '不用操作，也不用重新派人或 @ 催。想看为什么还没动，点「查看」打开任务详情里的依赖链；前面的任务一完成，这条会自动变成「进行中」。',
  },
  assigned: {
    meaning: '负责人已经指派好了（负责人列有名字），只是还没点认领开工。它和「待认领」不同：待认领是真没人接、负责人列为空；这条已经有人负责，只是还没动手。',
    next: '等负责人开工即可；急用可在详情页点「对话」催他。超过时限会被 SLA 催办并自动回收。',
  },
  pending: {
    meaning: '任务已发布但**负责人列为空**，还没有员工认领。注意和「待派发」的区别：那是管家草案等人批准；和「等待前置 / 待开工」也不同，那两条已经有负责人。群调度者（管家）不是执行人，不算负责人。',
    next: '等员工自行认领；急用可在群里 @ 指定员工，或用「发布任务」重新指派。超过时限会被 SLA 催办并自动回收。',
  },
  in_progress: {
    meaning: '员工已认领、正在干活，SLA 计时中。到点会先催办，再超时会自动回收退回待认领；连续回收 3 次仍未完成会转死信。',
    next: '一般不用干预。想跟进点「对话」；发现做偏了点「查看」看执行轴，必要时尽早叫停重派。',
  },
  completed: {
    meaning: '真正完成（验收通过或无需验收直接结算），后继串行任务已解锁。叫停 / 死信是独立终态，不会显示成这个。',
    next: '无需操作。点「产物」可取交付文件归档。',
  },
}

/**
 * `#` 历史任务引用弹层的状态判定入参（2026-12-05）。
 *
 * 后端 `employee/taskRefs` 只带回判定所需的**原始字段**，且老数据/旧后端可能全缺 —— 所以字段
 * 全部可选。这里统一补全默认值后交给 `taskPhase`，保证弹层和任务板/详情/任务列表说的是
 * 同一套中文状态，不在弹层里另写一份映射。
 */
export interface TaskRefStatusInput {
  status?: 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'dead_letter'
  reviewState?: 'submitted' | 'accepted' | 'rejected' | null
  dispatchState?: 'proposed' | 'approved' | 'rejected' | null
  cancelledAt?: number | null
  askState?: 'waiting' | null
  blockedBy?: string[]
  ownerId?: string | null
}

/** `#` 弹层状态阶段：复用唯一判定口径 taskPhase。缺字段按「待认领」兜底。 */
export function taskRefPhase(input: TaskRefStatusInput): TaskPhase {
  return taskPhase({
    status: input.status ?? 'pending',
    reviewState: input.reviewState ?? null,
    dispatchState: input.dispatchState ?? null,
    cancelledAt: input.cancelledAt ?? null,
    askState: input.askState ?? null,
    blockedBy: input.blockedBy ?? [],
    ownerId: input.ownerId ?? null,
  })
}

/** `#` 弹层状态标签文案（与任务板同一份 TASK_PHASE_LABEL）。 */
export function taskRefPhaseLabel(input: TaskRefStatusInput): string {
  return TASK_PHASE_LABEL[taskRefPhase(input)]
}

/** 状态标签配色分档：进行中/返工=run(绿)，终态=done(灰/蓝)，其余=wait(黄)。 */
export function taskRefPhaseTone(input: TaskRefStatusInput): 'run' | 'wait' | 'done' {
  const phase = taskRefPhase(input)
  if (phase === 'in_progress' || phase === 'rework') return 'run'
  if (isTerminalPhase(phase)) return 'done'
  return 'wait'
}

/**
 * 组装悬浮说明：通用解释 + 这条任务的具体线索（失败原因 / 验收意见 / 求助问题）。
 * 用 `\n` 分段——原生 title 提示支持换行，一屏能读完，不必再跳详情页。
 */
export function taskStatusTip(t: TeamTaskWire): string {
  const phase = taskPhase(t)
  const help = TASK_PHASE_HELP[phase]
  const lines = [
    `${TASK_PHASE_LABEL[phase]}：${help.meaning}`,
    '',
    `下一步：${help.next}`,
  ]
  const clip = (s: string | null): string | null => {
    if (s === null || s.trim() === '') return null
    const text = s.trim()
    return text.length > 240 ? `${text.slice(0, 240)}…` : text
  }
  const detail =
    phase === 'dead_letter' || phase === 'cancelled' ? clip(t.lastError)
      : phase === 'rework' || phase === 'submitted' ? clip(t.reviewNote)
        : phase === 'waiting' ? clip(t.askQuestion)
          : null
  if (detail !== null) {
    lines.splice(2, 0, `${phase === 'waiting' ? '员工的问题' : phase === 'rework' || phase === 'submitted' ? '验收意见' : '失败原因'}：${detail}`, '')
  }
  return lines.join('\n')
}
