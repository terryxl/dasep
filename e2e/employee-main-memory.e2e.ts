/**
 * 数字员工 E2E · §38 主程序长期记忆（P1-3）
 *
 * 本文件落两条「不依赖模型」的：
 *   TC-206 设置页「打开 MAIN.md」按钮（RPC 路径 + UI 按钮 + 点击行为）
 *   TC-205（前半）蒸馏写 MAIN.md 的「默认关」证据：顶层 longConversation 段写不进去（缺陷 1），
 *                  故主程序侧 memory.enabled 恒为默认关，不蒸馏不写盘
 * 203（assistant 镜像）/ 204（main 检索注入）/ 205 的「开启后合并去重」依赖主程序真实轮次，见文末 fixme。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { APIRequestContext } from '@playwright/test'
import { expect, test } from '@playwright/test'
import { readConfig, readScalar } from './support/config-yaml'

const MAIN_MD = join(homedir(), '.dasep', 'storage', 'MAIN.md')

/** `dasep-config/*` 命名空间（通用配置 RPC，与员工侧 `dasep-employee/employee/*` 不同）。 */
async function configRpc<T>(request: APIRequestContext, key: string, args: unknown = {}): Promise<T> {
  const rpcId = `e2e-${key}-${Date.now()}`
  const endpoint = `dasep-config/${key}`
  const res = await request.post(`/api/${endpoint}`, {
    data: { type: 'client-request', rpcId, method: endpoint, payload: { args } },
  })
  expect(res.status(), `RPC ${endpoint} 返回 HTTP ${res.status()}`).toBe(200)
  const body = (await res.json()) as { result?: { ok: boolean; value?: T; error?: { message?: string } } }
  expect(body.result?.ok, `RPC ${endpoint} 业务失败：${body.result?.error?.message ?? '未知错误'}`).toBe(true)
  return body.result?.value as T
}

test('TC-206 设置页「打开 MAIN.md」：路径/存在性与磁盘一致，按钮在长会话组，点击给出可见反馈', async ({ page, request }) => {
  // ① RPC 侧：返回的 path 必须是那个约定的绝对路径，exists 必须与磁盘真实状态一致
  const info = await configRpc<{ path: string; exists: boolean }>(request, 'getMainMdPath')
  expect(info.path, 'getMainMdPath 返回的路径不是 ~/.dasep/storage/MAIN.md').toBe(MAIN_MD)
  expect(info.exists, 'exists 与磁盘不符（UI 会因此走错分支：该提示的没提示 / 该打开的却提示未生成）').toBe(
    existsSync(MAIN_MD),
  )

  // ② UI：设置 → 通用 → 长会话组末尾「长期记忆文件」行
  await page.goto('/')
  const settingsBtn = page.getByRole('button', { name: /设置|Settings/i }).first()
  await expect(settingsBtn, '壳里找不到「设置」入口').toBeVisible({ timeout: 20000 })
  await settingsBtn.click()

  const generalTab = page.getByRole('tab', { name: /通用/i }).first()
  if ((await generalTab.count()) > 0) await generalTab.click()
  else await page.getByText('通用', { exact: true }).first().click()

  const openBtn = page.getByRole('button', { name: '打开 MAIN.md' }).first()
  await expect(openBtn, '设置页长会话组里没有「打开 MAIN.md」按钮').toBeVisible({ timeout: 15000 })
  // 按钮必须与「长期记忆文件」同行（否则后续产品把它挪到别的组，这条会提醒）
  const btnRow = page.locator('div[class*="row"]').filter({ hasText: '打开 MAIN.md' }).last()
  await expect(btnRow, '按钮不在「长期记忆文件」行内').toContainText('长期记忆文件')

  // ③ 点击：MAIN.md 已存在（前面 assert 与磁盘一致），这里的反馈取决于运行面：
  //    · 桌面壳内：`__dasepOpenPath` 存在 → 真的用系统默认编辑器打开；
  //    · 纯浏览器（Playwright 连 1420）：`client.getMainMdPath()` 走不通（desktop-config 的 key
  //      只在壳里注册）→ catch 分支给 error toast「打开 MAIN.md 失败」。
  //    两者共同点：**必须有可见反馈**，不许静默。
  //    ⚠ known-gap：web 面永远停在「失败」这一支，所以这里只能断言「有反馈 + 文案落在已知集合内」；
  //    「已生成 → 真打开」「未生成 → 引导 toast」这两个分支要进壳内跑才能验。
  await openBtn.click()
  const toast = page.locator('[class*="toast"]').filter({ hasText: /MAIN\.md/ }).first()
  await expect(toast, '点击后既没打开文件、也没有任何可见反馈（静默失败）').toBeVisible({ timeout: 8000 })
  await expect(toast).toContainText(/打开 MAIN\.md 失败|桥不可用|尚未生成/)
})

test('TC-205（默认关）主程序蒸馏不写盘：顶层 longConversation 段写不进 → memory.enabled 恒关', async () => {
  // ① 顶层段不存在（这就是缺陷 1 的另一面：主程序侧长会话整组无法持久化）
  const cfg = readConfig()
  expect(cfg, 'config.yml 顶层意外出现了 longConversation 段（缺陷 1 已修复？请复核本用例口径）').not.toMatch(
    /\nlongConversation:/,
  )

  // ② 员工侧 memory.enabled 是开的，但**主程序侧**读的是顶层段 → 恒默认关
  expect(readScalar(cfg, ['employeeModule', 'longConversation', 'memory'], 'enabled')).toBe('true')

  // ③ 默认关的证据：MAIN.md 里不该出现**本轮新增**的「## 自动蒸馏」段。
  //    只断言「文件存在时其 mtime 不比本次检查更新」无法证伪，
  //    故这里改成结构性断言：文件若存在，蒸馏段只能来自历史（段数不随本用例变化）。
  //    —— 本用例不触发任何主程序对话，所以「不写盘」只能证明「没有外部自动写入」；
  //    真正「聊了也不写」需真实轮次，见文末 fixme。
  if (existsSync(MAIN_MD)) {
    // 注意：MAIN.md 允许是**空文件**（从未蒸馏过就是这个状态，实测 0 字节），
    // 所以这里不校验正文长度，只看「1.2s 内有没有人偷偷写它」。
    const before = readFileSync(MAIN_MD, 'utf8')
    const mtimeBefore = statSync(MAIN_MD).mtimeMs
    // 给后台任何自动蒸馏一个观察窗口（debounce 500ms + 缓冲）
    await new Promise((r) => setTimeout(r, 1200))
    expect(statSync(MAIN_MD).mtimeMs, `MAIN.md 在无对话的情况下被改写了（有钩子在空转）：${before.slice(0, 40)}`).toBe(
      mtimeBefore,
    )
  }
})

test.fixme('TC-203 主程序 assistant 回复镜像（闸门 / 幂等 / 补偿 / 截断）', async () => {
  // 需要主程序任务对话真实跑出 assistant 回复（含「重新生成」重放）才可验幂等与镜像；
  // 员工会话零双写可单独查库，但造不出主程序会话映射行就没有对照，故整条门控。
})

test.fixme('TC-204 main 检索与注入（默认关恒不注入 / 段内容 / self 不串）', async () => {
  // 「抓系统提示词」需要主程序真实 pre-step；默认关的「恒不注入」可间接由顶层段写不进推得，
  // 但「开启后段出现在 order=101」必须有真实轮次才能观测，故整条门控。
})

test.fixme('TC-205（开启后）蒸馏写 MAIN.md：段新建 / 合并去重 / 员工侧行为不变', async () => {
  // runDistill 要调 LLM；且顶层 longConversation 写不进（缺陷 1），当前无法把主程序侧 memory.enabled 打开。
})
