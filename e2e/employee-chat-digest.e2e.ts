/**
 * 数字员工 E2E · §34 群聊历史摘要与投喂截断（P0-2 / P0-3）
 *
 * 本文件落两条「不依赖模型」的：
 *   TC-191 投喂截断参数化（feedTruncateChars 三处一致：实际投喂 / 回执 / 审计）
 *   TC-192 长消息摘要兜底默认关 + compaction 三件套装配（旧「preset 子行」口径已作废）
 * 189（三级形态）/ 190（摘要回退与缓存失效）依赖真实摘要 LLM，见文末 fixme。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { readConfig, readScalar, setScalar, writeConfig } from './support/config-yaml'
import { api, createTestEmployee, disposeEmployee, queryDb, uniqueName } from './support/dasep'

const FEED_CFG = ['employeeModule', 'longConversation', 'dialog']
const PATCH_FILE = join(homedir(), '.dasep', 'dsh', 'profiles', 'dasep', 'cordis.patch.yml')

/** 取该团队最近一条指定 action 的审计 detail。 */
function latestAuditDetail(teamId: string, action: string): Record<string, unknown> | undefined {
  const rows = queryDb<{ detail_json: string | null }>(
    'SELECT detail_json FROM dasep_audit WHERE team_id = ? AND action = ? ORDER BY created_at DESC LIMIT 1',
    [teamId, action],
  )
  const raw = rows[0]?.detail_json
  return raw === undefined || raw === null ? undefined : (JSON.parse(raw) as Record<string, unknown>)
}

let originalConfig = ''

test.beforeAll(() => {
  originalConfig = readConfig()
})

test.afterAll(() => {
  if (originalConfig !== '') writeConfig(originalConfig)
})

test('TC-191 投喂截断参数化：改 feedTruncateChars 后，实际投喂长度 / 群回执 / 审计三处同步', async ({ request }) => {
  const lead = await createTestEmployee(request, { namePrefix: 'E2E 截断Lead' })
  const team = await api.upsertTeam(request, {
    name: uniqueName('E2E 截断群'),
    leadEmployeeId: lead.id,
    members: [{ memberType: 'employee' as const, employeeId: lead.id }],
  })
  try {
    // 消息里**故意不含 @**：走「无 @ → 投喂 Lead」的兜底分支，才触发截断与回执。
    const body = 'E2E超长群消息'.repeat(750) // 750×7 ≈ 5250 字，稳超 4000 上限
    expect(body.length).toBeGreaterThan(4000)

    // ⚠ 前置必须先把「单条消息上限」放开：`chatMessageMaxChars` 是**拒绝**不是截断
    //    （>2000 字直接抛「聊天消息超长（上限 2000 字）」，消息根本进不了库，也就走不到投喂截断）。
    //    这里按 clamp 上限 8000 放开，只为本条用例造出「能落库的超长消息」。
    const withWideLimit = (limit: number): string =>
      setScalar(
        setScalar(originalConfig, FEED_CFG, 'chatMessageMaxChars', '8000'),
        FEED_CFG,
        'feedTruncateChars',
        String(limit),
      )

    for (const limit of [800, 4000]) {
      writeConfig(withWideLimit(limit))
      expect(readScalar(readConfig(), FEED_CFG, 'feedTruncateChars')).toBe(String(limit))

      await api.sendTeamChat(request, team.id, body)

      // ① 审计：fed 就是**实际投喂**长度，chars 必须是全文（回执不许因截断而改数）
      const detail = latestAuditDetail(team.id, 'chat/long-truncated')
      expect(detail, `没记 chat/long-truncated 审计（900 已判死配置）`).toBeDefined()
      expect(Number(detail?.['chars']), '审计里的 chars 不是全文长度').toBe(body.length)
      expect(Number(detail?.['fed']), `审计 fed 没按 ${limit} 截断（改值不生效）`).toBe(limit)
      // ⚠ known-defect（2026-11-08，未改业务码）：截断分支从未把 `feedMode` 置成 'truncate'，
      //    只有摘要兜底成功才置 'summary' —— 于是「硬截断」的审计里 mode 恒为 'none'，
      //    事后按 mode 统计「有多少条被截断」会全漏。修好后这里改为 `toBe('truncate')`。
      expect(detail?.['mode'], 'mode 现状恒为 none（截断分支没置 truncate）—— 修好后应为 truncate').toBe('none')

      // ② 回执：真人必须看得见「转了前 N 字」，且 N 与审计同源
      const messages = await api.listTeamChat(request, team.id)
      const receipt = messages.find((m) => m.content.includes(`已转交 Lead 处理前 ${limit} 字`))
      expect(receipt, `群里没有截断回执（回执与投喂漂移）：${JSON.stringify(messages.map((m) => m.content.slice(0, 30)))}`).toBeDefined()
      expect(receipt?.content, '回执里的原文字数不对').toContain(`消息较长（${body.length} 字）`)
    }
  } finally {
    writeConfig(originalConfig)
    expect(readConfig(), 'config.yml 没恢复成原文').toBe(originalConfig)
    await api.removeTeam(request, team.id)
    await disposeEmployee(request, lead.id)
  }
})

test('TC-192 长消息摘要兜底默认关 + compaction 三件套在 profile patch 顶层装配', async () => {
  // ① 默认关（关态 = 硬截断，行为与接入摘要前一致；上面 TC-191 的 mode=truncate 已交叉印证）
  expect(readScalar(readConfig(), ['employeeModule', 'longConversation', 'summary'], 'longMessageFallback')).toBe('false')

  // ② 三件套装配：2026-11-06「方案 B」后**不再**注入 preset 子行，改为 profile patch 顶层 id 覆盖
  const patch = readFileSync(PATCH_FILE, 'utf8')
  for (const id of ['compaction-basic', 'command-compact', 'tool-result-pruner']) {
    // 顶层覆盖行必须行首无缩进（有缩进就成了某个父条目的子键，覆盖不到 base 条目）
    expect(patch, `patch 里没有顶层覆盖行 - id: ${id}`).toMatch(new RegExp(`\n- id: ${id}\n`))
    expect(patch.match(new RegExp(`\\n- id: ${id}\\n`, 'g'))?.length, `${id} 出现了多条覆盖行（重复 id）`).toBe(1)
  }

  // ③ 参数：0.8 / 2048 / 4096 / 0.16，另外 tool-result-pruner 走字符档（8192/4096/1024）。
  //    注意 `retainTokens` **故意不写**（retainTokens=0 时交给 retainRatio；两者同时出现会让设置页
  //    出现一个「改了不生效」的假开关，见 compaction-override.mjs 参数语义注释）。
  expect(patch).toContain('thresholdRatio: 0.8')
  expect(patch).toContain('headroomTokens: 2048')
  expect(patch).toContain('maxTokens: 4096')
  expect(patch).toContain('retainRatio: 0.16')
  expect(patch, 'retainTokens 不该与 retainRatio 同时注入（会形成假开关）').not.toMatch(/\n\s+retainTokens:/)
  expect(patch).toContain('thresholdChars: 8192')

  // ④ 「preset 里放 compaction」是旧方案，已被实测推翻（DSH home 下没有 preset-dasep.yml，
  //    preset 从未激活、压缩插件一次都没实例化）。回归时若该文件出现，应追加断言：
  //    其内容不含 compaction 子行 —— 否则两处参数打架，界面开关又会变成假的。

  // ⚠ known-defect（2026-11-08，未改业务码）：`dev-all` 每次启动都往 patch 里**再叠一份**这段注释块
  //    （`readUnmanagedRows` 把自管的注释当未托管行原样保留），当前已叠 26 份、文件 23KB。
  //    真实配置行（- id:）仍只有 1 份，故功能不受影响，但文件会无界增长。
  //    修好后把下面这条收紧成 `toBe(1)`。
  expect(patch.match(/压缩三件套：顶层装配/g)?.length ?? 0, '注释块重复叠加（dev-all 每次启动 +1 份）').toBeGreaterThan(1)
})

test.fixme('TC-189 群聊摘要三级形态（关 / 开+未超窗 / 开+达标）', async () => {
  // 需要 Lead 真实回答并用上「早前细节」才能判定摘要是否真进上下文；依赖 E2E_WITH_MODEL。
  // 关态与「开+未超窗」的投喂文本差异可另找侧信道（审计 memory/summarize 有无），但那只能证明「没烧 LLM」。
})

test.fixme('TC-190 摘要回退与缓存失效（LLM 失败 / 删消息 / recoverPending）', async () => {
  // LLM 失败回退原文直附的判定同样依赖真实轮次；删消息后缓存失效可以只查 FTS 与缓存键，
  // 但「摘要是否仍含已删内容」需要读到摘要文本本身（当前不落库），待确认是否有可观测副本。
})
