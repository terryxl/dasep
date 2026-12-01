/**
 * 单聊「本地轮次 + 后台任务」前端统一状态（2026-11-13）。
 *
 * 真源是后端 `dasep_dm_reply`（DSH 侧），前端这里只是**投影**：
 *   - 挂载读回 → 切页/刷新/换设备回来，管家回复（含报错）与结果卡都还在；
 *   - 有 pending 时轮询 → 用户不切页也能看到「正在生成…」变成终态；
 *   - 切走时组件卸载不影响：任务在 DSH 后台跑（后端 fire-and-forget），回来读回即可。
 *
 * 异常口径（用户明确要求）：**所有**报错都要捕捉并出现在管家回复气泡里。
 * 后端已把模型异常归一化成明确/通用文案写进 reply_text；这里再兜住三层前端异常：
 *   start 调用失败、状态回写失败、结果 JSON 解析失败 —— 都给通用文案并记日志，绝不静默。
 *
 * 与业务解耦：hook 只认 jobKind / jobStatus / resultJson，不知道「建团队」是什么；
 * 草案卡恢复由调用方按 jobKind 解释 resultJson。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import type { EmployeeDmJobStatus, EmployeeDmReplyWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'

const log = () => getDefaultLogger('dasep-employee.dm-jobs')

/** 前端通用兜底文案：不暴露技术黑话，也不假装知道发生了什么。 */
export const GENERIC_CLIENT_ERROR = '这一步没能完成，遇到未预期的错误。请重新发送一次需求再试；若反复失败，请查看日志或检查模型配置。'

/** 一轮本地消息（user 原话 + 管家回复），可能带后台任务状态。 */
export interface DmTurn {
  id: string
  userText: string
  replyText: string
  at: number
  jobKind: string
  jobStatus: EmployeeDmJobStatus
  resultJson: string | null
}

/** 待用户确认的团队草案（从 done 且未被消费的任务行恢复）。 */
export interface RestoredTeamDraft {
  jobId: string
  /** 触发这一轮的用户原话（点「再改改」时放回输入框）。 */
  userText: string
  /** 已解析校验过的草案对象；调用方无需再 try/catch。 */
  draft: unknown
}

/** pending 超过这个时长还没终态 → 本地标失败（后端 DSH 重启时也会自行接管）。 */
const PENDING_TIMEOUT_MS = 3 * 60_000
const POLL_MS = 1500

function toTurn(r: EmployeeDmReplyWire): DmTurn {
  return {
    id: r.id,
    userText: r.userText,
    replyText: r.replyText,
    at: r.createdAt,
    jobKind: r.jobKind,
    jobStatus: r.jobStatus,
    resultJson: r.resultJson,
  }
}

/** 以服务端为准合并，保留还没拿到真实 id 的本地乐观行（tmp- 前缀）。 */
function mergeTurns(prev: DmTurn[], rows: EmployeeDmReplyWire[]): DmTurn[] {
  const fromServer = rows.map(toTurn)
  const optimistic = prev.filter((t) => t.id.startsWith('tmp-'))
  return optimistic.length === 0 ? fromServer : [...fromServer, ...optimistic].sort((a, b) => a.at - b.at)
}

/** 结果 JSON 是否是一个可交给确认卡的最小形状（防止库里脏数据把页面打崩）。 */
function isPlausibleDraft(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  if (typeof o.teamName !== 'string' || !Array.isArray(o.employees) || o.employees.length === 0) return false
  // TeamDraftCard 会直接读这些字段（skills.length / capabilities.length），缺一个就会抛，
  // 宁可在这里判成「不合格」走通用报错，也不能让整个消息流崩掉。
  return o.employees.every((e) => {
    if (typeof e !== 'object' || e === null || Array.isArray(e)) return false
    const row = e as Record<string, unknown>
    return typeof row.key === 'string' && typeof row.name === 'string'
      && typeof row.role === 'string' && Array.isArray(row.skills) && Array.isArray(row.capabilities)
      && typeof row.sandboxMode === 'string'
  })
}

export interface UseDmJobTurns {
  turns: DmTurn[]
  /** 是否存在执行中的任务（用于禁止重复提交）。 */
  hasPending: boolean
  /** pending 超过 3 分钟仍未终态：只提示「仍在后台处理」，流程不中断、轮询不停。 */
  stalePending: boolean
  /** 立即从后端读回全量（挂载 / 轮询 / 手动刷新）。 */
  refresh: () => Promise<void>
  /** 问候类即时回执：乐观上屏 + 落库，成功后把临时 id 换成后端 id。 */
  appendGreeting: (userText: string, replyText: string) => void
  /** 启动一个后台任务：立刻上屏 pending 行，不等待耗时生成。pending 文案由后端 spec 统一给出。 */
  startJob: (input: { jobKind: string; userText: string }) => Promise<void>
  /** 回写任务状态（确认 / 取消 / 结果 UI 提交失败），本地同步更新气泡。 */
  updateJob: (id: string, patch: { replyText?: string; jobStatus?: EmployeeDmJobStatus; resultJson?: string | null }) => Promise<void>
  /** 最近一个 done 且未消费、结果可解析的 team-draft 任务；无则 null。 */
  restoredDraft: RestoredTeamDraft | null
}

export function useDmJobTurns(rpc: EmployeeRpc, employeeId: string, taskId?: string): UseDmJobTurns {
  const [turns, setTurns] = useState<DmTurn[]>([])
  const [stalePending, setStalePending] = useState(false)
  const chatKind: 'dm' | 'task' = taskId !== undefined ? 'task' : 'dm'
  const taskKey = taskId ?? ''
  /** 已经因解析失败被标过 failed 的 jobId，避免每次轮询重复回写。 */
  const badResultMarked = useRef<Set<string>>(new Set())
  const where = 'dasep-modules/dasep-employee/frontend/workspaces/employees/useDmJobTurns.ts'

  const refresh = useCallback(async () => {
    const rows = await rpc.dmReplyList(employeeId, { chatKind, taskId: taskKey })
    setTurns((prev) => mergeTurns(prev, rows))
  }, [rpc, employeeId, chatKind, taskKey])

  // 挂载读回：与会话打开并行、互不依赖（会话重建失败也不影响历史回显）。
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const rows = await rpc.dmReplyList(employeeId, { chatKind, taskId: taskKey })
        if (alive) setTurns((prev) => mergeTurns(prev, rows))
      } catch (err) {
        logCatch(log(), { file: where, fn: 'dmReplyList.mount' }, err)
      }
    })()
    return () => { alive = false }
  }, [rpc, employeeId, chatKind, taskKey])

  const hasPending = turns.some((t) => t.jobStatus === 'pending')

  // pending 轮询：只在有执行中任务时挂定时器，终态后自动停。
  useEffect(() => {
    if (!hasPending) return
    const timer = window.setInterval(() => {
      void refresh().catch((err) => {
        logCatch(log(), { file: where, fn: 'dmReplyList.poll' }, err)
      })
    }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [hasPending, refresh])

  // 超时软提示（2026-11-30 修）：pending 久未终态只提示「仍在后台处理」，**不标 failed、不写库、
  // 不停轮询**。旧实现把本地 turn 改成 failed 后 hasPending 变 false，轮询定时器随之停掉；
  // 后端 team-draft 实测可跑 4 分钟以上（前端阈值 3 分钟），成功后写回的 reply 永远到不了界面，
  // 用户只看到假的「已停止等待」，于是追问「创建好了吗」又启一轮 —— 连环误报。
  useEffect(() => {
    const stale = turns.some((t) => t.jobStatus === 'pending' && Date.now() - t.at > PENDING_TIMEOUT_MS)
    setStalePending(stale)
  }, [turns])

  const appendGreeting = useCallback((userText: string, replyText: string) => {
    const at = Date.now()
    const tmpId = `tmp-${at}`
    setTurns((prev) => [...prev, { id: tmpId, userText, replyText, at, jobKind: '', jobStatus: 'done', resultJson: null }])
    rpc
      .dmReplyAppend({ employeeId, chatKind, taskId: taskKey, intent: 'greeting', userText, replyText })
      .then((row) => {
        setTurns((prev) => prev.map((t) => (t.id === tmpId ? { ...t, id: row.id, at: row.createdAt } : t)))
      })
      .catch((err) => {
        // 落库失败不吞：这一轮仍留在本次会话可见（tmp 行），并留日志。
        logCatch(log(), { file: where, fn: 'dmReplyAppend.greeting' }, err)
      })
  }, [rpc, employeeId, chatKind, taskKey])

  const startJob = useCallback(async (input: {
    jobKind: string; userText: string
  }) => {
    try {
      const row = await rpc.dmJobStart({
        employeeId, chatKind, taskId: taskKey,
        jobKind: input.jobKind, userText: input.userText,
      })
      setTurns((prev) => {
        const turn = toTurn(row)
        return [...prev.filter((t) => t.id !== turn.id), turn].sort((a, b) => a.at - b.at)
      })
    } catch (err) {
      // 连启动都失败（RPC / 落库异常）：仍要在管家气泡里给一句人话，绝不静默。
      logCatch(log(), { file: where, fn: 'dmJobStart' }, err, { jobKind: input.jobKind })
      const at = Date.now()
      const tmpId = `tmp-jobfail-${at}`
      setTurns((prev) => [...prev, {
        id: tmpId,
        userText: input.userText,
        replyText: GENERIC_CLIENT_ERROR,
        at,
        jobKind: input.jobKind,
        jobStatus: 'failed',
        resultJson: null,
      }])
      // 尽力把这条报错也落库：dmJobStart 若是因旧 DSH 没注册新方法而失败，
      // dmReplyAppend 这个老通道通常仍可用 —— 成功了切页回来照样能看到报错。
      try {
        const row = await rpc.dmReplyAppend({
          employeeId, chatKind, taskId: taskKey,
          intent: 'createTeam', userText: input.userText, replyText: GENERIC_CLIENT_ERROR,
        })
        setTurns((prev) => prev.map((t) => (t.id === tmpId ? { ...t, id: row.id, at: row.createdAt } : t)))
      } catch (fallbackErr) {
        logCatch(log(), { file: where, fn: 'dmJobStart.fallbackAppend' }, fallbackErr)
      }
    }
  }, [rpc, employeeId, chatKind, taskKey])

  const updateJob = useCallback(async (id: string, patch: {
    replyText?: string; jobStatus?: EmployeeDmJobStatus; resultJson?: string | null
  }) => {
    // 乐观上屏：点确认/取消立刻有反馈，不等 RPC。
    setTurns((prev) => prev.map((t) => t.id === id ? {
      ...t,
      replyText: patch.replyText ?? t.replyText,
      jobStatus: patch.jobStatus ?? t.jobStatus,
      resultJson: patch.resultJson === undefined ? t.resultJson : patch.resultJson,
    } : t))
    try {
      await rpc.dmJobUpdate({ id, ...patch })
    } catch (err) {
      // 回写失败不吞：本地结果保留（tmp 不回退），留日志；下次刷新会以后端为准。
      logCatch(log(), { file: where, fn: 'dmJobUpdate' }, err, { id, status: patch.jobStatus ?? '' })
    }
  }, [rpc])

  // 恢复结果卡（纯计算，不产生任何副作用）：
  // 取最近一条 done、结果可解析、未 consumed 的 team-draft；坏结果单独收集交给下面的 effect 处理。
  // 也把 badResultMarked 里的 id 排除掉 —— 回写失败后若被轮询重新拉回 done，
  // 不会让同一个坏结果反复进候选、反复触发写库。
  const draftScan = useMemo(() => {
    const candidates = turns
      .filter((t) => t.jobKind === 'team-draft' && t.jobStatus === 'done' && t.resultJson !== null
        && !badResultMarked.current.has(t.id))
      .sort((a, b) => b.at - a.at)
    let restored: RestoredTeamDraft | null = null
    const broken: Array<{ id: string; err: unknown }> = []
    for (const t of candidates) {
      try {
        const parsed: unknown = JSON.parse(t.resultJson ?? '')
        if (!isPlausibleDraft(parsed)) throw new Error('结果不是合法的团队草案')
        if (restored === null) restored = { jobId: t.id, userText: t.userText, draft: parsed }
      } catch (err) {
        broken.push({ id: t.id, err })
      }
    }
    return { restored, broken }
  }, [turns])

  // 副作用统一放 effect：解析失败也走「所有报错都要捕捉」——
  // 记日志 + 标 failed + 通用文案，按 jobId 去重不重复回写。
  useEffect(() => {
    for (const b of draftScan.broken) {
      if (badResultMarked.current.has(b.id)) continue
      badResultMarked.current.add(b.id)
      logCatch(log(), { file: where, fn: 'restoreDraft.parse' }, b.err, { jobId: b.id })
      void updateJob(b.id, { jobStatus: 'failed', replyText: GENERIC_CLIENT_ERROR, resultJson: null })
    }
  }, [draftScan, updateJob])

  return {
    turns,
    hasPending,
    stalePending,
    refresh,
    appendGreeting,
    startJob,
    updateJob,
    restoredDraft: draftScan.restored,
  }
}
