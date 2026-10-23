/**
 * dasep-task-bridge —— DASEP「任务中心」host 桥（/api/dasep-task/*，channel=dasep-task）。
 *
 * 对应 docs/dasep/concurrency-and-tasks.zh.md 落地清单：
 *  - T2a 全局任务台账：**直读 `ctx.jobs.list()`（不传 caller）**——宿主面才有全量视图，
 *    Remote 面按会话围栏（§1.2.1 关键纠正）。取数 = 全量 job（含 owner）平铺返回，
 *    会话标题/running 由前端与自己的 sessionListStore 合并（解耦：桥不依赖 sessions 服务）。
 *  - T2b 单 job 流/停：`readAt`（非消耗式）/ `kill`（owner 身份围栏，见 job-source.ts）。
 *    ⚠️ kill 返回 `requested | already-finished`，**都不是「已停止」**——前端必须等下一拍
 *    list/follow 看到终态再更新 UI，不能乐观标记。
 *  - T4 任务投影持久化 + 启动对账：见 projection.ts（孤儿标记，提示可重跑，不自动重跑）。
 *  - T6 三段式 stall 看门狗：见 watchdog.ts（只告警不自动杀），阈值来自 heartbeat.ts（T14）。
 *  - T5 全局并发闸门 + 排队：见 gate.ts（占用走租约，排队不拒绝；T11 队列可调顺序）。
 *  - T11 排队交互：`gate/reorder`（只换队列内部顺序，动不了在飞租约）。失败重跑（T10）
 *    **刻意不落在本桥** —— JobView 不带原始参数（只有 label），无法静默重放；重跑必须
 *    交回会话由模型/工具层走正常权限与幂等链路，见 src/store/taskRerun.ts。
 *  - T9-lite 用量计量：订阅 `session/event` 的 `assistant/message.usage` 按日累计（见 usage.ts）。
 *    ★ **只做可见指标** —— 不按钱（BYOM 下单价不可知）、不硬闸（不中断在飞任务）。
 *    理由与取舍见 usage.ts 文件头，别再另起一套计量口径。
 *
 * 「等待中」桶（挂起审批）不在本桥：前端直接复用既有 `dasep/approval/pending`（不传
 * sessionId = 全局），任务中心把两者并列为两个桶 —— 并列的桶，不是统一状态机。
 *
 * ★ 为什么网关/看门狗/投影共用一个桥、一个 channel（而不是各起一个插件）：
 *   ① `/api` 的 RPC 拦截器是单槽位（已被 api-gateway 占），DASEP 侧只能自建 HTTP 前缀；
 *   ② 三者共享同一套信封/鉴权/限流（http.ts）与同一个 jobs 服务句柄（一次 inject 排队）；
 *   ③ 前端一次轮询（list）就能拿到「台账 + 看门狗段位 + 闸门排队」三份数据，少两次往返。
 *   代码解耦靠**文件**（http / job-source / projection / heartbeat / watchdog / gate / usage），
 *   不靠插件粒度 —— 后续 T12 继续往本目录加文件即可。
 *
 * 与 dasep-session-delete 同形态：inject 写 webServer/connection，结构化类型访问
 * DSH 运行时服务（不 import @deepseek-ai 包）；jobs 服务用递进安全读 + inject 排队
 * （缺席不阻断路由注册 —— 本桥的台账能力降级为「不可用」，前端有 UI 提示）。
 * 挂载：dasep-frontend.patch.yml 的 `dasep-task-bridge` 行（host/task-center/ 目录）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import {
  argOffset,
  argString,
  parseEnvelope,
  readBody,
  respond,
  respondError,
  type RequestEnvelope,
} from './http.ts'
import {
  findJob,
  isTerminal,
  killJob,
  listAllJobs,
  readOutput,
  resolveJobsRegistry,
  type JobViewLike,
  type JobsRegistryLike,
} from './job-source.ts'
import { listOrphaned, reconcile } from './projection.ts'
import { refreshDeclarations } from './heartbeat.ts'
import { Watchdog, WATCHDOG_INTERVAL_MS, type JobWatchView, type WatchdogSummaryView } from './watchdog.ts'
import { Gate, type GateStatusView, type GateTicketView } from './gate.ts'
import { UsageMeter, attachUsageSubscription, type UsageStatusView } from './usage.ts'

export const name = 'dasep-task-bridge'

/** cordis inject：webServer 挂路由 + connection 鉴权。jobs 刻意**不**写进模块级 inject
 *  （服务缺席会让整桥 pending，见项目 MEMORY 的桥开发纪律），走递进安全读。 */
export const inject = ['webServer', 'connection']

/** 独立 prefix 的 channel（前端 client.ts 的 DASEP_TASK_CHANNEL 同字符串镜像）。 */
const CHANNEL = 'dasep-task'

const WHERE = { file: 'dasep-desktop/host/task-center/dasep-job-bridge.ts', fn: 'apply' }

const log = () => getDefaultLogger('dasep-task-bridge')

/** 全局台账（T2a）的响应体。 */
interface TaskListValue {
  /** jobs 服务是否就绪（false = 本桥降级运行，前端显示「任务能力不可用」）。 */
  available: boolean
  /** 全量 job（含 owner），按 startedAt 降序（新的在前）。 */
  jobs: readonly (JobViewLike & { ownerId?: string; watch?: JobWatchView })[]
  /** T4：孤儿条目（重启丢失，提示可重跑）。 */
  orphaned: Awaited<ReturnType<typeof listOrphaned>>
  /** T6：看门狗本拍摘要（角标/配色 + 每个 job 的段位在 job.watch 上）。 */
  watchdog: WatchdogSummaryView
  /** T5：闸门状态（面板「排队」桶 + 开关/上限显示）。 */
  gate: GateStatusView
  /** T9-lite：今日 token 用量（**可见指标**，不拦任务 —— 形态取舍见 usage.ts 文件头）。 */
  usage: UsageStatusView
  generatedAt: number
}

/** 单个 job 的对前端视图（owner 平铺为 ownerId；看门狗段位挂 watch）。 */
function toClientJob(job: JobViewLike, watch?: JobWatchView): JobViewLike & { ownerId?: string; watch?: JobWatchView } {
  return {
    ...job,
    ...(job.owner !== undefined ? { ownerId: job.owner } : {}),
    ...(watch !== undefined ? { watch } : {}),
  }
}

export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    inject?: (deps: readonly string[], callback: (scoped: unknown) => void) => unknown
    webServer: {
      register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
    }
    connection: {
      requestRejection(request: unknown): 401 | 403 | undefined
    }
  }
  const dasepConnection = c.connection

  /** T6 看门狗（纯内存轨道）；T5 闸门（运行时状态落 `dasep-task-gate.json`，配置落 config.yml 的 `taskGate` 键）。 */
  const watchdog = new Watchdog()
  const gate = new Gate()

  // T9-lite：今日 token 用量账本（落盘 `dasep-token-usage.json` + 阈值配置 `dasep-task-usage.json`）。
  // 订阅走 `session/event` 广播 —— **必须挂得上就挂**：挂不上只是 `available:false` 的降级态，
  // 不得影响本桥其余能力（台账/闸门/看门狗照常）。
  const usage = new UsageMeter()
  if (!attachUsageSubscription(ctx, usage)) {
    log().warn('token 用量计量未挂上（任务中心其余能力不受影响，用量显示为不可用）', {
      where: `${WHERE.file}#apply`,
    })
  }

  // jobs 服务解析：先当场试（多数情况装配后期才就绪），没成就 ctx.inject 排队等它。
  // 拿不到也**不**影响路由注册 —— list 请求时还会再解析一次（兜底重取，同
  // dasep-session-delete 的 projcacheResolve 手法）。
  let jobsRegistry: JobsRegistryLike | undefined = resolveJobsRegistry(c)
  if (jobsRegistry === undefined && typeof c.inject === 'function') {
    try {
      c.inject(['jobs'], (scoped) => {
        const resolved = resolveJobsRegistry(scoped)
        if (resolved !== undefined) {
          jobsRegistry = resolved
          log().info('jobs 服务已注入，全局任务台账可用', { where: `${WHERE.file}#apply.inject` })
        }
      })
      log().info('jobs 服务尚未就绪，已排入 inject 等待（期间 list 返回 available:false）', { where: `${WHERE.file}#apply()` })
    } catch (error: unknown) {
      logCatch(log(), { ...WHERE, fn: 'apply.inject' }, error, { deps: ['jobs'] })
    }
  } else if (jobsRegistry !== undefined) {
    log().info('jobs 服务在装配期即就绪，全局任务台账可用', { where: `${WHERE.file}#apply()` })
  }

  /** 每次请求时的兜底重取（inject 回调可能因时序没触发）。 */
  function ensureJobs(): JobsRegistryLike | undefined {
    if (jobsRegistry !== undefined) return jobsRegistry
    jobsRegistry = resolveJobsRegistry(c)
    return jobsRegistry
  }

  /** 采一拍看门狗（jobs 缺席时也采 —— 传空表把老轨道清掉，避免留下幽灵告警）。 */
  function sampleWatchdog(): WatchdogSummaryView {
    const registry = ensureJobs()
    return watchdog.sample(registry === undefined ? [] : listAllJobs(registry))
  }

  // ----- handlers -----

  /** T2a + T4 + T5 + T6：全局台账 + 对账 + 看门狗段位 + 闸门状态（一次轮询全拿到）。 */
  async function handleList(): Promise<TaskListValue> {
    const registry = ensureJobs()
    const watch = sampleWatchdog()
    const gateStatus = await gate.status()
    // T9-lite：用量与 jobs 服务是否就绪**无关**（账本独立落盘）⇒ 两个分支都返回它。
    const usageStatus = await usage.status()
    if (registry === undefined) {
      // 服务不可用：仍返回孤儿投影（磁盘上的事实不因服务缺席而消失）。
      // ★ 只到 debug：list 是 3s 一拍的轮询，info/warn 会把「DSH 没重启」刷成满屏日志。
      //   降级态本身由响应里的 `available:false` 表达，UI 有专门提示。
      log().debug('list：jobs 服务不可用，本拍按降级态返回（仅孤儿投影）', {
        where: `${WHERE.file}#handleList`,
      })
      return {
        available: false,
        jobs: [],
        orphaned: await listOrphaned(),
        watchdog: watch,
        gate: gateStatus,
        usage: usageStatus,
        generatedAt: Date.now(),
      }
    }
    const live = listAllJobs(registry)
    const result = await reconcile(live)
    if (result.orphanedNow.length > 0) {
      log().info('对账发现孤儿任务（进程重启丢失，已标记 orphaned）', {
        where: `${WHERE.file}#handleList`,
        fields: { ids: result.orphanedNow.map((e) => e.id) },
      })
    }
    const jobs = [...live].sort((a, b) => b.startedAt - a.startedAt).map((j) => toClientJob(j, watch.byJob[j.id]))
    return {
      available: true,
      jobs,
      orphaned: await listOrphaned(),
      watchdog: watch,
      gate: gateStatus,
      usage: usageStatus,
      generatedAt: Date.now(),
    }
  }

  /** T2b：非消耗式读一段输出（owner 身份围栏在 job-source 内处理）。 */
  function handleFollow(args: Record<string, unknown>): Record<string, unknown> {
    const registry = ensureJobs()
    if (registry === undefined) throw new Error('jobs 服务未就绪，暂无法读取任务输出')
    const jobId = argString(args, 'jobId')
    const from = argOffset(args, 'from') ?? 0
    const found = readOutput(registry, jobId, from)
    if (found === undefined) {
      // job 消失（重启/被清/不存在）：按幂等「已消失」返回，不抛错（前端收尾）。
      // 低频且语义明确（典型的「面板还开着、DSH 重启过」），记 info 便于把界面对齐到日志。
      log().info('follow：job 已不存在（进程重启 / 已被清理），按「已消失」返回', {
        where: `${WHERE.file}#handleFollow`,
        fields: { jobId, from },
      })
      return { jobId, gone: true, chunks: [], next: from, lossy: false, status: 'failed', settled: true }
    }
    const { job, read } = found
    return {
      jobId,
      gone: false,
      chunks: read.chunks,
      next: read.next,
      lossy: read.lossy,
      status: job.status,
      settled: isTerminal(job.status),
      detail: job.detail,
      progress: job.progress,
      outputTotal: job.output.total,
      outputEarliest: job.output.earliest,
    }
  }

  /** T2b：停止一个 job。 */
  function handleKill(args: Record<string, unknown>): Record<string, unknown> {
    const registry = ensureJobs()
    if (registry === undefined) throw new Error('jobs 服务未就绪，暂无法停止任务')
    const jobId = argString(args, 'jobId')
    const reason = typeof args.reason === 'string' && args.reason.length > 0 ? args.reason : 'user-requested'
    const result = killJob(registry, jobId, reason)
    if (result === undefined) {
      // 幂等：job 不存在（已结算并被清 / 从未存在）也记一条，便于区分「用户点了但没生效」与「没点」。
      log().info('任务停止请求：job 不存在（按幂等成功处理）', {
        where: `${WHERE.file}#handleKill`,
        fields: { jobId, reason },
      })
      return { jobId, result: 'gone' }
    }
    log().info('收到任务停止请求', {
      where: `${WHERE.file}#handleKill`,
      fields: { jobId, result, reason },
    })
    return { jobId, result }
  }

  // ----- T5 闸门 handlers（详细语义见 gate.ts 文件头）-----

  /** 申请槽位：`granted` 放行 / `queued` 等 `gate/renew` 被补位。 */
  async function handleGateAcquire(args: Record<string, unknown>): Promise<GateTicketView> {
    const sessionId = argString(args, 'sessionId')
    const rawLabel = typeof args.label === 'string' ? args.label.trim() : ''
    const label = rawLabel.length > 0 ? rawLabel.slice(0, 80) : undefined
    const view = await gate.acquire(sessionId, label)
    if (view.state === 'queued') {
      log().info('任务排队等待槽位（全局并发已满）', {
        where: `${WHERE.file}#handleGateAcquire`,
        fields: { sessionId, position: view.position, limit: view.limit },
      })
    }
    return view
  }

  /** 续租（在飞每 30s 一次）+ 排队者轮询补位（同一个方法，前端只用一个定时器）。 */
  function handleGateRenew(args: Record<string, unknown>): Promise<GateTicketView> {
    return gate.renew(argString(args, 'ticket'))
  }

  /** 释放槽位（回合结束）或退队。 */
  function handleGateRelease(args: Record<string, unknown>): Promise<{ ok: boolean; promoted: string | null }> {
    const ticket = argString(args, 'ticket')
    const reason = args.reason === 'cancelled' ? 'cancelled' : 'done'
    return gate.release(ticket, reason)
  }

  /** 闸门状态（面板「排队」桶）。 */
  function handleGateStatus(): Promise<GateStatusView> {
    return gate.status()
  }

  /** 开关闸门 / 改并发上限（`limit: null` = 回到按 CPU 自动）。 */
  async function handleGateConfig(args: Record<string, unknown>): Promise<GateStatusView> {
    const input: { enabled?: boolean; limit?: number | null } = {}
    if (typeof args.enabled === 'boolean') input.enabled = args.enabled
    if (args.limit === null) input.limit = null
    else if (typeof args.limit === 'number') input.limit = args.limit
    return gate.configure(input)
  }

  /**
   * T11：调整排队位次（`delta` 负数 = 前移，正数 = 后移）；只换队列内部顺序，
   * 动不了在飞租约。返回完整状态，前端不做乐观排序。
   */
  function handleGateReorder(args: Record<string, unknown>): Promise<{ moved: boolean; status: GateStatusView }> {
    const ticket = argString(args, 'ticket')
    const delta = typeof args.delta === 'number' ? args.delta : 0
    return gate.move(ticket, delta)
  }

  // ----- 路由装配 -----

  const route = async (rawReq: unknown, rawRes: unknown): Promise<void> => {
    const req = rawReq as IncomingMessage
    const res = rawRes as ServerResponse
    // 鉴权：与 DSH 官方 /api 通道同一套裁决（Host/Origin 栅栏 → 403；浏览器 cookie → 401）。
    const rejected = dasepConnection.requestRejection(req)
    if (rejected !== undefined) {
      res.writeHead(rejected, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(rejected === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    if (req.method !== 'POST') {
      respondError(res, '', 'METHOD_NOT_ALLOWED', 'method not allowed')
      return
    }
    const raw = await readBody(req)
    const envelope: RequestEnvelope | null = raw === null ? null : parseEnvelope(raw)
    if (envelope === null) {
      respondError(res, '', 'INVALID_BODY', 'invalid body or envelope')
      return
    }
    const key = envelope.method.startsWith(`${CHANNEL}/`) ? envelope.method.slice(`${CHANNEL}/`.length) : envelope.method
    const ok = (value: unknown): void => {
      respond(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value } })
    }
    try {
      if (key === 'list') return ok(await handleList())
      if (key === 'follow') return ok(handleFollow(envelope.args))
      if (key === 'kill') return ok(handleKill(envelope.args))
      if (key === 'gate/status') return ok(await handleGateStatus())
      if (key === 'gate/acquire') return ok(await handleGateAcquire(envelope.args))
      if (key === 'gate/renew') return ok(await handleGateRenew(envelope.args))
      if (key === 'gate/release') return ok(await handleGateRelease(envelope.args))
      if (key === 'gate/config') return ok(await handleGateConfig(envelope.args))
      if (key === 'gate/reorder') return ok(await handleGateReorder(envelope.args))
      respondError(res, envelope.rpcId, 'UNKNOWN_METHOD', `未知方法：${CHANNEL}/${key}`)
    } catch (error: unknown) {
      logCatch(log(), { ...WHERE, fn: `route.${key}` }, error, { rpcId: envelope.rpcId, args: envelope.args })
      respondError(
        res,
        envelope.rpcId,
        'DASEP_TASK_ERROR',
        error instanceof Error ? error.message : String(error),
        {},
      )
    }
  }

  c.effect(
    () => c.webServer.register({ kind: 'prefix', path: `/api/${CHANNEL}`, handler: route }),
    'dasep-task-bridge: /api/dasep-task/* 任务中心（list/follow/kill/gate）',
  )

  // T6/T5 的分钟级 ticker：看门狗采样（前端没开面板时也要拍）+ 闸门回收过期租约并补位。
  // 前端开面板时每 3s 的 list 也会顺手采样，两者互不冲突（纯内存比对，幂等）。
  c.effect(() => {
    const timer = setInterval(() => {
      void (async (): Promise<void> => {
        try {
          await refreshDeclarations()
          sampleWatchdog()
          await gate.tick()
        } catch (error: unknown) {
          logCatch(log(), { ...WHERE, fn: 'ticker' }, error, {})
        }
      })()
    }, WATCHDOG_INTERVAL_MS)
    log().info('任务中心 ticker 已启动', {
      where: `${WHERE.file}#apply.effect`,
      fields: { intervalMs: WATCHDOG_INTERVAL_MS },
    })
    return () => clearInterval(timer)
  }, 'dasep-task-bridge: 看门狗采样 + 闸门回收（每分钟）')
}
