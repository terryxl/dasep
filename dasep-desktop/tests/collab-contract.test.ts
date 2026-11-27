/**
 * P1(S29) + P2(S30) 增量测试：
 *  - collab-contract 纯函数（keepCollabTools 减法豁免 / check*Args 校验 / 协作协议段）；
 *  - dasep_employee 新列（kind / is_builtin / capability_tags）upsert→get round-trip；
 *  - 历史库补列幂等（ensure 二次执行不再报结构变更）。
 * 直读模块 collab-contract.ts 源码（node 22 原生 TS 类型剥离；零依赖文件）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
    EMPLOYEE_COLLAB_TOOL_IDS,
    EMPLOYEE_COLLAB_TOOL_SET,
    keepCollabTools,
    checkTaskReportArgs,
    checkTaskCompleteArgs,
    checkTeammateMessageArgs,
    checkTeamChatSayArgs,
    checkTaskDelegateArgs,
    buildCollabProtocolSection,
} from '../../dasep-modules/dasep-employee/backend/dist/collab-contract.js'
import { ensureDigitalEmployeeSchema, createEmployeeStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt, type IAppDb } from '@dasep-ai/storage'

// ---------------------------------------------------------------------------
// collab-contract 纯函数
// ---------------------------------------------------------------------------

test('keepCollabTools：从 deny 结果里保住协作工具，其余保留', () => {
    const deny = ['shell', 'task_report', 'workflow', 'team_chat_say', 'web_fetch']
    const kept = keepCollabTools(deny)
    assert.deepEqual(kept.sort(), ['shell', 'web_fetch', 'workflow'])
    for (const id of EMPLOYEE_COLLAB_TOOL_IDS) {
        assert.equal(kept.includes(id), false, `协作工具 ${id} 必须被豁免`)
    }
})

test('keepCollabTools：无协作工具时原样返回；常量集合覆盖 9 工具', () => {
    assert.deepEqual(keepCollabTools(['a', 'b']), ['a', 'b'])
    // 7 → 8：2026-11-22 加了 task_delegate；8 → 9：2026-11-27 加 routine_manage。
    assert.equal(EMPLOYEE_COLLAB_TOOL_SET.size, 9)
    assert.equal(EMPLOYEE_COLLAB_TOOL_SET.has('routine_manage'), true)
})

test('checkTaskReportArgs：taskId/note 必填；stage/error 可选；空参给可行动提示', () => {
    const bad = checkTaskReportArgs({})
    assert.equal(bad.ok, false)
    if (!bad.ok) assert.match(bad.error, /taskId/)
    const ok = checkTaskReportArgs({ taskId: ' t1 ', note: ' 初稿完成 ', stage: ' 评审 ', error: '素材缺失 ' })
    assert.equal(ok.ok, true)
    if (ok.ok) {
        assert.equal(ok.value.taskId, 't1')
        assert.equal(ok.value.note, '初稿完成')
        assert.equal(ok.value.stage, '评审')
        assert.equal(ok.value.error, '素材缺失')
    }
})

test('checkTaskCompleteArgs / checkTeammateMessageArgs / checkTeamChatSayArgs：必填与长度上限', () => {
    assert.equal(checkTaskCompleteArgs({ taskId: 't' }).ok, false)
    const done = checkTaskCompleteArgs({ taskId: 't', summary: '已交付' })
    assert.equal(done.ok, true)
    assert.equal(checkTeammateMessageArgs({ toName: '内容运营' }).ok, false)
    const long = checkTeammateMessageArgs({ toName: 'a', content: 'x'.repeat(2001) })
    assert.equal(long.ok, false)
    const say = checkTeamChatSayArgs({ content: '同步进展' })
    assert.equal(say.ok, true)
    if (say.ok) assert.equal(say.value.teamName, undefined)
})

test('checkTaskDelegateArgs：必填校验；mode 缺省 assist；forward/assist 归一；note 长度上限', () => {
    assert.equal(checkTaskDelegateArgs({}).ok, false)
    assert.equal(checkTaskDelegateArgs({ taskId: 't1' }).ok, false)
    const ok = checkTaskDelegateArgs({ taskId: ' t1 ', toName: ' 内容运营 ', note: ' 请补一版配图 ' })
    assert.equal(ok.ok, true)
    if (ok.ok) {
        assert.equal(ok.value.taskId, 't1')
        assert.equal(ok.value.toName, '内容运营')
        assert.equal(ok.value.mode, 'assist')
    }
    const fwd = checkTaskDelegateArgs({ taskId: 't2', toName: '张三', mode: 'forward' })
    assert.equal(fwd.ok, true)
    if (fwd.ok) assert.equal(fwd.value.mode, 'forward')
    const long = checkTaskDelegateArgs({ taskId: 't3', toName: '李四', note: 'x'.repeat(2001) })
    assert.equal(long.ok, false)
})

test('buildCollabProtocolSection：含团队、成员（Lead/真人标注）与三条协作规则', () => {
    const section = buildCollabProtocolSection({
        teams: ['市场团队'],
        teammates: [
            { name: '系统协调者', kind: 'employee', isLead: true },
            { name: '内容运营', kind: 'employee', isLead: false },
            { name: 'user:abc', kind: 'human', isLead: false },
        ],
    })
    assert.equal(section.title, 'dasep:employee-collab')
    assert.match(section.text, /市场团队/)
    assert.match(section.text, /系统协调者（Lead）/)
    assert.match(section.text, /user:abc（真人）/)
    assert.match(section.text, /task_report/)
    assert.match(section.text, /teammate_message/)
    assert.match(section.text, /team_chat_say/)
})

// ---------------------------------------------------------------------------
// P1(S29)：新列 round-trip + 补列幂等
// ---------------------------------------------------------------------------

let dir: string
let db: IAppDb

test.before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dasep-collab-p1p2-'))
    db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
})

test.after(async () => {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
})

test('P1 round-trip：kind/isBuiltin/capabilityTags upsert→get；缺省 worker/false/[]', async () => {
    const store = createEmployeeStore(db)
    const plain = await store.upsert({ name: `普通员工-${Date.now()}` })
    assert.equal(plain.kind, 'worker')
    assert.equal(plain.isBuiltin, false)
    assert.deepEqual(plain.capabilityTags, [])

    const lead = await store.upsert({
        name: `系统协调者-${Date.now()}`,
        kind: 'lead',
        isBuiltin: true,
        capabilityTags: [' 协调 ', '任务分解', '协调'],
    })
    assert.equal(lead.kind, 'lead')
    assert.equal(lead.isBuiltin, true)
    assert.deepEqual(lead.capabilityTags, ['协调', '任务分解'])

    // patch 语义：不传保留旧值；tags 去重 trim（name 必填——DAO 契约，patch 也须带）
    const patched = await store.upsert({ id: lead.id, name: lead.name, role: '更新角色' })
    assert.equal(patched.kind, 'lead')
    assert.equal(patched.isBuiltin, true)
    assert.deepEqual(patched.capabilityTags, ['协调', '任务分解'])
    // DAO 层 remove 不拦内置（内置不可删的判定在 RPC 层），字段随行删除正常。
    assert.equal(await store.remove(plain.id), true)
})

test('P1 幂等：ensure 二次执行返回 false（结构已完整）；脏 capability_tags 读路径归一 []', async () => {
    const changed = await ensureDigitalEmployeeSchema(db)
    assert.equal(changed, false)
    // 脏 JSON 不炸读路径
    await db.exec("UPDATE dasep_employee SET capability_tags = 'not-json' WHERE name LIKE '系统协调者-%'")
    const store = createEmployeeStore(db)
    const all = await store.list()
    const dirty = all.find((e) => e.name.startsWith('系统协调者-'))
    assert.ok(dirty !== undefined)
    assert.deepEqual(dirty.capabilityTags, [])
})
