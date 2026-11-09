/**
 * 数字员工 E2E · §32 TC-183 任务状态守卫
 *
 * 守卫在 `task-board-store.ts#update`：CAS 语句带 `status IN ('pending','in_progress') AND cancelled_at IS NULL`，
 * 终态（completed / cancelled / dead_letter）一律改不动。判据是**两条**：
 *   ① 调用返回明确失败（不是静默成功）；
 *   ② 库里那一行的标题/负责人**没变**（防「返回成功但没落库」或「静默落盘」两种假绿）。
 */
import { expect, test } from '@playwright/test'
import {
  api,
  createTestEmployee,
  createTestTeam,
  disposeEmployee,
  queryDb,
  rpcExpectFail,
  seedTaskState,
  uniqueName,
  type TaskWire,
} from './support/dasep'

/** 造一条 in_progress 任务（createTask 带 ownerId 后服务端口径不一定自动认领，统一走 claim）。 */
async function inProgressTask(
  request: Parameters<typeof api.createTask>[0],
  teamId: string,
  ownerId: string,
  titlePrefix: string,
): Promise<TaskWire> {
  const task = await api.createTask(request, { teamId, title: `${uniqueName(titlePrefix)}`, ownerId })
  if (task.status === 'pending') {
    const claimed = await api.claimTask(request, task.id, task.revision, ownerId)
    return claimed
  }
  return task
}

test('TC-183 状态守卫：进行中可编辑，已完成/已叫停的任务一律拒绝改挂', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 守卫' })
  const team = await createTestTeam(request, [emp.id], 'E2E 守卫群')

  // 对照组：in_progress 任务必须能改（否则守卫一刀切，正常编辑也被挡住）
  const live = await inProgressTask(request, team.id, emp.id, 'E2E 守卫-在飞')
  expect(live.status, '对照任务没进 in_progress，后续对比无意义').toBe('in_progress')
  const newTitle = `${live.title}-改`
  const edited = await api.updateTask(request, live.id, live.revision, { title: newTitle })
  expect(edited.title, '进行中任务改标题失败（守卫过严）').toBe(newTitle)
  const liveRow = queryDb<{ title: string }>('SELECT title FROM dasep_task WHERE id = ?', [live.id])
  expect(liveRow[0]?.title, '进行中任务改标题没落库').toBe(newTitle)

  // ① 已完成：改标题必须被拒
  const done = await inProgressTask(request, team.id, emp.id, 'E2E 守卫-已完成')
  seedTaskState(done.id, { status: 'completed' })
  const doneTitle = `${done.title}-不该生效`
  const doneErr = await rpcExpectFail(request, 'taskUpdate', {
    id: done.id,
    expectedRevision: done.revision + 1,
    patch: { title: doneTitle },
  })
  expect(doneErr, `已完成任务改标题没被拒（返回：${doneErr}）`).toMatch(/状态不允许|当前状态 completed/)

  const doneTitleAfter = queryDb<{ title: string; status: string }>('SELECT title, status FROM dasep_task WHERE id = ?', [done.id])
  expect(doneTitleAfter[0]?.title, '已完成任务的标题被静默改掉了（状态机被绕过）').toBe(done.title)
  expect(doneTitleAfter[0]?.status).toBe('completed')

  // ② 已叫停：换负责人也必须被拒（这是「已结算任务被改挂到新人」的原始漏洞）
  const cancelled = await inProgressTask(request, team.id, emp.id, 'E2E 守卫-已叫停')
  const cancelRes = await api.cancelTask(request, cancelled.id, cancelled.revision, 'E2E 守卫用例')
  // taskCancel 的语义是「终态置 completed + 落 cancelledAt」（不是独立 status='cancelled'）
  expect(cancelRes.task.cancelledAt, '叫停没落 cancelledAt').toBeTruthy()
  const other = await createTestEmployee(request, { namePrefix: 'E2E 守卫-接手' })
  // 换人必须走 taskReassign：taskUpdate 的补丁白名单只有 title/description/blockedBy/writeScopes，
  // 传 ownerId 会被静默忽略（这一条本身就是易踩的口径坑）。
  const reassignErr = await rpcExpectFail(request, 'taskReassign', {
    id: cancelled.id,
    expectedRevision: cancelRes.task.revision,
    toEmployeeId: other.id,
  })
  expect(reassignErr, `已叫停任务换负责人没被拒（返回：${reassignErr}）`).toMatch(/状态不允许|当前状态|已叫停|已完成|cancelled/)

  const cancelledOwner = queryDb<{ owner_id: string | null; cancelled_at: number | null }>(
    'SELECT owner_id, cancelled_at FROM dasep_task WHERE id = ?',
    [cancelled.id],
  )
  expect(cancelledOwner[0]?.owner_id, '已叫停任务的负责人被改挂成功了').toBe(emp.id)
  expect(cancelledOwner[0]?.cancelled_at, '库里的 cancelled_at 丢了').toBeTruthy()

  await api.removeTask(request, live.id)
  await api.removeTask(request, done.id)
  await api.removeTask(request, cancelled.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
  await disposeEmployee(request, other.id)
})

test.fixme('TC-182 审批 Lead 代批越权（自批 / 跨团队）', async () => {
  // 前置是「成员触发一条低危写授权」（autoDecidable=true），当前只能由员工轮次的写操作产生，
  // 无模型时造不出来；越权判据在 `employee-approvals.ts#decide`，需要真实 approval_task 行。
})

test.fixme('TC-184 定时职责 catchUpMinutes=0 边界（不限补偿）', async () => {
  // 需要停掉调度让它错过触发（故障注入），或把 catchUpMinutes 改 0 后等一轮 tick；
  // 属「改配置 + 停调度」类，待确认后可补。
})

test.fixme('TC-185 事件触发 routine 多订阅去重（已知 redelivery 风险）', async () => {
  // 需要 task.completed 之类的事件真被总线派发（验收通过会发，但验收前置是 reviewState=submitted
  // 的交付物，需要真实 task_complete 轮次）；且缺陷点在「任一订阅失败 → 下 tick 全部重跑」，
  // 要观察重复副作用，属缺陷复现类用例。
})
