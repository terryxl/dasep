/**
 * task-center/heartbeat —— T14「心跳协议」声明注册表 + 阈值解析（看门狗的输入）。
 *
 * 为什么需要它（docs/dasep/concurrency-and-tasks.zh.md §4.3(b)）：统一的「多久没动静算卡死」
 * 阈值必然误报 —— 「等人工审批 4 小时」和「真卡死」在同一个阈值下外部不可区分。所以让任务
 * **自己声明预期节奏**：
 *
 *   expectedCadenceMs         我预计每 N ms 会有**产出**（S3）—— 轮询型任务如 5s
 *   expectedStallToleranceMs  我允许的**进展**（S2）静默上限 —— 等审批可给 4h
 *   deadlineMs                我一个任务最多跑多久 —— 超了**建议**（不自动）kill
 *
 * ★ 不改 vendor 类型：声明写在本模块的注册表文件
 *   `<dasep home>/dasep-task-heartbeats.json`，按 `kind`（覆盖一类任务）或
 *   `jobId`（精确覆盖）匹配；`byId` 优先于 `byKind`。缺省走全局默认。
 *   ⚠️ job label 里塞指令的写法**刻意不做** —— label 是给人看的，解析它会把展示文案变成协议。
 *
 * ★ 与 `timeoutMs` 的分工（别混，见 §4.3 兜底那段）：
 *   - `timeoutMs`（`dasep-plugins/connectors/dasep-connector-core/src/tool-timeout.ts`）是
 *     **硬上限**：到点工具必然返回错误 —— 保底、防永久挂起。
 *   - `expectedCadenceMs` 是**软预期**：用来算「该不该告警」—— 降噪、防误报。
 *   一个保底一个降噪，两个都要；**别拿 timeoutMs 代替心跳**（长任务需要一个"允许一直跑"的
 *   timeoutMs + 一个"多久没动静要提醒"的心跳）。
 *
 * 缓存策略：内存表 + mtime 比对，`refreshDeclarations()` 异步刷新（看门狗 ticker 每分钟调一次，
 * 手改文件不必重启 DSH 即生效）。`declarationFor()` 保持**同步**（看门狗采样是同步路径）。
 */

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import { getDefaultLogger } from '../../../dasep-common/dist/index.js'

/** 声明文件版本（结构不兼容时 +1，读侧按版本丢弃旧数据）。 */
const HEARTBEAT_VERSION = 1

/** 全局默认阈值（未声明时用）—— 与 §4.3(c) 一致：T1=2min，T2=3min，deadline=30min。 */
export const DEFAULT_OUTPUT_STALL_MS = 2 * 60 * 1000
export const DEFAULT_PROGRESS_STALL_TOLERANCE_MS = 3 * 60 * 1000
export const DEFAULT_DEADLINE_MS = 30 * 60 * 1000

/** 告警 → 劝退的升级倍数：`progressIdle > 3 × T2` 判 `overdue`（§4.3(c) 第三段）。 */
export const ESCALATE_FACTOR = 3

/** 声明值的合法区间（防御手写文件的荒唐值：不能让 0/负数把看门狗打成永告警）。 */
const MIN_MS = 1000
const MAX_MS = 24 * 60 * 60 * 1000

const log = () => getDefaultLogger('dasep-task-heartbeat')

/** 任务自报的预期节奏（全部可选）。 */
export interface HeartbeatDeclaration {
  /** 「我预计每 N ms 会有产出」（S3）。 */
  expectedCadenceMs?: number
  /** 「我允许的进展（S2）静默上限」—— 例如等审批 4h。 */
  expectedStallToleranceMs?: number
  /** 「我一个任务最多跑多久」。 */
  deadlineMs?: number
}

/** 解析后的阈值（看门狗直接用）。 */
export interface ResolvedThresholds {
  /** S3（产出）静默多久算可疑（= expectedCadenceMs ?? 默认 2min）。 */
  outputStallMs: number
  /** S2（进展）静默多久算可疑（= expectedStallToleranceMs ?? 默认 3min）。 */
  progressStallMs: number
  /** 升级为「劝退」的 S2 静默阈值（= 3 × progressStallMs）。 */
  escalateMs: number
  /** 任务超期阈值（= deadlineMs ?? 默认 30min）。 */
  deadlineMs: number
  /** true = 至少有一项来自声明（而非全局默认）。 */
  declared: boolean
}

interface HeartbeatFile {
  version: number
  byKind: Record<string, HeartbeatDeclaration>
  byId: Record<string, HeartbeatDeclaration>
}

const EMPTY: HeartbeatFile = { version: HEARTBEAT_VERSION, byKind: {}, byId: {} }

/** 内存表（undefined = 尚未加载过）。 */
let cache: HeartbeatFile = EMPTY
let cacheMtimeMs = -1
/** 上次 stat 的时间（避免每个 tick 都打盘）。 */
let lastCheckAt = 0
const RECHECK_MS = 30_000

/** 声明文件路径：`<dasep home>/dasep-task-heartbeats.json`（与投影/闸门同目录）。 */
export function heartbeatPath(): string {
  const env = process.env.DASEP_DSH_HOME?.trim() || process.env.DSH_HOME?.trim()
  const dshHome = env || join(homedir(), '.dasep', 'dsh')
  return join(dirname(dshHome), 'dasep-task-heartbeats.json')
}

/** 把声明值收敛到合法区间（NaN / 非数字 / 越界一律丢弃）。 */
function normalizeMs(value: unknown, field: string, where: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    log().warn('心跳声明字段不是数字，已忽略', { where, fields: { field, value: String(value) } })
    return undefined
  }
  if (value < MIN_MS || value > MAX_MS) {
    log().warn('心跳声明字段越界，已忽略', { where, fields: { field, value } })
    return undefined
  }
  return Math.round(value)
}

function normalizeDeclaration(raw: unknown, where: string): HeartbeatDeclaration | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const out: HeartbeatDeclaration = {}
  const cadence = normalizeMs(r.expectedCadenceMs, 'expectedCadenceMs', where)
  const stall = normalizeMs(r.expectedStallToleranceMs, 'expectedStallToleranceMs', where)
  const deadline = normalizeMs(r.deadlineMs, 'deadlineMs', where)
  if (cadence !== undefined) out.expectedCadenceMs = cadence
  if (stall !== undefined) out.expectedStallToleranceMs = stall
  if (deadline !== undefined) out.deadlineMs = deadline
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * 重新读取声明文件（幂等；mtime 未变则跳过）。
 * 文件不存在 / 坏 JSON / 版本不符一律按空表处理 —— 声明是**可选增强**，坏了不能影响看门狗活着。
 */
export async function refreshDeclarations(force = false): Promise<void> {
  const now = Date.now()
  if (!force && now - lastCheckAt < RECHECK_MS) return
  lastCheckAt = now
  const path = heartbeatPath()
  try {
    const info = await stat(path)
    if (info.mtimeMs === cacheMtimeMs) return
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') throw new Error('根节点不是对象')
    const p = parsed as { version?: unknown; byKind?: unknown; byId?: unknown }
    if (p.version !== HEARTBEAT_VERSION) {
      log().warn('心跳声明版本不符，按空表处理', { where: 'heartbeat.ts#refreshDeclarations', fields: { version: String(p.version) } })
      cache = EMPTY
      cacheMtimeMs = info.mtimeMs
      return
    }
    const byKind: Record<string, HeartbeatDeclaration> = {}
    const byId: Record<string, HeartbeatDeclaration> = {}
    for (const [key, value] of Object.entries((p.byKind ?? {}) as Record<string, unknown>)) {
      const decl = normalizeDeclaration(value, `byKind.${key}`)
      if (decl !== undefined) byKind[key] = decl
    }
    for (const [key, value] of Object.entries((p.byId ?? {}) as Record<string, unknown>)) {
      const decl = normalizeDeclaration(value, `byId.${key}`)
      if (decl !== undefined) byId[key] = decl
    }
    cache = { version: HEARTBEAT_VERSION, byKind, byId }
    cacheMtimeMs = info.mtimeMs
    log().info('心跳声明已加载', {
      where: 'heartbeat.ts#refreshDeclarations',
      fields: { kinds: Object.keys(byKind), ids: Object.keys(byId) },
    })
  } catch (error: unknown) {
    const code = (error as { code?: unknown }).code
    if (code === 'ENOENT') return
    log().warn('心跳声明读取失败（按空表处理）', {
      where: 'heartbeat.ts#refreshDeclarations',
      fields: { path, error: error instanceof Error ? error.message : String(error) },
    })
  }
}

/** 取一个 job 的声明（byId 覆盖 byKind；都没有返回空对象）。 */
export function declarationFor(kind: string, jobId: string): HeartbeatDeclaration {
  return { ...(cache.byKind[kind] ?? {}), ...(cache.byId[jobId] ?? {}) }
}

/** 声明 → 解析后的阈值（缺项回落全局默认）。 */
export function resolveThresholds(decl: HeartbeatDeclaration): ResolvedThresholds {
  const outputStallMs = decl.expectedCadenceMs ?? DEFAULT_OUTPUT_STALL_MS
  const progressStallMs = decl.expectedStallToleranceMs ?? DEFAULT_PROGRESS_STALL_TOLERANCE_MS
  return {
    outputStallMs,
    progressStallMs,
    escalateMs: progressStallMs * ESCALATE_FACTOR,
    deadlineMs: decl.deadlineMs ?? DEFAULT_DEADLINE_MS,
    declared: Object.keys(decl).length > 0,
  }
}
