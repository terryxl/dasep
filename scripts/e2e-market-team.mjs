#!/usr/bin/env node
/**
 * e2e-market-team —— 「市场团队」数字员工端到端演示（S17）。
 *
 * 跑通全链路（真实落库，不含 DSH 会话的 LLM 执行——员工执行以进度/完成回写模拟）：
 *   目标解析(planGoalTasks) → 串行子任务 DAG(taskBoardStore.create+blockedBy)
 *   → Lead 分配+派发(mailbox enqueue kind='task'；无 DSH 时留 queued=不丢)
 *   → 员工执行回写(progress checkpoint / failed 归因+重试计数) → complete
 *   → 汇总交付(listByTeam 输出 任务→员工→结果 映射 + 完成率断言)
 *
 * 数据：内联 MARKET_TEAM（2 员工 + 1 团队；与 seed 同名 → 幂等跳过，复用已灌数据）。
 * 用法（仓库根）：
 *   node scripts/e2e-market-team.mjs                 # 默认业务库
 *   node scripts/e2e-market-team.mjs --db <路径>     # 临时库（演示不留痕）
 *   node scripts/e2e-market-team.mjs --no-seed       # 跳过示例数据插入（复用现有库）
 */
import { join } from 'node:path'
import { getDbRoot, planGoalTasks } from '@dasep-ai/common'
import {
    createAppDbAt,
    ensureDigitalEmployeeSchema,
    createEmployeeStore,
    createTeamStore,
    createTaskBoardStore,
    createMailboxStore,
} from '@dasep-ai/storage'

/** 内联示例：市场团队（与 seed-digital-employees 同构；同名员工/团队 → seed 幂等跳过）。 */
const MARKET_TEAM = {
    employees: [
        {
            name: '线下推广专员',
            role: '负责线下活动落地、地推物料、门店对接',
            persona: '你是市场团队里的线下推广专员，擅长把线上方案翻译成可落地的线下动作：物料、门店、地推活动。',
            skills: [],
            capabilityAllowlist: ['write', 'edit', 'read', 'webFetch'],
            model: 'deepseek-official',
            credentialScope: 'marketing-creds',
            sandboxMode: 'workspace-write',
            memoryScope: 'team-marketing',
            contextMode: 'fresh',
        },
        {
            name: '互联网推广专员',
            role: '负责投放、内容分发、社媒运营',
            persona: '你是市场团队里的互联网推广专员，精通信息流投放与内容裂变。',
            skills: [],
            capabilityAllowlist: ['write', 'edit', 'read', 'webFetch', 'webSearch'],
            model: 'deepseek-official',
            credentialScope: 'marketing-creds',
            sandboxMode: 'workspace-write',
            memoryScope: 'team-marketing',
            contextMode: 'fresh',
        },
    ],
    teams: [
        {
            name: '市场团队',
            leadEmployeeName: '线下推广专员',
            routingPolicy: { strategy: 'capability-match' },
            meetingPolicy: { maxRounds: 3, consensus: 'majority', allowVote: true },
            quota: { maxConcurrentTasks: 2, dailyTokenBudget: 1000000 },
            sandboxMode: 'workspace-write',
            credentialScope: 'marketing-creds',
            members: [
                { memberType: 'employee', employeeName: '线下推广专员', teamRole: '线下推广' },
                { memberType: 'employee', employeeName: '互联网推广专员', teamRole: '互联网推广' },
                { memberType: 'human', userId: 'u_market_owner', teamRole: '市场负责人' },
            ],
        },
    ],
}

function parseArgs(argv) {
    const out = { db: null, noSeed: false }
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i]
        if (a === '--db') out.db = argv[i + 1]
        if (a === '--no-seed') out.noSeed = true
    }
    return out
}

/** 幂等插入示例员工/团队（name diff；返回 name→UUID 映射）。 */
async function ensureMarketTeam(employeeStore, teamStore) {
    const nameToId = new Map()
    for (const input of MARKET_TEAM.employees) {
        const existing = (await employeeStore.list()).find((e) => e.name === input.name)
        if (existing !== undefined) {
            nameToId.set(input.name, existing.id)
            continue
        }
        const detail = await employeeStore.upsert(input)
        nameToId.set(input.name, detail.id)
    }
    const existingTeam = (await teamStore.list()).find((t) => t.name === MARKET_TEAM.teams[0].name)
    if (existingTeam === undefined) {
        const input = MARKET_TEAM.teams[0]
        const leadEmployeeId = input.leadEmployeeName ? nameToId.get(input.leadEmployeeName) ?? null : null
        const members = (input.members ?? []).map((m) =>
            m.memberType === 'employee'
                ? { memberType: 'employee', employeeId: nameToId.get(m.employeeName), teamRole: m.teamRole ?? null }
                : { memberType: 'human', userId: m.userId, teamRole: m.teamRole ?? null },
        )
        await teamStore.upsert({ ...input, leadEmployeeId, members })
    }
    return nameToId
}

async function main() {
    const { db, noSeed } = parseArgs(process.argv.slice(2))
    const dbPath = db ?? join(getDbRoot(), 'dasep.db')
    const appDb = createAppDbAt(dbPath)
    await appDb.open()
    try {
        await ensureDigitalEmployeeSchema(appDb)
        const employeeStore = createEmployeeStore(appDb)
        const teamStore = createTeamStore(appDb)
        const taskBoard = createTaskBoardStore(appDb)
        const mailbox = createMailboxStore(appDb)

        const nameToId = noSeed
            ? await (async () => {
                  const map = new Map()
                  for (const e of await employeeStore.list()) map.set(e.name, e.id)
                  return map
              })()
            : await ensureMarketTeam(employeeStore, teamStore)

        const offlineId = nameToId.get('线下推广专员')
        const onlineId = nameToId.get('互联网推广专员')
        const team = (await teamStore.list()).find((t) => t.name === '市场团队')
        if (!offlineId || !onlineId || !team) {
            throw new Error('市场团队示例数据不完整（员工/团队缺失），请不带 --no-seed 重跑')
        }
        const teamId = team.id
        const leadId = team.leadEmployeeId ?? offlineId

        // 1) 目标解析（S15 纯函数）→ 子任务清单
        const goal = '1. 准备地推物料\n2. 预约门店档期\n3. 现场推广执行'
        const { tasks } = planGoalTasks(goal)
        if (tasks.length !== 3) throw new Error(`目标解析异常：期望 3 个子任务，得到 ${tasks.length}`)

        // 2) 创建串行 DAG（S13 DAO；后一个 blockedBy 前一个）+ Lead 分配 owner
        const plan = []
        let prevId = null
        for (let i = 0; i < tasks.length; i += 1) {
            const item = tasks[i]
            // 示例分配：任务1/2（物料/门店）→ 线下推广专员，任务3（投放执行）→ 互联网推广专员
            const t = await taskBoard.create({
                teamId,
                title: item.title,
                description: item.description ?? undefined,
                ownerId: i === tasks.length - 1 ? onlineId : offlineId,
                blockedBy: prevId !== null ? [prevId] : undefined,
            })
            plan.push(t)
            prevId = t.id
        }

        // 3) 派发（S15b mailbox kind='task'；无 DSH 会话 → 投递留 queued=不丢，重启后 recoverPending 投递）
        const dispatch = await mailbox.enqueue({
            mailbox: offlineId,
            sender: leadId,
            kind: 'task',
            payload: JSON.stringify({ taskId: plan[0].id, taskTitle: plan[0].title, fromName: '线下推广专员' }),
        })
        if (dispatch.state !== 'queued') throw new Error(`派发应落盘 queued（无 DSH 会话待重投），实际 ${dispatch.state}`)

        // 4) 员工执行回写（S16 checkpoint / failed 归因+重试）
        //    任务1：线下专员产出物料清单 → 完成
        const p1 = await taskBoard.progress(plan[0].id, plan[0].revision, {
            checkpoint: { note: '已备齐 10 份物料清单（易拉宝×4 / 传单×300 / 赠品×50）', stage: 'deliver', at: Date.now() },
        })
        await taskBoard.complete(plan[0].id, p1.revision)

        //    任务2：线下专员锁定门店档期 → 完成
        const p2 = await taskBoard.progress(plan[1].id, plan[1].revision, {
            checkpoint: { note: '已锁定 2 家门店档期（周五 14:00 / 周六 10:00）', stage: 'booking', at: Date.now() },
        })
        await taskBoard.complete(plan[1].id, p2.revision)

        //    任务3：互联网专员先遇投放平台 5xx（瞬态失败归因）→ 重试后产出素材 → 完成
        const f3 = await taskBoard.progress(plan[2].id, plan[2].revision, { failed: { reason: '投放平台 5xx（瞬态，可重试）' } })
        const p3 = await taskBoard.progress(plan[2].id, f3.revision, {
            checkpoint: { note: '已完成 3 组投放素材 + 分时段预算表', stage: 'deliver', at: Date.now() },
        })
        await taskBoard.complete(plan[2].id, p3.revision)

        // 5) 汇总交付（任务→员工→结果 映射 + 完成率断言）
        const rows = await taskBoard.listByTeam(teamId)
        const empName = (id) => (id === offlineId ? '线下推广专员' : id === onlineId ? '互联网推广专员' : id)
        const summary = rows.map((t) => ({
            任务: t.title,
            状态: t.status,
            负责人: t.ownerId ? empName(t.ownerId) : '未分配',
            执行结果: t.checkpoint?.note ?? '（无进度记录）',
            失败: t.lastError ?? '无',
            重试: t.retryCount,
        }))
        const done = summary.filter((s) => s.状态 === 'completed').length
        const ok = summary.length === 3 && done === 3 && plan.every((t, i) => (i === 0 ? !t.blockedBy.length : t.blockedBy.length === 1))
        // eslint-disable-next-line no-console
        console.log(JSON.stringify(
            {
                dbPath,
                目标: goal,
                子任务: tasks.length,
                DAG: '串行（后任务 blockedBy 前任务）',
                派发: { 收件: '线下推广专员', state: dispatch.state, note: 'DSH 装配后 recoverPending 自动投递进会话' },
                汇总: summary,
                完成率: `${done}/${summary.length}`,
                verdict: ok ? '端到端 OK' : '端到端 FAIL',
            },
            null,
            2,
        ))
        if (!ok) process.exitCode = 1
    } finally {
        await appDb.close()
    }
}

main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[e2e-market-team] 失败: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
})
