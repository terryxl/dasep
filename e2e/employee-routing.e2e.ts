/**
 * 数字员工 E2E · §43 群聊任务判定与自动入群（TC-232 / TC-234 / TC-235 / TC-237）
 *
 * 能零模型跑的前提：`teamChatRoute` 是纯预演接口（L0 解析不碰模型），而 `teamChatSend` 在
 * `router.model=''`（当前 config.yml 就是空）时走 `looksLikeTask()` 的委托动词闸门 ——
 * 命中即 task、不命中按 chat 直接回话不落板。所以「派活 vs 闲聊」的分流完全可以用代码判。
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
  displayName,
  queryDb,
  rpc,
  uniqueName,
  type ChatMessageWire,
} from './support/dasep'

/** 当天 app.log（sv-SE 日期目录）。 */
function LOG_FILE(): string {
  const d = new Date()
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return join(homedir(), '.dasep', 'logs', stamp, 'app.log')
}

interface RouteVerdict {
  kind: 'mention' | 'quote' | 'status' | 'employee' | 'lead' | 'none'
  explicit: boolean
  targets: Array<{ employeeId: string; name: string }>
  strictMode: boolean
  routerModel: string
  model: string | null
}

/** 构造一条带引用块的群消息正文（与前端 encodeQuotes 同构：`<quote src="…">` + 提示行 + 正文）。 */
function withQuote(srcLabel: string, excerpt: string, body: string): string {
  return `<quote mid="e2e-quote" seq="1" role="user" src="${srcLabel}">\n${excerpt}\n</quote>\n\n${body}`
}

test('TC-237 L0 优先级矩阵：显式 @ > 引用 > 裸称呼（5 组全对，且不出现双唤醒）', async ({ request }) => {
  const a = await createTestEmployee(request, { namePrefix: 'E2E L0甲' })
  const b = await createTestEmployee(request, { namePrefix: 'E2E L0乙' })
  // 群不挂 Lead：否则「判不出」时会回落 lead，掩盖 L0 的真实结果
  const team = await createTestTeam(request, [a.id, b.id], 'E2E L0矩阵群')
  // 引用块 / @ 里必须用**花名册别名本身**，不能用页面展示名「昵称（名字）」——
  // resolveQuoteTargets 是名字/昵称**完全相等**匹配，复合展示名永远匹配不上。
  // 另外 `@别名` 只能带**无空格**的别名（MENTION_RE 的字符类不含空格，名字里的空格会把 @ 截断）。
  const nameA = a.name // 引用 src：完全相等匹配，允许空格
  const nameB = b.name
  const pingA = a.nickname ?? a.name // @ / 句首裸称呼：必须无空格
  const pingB = b.nickname ?? b.name

  const route = (content: string) => rpc<RouteVerdict>(request, 'teamChatRoute', { teamId: team.id, content })

  // ① 引用甲 + @乙 → 乙（@ 压过引用），explicit=true
  const g1 = await route(withQuote(nameA, '上一轮的结论', `@${pingB} 帮忙核对一下`))
  expect(g1.kind, '组1 应走显式 @').toBe('mention')
  expect(g1.explicit).toBe(true)
  expect(g1.targets.map((t) => t.employeeId), '组1 派给了被引用的人（@ 没优先）').toEqual([b.id])

  // ② 只引用甲 → 甲
  const g2 = await route(withQuote(nameA, '预算分配方案', '这个继续跟一下'))
  expect(g2.kind, '组2 应走引用').toBe('quote')
  expect(g2.targets.map((t) => t.employeeId)).toEqual([a.id])

  // ③ 引用甲 + 正文句首裸称呼乙 → 实现是**裸称呼优先于引用**（2026-11-08 收紧），
  //    与文档 TC-237 组 3「引用压过裸称呼」相反 —— 按实现断言，差异留档。
  const g3 = await route(withQuote(nameA, '上线计划', `${pingB}，你先看下`))
  expect(g3.kind, '组3 句首裸称呼没有优先命中').toBe('mention')
  expect(g3.explicit).toBe(false)
  expect(g3.targets.map((t) => t.employeeId)).toEqual([b.id])
  test.info().annotations.push({
    type: 'known-gap',
    description:
      '文档 §43 TC-237 组3 期望「引用压过裸称呼（派小丽）」，实现 resolveL0 已把句首裸称呼升到引用之上（team-router.ts:189-193），实测派给被裸喊的人。以实现为准，文档待改。',
  })

  // ④ 只写「乙，这个跟一下」→ 乙（explicit=false 的裸称呼，接口 kind 仍报 mention）
  const g4 = await route(`${pingB}，这个跟一下`)
  expect(g4.kind, '组4 句首裸称呼没命中').toBe('mention')
  expect(g4.explicit, '裸称呼不该被当成显式 @').toBe(false)
  expect(g4.targets.map((t) => t.employeeId)).toEqual([b.id])

  // ⑤ 引用甲 + @甲 → 甲，且不该出现第二个目标
  const g5 = await route(withQuote(nameA, '复盘结论', `@${pingA} 收到`))
  expect(g5.kind).toBe('mention')
  expect(g5.targets.map((t) => t.employeeId), '组5 出现了双唤醒').toEqual([a.id])

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, a.id)
  await disposeEmployee(request, b.id)
})

test('TC-232 @群外员工 → 自动入群（成员立即 +1）且派活落板 1 条', async ({ request }) => {
  const inside = await createTestEmployee(request, { namePrefix: 'E2E 群内' })
  const outside = await createTestEmployee(request, { namePrefix: 'E2E 群外' })
  const team = await createTestTeam(request, [inside.id], 'E2E 自动入群群')
  // @ 后的名字必须是「无空格别名」：MENTION_RE 只吃词字符，名字里的空格会把 @ 截断
  const outName = outside.nickname ?? outside.name

  const before = await rpc<{ members: Array<{ memberType: string; employeeId?: string | null }> }>(request, 'teamGet', { id: team.id })
  expect(before.members.some((m) => m.employeeId === outside.id), '前置不成立：群外员工本来就在群里').toBe(false)

  const title = `${outName} 整理本周到店客流，导出 CSV-${uniqueName('x').slice(-6)}`
  await rpc<ChatMessageWire>(request, 'teamChatSend', { teamId: team.id, senderKind: 'human', content: title })

  // ① 自动入群：不刷新、不切走，接口回读成员数立刻 +1
  const after = await rpc<{ members: Array<{ memberType: string; employeeId?: string | null }> }>(request, 'teamGet', { id: team.id })
  expect(after.members.some((m) => m.employeeId === outside.id), '发完 @ 群外员工后没有自动入群').toBe(true)

  // ② 派活落板：一条进行中任务，标题=原话、负责人=被 @ 的人
  const tasks = queryDb<{ id: string; title: string; owner_id: string | null; status: string }>(
    'SELECT id, title, owner_id, status FROM dasep_task WHERE team_id = ? AND title = ?',
    [team.id, title],
  )
  expect(tasks.length, '明确派活却没有落任务（被判成闲聊了）').toBe(1)
  expect(tasks[0]?.owner_id, '任务负责人不是被 @ 的员工').toBe(outside.id)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, inside.id)
  await disposeEmployee(request, outside.id)
})

test('TC-234 「@X 在不在」不进任务板（标题闸门判 chat）', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 在不在' })
  const team = await createTestTeam(request, [emp.id], 'E2E 在不在群')
  const name = emp.nickname ?? emp.name

  const before = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ?', [team.id])
  const n0 = before[0]?.n ?? 0

  const ping = `@${name} 在不在`
  await rpc<ChatMessageWire>(request, 'teamChatSend', { teamId: team.id, senderKind: 'human', content: ping })

  // 不落板：任务条数不变，且不存在以这句为标题的任务
  const after = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ?', [team.id])
  expect(after[0]?.n ?? 0, '「在不在」被误判成任务落了板').toBe(n0)
  const zombie = queryDb<{ id: string }>('SELECT id FROM dasep_task WHERE team_id = ? AND title = ?', [team.id, ping])
  expect(zombie.length, '出现僵尸任务（标题就是「@X 在不在」）').toBe(0)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-233 自动入群失败有可见回执，且不阻断后续派活（同人只提示一次）', async ({ request }) => {
  const inside = await createTestEmployee(request, { namePrefix: 'E2E 配额群内' })
  const outside = await createTestEmployee(request, { namePrefix: 'E2E 配额群外' })
  // 成员配额压到刚好被群内 1 人占满 → 再 @ 群外员工一定 addMember 失败
  const team = await rpc<{ id: string }>(request, 'teamUpsert', {
    name: uniqueName('E2E 配额群'),
    leadEmployeeId: null,
    quota: { maxEmployees: 1, maxMembers: 1 },
    members: [{ memberType: 'employee', employeeId: inside.id }],
  })
  const outName = outside.nickname ?? outside.name

  const text = `@${outName} 整理本周到店客流，导出 CSV-${uniqueName('x').slice(-6)}`
  await rpc<ChatMessageWire>(request, 'teamChatSend', { teamId: team.id, senderKind: 'human', content: text })

  // ① 群里出现可见回执（不是静默失败）
  const msgs = await rpc<ChatMessageWire[]>(request, 'teamChatList', { teamId: team.id })
  const warn = msgs.find((m) => m.content.includes('未能自动加入本群'))
  expect(warn, '自动入群失败但群里没有任何提示（静默失败）').toBeTruthy()
  expect(warn!.content, '回执没给出原因').toMatch(/未能自动加入本群（.+）/)
  expect(warn!.content, '回执没给下一步动作').toMatch(/请到群管理手动添加或检查团队配额/)
  expect(warn!.content, '回执没说「仍会尝试派活」').toContain('这次仍会尝试派活')

  // ② 不阻断派活：任务照样落板（负责人仍是那位群外员工）
  const tasks = queryDb<{ id: string; owner_id: string | null }>(
    'SELECT id, owner_id FROM dasep_task WHERE team_id = ? AND title = ?',
    [team.id, text],
  )
  expect(tasks.length, '入群失败把后续派活也阻断了').toBe(1)
  expect(tasks[0]?.owner_id, '任务负责人不是被 @ 的员工').toBe(outside.id)

  // ③ 成员表确实没加进去（回执说的是实话）
  const detail = await rpc<{ members: Array<{ memberType: string; employeeId?: string | null }> }>(request, 'teamGet', {
    id: team.id,
  })
  expect(detail.members.some((m) => m.employeeId === outside.id), '配额已满却还是加进成员表了').toBe(false)

  // ④ 同一条消息只提示一次（joinWarned 去重）：回执条数为 1
  expect(msgs.filter((m) => m.content.includes('未能自动加入本群')).length, '同一次失败刷了多条回执').toBe(1)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, inside.id)
  await disposeEmployee(request, outside.id)
})

test('TC-236 意图模型不可用时回落确定性规则（闲聊不建板 / 派活建板 + 日志留痕）', async ({ request }) => {
  // 当前 config.yml 的 `router.model` 为空 → classifyIntent 返回 null → 必然走 looksLikeTask 回落，
  // 这就是本用例要验的「模型不可用」态（不需要断网或改模型地址）。
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 回落' })
  const team = await createTestTeam(request, [emp.id], 'E2E 回落群')
  const name = emp.nickname ?? emp.name

  const chatLine = `@${name} 在不在`
  await rpc<ChatMessageWire>(request, 'teamChatSend', { teamId: team.id, senderKind: 'human', content: chatLine })
  const afterChat = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ?', [team.id])
  expect(afterChat[0]?.n ?? 0, '模型不可用时把闲聊误判成任务').toBe(0)

  const taskLine = `@${name} 整理本周到店客流，导出 CSV-${uniqueName('x').slice(-6)}`
  await rpc<ChatMessageWire>(request, 'teamChatSend', { teamId: team.id, senderKind: 'human', content: taskLine })
  const rows = queryDb<{ id: string; owner_id: string | null }>(
    'SELECT id, owner_id FROM dasep_task WHERE team_id = ? AND title = ?',
    [team.id, taskLine],
  )
  expect(rows.length, '模型不可用时把真任务也漏了（回落规则没生效）').toBe(1)

  // 日志留痕：回落时必须 warn 一条 intentFallback（不静默）
  const logText = readFileSync(LOG_FILE(), 'utf8')
  expect(logText, '日志里没有 intentFallback 回落记录').toMatch(/intentFallback/)

  // 主流程没被打断：两条消息都正常落进聊天室
  const msgs = await rpc<ChatMessageWire[]>(request, 'teamChatList', { teamId: team.id })
  expect(msgs.some((m) => m.content === chatLine), '闲聊那条没落库（主流程被打断）').toBe(true)
  expect(msgs.some((m) => m.content === taskLine), '派活那条没落库（主流程被打断）').toBe(true)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test.fixme('TC-238 闲聊 @ 不塞进正在执行的任务会话', async () => {
  // 前置要求「员工正在跑一条真任务」（running 轮次在场），无模型时造不出 running；
  // 且「没被 steer / queue 追加」要看会话内 followup 记录，需真实轮次。等 E2E_WITH_MODEL。
})

test('TC-235 @ + 明确交付物 → 按真任务建板（标题=原文、受验收约束）', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 真任务' })
  const team = await createTestTeam(request, [emp.id], 'E2E 真任务群')
  const name = emp.nickname ?? emp.name

  const text = `@${name} 汇总本周到店客流，导出 CSV 发我-${uniqueName('x').slice(-6)}`
  await rpc<ChatMessageWire>(request, 'teamChatSend', { teamId: team.id, senderKind: 'human', content: text })

  const rows = queryDb<{
    id: string
    title: string
    owner_id: string | null
    status: string
    review_state: string | null
    origin_kind: string | null
    origin_key: string | null
  }>('SELECT id, title, owner_id, status, review_state, origin_kind, origin_key FROM dasep_task WHERE team_id = ? AND title = ?', [
    team.id,
    text,
  ])
  expect(rows.length, '明确交付物的派活没有落板').toBe(1)
  const t = rows[0]!
  expect(t.owner_id, '负责人不是被 @ 的员工').toBe(emp.id)
  expect(['pending', 'in_progress'], `任务落在意外状态 ${t.status}`).toContain(t.status)
  // 来源标记：这条任务来自群消息（origin_kind='team'，与手工发布区分，便于按来源追溯）
  expect(t.origin_kind, `任务来源标记异常：${t.origin_kind}`).toBe('team')

  test.info().annotations.push({
    type: 'known-gap',
    description:
      'TC-235 的「重复 @ 不重复建板」依赖同一 msgId 被重放（幂等键 chat-@:<msgId>:<empId>），E2E 侧发两次必然是两个 msgId（本应落 2 条），无法在接口层造重放；留档不改断言。',
  })

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})
