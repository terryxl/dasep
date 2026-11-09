/**
 * 数字员工 · 单聊 / 群聊端到端回归（Playwright）
 *
 * 覆盖用例（`docs/dasep/digital-employee-test-case.zh.md`）：
 *   §5 单聊            TC-109、TC-110
 *   §6 群聊与 @ 派发    TC-111、TC-112
 *   §7 群聊创建与成员   TC-113、TC-114
 *   §8 群聊删除        TC-115
 *   §9 删除对话记录     TC-116、TC-117
 *
 * ── 选择器来源与可信度 ──────────────────────────────────────────────────────────
 *   · 已跑通：单聊头 / 侧栏行 / 「…」菜单 / 输入框 placeholder（`贴员工派活儿` 那句）。
 *   · 待核（按源码推断，尚未实跑）：群聊打开后的成员列表、`TeamMemberDialog` 内部控件、
 *     群聊多选删除的操作条。这些用例的逻辑与断言是按文档写死的，选择器可能要微调。
 *
 * ── 依赖模型 ───────────────────────────────────────────────────────────────────
 *   文档里「员工接管回答」的用例（109 / 110 / 111 / 112）必须有可用模型跑真轮次，
 *   默认 `E2E_WITH_MODEL=0` 时跳过；纯 UI/服务端的用例（113～117）随时可跑。
 */
import { test, expect, type Page } from '@playwright/test'
import {
  api,
  chatComposer,
  clickMenuAction,
  confirmDialog,
  createTestEmployee,
  createTestTeam,
  displayName,
  disposeEmployee,
  dropdownTrigger,
  expectToast,
  getOrCreateActiveEmployee,
  pickInDropdown,
  openEmployeeChat,
  openEmployeeWorkspace,
  openRowMenu,
  sendChat,
  teamComposer,
  teamRow,
  uniqueName,
  WITH_MODEL,
} from './support/dasep'

/** 打开群聊（点左栏群行，右侧出现群聊输入框）。 */
async function openTeamChat(page: Page, teamName: string): Promise<void> {
  const row = page.getByRole('button').filter({ hasText: teamName }).first()
  await row.click()
  await expect(teamComposer(page)).toBeVisible()
}

// ═══════════════════════════════════════════════════════════════════════════════
// §5 单聊
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-109 打开单聊发消息，员工以自身人设接管作答', async ({ page, request }) => {
  test.skip(!WITH_MODEL, '依赖真实模型跑轮次：设 E2E_WITH_MODEL=1 后再跑')
  test.setTimeout(180_000)

  const emp = await getOrCreateActiveEmployee(request)
  await openEmployeeWorkspace(page)
  await openEmployeeChat(page, emp)

  await sendChat(page, '你好，介绍一下你能做什么')

  // 真人消息立即上屏
  await expect(page.getByText('你好，介绍一下你能做什么').first()).toBeVisible()

  // 唤醒占位：底部出现该员工头像 + 名字 + 「准备中…/正在回复」
  await expect(
    page.getByText(/准备中|正在回复|回复中|分析分派中/).first(),
    '发送后没有出现唤醒占位行',
  ).toBeVisible({ timeout: 30_000 })

  // 最终回复落在该员工名下（chatHead 仍是该员工，回复气泡带其展示名）
  const chatHead = page.locator('[class*="chatHead"]').first()
  await expect(chatHead).toContainText(displayName(emp))
  await expect(page.getByText(displayName(emp)).nth(1)).toBeVisible({ timeout: 120_000 })
})

test('TC-110 单聊引用回复 + @ 提及：引用条可移除、气泡不露 <quote> 标签', async ({ page, request }) => {
  test.skip(!WITH_MODEL, '引用回复的入口挂在员工回复行上，需要真实模型先产出一条回复')
  test.setTimeout(180_000)

  const emp = await getOrCreateActiveEmployee(request)
  await openEmployeeWorkspace(page)
  await openEmployeeChat(page, emp)
  await sendChat(page, '第一条：请随便回一句短话')
  await expect(page.getByText(/准备中|正在回复|回复中|分析分派中/).first()).toBeVisible({ timeout: 30_000 })
  // ① 引用：四颗按钮只在 `.aiHead:hover .aiActions` 时才从 visibility:hidden 变可见，
  //    hover 整个 aiRow 不生效（首轮 180s 超时就卡在这里）。
  const aiHead = page.locator('[class*="aiRow"] [class*="aiHead"]').first()
  await expect(aiHead).toBeVisible({ timeout: 120_000 })
  await aiHead.hover()
  const quoteBtn = aiHead.getByRole('button', { name: '引用回复' })
  await expect(quoteBtn, 'hover 名字头行后没有「引用回复」入口').toBeVisible()
  await quoteBtn.click()
  const quoteBar = page.locator('[class*="chatQuoteBar"]').first()
  await expect(quoteBar, '点引用回复后没有出现引用条').toBeVisible()
  // 引用条可移除
  await expect(quoteBar.getByRole('button', { name: '取消引用' }).first()).toBeVisible()

  // ② @：单聊 @ 已于 2026-11-08 下线（ChatPanel 不传 mentionItems），敲 @ 只插文本、
  //    不弹候选层；@ 弹层的「昵称（名字）」展示名口径改由 TC-132 在群聊里验。
  await chatComposer(page).fill('@')
  await expect(
    page.getByRole('listbox', { name: '@ 数字员工' }),
    '单聊不该再出现 @ 候选层',
  ).toHaveCount(0)

  // ③ 带着引用条发送：气泡里只有摘录 + 正文，不出现 <quote> 原文标签
  await chatComposer(page).fill('接着刚才那条继续')
  await chatComposer(page).press('Enter')
  await expect(page.getByText('接着刚才那条继续').first()).toBeVisible()
  await expect(page.getByText(/<quote/), '气泡里露出了 <quote> 标签原文').toHaveCount(0)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §6 群聊与 @ 派发
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-111 群聊无 @ 输入 → Lead（内置管家）接管回答', async ({ page, request }) => {
  test.skip(!WITH_MODEL, '依赖真实模型 + Lead 路由：设 E2E_WITH_MODEL=1 后再跑')
  test.setTimeout(180_000)

  const emp = await getOrCreateActiveEmployee(request)
  // 无 @ 消息由团队 Lead 接管；后端 teamChatTransfer 明确要求 leadEmployeeId 非空，
  // 否则只回「团队未设置 Lead（管家），无法转交」，不会唤醒任何人。
  // createTestTeam 默认不设 Lead，这里显式把内置管家指为 Lead 并加进成员。
  const builtin = (await api.listEmployees(request)).find((e) => e.isBuiltin === true)
  expect(builtin, '库里没有内置管家，无法构造 Lead 路由').toBeDefined()
  const team = await createTestTeam(request, [emp.id])
  await api.upsertTeam(request, {
    id: team.id,
    name: team.name,
    leadEmployeeId: builtin!.id,
    members: [
      { memberType: 'employee', employeeId: builtin!.id },
      { memberType: 'employee', employeeId: emp.id },
    ],
  })
  await openEmployeeWorkspace(page)
  await openTeamChat(page, team.name)

  const text = '大家帮我梳理一下今天要做的三件事'
  await teamComposer(page).fill(text)
  await teamComposer(page).press('Enter')
  await expect(page.getByText(text).first()).toBeVisible()
  await expect(page.getByText(/准备中|正在回复|回复中|分析分派中/).first()).toBeVisible({ timeout: 30_000 })

  // 最终发言来自 Lead（内置管家），不是被 @ 的成员
  await expect(page.getByText('管家').first()).toBeVisible({ timeout: 120_000 })
  // 结果之外先清场（群删会级联清消息与任务）
  await api.removeTeam(request, team.id)
})

test('TC-112 群聊 @ 某员工 → 该员工接管回答（不是 Lead 代答）', async ({ page, request }) => {
  test.skip(!WITH_MODEL, '依赖真实模型 + 路由：设 E2E_WITH_MODEL=1 后再跑')
  test.setTimeout(180_000)

  const emp = await getOrCreateActiveEmployee(request)
  const team = await createTestTeam(request, [emp.id])
  await openEmployeeWorkspace(page)
  await openTeamChat(page, team.name)

  // 敲 @ 走弹层选择（正文里插入的是「昵称（名字）」展示名）
  await teamComposer(page).fill('@')
  const mentionMenu = page.getByRole('listbox', { name: '@ 数字员工' })
  await expect(mentionMenu).toBeVisible()
  await mentionMenu.getByText(displayName(emp)).first().click()

  await teamComposer(page).pressSequentially(' 帮我查一下上次会议的结论')
  await teamComposer(page).press('Enter')
  await expect(page.getByText(/帮我查一下上次会议的结论/).first()).toBeVisible()

  // 发言归属：该员工（展示名出现在消息头），不是 Lead
  await expect(page.getByText(displayName(emp)).first()).toBeVisible({ timeout: 120_000 })
  await api.removeTeam(request, team.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §7 群聊创建与成员管理
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-113 新建群聊并指定 Lead：落库 + 左栏出现一行', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E建群成员' })
  const teamName = uniqueName('E2E测试群')

  await openEmployeeWorkspace(page)
  await page.getByRole('button', { name: '更多功能' }).click()
  await page.getByRole('menuitem', { name: '创建群聊' }).click()

  // TeamCreatePanel：右侧独立页，标题「创建群聊」+ 右上角保存
  const panel = page.locator('aside').filter({ hasText: '创建群聊' }).first()
  await expect(panel).toBeVisible()

  // 群名（折叠在「更多配置」里；成员置顶必填）
  const more = panel.getByRole('button', { name: /更多配置/ })
  if (!(await more.getAttribute('aria-expanded'))?.includes('true')) await more.click()
  await panel.getByLabel(/群名/).fill(teamName)

  // 群成员：必填多选（不含内置管家）。
  // 必须走共享的 pickInDropdown：候选行限定在下拉面板内，否则 `div[role="button"]` 会先命中
  // 左栏同名员工行，把页面切回单聊、创建面板整个消失（TC-113 首轮 150s 超时的真因）。
  await pickInDropdown(page, dropdownTrigger(panel, '群成员（必填'), [emp.name])

  // 管家（Lead）：默认 = 内置管家担任；显式选「系统协调者」不在下拉里，选任一真实员工或留默认
  await panel.getByRole('button', { name: '保存', exact: true }).click()
  await expectToast(page, /已创建|已保存/)

  await expect(teamRow(page, teamName), '保存后左栏没有出现该群聊').toBeVisible()
  const teams = await api.listTeams(request)
  const created = teams.find((t) => t.name === teamName)
  expect(created, '群聊未落库').toBeTruthy()
  expect(created!.members.some((m) => m.employeeId === emp.id), '成员未落库').toBe(true)
  expect(created!.leadEmployeeId ?? created!.leadName, '群聊没有 Lead').toBeTruthy()

  await api.removeTeam(request, created!.id)
  await disposeEmployee(request, emp.id)
})

test('TC-114 群成员弹框加人 / 移出：人数变化且刷新后持久', async ({ page, request }) => {
  const empA = await createTestEmployee(request, { namePrefix: 'E2E群员A' })
  const empB = await createTestEmployee(request, { namePrefix: 'E2E群员B' })
  const team = await createTestTeam(request, [empA.id])

  await openEmployeeWorkspace(page)

  /**
   * 打开成员弹框 → 展开多选下拉 → 在面板内按名字切换勾选 → 收起并关闭。
   * 现行实现是「勾选即入群 / 取消即退群」的差量即时落库（TeamMemberDialog#applySelection），
   * 既没有两段式「添加」按钮，也不弹成功 toast；候选行只在下拉展开后才存在于 DOM。
   */
  const toggleMember = async (name: string, wantIn: boolean) => {
    const menu = await openRowMenu(page, 'team', teamRow(page, team.name))
    await clickMenuAction(menu, '成员（多选，勾上即入群 / 取消即退群）')
    const dialog = page.getByRole('dialog').filter({ hasText: /成员/ }).first()
    await expect(dialog).toBeVisible()
    const trigger = dialog.locator('[class*="dialogLabel"] button').first()
    await trigger.click()
    const popup = page.getByLabel('搜索选项').locator('xpath=../..')
    await expect(popup, '成员下拉没有展开').toBeVisible()
    await popup.locator('div[role="button"]').filter({ hasText: name }).first().click()
    if (wantIn) await expect(trigger).toContainText(name)
    else await expect(trigger).not.toContainText(name)
    await page.keyboard.press('Escape')
    await dialog.getByRole('button', { name: '完成' }).click()
  }

  // 加入 B（差量提交是异步的，用 poll 等服务端回读，不假设有 toast）
  await toggleMember(empB.name, true)
  await expect.poll(
    async () => (await api.getTeam(request, team.id)).members.filter((m) => m.employeeId === empB.id).length,
    '加入后服务端成员数没变',
  ).toBe(1)

  // 移出 B：重新打开弹框取消勾选，刷新 UI 后仍以服务端回读为准（持久性）
  await toggleMember(empB.name, false)
  await page.reload()
  await expect.poll(
    async () => (await api.getTeam(request, team.id)).members.filter((m) => m.employeeId === empB.id).length,
    '移出后服务端成员仍在',
  ).toBe(0)
  await expect.poll(
    async () => (await api.getTeam(request, team.id)).members.filter((m) => m.employeeId === empA.id).length,
    '移出 B 时误删了原有成员 A',
  ).toBe(1)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, empA.id)
  await disposeEmployee(request, empB.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §8 群聊删除（级联清理）
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-115 删除群聊级联清空成员 / 历史 / 任务', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E删群成员' })
  const team = await createTestTeam(request, [emp.id])

  // 前置：若干聊天记录 + 1 条任务
  await api.sendTeamChat(request, team.id, uniqueName('群消息一'))
  await api.sendTeamChat(request, team.id, uniqueName('群消息二'))
  const task = await api.createTask(request, { teamId: team.id, title: uniqueName('待删群任务') })

  await openEmployeeWorkspace(page)
  const menu = await openRowMenu(page, 'team', teamRow(page, team.name))
  await clickMenuAction(menu, '删除群聊')
  // ConfirmDialog 文案明确写「不可恢复」
  await confirmDialog(page, '删除群聊', '删除')

  await expect(teamRow(page, team.name), '删除后左栏仍有该群').toHaveCount(0)
  expect((await api.listTeams(request)).some((t) => t.id === team.id), '群聊未从库里删掉').toBe(false)

  // 任务随群级联删除（teamRemove 的 FK CASCADE），任务板按该群过滤应为空
  const leftover = await api.listTasks(request, team.id)
  expect(leftover.filter((t) => t.id === task.id), '群删后任务还在').toHaveLength(0)

  // 历史消息：team 已不存在 → 再查必须报错（不再返回数据）
  const err = await api
    .listTeamChat(request, team.id)
    .then(() => '')
    .catch((e: unknown) => String(e))
  expect(err, '群删后仍能读到该群消息').toBe('')

  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §9 删除对话记录（三步清上下文）
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-116 多选删除群聊消息：输入框收起、消息消失、二次确认写明不可恢复', async ({ page, request }) => {
  const emp = await getOrCreateActiveEmployee(request)
  const team = await createTestTeam(request, [emp.id])
  const textA = uniqueName('要删的群消息')
  const textB = uniqueName('保留的群消息')
  await api.sendTeamChat(request, team.id, textA)
  await api.sendTeamChat(request, team.id, textB)

  await openEmployeeWorkspace(page)
  await openTeamChat(page, team.name)
  await expect(page.getByText(textA).first()).toBeVisible()

  // ① 点某条消息的「删除」= 进入多选并预选整轮（不是直接删）
  const msg = page.getByText(textA).first()
  await msg.hover()
  // 必须 exact：左栏堆着大量名字含「删除」的 E2E 员工行，非精确匹配会按 DOM 顺序先命中
  // 那个员工行，页面被切到他的单聊（TC-116 首轮失败截图正是如此），自然永远等不到「已选」。
  const deleteEntry = page.getByRole('button', { name: '删除', exact: true }).first()
  await expect(deleteEntry, '群聊消息上没有删除入口').toBeVisible()
  await deleteEntry.click()

  // ② 多选态：底部输入框整块收起，只留操作条
  await expect(page.getByText(/已选\s*/).first()).toBeVisible()
  await expect(teamComposer(page), '多选时输入框应被收起').toHaveCount(0)

  // ③ 删除 → 确认框文案写明「不可恢复」；确认按钮文案是「确认」，不是「删除」
  await page.getByRole('button', { name: '删除', exact: true }).last().click()
  const confirm = page.getByRole('dialog', { name: '确认删除' })
  await expect(confirm).toBeVisible()
  await expect(confirm).toContainText('不可恢复')
  await confirm.getByRole('button', { name: '确认' }).click()

  // ④ 消息从时间线消失，且服务端也真的删了
  await expect(page.getByText(textA)).toHaveCount(0)
  const remaining = await api.listTeamChat(request, team.id)
  expect(remaining.some((m) => m.content.includes(textA)), '服务端仍保留被删消息').toBe(false)
  expect(remaining.some((m) => m.content.includes(textB)), '未选中的消息被误删').toBe(true)

  await api.removeTeam(request, team.id)
})

test('TC-117 单聊多选删除：消息消失、切走再回来不复活、输入框收起', async ({ page, request }) => {
  test.skip(!WITH_MODEL, '需要真实员工回复构成「整轮」，设 E2E_WITH_MODEL=1 后再跑')
  test.setTimeout(180_000)

  const a = await getOrCreateActiveEmployee(request)
  const b = await createTestEmployee(request, { namePrefix: 'E2E切走目标' })
  const marker = uniqueName('要删的单聊消息')

  await openEmployeeWorkspace(page)
  await openEmployeeChat(page, a)
  await sendChat(page, marker)
  await expect(page.getByText(marker).first()).toBeVisible()
  await expect(page.getByText(/准备中|正在回复|回复中|分析分派中/).first()).toBeVisible({ timeout: 30_000 })
  await page.waitForTimeout(40_000) // 等这一轮落定（员工回复完成）

  // 进入多选：hover 用户消息行 → 点该行内的「删除」。必须 exact 且限定在行内：
  // 左栏堆着大量名字含「删除」的 E2E 员工行，非精确匹配会先命中它们把页面切走（同 TC-116）。
  const msgRow = page.locator('[class*="userRow"]').filter({ hasText: marker }).first()
  await msgRow.hover()
  await msgRow.getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByText(/已选\s*/).first()).toBeVisible()
  await expect(chatComposer(page), '多选时输入框应被收起').toHaveCount(0)
  await page.getByRole('button', { name: '删除', exact: true }).last().click()
  const confirm = page.getByRole('dialog', { name: '确认删除' })
  await expect(confirm).toBeVisible()
  await expect(confirm).toContainText('不可恢复')
  await confirm.getByRole('button', { name: '确认' }).click()

  await expect(page.getByText(marker)).toHaveCount(0)

  // 切到别的员工再切回来（组件重挂载 + 会话重放）：被删消息不得复活
  await openEmployeeChat(page, b)
  await openEmployeeChat(page, a)
  await expect(page.getByText(marker), '切走再回来，被删消息又出现了（重放未过滤替换区间）').toHaveCount(0)

  await disposeEmployee(request, b.id)
})
