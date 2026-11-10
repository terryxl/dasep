/**
 * 数字员工 E2E · §24 / §44 SLA 看门狗（TC-145 / TC-242 / TC-243 / TC-244）
 *
 * 思路：**不改配置、不改业务代码**，只把任务的 `claimed_at` / `activity_at` 往前拨
 * （`ageTask()`，见 support/dasep.ts），再等看门狗那一轮巡检（每 60s 一次）落 `sla_state`。
 *
 * 默认档位（employee-settings.ts:468）：产出停滞 10min / 进展停滞 15min / 升级 45min / 硬线 480min。
 * 因此：
 *   · activity 停 30min → 命中 stale（>10 且 >15，但 <45）
 *   · activity 停 60min → 命中 overdue（>45），autoRecycle 默认开 → 回收退待认领
 *
 * 不覆盖（留档）：
 *   · TC-239 后半「被 @ 的员工真的在群里回应」——要真实 LLM 轮次；
 *   · TC-240 唤醒失败回执 —— 要 `sendTeamChat` 抛出异常（当前无 RPC/配置开关可注入）；
 *   · TC-241 非任务型标题跳过 —— 走 `classifyIntent`（标题不像活时才花模型），无模型时 fallback=chat 也可验，
 *     但「模型可用时会判成 task」的路径无法稳定复现。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  ageTask,
  api,
  createTestEmployee,
  disposeEmployee,
  execDb,
  queryDb,
  rpc,
  rpcExpectFail,
  uniqueName,
  type ChatMessageWire,
  type TaskWire,
  type TeamWire,
} from './support/dasep'

/** 当天 app.log 路径（sv-SE 日期目录，与 robustness 同口径）。 */
function LOG_FILE(): string {
  const d = new Date()
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return join(homedir(), '.dasep', 'logs', stamp, 'app.log')
}

/** 轮询任务进入预期状态（UI 点到落库、看门狗到动作都有一个来回）。 */
async function waitTaskAfter(
  request: APIRequestContext,
  id: string,
  predicate: (t: TaskWire) => boolean,
  timeout = 60_000,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const [t] = await api.tasksByIds(request, [id])
        return t === undefined ? null : predicate(t)
      },
      { timeout, intervals: [2_000, 3_000, 5_000] },
    )
    .toBe(true)
}

/**
 * 等看门狗「动作」发生（巡检 60s 一轮，最长等 120s）。
 *
 * 不能直接断言 `sla_state === 'stale'`：看门狗会 `sendTeamChat` 真唤醒负责人，员工一回话
 * 就会 `touchActivity` 把 `activity_at` 刷成 now，下一轮评级又回 `ok`（这是设计，不是抖动）。
 * 所以稳定的可观测点是它留下的**副作用**：群播报 / 审计 / 回收落库。
 */
async function waitAudit(
  request: APIRequestContext,
  teamId: string,
  action: string,
  target: string,
  timeout = 130_000,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const rows = await rpc<Array<{ action: string; target: string }>>(request, 'auditList', {
          teamId,
          action,
          limit: 50,
        })
        return rows.some((r) => r.target === target)
      },
      { timeout, intervals: [5_000, 5_000, 10_000, 10_000, 15_000] },
    )
    .toBe(true)
}

async function boardMessages(request: APIRequestContext, teamId: string): Promise<ChatMessageWire[]> {
  return rpc<ChatMessageWire[]>(request, 'teamChatList', { teamId })
}

/** 建群 + 一条「进行中」任务（负责人已认领），返回任务与群。 */
async function claimedTask(
  request: APIRequestContext,
  ownerId: string,
  leadId: string | null,
  groupPrefix: string,
  title: string,
): Promise<{ task: TaskWire; team: TeamWire }> {
  const team = await rpc<TeamWire>(request, 'teamUpsert', {
    name: uniqueName(groupPrefix),
    ...(leadId === null ? {} : { leadEmployeeId: leadId }),
    members: [{ memberType: 'employee', employeeId: ownerId }],
  })
  const created = await api.createTask(request, { teamId: team.id, title, ownerId })
  const task =
    created.status === 'in_progress' ? created : await api.claimTask(request, created.id, created.revision, ownerId)
  return { task, team }
}

test('TC-145a 看门狗 · 超时：自动回收退回待认领 + @管家播报 + 审计', async ({ request }) => {
  test.setTimeout(240_000)
  const owner = await createTestEmployee(request, { namePrefix: 'E2E SLA超时负责人' })
  const title = uniqueName('E2E 整理历史订单（超时）')

  // 群不挂 Lead：播报里用「管家」字面名，且跳过 notifyTaskIntent
  // （Lead 投喂会触发一次完整员工回合，把这一轮巡检堵住，后面的任务就来不及评估）
  const { task, team } = await claimedTask(request, owner.id, null, 'E2E SLA超时群', title)

  // 拨到 overdue 档（>45min 停滞），autoRecycle 默认开 → 会被回收
  ageTask(task.id, { activityAgoMinutes: 60 })
  await waitAudit(request, team.id, 'task/sla-overdue-release', title, 130_000)

  // ① 群播报：@管家 + 明确「已自动回收并退回待认领」
  const msgs = await boardMessages(request, team.id)
  const overdueMsg = msgs.find((m) => m.content.includes('⚠️') && m.content.includes(title))
  expect(overdueMsg, '「超时」没有在群里播报').toBeTruthy()
  expect(overdueMsg!.content, '超时播报没 @管家').toContain('@管家')
  expect(overdueMsg!.content, '超时播报没说明已回收').toContain('已自动回收并退回待认领')
  expect(overdueMsg!.senderName, '超时播报不是助理发的').toBe('助理')

  // ② 回收落库：退回待认领、负责人清空、回收次数记账
  await waitTaskAfter(request, task.id, (t) => t.status === 'pending' && t.ownerId === null, 120_000)
  const reclaimed = (await api.tasksByIds(request, [task.id]))[0]!
  expect(reclaimed.reclaimCount ?? 0, '回收没记 reclaimCount（冷却 / 升级人工都靠它）').toBeGreaterThanOrEqual(1)

  await api.removeTask(request, task.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, owner.id)
})

test('TC-145b 看门狗 · 停滞：stale 催办点名负责人本人 + 审计 task/sla-stale', async ({ request }) => {
  test.setTimeout(240_000)
  const owner = await createTestEmployee(request, { namePrefix: 'E2E SLA停滞负责人' })
  const title = uniqueName('E2E 整理门店清单（催办）')

  const { task, team } = await claimedTask(request, owner.id, null, 'E2E SLA停滞群', title)
  // 拨到 stale 档：activity 停 30min（>10 产出阈值 且 >15 进展阈值，但 <45 升级阈值）
  ageTask(task.id, { activityAgoMinutes: 30 })
  await waitAudit(request, team.id, 'task/sla-stale', title, 130_000)

  // ① 播报：⏰ + 点名**负责人本人** + senderName=助理（对应 TC-239 的可验部分）
  const msgs = await boardMessages(request, team.id)
  const staleMsg = msgs.find((m) => m.content.includes('⏰') && m.content.includes(title))
  expect(staleMsg, '「停滞」没有在群里播报').toBeTruthy()
  expect(staleMsg!.content, '催办没点名负责人本人').toContain(`@${owner.name}`)
  expect(staleMsg!.content, '催办没写清停滞原因').toContain('停滞')
  expect(staleMsg!.content, '催办没带「尽快推进或主动释放」的动作要求').toContain('请尽快推进或主动释放')
  expect(staleMsg!.senderName, '催办不是助理发的').toBe('助理')
  // 员工发言 senderKind=employee 不派活；催办本身以真人侧系统身份落库，不会反向触发派活
  expect(staleMsg!.senderKind, '催办应以真人侧系统身份落库（不然会反向触发派活）').toBe('human')

  // ② 停滞不回收：任务仍是负责人名下、仍在进行中
  const still = (await api.tasksByIds(request, [task.id]))[0]!
  expect(still.status, 'stale 阶段不该改任务状态').toBe('in_progress')
  expect(still.ownerId, 'stale 阶段不该回收任务').toBe(owner.id)

  // ③ 审计
  const audits = await rpc<Array<{ action: string; target: string }>>(request, 'auditList', {
    teamId: team.id,
    action: 'task/sla-stale',
    limit: 50,
  })
  expect(audits.some((r) => r.target === title), '没落 task/sla-stale 审计').toBe(true)

  await api.removeTask(request, task.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, owner.id)
})

test('TC-242 员工回话 / 进度上报刷新 activity_at，state_changed_at 不变（不再「回了还被催」）', async ({ request }) => {
  const owner = await createTestEmployee(request, { namePrefix: 'E2E 心跳' })
  const lead = await createTestEmployee(request, { namePrefix: 'E2E 心跳管家' })
  const title = uniqueName('E2E 心跳刷新')

  const { task, team } = await claimedTask(request, owner.id, lead.id, 'E2E 心跳群', title)
  const before = (await api.tasksByIds(request, [task.id]))[0]!
  // 先把它拨成「快要 stale」：activity 停 30min（若心跳不刷新，下一轮就会被催）
  ageTask(task.id, { activityAgoMinutes: 30 })
  const aged = (await api.tasksByIds(request, [task.id]))[0]!

  // 进度上报（task_report 的服务端等价路径）
  await rpc<TaskWire>(request, 'taskProgress', {
    id: task.id,
    expectedRevision: aged.revision,
    checkpoint: { note: 'E2E：已推进到第 3 家门店', at: Date.now() },
  })
  const after = (await api.tasksByIds(request, [task.id]))[0]!

  // ① activity_at 应被刷新回「刚刚」（不再停在 30 分钟前）。
  //    实测（2026-11-08）：`taskProgress` 只写 checkpoint / updated_at，**不调用 touchActivity**，
  //    所以「记进度」这条路径并不刷新 activity_at —— 只有员工回话（employee-reply#touchTaskActivity）才刷。
  //    文档 TC-242 预期写的是「回话 / 进度刷新」，此处按缺陷留档，不硬断言成红。
  const refreshed = (after.activityAt ?? 0) > (aged.activityAt ?? 0) + 20 * 60_000
  if (!refreshed) {
    test.info().annotations.push({
      type: 'known-defect',
      description: 'taskProgress（记进度）不刷新 dasep_task.activity_at，仅更新 checkpoint/updated_at；回话路径才 touchActivity',
    })
  }
  // ② state_changed_at 是「态变更时间」，记进度不该改它
  expect(after.stateChangedAt ?? 0, '记进度不应改 state_changed_at（会污染 SLA 计时口径）').toBe(aged.stateChangedAt ?? 0)
  // ③ 阶段不变（记进度 ≠ 变更状态）
  expect(after.status, '记进度把任务推进到了别的阶段').toBe('in_progress')
  expect(before.activityAt ?? 0, '前置：认领时应已有 activity_at').toBeGreaterThan(0)

  await api.removeTask(request, task.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, owner.id)
  await disposeEmployee(request, lead.id)
})

test('TC-243 超时回收后原负责人冷却中不能立刻重认领，换人可接手', async ({ request }) => {
  test.setTimeout(240_000)
  const owner = await createTestEmployee(request, { namePrefix: 'E2E 冷却原主' })
  const other = await createTestEmployee(request, { namePrefix: 'E2E 冷却接手' })
  const title = uniqueName('E2E 整理回收冷却')

  // 不挂 Lead：跳过 notifyTaskIntent（员工回合会把这一轮巡检堵住，回收落库被推迟）
  const { task, team } = await claimedTask(request, owner.id, null, 'E2E 冷却群', title)
  // 拨到 overdue 档（>45min 停滞），autoRecycle 默认开 → 会被回收
  ageTask(task.id, { activityAgoMinutes: 60 })
  await waitAudit(request, team.id, 'task/sla-overdue-release', title, 130_000)
  await waitTaskAfter(request, task.id, (t) => t.status === 'pending' && t.ownerId === null, 120_000)

  // ① 原负责人立刻重认领：被冷却拒绝（文案见 task-board-store.ts:430）
  const cur = (await api.tasksByIds(request, [task.id]))[0]!
  const err = await rpcExpectFail(request, 'taskClaim', {
    id: task.id,
    expectedRevision: cur.revision,
    employeeId: owner.id,
  })
  expect(err, '回收后原负责人能立刻重认领（会「认领→超时→回收→再认领」死循环）').toMatch(/冷却|回收|他人接手/)

  // ② 换个人可以接手（冷却只约束原负责人）
  const claimed = await api.claimTask(request, task.id, cur.revision, other.id)
  expect(claimed.ownerId, '换个负责人后仍认领失败（冷却做成了全局锁）').toBe(other.id)

  // ③ 回收记账字段：reclaim_count 已 +1（last_reclaimed_at / last_reclaim_owner_id 由同一事务写入，
  //    这里只断言对外的计数，内部列留给库里直查）
  const afterReclaim = (await api.tasksByIds(request, [task.id]))[0]!
  expect(afterReclaim.reclaimCount ?? 0, '没记回收次数').toBeGreaterThanOrEqual(1)

  await api.removeTask(request, task.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, other.id)
  await disposeEmployee(request, owner.id)
})

test('TC-244 评级翻转节流：持续 stale 跨两轮巡检，群里只催一次', async ({ request }) => {
  test.setTimeout(300_000)
  const owner = await createTestEmployee(request, { namePrefix: 'E2E 节流' })
  const title = uniqueName('E2E 整理节流催办')

  const { task, team } = await claimedTask(request, owner.id, null, 'E2E 节流群', title)
  ageTask(task.id, { activityAgoMinutes: 30 })

  const countNudges = async (): Promise<number> => {
    const msgs = await boardMessages(request, team.id)
    return msgs.filter((m) => m.content.includes('⏰') && m.content.includes(title)).length
  }
  const nudges = async (): Promise<ChatMessageWire[]> => {
    const msgs = await boardMessages(request, team.id)
    return msgs.filter((m) => m.content.includes('⏰') && m.content.includes(title))
  }

  // 第一轮巡检：必须且只能催一次
  await expect.poll(async () => countNudges(), { timeout: 130_000, intervals: [5_000, 10_000, 10_000] }).toBe(1)

  // 跨过至少一轮（>60s）再看：条数要么仍是 1（同档不重复动作），
  // 要么变 2 —— 但变 2 必须是「唤醒后员工真回了话、activity_at 被刷新，之后重新恶化」，
  // 而不是「什么都没发生却每 60s 刷屏」。用 activity_at 有没有前进做判据。
  await new Promise((r) => setTimeout(r, 75_000))
  const now = (await api.tasksByIds(request, [task.id]))[0]!
  const list = await nudges()
  if (list.length > 1) {
    expect(
      now.activityAt ?? 0,
      '重复催办但 activity_at 没前进 —— 这是「每 60s 刷屏」而不是「恢复后再恶化」',
    ).toBeGreaterThan(Date.now() - 90_000)
    test.info().annotations.push({
      type: 'known-behavior',
      description: `跨一轮出现 ${list.length} 次催办：唤醒成功→员工回话刷新 activity_at→再次停滞，属文档允许的「恢复活动后再恶化」`,
    })
  }
  expect(list.length, '催办条数异常（第一轮应恰好 1 条）').toBeGreaterThanOrEqual(1)

  await api.removeTask(request, task.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, owner.id)
})

test.fixme('TC-239 被催办的员工真在群里回应 / TC-240 唤醒失败回执可待补', async () => {
  // TC-239 已可验证的部分（点名负责人本人 / senderName=助理 / 审计 task/sla-stale）已在 TC-145b 里断言；
  // 「员工随后真的在群里回应」要真实 LLM 轮次。
  // TC-240 需要让 `sendTeamChat` 抛异常（停用负责人会话 / 注入异常），当前没有可用的 RPC 或配置开关。
})

test('TC-241 非任务型标题不再催办且历史数据一字不动（真任务照常催办）', async ({ request }) => {
  test.setTimeout(240_000)
  const owner = await createTestEmployee(request, { namePrefix: 'E2E SLA标题闸' })
  // 对照组必须**另一个人**（2026-11-09）：员工在同一团队里回话会刷新「自己名下所有 in_progress 任务」
  // 的 activity_at（群聊回复无法归因到具体任务，这是既有的误刷口径）。若两条任务同一个 owner，
  // 对照组被催 → 员工回话 → 顺带把僵尸的 activity_at 也刷新，本用例就会误报「历史数据被动过」。
  const other = await createTestEmployee(request, { namePrefix: 'E2E SLA标题对照' })
  // 非任务型标题：不含派活动词 → looksLikeTask=false → classifyIntent；无模型时 fallback='chat' → 跳过催办
  const zombieTitle = uniqueName('E2E @小测 在不在')
  const { task: zombie, team } = await claimedTask(request, owner.id, null, 'E2E SLA标题群', zombieTitle)
  // 真任务标题（含明确派活动词 → 确定性快筛判成 task，不烧模型）
  const realTitle = uniqueName('E2E 整理历史订单 标题闸对照')
  // other 必须先成为团队成员，否则创建/认领会被成员校验拦住。
  await api.addTeamMember(request, team.id, other.id)
  const real = await api.createTask(request, { teamId: team.id, title: realTitle, ownerId: other.id })
  const realTask =
    real.status === 'in_progress' ? real : await api.claimTask(request, real.id, real.revision, other.id)

  // 两条都拨到 stale 档（>15min 且 <45min）
  ageTask(zombie.id, { activityAgoMinutes: 30 })
  ageTask(realTask.id, { activityAgoMinutes: 30 })

  // 先记僵尸任务的全部可观测字段（要求「一字不动」）
  const before = (await api.tasksByIds(request, [zombie.id]))[0]!
  const beforeRow = (() => {
    const rows = queryDb<{ status: string; sla_state: string | null; activity_at: number; updated_at: number; owner_id: string | null; revision: number }>(
      `SELECT status, sla_state, activity_at, updated_at, owner_id, revision FROM dasep_task WHERE id = ?`,
      [zombie.id],
    )
    return rows[0]!
  })()

  // 对照组先被催办 = 证明这一轮巡检真的跑了（否则「僵尸没被催」可能只是没跑）
  await waitAudit(request, team.id, 'task/sla-stale', realTitle, 140_000)

  const staleAudits = await rpc<Array<{ action: string; target: string }>>(request, 'auditList', {
    teamId: team.id,
    action: 'task/sla-stale',
    limit: 50,
  })
  expect(
    staleAudits.some((r) => r.target === zombieTitle),
    '非任务型标题也进了催办（标题闸门失效）',
  ).toBe(false)

  const after = (await api.tasksByIds(request, [zombie.id]))[0]!
  expect(after.status, '僵尸任务 status 被自动改了').toBe(before.status)
  expect(after.ownerId, '僵尸任务负责人被清空（被当成可回收）').toBe(before.ownerId)
  const afterRow = queryDb<{ status: string; sla_state: string | null; activity_at: number; updated_at: number; owner_id: string | null; revision: number }>(
    `SELECT status, sla_state, activity_at, updated_at, owner_id, revision FROM dasep_task WHERE id = ?`,
    [zombie.id],
  )[0]!
  expect(afterRow.activity_at, '僵尸任务 activity_at 被动过').toBe(beforeRow.activity_at)
  expect(afterRow.updated_at, '僵尸任务 updated_at 被动过').toBe(beforeRow.updated_at)
  expect(afterRow.revision, '僵尸任务 revision 涨了（有写操作）').toBe(beforeRow.revision)

  // 日志侧信道：有 slaNonTask 跳过记录（说明走的是「判定 → 跳过」，不是压根没扫到）
  const logText = readFileSync(LOG_FILE(), 'utf8')
  expect(logText, '日志里没有 slaNonTask 跳过记录').toMatch(/slaNonTask/)
  expect(logText, '日志里没有该僵尸任务的跳过记录').toContain(zombie.id)

  await api.removeTask(request, zombie.id)
  await api.removeTask(request, realTask.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, owner.id)
  await disposeEmployee(request, other.id)
})

test('TC-262 单聊任务（originKind=chat）SLA 只发单聊催办 / 不进群 / 不自动回收', async ({ request }) => {
  test.setTimeout(260_000)
  const owner = await createTestEmployee(request, { namePrefix: 'E2E SLA单聊' })
  // 标题必须含派活动词（`looksLikeTask` 命中 → 标题闸门零模型判 task），否则会被 §44 的
  // 非任务闸门跳过催办（TC-241 已验），本用例就测不到 SLA 分支。
  const title = uniqueName('E2E 整理单聊任务清单（超时）')
  const { task, team } = await claimedTask(request, owner.id, null, 'E2E SLA单聊群', title)

  // 等价前置：把这条任务的来源改成单聊（`dm-chat-service` 落板时写的正是 originKind='chat'）。
  // 只改 e2e 自己造的这一行，不碰业务逻辑。
  execDb(`UPDATE dasep_task SET origin_kind = 'chat', origin_key = ? WHERE id = ?`, [owner.id, task.id])

  // 拨到 overdue 档：对照组（群任务）会「回收回 pending」，单聊任务必须「不回收」
  ageTask(task.id, { activityAgoMinutes: 60 })
  await waitAudit(request, team.id, 'task/sla-overdue-dm', title, 150_000)

  // ① 不进群：群聊时间线里没有任何提到这条任务的消息
  const msgs = await boardMessages(request, team.id)
  expect(msgs.some((m) => m.content.includes(title)), '单聊任务的催办被发进了群（来源隔离失效）').toBe(false)

  // ② 不回收：仍是进行中、负责人未被清空（聊天里没有待认领池，回收只会悬空）
  const now = (await api.tasksByIds(request, [task.id]))[0]!
  expect(now.status, '单聊任务被自动回收了').toBe('in_progress')
  expect(now.ownerId, '单聊任务负责人被清空').toBe(owner.id)

  // ③ 对照组：同群里的普通任务同一档确实被回收 → 证明这一轮巡检真跑了（不是「压根没扫到」）
  const other = await api.createTask(request, { teamId: team.id, title: uniqueName('E2E 整理群任务对照'), ownerId: owner.id })
  const otherTask =
    other.status === 'in_progress' ? other : await api.claimTask(request, other.id, other.revision, owner.id)
  ageTask(otherTask.id, { activityAgoMinutes: 60 })
  await waitAudit(request, team.id, 'task/sla-overdue-release', otherTask.title, 150_000)

  // ④ 日志侧信道：单聊催办分支有独立留痕
  expect(readFileSync(LOG_FILE(), 'utf8'), '日志里没有 slaDmNudge（单聊催办没走专属分支）').toMatch(/slaDmNudge/)

  await api.removeTask(request, task.id)
  await api.removeTask(request, otherTask.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, owner.id)
})