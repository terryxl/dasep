/**
 * 数字员工 ·「一句话建团队」端到端回归（2026-11-09 新增）
 *
 * 覆盖的能力：
 *   - 内置技能 `dasep-employee-team-builder` 落库 + 绑定到内置管家（TC-TB-01）
 *   - 管家单聊输入一句话 → 草案确认卡 → **点「确认创建」才写库** → 员工/技能/权限/人设/
 *     团队/Lead/成员/群聊全部落地且可用（TC-TB-02，主用例）
 *   - 非法草案服务端硬拒且零落库（TC-TB-03）
 *   - 建团队能力提示只出现在管家窗口的 placeholder（TC-TB-04，本次改动直接回归）
 *   - 生成器与提示词里没有写死的行业/岗位（TC-TB-05，守护「通用、适用各行各业」）
 *
 * ── 为什么不直接跑真实模型生成草案 ──────────────────────────────────────────
 * `employee/teamDraft` 要调 LLM（最坏两轮、每轮 4096/8192 token），本机模型未配置时
 * 会明确报「没有可用模型」。主用例用 `page.route` 把**预览这一步**替换成固定剧本草案，
 * 被测对象换成「确认卡 → 单事务落库 → 群聊可用」这条真实链路：
 *   - 预览 RPC 的入参（用户原文）与出参形状仍按真实契约走；
 *   - `teamProvision` 完全不拦，真实打 DSH、真实写 SQLite；
 *   - 断言全部读库 / 读 RPC，不用 mock 数据自证。
 * 模型生成质量另由 `TC-TB-06`（`E2E_WITH_MODEL=1` 门控）覆盖。
 *
 * ── 环境 ────────────────────────────────────────────────────────────────────
 * `pnpm dev:all` 就绪后：`pnpm exec playwright test e2e/employee-team-builder.e2e.ts`
 * 本沙箱配方：`export CODEBUDDY_SAFE_DELETE_ENABLED=0` +
 *   `node node_modules/@playwright/test/cli.js test e2e/employee-team-builder.e2e.ts --reporter=list`
 * DSH 不热加载模块 backend dist：改过后端代码要先重启 `pnpm dev:all`。
 *
 * ── 数据副作用 ──────────────────────────────────────────────────────────────
 * 所有名字带一次性 token；每条写库用例在 `finally` 里先删群（级联清成员/消息）再停用+删员工。
 * 内置管家、技能种子、其它既有数据一律不动 —— 员工名有「删除后不复用」的永久登记。
 */
import { test, expect, type Page } from '@playwright/test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  api,
  chatComposer,
  createTestEmployee,
  displayName,
  disposeEmployee,
  openEmployeeWorkspace,
  queryDb,
  rpc,
  rpcExpectFail,
  teamComposer,
  teamRow,
  WITH_MODEL,
  type EmployeeWire,
} from './support/dasep'

const TEAM_BUILDER_SKILL = 'dasep-employee-team-builder'
const LEAD_PLACEHOLDER = /我可以帮你创建员工与团队/
const NORMAL_PLACEHOLDER = '给员工派活儿…（可把文件拖到这里，或点右侧回形针上传）'
/** 触发建团队意图：≥8 字 + 对象词「团队」+ 动作词「创建」（见 domain/intent.ts）。 */
const ASK = '我们做设备巡检，平时要排计划、写报告、归档照片，帮我创建一个团队'

interface DraftEmployeeWire {
  key: string
  name: string
  role: string
  persona: string
  capabilities: string[]
  skills: string[]
  tags: string[]
  sandboxMode: string
}

interface DraftWire {
  teamName: string
  business: string
  employees: DraftEmployeeWire[]
  quota?: Record<string, number>
}

interface ProvisionResultWire {
  teamId: string
  teamName: string
  leadEmployeeId: string
  employees: Array<{ key: string; id: string; name: string; skills: string[]; capabilities: string[] }>
  memberCount: number
}

/** 8 位一次性 token，名字总长 ≤24（validate 上限 40、provision 截断 24，都留足余量）。 */
function token(): string {
  return Math.random().toString(36).slice(2, 10)
}

/** 固定剧本草案：2 名业务员工，能力/技能都取当前库里真实在册的名字。 */
function makeDraft(t: string, installedSkill: string): DraftWire {
  return {
    teamName: `E2E建团队-${t}`,
    business: `设备巡检业务：排计划、写报告、归档照片。${t}`,
    employees: [
      {
        key: 'plan',
        name: `E2E排期-${t}`,
        role: '排设备巡检计划',
        persona: '你负责排设备巡检计划，按周输出排期表。',
        capabilities: ['read', 'grep'],
        skills: [installedSkill],
        tags: ['e2e', '巡检'],
        sandboxMode: 'read-only',
      },
      {
        key: 'report',
        name: `E2E报告-${t}`,
        role: '写巡检报告',
        persona: '你负责汇总巡检结果并写报告。',
        capabilities: ['read'],
        skills: [],
        tags: ['e2e'],
        sandboxMode: 'workspace-write',
      },
    ],
    quota: { maxTasks: 3 },
  }
}

/**
 * 内置管家（kind=lead & is_builtin=1）；不存在直接判红，别拿普通员工凑数。
 *
 * 只读业务库、不调 RPC：用例只需要 id / name / nickname，少一次 HTTP 就少一个
 * dev server 抖动面（Vite 1420 偶发重启时整文件回归会挂在无关的 get 请求上）。
 */
function leadEmployee(): { id: string; name: string; nickname: string | null } {
  const rows = queryDb<{ id: string; name: string; nickname: string | null }>(
    "SELECT id, name, nickname FROM dasep_employee WHERE is_builtin = 1 AND kind = 'lead' LIMIT 1",
  )
  expect(rows.length, '库里没有内置管家，团队无法指定 Lead').toBe(1)
  return rows[0]
}

/** 取一个已安装且启用的普通技能名（排除建团队技能本身），交给草案绑定。 */
function installedSkill(): string {
  const rows = queryDb<{ name: string }>(
    'SELECT name FROM dasep_skill WHERE enabled = 1 AND name <> ? ORDER BY name LIMIT 1',
    [TEAM_BUILDER_SKILL],
  )
  expect(rows.length, '库里没有已启用的技能，无法验证技能绑定').toBeGreaterThan(0)
  return rows[0].name
}

/**
 * 打开指定员工的单聊（精确版）。
 *
 * 不能复用 `support/dasep.ts#openEmployeeChat` 的 `filter({hasText: display}).first()`：
 * 群聊行的第二行副标题恰好就是 Lead 的名字「管家」，左栏又常年堆着几十个 E2E 群，
 * 子串匹配会先命中群聊行 → 点进去是群聊窗口（首跑 TC-TB-02/04 就这么挂的）。
 * 员工行的名字 span 带 `title=展示名`，群聊行的名字 span 没有 title —— 用它精确锁定。
 * 点中后 `openChatPanel` 会 `setSelectedTeamId(null)`，群聊窗口随之关闭。
 */
async function openEmployeeChatExact(page: Page, emp: Pick<EmployeeWire, 'name' | 'nickname'>): Promise<void> {
  const display = displayName(emp)
  const nameSpan = page.locator(`span[class*="empName"][title="${display}"]`).first()
  await expect(nameSpan, `左栏找不到员工行「${display}」`).toBeVisible()
  await nameSpan.click()
  await expect(
    page.locator('[class*="chatHead"]').filter({ hasText: display }).first(),
    `没有打开「${display}」的单聊`,
  ).toBeVisible()
}

// ═══════════════════════════════════════════════════════════════════════════════
// TC-TB-01 内置技能落地
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-TB-01 建团队技能已内置并绑定到管家', async ({ request }) => {
  const skills = queryDb<{ name: string; enabled: number }>(
    'SELECT name, enabled FROM dasep_skill WHERE name = ?',
    [TEAM_BUILDER_SKILL],
  )
  expect(skills, 'DB 里没有建团队技能记录（/ 菜单与员工技能绑定会看不到）').toHaveLength(1)
  expect(skills[0].enabled, '内置技能未启用').toBe(1)

  const lead = leadEmployee()
  const binds = queryDb<{ skill_id: string }>(
    'SELECT skill_id FROM dasep_employee_skill WHERE employee_id = ? AND skill_id = ?',
    [lead.id, TEAM_BUILDER_SKILL],
  )
  expect(binds, '内置管家没有绑定建团队技能（装配后技能段会是空的）').toHaveLength(1)
})

// ═══════════════════════════════════════════════════════════════════════════════
// TC-TB-02 主链路：一句话 → 确认卡 → 真落库 → 群聊可用
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-TB-02 确认创建后一次性建好员工、技能权限、团队群与 Lead', async ({ page, request }) => {
  test.setTimeout(150_000)
  const t = token()
  const skill = installedSkill()
  const draft = makeDraft(t, skill)
  const lead = leadEmployee()

  let teamId: string | null = null
  const createdEmployeeIds: string[] = []

  // 只拦「预览草案」这一步：把依赖 LLM 的生成换成固定剧本，其余全走真实链路。
  // 响应信封必须带原样 rpcId 与 type='server-response'（createDshRpc#parseResponse 硬校验）。
  await page.route('**/api/dasep-employee/employee/teamDraft', async (route) => {
    const body = route.request().postDataJSON() as { rpcId?: string }
    await route.fulfill({
      json: {
        type: 'server-response',
        rpcId: body.rpcId ?? '',
        result: { ok: true, value: draft },
      },
    })
  })

  try {
    await openEmployeeWorkspace(page)
    await openEmployeeChatExact(page, lead)

    // ① 管家窗口的 placeholder 带建团队能力提示（本次改动的 UI 侧判据）
    await expect(page.getByPlaceholder(LEAD_PLACEHOLDER), '管家输入框没显示建团队提示').toBeVisible()

    // ② 输入一句话 → 本地意图拦截 → 确认卡
    //    ⚠️ chatOpen 是异步的：sendDisabled = chatSession===null || !hasPayload，
    //    抢在会话就绪前按 Enter 会被静默吞掉（TC-133 踩过）。先填文本、等发送钮 enabled。
    await chatComposer(page).fill(ASK)
    await expect(page.getByRole('button', { name: '发送' }), '管家单聊迟迟没就绪').toBeEnabled({
      timeout: 30_000,
    })
    await chatComposer(page).press('Enter')

    const card = page.getByTestId('team-draft-card')
    await expect(card, '没有出现草案确认卡').toBeVisible({ timeout: 30_000 })
    await expect(card).toContainText('拟创建 2 名数字员工')
    await expect(card).toContainText('内置管家会自动进群并担任协调者')

    // ③ 关键安全边界：卡片只是渲染，此时一个字都还没写库
    const teamsBefore = queryDb<{ n: number }>(
      'SELECT COUNT(*) AS n FROM dasep_team WHERE name = ? OR name LIKE ?',
      [draft.teamName, `${draft.teamName}%`],
    )
    expect(teamsBefore[0]?.n ?? 0, '确认卡还没点，团队就已经落库了').toBe(0)
    const empsBefore = queryDb<{ n: number }>(
      'SELECT COUNT(*) AS n FROM dasep_employee WHERE name IN (?, ?)',
      [draft.employees[0].name, draft.employees[1].name],
    )
    expect(empsBefore[0]?.n ?? 0, '确认卡还没点，员工就已经落库了').toBe(0)

    // ④ 点「确认创建」= 唯一写库入口
    await page.getByTestId('team-draft-confirm').click()
    await expect(card, '确认创建没成功（卡片未关闭，看卡片里的错误文案）').toHaveCount(0, {
      timeout: 40_000,
    })
    await expect(page.getByText(/已创建/).first(), '没有显示创建成功回执').toBeVisible({ timeout: 20_000 })

    // ⑤ 团队 / 成员 / Lead / 配额 / 工作空间
    const teamRows = queryDb<{ id: string; name: string; lead_employee_id: string }>(
      'SELECT id, name, lead_employee_id FROM dasep_team WHERE name = ? OR name LIKE ? LIMIT 1',
      [draft.teamName, `${draft.teamName}%`],
    )
    expect(teamRows, '确认后没有建出团队').toHaveLength(1)
    teamId = teamRows[0].id
    expect(teamRows[0].lead_employee_id, '团队 Lead 不是内置管家').toBe(lead.id)

    const team = await api.getTeam(request, teamId)
    expect(team.name, '团队名被意外改写').toBe(draft.teamName)
    expect(team.leadEmployeeId).toBe(lead.id)
    expect(team.workspacePath, '团队工作空间没落地').toBeTruthy()
    expect(team.quota?.maxTasks, '配额没随草案落库').toBe(3)

    const memberIds = team.members
      .filter((m) => m.memberType === 'employee')
      .map((m) => m.employeeId ?? '')
    expect(memberIds.length, '成员数应为 2 名业务员工 + 1 名内置管家').toBe(3)
    expect(memberIds, '内置管家没有被拉进群').toContain(lead.id)

    const newIds = memberIds.filter((id) => id !== lead.id)
    expect(newIds.length).toBe(2)
    createdEmployeeIds.push(...newIds)

    // ⑥ 每个员工：人设 / 角色 / 权限档 / 技能 / 能力白名单逐项落库
    for (const id of newIds) {
      const rows = queryDb<{
        name: string; role: string; persona: string; sandbox_mode: string
        kind: string; is_builtin: number
      }>(
        'SELECT name, role, persona, sandbox_mode, kind, is_builtin FROM dasep_employee WHERE id = ?',
        [id],
      )
      expect(rows, `员工 ${id} 没落库`).toHaveLength(1)
      const row = rows[0]
      const want = draft.employees.find((e) => e.name === row.name)
      expect(want, `落库员工名 ${row.name} 不在草案里`).toBeTruthy()
      expect(row.role, '角色描述没落库').toBe(want!.role)
      expect(row.persona, '人设提示词没落库').toBe(want!.persona)
      expect(row.sandbox_mode, '权限档没落库').toBe(want!.sandboxMode)
      expect(row.kind, '业务员工应为 worker').toBe('worker')
      expect(row.is_builtin, '业务员工不应被标成内置').toBe(0)

      const skillRows = queryDb<{ skill_id: string }>(
        'SELECT skill_id FROM dasep_employee_skill WHERE employee_id = ?',
        [id],
      )
      expect(skillRows.map((r) => r.skill_id), '技能绑定与草案不一致').toEqual(want!.skills)

      // dasep_employee_capability 是 WITHOUT ROWID 表，不能 ORDER BY rowid；按工具名排序后比集合。
      const capRows = queryDb<{ tool_name: string }>(
        'SELECT tool_name FROM dasep_employee_capability WHERE employee_id = ? ORDER BY tool_name',
        [id],
      )
      expect(capRows.map((r) => r.tool_name).sort(), '能力白名单与草案不一致').toEqual(
        [...want!.capabilities].sort(),
      )
    }

    // ⑦ 群聊真的可用：真人发一条消息能落 dasep_chat_message，并能从群聊窗口进去
    const marker = `群聊连通性标记 ${t}`
    const sent = await api.sendTeamChat(request, teamId, marker)
    expect(sent.id, '群聊消息没有返回 id').toBeTruthy()
    const chatRows = queryDb<{ content: string }>(
      'SELECT content FROM dasep_chat_message WHERE team_id = ? AND content = ?',
      [teamId, marker],
    )
    expect(chatRows, '群聊消息没落库（团队群聊不可用）').toHaveLength(1)

    // 左栏列表只在挂载时拉一次，重载后才能看到刚建的群
    await page.reload()
    await openEmployeeWorkspace(page)
    await teamRow(page, team.name).click()
    await expect(teamComposer(page), '新团队群聊窗口打不开').toBeVisible({ timeout: 20_000 })
    await expect(page.getByText(marker).first(), '群聊窗口里看不到刚发的消息').toBeVisible({
      timeout: 20_000,
    })
  } finally {
    if (teamId !== null) {
      try {
        await api.removeTeam(request, teamId)
      } catch {
        // 收尾失败不覆盖用例本身的断言结果
      }
    }
    for (const id of createdEmployeeIds) await disposeEmployee(request, id)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// TC-TB-03 服务端二次校验：非法草案硬拒且零落库
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-TB-03 非法草案被服务端硬拒，且不留下半成品', async ({ request }) => {
  const t = token()
  const base = makeDraft(t, installedSkill())
  const badSkill = 'not-in-permission-matrix'

  const cases: Array<{ label: string; draft: DraftWire; expectText: RegExp }> = [
    {
      label: '未在册能力',
      draft: {
        ...base,
        employees: [{ ...base.employees[0], capabilities: [badSkill] }, base.employees[1]],
      },
      expectText: /未在册/,
    },
    { label: '空团队名', draft: { ...base, teamName: '   ' }, expectText: /团队名/ },
    {
      label: '超 6 名员工',
      draft: {
        ...base,
        employees: Array.from({ length: 7 }, (_, i) => ({
          ...base.employees[0], key: `k${i}`, name: `E2E超量${i}-${t}`,
        })),
      },
      expectText: /员工数量/,
    },
    { label: '非法配额', draft: { ...base, quota: { maxTasks: -1 } }, expectText: /quota/ },
  ]

  for (const c of cases) {
    const err = await rpcExpectFail(request, 'teamProvision', { draft: c.draft })
    expect(err, `${c.label} 没被拒或错误文案不对`).toMatch(c.expectText)
  }

  // 单事务 + 前置校验的合并判据：一条都没落成
  expect(
    queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_team WHERE name LIKE ?', [`%${t}%`])[0]?.n ?? 0,
    '被拒的草案却建出了团队',
  ).toBe(0)
  expect(
    queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_employee WHERE name LIKE ?', [`%${t}%`])[0]?.n ?? 0,
    '被拒的草案却建出了员工',
  ).toBe(0)
})

// ═══════════════════════════════════════════════════════════════════════════════
// TC-TB-04 能力提示只出现在管家窗口
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-TB-04 建团队提示只在管家窗口的 placeholder 出现', async ({ page, request }) => {
  const lead = leadEmployee()

  await openEmployeeWorkspace(page)
  await openEmployeeChatExact(page, lead)
  await expect(page.getByPlaceholder(LEAD_PLACEHOLDER)).toBeVisible()
  await expect(page.getByPlaceholder(NORMAL_PLACEHOLDER), '管家窗口不该还是旧文案').toHaveCount(0)

  const emp = await createTestEmployee(request, { namePrefix: 'E2E占位文案' })
  try {
    // 左栏只在挂载时拉一次列表，新建员工要重载才出现
    await page.reload()
    await openEmployeeWorkspace(page)
    await openEmployeeChatExact(page, emp)
    await expect(page.getByPlaceholder(NORMAL_PLACEHOLDER), '普通员工窗口应保持原文案').toBeVisible()
    await expect(page.getByPlaceholder(LEAD_PLACEHOLDER), '普通员工窗口不该显示建团队提示').toHaveCount(0)
  } finally {
    await disposeEmployee(request, emp.id)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// TC-TB-05 通用性静态守护：生成器与提示词不写死行业 / 岗位
// ═══════════════════════════════════════════════════════════════════════════════

const MODULE_ROOT = resolve(process.cwd(), 'dasep-modules', 'dasep-employee')
const BANNED = [
  '奶茶', '素材采编', '图文设计', '发布运营',
  'INDUSTRY_WORDS', 'FALLBACK_TEMPLATES', 'DEFAULT_TEAM_BUILDER_KEYS',
  'role-templates', 'naming-prompt',
]

function collectSourceFiles(dir: string, exts: readonly string[]): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...collectSourceFiles(p, exts))
    else if (exts.some((e) => name.endsWith(e))) out.push(p)
  }
  return out
}

test('TC-TB-05 草案生成器与技能提示词不含写死的行业/岗位', async () => {
  const files = [
    ...collectSourceFiles(join(MODULE_ROOT, 'skills', 'team-builder'), ['.md']),
    ...collectSourceFiles(join(MODULE_ROOT, 'backend', 'src', 'domain', 'team-provision'), ['.ts']),
    join(MODULE_ROOT, 'backend', 'src', 'db', 'team-provision-store.ts'),
  ]
  expect(files.length, '没扫到提示词 / 生成器源码，检查目录是否搬家了').toBeGreaterThanOrEqual(6)

  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const word of BANNED) {
      expect(text, `${file} 里出现了写死内容「${word}」`).not.toContain(word)
    }
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// TC-TB-06 真实模型生成（门控）：验证「不同业务推出不同岗位」
// ═══════════════════════════════════════════════════════════════════════════════

test('TC-TB-06 真实模型按业务推导岗位，且不套用固定模板', async ({ request }) => {
  test.skip(!WITH_MODEL, '依赖真实 LLM：设 E2E_WITH_MODEL=1 且确认模型已配置后再跑')
  test.setTimeout(180_000)

  const draft = await rpc<DraftWire>(request, 'teamDraft', {
    business: '我们做工业设备巡检，平时要排计划、写报告、归档现场照片，帮我创建一个团队',
  })
  expect(draft.teamName, '模型没给出团队名').toBeTruthy()
  expect(draft.employees.length, '岗位数应在 1–6 之间').toBeGreaterThanOrEqual(1)
  expect(draft.employees.length).toBeLessThanOrEqual(6)
  for (const e of draft.employees) {
    expect(e.name).toBeTruthy()
    expect(e.role).toBeTruthy()
    expect(e.persona).toBeTruthy()
  }
  const flat = JSON.stringify(draft)
  for (const word of ['奶茶', '素材采编', '图文设计', '发布运营']) {
    expect(flat, `模型输出里出现了写死的行业/岗位「${word}」`).not.toContain(word)
  }
})
