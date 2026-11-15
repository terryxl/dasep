/**
 * DSH 会话列表状态机 —— **按 vendor `ClientSessions` 逐条移植**（只做 DSH 语义，不含 dasep 业务）。
 *
 * 对应 vendor：
 * `vendor/deepseek-harness/packages/api/session-controller/src/client/sessions/manager.ts`
 * - `refreshList()`            → {@link DshSessionList.refresh}（单飞 + 变更日志重放）
 * - `recordMutation()`         → {@link DshSessionList.record}（立即生效 + 记日志）
 * - `applyMutation()`          → {@link applyMutation}（五条语义，见下）
 * - `mergeOrderedBaseline()`   → {@link mergeOrderedBaseline}（由 `ordered-baseline.ts` 移植）
 * - `handleConnected()`        → 调用方在 `$events` ready 时调一次 `refresh()`
 *
 * 为什么要有「变更日志」：拉取在途时到达的推送帧必须**立即**反映到界面，但拉取响应落地
 * 时又会用服务端快照覆盖本地；vendor 的做法是把在途帧记进 `listMutations`，响应落地后
 * `mutations.reduce(applyMutation, baseline)` 再重放一遍，于是「推送先到、基线后到」不会
 * 把推送结果冲掉（manager.ts:400-420）。
 *
 * 本文件**不得**出现 dasep 概念（meta / 墓碑 / 归档 / user_title）——那些属于组合层
 * `../sessionListStore.ts`。这条边界就是「主程序与数字员工共用」与「dasep 特有」的分界。
 */

/** 列表行需要的最小形状（= DSH `SessionSummary` 的消费子集 + 增量帧会刷新的位）。 */
export interface DshSessionRow {
  readonly sessionId: string
  readonly updatedAt: number
  readonly blank: boolean
  readonly running: boolean
  readonly cwd?: string
  readonly parentSessionId?: string
  /** 粗粒度来源（`subagent`）；只做导航过滤，不代表可继续能力。 */
  readonly origin?: string
  readonly agentAvailable?: boolean
  readonly formatStatus?: string
}

/** 一次列表变更（vendor `SessionListMutation` 的同构搬运）。 */
export type DshListMutation =
  | { readonly kind: 'upsert'; readonly item: DshSessionRow }
  | { readonly kind: 'placeholder'; readonly item: DshSessionRow }
  | { readonly kind: 'status'; readonly sessionId: string; readonly running: boolean; readonly agentAvailable?: boolean }
  | { readonly kind: 'activity'; readonly sessionId: string; readonly updatedAt: number }
  | { readonly kind: 'engaged'; readonly sessionId: string }
  | { readonly kind: 'remove'; readonly sessionId: string }

/** 列表阶段：首拉前 `pending`（基线即权威全集），之后 `ready`（基线走保序合并）。 */
export type DshListPhase = 'pending' | 'ready'

export interface DshSessionListOptions<T extends DshSessionRow> {
  /** 拉一次全量（失败返回 `null`，保留当前状态，不推进 phase）。 */
  fetch(): Promise<readonly T[] | null>
  /** 状态变化后回调（订阅者据此重算视图并通知 UI）。 */
  onChange(): void
  /** 回调里抛错时用（默认吞掉，避免一个订阅者打断其它订阅者）。 */
  onError?(error: unknown): void
}

export interface DshSessionList<T extends DshSessionRow> {
  /** 拉一次基线（单飞；在途时并发调用复用同一 Promise）。 */
  refresh(): Promise<void>
  /** 应用一次变更：立即生效 + （拉取在途时）记入日志供重放。 */
  record(mutation: DshListMutation): void
  /** 当前行（引用只在真正变化时更新）。 */
  rows(): readonly T[]
  phase(): DshListPhase
  /** 拉取在途的 Promise（无则 null）。 */
  inflight(): Promise<void> | null
  dispose(): void
}

/**
 * 合并权威基线而不移动客户端已显示的身份（照抄 `ordered-baseline.ts`）。
 *
 * @param current - 已建立的客户端顺序（可能含本地占位行）。
 * @param baseline - 最新服务端行。
 * @param keyOf - 身份选择器。
 */
export function mergeOrderedBaseline<T>(
  current: readonly T[],
  baseline: readonly T[],
  keyOf: (value: T) => string,
): T[] {
  const baselineByKey = new Map<string, T>()
  for (const value of baseline) baselineByKey.set(keyOf(value), value)

  const merged = current
    .map(value => baselineByKey.get(keyOf(value)))
    .filter((value): value is T => value !== undefined)
  const mergedKeys = new Set(merged.map(keyOf))

  for (let index = 0; index < baseline.length; index++) {
    const value = baseline[index]
    if (value === undefined || mergedKeys.has(keyOf(value))) continue
    let insertion = merged.length
    for (let following = index + 1; following < baseline.length; following++) {
      const candidate = baseline[following]
      if (candidate === undefined) continue
      const known = merged.findIndex(item => keyOf(item) === keyOf(candidate))
      if (known !== -1) {
        insertion = known
        break
      }
    }
    merged.splice(insertion, 0, value)
    mergedKeys.add(keyOf(value))
  }
  return merged
}

/**
 * 应用一条变更（照抄 `manager.ts:804-852`，含注释里的每条理由）。
 *
 * 无实质变化时返回**原数组引用**，让上层可以据此跳过重渲染。
 */
export function applyMutation<T extends DshSessionRow>(
  rows: readonly T[],
  mutation: DshListMutation,
): readonly T[] {
  switch (mutation.kind) {
    case 'upsert':
    case 'placeholder': {
      const existing = rows.find(row => row.sessionId === mutation.item.sessionId)
      if (existing === undefined) {
        // 新身份一律插到表头（与 vendor 一致：`[mutation.summary, ...summaries]`）。
        return [mutation.item as T, ...rows]
      }
      const patched: T = {
        ...existing,
        // blank 只降不升：陈旧的 true（session-added 与本地首条发送竞速）不能把已露面的会话重新藏起来。
        blank: existing.blank && mutation.item.blank,
        ...(mutation.kind === 'upsert'
          ? {
              running: mutation.item.running,
              ...(mutation.item.agentAvailable === undefined
                ? {}
                : { agentAvailable: mutation.item.agentAvailable }),
              ...(mutation.item.formatStatus === undefined
                ? {}
                : { formatStatus: mutation.item.formatStatus }),
            }
          : {}),
        // 元数据只补不改：cwd / parentSessionId / origin 一旦有值，绝不被推送覆盖。
        ...(existing.cwd === undefined && mutation.item.cwd !== undefined
          ? { cwd: mutation.item.cwd }
          : {}),
        ...(existing.parentSessionId === undefined && mutation.item.parentSessionId !== undefined
          ? { parentSessionId: mutation.item.parentSessionId }
          : {}),
        ...(existing.origin === undefined && mutation.item.origin !== undefined
          ? { origin: mutation.item.origin }
          : {}),
      } as T
      if (
        patched.cwd === existing.cwd
        && patched.parentSessionId === existing.parentSessionId
        && patched.origin === existing.origin
        && patched.blank === existing.blank
        && patched.running === existing.running
        && patched.agentAvailable === existing.agentAvailable
        && patched.formatStatus === existing.formatStatus
      ) {
        return rows
      }
      return rows.map(row => (row.sessionId === mutation.item.sessionId ? patched : row))
    }
    case 'remove':
      return rows.filter(row => row.sessionId !== mutation.sessionId)
    case 'status':
      // running 是显示态转换，不建立持久历史；跑起来即不再「空白」。
      return rows.map(row =>
        row.sessionId === mutation.sessionId
        && (
          row.running !== mutation.running
          || row.agentAvailable !== mutation.agentAvailable
          || (mutation.running && row.blank)
        )
          ? {
              ...row,
              running: mutation.running,
              ...(mutation.agentAvailable === undefined
                ? {}
                : { agentAvailable: mutation.agentAvailable }),
              blank: row.blank && !mutation.running,
            }
          : row,
      )
    case 'activity':
      // 事件可能乱序/重复：updatedAt 只前进，不回退。
      return rows.map(row =>
        row.sessionId === mutation.sessionId && mutation.updatedAt > row.updatedAt
          ? { ...row, updatedAt: mutation.updatedAt }
          : row,
      )
    case 'engaged':
      return rows.map(row =>
        row.sessionId === mutation.sessionId && row.blank ? { ...row, blank: false } : row,
      )
  }
}

/** 创建一台列表状态机（一个实例 = 一条客户端连接代）。 */
export function createDshSessionList<T extends DshSessionRow>(
  options: DshSessionListOptions<T>,
): DshSessionList<T> {
  let rows: readonly T[] = []
  let listPhase: DshListPhase = 'pending'
  let listMutations: DshListMutation[] | null = null
  let listInflight: Promise<void> | null = null
  let disposed = false

  const notify = (): void => {
    if (disposed) return
    try {
      options.onChange()
    } catch (error) {
      options.onError?.(error)
    }
  }

  const record = (mutation: DshListMutation): void => {
    if (disposed) return
    // 在途时既生效又留痕；不在途时只生效（下次基线自然是权威的）。
    listMutations?.push(mutation)
    rows = applyMutation(rows, mutation)
    notify()
  }

  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve()
    if (listInflight !== null) return listInflight
    const mutations: DshListMutation[] = []
    listMutations = mutations
    listInflight = (async () => {
      try {
        const result = await options.fetch()
        // 拉取期间若被 dispose（同一代已作废）则丢弃本次结果。
        if (listMutations !== mutations) return
        if (result === null) return
        const baseline: readonly T[] = listPhase === 'pending'
          ? [...result]
          : mergeOrderedBaseline(rows, result, row => row.sessionId)
        rows = mutations.reduce(applyMutation, baseline) as readonly T[]
        listPhase = 'ready'
        notify()
      } finally {
        if (listMutations === mutations) {
          listMutations = null
          listInflight = null
        }
      }
    })()
    return listInflight
  }

  return {
    refresh,
    record,
    rows: () => rows,
    phase: () => listPhase,
    inflight: () => listInflight,
    dispose(): void {
      disposed = true
      listMutations = null
      listInflight = null
    },
  }
}
