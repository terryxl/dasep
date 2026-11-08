/**
 * 数字员工 · 端到端回归（Playwright）
 *
 * 覆盖用例：`docs/dasep/digital-employee-test-case.zh.md` §1 → **TC-101**
 *   完整走通新建员工向导（含试聊）+ 表单校验 + `chatOpen` 幂等。
 *
 * ── 运行前置 ────────────────────────────────────────────────────────────────
 *   1. 仓库根 `pnpm dev:all` 已拉起（Vite 开发壳 http://localhost:1420，DSH 18818 就绪）；
 *   2. 浏览器侧无需登录：`/api/*` 由 Vite 中间件带 cookie 转发到 DSH。
 *   运行：`pnpm test:e2e`（可用 `DASEP_BASE_URL` 覆盖入口地址）。
 *
 * ── 用例口径 vs 当前实现的差异（2026-11-08 实测，重要）────────────────────
 *   文档写的是「五步向导（① 基本信息 ② Skill ③ 能力白名单 ④ 运行参数 ⑤ 试聊）」，
 *   但当前 `EmployeeWizard.tsx` 头注释明确：「单页形态（无分步）：原先的『上一步 / 下一步』已取消」，
 *   且**没有「试聊」按钮**——`保存` 成功后父级直接 `openChatPanel(emp.id)`（新建即进单聊）。
 *   因此本文件：
 *     · 主流程用例按**真实实现**跑（单页表单 → 保存 → 自动开单聊 → 校验幂等）；
 *     · 文档口径中已不存在的「下一步 / 上一步 / 试聊按钮」用 `test.fixme` 标注留档，
 *       待产品确认是「文档过期」还是「功能回退」后再启用。
 *
 * ── 实测结论（2026-11-08，与文档口径不一致之处，已留档）──────────────────
 *   1. 五步向导 / 下一步 / 上一步 / 试聊按钮：**当前实现没有**（单页表单 + 保存即进单聊）；
 *   2. 命名空间：向导写「名称/昵称与团队共用命名空间，不可重复」，但实测**名称重复被放行**
 *      （拿已有的「管家」再建一条真的落库了），而**昵称重复会被拒**并给红字提示 ——
 *      同一套命名空间校验口径不一致，缺陷候选；本文件不写会污染数据的名称重名用例；
 *   3. 左栏行形态：文档示例写「小测（小测同学）」，但同一句括号里又注明是「**昵称（名字）**」，
 *      两者矛盾。实现按括注走（`employeeDisplayName`）→ 实际渲染为「小测同学（小测）」，
 *      本用例按「昵称（名字）」口径断言，文档示例那串字面文案是错的。
 *   第 1 条用 `test.fixme` 留了断言，产品补齐后去掉 `.fixme` 即成为回归。
 *
 * ── 数据副作用 ──────────────────────────────────────────────────────────────
 *   本用例会**真实落库**一个员工（首次运行用「小测 / 小测同学」，之后名字与昵称被占用会自动加时间戳），
 *   且不做删除：后端对名字有「永久不复用」登记（`dasep_roster_name`），删掉后同名无法再建，
 *   反而会毒化后续回归。要换固定名用 `E2E_EMP_NAME=xxx`。
 */
import { test, expect, type Page, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'

/**
 * 文档口径的展示名：干净库里第一跑就用「小测」（对应 TC-101 的「新增一行」）。
 * 后端对员工名有「永久不复用」登记（`dasep_roster_name`，删除即占用），
 * 所以若库里已有同名（上一次回归留下的），自动加时间戳，保证本用例可重复回归。
 */
const EMP_NAME_BASE = process.env.E2E_EMP_NAME ?? '小测'
const EMP_NICK = process.env.E2E_EMP_NICK ?? '小测同学'
const EMP_ROLE = '测试助理'
const EMP_PERSONA = '你是团队里的测试助理，负责回归用例执行与缺陷复现。'
/** 勾选的已安装 Skill（`skills/skillListInstalled` 目录里的英文名）。 */
const SKILL = 'doc-write'
/** 追加勾选的本地工具（能力白名单 value，见 EmployeeWizard 的 ALL_CAPABILITIES）。 */
const CAPS = ['pwsh', 'bash'] as const

// ── RPC：与页面同源的 DSH unary 调用（复用浏览器上下文的 cookie）──────────────────
const EMPLOYEE_RPC = 'dasep-employee/employee'

interface EmployeeWire {
  id: string
  name: string
  nickname: string | null
  role: string | null
  persona: string | null
  model: string | null
  sandboxMode: string
  longTermMemory: boolean
  status: 'active' | 'disabled'
  skills: string[]
  capabilityAllowlist: string[] | null
}

interface ChatOpenWire {
  employeeId: string
  sessionId: string
  chatKind: string
  existing: boolean
}

async function rpc<T>(request: APIRequestContext, method: string, args: unknown): Promise<T> {
  const endpoint = `${EMPLOYEE_RPC}/${method}`
  const rpcId = randomUUID()
  const res = await request.post(`/api/${endpoint}`, {
    data: { type: 'client-request', rpcId, method: endpoint, payload: { args } },
  })
  expect(res.status(), `RPC ${endpoint} 返回 HTTP ${res.status()}`).toBe(200)
  const body = (await res.json()) as {
    rpcId?: string
    result?: { ok: boolean; value?: T; error?: { message: string } }
  }
  expect(body.rpcId, `RPC ${endpoint} rpcId 不匹配`).toBe(rpcId)
  expect(body.result?.ok, `RPC ${endpoint} 业务失败：${body.result?.error?.message ?? '未知错误'}`).toBe(true)
  return body.result?.value as T
}

const listEmployees = (request: APIRequestContext) => rpc<EmployeeWire[]>(request, 'list', {})
const openChat = (request: APIRequestContext, employeeId: string) =>
  rpc<ChatOpenWire>(request, 'chatOpen', { employeeId })

/**
 * 本次运行要创建的员工身份（名字 + 昵称）。
 *
 * 名字/昵称共用一套命名空间（向导标题：「名称/昵称与团队共用命名空间，不可重复，删除后不复用」），
 * 所以同名的名字或昵称都会让保存被服务端拒掉（实测：昵称与既有员工重名 → 表单底部红字
 * 「昵称「小测同学」与员工「小测」的名称/昵称重复，请更换」）。
 * 干净库里第一跑用文档口径「小测 / 小测同学」；已被占用则名字与昵称同时加时间戳，保证可重复回归。
 */
function pickEmployeeIdentity(existing: readonly EmployeeWire[]): { name: string; nick: string } {
  const taken = (value: string) =>
    existing.some((e) => e.name === value || e.nickname === value)
  if (!taken(EMP_NAME_BASE) && !taken(EMP_NICK)) {
    return { name: EMP_NAME_BASE, nick: EMP_NICK }
  }
  const stamp = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const suffix = `${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`
  return { name: `${EMP_NAME_BASE}-${suffix}`, nick: `${EMP_NICK}-${suffix}` }
}

// ── 页面操作 ─────────────────────────────────────────────────────────────────
/** 进入「数字员工」工作区。 */
async function openEmployeeWorkspace(page: Page): Promise<void> {
  await page.goto('/')
  const nav = page.getByText('数字员工', { exact: true }).first()
  await expect(nav, '左栏导航未出现「数字员工」：确认 dev:all 已启动且页面加载完成').toBeVisible()
  await nav.click()
  await expect(page.getByRole('button', { name: '更多功能' })).toBeVisible()
}

/** 左栏「真人档案」九宫格入口 → 添加员工 → 右侧独立页「新建数字员工」。 */
async function openNewEmployeeWizard(page: Page): Promise<void> {
  await page.getByRole('button', { name: '更多功能' }).click()
  await page.getByRole('menuitem', { name: '添加员工' }).click()
  await expect(page.locator('aside[aria-label="新建数字员工"]')).toBeVisible()
}

/** 当前打开的向导（单页表单）。 */
const wizardOf = (page: Page) => page.locator('aside[aria-label="新建数字员工"]')

/**
 * 按字段标题定位 `pubField` 容器 → 取其中的多选下拉触发器（第一个 button）。
 *
 * 为什么不按触发器文字定位：未选中时按钮里是占位文案（「点选已安装 Skill…」），
 * 选中后占位文案会被 chips 替换，同一个 locator 立刻失效。字段容器是稳定的。
 */
function dropdownTrigger(wizard: ReturnType<typeof wizardOf>, labelStartsWith: string) {
  return wizard
    .locator('[class*="pubField"]')
    .filter({ hasText: labelStartsWith })
    .first()
    .locator('button')
    .first()
}

/** 名称 / 昵称 / 角色描述 / Persona：四字段常显（其余收在「更多配置」）。 */
async function fillBasicInfo(
  wizard: ReturnType<typeof wizardOf>,
  name: string,
  nickname: string,
): Promise<void> {
  await wizard.getByLabel(/名称（必填/).fill(name)
  await wizard.getByLabel(/昵称（可空/).fill(nickname)
  await wizard.getByLabel(/角色描述/).fill(EMP_ROLE)
  await wizard.getByLabel(/Persona/).fill(EMP_PERSONA)
}

/**
 * 多选下拉：点触发器 → 在浮层里按行文本点选 → Esc 收起。
 * `MultiSelectDropdown` 的触发器是 <button>（内容为占位文案或已选 chips），
 * 选项行是 `div[role=button]`（标签 + 说明两行）——故分别用 button / div 定位。
 *
 * 收起用 Esc 而不是再点触发器：`useAnchoredPopup` 在 mousedown 捕获阶段先关，
 * 触发器的 onClick 又会把 open 翻回 true（面板会重新弹开）；Esc 走的是 onClose，
 * 且 stopImmediatePropagation 不会连带关掉外层表单。
 */
async function pickInDropdown(
  page: Page,
  trigger: ReturnType<Page['locator']>,
  optionTexts: readonly string[],
): Promise<void> {
  await trigger.click()
  for (const text of optionTexts) {
    const row = page.locator('div[role="button"]').filter({ hasText: text }).first()
    await expect(row, `下拉里找不到选项「${text}」`).toBeVisible()
    await row.click()
    // 选中后触发器上会出现同名 chip（chipLabel / label）
    await expect(trigger).toContainText(text)
  }
  await page.keyboard.press('Escape')
  await expect(page.locator('input[aria-label="搜索选项"]')).toHaveCount(0)
}

// ── TC-101 主流程 ────────────────────────────────────────────────────────────
test('TC-101 完整走通新建员工向导（含试聊）', async ({ page, request }) => {
  test.setTimeout(150_000)

  // 前置：先看库里已占用的名字/昵称（名字与昵称共用命名空间，撞名会直接被服务端拒掉）
  const before = await listEmployees(request)
  const identity = pickEmployeeIdentity(before)
  const empName = identity.name
  const empNick = identity.nick
  const display = `${empNick}（${empName}）`

  await openEmployeeWorkspace(page)
  await openNewEmployeeWizard(page)
  const wizard = wizardOf(page)

  // 步骤 1（文档口径）：基本信息 —— 展示名 / 昵称 / 角色 / 人设
  await fillBasicInfo(wizard, empName, empNick)

  // 步骤 2～4（文档口径）：Skill / 能力白名单 / 运行参数 —— 当前都在「更多配置」折叠区里
  await wizard.getByRole('button', { name: /更多配置/ }).click()

  // Skill：勾选 1 个已安装 Skill（文档写作）
  const skillTrigger = dropdownTrigger(wizard, 'Skill（勾选')
  await expect(skillTrigger).toBeVisible()
  await pickInDropdown(page, skillTrigger, ['doc-write · 文档写作'])

  // 能力白名单：新建默认已带 8 个（read/read_image/grep/glob/write/edit/str_replace_editor/web_fetch），
  // 这里在其上再勾 2 个本地工具，覆盖「勾选 2~3 个工具」的交互
  const capTrigger = dropdownTrigger(wizard, '能力白名单（工具名')
  await expect(capTrigger).toBeVisible()
  await pickInDropdown(page, capTrigger, ['pwsh · PowerShell', 'bash · Bash'])

  // 模型：文档写「保持默认 deepseek-official」；当前 UI 的默认是空值 = 跟随全局默认
  // （下拉里已无 deepseek-official 选项，只有全局已配置的自定义档案 + 默认项）
  await expect(wizard.getByLabel(/模型（/)).toHaveValue('')

  // 权限档「只读」→ 沙箱模式「仅可查看」
  await wizard.getByLabel(/沙箱模式/).selectOption('read-only')
  // 长期记忆「开」（新建默认即开，这里断言而非改动）
  await expect(wizard.getByLabel(/长期记忆/)).toHaveValue('on')
  // 状态保持在线
  await expect(wizard.getByLabel(/状态（/)).toHaveValue('active')

  // 步骤 5（文档口径）：保存并「试聊」——
  // 当前实现没有独立「试聊」按钮：保存成功后父级 reload 并立即 openChatPanel(emp.id)。
  await wizard.getByRole('button', { name: '保存', exact: true }).click()

  // 预期 1：右侧直接打开该员工单聊（chatHead 显示 昵称（名字） + 在线）
  const chatHead = page.locator('[class*="chatHead"]').first()
  await expect(chatHead, '保存后未打开该员工单聊').toBeVisible({ timeout: 20_000 })
  await expect(chatHead).toContainText(display)
  await expect(chatHead).toContainText('在线')
  await expect(page.getByRole('button', { name: '任务列表' })).toBeVisible()

  // 预期 2：左栏新增一行，形态「昵称（名字）」（文档括注口径，实测渲染为 小测同学（小测））；
  // 同名行只能有一行
  const row = page.getByRole('button').filter({ hasText: display })
  await expect(row).toHaveCount(1)
  await expect(row.first()).toBeVisible()
  await expect(row.first()).toContainText(EMP_ROLE)

  // 预期 3（落库校验）：以服务端数据为准，确认保存的每一项都真的写进去了
  const created = (await listEmployees(request)).find((e) => e.name === empName)
  expect(created, '保存后服务端没有该员工（upsert 未落库）').toBeTruthy()
  expect(created!.nickname).toBe(empNick)
  expect(created!.role).toBe(EMP_ROLE)
  expect(created!.persona).toBe(EMP_PERSONA)
  expect(created!.status).toBe('active')
  expect(created!.sandboxMode).toBe('read-only')
  expect(created!.longTermMemory).toBe(true)
  expect(created!.skills, 'Skill 未落库').toContain(SKILL)
  expect(created!.capabilityAllowlist ?? [], '能力白名单未落库').toEqual(
    expect.arrayContaining([...CAPS]),
  )

  // 预期 4：chatOpen 幂等 —— 再开两次拿到同一条会话，第二次明确是复用
  const open1 = await openChat(request, created!.id)
  const open2 = await openChat(request, created!.id)
  expect(open1.sessionId, 'chatOpen 第一次未返回 sessionId').toBeTruthy()
  expect(open2.sessionId, 'chatOpen 不幂等：重复开会话产生了新会话').toBe(open1.sessionId)
  expect(open2.existing, 'chatOpen 第二次未复用既有会话').toBe(true)

  // 预期 5：该员工只有一条主线会话（无重复会话）
  const sessions = await rpc<{ sessionId: string }[]>(request, 'sessionList', { employeeId: created!.id })
  expect(sessions, '同一员工出现了多条会话').toHaveLength(1)
})

// ── TC-101 表单校验分支 ──────────────────────────────────────────────────────
test('TC-101 表单校验：名称为空时主按钮禁用，不会静默卡住', async ({ page }) => {
  await openEmployeeWorkspace(page)
  await openNewEmployeeWizard(page)
  const wizard = wizardOf(page)
  const save = wizard.getByRole('button', { name: '保存', exact: true })

  // 文档口径：校验失败要给明确红字提示。当前实现对「空名称」是静默禁用——
  // 名称不合法时「保存」直接不可点、页面没有任何文字说明；服务端拒绝（如昵称撞名）才会
  // 在表单底部出红字（见下一条用例）。本用例把「禁用态」的真实行为钉住，行为一变即失败。
  await expect(save, '名称为空时「保存」应保持禁用').toBeDisabled()

  await wizard.getByLabel(/名称（必填/).fill('   ')
  await expect(save, '纯空白名称 trim 后仍为空，保存应保持禁用').toBeDisabled()

  await wizard.getByLabel(/名称（必填/).fill(`${EMP_NAME_BASE}-校验探针`)
  await expect(save, '名称合法后「保存」应可点').toBeEnabled()

  // 不提交：本用例只验证按钮可用性，不落库
})

// ── 表单校验：撞名时的红字提示（文档口径里「明确提示而非静默卡住」）──────────────
/**
 * 名字/昵称共用命名空间，撞了会被拦。这里故意用**已存在的昵称**去撞：
 * 实测填完即刻在表单底部出红字「昵称「小测同学」与员工「小测」的名称/昵称重复，请更换」，
 * 同时「保存」被禁用 —— 这正是文档要的「明确提示」，不是静默卡住。
 * 本用例不落库（保存不可点），可以放心重复跑。
 */
test('TC-101 表单校验：昵称撞名时给出红字提示，并禁用保存', async ({ page, request }) => {
  const existing = await listEmployees(request)
  // 找一个已经在用的昵称当「撞名目标」；库里还没有昵称时跳过（避免依赖特殊数据）
  const usedNick = existing.map((e) => e.nickname).find((n): n is string => n !== null && n !== '')
  test.skip(usedNick === undefined, '库里没有带昵称的员工，无法构造撞名场景')

  await openEmployeeWorkspace(page)
  await openNewEmployeeWizard(page)
  const wizard = wizardOf(page)
  const save = wizard.getByRole('button', { name: '保存', exact: true })

  await wizard.getByLabel(/名称（必填/).fill(`${EMP_NAME_BASE}-撞名探针`)
  await wizard.getByLabel(/昵称（可空/).fill(usedNick!)

  // 预期：可见红字（不是静默卡住），且主按钮不可点，表单保持打开
  const errorBar = wizard.locator('[class*="chatError"]')
  await expect(errorBar, '昵称撞名后未给出可见错误提示').toBeVisible({ timeout: 20_000 })
  await expect(errorBar).toContainText('重复')
  await expect(errorBar).toContainText(usedNick!)
  await expect(save, '撞名时「保存」应被禁用').toBeDisabled()
  await expect(wizard).toBeVisible()
})

// ── 文档口径中已不存在的交互（留档，等产品定夺）──────────────────────────────
test.fixme(
  'TC-101（文档口径）五步向导：下一步 / 上一步 / 试聊按钮',
  async ({ page }) => {
    await openEmployeeWorkspace(page)
    await openNewEmployeeWizard(page)
    const wizard = wizardOf(page)
    await expect(wizard.getByRole('button', { name: '下一步' })).toBeVisible()
    await expect(wizard.getByRole('button', { name: '上一步' })).toBeVisible()
    await expect(wizard.getByRole('button', { name: '试聊' })).toBeVisible()
  },
)
