/**
 * 数字员工 E2E · §46 模型压缩的「静默 vs 可见」口径（TC-251 / TC-252）
 *
 * 这两条的可判据是**代码路径自身**：
 *   · 模型自动压缩 → 后端只写 info 日志、前端一律不渲染（单聊按 `origin !== 'manual'` 过滤，
 *     群聊遇到 `kind === 'compacted'` 的历史行直接 return null）；
 *   · 轮外手动 `/compact` → 单聊画分隔线，主程序投影按 `sourceCommandId` 判成 manual 再画。
 * 所以用「源码片段 + 库内实况」双断言，不需要真跑一次模型压缩。
 * 253～256（异常行内块 / 链路日志）需要真实限流、停止、截断等终态 → 留 fixme。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { queryDb } from './support/dasep'

const REPO_ROOT = join(__dirname, '..')

const F_ASSEMBLY = join(REPO_ROOT, 'dasep-modules', 'dasep-employee', 'backend', 'src', 'employee-assembly.ts')
const F_DM_MESSAGES = join(REPO_ROOT, 'dasep-modules', 'dasep-employee', 'frontend', 'workspaces', 'employees', 'EmployeeChatMessages.tsx')
const F_TEAM_CHAT = join(
  REPO_ROOT,
  'dasep-modules',
  'dasep-employee',
  'frontend',
  'workspaces',
  'employees',
  'team-chat',
  'TeamChat.tsx',
)
const F_PROJECTION = join(
  REPO_ROOT,
  'dasep-component',
  'src',
  'chat-view',
  'components',
  'chat',
  'projection',
  'chatProjection.ts',
)

const read = (p: string): string => readFileSync(p, 'utf8')

test('TC-251 模型自动压缩完全静默：群里不写 compacted 状态行 / 单聊不画分隔线（只留日志）', async () => {
  // ① 后端：compact-checkpoint 分支只落 info 日志，不产生任何对话消息
  const assembly = read(F_ASSEMBLY)
  const branchStart = assembly.indexOf("source?.kind === 'compact-checkpoint'")
  expect(branchStart, '后端找不到 compact-checkpoint 分支').toBeGreaterThan(-1)
  const branch = assembly.slice(branchStart, branchStart + 900)
  expect(branch, '自动压缩分支没有留 info 日志（历史变短时无法排查）').toMatch(/上下文自动压缩完成（静默，不产生对话消息）/)
  for (const writer of ['appendChat', 'chatStore', 'insertChatMessage', 'addSystemStatus', 'say(']) {
    expect(branch, `自动压缩分支里出现了写对话的动作 ${writer}（静默口径被破坏）`).not.toContain(writer)
  }

  // ② 单聊：只放行 origin === 'manual' 的数据画分隔线（auto / 无 origin 一律不画）
  const dm = read(F_DM_MESSAGES)
  expect(dm, '单聊没有按 origin 过滤压缩分隔线').toMatch(/compactions\.filter\(\(c\) => c\.origin === 'manual'\)/)

  // ③ 群聊：历史里遗留的 compacted 状态行前端直接不渲染
  const team = read(F_TEAM_CHAT)
  expect(team, '群聊没有拦掉 compacted 状态行').toMatch(/agentStatus\.kind === 'compacted'\)?\s*return null/)

  // ④ 库内实况：当前聊天记录里不存在 compacted 状态行（历史遗留也已被前端拦掉）
  const rows = queryDb<{ n: number }>(
    `SELECT COUNT(*) AS n FROM dasep_chat_message WHERE content LIKE '%"kind":"compacted"%'`,
  )
  expect(Number(rows[0]?.n ?? 0), '聊天记录里出现了 compacted 状态行（自动压缩不再静默）').toBe(0)

  test.info().annotations.push({
    type: 'known-gap',
    description:
      '「压缩后继续对话、上下文确实变短、不报超长」需要真实触发一次压缩（长对话 + 低阈值），无模型跑不了；本条覆盖静默口径的四条代码/库判据。',
  })
})

test('TC-252 手动 /compact 仍可见：单聊画分隔线，主程序按 sourceCommandId 判 manual', async () => {
  const dm = read(F_DM_MESSAGES)
  // 单聊只有 manual 画线 —— 这正是「手动可见、自动不可见」的分流点
  expect(dm, '单聊没有按 manual 放行分隔线（手动压缩也看不见了）').toMatch(/c\.origin === 'manual'/)

  const proj = read(F_PROJECTION)
  // 主程序投影：带 sourceCommandId → manual；否则按 compaction/start 的轮号判 auto
  expect(proj, '投影没按 sourceCommandId 判 manual').toMatch(/hasCommandId\s*\?\s*"manual"/)
  // auto 压缩进执行块节点（不落时间线分隔线），manual 才进时间线
  expect(proj, 'auto 压缩没有被投成执行块节点（会在时间线冒出分隔线）').toMatch(/if \(origin === "auto" && current !== null\)/)
  expect(proj, '时间线分流没有写明「auto 一律跳过」').toMatch(/auto\s*→\s*已在对应轮的 nodes 里投成 compaction 节点/)

  // 无 origin 的旧数据：单聊过滤条件只认字符串 'manual'，undefined 天然不画（不会误画成手动）
  expect(dm, '过滤条件被放宽成「非 auto 即画」的话，旧数据会被误画').not.toMatch(/origin !== 'auto'/)
})

test.fixme('TC-253 单聊异常 / 中断统一为绑定轮次的行内块（五种终态）', async () => {
  // 五种输入分别是：限流重试耗尽 / 点停止 / 能力受限硬停 / 未收到回复可重试 / 加载失败。
  // 前四种都要让 DSH 真跑一轮并落到对应终态（rate-limit 要真 429、硬停要能力受限），
  // 无模型时连轮次都起不来，无法构造。等 E2E_WITH_MODEL 或注入式故障。
})

test.fixme('TC-254 群聊终态行内块 + 三类补强回执（投喂失败 / 回写异常 / 叫停失败）', async () => {
  // 需要 agent 轮次真返回 error、真被 max-tokens 截断、真产生 Lead 投喂失败与回写异常；
  // 无模型时这些终态产生不出来，只能验渲染分支（已有源码断言在 TC-251 附近，属不同判据）。
})

test.fixme('TC-255 主程序任务对话链路日志可查（turn-start/end、compaction-*、outcome 字段）', async () => {
  // 需要在主程序 Chat.tsx 里真跑一轮并触发压缩 / 停止 / 报错，再按 op 检索 app.log；
  // 纯 API 侧没有「主程序任务对话」的投喂出口（那是壳内 UI 链路）。等 E2E_WITH_MODEL。
})

test.fixme('TC-256 数字员工后端异常落地日志（装配失败 / 摘要兜底 / 轮询失败 / 叫停失败 / L1 解析失败）', async () => {
  // 五种异常都需要主动注入失败（停用会话让 sendChat 抛、塞畸形 L1 响应、断模型连接），
  // 「日志里有 logCatch 的 stack + 上下文」这一判据本身是可验的，但前置造不出来。等故障注入方案。
})
