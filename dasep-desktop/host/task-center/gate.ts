/**
 * task-center/gate —— T5「全局并发闸门 + 排队」（顺带把 T15 队列持久化的底子做了）。
 *
 * 要解决的问题（docs/dasep/concurrency-and-tasks.zh.md §4.2 / §二「成本现实」）：
 * DSH 只做**逐会话**的准入（`maxConcurrentJobsPerOwner=10`），没有跨会话的全局闸门 ——
 * 无脑全开 N 个对话 = N 倍 token 消耗 + 机器被拖垮（实测线程池 8 比 4 更慢、失败率翻倍）。
 *
 * ★ 为什么落在 host 桥 + 前端配合，而不是"在 RPC 层拦"（这条很关键，别重复踩）：
 *   `ctx.connection.rpc.intercept('/api', …)` 是**单槽位**的（vendor 源码明确 throw
 *   `already has an interceptor`），而 `api-gateway` 在 base bundle 里已经占了它。
 *   ⇒ DASEP 拿不到 RPC 拦截点，闸门只能在「host 持有状态 + 前端发送前过闸」的形态落地。
 *   好处是闸门状态跨会话、跨窗口可见可排队；代价是**只对本客户端有效**（同一 DSH 上的其它
 *   客户端绕过闸门 —— 与「闸门是 DASEP 的产品策略、不是 DSH 内核强制」这一点一致）。
 *
 * ★ 闸门一（全局在飞会话数）**真实生效**；闸门二（会话生命周期总量 maxSubagentsPerSession）
 *   与闸门三（委派深度）**没有可用接缝**：子 agent 的 spawn 在 vendor 的 `agent-loop` 里，
 *   我们没有 hook 能拒绝它。所以这两条**只作为配置项记录 + 状态里回显**，不假装拦得住
 *   （「防跑飞」那两把锁得靠 §4.5 的预算与 T9，见文档原话）。
 *
 * ★ 占用用**租约**而不是"前端保证释放"：前端崩了 / 关标签页 / 刷新，`release` 就永远不来 ——
 *   槽位泄漏会让闸门彻底堵死。所以 granted 的票带 `leaseExpiresAt`，前端每 30s `renew` 一次；
 *   超时不续 = 槽位自动回收并补位。这是唯一能自愈的设计。
 *
 * ★ 排队**不拒绝**：超额进 FIFO 队列，槽位一释放就补位（§4.2 原话）。队列可取消、**可调顺序**
 *   （T11：`move`，只在队列内部换位，动不了在飞租约）。
 *   ★ 落盘**拆成两份、各管一段**（2026-10-15 调整，别再把两件事混进一个文件）：
 *     - **配置**（`enabled` / `limit`）→ 桌面端偏好 `~/.dasep/dasep-desktop/config.yml` 的
 *       `taskGate` 键，与「工作步骤展示 / 模型调用链」同文件、可手改、**mtime 热重载**
 *       （见本文件 `gateConfig()`）。理由：闸门是桌面端的产品策略，配置就该跟其它偏好一起走
 *       `dasep-config` 那套（`src/store/gateConfigStore.ts` 也读同一个键）。
 *     - **运行时状态**（在飞票 / 队列 / 统计）→ `<dasep home>/dasep-task-gate.json`
 *       —— DSH 重启后队列不丢（T15 底子）；
 *       但**在飞租约不跨重启保留**（重启后那些 turn 其实已经不存在了，续租自然过期）。
 */

import { cpus } from 'node:os'
import { statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { getDefaultLogger, errText, logCatch } from '@dasep-ai/common'
import { patchDesktopConfig, readDesktopConfig, resolveDesktopConfigPath } from '@dasep-ai/storage'
import { taskCenterFilePath, writeTextFile } from './paths.ts'

/** 闸门文件版本。 */
const GATE_VERSION = 1

/** 租约时长：前端每 30s 续租一次，120s 不续即回收（容忍 4 次丢拍）。 */
export const GATE_LEASE_MS = 120_000

/** 并发上限的合法区间（手改配置不能把闸门关死或开到失控）。 */
export const GATE_LIMIT_MIN = 1
export const GATE_LIMIT_MAX = 32

/** 队列长度上限（防御性：队列本身也是内存/磁盘资源）。 */
const GATE_QUEUE_MAX = 64

const log = () => getDefaultLogger('dasep-task-gate')

/** 默认并发上限：`clamp(round(CPU 核数 × 1.5), 2, 8)`（§4.2；实测支撑见 §2.4）。 */
export function defaultGateLimit(): number {
  const cores = cpus().length
  const raw = Math.round(cores * 1.5)
  return Math.min(8, Math.max(2, raw))
}

/** 一次占用的票（对前端视图）。 */
export interface GateTicketView {
  ticket: string
  sessionId: string
  label?: string
  /** `granted` 已持槽 | `queued` 排队中 | `gone` 票已失效（重启/被回收），调用方应重新 acquire。 */
  state: 'granted' | 'queued' | 'gone'
  /** 排队位次（1 = 队首；仅 queued 有意义）。 */
  position?: number
  /** 入队时刻。 */
  enqueuedAt: number
  /** 拿到槽位的时刻（仅 granted）。 */
  grantedAt?: number
  /** 租约到期时刻（仅 granted；前端需在此之前 renew）。 */
  leaseExpiresAt?: number
  /** 当前并发上限（`Infinity` = 闸门已关闭，不限制）。 */
  limit: number
  /** 队首多快能轮到（粗略估算 = 前面排队数 × 0，仅作 UI 参考时为 0）—— 不编造 ETA。 */
}

/** 闸门整体状态（list 响应 + 面板「排队」桶的数据源）。 */
export interface GateStatusView {
  enabled: boolean
  /** 生效上限（auto 时 = defaultLimit）。 */
  limit: number
  /** 是否 auto（用户没显式设过）。 */
  auto: boolean
  defaultLimit: number
  cpuCount: number
  /** 占着槽位的会话（含租约到期时刻）。 */
  active: readonly GateTicketView[]
  /** 排队中（FIFO，position 从 1 起）。 */
  queue: readonly GateTicketView[]
  stats: GateStats
}

export interface GateStats {
  grantedTotal: number
  queuedTotal: number
  cancelledTotal: number
  expiredTotal: number
}

interface StoredTicket {
  ticket: string
  sessionId: string
  label?: string
  enqueuedAt: number
  grantedAt?: number
  /** 内存态主字段；磁盘上保留但**不跨重启信任**（见文件头）。 */
  leaseExpiresAt?: number
}

/** 闸门的**运行时状态**文件（在飞票 / 队列 / 统计；不含开关与上限 —— 那两个在 config.yml）。 */
interface GateFile {
  version: number
  active: StoredTicket[]
  queue: StoredTicket[]
  stats: GateStats
}

const EMPTY_STATS: GateStats = { grantedTotal: 0, queuedTotal: 0, cancelledTotal: 0, expiredTotal: 0 }

// ───────────────────────────────────────────────────────────────────────────
// 配置：`~/.dasep/dasep-desktop/config.yml` 的 `taskGate` 键（热重载）
// ───────────────────────────────────────────────────────────────────────────

/** 闸门配置（用户可见的两个旋钮）。`limit: null` = 按 CPU 自动。 */
export interface GateConfig {
  enabled: boolean
  limit: number | null
}

/** 代码默认（config.yml 缺 `taskGate` 键时用）：开启 + 按 CPU 自动。 */
const DEFAULT_GATE_CONFIG: GateConfig = { enabled: true, limit: null }

/** 配置缓存：只有 `config.yml` 的 mtime 变了才真的重读（手改 yml 即生效，不必重启 DSH）。 */
let cfgCache: { mtimeMs: number; cfg: GateConfig } | undefined = undefined

/** 上限 clamp（手改 yml / 前端传参都不能把闸门关死或开到失控）。 */
function clampLimit(n: number): number {
  return Math.min(GATE_LIMIT_MAX, Math.max(GATE_LIMIT_MIN, Math.round(n)))
}

/** 校验 config.yml 里的 `taskGate` 片段（两键都合法才认，否则整体判无效、回落默认）。 */
function parseGateConfig(raw: unknown): GateConfig | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (o.enabled !== true && o.enabled !== false) return null
  const rawLimit = o.limit
  if (rawLimit !== null && !(typeof rawLimit === 'number' && Number.isFinite(rawLimit))) return null
  return { enabled: o.enabled, limit: rawLimit === null ? null : clampLimit(rawLimit) }
}

/**
 * 当前配置（每次调用都看一眼 mtime）。
 *
 * ★ 为什么按 mtime 热重载、而不是"写的时候顺手更新内存"：`config.yml` 有**多个写入口** ——
 *   本桥的 `gate/config`、通用的 `dasep-config` 桥（其它设置项）、以及用户手改文件。
 *   mtime 是唯一能同时覆盖三者、又不需要跨模块事件总线的做法。
 *   代价：每次调用一次 `statSync`（微秒级；且只有 mtime 变了才真读盘）。
 */
export function gateConfig(): GateConfig {
  const path = resolveDesktopConfigPath()
  let mtimeMs = 0
  try {
    mtimeMs = statSync(path).mtimeMs
  } catch {
    // 文件不存在（首次启动 / 被删）：mtime = 0 ⇒ 用默认；文件一出现就自动重载。
    mtimeMs = 0
  }
  if (cfgCache !== undefined && cfgCache.mtimeMs === mtimeMs) return cfgCache.cfg
  const prev = cfgCache?.cfg
  const cfg =
    mtimeMs === 0
      ? DEFAULT_GATE_CONFIG
      : (parseGateConfig(readDesktopConfig(path).taskGate) ?? DEFAULT_GATE_CONFIG)
  cfgCache = { mtimeMs, cfg }
  if (prev !== undefined && (prev.enabled !== cfg.enabled || prev.limit !== cfg.limit)) {
    log().info('闸门配置热重载（config.yml 的 taskGate 变了）', {
      where: 'gate.ts#gateConfig',
      fields: { path, enabled: cfg.enabled, limit: cfg.limit ?? 'auto' },
    })
  }
  return cfg
}

/** 写完配置立刻失效缓存：下一次 `gateConfig()` 必须读到刚落盘的值。 */
function invalidateGateConfig(): void {
  cfgCache = undefined
}

/** 闸门文件路径：`<dasep home>/dasep-task-gate.json`（home 口径见 paths.ts）。 */
export function gatePath(): string {
  return taskCenterFilePath('dasep-task-gate.json')
}

let ticketSeq = 0
function mintTicket(): string {
  ticketSeq += 1
  return `gt-${Date.now().toString(36)}-${ticketSeq.toString(36)}`
}

/**
 * 全局并发闸门。
 *
 * 生命周期：`ensureLoaded()`（首次触达时读盘）→ acquire/renew/release → 结构性变化才落盘。
 * 租约续期**不落盘**（前端 30s 一次，写盘太吵；磁盘上的租约只是参考值）。
 */
export class Gate {
  private file: GateFile | undefined = undefined
  private persistQueue: Promise<void> = Promise.resolve()
  /** 最近一次热读到的配置（每个对外方法开头 `syncConfig()` 刷新）。 */
  private cfg: GateConfig = DEFAULT_GATE_CONFIG

  /**
   * 每个对外方法**开头**都调：看一眼 `config.yml` 有没有变（mtime 变了才真读盘）。
   * 放在方法入口而不是各分支里 —— 保证「设置页刚改完 → 下一次 acquire/status」立刻生效。
   */
  private syncConfig(): GateConfig {
    this.cfg = gateConfig()
    return this.cfg
  }

  /** 惰性加载（幂等）。坏文件 / 版本不符 = 回到空状态（闸门不能因为文件坏了就永久堵死）。 */
  private async ensureLoaded(): Promise<GateFile> {
    if (this.file !== undefined) return this.file
    let next: GateFile = {
      version: GATE_VERSION,
      active: [],
      queue: [],
      stats: { ...EMPTY_STATS },
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(gatePath(), 'utf8'))
      if (parsed !== null && typeof parsed === 'object') {
        const p = parsed as Partial<GateFile>
        if (p.version === GATE_VERSION) {
          next = {
            version: GATE_VERSION,
            active: sanitizeTickets(p.active),
            queue: sanitizeTickets(p.queue),
            stats: { ...EMPTY_STATS, ...(p.stats ?? {}) },
          }
          // 重启后**在飞租约全部作废**：那些 turn 随进程一起没了（§五·2）。
          // 队列保留（那些是"还没开始"的，语义上仍然有效）。
          if (next.active.length > 0) {
            log().info('闸门重启：清空重启前的在飞占用（进程已重启，turn 不复存在）', {
              where: 'gate.ts#ensureLoaded',
              fields: { dropped: next.active.length },
            })
            next.active = []
          }
        } else {
          log().warn('闸门文件版本不符，按默认配置处理', {
            where: 'gate.ts#ensureLoaded',
            fields: { version: String(p.version) },
          })
        }
      }
    } catch (error: unknown) {
      const code = (error as { code?: unknown }).code
      if (code !== 'ENOENT') {
        // 坏文件 / 权限 / 编码问题都算「闸门配置没读到」——按默认配置继续，但必须留痕（含 stack）。
        log().warn('闸门文件读取失败（按默认配置处理）', {
          where: 'gate.ts#ensureLoaded',
          fields: { path: gatePath(), error: errText(error), code: String(code ?? '') },
        })
      }
    }
    this.file = next
    return next
  }

  /** 落盘（串行链；失败只告警 —— 闸门状态丢一拍不影响在飞任务）。 */
  private persist(): void {
    const file = this.file
    if (file === undefined) return
    const snapshot = JSON.stringify(file, null, 2)
    this.persistQueue = this.persistQueue.then(async () => {
      const path = gatePath()
      try {
        await writeTextFile(path, snapshot)
      } catch (error: unknown) {
        log().warn('闸门文件写入失败（队列/配置不跨重启保留，本拍内存态仍生效）', {
          where: 'gate.ts#persist',
          fields: { path, error: errText(error) },
        })
      }
    })
  }

  /** 生效上限（配置 `limit` 为 null = 按 CPU 自动）。读 `this.cfg` —— 调用方已 syncConfig。 */
  private limitOf(): number {
    return this.cfg.limit ?? defaultGateLimit()
  }

  /**
   * 回收过期租约 + 补位。**每个对外方法开头都调**（幂等，纯内存判定）——
   * 这样即使没有 ticker 也不会堵死。上限取 `this.cfg`（闸门关闭 = 不限，全部立即补位）。
   */
  private sweep(file: GateFile, now: number): boolean {
    let changed = false
    const kept: StoredTicket[] = []
    for (const t of file.active) {
      if (t.leaseExpiresAt !== undefined && t.leaseExpiresAt <= now) {
        file.stats.expiredTotal += 1
        changed = true
        log().info('闸门租约过期，回收槽位', {
          where: 'gate.ts#sweep',
          fields: { ticket: t.ticket, sessionId: t.sessionId },
        })
        continue
      }
      kept.push(t)
    }
    if (changed) file.active = kept

    const limit = this.cfg.enabled ? this.limitOf() : Number.POSITIVE_INFINITY
    while (file.queue.length > 0 && file.active.length < limit) {
      const head = file.queue.shift() as StoredTicket
      file.active.push({ ...head, grantedAt: now, leaseExpiresAt: now + GATE_LEASE_MS })
      // 补位也算「放行过一次」——stats 的语义是"一共放行了多少"，不是"新票发了多少"。
      file.stats.grantedTotal += 1
      changed = true
      log().info('闸门补位：排队任务拿到槽位', {
        where: 'gate.ts#sweep',
        fields: { ticket: head.ticket, sessionId: head.sessionId, active: file.active.length },
      })
    }
    return changed
  }

  private toView(t: StoredTicket, state: 'granted' | 'queued', position?: number): GateTicketView {
    const limit = this.cfg.enabled ? this.limitOf() : Number.POSITIVE_INFINITY
    return {
      ticket: t.ticket,
      sessionId: t.sessionId,
      ...(t.label !== undefined ? { label: t.label } : {}),
      state,
      ...(position !== undefined ? { position } : {}),
      enqueuedAt: t.enqueuedAt,
      ...(t.grantedAt !== undefined ? { grantedAt: t.grantedAt } : {}),
      ...(t.leaseExpiresAt !== undefined ? { leaseExpiresAt: t.leaseExpiresAt } : {}),
      limit,
    }
  }

  private findActive(file: GateFile, ticket: string): StoredTicket | undefined {
    return file.active.find((t) => t.ticket === ticket)
  }

  private queuePosition(file: GateFile, ticket: string): number {
    const idx = file.queue.findIndex((t) => t.ticket === ticket)
    return idx < 0 ? 0 : idx + 1
  }

  /** 状态快照（面板「排队」桶 + 设置页「任务并发阀门」的开关/上限）。 */
  async status(): Promise<GateStatusView> {
    const file = await this.ensureLoaded()
    const cfg = this.syncConfig()
    const now = Date.now()
    if (this.sweep(file, now)) this.persist()
    const limit = this.limitOf()
    return {
      enabled: cfg.enabled,
      limit: cfg.enabled ? limit : Number.POSITIVE_INFINITY,
      auto: cfg.limit === null,
      defaultLimit: defaultGateLimit(),
      cpuCount: cpus().length,
      active: file.active.map((t) => this.toView(t, 'granted')),
      queue: file.queue.map((t, i) => this.toView(t, 'queued', i + 1)),
      stats: { ...file.stats },
    }
  }

  /**
   * 申请一个槽位（幂等：同一会话已持有 active/queued 票时直接复用，不重复占位）。
   *
   * @param sessionId - 申请方会话全键。
   * @param label - 展示用短标签（一般是提问前几个字）。
   * @returns 票视图（`granted` 可放行；`queued` 需等 `renew` 被提升）。
   */
  async acquire(sessionId: string, label?: string): Promise<GateTicketView> {
    const file = await this.ensureLoaded()
    const cfg = this.syncConfig()
    const now = Date.now()
    if (!cfg.enabled) {
      // 闸门关闭：直接放行，不占位、不排队（票为空串，release 是 no-op）。
      return { ticket: '', sessionId, state: 'granted', enqueuedAt: now, grantedAt: now, limit: Number.POSITIVE_INFINITY }
    }
    this.sweep(file, now)

    // 幂等：同一会话已经在跑 / 已在排队 → 复用原票（续租）。
    const existingActive = file.active.find((t) => t.sessionId === sessionId)
    if (existingActive !== undefined) {
      existingActive.leaseExpiresAt = now + GATE_LEASE_MS
      return this.toView(existingActive, 'granted')
    }
    const existingQueued = file.queue.find((t) => t.sessionId === sessionId)
    if (existingQueued !== undefined) {
      return this.toView(existingQueued, 'queued', this.queuePosition(file, existingQueued.ticket))
    }

    const ticket = mintTicket()
    const base: StoredTicket = { ticket, sessionId, ...(label !== undefined ? { label } : {}), enqueuedAt: now }
    if (file.active.length < this.limitOf()) {
      const granted: StoredTicket = { ...base, grantedAt: now, leaseExpiresAt: now + GATE_LEASE_MS }
      file.active.push(granted)
      file.stats.grantedTotal += 1
      this.persist()
      log().info('闸门放行：直接拿到槽位', {
        where: 'gate.ts#acquire',
        fields: { sessionId, ticket, active: file.active.length, limit: this.limitOf() },
      })
      return this.toView(granted, 'granted')
    }

    if (file.queue.length >= GATE_QUEUE_MAX) {
      // 队列满了：不拒绝（§4.2），但也不能无限涨 —— 丢最老的排队者并明确告警。
      const dropped = file.queue.shift() as StoredTicket
      log().warn('闸门队列已满，丢弃最早的排队者', {
        where: 'gate.ts#acquire',
        fields: { dropped: dropped.sessionId, max: GATE_QUEUE_MAX },
      })
    }
    file.queue.push(base)
    file.stats.queuedTotal += 1
    this.persist()
    return this.toView(base, 'queued', this.queuePosition(file, ticket))
  }

  /**
   * 续租 / 查询票状态（排队者靠它得知自己是否被补位）。
   * @returns `granted` 已持槽（租约已续）| `queued` 仍在队（带位次）| `gone` 票已失效。
   */
  async renew(ticket: string): Promise<GateTicketView> {
    const file = await this.ensureLoaded()
    this.syncConfig()
    const now = Date.now()
    if (ticket === '') {
      return { ticket: '', sessionId: '', state: 'granted', enqueuedAt: now, grantedAt: now, limit: Number.POSITIVE_INFINITY }
    }
    this.sweep(file, now)
    const active = this.findActive(file, ticket)
    if (active !== undefined) {
      active.leaseExpiresAt = now + GATE_LEASE_MS
      return this.toView(active, 'granted')
    }
    const queued = file.queue.find((t) => t.ticket === ticket)
    if (queued !== undefined) {
      return this.toView(queued, 'queued', this.queuePosition(file, ticket))
    }
    // 票既不在在飞也不在队列：被 sweep 回收（租约超时）或 DSH 重启丢了在飞。
    // 不是错误（前端会重新 acquire 幂等拿新票），但值得留痕 —— 这是「本客户端崩过 / 断过」的信号。
    log().warn('闸门票已失效（租约过期或进程重启），调用方应重新 acquire', {
      where: 'gate.ts#renew',
      fields: { ticket, active: file.active.length, queue: file.queue.length },
    })
    return { ticket, sessionId: '', state: 'gone', enqueuedAt: now, limit: this.limitOf() }
  }

  /**
   * 释放槽位（回合结束 / 主动放弃）。已排队者被释放 = 退队。
   * @returns `promoted` = 本次释放后被补位的票（诊断用）。
   */
  async release(ticket: string, reason: 'done' | 'cancelled' = 'done'): Promise<{ ok: boolean; promoted: string | null }> {
    const file = await this.ensureLoaded()
    this.syncConfig()
    if (ticket === '') return { ok: true, promoted: null }
    const now = Date.now()
    const activeIdx = file.active.findIndex((t) => t.ticket === ticket)
    const wasActive = activeIdx >= 0
    if (wasActive) {
      const [removed] = file.active.splice(activeIdx, 1)
      log().info('闸门释放槽位', {
        where: 'gate.ts#release',
        fields: { ticket, sessionId: removed?.sessionId ?? '', reason, active: file.active.length },
      })
    } else {
      const queueIdx = file.queue.findIndex((t) => t.ticket === ticket)
      if (queueIdx >= 0) {
        file.queue.splice(queueIdx, 1)
        if (reason === 'cancelled') file.stats.cancelledTotal += 1
        log().info('闸门退队（尚未开始跑）', {
          where: 'gate.ts#release',
          fields: { ticket, reason, queue: file.queue.length },
        })
      }
    }
    // 补位只会发生在「有排队者且腾出了槽位」时 —— 用队列长度差判定，别拿 active 的末尾硬凑
    // （未发生补位时 active 的最后一个元素是别人，误报会误导排查）。
    const queuedBefore = file.queue.length
    this.sweep(file, now)
    const promotedTicket =
      wasActive && file.queue.length < queuedBefore
        ? (file.active[file.active.length - 1]?.ticket ?? null)
        : null
    this.persist()
    return { ok: true, promoted: promotedTicket }
  }

  /**
   * T11：调整**排队位次**（`delta` 负数 = 往前，正数 = 往后）。
   *
   * 语义边界（别越界承诺）：
   *  - **只动队列内部顺序**：`active` 是已发出的租约，不受影响；能提的最前就是队首 #1 ——
   *    不存在"插到正在跑的会话前面"，因为槽位是租约不是排序。
   *  - 排队者被补位后票变成 `granted`，此时再 move 找不到票 → `moved:false`（前端那行
   *    也已经被补位了，无需报错）。
   *  - **不重置 `enqueuedAt`**：那会篡改"等了多久"这个事实。FIFO 仍是默认序，排序只表示
   *    用户显式干预（§4.6「可调整顺序」）。
   *  - 返回**变更后的完整状态**，前端不自行乐观排序 —— 与 kill/acquire 同一纪律。
   *
   * @param ticket - 目标票。
   * @param delta - 位次变化量（自动 clamp 到队列范围内）。
   * @returns `moved` 是否真的动了 + 变更后的闸门状态。
   */
  async move(ticket: string, delta: number): Promise<{ moved: boolean; status: GateStatusView }> {
    const file = await this.ensureLoaded()
    this.syncConfig()
    this.sweep(file, Date.now())
    const idx = file.queue.findIndex((t) => t.ticket === ticket)
    // 票不在队列里（已补位/已取消/已过期）：不是错误，如实回 moved:false。
    if (idx < 0) return { moved: false, status: await this.status() }
    const step = Number.isFinite(delta) ? Math.trunc(delta) : 0
    const target = Math.min(file.queue.length - 1, Math.max(0, idx + step))
    if (target !== idx) {
      const [movedTicket] = file.queue.splice(idx, 1)
      if (movedTicket !== undefined) {
        file.queue.splice(target, 0, movedTicket)
        this.persist()
        log().info('闸门队列调整顺序', {
          where: 'gate.ts#move',
          fields: { ticket, sessionId: movedTicket.sessionId, from: idx + 1, to: target + 1 },
        })
      }
    }
    return { moved: target !== idx, status: await this.status() }
  }

  /**
   * 改配置：`enabled`（开关）/ `limit`（上限，null = 回到 auto）。
   *
   * ★ 落盘到 **`config.yml` 的 `taskGate` 键**（不是闸门 json）—— 与设置页读的是同一份；
   *   手改那个 yml 同样生效（mtime 热重载）。
   *   写失败**抛出**（前面已记 error + stack）：前端据此显示「未保存」，
   *   绝不能出现"看着改了、实际没写进去"。
   * ★ 收紧上限后可能超额：不杀在飞的，只是不再补位（自然收敛）；放宽则立即补位。
   */
  async configure(input: { enabled?: boolean; limit?: number | null }): Promise<GateStatusView> {
    const file = await this.ensureLoaded()
    const current = this.syncConfig()
    // 非法 limit（非数字）**忽略该字段**（保持原值）—— 不能因为一个坏入参把闸门改坏。
    const limit: number | null =
      input.limit === undefined
        ? current.limit
        : input.limit === null
          ? null
          : typeof input.limit === 'number' && Number.isFinite(input.limit)
            ? clampLimit(input.limit)
            : current.limit
    const next: GateConfig = { enabled: input.enabled ?? current.enabled, limit }
    try {
      patchDesktopConfig({ taskGate: next })
    } catch (error: unknown) {
      logCatch(log(), { file: 'dasep-desktop/host/task-center/gate.ts', fn: 'configure' }, error, {
        path: resolveDesktopConfigPath(),
        input,
      })
      throw error
    }
    invalidateGateConfig()
    // 立刻按新值收敛（放宽 → 立即补位；收紧 → 不再补位），不等下一次请求。
    this.syncConfig()
    this.sweep(file, Date.now())
    this.persist()
    log().info('闸门配置已写入 config.yml', {
      where: 'gate.ts#configure',
      fields: { path: resolveDesktopConfigPath(), enabled: next.enabled, limit: next.limit ?? 'auto' },
    })
    return this.status()
  }

  /** ticker 用：回收过期租约 + 补位（没有前端请求也要推进队列）。 */
  async tick(): Promise<void> {
    const file = await this.ensureLoaded()
    this.syncConfig()
    if (this.sweep(file, Date.now())) this.persist()
  }
}

function sanitizeTickets(raw: unknown): StoredTicket[] {
  if (!Array.isArray(raw)) return []
  const out: StoredTicket[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const t = item as Record<string, unknown>
    if (typeof t.ticket !== 'string' || typeof t.sessionId !== 'string' || typeof t.enqueuedAt !== 'number') continue
    out.push({
      ticket: t.ticket,
      sessionId: t.sessionId,
      ...(typeof t.label === 'string' ? { label: t.label } : {}),
      enqueuedAt: t.enqueuedAt,
      ...(typeof t.grantedAt === 'number' ? { grantedAt: t.grantedAt } : {}),
      ...(typeof t.leaseExpiresAt === 'number' ? { leaseExpiresAt: t.leaseExpiresAt } : {}),
    })
  }
  return out
}
