/**
 * 改派（2026-11-01）—— 真人换负责人：`pending` 是换人，`in_progress` 是**交接**。
 *
 * ## 为什么要单独一条路，而不是让 `taskUpdate` 顺手改 ownerId
 *
 * 「改内容」和「换人」的代价完全不同：改标题只动一行字，换人要让两个员工各自知道
 * （一个停手、一个接手），还可能要打断正在跑的那一轮。埋进同一个接口，就会出现
 * 「只想改个标题，结果把人手上的活打断了」这种最难查的事故。
 *
 * 所以这里把三件事绑在一起做，缺一个就变成坑：
 *   ① 换人 + 重置计时（store 的 `reassign` 负责，见那里的注释）；
 *   ② **先投喂前负责人再打断他** —— 反过来的话，投喂会被叫停闸门拦成 queued（同 `taskCancel`）；
 *   ③ 新负责人拿到「你接手了」+「前任做过一部分」两句话。只给任务说明的话，他会当成
 *      从零开始，把前任已经改过的文件再改一遍。
 *
 * ## 分支口径
 *
 * - `dispatch_state='proposed'`（还没批准）：**只换人，不投喂**。投喂就等于绕过派发确认闸
 *   —— 那是 §22 花力气装上的东西，不能从改派这里漏过去。
 * - `pending` 且已放行：投喂（他得先 claim 再开工）；但前置没完成就别投喂（串行闸）。
 * - `in_progress`：交接。投喂 + 打断前负责人 + status 不动（他已经是执行者）。
 * - 待验收（`submitted`）：拒绝。活已交完，换执行人没有意义 —— 要换先打回（打回会清交付态）。
 */
import type { IChatMessageStore, IEmployeeStore, ITaskBoardStore, ITeamStore, TeamTask } from './domain/index.ts'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

/** 系统回执发件人（`chatStore.send` 只认 `user:<uuid>`）。 */
const SYSTEM_SENDER_ID = 'user:00000000-0000-4000-8000-000000000000'

/** 日志器（惰性取，避免顶层缓存 console 兜底导致不落盘）。 */
const log = () => getDefaultLogger('dasep-employee.task')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-task-reassign.ts' }

/** 改派所需的最小依赖面（RPC 与测试都能满足）。 */
export interface TaskReassignDeps {
  taskBoard: Pick<ITaskBoardStore, 'get' | 'reassign'>
  teams: Pick<ITeamStore, 'get'>
  employees: Pick<IEmployeeStore, 'get'>
  chat: Pick<IChatMessageStore, 'send'>
  /**
   * 任务会话直投（新老负责人各一条）。
   *
   * 真人不是员工：走 `mailbox` 会被「发件人不存在」拒掉。这条路与验收打回 / 求助答复同款。
   * 未注入 → 只改人不通知（返回值里 `notified=false`，UI 要如实说「消息没送到」）。
   */
  sendToTaskChat?: (employeeId: string, taskId: string, text: string) => Promise<unknown>
  /** 打断前负责人的任务轮。改派 = 交接，两个人同时动同一批文件是最坏的结果。未注入 → 跳过。 */
  interruptTaskChat?: (employeeId: string, taskId: string) => Promise<unknown>
}

/** 改派结果（UI 据此决定文案：谁接手了、消息有没有真送到、有没有打断）。 */
export interface ReassignResult {
  task: TeamTask
  /** 原负责人（null = 原先没人认领）。 */
  fromOwnerId: string | null
  toOwnerId: string
  /** 新负责人是否真的收到任务消息。 */
  notified: boolean
  /** 是否真的打断了前负责人正在跑的那一轮（false 可能只是他本来就没在跑）。 */
  interrupted: boolean
}

/** 播报失败一律吞掉：状态已经落库，群里少一条不该让改派看起来失败。 */
async function say(deps: TaskReassignDeps, task: TeamTask, content: string): Promise<void> {
  try {
    await deps.chat.send({
      teamId: task.teamId,
      senderKind: 'human',
      senderId: SYSTEM_SENDER_ID,
      senderName: '任务看板',
      content,
    })
    } catch (err) {
        // 播报失败不影响改派结果（最佳努力：状态已落库）。
        log().warn('改派播报失败（最佳努力，状态已落库）', {
            where: `${WHERE.file}#say()`,
            teamId: task.teamId,
            error: String(err),
        })
    }
}

/** 前置任务是否全部完成（串行闸：没完成就投喂 = 让串行链变并行）。 */
async function depsDone(deps: TaskReassignDeps, task: TeamTask): Promise<boolean> {
  for (const depId of task.blockedBy) {
    const dep = await deps.taskBoard.get(depId)
    if (dep === undefined || dep.status !== 'completed' || dep.cancelledAt !== null) return false
  }
  return true
}

/** 任务说明的第一段（投喂时带一句就够，全文在任务板上）。 */
function brief(task: TeamTask): string {
  const text = (task.description ?? '').trim()
  if (text === '') return ''
  const firstLine = text.split('\n').find((line) => line.trim() !== '') ?? ''
  return firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine
}

/**
 * 改派并交接。
 *
 * @param toEmployeeId 新负责人（**必须在本团队**：store 只校验在职，跨团队的人接不了这条活）。
 * @param by 发起人显示名（审计与群播报用；真人的名字不在员工表里，只能由调用方给）。
 */
export async function reassignTask(
  deps: TaskReassignDeps,
  task: TeamTask,
  toEmployeeId: string,
  by: string,
  /**
   * 新的指派来源（2026-12-01）：真人从任务板改派 = `'human-board'`。
   * 不传 = 不动原值 —— `assign_source` 决定员工能不能「拒接」，旧调用方不能把它抹掉。
   */
  assignSource?: 'human-direct' | 'human-board' | 'employee',
): Promise<ReassignResult> {
  // 2026-11-07：三种终态各自给准确提示（叫停 / 死信 / 真完成是三件事，不能混成一句「已完成」）。
  // cancelledAt 兼容旧库数据；DAO 的 reassign 也只用 status IN ('pending','in_progress') 放行。
  if (task.status === 'cancelled' || task.cancelledAt !== null) throw new Error('任务已叫停，不能再改派。')
  if (task.status === 'dead_letter') throw new Error('任务已转死信（需人工介入），不能再改派。')
  if (task.status === 'completed') throw new Error('任务已完成，不能再改派。')
  if (task.reviewState === 'submitted') {
    throw new Error('任务已交付待验收，换执行人没有意义：先通过验收或打回（打回会清交付态），再改派。')
  }
  // 改派给同一个人 = 幂等返回：不投喂、不打断（否则「手滑点了自己」会白打断一轮）。
  if (task.ownerId === toEmployeeId) {
    return { task, fromOwnerId: task.ownerId, toOwnerId: toEmployeeId, notified: false, interrupted: false }
  }

  const team = await deps.teams.get(task.teamId)
  const inTeam =
    team !== undefined &&
    (team.leadEmployeeId === toEmployeeId ||
      team.members.some((m) => m.memberType === 'employee' && m.employeeId === toEmployeeId))
  if (!inTeam) throw new Error('新负责人不在该团队里：只有本团队成员能接手这条任务。')

  const fromOwnerId = task.ownerId
  log().info('任务改派开始', {
    where: `${WHERE.file}#reassignTask()`,
    taskId: task.id,
    fromEmployeeId: fromOwnerId,
    toEmployeeId,
    oldStatus: task.status,
    oldDispatchState: task.dispatchState,
  })
  const next = await deps.taskBoard.reassign(task.id, task.revision, toEmployeeId, assignSource)
  log().info('任务改派完成', {
    where: `${WHERE.file}#reassignTask()`,
    taskId: next.id,
    fromEmployeeId: fromOwnerId,
    toEmployeeId,
    newStatus: next.status,
    newDispatchState: next.dispatchState,
  })
  const to = await deps.employees.get(toEmployeeId)
  const from = fromOwnerId === null ? undefined : await deps.employees.get(fromOwnerId)
  const toName = to?.name ?? '该员工'
  const fromName = from?.name ?? null
  const who = by.trim() === '' ? '真人' : by.trim()

  // 要不要投喂新负责人：草案与「等前置」都不能投 —— 前者会绕开派发确认闸，后者会把串行链变成并行。
  const proposed = next.dispatchState === 'proposed'
  const handoff = next.status === 'in_progress'
  const canStart = !handoff && !proposed && (await depsDone(deps, next))

  // 改派会清掉挂起的求助（store 侧 `reassign`）：下面「给新负责人的说明」与「给原被问 Lead 的撤销通知」
  // 都以这一判断为准（求助只可能在 `ask_state='waiting'` 时存在）。
  const askRevoked = task.askState === 'waiting'
  let notified = false
  if (handoff || canStart) {
    const head = handoff
      ? `[改派] 任务「${next.title}」现在由你接手${fromName === null ? '' : `（原负责人：${fromName}）`}。`
      : `[改派] 任务「${next.title}」派给你了${fromName === null ? '' : `（原负责人：${fromName}）`}。`
    const detail = brief(next)
    const tip = handoff
      ? '前任已经在这条任务上做过一段时间，工作目录里可能有他改过的东西 —— 先看现场再动手，别当成从零开始；' +
        '也不要因为「看着不对」就回滚他的改动，那可能是他刻意的选择。'
      : '请先认领（task_claim）再开工，按任务说明推进。'
    try {
      if (deps.sendToTaskChat !== undefined) {
        await deps.sendToTaskChat(
          toEmployeeId,
          next.id,
          `${head}\n${detail === '' ? '' : `说明：${detail}\n`}${tip}\n` +
            `（改派发起人：${who}${askRevoked ? '；此前挂起的求助已随改派撤销' : ''}）`,
        )
        notified = true
      }
    } catch (err) {
      // 投喂失败最佳努力：状态已改派，消息晚到/不到由恢复机制兜底，不算没通知。
      log().warn('新负责人投喂失败（最佳努力）', {
        where: `${WHERE.file}#reassignTask()`,
        taskId: next.id,
        toEmployeeId,
        error: String(err),
      })
      notified = false
    }
  }

  // 求助撤销通知（2026-11-03）：store 的 `reassign` 会清掉 `ask_state / asked_to`（那条求助问的是
  // 前任卡在哪），但**被问的人不知道**。若求助已投给团队 Lead，它还在等自己答复 —— 任务却早换人了，
  // 于是 Lead 卡在「等我回答」、新人卡在「没人告诉我背景」，两边互相等。
  // 真人被问（askedTo='human'）时由下面的群播报兜住（人在群里看得见那一条）。
  if (askRevoked) {
    const leadId = team?.leadEmployeeId ?? null
    if (task.askedTo === 'lead' && leadId !== null && leadId !== toEmployeeId && deps.sendToTaskChat !== undefined) {
      try {
        await deps.sendToTaskChat(
          leadId,
          next.id,
          `[改派] 任务「${next.title}」此前向你提出的求助已撤销：任务已改派给 ${toName}（发起人：${who}），不用再答复。`,
        )
        log().info('已告知原被问 Lead：求助随改派撤销', {
          where: `${WHERE.file}#reassignTask()`,
          taskId: next.id,
          leadEmployeeId: leadId,
          toEmployeeId,
        })
      } catch (err) {
        // 通知失败不阻断改派（状态已落库）；但必须留痕：Lead 可能还在等一个不会来的答复。
        log().warn('原被问 Lead 的「求助撤销」通知失败（可能仍在等答复）', {
          where: `${WHERE.file}#reassignTask()`,
          taskId: next.id,
          leadEmployeeId: leadId,
          error: String(err),
        })
      }
    }
  }

  // 前负责人：先告知，再打断（顺序不能反 —— 打断之后投喂会被叫停闸门拦成 queued）。
  let interrupted = false
  if (fromOwnerId !== null) {
    if (handoff) {
      try {
        if (deps.sendToTaskChat !== undefined) {
          await deps.sendToTaskChat(
            fromOwnerId,
            next.id,
            `[改派] 任务「${next.title}」已改派给 ${toName}（发起人：${who}），你不用再做了。\n` +
              '已完成的部分留在原处，不要再改动这条任务相关的文件；接下来的追问会由他接手。',
          )
        }
      } catch (err) {
        // 投喂失败不阻断打断：他停不下来比不知道更糟（最佳努力）。
        log().warn('前负责人告知失败（最佳努力）', {
          where: `${WHERE.file}#reassignTask()`,
          taskId: next.id,
          fromEmployeeId: fromOwnerId,
          error: String(err),
        })
      }
      try {
        if (deps.interruptTaskChat !== undefined) {
          await deps.interruptTaskChat(fromOwnerId, next.id)
          interrupted = true
        }
      } catch (err) {
        // 打断失败最佳努力：他停不下来比不知道更糟，但已尽力。
        log().warn('前负责人打断失败（最佳努力）', {
          where: `${WHERE.file}#reassignTask()`,
          taskId: next.id,
          fromEmployeeId: fromOwnerId,
          error: String(err),
        })
        interrupted = false
      }
    }
  }

  const reason = proposed
    ? '（仍是草案，等你确认派发后才开工）'
    : handoff
      ? '，原负责人已停手'
      : canStart
        ? ''
        : '（等前置任务完成后开工）'
  await say(
    deps,
    next,
    `${who}把任务「${next.title}」${fromName === null ? '' : `从 ${fromName} `}改派给 ${toName}${reason}` +
      (askRevoked ? '（此前挂起的求助已撤销）' : '') +
      (handoff || canStart ? (notified ? '' : '（未送达新负责人会话，请在任务板或单聊里补一句）') : ''),
  )

  return { task: next, fromOwnerId, toOwnerId: toEmployeeId, notified, interrupted }
}
