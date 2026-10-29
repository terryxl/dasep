/**
 * supervisor/watchdog-core —— 与数据源无关的「三段式看门狗」纯分类引擎。
 *
 * 抽自 `dasep-desktop/host/task-center/watchdog.ts`（T6 任务中心看门狗，见
 * docs/dasep/concurrency-and-tasks.zh.md §4.3）。原实现硬绑 job 视图（`JobViewLike`），
 * 而数字员工 P5 的 SLA 看门狗（`dasep-modules/dasep-employee`）要复用同一套
 * 「三段式 + 三级信号」判定，但数据源是 `dasep_task` 行、且要写 `sla_state` 并改派。
 *
 * ★ 本文件只做**纯分类**（输入观测值 + 阈值 → 段位 + 人话原因），**不碰存储、不动作**
 *   （不 release / 不改派 / 不 kill）。动作层由各调用方自行负责（这也契合
 *   「看门狗只告警不自动杀」的哲学；员工模块选择自动改派是它的动作层决策，不属于分类）。
 *
 * ★ 零 runtime 依赖、可被所有包 import（common 是契约层）。员工模块 import common 是被允许的
 *   （§17 铁律只禁止「员工代码进 common」，不禁止反过来）。
 *
 * 三段式（§4.3(c)）：
 *   ① 容忍期（无动作）→ ② 告警期（stale，标可疑）→ ③ 劝退期（overdue，建议停止）。
 * 三级信号（§4.3(a)，组合判据，T2 > T1）：
 *   S2 进展（progress/detail 变化）、S3 产出（output.total 增长）、S1 存活由调用方隐含
 *   （终态记录不进 sample）。`hasProgress=false`（从不报进展语义）时**永不**因 S2 升 overdue。
 */

/** 看门狗段位。 */
export type WatchLevel = 'ok' | 'stale' | 'overdue'

/** 解析后的阈值（看门狗直接用；与 heartbeat.ts 的 ResolvedThresholds 字段对齐）。 */
export interface WatchThresholds {
  /** S3（产出）静默多久算可疑。 */
  outputStallMs: number
  /** S2（进展）静默多久算可疑。 */
  progressStallMs: number
  /** 升级为「劝退」的 S2 静默阈值（= escalateFactor × progressStallMs）。 */
  escalateMs: number
  /** 任务超期阈值（跑太久本身就是信号，与停没停无关）。 */
  deadlineMs: number
}

/** 单次判定所需的观测值（由调用方从各自数据源算出「上次有动静的时刻」）。 */
export interface WatchObservables {
  /** 任务启动时刻（S1 存活起点）。 */
  startedAt: number
  /** 上次见到 S2 进展信号的时刻（progress/detail 变化）。 */
  lastProgressAt: number
  /** 上次见到 S3 产出信号的时刻（output.total 增长）。 */
  lastOutputAt: number
  /** 是否**曾经**见过进展语义（决定能否用 S2 判据；false 时永不因 S2 升 overdue）。 */
  hasProgress: boolean
}

/** 单次判定结果（纯数据，无副作用）。 */
export interface WatchLevelResult {
  level: WatchLevel
  /** 人话原因（前端直接显示）。 */
  reason: string
  /** true = 阈值至少一项来自声明（而非全局默认）。 */
  declared: boolean
}

/** 把毫秒格式化成中文人话（秒 → 分钟 → 小时）。 */
export function formatMs(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 90) return `${s} 秒`
  const m = Math.round(s / 60)
  if (m < 90) return `${m} 分钟`
  return `${(m / 60).toFixed(1)} 小时`
}

/**
 * 三段式判定核心（纯函数，可注入 `now` 便于测试）。
 *
 * 判据（与 §4.3 一致）：
 *   1. elapsed > deadlineMs → overdue（超期，与停没停无关）；
 *   2. 否则 hasProgress && progressIdle > escalateMs → overdue（有进展语义却推进不动）；
 *   3. 否则 outputIdle > outputStallMs && (无进展语义 || progressIdle > progressStallMs)
 *      → stale（无产出且进展也停，可能卡住）；
 *   4. 其余 → ok。
 *
 * @param o - 观测值（调用方已从各自数据源算出 last* 时刻）。
 * @param th - 阈值（建议由调用方的声明/默认解析器产出，本函数不关心来源）。
 * @param now - 采样时刻（默认 Date.now；测试注入）。
 * @param declared - 阈值是否来自声明（仅影响 reason 文案与回传）。
 */
export function evaluateWatchLevel(
  o: WatchObservables,
  th: WatchThresholds,
  now: number = Date.now(),
  declared = false,
): WatchLevelResult {
  const outputIdleMs = Math.max(0, now - o.lastOutputAt)
  const progressIdleMs = Math.max(0, now - o.lastProgressAt)
  const elapsedMs = Math.max(0, now - o.startedAt)

  let level: WatchLevel = 'ok'
  let reason = ''

  if (elapsedMs > th.deadlineMs) {
    // ③ 超期（§4.3(d) 检测项「job 超期」）—— 与"停没停"无关，跑太久本身就是信号。
    level = 'overdue'
    reason = `已运行 ${formatMs(elapsedMs)}，超过期限 ${formatMs(th.deadlineMs)}${declared ? '（声明值）' : ''}`
  } else if (o.hasProgress && progressIdleMs > th.escalateMs) {
    // ③ 劝退：S2 停了 escalateMs 以上（有推进语义却推进不动）。
    level = 'overdue'
    reason = `进展停滞 ${formatMs(progressIdleMs)}（容忍上限 ${formatMs(th.progressStallMs)}）`
  } else if (outputIdleMs > th.outputStallMs && (!o.hasProgress || progressIdleMs > th.progressStallMs)) {
    // ② 告警：S3 停 > outputStallMs，且（无 S2 语义）或（S2 也停 > progressStallMs）。
    level = 'stale'
    reason = o.hasProgress
      ? `无输出 ${formatMs(outputIdleMs)}、进展停 ${formatMs(progressIdleMs)}，可能卡住`
      : `无输出 ${formatMs(outputIdleMs)}，可能卡住`
  }

  return { level, reason, declared }
}
