/**
 * 数字员工 E2E · §26 常驻职责（TC-150 / TC-151）
 *
 * 覆盖：事件职责的创建校验（必须指定事件类型）、落库字段、列表可查（RPC + UI 列表页）、
 *      暂停 / 恢复、删除（只删定义）、删除幂等。
 *
 * 不覆盖（留档，不硬编码假绿）：
 *   · 「事件发生 → 真的把员工单聊叫醒」「唤醒不新建任务会话」—— 要真实 LLM 轮次；
 *   · 「执行失败 → 列表出现 ⚠ / lastError」—— 要先让职责真的跑一轮并失败，同样要模型。
 *   这两组见 `E2E_WITH_MODEL` 门控说明与 `e2e/README.md`。
 */
import { expect, test } from '@playwright/test'
import {
  clickMenuAction,
  createTestEmployee,
  createTestTeam,
  disposeEmployee,
  employeeRow,
  openEmployeeWorkspace,
  openRowMenu,
  rpc,
  rpcExpectFail,
  uniqueName,
} from './support/dasep'

interface RoutineWire {
  id: string
  employeeId: string
  teamId: string | null
  name: string
  prompt: string
  triggerType: 'schedule' | 'event'
  eventKind: string | null
  enabled: boolean
  nextRunAt?: number | null
  lastError?: string | null
}

/** 常驻职责存储没装配时（dasep 老库 / 模块裁剪）直接 skip，而不是把整条判成失败。 */
async function routineAvailable(request: Parameters<typeof rpc>[0]): Promise<boolean> {
  try {
    await rpc<RoutineWire[]>(request, 'routineList', {})
    return true
  } catch (err) {
    if (String(err).includes('未装配')) return false
    throw err
  }
}

test('TC-150 事件触发的常驻职责：必须指定事件类型，建好即可查（RPC + 列表页）', async ({ page, request }) => {
  test.skip(!(await routineAvailable(request)), '常驻职责存储未装配（dasep_routine 表不在本库）')

  const emp = await createTestEmployee(request, { namePrefix: 'E2E常驻事件' })
  const team = await createTestTeam(request, [emp.id], 'E2E常驻事件群')
  const name = uniqueName('交付后整理结论')
  const prompt = '任务完成后，把交付内容整理成三条要点，追加到本会话的结论里，不需要再问我'

  // ① 事件职责不给事件类型 → 明确报错（否则等于等一个永远不会来的时机）
  const missing = await rpcExpectFail(request, 'routineUpsert', {
    employeeId: emp.id,
    name,
    prompt,
    triggerType: 'event',
  })
  expect(missing, '事件职责缺 eventKind 没被拒').toContain('事件职责必须指定订阅的事件类型')

  // ② 建一条 task.completed 职责：字段如实落库，默认启用
  const routine = await rpc<RoutineWire>(request, 'routineUpsert', {
    employeeId: emp.id,
    teamId: team.id,
    name,
    prompt,
    triggerType: 'event',
    eventKind: 'task.completed',
    enabled: true,
  })
  expect(routine.triggerType).toBe('event')
  expect(routine.eventKind).toBe('task.completed')
  expect(routine.enabled, '新建职责没默认启用').toBe(true)
  expect(routine.employeeId).toBe(emp.id)

  // ③ 列表按 employeeId 过滤能查到它
  const mine = await rpc<RoutineWire[]>(request, 'routineList', { employeeId: emp.id })
  expect(mine.map((r) => r.id), '新建的职责不在列表里').toContain(routine.id)
  expect(mine.find((r) => r.id === routine.id)?.name).toBe(name)

  // ④ UI：员工行「…」→ 常驻职责 → 列表页出现这条
  await openEmployeeWorkspace(page)
  const menu = await openRowMenu(page, 'employee', employeeRow(page, emp.name))
  await clickMenuAction(menu, /常驻职责/)
  await expect(page.getByText(name, { exact: false }).first(), '职责列表里看不到刚建的条目').toBeVisible()

  // 收尾
  await rpc<boolean>(request, 'routineRemove', { id: routine.id })
  await apiCleanup(request, emp.id, team.id)
})

test('TC-151 暂停不触发 / 恢复启用 / 删除只删定义（且删除幂等）', async ({ page, request }) => {
  test.skip(!(await routineAvailable(request)), '常驻职责存储未装配（dasep_routine 表不在本库）')

  const emp = await createTestEmployee(request, { namePrefix: 'E2E常驻暂停' })
  const team = await createTestTeam(request, [emp.id], 'E2E常驻暂停群')
  const name = uniqueName('每小时巡检待办')

  const routine = await rpc<RoutineWire>(request, 'routineUpsert', {
    employeeId: emp.id,
    teamId: team.id,
    name,
    prompt: '每小时检查一次待办，有新增就整理成一句话提醒我',
    triggerType: 'schedule',
    // Frequency 的完整形状见 dasep-common/automation-schema.ts:27（mode/kind/time/weekdays/…全字段必填）
    frequency: {
      mode: 'interval',
      kind: 'daily',
      time: '09:00',
      weekdays: [],
      monthlyDay: '1',
      month: '1',
      day: '1',
      onceAt: '',
      intervalHours: '1',
    },
    enabled: true,
  })
  expect(routine.triggerType, '定时职责没落成 schedule').toBe('schedule')

  // ① 暂停：enabled=false 落库，列表回读一致
  const paused = await rpc<RoutineWire>(request, 'routineToggle', { id: routine.id, enabled: false })
  expect(paused.enabled, '暂停没生效').toBe(false)
  const afterPause = (await rpc<RoutineWire[]>(request, 'routineList', { employeeId: emp.id })).find(
    (r) => r.id === routine.id,
  )
  expect(afterPause?.enabled, '暂停状态没落库（回读仍是启用）').toBe(false)

  // ② 恢复：enabled=true，不补跑停用期间错过的班次（nextRunAt 只往前算）
  const resumed = await rpc<RoutineWire>(request, 'routineToggle', { id: routine.id, enabled: true })
  expect(resumed.enabled, '恢复启用没生效').toBe(true)

  // ③ UI 列表页：暂停/启用两态的可见性（状态文案以 RoutineListPage 为准，这里只锚定条目仍在）
  await openEmployeeWorkspace(page)
  const menu = await openRowMenu(page, 'employee', employeeRow(page, emp.name))
  await clickMenuAction(menu, /常驻职责/)
  await expect(page.getByText(name, { exact: false }).first(), '职责列表里看不到这条').toBeVisible()

  // ④ 删除只删定义：routineRemove 返回 true，列表不再有；重复删除返回 false（幂等）
  expect(await rpc<boolean>(request, 'routineRemove', { id: routine.id }), '删除职责失败').toBe(true)
  const afterRemove = await rpc<RoutineWire[]>(request, 'routineList', { employeeId: emp.id })
  expect(afterRemove.map((r) => r.id), '删除后职责还在列表里').not.toContain(routine.id)
  expect(await rpc<boolean>(request, 'routineRemove', { id: routine.id }), '重复删除不幂等').toBe(false)

  // 留档：暂停期间「事件发生也不唤醒」「失败标记 lastError + ⚠」两条要真跑员工轮次，
  //      见 README「依赖真实模型轮次的用例」；不在这里 mock 假执行结果。
  await apiCleanup(request, emp.id, team.id)
})

/** 收尾：先清团队再停用/删除员工（有进行中任务的员工停不掉）。 */
async function apiCleanup(
  request: Parameters<typeof rpc>[0],
  employeeId: string,
  teamId: string,
): Promise<void> {
  try {
    await rpc(request, 'teamRemove', { id: teamId })
  } catch {
    /* 团队可能已被级联清掉 */
  }
  await disposeEmployee(request, employeeId)
}
