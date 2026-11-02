/**
 * 任务 token 用量聚合（审计报告页「token消耗」列的数据源）。
 *
 * ## 数据源
 * `~/.dasep/dasep-token-usage.json` —— host 侧 task-center 的 `UsageMeter` 落盘
 * （`dasep-desktop/host/task-center/usage.ts`）：它订阅 DSH `session/event` 的
 * `assistant/message.data.usage`（**供应商上报的精确值**，不是字符估算）按
 * 「本地日 + sessionId」分桶累计。
 *
 * ## 口径
 * 账本是按日的桶（保留 31 天）→ 这里对**全部日桶**按 sessionId 求和，得到「该会话历史总用量」；
 * 再把 sessionId 归到任务（`dasep_employee_session.chat_kind='task'` 的 session_key）。
 * 一个任务可能有多条会话（重开会话会换 sessionId），全部累加。
 *
 * ## 边界（必须知道，别把 0 当真相）
 * - 账本**不回溯**计量桥启用前的会话（usage.ts 的设计取舍：会话日志是多帧 zstd，逐帧遍历脆弱）。
 *   老任务的会话在账本里查不到 → 这里给 0，并由 `available` 标志让 UI 显示「—」而不是「0」。
 * - 用户换机器 / 清空 `~/.dasep` → 历史用量丢失，同样是「—」。
 * - 本模块**只读**账本，从不写（写盘归 host 的 UsageMeter，两处写会互相覆盖）。
 *
 * 为什么不在前端算：账本在用户主目录，浏览器侧读不到；也不该为一行数字把会话事件全拉一遍。
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { getDataRoot, getDefaultLogger, logCatch } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.usage')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/task-usage.ts' }

/** 单个任务的用量汇总（wire 形状，直接返回给前端）。 */
export interface TaskUsage {
  /** 输入 tokens 合计。 */
  input: number
  /** 输出 tokens 合计。 */
  output: number
  /** 合计（供应商给 totalTokens 时用它，缺失时 input+output）。 */
  total: number
  /**
   * 该任务名下的 DSH 会话 id（**最近活跃在前**）。
   * 查看页据此逐会话拉「模型调用过程」（推理链路）。
   */
  sessions: string[]
  /**
   * false = 账本里**一条都没有**命中（不是「用了 0 token」，而是「查不到」）——
   * UI 据此显示「—」，避免把未知说成零消耗。
   */
  available: boolean
}

/** 账本单条 session 的累计。 */
interface SessionUsage {
  input: number
  output: number
  total: number
}

/**
 * 账本文件的候选路径。
 *
 * 与 host 的 `taskCenterFilePath`（`dirname(DASEP_DSH_HOME || ~/.dasep/dsh)`）保持同一口径，
 * 但模块后端拿不到那个函数（host 侧文件、不跨包导出）→ 这里按同样的规则自己算，
 * 并把 `getDataRoot()`（可能被 configureRoots 覆盖）作为兜底候选。
 */
function ledgerCandidates(): string[] {
  const out = new Set<string>()
  const env = process.env.DASEP_DSH_HOME?.trim() || process.env.DSH_HOME?.trim()
  if (env !== undefined && env !== '') out.add(dirname(env))
  out.add(join(homedir(), '.dasep'))
  try {
    out.add(getDataRoot())
  } catch (err) {
    // 极端环境拿不到 → 只用前两个候选。
    logCatch(log(), { ...WHERE, fn: 'ledgerCandidates' }, err, {})
  }
  return [...out].map((dir) => join(dir, 'dasep-token-usage.json'))
}

/** 账本 JSON 的窄形状（只认用到的字段；版本不符按空处理）。 */
interface LedgerFile {
  v?: unknown
  days?: unknown
}

/**
 * 读账本 → `sessionId → 累计用量`。文件缺失 / 结构不符 / 读失败**一律返回空 Map**
 * （fail-open：审计页少一列数字，不该让整个页面报错）。
 *
 * 分项口径：账本 `days[*].bySession` 只存会话的 total；`days[*].input/output` 是**日级**合计。
 * 只有当某日恰好只有一条会话时，日级分项才能无损归给它 —— 那种情况才累加 input/output，
 * 其余只累计 total（UI 展示以求和 total 为准，不展示不可靠的分项）。
 */
export async function readSessionUsage(): Promise<Map<string, SessionUsage>> {
  const ledger = new Map<string, SessionUsage>()
  for (const path of ledgerCandidates()) {
    let raw: string
    try {
      raw = await readFile(path, 'utf8')
    } catch (err) {
      const code = (err as { code?: unknown })?.code
      if (code !== 'ENOENT') {
        log().warn('读取 token 用量账本失败（按空账本处理）', { path, error: String(err) })
      }
      continue
    }
    try {
      const parsed = JSON.parse(raw) as LedgerFile
      const days = parsed.days
      if (days === null || typeof days !== 'object') continue
      for (const day of Object.values(days as Record<string, unknown>)) {
        if (day === null || typeof day !== 'object') continue
        const d = day as { input?: unknown; output?: unknown; bySession?: unknown }
        const bySession = d.bySession
        if (bySession === null || typeof bySession !== 'object') continue
        const entries = Object.entries(bySession as Record<string, unknown>)
          .filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]))
        if (entries.length === 0) continue
        const single = entries.length === 1 ? entries[0] : undefined
        for (const [sessionId, total] of entries) {
          const acc = ledger.get(sessionId) ?? { input: 0, output: 0, total: 0 }
          acc.total += total
          if (single !== undefined) {
            if (typeof d.input === 'number' && Number.isFinite(d.input)) acc.input += d.input
            if (typeof d.output === 'number' && Number.isFinite(d.output)) acc.output += d.output
          }
          ledger.set(sessionId, acc)
        }
      }
      return ledger
    } catch (err) {
      log().warn('token 用量账本解析失败（按空账本处理）', { path, error: String(err) })
      continue
    }
  }
  return ledger
}

/**
 * 把会话用量归到任务。
 *
 * @param bindings - `listTaskSessions()` 的结果（同一 taskId 可能多条，按传入顺序即为展示顺序）。
 * @param ledger - `sessionId → 用量`。
 * @param wanted - 只要这些 taskId（undefined = 全部）。前端一次只看一页，传了更省。
 */
export function aggregateTaskUsage(
  bindings: readonly { taskId: string; sessionId: string }[],
  ledger: ReadonlyMap<string, SessionUsage>,
  wanted?: readonly string[],
): Record<string, TaskUsage> {
  const allow = wanted === undefined ? null : new Set(wanted)
  const out: Record<string, TaskUsage> = {}
  for (const b of bindings) {
    if (allow !== null && !allow.has(b.taskId)) continue
    const acc = out[b.taskId] ?? { input: 0, output: 0, total: 0, sessions: [], available: false }
    // 会话清单保留全部（查看页要知道有哪些会话），用量只累加账本里有的。
    acc.sessions.push(b.sessionId)
    const usage = ledger.get(b.sessionId)
    if (usage !== undefined) {
      acc.input += usage.input
      acc.output += usage.output
      acc.total += usage.total
      acc.available = true
    }
    out[b.taskId] = acc
  }
  return out
}
