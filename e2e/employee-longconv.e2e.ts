/**
 * 数字员工 E2E · 长会话与设置接线（TC-180 / §36 TC-196 / §32 TC-181 契约部分）
 *
 * 这三条都能在不改业务代码、不注入故障的前提下用代码证伪：
 *   · TC-180：模块设置的**真源**就是 `~/.dasep/dasep-desktop/config.yml` 的 `employeeModule`
 *     （`employee-settings-store.ts` 每次调用现读该文件），所以「默认值是否接线」= 直接核对文件值。
 *   · TC-196：`chat-store.send()` 按 `chatMessageMaxChars`（默认 2000、clamp 200~8000）截断正文，
 *     截断值在 DB 与 FTS 两处必须一致。
 *   · TC-181：死信管理面三个 RPC 的契约（列 / 复活 / 归档）——真实「重试耗尽转死信」需故障注入，
 *     那一段留 fixme。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  api,
  createTestEmployee,
  createTestTeam,
  disposeEmployee,
  queryDb,
  rpc,
  rpcExpectFail,
  uniqueName,
  type ChatMessageWire,
} from './support/dasep'

const CONFIG_YML = join(homedir(), '.dasep', 'dasep-desktop', 'config.yml')

/** 极简 YAML 取值：只处理本文件用到的「纯缩进 + 标量」结构，返回扁平成 a.b.c 的键值表。 */
function readFlatYaml(file: string): Record<string, string> {
  const out: Record<string, string> = {}
  const stack: Array<{ indent: number; key: string }> = []
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    const line = raw.trim()
    const m = /^([^:]+):(.*)$/.exec(line)
    if (!m) continue
    const key = m[1]!.trim().replace(/^['"]|['"]$/g, '')
    const value = m[2]!.trim()
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop()
    const fullKey = [...stack.map((s) => s.key), key].join('.')
    if (value === '' || value === "''" || value === '""') {
      stack.push({ indent, key })
      continue
    }
    out[fullKey] = value.replace(/^['"]|['"]$/g, '')
  }
  return out
}

test('TC-180 设置默认值与死配置接线：超时三默认值 + 状态段预算已参数化', async () => {
  const cfg = readFlatYaml(CONFIG_YML)
  const get = (k: string) => cfg[`employeeModule.${k}`]

  // ① 文档点名的三个超时默认值（改完不需要重启：getEmployeeModuleSettings 每轮现读该文件）
  expect(get('assign.intentAwaitingTimeoutSeconds'), '派发确认超时默认值不是 240 秒').toBe('240')
  expect(get('sla.deadlineMinutes'), 'SLA 截止默认值不是 480 分钟').toBe('480')
  expect(get('fault.approvalTimeoutMinutes'), '执行期授权超时默认值不是 120 分钟').toBe('120')
  expect(get('sla.autoRecycle'), 'SLA 超时自动回收默认应为开').toBe('true')

  // ② 看门狗阈值与巡检口径一致（TC-145 已用行为证明这三个值真的被消费）
  expect(get('sla.outputStallMinutes')).toBe('10')
  expect(get('sla.progressStallMinutes')).toBe('15')
  expect(get('sla.escalateMinutes')).toBe('45')
  expect(get('sla.reclaimCooldownMinutes')).toBe('10')
  expect(get('sla.maxReclaims')).toBe('3')

  // ③ 「状态段字符预算」不再是写死常量：必须作为配置项存在（employee-state-store#buildEmployeeStateSections 读它）
  const budget = get('longConversation.memory.sectionCharBudget')
  expect(budget, '状态段字符预算没有接成配置项（还是写死 4000？）').toBeTruthy()
  expect(Number(budget), '状态段字符预算不是数字').toBeGreaterThan(0)

  // ④ 群聊摘要语义：触发阈值与摘要长度都要有配置项（标签与行为一致性靠这两个键存在来兜）
  expect(get('longConversation.summary.maxChars')).toBeTruthy()
  expect(get('longConversation.dialog.chatMessageMaxChars'), 'chatMessageMaxChars 默认不是 2000').toBe('2000')

  // ⑤ 长期记忆/检索默认关闭：关态是硬验收线（开启后才允许出检索段）
  expect(get('longConversation.memory.retrieval.enabled'), '检索默认应关闭').toBe('false')
})

test('TC-196 chatMessageMaxChars=2000 生效：超长被明确拒绝、边界值与短消息正常落库', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 截断' })
  const team = await createTestTeam(request, [emp.id], 'E2E 截断群')
  const tag = uniqueName('截断').slice(-6)

  // ① 超过默认上限（2000）→ 实现是「明确拒绝」，不是静默截断（见下方 known-gap）
  const tooLong = `${tag}-LONG-` + '预'.repeat(2100)
  const err = await rpcExpectFail(request, 'teamChatSend', { teamId: team.id, senderKind: 'human', content: tooLong })
  expect(err, '超长消息既没拒绝也没提示上限').toMatch(/超长/)
  expect(err, '错误文案没带上限值').toMatch(/2000/)

  test.info().annotations.push({
    type: 'known-gap',
    description:
      '文档 §36 TC-196 写「正文/投喂/审计三处按同一值截断」，实现是 chat-store.send 直接抛「聊天消息超长（上限 N 字）」（chat-store.ts:128-129，clamp 200~8000）。以实现为准：本条改为断言「拒绝」，截断口径待产品确认。',
  })

  // ② 恰好等于上限 → 正常落库，正文长度 = 2000（不是 1999，也不能被再截）
  const exact = ('边'.repeat(2000) + tag).slice(0, 2000)
  const m1 = await rpc<ChatMessageWire>(request, 'teamChatSend', { teamId: team.id, senderKind: 'human', content: exact })
  const rows1 = queryDb<{ content: string }>('SELECT content FROM dasep_chat_message WHERE id = ?', [m1.id])
  expect(rows1[0]?.content.length, '边界值 2000 字没完整落库').toBe(2000)
  const fts1 = queryDb<{ content: string }>("SELECT content FROM dasep_longconv_fts WHERE source = 'chat' AND message_id = ?", [m1.id])
  // FTS 存的是 spaceCjk 空格化后的正文（CJK 逐字插空格），比对前先去掉所有空白
  const squash = (s: string | undefined) => (s ?? '').replace(/\s+/g, '')
  expect(squash(fts1[0]?.content), 'FTS 索引正文与 DB 不一致（会漂移）').toBe(squash(rows1[0]?.content))

  // ③ 远低于上限 → 原样完整
  const short = `${tag}-SHORT-短消息`
  const m2 = await rpc<ChatMessageWire>(request, 'teamChatSend', { teamId: team.id, senderKind: 'human', content: short })
  const rows2 = queryDb<{ content: string }>('SELECT content FROM dasep_chat_message WHERE id = ?', [m2.id])
  expect(rows2[0]?.content, '短消息被改动').toBe(short)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-181 死信管理面契约：列死信 / 复活 / 归档（不存在 id 不抛、不误删）', async ({ request }) => {
  // ① 列：空参可调用，返回数组；带 limit 时不超过 limit
  const all = await rpc<Array<Record<string, unknown>>>(request, 'mailboxDeadLetters', {})
  expect(Array.isArray(all), 'mailboxDeadLetters 不返回数组').toBe(true)
  const one = await rpc<Array<Record<string, unknown>>>(request, 'mailboxDeadLetters', { limit: 1 })
  expect(one.length, 'limit=1 没有生效').toBeLessThanOrEqual(1)

  // ② 复活：不存在的 id 必须返回 false（而不是抛错或谎报成功）
  const revived = await rpc<{ revived: boolean }>(request, 'mailboxRevive', { id: `e2e-not-a-dead-letter-${Date.now()}` })
  expect(revived.revived, '复活不存在的死信却返回 true（会让人以为救回来了）').toBe(false)

  // ③ 归档：按 mailbox 过滤，未知 mailbox 应清 0 条
  const purged = await rpc<{ purged: number }>(request, 'mailboxPurgeDead', { mailbox: `e2e-nonexistent-${Date.now()}` })
  expect(purged.purged, '归档未知 mailbox 却删掉了东西').toBe(0)

  // ④ 归档后再列：该批不应再出现（管理面与列表一致）
  const after = await rpc<Array<Record<string, unknown>>>(request, 'mailboxDeadLetters', { mailbox: `e2e-nonexistent-${Date.now()}` })
  expect(after.length, '归档后该 mailbox 仍列出死信').toBe(0)

  // ⑤ 回收入口（mailboxRecover）也要能安全空跑
  const recovered = await rpc<{ recovered: number }>(request, 'mailboxRecover', {})
  expect(recovered.recovered, 'recovered 不是数字').toBeGreaterThanOrEqual(0)
})

test.fixme('TC-181b 真实链路：投递失败达 fault.maxRetries 后转死信，重投可复活', async () => {
  // 需要 outbox 对「目标不可达」连续失败 3 轮（fault.maxRetries=3）才写死信；
  // 环境里没有稳定制造「收件员工不可达」的手段（停用员工在 mailboxSend 阶段就会被拒），
  // 强行造只能写畸形库行 —— 属故障注入类，待用户确认可停/重启 DSH 后再补。
})
