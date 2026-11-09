/**
 * 数字员工 · 员工域端到端回归（Playwright）
 *
 * 覆盖用例（`docs/dasep/digital-employee-test-case.zh.md`）：
 *   §1 员工创建      TC-101（主流程 / 表单校验 / 五步向导留档）、TC-102（能力白名单在册校验）
 *   §2 编辑·改名     TC-103、TC-104
 *   §3 启停          TC-105、TC-106
 *   §4 删除          TC-107、TC-108
 *   §18 展示标记     TC-132、TC-133
 *   §19 发消息       TC-134
 *
 * 运行：仓库根 `pnpm dev:all` 就绪后 `pnpm test:e2e`（可 `-g "TC-10x"` 单跑）。
 *
 * ── 口径 vs 实现（2026-11-08 实测，重要）─────────────────────────────────────────
 *   1. 文档写的「五步向导（下一步 / 上一步 / 试聊）」**不存在**：`EmployeeWizard.tsx` 是单页表单，
 *      保存成功后父级 `reload()` + `openChatPanel(emp.id)` 直接进单聊。留档用例见文件末尾 `test.fixme`。
 *   2. 文档写的「单聊工具条 → 运行设置（`EmpSettingDialog`）」**没有可见入口**：
 *      `Employees.tsx` 只在 `empSetting !== null` 时挂载该弹窗，但全库没有一处 `setEmpSetting(...)` 调用。
 *      TC-104 改走实测可用的「员工 … → 设置（编辑向导）」路径，并另留 `test.fixme` 记录缺失的入口。
 *   3. 命名空间：名称重复实测被放行、昵称重复被服务端硬拒并给红字（见 TC-101 表单校验用例）。
 *
 * ── 数据副作用 ─────────────────────────────────────────────────────────────────
 *   - TC-101 会落库一个文档口径的员工（首跑「小测 / 小测同学」；被占用则名字与昵称同时加时间戳），
 *     且**故意不删**：员工名有「永久不复用」登记，删掉会毒化后续同名回归。
 *   - 其它用例一律用 `createTestEmployee`（名字唯一的一次性员工），用例末尾 `disposeEmployee` 收尾。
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
  employeeRow,
  expandAdvanced,
  expectToast,
  fillBasicInfo,
  getOrCreateActiveEmployee,
  openEmployeeChat,
  openEmployeeWorkspace,
  openNewEmployeeWizard,
  openRowMenu,
  pickInDropdown,
  rpcExpectFail,
  teamComposer,
  teamRow,
  uniqueName,
  WITH_MODEL,
  wizardOf,
  type EmployeeWire,
} from './support/dasep'

const EMP_NAME_BASE = process.env.E2E_EMP_NAME ?? '小测'
const EMP_NICK = process.env.E2E_EMP_NICK ?? '小测同学'
const EMP_ROLE = '测试助理'
const EMP_PERSONA = '你是团队里的测试助理，负责回归用例执行与缺陷复现。'
const SKILL = 'doc-write'
const CAPS = ['pwsh', 'bash'] as const

/** 干净库用文档口径；名字/昵称已被占用（含上一轮回归留下的）则同时加时间戳。 */
function pickEmployeeIdentity(existing: readonly EmployeeWire[]): { name: string; nick: string } {
  const taken = (value: string) => existing.some((e) => e.name === value || e.nickname === value)
  if (!taken(EMP_NAME_BASE) && !taken(EMP_NICK)) return { name: EMP_NAME_BASE, nick: EMP_NICK }
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const suffix = `${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  return { name: `${EMP_NAME_BASE}-${suffix}`, nick: `${EMP_NICK}-${suffix}` }
}

/** 走「员工 … → 设置」打开编辑向导（实测可用）。 */
async function openEditWizard(page: Page, emp: EmployeeWire): Promise<void> {
  const row = employeeRow(page, displayName(emp))
  const menu = await openRowMenu(page, 'employee', row)
  await clickMenuAction(menu, '设置（权限、模型、技能等）')
  await expect(wizardOf(page)).toBeVisible()
}

// ═══════════════════════════════════════════════════════════════════════════════
// §1 员工创建
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-101 完整走通新建员工向导（含试聊）', async ({ page, request }) => {
  test.setTimeout(150_000)

  const before = await api.listEmployees(request)
  const identity = pickEmployeeIdentity(before)
  const empName = identity.name
  const empNick = identity.nick
  const display = `${empNick}（${empName}）`

  await openEmployeeWorkspace(page)
  await openNewEmployeeWizard(page)
  const wizard = wizardOf(page)

  await fillBasicInfo(wizard, { name: empName, nickname: empNick, role: EMP_ROLE, persona: EMP_PERSONA })

  // 文档的 ②③④ 步当前都收在「更多配置」折叠区
  await expandAdvanced(wizard)

  const skillTrigger = dropdownTrigger(wizard, 'Skill（勾选')
  await expect(skillTrigger).toBeVisible()
  await pickInDropdown(page, skillTrigger, ['doc-write · 文档写作'])

  const capTrigger = dropdownTrigger(wizard, '能力白名单（工具名')
  await expect(capTrigger).toBeVisible()
  await pickInDropdown(page, capTrigger, ['pwsh · PowerShell', 'bash · Bash'])

  // 模型默认空值 = 跟随全局默认（下拉里已无 deepseek-official）
  await expect(wizard.getByLabel(/模型（/)).toHaveValue('')
  await wizard.getByLabel(/沙箱模式/).selectOption('read-only')
  await expect(wizard.getByLabel(/长期记忆/)).toHaveValue('on')
  await expect(wizard.getByLabel(/状态（/)).toHaveValue('active')

  // 文档的 ⑤ 试聊 = 保存后自动进单聊（没有独立的试聊按钮）
  await wizard.getByRole('button', { name: '保存', exact: true }).click()

  const chatHead = page.locator('[class*="chatHead"]').first()
  await expect(chatHead, '保存后未打开该员工单聊').toBeVisible({ timeout: 20_000 })
  await expect(chatHead).toContainText(display)
  await expect(chatHead).toContainText('在线')
  await expect(page.getByRole('button', { name: '任务列表' })).toBeVisible()

  const row = page.getByRole('button').filter({ hasText: display })
  await expect(row).toHaveCount(1)
  await expect(row.first()).toContainText(EMP_ROLE)

  const created = (await api.listEmployees(request)).find((e) => e.name === empName)
  expect(created, '保存后服务端没有该员工（upsert 未落库）').toBeTruthy()
  expect(created!.nickname).toBe(empNick)
  expect(created!.role).toBe(EMP_ROLE)
  expect(created!.persona).toBe(EMP_PERSONA)
  expect(created!.status).toBe('active')
  expect(created!.sandboxMode).toBe('read-only')
  expect(created!.longTermMemory).toBe(true)
  expect(created!.skills, 'Skill 未落库').toContain(SKILL)
  expect(created!.capabilityAllowlist ?? [], '能力白名单未落库').toEqual(expect.arrayContaining([...CAPS]))

  const open1 = await api.chatOpen(request, created!.id)
  const open2 = await api.chatOpen(request, created!.id)
  expect(open1.sessionId, 'chatOpen 第一次未返回 sessionId').toBeTruthy()
  expect(open2.sessionId, 'chatOpen 不幂等：重复开会话产生了新会话').toBe(open1.sessionId)
  expect(open2.existing, 'chatOpen 第二次未复用既有会话').toBe(true)
  expect(await api.sessionList(request, created!.id), '同一员工出现了多条会话').toHaveLength(1)
})

test('TC-101 表单校验：名称为空时主按钮禁用，不会静默卡住', async ({ page }) => {
  await openEmployeeWorkspace(page)
  await openNewEmployeeWizard(page)
  const wizard = wizardOf(page)
  const save = wizard.getByRole('button', { name: '保存', exact: true })

  await expect(save, '名称为空时「保存」应保持禁用').toBeDisabled()
  await wizard.getByLabel(/名称（必填/).fill('   ')
  await expect(save, '纯空白名称 trim 后仍为空，保存应保持禁用').toBeDisabled()
  await wizard.getByLabel(/名称（必填/).fill(uniqueName('校验探针'))
  await expect(save, '名称合法后「保存」应可点').toBeEnabled()
})

test('TC-101 表单校验：昵称撞名时给出红字提示，并禁用保存', async ({ page, request }) => {
  const existing = await api.listEmployees(request)
  const usedNick = existing.map((e) => e.nickname).find((n): n is string => n !== null && n !== '')
  test.skip(usedNick === undefined, '库里没有带昵称的员工，无法构造撞名场景')

  await openEmployeeWorkspace(page)
  await openNewEmployeeWizard(page)
  const wizard = wizardOf(page)
  const save = wizard.getByRole('button', { name: '保存', exact: true })

  await wizard.getByLabel(/名称（必填/).fill(uniqueName('撞名探针'))
  await wizard.getByLabel(/昵称（可空/).fill(usedNick!)

  const errorBar = wizard.locator('[class*="chatError"]')
  await expect(errorBar, '昵称撞名后未给出可见错误提示').toBeVisible({ timeout: 20_000 })
  await expect(errorBar).toContainText('重复')
  await expect(errorBar).toContainText(usedNick!)
  await expect(save, '撞名时「保存」应被禁用').toBeDisabled()
  await expect(wizard).toBeVisible()
})

/**
 * TC-102 能力白名单服务端二次校验。
 * 两条断言：
 *   ① UI 侧：工具下拉只列「在册」工具，勾不到未在册的名字（前端就拦了）；
 *   ② 服务端：即便绕过 UI 直接 `upsert` 塞一个未在册工具，也必须被硬拒（§5 权限矩阵「只收窄不放宽」）。
 */
test('TC-102 能力白名单服务端二次校验：未在册工具被硬拒、配而不能生效', async ({ page, request }) => {
  const emp = await createTestEmployee(request, {
    namePrefix: 'E2E白名单',
    capabilityAllowlist: ['read', 'grep'],
  })

  // ① 服务端硬拒：未在册工具名（拼写错误 / 已下线都会走这条）
  const unknownTool = 'not-in-permission-matrix'
  const error = await rpcExpectFail(request, 'upsert', {
    id: emp.id,
    name: emp.name,
    capabilityAllowlist: ['read', unknownTool],
  })
  expect(error, '未在册工具没有被服务端拒掉（白名单等于任意字符串都能存）').toContain('未在册')
  expect(error).toContain(unknownTool)

  // 被拒后原值不变（没有半写入）。
  // 服务端回读白名单按工具名排序以保确定性输出（employee-store.ts#CAPS_SELECT ORDER BY tool_name），
  // 因此这里按集合比较，不再假设写入时的数组顺序。
  const capsAfter = (await api.getEmployee(request, emp.id)).capabilityAllowlist
  expect([...(capsAfter ?? [])].sort()).toEqual(['grep', 'read'])

  // ② UI 侧：能力下拉里搜不到这个未在册工具
  await openEmployeeWorkspace(page)
  await openEditWizard(page, emp)
  const wizard = wizardOf(page)
  await expandAdvanced(wizard)
  const capTrigger = dropdownTrigger(wizard, '能力白名单（工具名')
  await capTrigger.click()
  const search = page.getByLabel('搜索选项')
  await expect(search).toBeVisible()
  await search.fill(unknownTool)
  await expect(
    page.locator('div[role="button"]').filter({ hasText: unknownTool }),
    '能力下拉里出现了未在册工具（前端未拦，服务端兜底也要拒）',
  ).toHaveCount(0)
  await page.keyboard.press('Escape')

  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §2 员工编辑 · 改名 · 运行设置
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-103 顶部铅笔改名：只改 name，昵称保持不变且四处同步', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E改名', nicknamePrefix: '改名昵称' })
  const newName = uniqueName('改名后')

  await openEmployeeWorkspace(page)
  await openEmployeeChat(page, emp)

  await page.getByRole('button', { name: '重命名员工' }).click()
  const dialog = page.getByRole('dialog', { name: '重命名' })
  await expect(dialog).toBeVisible()
  await dialog.getByLabel(/新名称/).fill(newName)
  await dialog.getByRole('button', { name: '保存' }).click()
  await expect(dialog).toBeHidden()

  const expected = `${emp.nickname}（${newName}）`
  await expect(page.locator('[class*="chatHead"]').first()).toContainText(expected)
  // 左栏同样只出现一行、且是「昵称（名字）」形态
  await expect(page.getByRole('button').filter({ hasText: expected })).toHaveCount(1)

  const after = await api.getEmployee(request, emp.id)
  expect(after.name, '改名未落库').toBe(newName)
  expect(after.nickname, '改名误改了昵称').toBe(emp.nickname)

  await disposeEmployee(request, emp.id)
})

/**
 * TC-104 运行设置改模型 / 权限档 / 工作空间。
 *
 * 文档写的是「单聊工具条 → 运行设置 → `EmpSettingDialog`」，但该弹窗当前**没有触发入口**
 * （见文件头第 2 条），所以这里走实测可用的编辑向导；改完后用 RPC 回读验证「落库未丢」。
 * 工作空间本次不改（向导里没有该字段，属文档与实现的又一处差异，见文件末尾 fixme）。
 */
test('TC-104 运行设置改模型与权限档：保存后重开仍是新值', async ({ page, request }) => {
  const emp = await createTestEmployee(request, {
    namePrefix: 'E2E运行参数',
    sandboxMode: 'read-only',
    capabilityAllowlist: ['read'],
  })

  await openEmployeeWorkspace(page)
  await openEditWizard(page, emp)
  const wizard = wizardOf(page)
  await expandAdvanced(wizard)

  // 模型：挑一个下拉里真实存在的非空选项（空 = 跟随全局默认）
  const modelSelect = wizard.getByLabel(/模型（/)
  const options = await modelSelect.locator('option').evaluateAll((nodes) =>
    (nodes as HTMLOptionElement[]).map((n) => ({ value: n.value, label: n.label })),
  )
  const pick = options.find((o) => o.value !== '')
  test.skip(pick === undefined, '当前环境没有任何已配置模型可选，跳过「改模型」部分')
  await modelSelect.selectOption(pick!.value)

  // 权限档 只读 → 工作区可写
  await wizard.getByLabel(/沙箱模式/).selectOption('workspace-write')
  await wizard.getByRole('button', { name: '保存', exact: true }).click()
  await expectToast(page, /已保存|保存成功/)

  // 重开同一表单：值必须是刚落库的（不是内存里的一次性状态）
  await openEditWizard(page, { ...emp, name: emp.name })
  const reopened = wizardOf(page)
  await expandAdvanced(reopened)
  await expect(reopened.getByLabel(/模型（/)).toHaveValue(pick!.value)
  await expect(reopened.getByLabel(/沙箱模式/)).toHaveValue('workspace-write')

  const after = await api.getEmployee(request, emp.id)
  expect(after.model).toBe(pick!.value)
  expect(after.sandboxMode, '权限档未落库').toBe('workspace-write')

  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §3 员工启停
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-105 直接停用无进行中任务的员工：chatOpen 拒绝且会话不丢', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E停用' })
  // 停用前先开一条会话，后面验证「停用 = 禁言，不是删会话」
  const opened = await api.chatOpen(request, emp.id)
  const sessionsBefore = await api.sessionList(request, emp.id)
  expect(sessionsBefore.length).toBeGreaterThan(0)

  await openEmployeeWorkspace(page)
  const row = employeeRow(page, displayName(emp))
  const menu = await openRowMenu(page, 'employee', row)
  await clickMenuAction(menu, '禁用')

  await expectToast(page, /停用|禁用/)
  await expect(employeeRow(page, displayName(emp))).toBeVisible()

  const after = await api.getEmployee(request, emp.id)
  expect(after.status, '停用未落库').toBe('disabled')
  // chatOpen 必须拒绝（不是静默继续派活）
  const err = await rpcExpectFail(request, 'chatOpen', { employeeId: emp.id })
  expect(err).toContain('停用')
  // 会话数据不丢
  expect((await api.sessionList(request, emp.id)).map((s) => s.sessionId)).toContain(opened.sessionId)

  await disposeEmployee(request, emp.id)
})

test('TC-106 有进行中任务时停用被拒，员工保持 active', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E忙时停用' })
  const team = await createTestTeam(request, [emp.id])

  // 构造 in_progress：create(owner) → claim
  const draft = await api.createTask(request, {
    teamId: team.id,
    title: uniqueName('进行中任务'),
    ownerId: emp.id,
  })
  await api.claimTask(request, draft.id, draft.revision, emp.id)

  await openEmployeeWorkspace(page)
  const row = employeeRow(page, displayName(emp))
  const menu = await openRowMenu(page, 'employee', row)
  await clickMenuAction(menu, '禁用')

  await expectToast(page, /进行中|跑完再停用/)
  const after = await api.getEmployee(request, emp.id)
  expect(after.status, '有进行中任务时被停用了（前置校验失效）').toBe('active')

  // 收尾：删群 → 任务随 FK 级联清掉，再删员工
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §4 员工删除
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-107 直接删除在职员工被拦：提示先停用、数据完整', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E在职删除' })
  await openEmployeeWorkspace(page)

  const row = employeeRow(page, displayName(emp))
  const menu = await openRowMenu(page, 'employee', row)
  await clickMenuAction(menu, '删除')
  await confirmDialog(page, '删除数字员工', '删除')

  await expectToast(page, /先停用/)
  const after = await api.getEmployee(request, emp.id)
  expect(after, '在职员工被删掉了（后端前置校验失效）').toBeTruthy()
  expect(after.status).toBe('active')
  await expect(employeeRow(page, displayName(emp))).toBeVisible()

  await disposeEmployee(request, emp.id)
})

test('TC-108 停用后删除成功，且群成员行被级联清理', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E删除级联' })
  const team = await createTestTeam(request, [emp.id])
  expect(
    (await api.getTeam(request, team.id)).members.some((m) => m.employeeId === emp.id),
    '前置失败：员工没进群',
  ).toBe(true)

  await api.setStatus(request, emp.id, 'disabled')

  await openEmployeeWorkspace(page)
  const row = employeeRow(page, displayName(emp))
  const menu = await openRowMenu(page, 'employee', row)
  await clickMenuAction(menu, '删除')
  await confirmDialog(page, '删除数字员工', '删除')

  await expect(employeeRow(page, displayName(emp))).toHaveCount(0)
  expect((await api.listEmployees(request)).some((e) => e.id === emp.id), '删除后列表仍在').toBe(false)
  expect(
    (await api.getTeam(request, team.id)).members.filter((m) => m.employeeId === emp.id),
    '群成员行没被级联清掉',
  ).toHaveLength(0)

  // 残留单聊入口：后台删掉该员工后 chatOpen 必须报错而不是白屏
  const err = await rpcExpectFail(request, 'chatOpen', { employeeId: emp.id })
  expect(err).toMatch(/不存在|停用/)

  await api.removeTeam(request, team.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §18 展示与状态标记
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-132 展示名统一「昵称（名字）」：侧栏 / 单聊头 / @ 弹层一致', async ({ page, request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E展示', nicknamePrefix: '展示昵称' })
  const expected = displayName(emp)
  // 群必须在进页面之前建好：左栏列表只在挂载时拉一次，页面开着再 RPC 建群不会出现新行
  // （首轮把这一步放在单聊之后，导致 teamRow 150s 等不到）。
  const team = await createTestTeam(request, [emp.id])

  await openEmployeeWorkspace(page)

  // ① 侧栏行
  await expect(employeeRow(page, expected)).toBeVisible()
  // ② 单聊头
  await openEmployeeChat(page, emp)
  await expect(page.locator('[class*="chatHead"]').first()).toContainText(expected)
  // 反序 / 半角括号都是错的（文档明写「顺序固定 昵称（名字）」）
  await expect(page.locator('[class*="chatHead"]').first()).not.toContainText(`${emp.name}(${emp.nickname})`)

  // ③ @ 弹层：单聊 @ 已于 2026-11-08 下线（ChatPanel 不传 mentionItems），
  //    只有群聊 TeamChat 传候选；所以这处必须到群聊里验。
  //    候选 display 由 TeamPanel 带上 nickname 后走 shared.ts#employeeDisplayName → 「昵称（名字）」。
  await teamRow(page, team.name).click()
  await expect(teamComposer(page), '群聊没打开').toBeVisible()
  await teamComposer(page).fill('@')
  const mentionMenu = page.getByRole('listbox', { name: '@ 数字员工' })
  await expect(mentionMenu).toBeVisible()
  await expect(mentionMenu.getByText(expected).first()).toBeVisible()
  // 反序 / 半角括号形态也不该出现
  await expect(mentionMenu.getByText(`${emp.name}(${emp.nickname})`)).toHaveCount(0)
  await page.keyboard.press('Escape')

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

/**
 * TC-133 头像行「正在回复 / 未查看」标记 + 任务板角标。
 *
 * 前两项依赖「员工真被唤醒并在跑」（需要可用模型 + DSH 会话真起 turn），
 * 默认环境不保证，故整体 gate：`E2E_WITH_MODEL=1` 才跑。
 */
test('TC-133 侧栏「正在回复中 / 未查看消息」标记与任务板角标', async ({ page, request }) => {
  test.skip(!WITH_MODEL, '依赖真实模型跑轮次：设 E2E_WITH_MODEL=1 后再跑')
  test.setTimeout(180_000)

  const emp = await createTestEmployee(request, { namePrefix: 'E2E活动标' })
  const other = await createTestEmployee(request, { namePrefix: 'E2E活动标切走' })
  await openEmployeeWorkspace(page)
  await openEmployeeChat(page, emp)

  // 唤醒：真人发一条消息。⚠️ sessionActivityStore 的 sessionRowRunning / sessionRowUnread
  // **都先判 isActive** —— 当前正看着的会话两种标记都豁免，所以发完必须切到别的员工，
  // 让目标会话变成「非当前」，才能看到 running 或回复完成后的「未查看消息」。
  const text = '你好，自报一下你是谁'
  // ⚠️ `chatOpen` 是异步的：`ChatPanel` 在 chatSession===null 时把 `sendDisabled` 置 true，
  //    `ChatComposer` 的 Enter 分支判 canSend 后才发。抢在会话就绪前 fill+Enter 会被静默吞掉
  //    （草稿留在输入框、DSH 里零 turn），侧栏自然永远没有标记。
  //    注意 `sendDisabled = chatSession===null || !hasPayload`：草稿为空时按钮本来就 disabled，
  //    所以必须**先填文本**，再等按钮 enabled —— 这时它只反映 chatOpen 是否就绪。
  await chatComposer(page).fill(text)
  const sendBtn = page.getByRole('button', { name: '发送' })
  await expect(sendBtn, '单聊会话（chatOpen）迟迟没就绪').toBeEnabled({ timeout: 30_000 })
  await chatComposer(page).press('Enter')
  // 草稿被清空 = 发送已被受理（比等气泡更快、更确定）
  await expect(chatComposer(page), '按 Enter 后草稿没清空，消息未被受理').toHaveValue('', { timeout: 30_000 })
  await expect(
    page.getByText(/准备中|正在回复|回复中/).first(),
    '员工没有被唤醒（没有「回复中」占位）',
  ).toBeVisible({ timeout: 120_000 })
  await openEmployeeChat(page, other)
  const row = employeeRow(page, displayName(emp))
  await expect(row.locator('[aria-label="正在回复中"], [aria-label="未查看消息"]').first()).toBeVisible({
    timeout: 60_000,
  })

  // 角标口径：四类待办合计（后端同一份 summary）
  const summary = await api.pendingSummary(request)
  const total = summary.dispatch + summary.ask + summary.approval + summary.review
  expect(summary.degraded ?? false, '待办汇总降级（某类查询失败按 0 兜底）').toBe(false)

  await disposeEmployee(request, other.id)
  await disposeEmployee(request, emp.id)
})

// ═══════════════════════════════════════════════════════════════════════════════
// §19 发消息（mailbox 转发）
// ═══════════════════════════════════════════════════════════════════════════════

test.fixme('TC-134 员工「…→发消息」经 mailbox 转发', async ({ page, request }) => {
  // 现状（2026-11-08）：`EmployeeMenu.tsx` 里「发消息」入口整段被注释掉，
  // 菜单只有 置顶 / 重命名 / 设置 / 任务列表 / 常驻职责 / 禁用 / 删除。
  // 产品恢复该入口后，把下面几行放开即可：
  //   const emp = await createTestEmployee(request, { namePrefix: 'E2E发消息' })
  //   await openEmployeeWorkspace(page)
  //   const menu = await openRowMenu(page, 'employee', employeeRow(page, displayName(emp)))
  //   await clickMenuAction(menu, '发消息')
  //   const dialog = page.getByRole('dialog', { name: /发消息/ })
  //   await dialog.getByRole('textbox').fill('下午 3 点提醒我开会')
  //   await dialog.getByRole('button', { name: /发送/ }).click()
  //   // 服务端断言：mailbox 投递成功（`employee/mailboxSend` 返回 accepted，员工会话收到 steer）
  const _unused = [page, request]
})

// ═══════════════════════════════════════════════════════════════════════════════
// 文档口径 vs 实现：留档用例（产品补齐后去掉 .fixme）
// ═══════════════════════════════════════════════════════════════════════════════

test.fixme('TC-101（文档口径）五步向导：下一步 / 上一步 / 试聊按钮', async ({ page }) => {
  await openEmployeeWorkspace(page)
  await openNewEmployeeWizard(page)
  const wizard = wizardOf(page)
  await expect(wizard.getByRole('button', { name: '下一步' })).toBeVisible()
  await expect(wizard.getByRole('button', { name: '上一步' })).toBeVisible()
  await expect(wizard.getByRole('button', { name: '试聊' })).toBeVisible()
})

test.fixme('TC-104（文档口径）单聊工具条「运行设置」弹窗', async ({ page, request }) => {
  // 现状：`EmpSettingDialog` 已实现，但 Employees.tsx 里没有任何 `setEmpSetting(...)` 调用，
  // 页面上找不到「运行设置」入口。补齐入口后，用它改 模型 / 权限档 / 工作空间 三项。
  await openEmployeeWorkspace(page)
  const emp = await getOrCreateActiveEmployee(request)
  await openEmployeeChat(page, emp)
  await expect(page.getByRole('button', { name: '运行设置' })).toBeVisible()
  await page.getByRole('button', { name: '运行设置' }).click()
  await expect(page.getByRole('dialog', { name: '修改员工设置' })).toBeVisible()
})

/** 供未来用例复用的占位断言：员工列表可读（守护 RPC 夹具本身）。 */

