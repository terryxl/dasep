#!/usr/bin/env node
/**
 * seed-digital-employees —— dev-only 差异插入（diff-insert）测试员工/团队。
 *
 * 语义（与产品「初始无员工、客户从 0 创建」一致）：
 *   - 主键 = UUID（系统生成，外键全经 UUID 关联）：内联数据**不带 id**，
 *     员工/团队 id 由 DAO 生成 randomUUID；
 *   - 差异判据 = name（业务唯一键）：已存在同名员工/团队跳过，缺失的追加；
 *   - 团队 lead / 成员引用：seed 先插员工（拿 UUID）→ 团队用员工 UUID 引用；
 *   - 绝不 UPDATE / DELETE 已有行，绝不覆盖客户数据；
 *   - 员工 skill 引用硬拒与产品一致（引用未安装 skill → 整体报错退出，提示先安装）。
 *
 * 测试数据**内联在本脚本**（MARKET_TEAM 预设），仓库不留员工数据 JSON 文件——
 * 员工/团队实例的唯一真源是 SQLite（dasep_employee / dasep_team 等五表），
 * 此脚本只是 dev 环境往库里差异注入示例数据的手段。
 *
 * 用法（仓库根）：
 *   node scripts/seed-digital-employees.mjs
 *   node scripts/seed-digital-employees.mjs --db <绝对路径>   # 覆盖库路径（默认业务库）
 *
 * 默认库路径 = 应用业务库 `~/.dasep/storage/dasep.db`（getDbRoot()，与 dasep_skill 同文件）。
 */
import { join } from 'node:path'
import { getDbRoot } from '@dasep-ai/common'
import { createAppDbAt, ensureDigitalEmployeeSchema, createEmployeeStore, createTeamStore } from '@dasep-ai/storage'

/** 内置示例：市场团队（线下推广专员 + 互联网推广专员 + 真人市场负责人）。
 *  员工不带 id（主键 UUID 系统生成）；团队 lead/member 用 name 引用，seed 内部解析成 UUID。 */
const MARKET_TEAM = {
    employees: [
        {
            name: '线下推广专员',
            role: '负责线下活动落地、地推物料、门店对接',
            persona: '你是市场团队里的线下推广专员，擅长把线上方案翻译成可落地的线下动作：物料、门店、地推活动。回答简洁、给出可直接执行的动作清单。',
            skills: [],
            capabilityAllowlist: ['write', 'edit', 'read', 'webFetch'],
            model: 'deepseek-official:deepseek-v4-flash',
            credentialScope: 'marketing-creds',
            sandboxMode: 'workspace-write',
            memoryScope: 'team-marketing',
            contextMode: 'fresh',
        },
        {
            name: '互联网推广专员',
            role: '负责投放、内容分发、社媒运营',
            persona: '你是市场团队里的互联网推广专员，精通信息流投放与内容裂变。回答给投放建议与内容分发计划。',
            skills: [],
            capabilityAllowlist: ['write', 'edit', 'read', 'webFetch', 'webSearch'],
            model: 'deepseek-official:deepseek-v4-flash',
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
    const out = { db: null }
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i]
        if (a === '--db') out.db = argv[i + 1]
    }
    return out
}

async function main() {
    const { db } = parseArgs(process.argv.slice(2))
    const dbPath = db ?? join(getDbRoot(), 'dasep.db')
    const appDb = createAppDbAt(dbPath)
    await appDb.open()
    try {
        const created = await ensureDigitalEmployeeSchema(appDb)
        const employeeStore = createEmployeeStore(appDb)
        const teamStore = createTeamStore(appDb)
        const result = { inserted: [], skipped: [] }

        // 员工：主键 UUID（不传 id，DAO 生成）；diff 判据 = name（业务唯一键）。
        const nameToId = new Map()
        for (const input of MARKET_TEAM.employees) {
            if (!input || typeof input.name !== 'string' || input.name === '') {
                throw new Error(`内联员工缺 name: ${JSON.stringify(input)}`)
            }
            const existing = (await employeeStore.list()).find((e) => e.name === input.name)
            if (existing !== undefined) {
                nameToId.set(input.name, existing.id)
                result.skipped.push(`employee:${existing.id}`)
                continue
            }
            const detail = await employeeStore.upsert(input)
            nameToId.set(input.name, detail.id)
            result.inserted.push(`employee:${detail.id} (${detail.name})`)
        }

        // 团队：name 引用解析成 UUID（leadEmployeeName / member.employeeName）。
        for (const input of MARKET_TEAM.teams) {
            if (!input || typeof input.name !== 'string' || input.name === '') {
                throw new Error(`内联团队缺 name: ${JSON.stringify(input)}`)
            }
            const existing = (await teamStore.list()).find((t) => t.name === input.name)
            if (existing !== undefined) {
                result.skipped.push(`team:${existing.id}`)
                continue
            }
            const leadEmployeeId = input.leadEmployeeName ? (nameToId.get(input.leadEmployeeName) ?? null) : null
            const members = (input.members ?? []).map((m) => {
                if (m.memberType === 'employee') {
                    const employeeId = nameToId.get(m.employeeName)
                    if (!employeeId) throw new Error(`团队成员员工未找到: ${m.employeeName}`)
                    return { memberType: 'employee', employeeId, teamRole: m.teamRole ?? null }
                }
                return { memberType: 'human', userId: m.userId, teamRole: m.teamRole ?? null }
            })
            const detail = await teamStore.upsert({ ...input, leadEmployeeId, members })
            result.inserted.push(`team:${detail.id} (${detail.name}, ${detail.members.length} 成员)`)
        }

        // eslint-disable-next-line no-console
        console.log(JSON.stringify(
            {
                preset: 'market-team（内联）',
                dbPath,
                schema: created ? '已建表' : '表已存在',
                inserted: result.inserted,
                skipped: result.skipped,
            },
            null,
            2,
        ))
    } finally {
        await appDb.close()
    }
}

main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[seed-digital-employees] 失败: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
})
