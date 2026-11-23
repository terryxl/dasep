/**
 * useTeamTaskCards —— 群聊窗口里的「本次任务拆分」卡片（2026-10-31）。
 *
 * 与单聊的区别：群聊消息落 SQLite 纯文本，拿不到工具调用事件，所以后端在
 * `task_assign` 的派发播报消息上写了 `taskIds`（这批任务 id），这里据此取状态。
 *
 * 一张卡 = 一条播报消息 = 一次拆分。群里派了三次就有三张卡，各看各的，
 * 不会出现「每条消息都显示群聊全部任务」那种重复噪音。
 *
 * 与单聊共用同一套模板（`buildTaskPlanHtml`），所以样式/排序/状态徽章完全一致。
 */
import { useEffect, useMemo, useState } from 'react'
import { buildTaskPlanHtml } from '@dasep-ai/component'
import type { MockUiDefinition, TaskPlanCardTask } from '@dasep-ai/component'
import type { TeamChatMessage, TeamChatTransport } from './useTeamChat'
import type { TeamTaskWire } from '../services/employee.rpc'

/** 卡片刷新间隔：任务板 15s，群聊里被盯着看，稍快一点。 */
const POLL_MS = 10000

/** 返回：cards = 按「消息 id → 卡片定义」（渲染层直接 `cards.get(m.id)`）；
 *  titleById = taskId → 任务标题（SLA 播报里标题转任务内链用，2026-11-04）。 */
export function useTeamTaskCards(
  transport: TeamChatTransport,
  messages: readonly TeamChatMessage[],
  teamName: string,
  nameById: ReadonlyMap<string, string>,
): { cards: Map<string, MockUiDefinition>; titleById: Map<string, string> } {
  /** 消息 id → 本批任务 id（**只认派发播报**：卡片只给 task_assign 挂；SLA 看门狗等
   *  系统播报 2026-11-04 起也带 taskIds（供标题转任务内链），但绝不能冒出卡片）。 */
  const batches = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const msg of messages) {
      const ids = msg.taskIds
      if (ids === undefined || ids.length === 0) continue
      // 派发播报的两个固定开头（collab-tools task_assign 播报文案）；其余带 taskIds 的消息不挂卡。
      if (!/已提出 \d+ 个任务待确认|已派发 \d+ 个任务/.test(msg.content)) continue
      m.set(msg.id, ids)
    }
    return m
  }, [messages])

  /** 所有带 taskIds 消息的 id 并集（含 SLA 播报）：一次 IN 查询覆盖卡片 + 标题映射。 */
  const allIds = useMemo(() => {
    const out: string[] = []
    for (const msg of messages) {
      const ids = msg.taskIds
      if (ids === undefined) continue
      for (const id of ids) if (!out.includes(id)) out.push(id)
    }
    return out
  }, [messages])

  /**
   * 任务快照 + 内容签名。
   * 用签名判等是为了让「状态没变」的轮询**不触发重渲染**（否则每 10s 整个消息列表都要重跑一遍）。
   */
  const [snap, setSnap] = useState<{ sig: string; list: TeamTaskWire[] }>({ sig: '', list: [] })
  useEffect(() => {
    const fetchStatus = transport.taskStatus
    if (fetchStatus === undefined || allIds.length === 0) return
    let alive = true
    const load = () => {
      fetchStatus(allIds)
        .then((list) => {
          if (!alive) return
          const sig = list
            .map((t) => `${t.id}:${t.status}:${t.cancelledAt ?? ''}:${t.ownerId ?? ''}:${t.title}:${t.updatedAt}:${t.delegateKind ?? ''}:${t.parentTaskId ?? ''}:${t.delegatedFromOwnerId ?? ''}`)
            .join('|')
          setSnap((prev) => (prev.sig === sig ? prev : { sig, list }))
        })
        .catch(() => { /* 拉取失败保留上一次快照，卡片不至于变空 */ })
    }
    load()
    const timer = setInterval(load, POLL_MS)
    return () => { alive = false; clearInterval(timer) }
  }, [transport, allIds])

  return useMemo(() => {
    const out = new Map<string, MockUiDefinition>()
    const titles = new Map<string, string>()
    if (snap.list.length === 0) return { cards: out, titleById: titles }
    const byId = new Map(snap.list.map((t) => [t.id, t]))
    for (const t of snap.list) titles.set(t.id, t.title)
    if (batches.size === 0) return { cards: out, titleById: titles }
    for (const [msgId, ids] of batches) {
      const tasks: TaskPlanCardTask[] = []
      let updatedAt = 0
      for (const id of ids) {
        const t = byId.get(id)
        if (t === undefined) continue   // 任务查不到（脏 id / 已清库）：跳过，不编假行
        updatedAt = Math.max(updatedAt, t.updatedAt)
        tasks.push({
          id: t.id,
          title: t.title,
          // 未分配 / 名字取不到都给可直接展示的文案，模板不再兜底
          assignee: t.ownerId === null ? '未分配' : (nameById.get(t.ownerId) ?? '未知员工'),
          // 2026-11-07：status 已是独立终态；cancelledAt 兼容旧库，两者都认。
          // 卡片是概览（组件包 TaskPlanCardStatus 只有 4 值），死信降级成「已叫停」；
          // 独立文案「已转死信」在任务板 / 详情页按 TaskPhase 显示。
          status: t.status === 'cancelled' || t.status === 'dead_letter' || t.cancelledAt !== null ? 'cancelled' : t.status,
          // 协办 / 转派关系：协办反查原任务标题，转派反查转出方姓名。
          delegateKind: t.delegateKind,
          parentTitle: t.delegateKind === 'assist' && t.parentTaskId !== null ? (byId.get(t.parentTaskId)?.title ?? undefined) : undefined,
          delegateFromName: t.delegateKind === 'forward' && t.delegatedFromOwnerId !== null ? (nameById.get(t.delegatedFromOwnerId) ?? undefined) : undefined,
        })
      }
      if (tasks.length === 0) continue
      out.set(msgId, {
        // 与 TASK_PLAN_TOOL_NAME 同值；用字面量避免多一处跨包值导入（keepExportsAtRuntime 铁律）
        toolName: 'task_assign',
        html: buildTaskPlanHtml({ teamName, tasks, updatedAt }),
        // 任务卡片默认展开：折起来用户就只看得到一条「表单已折叠」
        defaultExpanded: true,
      })
    }
    return { cards: out, titleById: titles }
  }, [batches, snap, teamName, nameById])
}
