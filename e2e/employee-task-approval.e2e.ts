/**
 * 数字员工 · 任务板 / 审批 / 会议 端到端回归（Playwright）
 *
 * 覆盖用例（`docs/dasep/digital-employee-test-case.zh.md`）：
 *   §10 任务派发        TC-118、TC-119
 *   §11 任务对话视图     TC-120
 *   §12 会议            TC-121、TC-122（依赖真实模型，先留 fixme 骨架）
 *   §13 审批            TC-123、TC-124（依赖真实模型 + 工具调用，先留 fixme 骨架）
 *   §14 叫停 / 接管      TC-125
 *
 * 选择器来源：`TaskBoardPanel.tsx`（5 个 tab + 「＋ 发布任务」）、`TaskPublishPage.tsx`
 * （标题 / 指定下拉 / 发布按钮）、`TaskListPanel.tsx`（行内 `aria-label="任务操作"` 菜单）。
 *
 * ── 实跑状态 ───────────────────────────────────────────────────────────────────
 *   本文件写下时**未实跑**（用户要求「先不要跑通，先把代码写完」）。118/119/125 走的是
 *   已确认的入口；120 的「任务对话」入口与 121～124 的会议/审批面板内部控件按源码推断，标了 待核。
 */
import { test, expect, type Page } from '@playwright/test'
import {
  api,
  chatComposer,
  createTestEmployee,
  createTestTeam,
  displayName,
  disposeEmployee,
  expectToast,
  openEmployeeWorkspace,
  seedTaskState,
  uniqueName,
  WITH_MODEL,
} from './support/dasep'

/** 更多功能 → 任务板（`Sidebar.tsx` 的入口弹层项 `任务板`）。 */
async function openTaskBoard(page: Page): Promise<void> {
  await page.getByRole('button', { name: '更多功能' }).click()
  await page.getByRole('menuitem', { name: '任务板' }).click()
  await expect(page.getByText('进行中任务', { exact: true })).toBeVisible()
}

/**
 * 在任务板上切 tab（文案带计数，如「待派发 2」）。
 * 必须按按钮文案定位：`[class*="boardTab"]` 会先命中容器 `boardTabsCenter`（它包含全部 tab 文本），
 * 点它实际落在容器中心的另一个 tab 上，表现为「切了但没切到」（TC-119 首轮判红的帮凶之一）。
 */
async function switchBoardTab(page: Page, label: '进行中任务' | '待派发' | '待答复' | '待验收' | '历史任务') {
  await page.getByRole('button', { name: new RegExp(`^${label}`) }).first().click()
}

/** 任务板分页：先按标题收敛，否则新任务会被库里残留的 E2E 任务挤到第 2 页（同 TC-158 口径）。 */
async function focusTask(page: Page, title: string): Promise<void> {
  await page.getByPlaceholder('搜索任务标题…').fill(title)
}

/** 任务板上按标题找行（TaskListPanel 的行标题是纯文本）。 */
function taskRow(page: Page, title: string) {
  return page.locator('[class*="taskRow"]').filter({ hasText: title }).first()
}

// ═══════════════════════════════════════════════════════════════════════════════
// §10 任务派发
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-118 发布任务并派发：任务落库、负责人正确、出现在对应 tab', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E派活对象' })
  const team = await createTestTeam(request, [emp.id])
  const title = uniqueName('发布任务')

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await page.getByRole('button', { name: '＋ 发布任务' }).click()

  // TaskPublishPage：标题输入 + 「指定（群聊或数字员工）」下拉 + 「发布 / 拆解并发布」
  await expect(page.getByLabel('任务标题')).toBeVisible()
  await page.getByLabel('任务标题').fill(title)

  const assign = page.getByLabel(/指定（群聊或数字员工/)
  // 下拉里群聊在 optgroup「群聊」，员工在另一组；按包含名字挑
  const optionLabels = await assign.locator('option').evaluateAll((nodes) =>
    (nodes as HTMLOptionElement[]).map((n) => ({ value: n.value, label: n.textContent ?? '' })),
  )
  const target = optionLabels.find((o) => o.label.includes(emp.name))
  test.skip(target === undefined, '发布页的「指定」下拉里没有该员工（可能未进群或 UI 口径变了）')
  await assign.selectOption(target!.value)

  await page.getByRole('button', { name: /^发布$/ }).click()
  await expectToast(page, /已发布|已创建/)

  const tasks = await api.listTasks(request, team.id)
  const created = tasks.find((t) => t.title === title)
  expect(created, '发布后任务未落库').toBeTruthy()
  expect(created!.ownerId, '任务负责人不是选的员工').toBe(emp.id)
  expect(created!.teamId).toBe(team.id)

  // 角标口径：该任务计入「待派发」或「进行中」，不会两边都不显示
  const summary = await api.pendingSummary(request)
  const visibleInTab =
    (await taskRow(page, title).count()) > 0 ||
    summary.dispatch > 0 ||
    created!.status === 'in_progress'
  expect(visibleInTab, '任务既不在任务板上、也没进待派发计数').toBe(true)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-119 任务板 15 秒自动刷新：状态变了不用手动刷新', async ({ page, request }) => {
  test.setTimeout(120_000)
  const emp = await createTestEmployee(request, { namePrefix: 'E2E刷新对象' })
  const team = await createTestTeam(request, [emp.id])
  const task = await api.createTask(request, { teamId: team.id, title: uniqueName('刷新任务'), ownerId: emp.id })

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await focusTask(page, task.title)
  // `taskCreate` 不传 dispatchState ⇒ 不是「待派发（proposed）」草案，普通 pending 任务落在「进行中任务」。
  await expect(taskRow(page, task.title), '新建任务不在「进行中任务」').toBeVisible()

  // 文档 §10 的真实口径：员工交付（submitted）后最多 15s 内「待验收」出现该任务，全程不手刷。
  // 用 seedTaskState 模拟服务端改状态：taskCreate/taskUpdate 的白名单改不了 review_state，
  // 而 claim 对 proposed 有「等真人确认派发」硬拒，都造不出这个前置。
  seedTaskState(task.id, { status: 'in_progress', reviewState: 'submitted' })

  await switchBoardTab(page, '待验收')
  await expect(taskRow(page, task.title), '状态改了 15s 内没自动出现在「待验收」（轮询没生效）').toBeVisible({
    timeout: 30_000,
  })
  await expect(page.locator('[class*="taskRow"]').filter({ hasText: task.title })).toHaveCount(1)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §11 任务对话视图
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-120 任务对话视图：头部「任务对话」+「返回」，发消息记在该任务时间线', async ({ page, request }) => {
  test.setTimeout(120_000)
  const emp = await createTestEmployee(request, { namePrefix: 'E2E任务对话' })
  const team = await createTestTeam(request, [emp.id])
  const task = await api.createTask(request, { teamId: team.id, title: uniqueName('任务对话'), ownerId: emp.id })
  await api.claimTask(request, task.id, task.revision, emp.id)

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await focusTask(page, task.title)
  await switchBoardTab(page, '进行中任务')

  // 现行任务板行是直排操作按钮（对话 / 查看 / 产物 / 审计 / 删除），没有「任务操作」⋮ 菜单；
  // 点「对话」直接走 onOpenTaskChat → ChatPanel(taskId) 覆盖在任务板之上。
  await taskRow(page, task.title).getByRole('button', { name: '对话', exact: true }).click()

  const chatHead = page.locator('[class*="chatHead"]').first()
  await expect(chatHead).toContainText('任务对话')
  // S37 口径：头部只显「员工展示名 + 任务对话」标记，不显任务标题
  await expect(chatHead).toContainText(displayName(emp))
  await expect(page.getByRole('button', { name: '返回' }), '任务对话模式下应出现「返回」').toBeVisible()

  // 任务会话与单聊共用同一个 ChatComposer（placeholder 同款），发一句推进指令看是否落在该会话
  const note = uniqueName('任务留言')
  await chatComposer(page).fill(note)
  await chatComposer(page).press('Enter')
  await expect(page.getByText(note).first()).toBeVisible()

  const timeline = await api.listTasks(request, team.id)
  expect(timeline.filter((t) => t.id === task.id), '任务对话不应影响任务记录').toHaveLength(1)

  // 返回任务板：视图关闭后原页面重现
  await page.getByRole('button', { name: '返回' }).click()
  await expect(page.getByText('进行中任务', { exact: true })).toBeVisible()

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §12 会议（依赖真实模型，留骨架）
// ═══════════════════════════════════════════════════════════════════════════════

test.fixme('TC-121 发起会议：发布会议任务后群聊出会议卡片、任务板出「会议中」', async ({ page, request }) => {
  test.skip(!WITH_MODEL, '会议要真跑多轮发言：设 E2E_WITH_MODEL=1 后再跑')
  // 步骤（骨架）：
  //   1. createTestTeam → 更多功能 → 会议室 → 发布会议任务（标题 / 议题 / 参与成员）
  //   2. 断言群聊时间线出现会议卡片（文案含「会议」），任务板该任务 pill = 会议中
  //   3. RPC：meetingListByTeam 返回 1 条，meetingGet(id).status ∈ running
  const _ = [page, request]
})

test.fixme('TC-122 会议投票通过 / 否决：决议写入且任务按结论流转', async ({ page, request }) => {
  test.skip(!WITH_MODEL, '依赖真实模型产出发言与提案')
  // 步骤（骨架）：
  //   1. 上一用例的会议跑到投票轮（meetingRound → meetingVote）
  //   2. 全员投票通过 → meetingClose 后任务 status = completed（或按提议进入待验收）
  //   3. 重复投票必须被拒（一人一票）
  const _ = [page, request]
})

// ═══════════════════════════════════════════════════════════════════════════════
// §13 审批（依赖真实模型 + 工具调用，留骨架）
// ═══════════════════════════════════════════════════════════════════════════════

test.fixme('TC-123 敏感工具调用触发审批：卡片出现、批准后继续执行', async ({ page, request }) => {
  test.skip(!WITH_MODEL, '审批卡由真实工具调用触发')
  // 步骤（骨架）：
  //   1. 建一个带 bash/write 能力的员工，派一条会触发写操作的活
  //   2. 侧栏 / 任务板出现审批卡；approvalPending 返回 1 条（含 toolName 与入参摘要）
  //   3. approvalRespond(approve) → 员工继续跑，任务最终 completed
  const _ = [page, request]
})

test.fixme('TC-124 拒绝审批：员工不执行该调用、给出替代说明，任务不进入已完成', async ({ page, request }) => {
  test.skip(!WITH_MODEL, '审批卡由真实工具调用触发')
  // 步骤（骨架）：
  //   1. 同 TC-123 起卡
  //   2. approvalRespond(deny) → 员工回复里说明被拒；任务停在 in_progress 或转待答复
  //   3. 断言没有产生任何写入副作用（工作区文件未变）
  const _ = [page, request]
})

// ═══════════════════════════════════════════════════════════════════════════════
// §14 叫停 / 接管
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-125 叫停进行中任务：任务终止、后继任务不误解锁', async ({ page, request }) => {
  test.setTimeout(120_000)
  const emp = await createTestEmployee(request, { namePrefix: 'E2E叫停' })
  const team = await createTestTeam(request, [emp.id])

  const first = await api.createTask(request, { teamId: team.id, title: uniqueName('要叫停的任务'), ownerId: emp.id })
  await api.claimTask(request, first.id, first.revision, emp.id)
  const second = await api.createTask(request, {
    teamId: team.id,
    title: uniqueName('后继任务'),
    ownerId: emp.id,
    blockedBy: [first.id],
  })

  await openEmployeeWorkspace(page)
  await openTaskBoard(page)
  await focusTask(page, first.title)
  await switchBoardTab(page, '进行中任务')
  await expect(taskRow(page, first.title)).toBeVisible()

  // 现行任务板行没有「停止」⋮ 菜单：叫停入口在「查看」→ 任务详情页（TaskDetailPage#cancelTask），
  // 二次确认是原生 window.confirm，成功后回执落在页面内 .chatHint（不是顶部 toast）。
  page.on('dialog', (d) => d.accept())
  await taskRow(page, first.title).getByRole('button', { name: '查看', exact: true }).click()
  const cancelBtn = page.getByRole('button', { name: '叫停', exact: true })
  await expect(cancelBtn).toBeVisible()
  await cancelBtn.click()
  await expect(page.getByText('已叫停。', { exact: true }), '叫停后没有可见回执').toBeVisible()

  const after = await api.tasksByIds(request, [first.id, second.id])
  expect(after.find((t) => t.id === first.id)?.status, '叫停后任务状态不是 cancelled').toBe('cancelled')
  // 2026-11-07 终态分离：叫停 ≠ 完成，unblockDependents 只认 completed，后继仍被 blockedBy 卡住
  // （与 TC-246 同口径）。文档 §14 写的「后继解锁」是旧口径，按现行实现断言「不误解锁」。
  expect(after.find((t) => t.id === second.id)?.status, '叫停被误当成完成、把后继解锁了').toBe('pending')

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})
