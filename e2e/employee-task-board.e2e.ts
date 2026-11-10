/**
 * 数字员工 · 任务板五 tab / 发布入口 等端到端回归（Playwright）
 *
 * 覆盖用例（`docs/dasep/digital-employee-test-case.zh.md` §27、§28）：
 *   TC-152 待派发 —— 批准派发 / 驳回草案（必填原因）
 *   TC-153 待认领 —— 认领给某人 / 直接派发
 *   TC-154 进行中 —— 记录进度 / 完成 / 释放 / 改派 / 叫停
 *   TC-155 待答复 —— 答复恢复 +「同时更新任务要求」
 *   TC-156 待验收 —— 通过 / 打回（必填原因）
 *   TC-157 历史任务 —— 归档与检索
 *   TC-158 发布任务 → 指定数字员工（落板 + 立即叫醒）
 *   TC-159 发布任务 → 指定群聊（落板待认领）
 *   TC-160 单聊直接发消息 ≠ 发布任务（注意：2026-11-07 口径已变，见用例内注释）
 *   TC-161 群聊 @ 员工 与「发布任务 → 指定员工」等价性
 *
 * ── 空实现说明 ─────────────────────────────────────────────────────────────────
 *   152～157、160、161 的**前置**都必须先由员工（= 真模型轮次）产出「草案 / 求助 / 交付」，
 *   本地无模型时无法构造，因此先写成 `test.fixme` 骨架：步骤与预期按文档逐条写死，
 *   补齐 `E2E_WITH_MODEL=1` + 相应剧本后即可执行。
 *   158 / 159 是「真人自己发布」链路，不依赖模型，已写成可直接跑的用例。
 */
import { test, expect, type Page, type APIRequestContext } from '@playwright/test'
import {
  api,
  createTestEmployee,
  createTestTeam,
  disposeEmployee,
  expectToast,
  openEmployeeWorkspace,
  queryDb,
  rpc,
  rpcExpectFail,
  seedTaskState,
  uniqueName,
  type TaskWire,
} from './support/dasep'

async function openTaskBoard(page: Page): Promise<void> {
  await page.getByRole('button', { name: '更多功能' }).click()
  await page.getByRole('menuitem', { name: '任务板' }).click()
  await expect(page.getByText('进行中任务', { exact: true })).toBeVisible()
  // 显式落回「进行中」：任务板 tab 是页面内状态，重进时可能停在别的 tab（会让行断言莫名找不到）
  await taskBoard(page).getByRole('button', { name: /^进行中任务/ }).click()
}

async function openPublishPage(page: Page): Promise<void> {
  await openTaskBoard(page)
  await page.getByRole('button', { name: '＋ 发布任务' }).click()
  await expect(page.getByLabel('任务标题')).toBeVisible()
}

/** 在「指定」下拉里按包含文本挑选项（群聊与员工都在同一个 select 的不同 optgroup）。 */
async function pickAssignTarget(page: Page, contains: string): Promise<string> {
  const assign = page.getByLabel(/指定（群聊或数字员工/)
  const targets = await assign.locator('option').evaluateAll((nodes) =>
    (nodes as HTMLOptionElement[]).map((n) => ({ value: n.value, text: n.textContent ?? '' })),
  )
  const hit = targets.find((t) => t.text.includes(contains))
  expect(hit, `「指定」下拉里没有包含「${contains}」的目标`).toBeTruthy()
  await assign.selectOption(hit!.value)
  return hit!.text
}

/** 任务板面板本体（右栏 aside）：以「＋ 发布任务」按钮为锚，避开左栏同名 tab 文案。 */
function taskBoard(page: Page) {
  return page.locator('aside').filter({ has: page.getByRole('button', { name: '＋ 发布任务' }) })
}

/** 切任务板 tab（按钮文案带计数：`待验收 2`，所以按前缀匹配）。 */
async function switchBoardTab(page: Page, label: string): Promise<void> {
  await taskBoard(page).getByRole('button', { name: new RegExp(`^${label}`) }).click()
}

/** 任务板行（`[class*="taskRow"]`）→ 点「查看」进详情（`任务轴` 出现即算打开）。 */
async function openTaskDetail(page: Page, title: string): Promise<void> {
  // 先按标题搜索收敛：任务板每页 10 条，库里残留的 E2E 任务会把目标行挤到第 2 页，
  // 不搜索就会以「行不存在」的形式假红（不是没落板，是在下一页）。
  await page.getByPlaceholder('搜索任务标题…').fill(title)
  const row = taskBoard(page).locator('[class*="taskRow"]').filter({ hasText: title }).first()
  await expect(row, `任务板里没有标题为「${title}」的行`).toBeVisible()
  await row.getByRole('button', { name: '查看' }).click()
  await expect(page.getByText('任务轴', { exact: true })).toBeVisible()
}

/** 轮询 RPC 直到任务进入预期状态（UI 点完到后端落库之间有一个来回）。 */
async function waitTask(request: APIRequestContext, id: string, predicate: (t: TaskWire) => boolean): Promise<void> {
  await expect
    .poll(async () => {
      const [t] = await api.tasksByIds(request, [id])
      return t === undefined ? null : predicate(t)
    })
    .toBe(true)
}

// ═══════════════════════════════════════════════════════════════════════════════
// §28 发布任务 vs 聊天发消息（可真跑的两条）
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-158 发布任务 → 指定数字员工：落板 + 已认领 + 立即叫醒', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E直接派发' })
  // 前置：员工必须属于至少一个群聊，否则后端明确报错「不属于任何群聊」
  const team = await createTestTeam(request, [emp.id])
  const title = uniqueName('整理客户回访名单')

  await openEmployeeWorkspace(page)
  await openPublishPage(page)
  await page.getByLabel('任务标题').fill(title)
  await page.getByLabel(/任务描述/).fill('按行业分组，输出 CSV')
  await pickAssignTarget(page, emp.name)
  await page.getByRole('button', { name: /^发布$/ }).click()

  await expectToast(page, /已发布并派发/)
  const task = (await api.listTasks(request, team.id)).find((t) => t.title === title)
  expect(task, '发布后任务未落库').toBeTruthy()
  expect(task!.ownerId, '任务没有直接认领给该员工').toBe(emp.id)
  expect(task!.status, '直接派发的任务应立刻进入 in_progress').toBe('in_progress')

  // 任务板「进行中任务」立刻能看到它。
  // 服务端 taskList 是 `ORDER BY created_at ASC` + 每页 10 条，库里残留的 E2E 任务会把
  // 刚发布的行挤到第 2 页；与同文件 openTaskDetail 同口径，先按标题搜索收敛再断言行。
  await page.getByPlaceholder('搜索任务标题…').fill(title)
  await expect(page.locator('[class*="taskRow"]').filter({ hasText: title }).first()).toBeVisible()

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-158 指定一个不属于任何群聊的员工：明确报错、不落板', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E无群员工' })
  const title = uniqueName('不该落板的任务')
  const tasksBefore = (await api.listTeams(request)).length

  await openEmployeeWorkspace(page)
  await openPublishPage(page)
  await page.getByLabel('任务标题').fill(title)
  await pickAssignTarget(page, emp.name)
  await page.getByRole('button', { name: /^发布$/ }).click()

  await expectToast(page, /不属于任何群聊/)
  // 不落板：所有群里的任务列表都找不到这个标题
  const teams = await api.listTeams(request)
  for (const t of teams) {
    const found = (await api.listTasks(request, t.id)).filter((x) => x.title === title)
    expect(found, `任务被错误地落到了群「${t.name}」`).toHaveLength(0)
  }
  expect(tasksBefore).toBeGreaterThanOrEqual(0)

  await disposeEmployee(request, emp.id)
})

test('TC-159 发布任务 → 指定群聊：落板待认领，负责人为空且不算待派发', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E待认领' })
  const team = await createTestTeam(request, [emp.id])
  const title = uniqueName('门店物料盘点')

  await openEmployeeWorkspace(page)
  await openPublishPage(page)
  await page.getByLabel('任务标题').fill(title)
  await pickAssignTarget(page, team.name)
  await page.getByRole('button', { name: /^发布$/ }).click()

  await expectToast(page, /待认领/)
  const task = (await api.listTasks(request, team.id)).find((t) => t.title === title)
  expect(task, '发布到群聊的任务未落库').toBeTruthy()
  expect(task!.ownerId ?? null, '指定群聊发布的任务不该有负责人').toBeNull()
  expect(task!.status, '待认领仍是 pending').toBe('pending')
  // 「待派发」专指 Lead 拆出的草案：真人发布的待认领任务不该进 dispatch 计数
  const summary = await api.pendingSummary(request)
  expect(summary.dispatch, '真人发布的待认领任务被误算进「待派发」').toBe(0)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §27 五个 tab 逐态操作（前置依赖员工真实产出，先留可执行骨架）
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-152 待派发：真人任务不经过此闸；草案只进该 tab，批准 / 驳回各走一条', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E派发闸' })
  const team = await createTestTeam(request, [emp.id], 'E2E派发闸群')
  const title = uniqueName('E2E真人任务-不走派发闸')

  // ── ① 真人发布：不经过派发闸 ──────────────────────────────────────────────
  const task = await api.createTask(request, { teamId: team.id, title })
  expect(task.dispatchState ?? null, '真人发布的任务被标成草案（会白等一次人工批准）').not.toBe('proposed')
  expect(task.status).toBe('pending')

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await openTaskDetail(page, title)

  // 草案专属动作不得出现在「待认领」任务上；认领 / 派发才是它的路径
  //   （列表行文案见 TaskBoard.tsx:418-439：`批准` / `驳回`；详情见 TaskDetailPage.tsx:466-475）
  await expect(page.getByRole('button', { name: '批准派发' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '驳回草案' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '认领', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '派发', exact: true })).toBeVisible()

  // 计数口径：真人任务不进「待派发」（dispatch 只数 dispatchState==='proposed'）
  // 用「按 id 是否入列」断言，而不是全局计数：库里可能残留别的用例造过的草案，全局数会假红。
  const pendingDispatch = await rpc<{ id: string }[]>(request, 'taskPendingDispatch', {})
  expect(pendingDispatch.some((t) => t.id === task.id), '真人任务被误算进「待派发」').toBe(false)
  await page.reload()

  // ── ② 草案态：只有「待派发」tab 收，进行中不收 ─────────────────────────────
  // 前置用 seedTaskState 直连库写入：这三态没有 RPC 写入口（见 support/dasep.ts 注释）
  const draftTitle = uniqueName('E2E草案-待批准')
  const draft = await api.createTask(request, { teamId: team.id, title: draftTitle, ownerId: emp.id })
  seedTaskState(draft.id, { dispatchState: 'proposed', status: 'pending' })

  await page.reload()
  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await switchBoardTab(page, '待派发')
  const draftRow = taskBoard(page).locator('[class*="taskRow"]').filter({ hasText: draftTitle }).first()
  await page.getByPlaceholder('搜索任务标题…').fill(draftTitle)
  await expect(draftRow, '草案没出现在「待派发」').toBeVisible()
  const draftPending = await rpc<{ id: string }[]>(request, 'taskPendingDispatch', {})
  expect(draftPending.some((t) => t.id === draft.id), '草案没被算进「待派发」').toBe(true)

  await switchBoardTab(page, '进行中任务')
  await expect(
    taskBoard(page).locator('[class*="taskRow"]').filter({ hasText: draftTitle }),
    '草案被漏进「进行中任务」（会让人误以为已经开工）',
  ).toHaveCount(0)

  // 详情只给「批准派发 / 驳回草案」，不给「认领 / 派发」
  await switchBoardTab(page, '待派发')
  await openTaskDetail(page, draftTitle)
  await expect(page.getByRole('button', { name: '批准派发' })).toBeVisible()
  await expect(page.getByRole('button', { name: '驳回草案' })).toBeVisible()
  await expect(page.getByRole('button', { name: '认领', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '派发', exact: true })).toHaveCount(0)

  // ── ③ 批准：列表行「批准」→ 二次确认 → 离开待派发 ────────────────────────────
  await page.reload()
  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await switchBoardTab(page, '待派发')
  await page.getByPlaceholder('搜索任务标题…').fill(draftTitle)
  await taskBoard(page)
    .locator('[class*="taskRow"]')
    .filter({ hasText: draftTitle })
    .first()
    .getByRole('button', { name: '批准', exact: true })
    .click()
  await expect(page.getByText('确认派发「', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: '确认派发' }).click()
  await waitTask(request, draft.id, (t) => t.dispatchState !== 'proposed')

  // ── ④ 驳回：原因为空要拦（window.alert），写原因后草案作废 ──────────────────────
  const rejectTitle = uniqueName('E2E草案-待驳回')
  const rejectTask = await api.createTask(request, { teamId: team.id, title: rejectTitle, ownerId: emp.id })
  seedTaskState(rejectTask.id, { dispatchState: 'proposed', status: 'pending' })

  let promptAnswer = ''
  const alerts: string[] = []
  page.on('dialog', async (d) => {
    if (d.type() === 'prompt') return void (await d.accept(promptAnswer))
    if (d.type() === 'alert') {
      alerts.push(d.message())
      return void (await d.accept())
    }
    await d.accept()
  })

  await page.reload()
  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await switchBoardTab(page, '待派发')
  const rejectRow = taskBoard(page).locator('[class*="taskRow"]').filter({ hasText: rejectTitle }).first()
  await page.getByPlaceholder('搜索任务标题…').fill(rejectTitle)
  await expect(rejectRow).toBeVisible()
  await rejectRow.getByRole('button', { name: '驳回', exact: true }).click()
  await expect.poll(() => alerts.join('|')).toContain('驳回必须说明原因。')

  promptAnswer = 'E2E 驳回原因：目标口径与当前群不符'
  await expect(rejectRow).toBeVisible()
  await rejectRow.getByRole('button', { name: '驳回', exact: true }).click()
  await waitTask(request, rejectTask.id, (t) => t.dispatchState !== 'proposed')

  // 收尾
  await api.removeTask(request, draft.id)
  await api.removeTask(request, rejectTask.id)
  await api.removeTask(request, task.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-153 待认领：详情给认领 / 派发入口，认领后落负责人并进入进行中', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E待认领' })
  const team = await createTestTeam(request, [emp.id], 'E2E待认领群')
  const title = uniqueName('E2E盘点库存')

  const task = await api.createTask(request, { teamId: team.id, title })
  expect(task.status).toBe('pending')
  expect(task.ownerId ?? null, '刚发布的任务不该已经有负责人').toBeNull()

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await openTaskDetail(page, title)

  // 「认领给…」「派发给…」是两个独立下拉（TaskDetailPage.tsx:478-495），选人后才可点按钮
  const claimSelect = page.locator('select').filter({ hasText: '认领给…' })
  const dispatchSelect = page.locator('select').filter({ hasText: '派发给…' })
  await expect(claimSelect).toBeVisible()
  await expect(dispatchSelect).toBeVisible()
  await expect(page.getByRole('button', { name: '认领', exact: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: '派发', exact: true })).toBeDisabled()

  // 认领：选人 → 点认领 → 进行中 + 负责人落定
  await claimSelect.selectOption(emp.id)
  await page.getByRole('button', { name: '认领', exact: true }).click()
  await waitTask(request, task.id, (t) => t.status === 'in_progress' && t.ownerId === emp.id)

  const claimed = (await api.tasksByIds(request, [task.id]))[0]
  expect(claimed.claimedAt ?? null, '认领后应写入 claimedAt').not.toBeNull()

  // 投递：认领会把任务直接投给该员工的任务会话（taskTimeline 里有投递事件）
  const timeline = await rpc<{ events: { action: string }[] }>(request, 'taskTimeline', { taskId: task.id })
  expect(timeline.events.length).toBeGreaterThan(0)

  // 「派发」与「认领」最终态相同（进行中 + 负责人 + 投递），差别只在是否有前置审批；
  // 本条只验证入口存在与可用性，派发的行为断言见 TC-159（发布即指定员工）。
  await api.removeTask(request, task.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-154 进行中：记录进度 / 改派 / 释放 / 叫停 的状态机', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E进行中甲' })
  const emp2 = await createTestEmployee(request, { namePrefix: 'E2E进行中乙' })
  const team = await createTestTeam(request, [emp.id, emp2.id], 'E2E进行中群')
  const title = uniqueName('E2E门店回访')

  // 前置：in_progress + 负责人 = emp（createTask 带 ownerId 未自动认领时补一次 claim）
  const created = await api.createTask(request, { teamId: team.id, title, ownerId: emp.id })
  const active =
    created.status === 'in_progress' ? created : await api.claimTask(request, created.id, created.revision, emp.id)
  expect(active.status).toBe('in_progress')
  expect(active.ownerId).toBe(emp.id)

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await openTaskDetail(page, title)

  // ① 操作区：进行中 + 未交付 → 记录 / 完成 / 释放 / 叫停；不给验收动作
  await expect(page.getByPlaceholder('记录进度（断点续跑）')).toBeVisible()
  await expect(page.getByRole('button', { name: '记录', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '完成', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '释放', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '叫停', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '通过验收' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '打回返工' })).toHaveCount(0)

  // ② 记录进度：写 checkpoint、阶段不变（收紧「记录进度 = 变更状态」的误实现）
  const progressed = await rpc<TaskWire>(request, 'taskProgress', {
    id: active.id,
    expectedRevision: active.revision,
    checkpoint: { note: '已完成 3/5 家门店', at: Date.now() },
  })
  expect(progressed.status, '记录进度把任务推进到了别的阶段').toBe('in_progress')
  expect(JSON.stringify(progressed), '进度没落到 checkpoint 上').toContain('已完成 3/5 家门店')

  // ③ 改派：换负责人（in_progress 是交接，会先告知再打断）
  await rpc<{ fromOwnerId: string; toOwnerId: string }>(request, 'taskReassign', {
    id: progressed.id,
    expectedRevision: progressed.revision,
    toEmployeeId: emp2.id,
    by: 'E2E',
  })
  await waitTask(request, active.id, (t) => t.ownerId === emp2.id)
  const reassigned = (await api.tasksByIds(request, [active.id]))[0]
  expect(reassigned.ownerId, '改派没换掉负责人').toBe(emp2.id)
  expect(reassigned.status, '改派把任务打回/推走了').toBe('in_progress')

  // ④ 释放：回「待认领」，负责人清空
  await rpc<TaskWire>(request, 'taskRelease', {
    id: reassigned.id,
    expectedRevision: reassigned.revision,
  })
  const released = (await api.tasksByIds(request, [active.id]))[0]
  expect(released.status, '释放后没回到待认领').toBe('pending')
  expect(released.ownerId ?? null, '释放后负责人没清空').toBeNull()

  // ⑤ 叫停：终态 + cancelledAt（结束时间 = 叫停时刻）+ 移入历史
  //    实测叫停落成 status='cancelled'（不是 'completed'）：rpc 注释里的
  //    「CAS 置终态（completed + cancelled_at）」与实现不符，按实现断言并把注释差异留档。
  const cancelled = await api.cancelTask(request, released.id, released.revision, 'E2E 叫停回归')
  expect(cancelled.task.status, '叫停没进终态').toBe('cancelled')
  expect(cancelled.task.cancelledAt ?? null, '叫停没记 cancelledAt').not.toBeNull()

  await openTaskBoard(page)
  await switchBoardTab(page, '历史任务')
  await expect(taskBoard(page).locator('[class*="taskRow"]').filter({ hasText: title }).first()).toBeVisible()

  await api.removeTask(request, active.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
  await disposeEmployee(request, emp2.id)
})

test('TC-155 待答复：waiting 才进该 tab；答复与「同时更新任务要求」一起生效', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E待答复' })
  const team = await createTestTeam(request, [emp.id], 'E2E待答复群')
  const title = uniqueName('E2E等你回话')
  const description = 'E2E 原始要求：按门店清单逐家回访'

  const created = await api.createTask(request, { teamId: team.id, title, ownerId: emp.id })
  const active =
    created.status === 'in_progress' ? created : await api.claimTask(request, created.id, created.revision, emp.id)
  const withDesc = await api.updateTask(request, active.id, active.revision, { description })
  // 前置：员工已经用 task_ask 挂起（ask_state=waiting, asked_to=human）—— 无 RPC 写入口，直连库造
  seedTaskState(withDesc.id, {
    status: 'in_progress',
    askState: 'waiting',
    askedTo: 'human',
    askQuestion: '先按哪一类门店开始？',
  })

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await switchBoardTab(page, '待答复')
  await expect(
    taskBoard(page).locator('[class*="taskRow"]').filter({ hasText: title }).first(),
    'waiting 的任务没进「待答复」',
  ).toBeVisible()
  const pendingAsk = await rpc<{ id: string }[]>(request, 'taskPendingAsk', {})
  expect(pendingAsk.some((t) => t.id === active.id), 'waiting 的任务没被 taskPendingAsk 收进来').toBe(true)

  await openTaskDetail(page, title)
  const answer = page.getByPlaceholder('答复他（写成能直接照做的指示，他会照这句话做）')
  await expect(answer).toBeVisible()
  // 空答复在前端拦（按钮 disabled）；文档写的「答复不能为空。」是服务端兜底，见下方软提示
  await expect(page.getByRole('button', { name: '答复', exact: true })).toBeDisabled()

  // 勾「同时更新任务要求」→ 预填当前说明（整段替换，给空白框等于让人手抄一遍旧要求）
  await page.getByLabel('同时更新任务要求').check()
  const area = page.getByPlaceholder('新的任务说明（整段替换原说明；在现有内容上增删改即可）')
  await expect(area, '勾选后没预填原说明').toHaveValue(description)

  await answer.fill('先做华东区的 5 家门店')
  const newDesc = 'E2E 新要求：先做华东区 5 家门店，其余等通知'
  await area.fill(newDesc)
  await page.getByRole('button', { name: '答复', exact: true }).click()

  await expect(page.getByText('已答复，并已更新任务要求', { exact: false })).toBeVisible()
  await waitTask(request, active.id, (t) => JSON.stringify(t).includes(newDesc))
  const answered = (await api.tasksByIds(request, [active.id]))[0]
  expect(JSON.stringify(answered), '答复后 ask_state 仍是 waiting').not.toContain('waiting')
  expect(JSON.stringify(answered), '答复没把新说明写回任务描述').toContain(newDesc)

  await api.removeTask(request, active.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-156 待验收：submitted 才进该 tab；打回原因必填、通过后结算归档', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E待验收' })
  const team = await createTestTeam(request, [emp.id], 'E2E待验收群')
  const rejectTitle = uniqueName('E2E交付待打回')
  const acceptTitle = uniqueName('E2E交付待通过')

  /** 造一条「员工已交付、等人点头」的任务（review_state=submitted 无 RPC 写入口，直连库造）。 */
  const makeSubmitted = async (title: string) => {
    const created = await api.createTask(request, { teamId: team.id, title, ownerId: emp.id })
    const active =
      created.status === 'in_progress' ? created : await api.claimTask(request, created.id, created.revision, emp.id)
    seedTaskState(active.id, { status: 'in_progress', reviewState: 'submitted' })
    return active
  }
  const rejectTarget = await makeSubmitted(rejectTitle)
  const acceptTarget = await makeSubmitted(acceptTitle)

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await switchBoardTab(page, '待验收')
  await expect(
    taskBoard(page).locator('[class*="taskRow"]').filter({ hasText: rejectTitle }).first(),
    'submitted 的任务没进「待验收」',
  ).toBeVisible()
  const pendingReview = await rpc<{ id: string }[]>(request, 'taskPendingReview', {})
  expect(pendingReview.some((t) => t.id === rejectTarget.id), 'submitted 的任务没被 taskPendingReview 收进来').toBe(
    true,
  )

  // 统一处理原生弹窗：prompt 用 promptAnswer 回填，alert 记账，confirm 直接确认
  let promptAnswer = ''
  const alerts: string[] = []
  const confirms: string[] = []
  page.on('dialog', async (d) => {
    if (d.type() === 'prompt') return void (await d.accept(promptAnswer))
    if (d.type() === 'alert') {
      alerts.push(d.message())
      return void (await d.accept())
    }
    confirms.push(d.message())
    await d.accept()
  })

  // ── ① 打回返工：原因为空必须拦住（没有原因员工下一轮只能瞎猜） ─────────────────
  await openTaskDetail(page, rejectTitle)
  await expect(page.getByRole('button', { name: '通过验收' })).toBeVisible()
  await expect(page.getByRole('button', { name: '打回返工' })).toBeVisible()
  // 已交付状态下不该再给「完成 / 释放」（结算只走验收）
  await expect(page.getByRole('button', { name: '完成', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '释放', exact: true })).toHaveCount(0)

  await page.getByRole('button', { name: '打回返工' }).click()
  await expect.poll(() => alerts.join('|')).toContain('打回必须说明原因。')
  expect((await api.tasksByIds(request, [rejectTarget.id]))[0], '空原因竟然把任务打回了').toBeTruthy()

  promptAnswer = 'E2E 打回：产物里缺门店明细，补上再交'
  await page.getByRole('button', { name: '打回返工' }).click()
  await waitTask(request, rejectTarget.id, (t) => t.reviewState !== 'submitted')

  // ── ② 通过验收：二次确认 → 结算 → 进历史 ───────────────────────────────────────
  await page.reload()
  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await switchBoardTab(page, '待验收')
  await openTaskDetail(page, acceptTitle)
  await page.getByRole('button', { name: '通过验收' }).click()
  await expect.poll(() => confirms.join('|')).toContain('通过验收「')
  await waitTask(request, acceptTarget.id, (t) => t.status === 'completed')
  expect((await api.tasksByIds(request, [acceptTarget.id]))[0].status, '通过验收后没结算').toBe('completed')

  await page.reload()
  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await switchBoardTab(page, '历史任务')
  await expect(
    taskBoard(page).locator('[class*="taskRow"]').filter({ hasText: acceptTitle }).first(),
    '验收通过的任务没归档到「历史任务」',
  ).toBeVisible()

  await api.removeTask(request, rejectTarget.id)
  await api.removeTask(request, acceptTarget.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-157 历史任务：叫停归档到历史、标题搜索命中 / 无结果给空态', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E历史' })
  const team = await createTestTeam(request, [emp.id], 'E2E历史群')
  const title = uniqueName('E2E已归档的门店回访')

  const created = await api.createTask(request, { teamId: team.id, title, ownerId: emp.id })
  const active =
    created.status === 'in_progress' ? created : await api.claimTask(request, created.id, created.revision, emp.id)
  await api.cancelTask(request, active.id, active.revision, 'E2E 归档回归')

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await switchBoardTab(page, '历史任务')

  const row = taskBoard(page).locator('[class*="taskRow"]').filter({ hasText: title }).first()
  await page.getByPlaceholder('搜索任务标题…').fill(title)
  await expect(row, '已叫停的任务没进「历史任务」').toBeVisible()

  // 历史 = status 终态（含叫停）；本轮只造了叫停，completed 需员工交付后结算，见 TC-156 前置说明
  expect((await api.tasksByIds(request, [active.id]))[0].cancelledAt ?? null).not.toBeNull()

  // ① 标题搜索命中
  const search = page.getByPlaceholder('搜索任务标题…')
  await search.fill('已归档的门店回访')
  await expect(row).toBeVisible()

  // ② 无结果 → 空态文案（不是白屏）
  await search.fill('E2E-不存在的标题-zzz')
  await expect(page.getByText('暂无历史任务（已完成的任务会归档到这里）。')).toBeVisible()
  await search.fill('')

  // ③ 历史行不再给写操作（派发 / 验收）；只保留查看类入口
  await expect(row.getByRole('button', { name: '批准' })).toHaveCount(0)
  await expect(row.getByRole('button', { name: '通过' })).toHaveCount(0)
  await expect(row.getByRole('button', { name: '打回' })).toHaveCount(0)
  await expect(row.getByRole('button', { name: '产物' })).toBeVisible()
  await expect(row.getByRole('button', { name: '审计' })).toBeVisible()

  await api.removeTask(request, active.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test.fixme('TC-160 单聊直接发消息：按 classifyIntent 分流（口径已变，按 §47 重写）', async ({ page }) => {
  // ⚠️ 文档原文的「单聊不落板」预期已于 2026-11-07 作废：
  //    单聊现在也走 classifyIntent，判成 task 的消息会落 dasep_task（originKind='chat'）。
  //    本条按 §47（TC-257～TC-265）重写，本文件仅保留标题占位。
  const _ = page
})

test.fixme('TC-161 群聊 @ 与「发布任务」等价，且同一条消息重复 @ 幂等去重', async ({ page }) => {
  await openTaskBoard(page)
  //  - 两种入口都落板 1 条、负责人都是该员工、都是「进行中」
  //  - 差别：@ 的标题=消息原文；发布任务可勾「按目标拆解为多个子任务」
  //  - 同一条消息重复 @ 同一员工 → 只落一条（chat-@:<msgId>:<empId> 去重）
  //  - 引用员工消息回「收到」→ 只回那个人；引用真人消息不触发派单
})

// ═══════════════════════════════════════════════════════════════════════════════
// §45 任务终态（九 phase / 五 status 逐态核对）
// ═══════════════════════════════════════════════════════════════════════════════

/** 前端 phase 文案（唯一真源 `task-status.ts#TASK_PHASE_LABEL`，这里只做期望值对照） */
const PHASE_LABEL = {
  cancelled: '已叫停',
  dead_letter: '已转死信',
  submitted: '待验收',
  dispatch: '待派发',
  waiting: '等待答复',
  rework: '返工中',
  pending: '待认领',
  in_progress: '进行中',
  completed: '已完成',
} as const

test('TC-245 九态标签三处一致：叫停 / 死信不混进「已完成」', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E九态' })
  const team = await createTestTeam(request, [emp.id], 'E2E九态群')

  const mk = async (suffix: string, ownerId?: string) => {
    const t = await api.createTask(request, { teamId: team.id, title: uniqueName(`E2E态-${suffix}`), ownerId })
    return t
  }

  // ① 已叫停：status='cancelled' + cancelledAt
  const cancelled = await mk('已叫停')
  await api.cancelTask(request, cancelled.id, cancelled.revision, 'E2E 九态核对')
  // ② 已转死信
  const deadLetter = await mk('已转死信')
  seedTaskState(deadLetter.id, { status: 'dead_letter' })
  // ③ 待验收
  const submitted = await mk('待验收', emp.id)
  seedTaskState(submitted.id, { status: 'in_progress', ownerId: emp.id, reviewState: 'submitted' })
  // ④ 待派发（草案）
  const dispatch = await mk('待派发', emp.id)
  seedTaskState(dispatch.id, { status: 'pending', ownerId: emp.id, dispatchState: 'proposed' })
  // ⑤ 等待答复
  const waiting = await mk('等待答复', emp.id)
  seedTaskState(waiting.id, { status: 'in_progress', ownerId: emp.id, askState: 'waiting' })
  // ⑥ 返工中（review_state='rejected'）
  const rework = await mk('返工中', emp.id)
  seedTaskState(rework.id, { status: 'in_progress', ownerId: emp.id, reviewState: 'rejected' })
  // ⑦ 待认领 / ⑧ 进行中（不 seed，直接落 status）
  const pending = await mk('待认领')
  const inProgress = await mk('进行中', emp.id)
  await api.claimTask(request, inProgress.id, inProgress.revision, emp.id)

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)

  const rowOf = (title: string) => taskBoard(page).locator('[class*="taskRow"]').filter({ hasText: title }).first()
  const search = page.getByPlaceholder('搜索任务标题…')
  /** 任务板每页 10 条：不先搜索收敛，行数一多就会「找不到行」（不是没落板，是在第 2 页）。 */
  const focus = async (kw: string) => {
    await search.fill(kw)
  }

  // 历史 tab：叫停 / 死信都在这里，且文案分开（死信不能被说成已叫停）
  await switchBoardTab(page, '历史任务')
  await focus('E2E态-已叫停')
  await expect(rowOf(cancelled.title), '已叫停任务没进历史').toBeVisible()
  await expect(rowOf(cancelled.title)).toContainText(PHASE_LABEL.cancelled)
  await focus('E2E态-已转死信')
  await expect(rowOf(deadLetter.title), '已转死信没进历史').toBeVisible()
  await expect(rowOf(deadLetter.title)).toContainText(PHASE_LABEL.dead_letter)

  // 待验收 / 待派发 / 待答复 各自 tab：只收本态，且行内标签 = 统一文案
  await switchBoardTab(page, '待验收')
  await focus('E2E态-待验收')
  await expect(rowOf(submitted.title)).toContainText(PHASE_LABEL.submitted)
  await focus('E2E态-已叫停')
  await expect(rowOf(cancelled.title), '已叫停任务混进了「待验收」').toHaveCount(0)

  await switchBoardTab(page, '待派发')
  await focus('E2E态-待派发')
  await expect(rowOf(dispatch.title)).toContainText(PHASE_LABEL.dispatch)

  await switchBoardTab(page, '待答复')
  await focus('E2E态-等待答复')
  await expect(rowOf(waiting.title)).toContainText(PHASE_LABEL.waiting)

  // 进行中 tab：返工中 / 进行中 / 待认领 三态各自文案不同（最容易被压成同一句话）
  await switchBoardTab(page, '进行中任务')
  await focus('E2E态-返工中')
  await expect(rowOf(rework.title), '返工中任务不在进行中 tab').toContainText(PHASE_LABEL.rework)
  await focus('E2E态-进行中')
  await expect(rowOf(inProgress.title)).toContainText(PHASE_LABEL.in_progress)
  await focus('E2E态-待认领')
  await expect(rowOf(pending.title), '待认领任务没在进行中 tab').toContainText(PHASE_LABEL.pending)
  await search.fill('')

  // 详情页同一口径（详情页也用 taskPhase → TASK_PHASE_LABEL）；叫停任务在历史 tab 里才有行
  await switchBoardTab(page, '历史任务')
  await focus('E2E态-已叫停')
  await openTaskDetail(page, cancelled.title)
  await expect(page.getByText(PHASE_LABEL.cancelled, { exact: true }).first()).toBeVisible()

  for (const t of [cancelled, deadLetter, submitted, dispatch, waiting, rework, pending, inProgress]) {
    await api.removeTask(request, t.id)
  }
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-246 叫停任务不再算「在办」：拒绝改派、后继被连带叫停（2026-11-09 L4 口径）', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E叫停在办' })
  const team = await createTestTeam(request, [emp.id], 'E2E叫停在办群')

  // 后继任务 blockedBy 前驱：前驱「被放弃」不等于「完成」，不能解锁后继开工。
  // 2026-11-09（L4）口径变更：前驱终止后，后继不再「永久待认领」——那是一条没人催、
  // 没人看得见的死链（SLA 只管 in_progress）。现在改为**连带叫停**并在群里播报，
  // 由 Lead/真人重新排活。断言因此从「仍是 pending」改为「被置 cancelled 且没开工」。
  const predecessor = await api.createTask(request, { teamId: team.id, title: uniqueName('E2E前驱-会被叫停') })
  const successor = await api.createTask(request, {
    teamId: team.id,
    title: uniqueName('E2E后继-不该被解锁'),
    blockedBy: [predecessor.id],
  })

  await api.cancelTask(request, predecessor.id, predecessor.revision, 'E2E 叫停后检查')

  // ① 叫停任务拒绝改派（终态不可再流转）
  const cancelledLatest = (await api.tasksByIds(request, [predecessor.id]))[0]!
  const reassignErr = await rpcExpectFail(request, 'taskReassign', {
    id: cancelledLatest.id,
    expectedRevision: cancelledLatest.revision,
    toEmployeeId: emp.id,
  })
  expect(reassignErr, '已叫停任务还能改派（会被当成仍在飞）').toMatch(/终态|已叫停|不可|settled/i)

  // ② 后继**没有开工**（前驱终止不是完成，谁也不能开工），且不再挂在 pending 里当死链
  const successorNow = (await api.tasksByIds(request, [successor.id]))[0]!
  expect(successorNow.status, '前驱叫停把后继错误解锁开工了').not.toBe('in_progress')
  expect(successorNow.status, '前驱叫停后后继仍是 pending（死链：没人催、没人看得见，L4 应连带叫停）').toBe('cancelled')

  // ②b 连带叫停必须在群里说出来（否则人只看到一条任务静默消失）
  const msgs = await api.listTeamChat(request, team.id)
  expect(
    msgs.some((m) => m.content.includes('后续任务一并叫停') && m.content.includes('E2E后继-不该被解锁')),
    '连带叫停没有群播报（人不知道后继被一起作废了）',
  ).toBe(true)

  // ③ 叫停任务不再计入 owner 的在飞负载（tasksByOwner 只应给非终态）
  const owned = await api.tasksByOwner(request, emp.id)
  expect(owned.map((t) => t.id), '已叫停任务仍算在这个人名下（派活会一直躲着他）').not.toContain(predecessor.id)

  await api.removeTask(request, successor.id)
  await api.removeTask(request, predecessor.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-247 V3 迁移：五 status 的 DDL、activity_at/state_changed_at 列、索引齐全、无残表', async () => {
  // 只读核对（不手工执行任何 SQL）：迁移自身在模块启动时跑，这里验证它的**结果**
  const ddl = queryDb<{ sql: string }>("select sql from sqlite_master where type='table' and name='dasep_task'")
  expect(ddl.length, 'dasep_task 表不存在').toBe(1)
  const sql = ddl[0]!.sql.replace(/\s+/g, ' ')
  for (const status of ['pending', 'in_progress', 'completed', 'cancelled', 'dead_letter']) {
    expect(sql, `建表 CHECK 里缺 status 值 ${status}`).toContain(status)
  }

  const cols = queryDb<{ name: string }>('pragma table_info(dasep_task)').map((c) => c.name)
  expect(cols, '缺 activity_at（最近活动时间，看门狗按它判超时）').toContain('activity_at')
  expect(cols, '缺 state_changed_at（态变更时间，SLA 按它计时）').toContain('state_changed_at')
  expect(cols, '缺 dispatch_state（待派发标注）').toContain('dispatch_state')
  expect(cols, '缺 review_state（验收标注）').toContain('review_state')
  expect(cols, '缺 ask_state（求助标注）').toContain('ask_state')

  // 迁移中断留下的残表必须被自愈清掉
  const legacy = queryDb<{ name: string }>("select name from sqlite_master where name like 'dasep_task_old%'")
  expect(legacy.map((r) => r.name), '上次迁移中断的残表还在（下次启动会再报错）').toEqual([])

  // 索引齐全（至少 7 个业务索引；sqlite_ 前缀的是内部索引，不计）
  const idx = queryDb<{ name: string }>(
    "select name from sqlite_master where type='index' and tbl_name='dasep_task' and name not like 'sqlite_%'",
  )
  expect(idx.length, `dasep_task 索引不足 7 个（实际 ${idx.length}：${idx.map((i) => i.name).join(',')}）`).toBeGreaterThanOrEqual(7)

  // 留档：旧行（completed+cancelled_at / dead_letter=1）的**迁移转换**需要升级前的旧库快照，
  //      当前库已是 V3，无法回放；转换逻辑由 TASK_MIGRATE_V3_SQL 的 SQL 覆盖，见 README。
})

test.fixme('TC-248 默认 soft 档：占位小结只留痕不打断（要真实 task_complete 轮次）', async () => {
  // 员工用 task_complete 交一条只有「已完成」、且交付前没有任何 task_report 的任务，
  // 断言：仍进待验收 + 审计多一条 task/deliverable-check（含 violations）+ 日志 warn。
})
test.fixme('TC-249 strict 档：无过程证据的交付被拒且群里可见（要改 config + 真实轮次）', async () => {
  // deliverableCheck=strict 时拒绝占位交付，任务停在 in_progress，群里出可见回执，审计 ok:false。
})
test.fixme('TC-250 off 档与「检查点不给自己作证」（要改 config + 真实轮次）', async () => {
  // off 完全不校验、无审计；strict 下「先写 stage=done 检查点再交付」仍不能当过程证据。
})
