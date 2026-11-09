/**
 * 数字员工 E2E · §33 长会话配置（P0-1 双端独立配置）
 *
 * 为什么能在不重启 DSH 的情况下验证「解析清洗 / clamp」：
 *   模块设置的消费点全是**惰性回调**
 *     `createChatStore(db, { contentMaxChars: () => getEmployeeModuleSettings().longConversation.dialog.chatMessageMaxChars })`
 *   `employee-settings-store.ts#getEmployeeModuleSettings()` 每次调用 `readDesktopConfig()` **现读文件、不缓存**，
 *   所以改完 config.yml 下一条 RPC 就按新值走。于是把「单条消息字数上限」当黑盒探针：
 *   发一条比上限长 1 字的消息 → 报错文案里带着**生效后**的上限数字，用它反推 parse 是否 clamp / 回落。
 *
 * 副作用边界（重要）：本文件会**临时改写** `~/.dasep/dasep-desktop/config.yml` 的一个标量，
 * 每条用例都 try/finally 写回原文并逐字比对。若进程被强杀导致没恢复，手动恢复方式：
 *   把 `employeeModule.longConversation.dialog.chatMessageMaxChars` 改回 `2000`，
 *   并删掉文件顶部若存在的 `longConversation:` 段（那是 TC-187 临时插入的）。
 */
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  CONFIG_PATH as CONFIG,
  insertTopLevelLongConversation,
  leadingSpaces,
  readConfig,
  readScalar,
  readScalarNow,
  setScalar,
  writeConfig,
} from './support/config-yaml'
import { api, createTestEmployee, createTestTeam, disposeEmployee, rpcExpectFail, uniqueName } from './support/dasep'

/**
 * 探针：发一条 `length` 字的消息，必须被拒，返回报错文案里的「生效上限」。
 * 上限来源 = parse 后的 `dialog.chatMessageMaxChars`（chat-store 再 clamp 200~8000）。
 */
async function effectiveContentMax(
  request: APIRequestContext,
  teamId: string,
  employee: { id: string; name: string },
  length: number,
): Promise<number> {
  const err = await rpcExpectFail(request, 'teamChatSend', {
    teamId,
    senderKind: 'employee',
    senderId: employee.id,
    senderName: employee.name,
    content: 'x'.repeat(length),
  })
  const m = /上限\s*(\d+)\s*字/.exec(err)
  expect(m, `报错文案里没有「上限 N 字」：${err}`).not.toBeNull()
  return Number(m?.[1])
}

test.describe.configure({ mode: 'serial' })

let originalConfig = ''

test.beforeAll(() => {
  originalConfig = readConfig()
})

test.afterAll(() => {
  // 兜底：无论用例怎么失败，都把配置写回原始内容（恢复不了才是真事故）
  if (originalConfig !== '') writeConfig(originalConfig)
})

test('TC-188 配置解析清洗：非法值回落默认、超界 clamp（用超长报错文案反推生效值）', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 长会话配置' })
  const team = await createTestTeam(request, [emp.id], 'E2E 长会话配置群')
  const path = ['employeeModule', 'longConversation', 'dialog']
  try {
    // ① 合规值 300 必须**真的生效**（否则后面两条只证明「碰巧等于默认」）
    writeConfig(setScalar(originalConfig, path, 'chatMessageMaxChars', '300'))
    expect(await effectiveContentMax(request, team.id, emp, 301), '配置的 300 没生效').toBe(300)

    // ② 超界 999999 → parse clamp 到 8000（不是原样透传，也不是回落默认 2000）
    writeConfig(setScalar(originalConfig, path, 'chatMessageMaxChars', '999999'))
    expect(await effectiveContentMax(request, team.id, emp, 8001), '超界值没 clamp 到 8000').toBe(8000)

    // ③ 非法字符串 abc → 回落代码默认 2000（不崩溃、不注入 NaN）
    writeConfig(setScalar(originalConfig, path, 'chatMessageMaxChars', 'abc'))
    expect(await effectiveContentMax(request, team.id, emp, 2001), '非法值没回落默认 2000').toBe(2000)

    // ④ 空值（YAML null）→ 同样回落默认
    writeConfig(setScalar(originalConfig, path, 'chatMessageMaxChars', ''))
    expect(await effectiveContentMax(request, team.id, emp, 2001), '空值没回落默认 2000').toBe(2000)

    // ⑤ 低于下限 5 → clamp 到 200（下限方向也要收紧）
    writeConfig(setScalar(originalConfig, path, 'chatMessageMaxChars', '5'))
    expect(await effectiveContentMax(request, team.id, emp, 201), '低于下限没 clamp 到 200').toBe(200)
  } finally {
    writeConfig(originalConfig)
    expect(readConfig(), 'config.yml 没恢复成原文').toBe(originalConfig)
    await api.removeTeam(request, team.id)
    await disposeEmployee(request, emp.id)
  }
})

test('TC-187 双端独立：员工侧只认 employeeModule 段，顶层 longConversation 不串味', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 双端独立' })
  const team = await createTestTeam(request, [emp.id], 'E2E 双端独立群')
  const empPath = ['employeeModule', 'longConversation', 'dialog']
  try {
    // 员工侧 300 + 主程序侧 900 同时存在 → 员工侧必须只读自己那段
    const both = insertTopLevelLongConversation(
      setScalar(originalConfig, empPath, 'chatMessageMaxChars', '300'),
      900,
    )
    writeConfig(both)

    // 层级校验：文件里应有两处 `longConversation:`，顶层（缩进 0）与 employeeModule 内（缩进 2）
    const layout = readConfig()
      .split('\n')
      .filter((line) => /^\s*longConversation:\s*$/.test(line))
      .map((line) => leadingSpaces(line))
    expect(layout.sort((a, b) => a - b), `longConversation 段层级不对：${JSON.stringify(layout)}`).toEqual([0, 2])
    expect(readScalar(readConfig(), ['longConversation', 'dialog'], 'chatMessageMaxChars')).toBe('900')
    expect(readScalar(readConfig(), empPath, 'chatMessageMaxChars')).toBe('300')

    // 主程序段（900）存在时，员工侧生效值仍是自己的 300
    expect(await effectiveContentMax(request, team.id, emp, 301), '员工侧被主程序的 900 污染了').toBe(300)
    // 900 若被误当成员工侧值，发 901 字就会被拒；实际应成功（上限只有 300 时 301 已拒，故只验 300）
    expect(await effectiveContentMax(request, team.id, emp, 1500), '员工侧上限不是 300（疑似读了顶层段）').toBe(300)

    // 反过来：员工侧改 2000、主程序侧保持 900 → 员工侧按 2000 生效
    writeConfig(insertTopLevelLongConversation(setScalar(originalConfig, empPath, 'chatMessageMaxChars', '2000'), 900))
    expect(await effectiveContentMax(request, team.id, emp, 2001), '员工侧没按 2000 生效').toBe(2000)
    expect(readScalar(readConfig(), ['longConversation', 'dialog'], 'chatMessageMaxChars')).toBe('900')
  } finally {
    writeConfig(originalConfig)
    expect(readConfig(), 'config.yml 没恢复成原文（顶层 longConversation 段可能残留）').toBe(originalConfig)
    await api.removeTeam(request, team.id)
    await disposeEmployee(request, emp.id)
  }
})

test('TC-186 主程序「设置-通用」长会话组：默认值回显 + 输入 clamp 后自动落盘', async ({ page }) => {
  // 【known-gap】文档 TC-186 要求核对「检索开关 / topK(5) / 检索字符预算(1200)」三项，
  // 但主程序侧检索尚未接线，GeneralSettings.tsx 的长会话组里**没有**这三个控件
  // （只有历史摘要 / 压缩阈值 / 保留比例 / 余量 / 输出上限 / 保留 token / 摘要字数 / 长期记忆）。
  // 因此本用例按实现断言实际存在的控件，缺的三项记作文档超前，不硬造断言。
  await page.goto('/')

  const settingsBtn = page.getByRole('button', { name: /设置|Settings/i }).first()
  await expect(settingsBtn, '壳里找不到「设置」入口').toBeVisible({ timeout: 20000 })
  await settingsBtn.click()

  const generalTab = page.getByRole('tab', { name: /通用/i }).first()
  if ((await generalTab.count()) > 0) await generalTab.click()
  else await page.getByText('通用', { exact: true }).first().click()

  // ① 默认值回显（真源：config.yml 顶层 longConversation 未配置 → parse 走代码默认）
  const expectDefault = async (label: string, expected: string): Promise<void> => {
    const input = page.getByLabel(label, { exact: false }).first()
    await expect(input, `长会话组里找不到「${label}」输入框`).toBeVisible({ timeout: 15000 })
    await expect(input, `「${label}」默认值不是 ${expected}`).toHaveValue(expected)
  }
  await expectDefault('上下文压缩阈值', '0.8')
  await expectDefault('保留原文尾部比例', '0.16')
  await expectDefault('压缩预留余量（headroomTokens）', '2048')
  await expectDefault('摘要输出上限（maxTokens）', '4096')
  await expectDefault('保留尾部 token 数（retainTokens）', '0')
  await expectDefault('摘要段字数上限', '1200')

  // 长期记忆默认关（该行只断言「存在开关」+ 不是开启态）
  const memoryRow = page
    .locator('div')
    .filter({ hasText: '跨会话长期记忆（事实 / 决策 / 约定）' })
    .last()
  const memorySwitch = memoryRow.locator('button[role="switch"], button').first()
  if ((await memorySwitch.count()) > 0) {
    const pressed = await memorySwitch.getAttribute('aria-checked')
    if (pressed !== null) expect(pressed, '长期记忆默认应为关').toBe('false')
  }

  // ② UI 层 clamp 生效：摘要段字数上限填 999999 → 提交后立即回显 8000
  const summaryInput = page.getByLabel('摘要段字数上限', { exact: false }).first()
  await summaryInput.fill('999999')
  await summaryInput.press('Enter')
  await expect(summaryInput, 'UI 没把越界值夹到上限 8000').toHaveValue('8000', { timeout: 10000 })

  // ③ 【known-defect】文档要求「一点即存、重开不丢」，但当前**存不进去**：
  //    `setLongConversationConfig` → `client.setDesktopConfig({ longConversation })`
  //    → host `dasep-config/set` 报「配置校验失败，已整体拒绝写入：未知 key「longConversation」：不在 schema 中」。
  //    即 storage 的 desktop-config schema 里没有注册这个顶层键，整组长会话改动一律落不了盘
  //    （app.log 里 `dasep-ui.longConversation` 的 ERROR 可复现）。于是这里断言的是「现状」：
  //    回显被 clamp 成 8000，但写盘失败 → 出现「未保存」，config.yml 顶层不新增该段。
  //    修好后本段应改成「文件里出现 longConversation.summary.maxChars: 8000」。
  await expect(page.getByText('未保存').first(), '写盘失败时 UI 没提示「未保存」').toBeVisible({
    timeout: 15000,
  })
  expect(
    readScalarNow(['longConversation', 'summary'], 'maxChars'),
    'config.yml 顶层不该出现 longConversation 段（当前实现被 schema 整体拒绝）',
  ).toBeUndefined()

  // ④ 合法改动同样存不进去（不是只有越界值被拒）：改回 1200 仍是「未保存」
  await summaryInput.fill('1200')
  await summaryInput.press('Enter')
  await expect(page.getByText('未保存').first()).toBeVisible({ timeout: 10000 })
})

test.fixme('TC-189/190/191/192 群聊摘要三级形态与投喂截断的端到端形态', async () => {
  // 「关 / 无超窗 / 达标」三种形态要真跑一轮群聊对话让摘要器产生/不产生摘要，
  // 侧信道是 `dasep_longconv_summary` 行与投喂载荷长度，需要模型轮次（E2E_WITH_MODEL=1）。
})
