/**
 * 待办提醒的判定与文案（纯函数，零依赖）。
 *
 * 与 `pending-watch.ts`（轮询 + 弹提示）拆开，只为让「什么时候该提醒」能被单测直接跑：
 * 提醒的规则全是**反直觉的取舍**（增加才提醒、减少静默、首轮只给汇总、多类合并成一条），
 * 这些规则写在 effect 里就再也测不到了，而它们恰恰是「提醒烦人」或「提醒不响」的全部原因。
 *
 * 四类待办来自 `employee/taskPendingSummary`，口径与侧栏角标一致。
 */

/** 四类「等人点头」的待办计数（与后端 `PendingSummary` 的四个数字同形）。 */
export interface PendingCounts {
  /** 待确认派发：Lead 提了草案。 */
  dispatch: number
  /** 等你答复的求助（只数点名真人的那些）。 */
  ask: number
  /** 等授权的动作（员工跑在无 UI 会话里，只能从这里放行）。 */
  approval: number
  /** 待验收交付。 */
  review: number
}

/** 计数归零的初值（首轮的比较基准）。 */
export const EMPTY_PENDING: PendingCounts = { dispatch: 0, ask: 0, approval: 0, review: 0 }

/** 待办种类（顺序即文案顺序：按流程先后，派发 → 执行中 → 收尾）。 */
export const PENDING_KINDS = ['dispatch', 'ask', 'approval', 'review'] as const

export type PendingKind = (typeof PENDING_KINDS)[number]

/** 每类的一句话名字（文案里充当量词短语，如「2 个待确认派发」）。 */
const KIND_LABELS: Record<PendingKind, string> = {
  dispatch: '个待确认派发',
  ask: '个等你答复的求助',
  approval: '项待授权动作',
  review: '个待验收交付',
}

/** 四类合计 = 角标上的数字。 */
export function totalPending(counts: PendingCounts): number {
  return PENDING_KINDS.reduce((sum, kind) => sum + counts[kind], 0)
}

/** 一类待办的增量。 */
export interface PendingDelta {
  kind: PendingKind
  /** 净新增条数（> 0）。 */
  added: number
}

/**
 * 增量：**只返回增加的类别**。
 *
 * 两类刻意静默：
 * - 减少（人刚处理完）—— 再弹一句「已减少」是纯粹的噪音，他本人刚点的；
 * - 持平 —— 一直不处理就一直不催：催办是 SLA 的事，提醒只负责「有新东西」。
 *   否则每 60 秒一条同样的提示，两天后人就把提醒关掉了，闸门又回到没人看的状态。
 */
export function diffPending(prev: PendingCounts, next: PendingCounts): PendingDelta[] {
  const out: PendingDelta[] = []
  for (const kind of PENDING_KINDS) {
    const added = next[kind] - prev[kind]
    if (added > 0) out.push({ kind, added })
  }
  return out
}

/** 分类明细（只列非零项；「待确认派发 2、待验收 1」）。 */
export function pendingBreakdown(counts: PendingCounts): string {
  const parts = PENDING_KINDS.filter((kind) => counts[kind] > 0).map((kind) => `${KIND_LABELS[kind].slice(1)} ${counts[kind]}`)
  return parts.length === 0 ? '无' : parts.join('、')
}

/**
 * 增量文案（一条覆盖全部新增类别；无增量 → null）。
 *
 * 合并成一条而不是每类一条：一次拆分会同时产生「2 个待派发」，四类各弹一次会把人吓到关提醒。
 */
export function pendingDeltaMessage(deltas: readonly PendingDelta[]): string | null {
  if (deltas.length === 0) return null
  const parts = deltas.map((d) => `${d.added} ${KIND_LABELS[d.kind]}`)
  return `新增 ${parts.join('、')}`
}

/**
 * 首轮文案：启动/刷新后先把「已经堆着的」说清楚，但**只给一条汇总**。
 *
 * 首轮不能走增量（基准是 0，会把历史积压当成「新增」一次性弹出来），
 * 但也不能不说 —— 应用重启后若有 5 条等他验收，那正是最该提醒的时刻。
 * 所以首轮固定一句汇总 + 分类明细，总数与角标一致。
 */
export function pendingOverviewMessage(counts: PendingCounts): string | null {
  const total = totalPending(counts)
  if (total === 0) return null
  return `有 ${total} 项待你处理（${pendingBreakdown(counts)}）`
}
