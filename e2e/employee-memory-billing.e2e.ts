/**
 * 数字员工 E2E · §35 记忆计费与推理链路 token 统计（TC-193 / TC-194）
 *
 * 能零模型跑的部分：记忆面成本聚合 `memoryCost` 是**只读聚合**（按
 * month × 员工 × 团队 × action 汇总 `dasep_audit` 里的 `memory/*` 事件），所以可以用
 * 「造等价审计行 → 调聚合 → 核对合计」的方式验口径正确性，不需要真触发摘要 / 蒸馏 / 检索。
 *
 * 真触发三类事件（summarize / distill / retrieve）本身要模型轮次 → 留 fixme。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { createTestEmployee, disposeEmployee, execDb, rpc, rpcExpectFail } from './support/dasep'

interface MemoryCostRow {
  month: string
  employeeId: string | null
  teamId: string | null
  action: string
  inputTokens: number
  outputTokens: number
  calls: number
}

const REPO_ROOT = join(__dirname, '..')

/** 本地月桶（`strftime('%Y-%m', …, 'localtime')` 同口径，测试进程与 DSH 同机同区）。 */
function localMonth(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

/** 造一条记忆类审计行（等价于 `auditStore.record` 写下的记忆计费事件）。 */
function seedMemoryAudit(opts: {
  employeeId: string
  teamId?: string | null
  action: string
  inputTokens: number
  outputTokens: number
  atMs?: number
  detailExtra?: Record<string, unknown>
}): string {
  const id = randomUUID()
  execDb(
    `INSERT INTO dasep_audit (id, actor_kind, employee_id, user_id, team_id, action, target, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      'employee',
      opts.employeeId,
      '',
      opts.teamId ?? null,
      opts.action,
      'e2e-memory-billing',
      JSON.stringify({ inputTokens: opts.inputTokens, outputTokens: opts.outputTokens, ...(opts.detailExtra ?? {}) }),
      opts.atMs ?? Date.now(),
    ],
  )
  return id
}

test('TC-194 月度聚合：同月同员工同 action 合并计数、token 求和、非 memory 事件不计入', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 记忆计费' })
  const teamId = null
  const month = localMonth()

  try {
    // 造数：同月检索 2 次（合并）+ 摘要 1 次（单独一类）+ 一条非 memory 审计（必须被过滤）
    seedMemoryAudit({ employeeId: emp.id, teamId, action: 'memory/retrieve', inputTokens: 100, outputTokens: 20 })
    seedMemoryAudit({ employeeId: emp.id, teamId, action: 'memory/retrieve', inputTokens: 300, outputTokens: 60 })
    seedMemoryAudit({
      employeeId: emp.id,
      teamId,
      action: 'memory/summarize',
      inputTokens: 500,
      outputTokens: 80,
      detailExtra: { kind: 'long-message', chars: 1800 },
    })
    execDb(
      `INSERT INTO dasep_audit (id, actor_kind, employee_id, user_id, team_id, action, target, detail_json, created_at)
       VALUES (?, 'human', NULL, '', NULL, 'team/admin-upsert', 'e2e-memory-billing', '{}', ?)`,
      [randomUUID(), Date.now()],
    )

    const rows = await rpc<MemoryCostRow[]>(request, 'memoryCost', { employeeId: emp.id, month })

    // ① 类别不串：恰好两类，且都是 memory/*
    const actions = rows.map((r) => r.action).sort()
    expect(actions, '记忆计费聚合出现非预期类别（memory/* 之外的事件被算进来了）').toEqual([
      'memory/retrieve',
      'memory/summarize',
    ])

    // ② 同类合并：retrieve 两次 → 1 行、calls=2、token 求和
    const retrieve = rows.find((r) => r.action === 'memory/retrieve')!
    expect(retrieve.calls, '同类事件没有合并计数').toBe(2)
    expect(retrieve.inputTokens, 'inputTokens 没有求和').toBe(400)
    expect(retrieve.outputTokens, 'outputTokens 没有求和').toBe(80)

    // ③ 不同类别分开计
    const summarize = rows.find((r) => r.action === 'memory/summarize')!
    expect(summarize.calls).toBe(1)
    expect(summarize.inputTokens).toBe(500)
    expect(summarize.outputTokens).toBe(80)

    // ④ 月份桶正确
    for (const r of rows) expect(r.month, '月份桶不是本地月').toBe(month)
    expect(rows.every((r) => r.employeeId === emp.id), '聚合把员工串了').toBe(true)

    // ⑤ 上个月查不到（月份过滤真的在切桶，不是全量返回）
    const prev = new Date()
    prev.setMonth(prev.getMonth() - 1)
    const prevMonth = localMonth(prev)
    if (prevMonth !== month) {
      const prevRows = await rpc<MemoryCostRow[]>(request, 'memoryCost', { employeeId: emp.id, month: prevMonth })
      expect(prevRows.length, '月份过滤失效：上个月居然查到了当月造的事件').toBe(0)
    }

    // ⑥ action 精确过滤（成本页按类别看单列时用）
    const onlyRetrieve = await rpc<MemoryCostRow[]>(request, 'memoryCost', {
      employeeId: emp.id,
      action: 'memory/summarize',
    })
    expect(onlyRetrieve.length).toBe(1)
    expect(onlyRetrieve[0]!.action).toBe('memory/summarize')

    // ⑦ 非法 month 被硬拒（不是静默忽略）
    const err = await rpcExpectFail(request, 'memoryCost', { employeeId: emp.id, month: '2026-13' })
    expect(err, '非法 month 没有报错').toMatch(/month 必须为 YYYY-MM 形式/)
  } finally {
    execDb(`DELETE FROM dasep_audit WHERE target = 'e2e-memory-billing'`)
    await disposeEmployee(request, emp.id)
  }

  test.info().annotations.push({
    type: 'known-gap',
    description:
      'TC-194 第 2/3 点（推理链路「第 N 轮问答 · 输入 X.XXk / 输出 Y.YY tok」两处标题、真实 usage 与估算值区分展示）需要真实模型轮次与 UI，本用例只覆盖第 1 点（月度聚合口径）+ 第 4 点的源码同源检查（见 TC-193 旁的同源断言）。',
  })
})

test('TC-194b 双端推理链路标题同源（共用 utils/turn-token-summary.ts）', async () => {
  // 文档口径：主程序与员工端「第 N 轮问答」标题共用同一份 token 汇总实现，不能各写一套。
  const utilPath = join(REPO_ROOT, 'dasep-common', 'src', 'utils', 'turn-token-summary.ts')
  expect(existsSync(utilPath), '找不到 utils/turn-token-summary.ts（双端共用的 token 汇总实现）').toBe(true)
  assertTokenSummarySource(utilPath)

  // 「双端共用」的判据是它从公共面再导出（`dasep-common/src/ui/index.ts`），两端都从公共面取，
  // 而不是各写一套 —— 可见的两个消费者文件本身不写文件名，所以断公共面入口。
  const uiBarrel = readFileSync(join(REPO_ROOT, 'dasep-common', 'src', 'ui', 'index.ts'), 'utf8')
  expect(uiBarrel, '公共面没有导出 turn-token-summary（双端各写一套的风险）').toMatch(/turn-token-summary/)

  test.info().annotations.push({
    type: 'known-gap',
    description:
      '「第 N 轮问答 · 输入 X.XXk / 输出 Y.YY tok」的数值正确性与「真实 usage / 估算」区分展示需要真实模型轮次，本条只验「单一实现 + 公共面再导出」这一结构口径。',
  })
})

/** 读源码断言：该文件确实承担「第 N 轮问答」标题的 token 汇总（含输入/输出 token 字段）。 */
function assertTokenSummarySource(file: string): void {
  const src = readFileSync(file, 'utf8')
  expect(src, 'token 汇总实现里没有输入/输出 token 字段').toMatch(/inputTokens|input_tokens|promptTokens/i)
  expect(src, 'token 汇总实现里没有输出 token 字段').toMatch(/outputTokens|output_tokens|completionTokens/i)
}

test.fixme('TC-193 记忆面计费三类事件真触发（summarize / distill / retrieve）', async () => {
  // 三类事件只能由真实轮次产生：群聊摘要（超窗触发 LLM）、员工单聊自动蒸馏、检索注入开检索对话。
  // 聚合口径（detail_json 的 inputTokens/outputTokens 是否被算进月度合计）已由 TC-194 覆盖；
  // 本条的剩余部分是「事件真的会被写出来、kind 不串、无 usage 时走估算口径」，等 E2E_WITH_MODEL。
})
