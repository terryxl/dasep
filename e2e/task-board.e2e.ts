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
import { test, expect, type Page } from '@playwright/test'
import {
  api,
  createTestEmployee,
  createTestTeam,
  disposeEmployee,
  expectToast,
  openEmployeeWorkspace,
  uniqueName,
} from './support/dasep'

async function openTaskBoard(page: Page): Promise<void> {
  await page.getByRole('button', { name: '更多功能' }).click()
  await page.getByRole('menuitem', { name: '任务板' }).click()
  await expect(page.getByText('进行中任务', { exact: true })).toBeVisible()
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

  // 任务板「进行中任务」立刻能看到它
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

test.fixme('TC-152 待派发 tab：批准派发 / 驳回草案（原因为空要拦）', async ({ page }) => {
  // 前置：设置「派发与意图 → 派发确认」= 开启（默认）；群里不 @ 让 Lead 拆任务 → dispatch_state=proposed
  await openTaskBoard(page)
  //  1. 切「待派发 N」tab，草案**只**出现在这里（不是「进行中任务」）
  //  2. 详情只给「批准派发 / 驳回草案」，不出现「认领 / 派发」
  //  3. 批准 → 计数 -1、任务进「进行中」、负责人已认领、员工会话收到派发
  //  4. 驳回：原因留空 → 弹「驳回必须说明原因。」；写原因 → 草案作废、Lead 收到原因
  //  5. 真人「发布任务」/ 群里 @ 产生的任务不经过此闸
})

test.fixme('TC-153 待认领：认领给某人 / 直接派发都落到同一员工会话', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E待认领2' })
  await openEmployeeWorkspace(page)
  await openPublishPage(page)
  //  1. 发布时「指定」选群聊（「XX群（落板待认领）」）
  //  2. 任务板找到它（负责人未指派）→ 详情「认领给…」选该员工 → 认领
  //  3. 另发一条 → 详情「派发给…」→ 派发
  //  预期：两者都变「进行中」、负责人=该员工、会话均收到该任务
  await disposeEmployee(request, emp.id)
})

test.fixme('TC-154 进行中：记录进度 / 改派 / 释放 / 叫停 / 完成', async ({ page }) => {
  // 前置：一条 in_progress、负责人=员工、reviewState≠submitted 的任务
  //  - 记录进度「已完成 3/5 家门店」→ 详情出现「最新进度：…（时间）」，阶段不变
  //  - 改派 → 前任被先告知再打断，负责人变更、已认领时间重置
  //  - 释放 → 回「待认领」，负责人清空
  //  - 叫停 → 阶段「已叫停」、移入历史、结束时间=叫停时刻、不再有写操作（TC-125 已实现这条）
  //  - 完成 → 进「已完成」（若开验收则先走待验收）
  await openTaskBoard(page)
})

test.fixme('TC-155 待答复：空答复要拦，「同时更新任务要求」预填原说明', async ({ page }) => {
  // 前置：员工 task_ask 挂起（ask_state=waiting, askedTo=human）
  //  - 「待答复」只数 askedTo=human，答复后计数 -1
  //  - 空答复 → 弹「答复不能为空。」
  //  - 勾「同时更新任务要求」→ 文本框预填当前说明；答复后详情「任务描述」= 新版
  //  - 答复失败时输入框不清空
  await openTaskBoard(page)
})

test.fixme('TC-156 待验收：通过结算并解锁后继；打回必填原因', async ({ page }) => {
  // 前置：员工 task_complete 交付（待验收，status 仍 in_progress）
  //  - 待验收任务只出现在「待验收」tab；详情只有「通过验收 / 打回返工」，没有「完成 / 释放」
  //  - 通过 → 已完成、进历史、blockedBy 后继自动解锁
  //  - 打回原因为空 → 「打回必须说明原因。」；写原因 → 返工中 + 原因直投任务会话
  //  - 72h 未处理 → 系统（超时自动通过），留痕可查
  await openTaskBoard(page)
})

test.fixme('TC-157 历史任务：已完成 / 已叫停归档，标题搜索 + 员工筛选可叠加', async ({ page }) => {
  await openTaskBoard(page)
  //  - 「历史任务」= status=completed（含叫停），两枚徽标可区分
  //  - 搜索框按标题关键词、顶部「按团队或数字员工筛选」可叠加
  //  - 无结果 → 「暂无历史任务（已完成的任务会归档到这里）」
  //  - 详情「产物」开产物列表、「对话」开该任务独立会话
  //  - 历史任务不再出现派发 / 验收 / 完成等写操作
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
