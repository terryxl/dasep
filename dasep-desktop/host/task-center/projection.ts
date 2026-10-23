/**
 * task-center/projection —— T4「任务投影持久化 + 启动对账」。
 *
 * 为什么必须做：`jobs-local` 是**进程内内存表**（vendor 源码定死）—— DSH 重启 =
 * 后台 job 全部蒸发。不做这层，重启后就是「界面显示在跑、实际早死了」，
 * 与 session/list 的僵尸坑同款问题（docs/dasep/concurrency-and-tasks.zh.md §五·2）。
 *
 * 机制（与 session-tombstones.json 同款思路：落盘在宿主，跨 origin）：
 *  - 每次全局 `list` 请求时做一次**对账**（reconcile）：
 *      live job  → upsert 投影 + 刷新 lastSeenAt；
 *      投影里有、运行时没有的 `running/stopping` 条目 → 标记 `orphaned`
 *      （进程重启丢了），**提示用户可重跑，不自动重跑**（环境已变，重跑可能重复副作用）。
 *  - 持久化文件：`<dasep home>/dasep-task-projection.json`
 *    （`dshHome()` 的上一级 = dasep home，与 session-tombstones.json 同目录）。
 *  - 写盘走串行链（并发请求不互相覆盖）；lastSeenAt 的日常刷新**不**落盘
 *    （前端 3s 一拍，真每拍写盘太吵），只有**结构性变化**（新增/状态迁移/孤儿化/清理）才写。
 *  - 孤儿条目保留 7 天后清理；条目总量上限 200（超限先丢最旧的孤儿/终态）。
 */

import { readFile } from 'node:fs/promises'
import { getDefaultLogger, errText } from '@dasep-ai/common'
import { taskCenterFilePath, writeTextFile } from './paths.ts'
import type { JobViewLike } from './job-source.ts'

/** 本模块 scope（与其它 task-center 模块同为 `dasep-task-*`，便于按 scope 过滤整条链路）。 */
const log = () => getDefaultLogger('dasep-task-projection')

/** 投影文件版本（结构不兼容时 +1，读侧按版本丢弃旧数据）。 */
const PROJECTION_VERSION = 1

/** 孤儿/终态条目的保留时长（毫秒）：7 天。 */
const RETAIN_MS = 7 * 24 * 60 * 60 * 1000

/** 条目总量上限：超过先丢最旧的「孤儿或已终态」条目。 */
const MAX_ENTRIES = 200

/** 单条任务投影。 */
export interface TaskProjectionEntry {
  id: string
  kind: string
  label: string
  /** owner 会话全键（`session-<uuid>`）；无主 job 缺省。 */
  ownerId?: string
  startedAt: number
  /** 最近一次见到的状态（live 同步自运行时；orphaned 只出现在投影侧）。 */
  status: JobViewLike['status'] | 'orphaned'
  /** 最近一次确认还活着的时间（epoch ms）。 */
  lastSeenAt: number
  progress?: string
  detail?: string
  finishedAt?: number
  /** 被判孤儿的时间（epoch ms；仅 orphaned 条目有）。 */
  orphanedAt?: number
}

interface ProjectionFile {
  version: number
  jobs: Record<string, TaskProjectionEntry>
}

/** 内存缓存（undefined = 尚未从磁盘加载）。 */
let cache: ProjectionFile | undefined = undefined

/** 写盘串行链：读-改-写全程排队。 */
let persistQueue: Promise<void> = Promise.resolve()

/** 本进程内「投影是否发生过结构性变化」——由 reconcile 返回给桥层打日志。 */
export interface ReconcileResult {
  /** 本轮 upsert 的 live 条目数。 */
  live: number
  /** 本轮新判孤儿（running/stopping → orphaned）的条目。 */
  orphanedNow: TaskProjectionEntry[]
  /** 本轮清理掉的过期/超限条目 id。 */
  pruned: string[]
}

/** 投影文件路径：`<dasep home>/dasep-task-projection.json`（home 口径见 paths.ts）。 */
function projectionPath(): string {
  return taskCenterFilePath('dasep-task-projection.json')
}

/** 从磁盘加载（幂等；文件不存在 / 坏 JSON / 版本不符都视为空表）。 */
async function ensureLoaded(): Promise<ProjectionFile> {
  if (cache !== undefined) return cache
  let file: ProjectionFile = { version: PROJECTION_VERSION, jobs: {} }
  try {
    const raw = await readFile(projectionPath(), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object') {
      const p = parsed as { version?: unknown; jobs?: unknown }
      if (p.version === PROJECTION_VERSION && p.jobs !== null && typeof p.jobs === 'object') {
        const jobs: Record<string, TaskProjectionEntry> = {}
        for (const [id, entry] of Object.entries(p.jobs as Record<string, unknown>)) {
          if (entry !== null && typeof entry === 'object') {
            const e = entry as Record<string, unknown>
            if (typeof e.id === 'string' && typeof e.status === 'string' && typeof e.startedAt === 'number') {
              jobs[id] = e as unknown as TaskProjectionEntry
            }
          }
        }
        file = { version: PROJECTION_VERSION, jobs }
      }
    }
  } catch (error: unknown) {
    const code = (error as { code?: unknown }).code
    // ENOENT = 首次运行（还没写过投影），预期；其余（坏 JSON / 权限 / 编码）必须留痕 ——
    // 静默按空表处理会让「磁盘上的孤儿记录凭空消失」而无人知晓。
    if (code !== 'ENOENT') {
      log().warn('投影文件读取失败（按空表处理，重启对账将看不到历史孤儿）', {
        where: 'projection.ts#ensureLoaded',
        fields: { path: projectionPath(), error: errText(error), code: String(code ?? '') },
      })
    }
  }
  cache = file
  return file
}

/** 落盘（经串行链；失败只告警，不阻断调用方）。 */
function persist(): void {
  const snapshot = cache ?? { version: PROJECTION_VERSION, jobs: {} }
  persistQueue = persistQueue.then(async () => {
    const path = projectionPath()
    try {
      await writeTextFile(path, JSON.stringify(snapshot, null, 2))
    } catch (error: unknown) {
      // 写失败只告警：投影是「重启对账」的辅助，不阻断 list 响应（内存里的 live 台账仍准）。
      log().warn('投影文件写入失败（本拍展示不受影响，重启后对账会缺这段历史）', {
        where: 'projection.ts#persist',
        fields: { path, error: errText(error) },
      })
    }
  })
}

/**
 * 对账：live 运行时视图 vs 磁盘投影。每次全局 list 请求调用一次（本地查表，开销可忽略）。
 *
 * - live 条目 upsert（结构性变化才落盘）；
 * - 投影里 `running/stopping`、运行时却没有的 → 标 `orphaned`（进程重启丢了）；
 * - 过期孤儿/终态清理 + 总量上限。
 */
export async function reconcile(live: readonly JobViewLike[]): Promise<ReconcileResult> {
  const file = await ensureLoaded()
  const now = Date.now()
  const orphanedNow: TaskProjectionEntry[] = []
  let structural = false

  // ① live upsert。
  for (const job of live) {
    const prev = file.jobs[job.id]
    const entry: TaskProjectionEntry = {
      id: job.id,
      kind: job.kind,
      label: job.label,
      ...(job.owner !== undefined ? { ownerId: job.owner } : {}),
      startedAt: job.startedAt,
      status: job.status,
      lastSeenAt: now,
      ...(job.progress !== undefined ? { progress: job.progress } : {}),
      ...(job.detail !== undefined ? { detail: job.detail } : {}),
      ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
    }
    const changed =
      prev === undefined ||
      prev.status !== entry.status ||
      prev.progress !== entry.progress ||
      prev.detail !== entry.detail ||
      prev.finishedAt !== entry.finishedAt
    file.jobs[job.id] = entry
    if (changed) structural = true
  }

  // ② 失踪判定：投影里仍 running/stopping、运行时却没了 ⇒ 孤儿（重启/被清）。
  const liveIds = new Set(live.map((j) => j.id))
  for (const entry of Object.values(file.jobs)) {
    if (entry.status === 'orphaned') continue
    if (!liveIds.has(entry.id) && (entry.status === 'running' || entry.status === 'stopping')) {
      const marked: TaskProjectionEntry = {
        ...entry,
        status: 'orphaned',
        orphanedAt: now,
        detail: '进程重启，后台任务已丢失（DSH jobs 为内存表）',
      }
      file.jobs[entry.id] = marked
      orphanedNow.push(marked)
      structural = true
    }
  }

  // ③ 清理：过期孤儿/终态 + 总量上限。
  const pruned: string[] = []
  for (const [id, entry] of Object.entries(file.jobs)) {
    const endedAt = entry.orphanedAt ?? entry.finishedAt
    if (endedAt !== undefined && now - endedAt > RETAIN_MS) {
      delete file.jobs[id]
      pruned.push(id)
      structural = true
    }
  }
  const ids = Object.keys(file.jobs)
  if (ids.length > MAX_ENTRIES) {
    const droppable = ids
      .map((id) => file.jobs[id] as TaskProjectionEntry)
      .filter((e) => e.status === 'orphaned' || e.finishedAt !== undefined)
      .sort((a, b) => (a.orphanedAt ?? a.finishedAt ?? 0) - (b.orphanedAt ?? b.finishedAt ?? 0))
    for (const entry of droppable) {
      if (Object.keys(file.jobs).length <= MAX_ENTRIES) break
      delete file.jobs[entry.id]
      pruned.push(entry.id)
      structural = true
    }
  }

  if (structural) persist()
  return { live: live.length, orphanedNow, pruned }
}

/** 当前全部孤儿条目（按 orphanedAt 降序，新的在前）。 */
export async function listOrphaned(): Promise<TaskProjectionEntry[]> {
  const file = await ensureLoaded()
  return Object.values(file.jobs)
    .filter((e) => e.status === 'orphaned')
    .sort((a, b) => (b.orphanedAt ?? 0) - (a.orphanedAt ?? 0))
}

/** 当前全部投影条目（孤儿 + 终态存档；live 不经过这里，前端以 list 的 live 为准）。 */
export async function listArchived(): Promise<TaskProjectionEntry[]> {
  const file = await ensureLoaded()
  return Object.values(file.jobs).filter((e) => e.status !== 'running' && e.status !== 'stopping')
}
