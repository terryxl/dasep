/**
 * 「审批通过 → **自动执行**」端到端冒烟（手动跑）。
 *
 * ```bash
 * cd dasep-desktop && node --experimental-strip-types tests/smoke-approval-auto.mjs
 * ```
 *
 * 与单测的分工：单测用假 store 验判定；本脚本走**真实**工具注册、真实闸门、
 * 真实 sqlite 落盘，只把数据根目录指到 `data/.tmp-approval-smoke`（跑完删除）——
 * 不碰用户 `~/.dasep`。
 *
 * 覆盖：
 *  1. 首次改级次 → 挂起建单（单据带 diff = 会改成什么、args = 完整入参）；
 *  2. 审批「通过」→ runner 自动执行（**用户不重发**）→ 数据真的变了 + 单据被标记消费；
 *  3. 再执行一次同一张单 → 不重复执行（一单一次）；
 *  4. 删除 → [unauthorized]，不建单。
 */

import { mkdirSync, rmSync } from 'node:fs'

const ROOT = 'E:/Project/dasep/dasep-desktop/data/.tmp-approval-smoke'
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })

const common = await import('dasep-common')
common.configureRoots({ dataRoot: ROOT })

const scenario = await import('../data/approval-scenarios.ts')
const BAL = scenario.APPROVAL_SCENARIO_TABLE
const ROW = scenario.APPROVAL_SCENARIO_ROW_ID

const storeMod = await import('../host/dasep-approval-store.ts')
await storeMod.apply()
const store = storeMod.getApprovalTaskStore()
if (store === null) throw new Error('审批 store 未就绪')

const plugin = await import('../host/dasep-mock-connector.ts')
const registered = new Map()
plugin.apply({
    tools: {
        register: (tool) => {
            registered.set(tool.name, tool)
        },
    },
})
console.log('已注册工具:', [...registered.keys()].join(', '))

const { queryTable } = await import('../data/table-query.ts')
const { executeApprovedTicket } = await import('../host/dasep-approval-runner.ts')
const levelOf = (id) => queryTable(BAL, { limit: 200 }).rows.find((r) => r.id === id)?.level
const exec = { agent: { id: 'sess-smoke' }, callId: 'call-1' }
const line = (t) => console.log(`\n── ${t} ──`)

line('① 改级次（应挂起等审批）')
console.log('改前 level =', levelOf(ROW))
try {
    await registered.get('dasep_table_update').execute(
        { table: BAL, id: ROW, patch: { level: 2 }, reason: '用户要求' },
        exec,
    )
    console.log('❌ 意外直接执行成功')
} catch (error) {
    console.log('抛出:', error.message.split('\n')[0])
}
console.log('改后 level（应仍为 1）=', levelOf(ROW))

const pending = await store.listPending()
const ticket = pending[0]
if (ticket === undefined) throw new Error('没有建单')
console.log('单号 =', ticket.ticketCode)
console.log('审批单 diff =', JSON.stringify(ticket.diff))
console.log('审批单 args =', JSON.stringify(ticket.args))

line('② 审批中心「通过」→ 自动执行（用户不重发）')
const approved = await store.updateStatus(
    ticket.taskId,
    {
        status: 'approved',
        decision: { by: 'user-zhang', at: new Date().toISOString(), outcome: 'approved', source: 'local', comment: '同意' },
        decisionSource: 'local',
    },
    ticket.revision,
)
console.log('裁决 =', approved)

const effect = await executeApprovedTicket(ticket.taskId)
console.log('执行结果 =', JSON.stringify(effect))
console.log('改后 level（应为 2）=', levelOf(ROW))

const after = await store.get(ticket.taskId)
console.log('单据 consumedAt =', after?.consumedAt ?? '(空)')

line('③ 同一张单再执行一次（应跳过）')
const again = await executeApprovedTicket(ticket.taskId)
console.log('结果 =', JSON.stringify(again))
console.log('level（应仍为 2）=', levelOf(ROW))

line('④ 删除（应无权限）')
try {
    await registered.get('dasep_table_delete').execute({ table: BAL, id: ROW }, exec)
    console.log('❌ 意外执行成功')
} catch (error) {
    console.log('抛出:', error.message.split('\n')[0])
}
console.log('待审单据数（应为 0）=', (await store.listPending()).length)

line('⑤ 前端列表取数（table/query 同一条路）')
const listed = queryTable(BAL, { limit: 200 })
const row = listed.rows.find((r) => r.id === ROW)
console.log('列表里 level =', row?.level, '| 该表共', listed.total, '行')

rmSync(ROOT, { recursive: true, force: true })
console.log('\n（临时数据根目录已清理）')
