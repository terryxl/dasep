/**
 * task-center/job-source —— DSH `ctx.jobs`（JobRegistry，jobs-local）的安全读面。
 *
 * ★ 数据口径（docs/dasep/concurrency-and-tasks.zh.md §1.2.1 的关键纠正）：
 *   - `list()` **不传 caller** ⇒ 谓词恒真 = **全量**（所有会话的全部 job + 无主 job）。
 *     这是「全局任务台账」的唯一正确取数；Remote 面 `ctx.remote.job.list` 按会话围栏，
 *     拿不到别的会话，别用。
 *   - `readAt` / `kill` / `get` 对**有主** job 要求 caller === owner
 *     （jobs-local `assertAccess`：caller-less 永远匹配不上有主 job）。
 *     所以本模块的 readAt/kill 先经 `list()` 拿到该 job 的 owner，再以 **owner 身份**调用
 *     —— 我们是宿主进程内的可信后端，围栏由本模块自己表达（前端不传、也不知道 owner）。
 *   - `readAt` 是**非消耗式**读（绝对偏移），人看输出不吃模型面的消耗式游标。
 *
 * 服务解析按 dasep-session-delete 的递进策略：ctx 是惰性代理，未 inject 时直读属性抛错
 * （`cannot get property "jobs" without inject`）—— 每条单独 try 静默降级，
 * 拿不到就用 `ctx.inject(['jobs'], cb)` 排队；jobs 服务缺席**不得**让整桥 pending。
 */

import { getDefaultLogger } from '@dasep-ai/common'

/** 本模块 scope（探测失败只到 debug —— 见下方 catch 注释）。 */
const log = () => getDefaultLogger('dasep-task-jobs')

/** JobView 的结构子集（vendor jobs/view.ts；只声明我们消费的字段）。 */
export interface JobViewLike {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly owner?: string
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  readonly progress?: string
  readonly detail?: string
  readonly startedAt: number
  readonly finishedAt?: number
  readonly output: { readonly total: number; readonly earliest: number }
}

/** JobChunk（vendor jobs/view.ts）：绝对偏移 + 文本 + 通道 + 丢失标记。 */
export interface JobChunkLike {
  readonly at: number
  readonly text: string
  readonly channel?: 'stdout' | 'stderr' | 'log'
  readonly gapBefore?: true
}

/** JobOutputRead（vendor jobs/types.ts）：非消耗式读的结果。 */
export interface JobOutputReadLike {
  readonly chunks: readonly JobChunkLike[]
  readonly next: number
  readonly lossy: boolean
}

/** JobRegistry（jobs-local）的结构子集：`caller` 缺席 = 全量/无围栏匹配无主。 */
export interface JobsRegistryLike {
  list(caller?: string): JobViewLike[]
  get(id: string, caller?: string): JobViewLike
  readAt(id: string, from: number, caller?: string): JobOutputReadLike
  kill(id: string, caller?: string, reason?: string): 'requested' | 'already-finished'
}

/** cordis ctx 的最小面（只声明用到的，避免 import vendor 包）。 */
interface ScopedCtxLike {
  get?: (name: string, strict?: boolean) => unknown
  root?: { get?: (name: string, strict?: boolean) => unknown }
  jobs?: unknown
}

/**
 * 解析 jobs 服务（递进安全读）。返回 undefined = 尚未就绪（装配时序内属预期，不落 error）。
 */
export function resolveJobsRegistry(scoped: unknown): JobsRegistryLike | undefined {
  const c = scoped as ScopedCtxLike | undefined
  const reads: (() => unknown)[] = [
    () => c?.get?.('jobs'),
    () => c?.get?.('jobs', false),
    () => c?.root?.get?.('jobs'),
    () => c?.jobs,
  ]
  for (const read of reads) {
    try {
      const value = read()
      if (isJobsRegistry(value)) return value
    } catch (error: unknown) {
      // ★ 刻意**不记 error**（同 dasep-meta / dasep-session-delete 的结论）：未 inject 时
      //   直读属性抛错是**正常装配时序**，记成 error 会把每次启动都渲染成"启动报错"。
      //   退到 debug —— 默认 info 阈值下不落盘，排查时把 level 调 debug 才看得到。
      log().debug('jobs 服务本次探测未命中（未 inject / 跨隔离域），继续试下一条读法', {
        where: 'job-source.ts#resolveJobsRegistry',
        fields: { error: error instanceof Error ? error.message : String(error) },
      })
    }
  }
  return undefined
}

function isJobsRegistry(value: unknown): value is JobsRegistryLike {
  if (value === null || typeof value !== 'object') return false
  const v = value as Partial<JobsRegistryLike>
  return typeof v.list === 'function' && typeof v.readAt === 'function' && typeof v.kill === 'function'
}

/** 终态集合（结算后不再推进）。 */
export function isTerminal(status: JobViewLike['status']): boolean {
  return status === 'completed' || status === 'killed' || status === 'failed'
}

/** 全量台账（不传 caller）。jobs 服务未就绪时返回空表。 */
export function listAllJobs(registry: JobsRegistryLike): JobViewLike[] {
  return registry.list()
}

/** 按 id 在全量台账里找 job（拿 owner 用的内部步骤）。 */
export function findJob(registry: JobsRegistryLike, jobId: string): JobViewLike | undefined {
  return registry.list().find((j) => j.id === jobId)
}

/**
 * 非消耗式读一段输出。内部先查 owner，再以 owner 身份调 `readAt`（围栏语义见文件头）。
 * job 不存在 / 已被清除 → undefined（前端按「已消失」处理，不是错误）。
 */
export function readOutput(
  registry: JobsRegistryLike,
  jobId: string,
  from: number,
): { job: JobViewLike; read: JobOutputReadLike } | undefined {
  const job = findJob(registry, jobId)
  if (job === undefined) return undefined
  const read = registry.readAt(jobId, from, job.owner)
  return { job, read }
}

/**
 * 停止一个 job（以 owner 身份）。返回 vendor 的两种结果之一：
 * `requested`（已请求取消）| `already-finished`（早已终态）。
 * ⚠️ 都**不等于**「已停止」—— 前端必须等下一拍 list/follow 看到终态帧再更新 UI。
 * job 不存在 → undefined（前端按幂等成功处理）。
 */
export function killJob(
  registry: JobsRegistryLike,
  jobId: string,
  reason?: string,
): 'requested' | 'already-finished' | undefined {
  const job = findJob(registry, jobId)
  if (job === undefined) return undefined
  return registry.kill(jobId, job.owner, reason)
}
