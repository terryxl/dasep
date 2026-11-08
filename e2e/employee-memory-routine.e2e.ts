/**
 * 数字员工 · 记忆 / IM / 常驻职责 / 设置页 端到端回归（Playwright）
 *
 * 覆盖用例（`docs/dasep/digital-employee-test-case.zh.md`）：
 *   §15 长期记忆与蒸馏   TC-126、TC-127
 *   §16 IM 绑定         TC-128、TC-129
 *   §17 常驻职责        TC-130、TC-131
 *   §20 设置·数字员工    TC-135
 *
 * 需要真人扫码 / 需要 LLM 的步骤统一用 `test.fixme` 留骨架，注释里写「补齐什么就能放开」。
 */
import { test, expect, type Page } from '@playwright/test'
import {
  api,
  clickMenuAction,
  confirmDialog,
  createTestEmployee,
  displayName,
  disposeEmployee,
  employeeRow,
  expectToast,
  openEmployeeWorkspace,
  openRowMenu,
  rpc,
  rpcExpectFail,
  uniqueName,
  WITH_MODEL,
  wizardOf,
  expandAdvanced,
  type RoutineWire,
} from './support/dasep'

// ═══════════════════════════════════════════════════════════════════════════════
// §15 长期记忆与蒸馏
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-126 长期记忆开关：关闭后落库为 off、重开表单仍是 off', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E记忆开关', longTermMemory: true })
  expect((await api.getEmployee(request, emp.id)).longTermMemory).toBe(true)

  await openEmployeeWorkspace(page)
  const menu = await openRowMenu(page, 'employee', employeeRow(page, displayName(emp)))
  await clickMenuAction(menu, '设置（权限、模型、技能等）')
  const wizard = wizardOf(page)
  await expandAdvanced(wizard)

  // 长期记忆下拉：开启（推荐 · 默认）= on / 关闭 = off
  await wizard.getByLabel(/长期记忆/).selectOption('off')
  await wizard.getByRole('button', { name: '保存', exact: true }).click()
  await expectToast(page, /已保存|保存成功/)

  expect((await api.getEmployee(request, emp.id)).longTermMemory, '关闭长期记忆未落库').toBe(false)

  // 重开：必须是 off（不是又回到默认 on）
  const menu2 = await openRowMenu(page, 'employee', employeeRow(page, displayName(emp)))
  await clickMenuAction(menu2, '设置（权限、模型、技能等）')
  const reopened = wizardOf(page)
  await expandAdvanced(reopened)
  await expect(reopened.getByLabel(/长期记忆/)).toHaveValue('off')

  await disposeEmployee(request, emp.id)
})

test('TC-126 关闭长期记忆后不再写记忆：`distillMemory` 必须被拒', async ({ request }) => {
  // 不依赖模型的硬门控：长期记忆关掉时蒸馏接口直接抛错（§5「关闭即不写」）
  const emp = await createTestEmployee(request, {
    namePrefix: 'E2E不写记忆',
    longTermMemory: false,
  })
  const err = await rpcExpectFail(request, 'distillMemory', {
    employeeId: emp.id,
    text: '客户偏好：只接受 PDF 交付，周报在周五下午发。',
  })
  expect(err).toMatch(/长期记忆.*关闭|已关闭/)
  await disposeEmployee(request, emp.id)
})

test('TC-127 手动蒸馏写入作用域并返回 scopes', async ({ request }) => {
  test.skip(!WITH_MODEL, '蒸馏要调 LLM：设 E2E_WITH_MODEL=1 后再跑')
  test.setTimeout(180_000)

  const emp = await createTestEmployee(request, { namePrefix: 'E2E蒸馏', longTermMemory: true })
  const text = [
    '【本次会话要点】',
    '1. 客户「星河科技」只接受 PDF 交付，不要 Word。',
    '2. 周报固定每周五 16:00 前发出，抄送商务。',
    '3. 该客户的合同编号前缀是 XH-。',
  ].join('\n')

  const result = await rpc<{ scopes: string[] }>(request, 'distillMemory', { employeeId: emp.id, text })
  expect(Array.isArray(result.scopes), 'distillMemory 没有返回 scopes 数组').toBe(true)
  expect(result.scopes.length, '蒸馏一条有效事实却零作用域写入').toBeGreaterThan(0)
  for (const scope of result.scopes) expect(scope).toMatch(/^(employee|team|global):/)

  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §16 IM 绑定
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-128 IM 绑定入口打开二维码弹窗（扫码前只到这一步）', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E IM绑定' })
  await openEmployeeWorkspace(page)

  // 待核：入口有两种可能——左栏「更多功能 → IM绑定」页里选员工，或员工「…」菜单里的 IM 项。
  // 这里走前者（`Sidebar.tsx` 确有 `IM绑定` 入口）；若产品改成后者，换成
  //   openRowMenu → clickMenuAction(menu, /IM/) 即可。
  await page.getByRole('button', { name: '更多功能' }).click()
  await page.getByRole('menuitem', { name: 'IM绑定' }).click()

  const panel = page.locator('aside, [role="dialog"]').filter({ hasText: /IM|绑定/ }).first()
  await expect(panel).toBeVisible()
  await panel.getByText(displayName(emp)).first().click()

  const qr = page.locator('img, canvas').first()
  await expect(qr, 'IM 绑定弹窗里没有二维码（img/canvas）').toBeVisible({ timeout: 30_000 })
  // 未绑定状态不应出现「解绑」
  await expect(page.getByRole('button', { name: /解绑/ })).toHaveCount(0)

  await disposeEmployee(request, emp.id)
})

test.fixme('TC-129 扫码绑定成功后发消息由 IM 转发，解绑后停止', async ({ request }) => {
  // 需要真人扫码（`imBind` 只出码，绑定由 IM 侧回调写入），无法自动化。
  // 补齐测试用 IM 账号 / 回调注入开关后，按下面步骤跑：
  //   1. 扫码 → RPC imBindings 里出现该 employeeId 的绑定（platform / boundAt）
  //   2. IM 侧发一条消息 → 员工会话里出现对应 human 消息（sender 标记 im）
  //   3. imUnbind → imBindings 清空；再发 IM 消息不再进入会话
  const emp = await createTestEmployee(request, { namePrefix: 'E2E IM解绑' })
  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §17 常驻职责
// ═══════════════════════════════════════════════════════════════════════════════

/** 打开某员工的常驻职责列表页（员工「…」→ 常驻职责）。 */
async function openRoutineList(page: Page, empName: string): Promise<void> {
  const menu = await openRowMenu(page, 'employee', employeeRow(page, empName))
  await clickMenuAction(menu, '常驻职责（定时/事件自动开工）')
  await expect(page.getByRole('button', { name: '＋ 创建职责' })).toBeVisible()
}

test('TC-130 新建常驻职责（每天 09:00）：列表回显 + 落库', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E职责' })
  const name = uniqueName('每天早上出选题')

  await openEmployeeWorkspace(page)
  await openRoutineList(page, displayName(emp))

  // 从员工菜单进来会自动带上该员工筛选
  await expect(page.getByLabel('按归属员工筛选')).toHaveValue(emp.id)

  await page.getByRole('button', { name: '＋ 创建职责' }).click()
  await expect(page.getByText('创建职责').first()).toBeVisible()

  await page.getByLabel('职责名').fill(name)
  await page
    .getByPlaceholder(/如：翻一遍群聊任务板/)
    .fill('翻一遍群聊任务板与待答复，挑 3 个可做的选题写成清单。')
  await page.getByLabel(/触发方式/).selectOption('schedule')
  await page.getByLabel(/频率/).selectOption('daily')
  const hour = page.getByLabel(/时/).first()
  if (await hour.count()) await hour.fill('09')
  const minute = page.getByLabel(/分/).first()
  if (await minute.count()) await minute.fill('00')

  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expectToast(page, /已保存|已创建/)

  await expect(page.getByText(/\d+ 条 · 启用\s*\d+ 条/)).toBeVisible()
  await expect(
    page.locator('[class*="routineRow"], [class*="routineItem"]').filter({ hasText: name }).first(),
  ).toBeVisible()
  await expect(page.getByText('每天 09:00').first(), '列表行没有回显「每天 09:00」').toBeVisible()
  await expect(page.getByText('启用中').first()).toBeVisible()

  const created = (await api.listRoutines(request, emp.id)).find((r) => r.name === name)
  expect(created, '职责未落库').toBeTruthy()
  expect(created!.triggerType).toBe('schedule')
  expect(created!.enabled).toBe(true)

  await api.removeRoutine(request, created!.id)
  await disposeEmployee(request, emp.id)
})

test('TC-131 暂停 / 启用 / 删除职责：状态同步，删除要二次确认', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E职责开关' })
  const name = uniqueName('每小时巡检')
  const routine = await api.upsertRoutine(request, {
    employeeId: emp.id,
    name,
    prompt: '巡检一遍待答复与待验收，把卡住的点整理成一句话发到群聊。',
    triggerType: 'schedule',
    frequency: { kind: 'daily', hour: 10, minute: 30 },
    enabled: true,
  })

  await openEmployeeWorkspace(page)
  await openRoutineList(page, displayName(emp))
  const row = page.locator('[class*="routineRow"], [class*="routineItem"]').filter({ hasText: name }).first()
  await expect(row).toBeVisible()

  // ① 暂停 → 行内变「已暂停」
  await row.getByRole('button', { name: '暂停' }).click()
  await expectToast(page, /已暂停/)
  await expect(row.getByText('已暂停')).toBeVisible()
  await expect(row.getByRole('button', { name: '启用' })).toBeVisible()
  expect((await api.listRoutines(request, emp.id)).find((r) => r.id === routine.id)?.enabled).toBe(false)

  // ② 启用回来
  await row.getByRole('button', { name: '启用' }).click()
  await expect(row.getByText('启用中')).toBeVisible()
  expect((await api.listRoutines(request, emp.id)).find((r) => r.id === routine.id)?.enabled).toBe(true)

  // ③ 删除：ConfirmDialog 标题「删除常驻职责」
  await row.getByRole('button', { name: '删除' }).click()
  await confirmDialog(page, '删除常驻职责', '删除')
  await expect(row).toHaveCount(0)
  const left: RoutineWire[] = await api.listRoutines(request, emp.id)
  expect(left.some((r) => r.id === routine.id), '删除后职责仍在库').toBe(false)

  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §20 设置·数字员工
// ═══════════════════════════════════════════════════════════════════════════════

test.fixme('TC-135 壳设置 → 数字员工 → 派发与意图：改完自动保存，无保存按钮', async ({ page }) => {
  // 现状（2026-11-08）：设置页 `employee-settings/settings.tsx` 已实现（9 个 tab，
  // 首个「派发与意图」id=assign，标题右侧显示「保存中… / 已自动保存 / 保存失败」），
  // 但壳里的入口尚未确认（数字员工工作区左栏只有 员工 / 任务，没有设置 tab）。
  // 补齐入口后放开：
  //   1. 壳设置 → 左栏「数字员工」→ tab「派发与意图」
  //   2. 「派发确认」从「需真人确认」切到「派完即开工」
  //   3. 断言右上角出现「已自动保存」，且页面上没有「保存」按钮
  //   4. 关掉再进来，值仍为新值
  const _ = page
})

test.fixme('TC-136 设置页数值项 blur / Enter 提交后自动保存', async ({ page }) => {
  // 同上，依赖设置页入口；数值行（如并发上限）改完按 Enter 或失焦即提交，
  // 断言右上角「已自动保存」，并在回读接口里确认值已变。
  const _ = page
})
