/**
 * 存储层集成测试：dasep_employee 五表建表 + EmployeeStore/TeamStore DAO
 * （upsert 事务 / skill 引用硬拒 / 关联表全量替换 / 团队 CRUD / 级联删除）。
 *
 * 跑在**临时库**（os.tmpdir 下唯一目录），不碰真实 ~/.dasep/storage/dasep.db。
 * import：dasep-common 经 dasep-desktop/node_modules 软链；dasep-storage 同规则。
 * 跑法：`node --test dasep-desktop/tests/digital-employee-store.test.ts`（需先 build:common + build:storage）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EmployeeDetail, TeamDetail } from '../../dasep-modules/dasep-employee/backend/dist/domain/index.js'
import { ensureDigitalEmployeeSchema, createEmployeeStore, createTeamStore, createEmployeeSessionStore, createMailboxStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt, ensureSkillSchema, createSkillStore } from '@dasep-ai/storage'

/**
 * Windows 上 SQLite WAL 的 -wal/-shm 句柄在 db.close() 后可能延迟释放 → rmSync 偶发 EBUSY。
 * 同步重试（Atomics.wait 小睡），避免测试本身失败误报为存储实现问题。
 */
function cleanup(dir: string): void {
  const nap = new Int32Array(new SharedArrayBuffer(4))
  for (let i = 0; i < 8; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      Atomics.wait(nap, 0, 0, 60)
    }
  }
}

const TABLE_NAMES = [
  'dasep_employee',
  'dasep_employee_skill',
  'dasep_employee_capability',
  'dasep_team',
  'dasep_team_member',
  'dasep_employee_session',
  'dasep_roster_name',
] as const

test('schema：首次建表 true，重复调用 false（幂等）；五表齐全', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-schema-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    const first = await ensureDigitalEmployeeSchema(db)
    const second = await ensureDigitalEmployeeSchema(db)
    assert.equal(first, true)
    assert.equal(second, false)
    const rows = await db.query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN (${TABLE_NAMES.map(() => '?').join(',')})`,
      [...TABLE_NAMES],
    )
    assert.equal(rows.length, TABLE_NAMES.length)
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('employee upsert：写读回（skill/能力关联 + 白名单全量替换）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureSkillSchema(db)
    await ensureDigitalEmployeeSchema(db)
    const skillStore = createSkillStore(db)
    await skillStore.upsert({
      name: 'market-campaign',
      description: '市场 campaign skill',
      enabled: true,
    } as Parameters<typeof skillStore.upsert>[0])

    const employeeStore = createEmployeeStore(db)
    const created = await employeeStore.upsert({
      id: '11111111-1111-4111-8111-111111111111',
      name: '线下推广专员',
      role: '负责线下活动落地',
      persona: '你是线下推广专员……',
      skills: ['market-campaign'],
      capabilityAllowlist: ['write', 'edit', 'read'],
      credentialScope: 'marketing-creds',
    })
    assert.equal(created.id, '11111111-1111-4111-8111-111111111111')
    assert.deepEqual(created.skills, ['market-campaign'])
    assert.deepEqual(created.capabilityAllowlist, ['edit', 'read', 'write']) // 确定性：按工具名字母序
    assert.equal(created.status, 'active')

    // 白名单全量替换：第二次 upsert 换 skill/能力
    const updated = await employeeStore.upsert({
      id: '11111111-1111-4111-8111-111111111111',
      name: '线下推广专员',
      skills: [],
      capabilityAllowlist: ['read'],
    })
    assert.deepEqual(updated.skills, [])
    assert.deepEqual(updated.capabilityAllowlist, ['read'])
    assert.equal(updated.role, '负责线下活动落地') // 未传字段保留旧值

    const got = await employeeStore.get('11111111-1111-4111-8111-111111111111')
    assert.ok(got)
    assert.equal(got.name, '线下推广专员')
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('employee upsert：skill 引用硬拒（未安装/未启用 → 抛错带缺失列表）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-hardreject-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureSkillSchema(db)
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)

    await assert.rejects(
      employeeStore.upsert({ id: '44444444-4444-4444-8444-444444444444', name: 'E1', skills: ['not-installed'], capabilityAllowlist: [] }),
      /skill 引用未安装或未启用: not-installed/,
    )

    // 已安装但 disabled=0 → 仍算缺失
    const skillStore = createSkillStore(db)
    await skillStore.upsert({
      name: 'disabled-skill',
      description: 'd',
      enabled: false,
    } as Parameters<typeof skillStore.upsert>[0])
    await assert.rejects(
      employeeStore.upsert({ id: '55555555-5555-4555-8555-555555555555', name: 'E2', skills: ['disabled-skill'], capabilityAllowlist: [] }),
      /disabled-skill/,
    )
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('employee remove：级联删关联表；团队 lead 置空、成员行删', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-cascade-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const teamStore = createTeamStore(db)

    await employeeStore.upsert({ id: '22222222-2222-4222-8222-222222222222', name: 'Lead', capabilityAllowlist: ['read'] })
    await employeeStore.upsert({ id: '33333333-3333-4333-8333-333333333333', name: 'Member', capabilityAllowlist: ['read'] })
    await teamStore.upsert({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      name: '团队A',
      leadEmployeeId: '22222222-2222-4222-8222-222222222222',
      members: [
        { memberType: 'employee', employeeId: '22222222-2222-4222-8222-222222222222', teamRole: 'Lead' },
        { memberType: 'employee', employeeId: '33333333-3333-4333-8333-333333333333', teamRole: '成员' },
      ],
    })

    // 删除 lead：lead_employee_id SET NULL + team_member 行级联删
    const removed = await employeeStore.remove('22222222-2222-4222-8222-222222222222')
    assert.equal(removed, true)
    const team = await teamStore.get('cccccccc-cccc-4ccc-8ccc-cccccccccccc')
    assert.ok(team)
    assert.equal(team.leadEmployeeId, null)
    assert.equal(team.leadName, null)
    assert.ok(!team.members.some((m) => m.employeeId === '22222222-2222-4222-8222-222222222222'))
    assert.ok(team.members.some((m) => m.employeeId === '33333333-3333-4333-8333-333333333333'))

    // 重复删幂等
    assert.equal(await employeeStore.remove('22222222-2222-4222-8222-222222222222'), false)
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('employee setStatus：active → disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-status-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    await employeeStore.upsert({ id: '44444444-4444-4444-8444-444444444444', name: 'E1', capabilityAllowlist: [] })
    const disabled = await employeeStore.setStatus('44444444-4444-4444-8444-444444444444', 'disabled')
    assert.ok(disabled)
    assert.equal(disabled.status, 'disabled')
    assert.equal(await employeeStore.setStatus('missing', 'disabled'), undefined)
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('team upsert：引用校验（lead 不存在 / 成员员工不存在 / 真人缺 userId 均拒）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-teamref-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const teamStore = createTeamStore(db)

    await assert.rejects(
      teamStore.upsert({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'T1', leadEmployeeId: 'nobody' }),
      /lead 引用的员工不存在: nobody/,
    )
    await assert.rejects(
      teamStore.upsert({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', name: 'T2', members: [{ memberType: 'employee', employeeId: 'nobody' }] }),
      /团队成员引用的员工不存在: nobody/,
    )
    await assert.rejects(
      teamStore.upsert({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', name: 'T3', members: [{ memberType: 'human', userId: '' }] }),
      /真人成员必须提供 userId/,
    )
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('team upsert + addMember/removeMember：详情含成员与 lead 名', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-team-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const teamStore = createTeamStore(db)

    await employeeStore.upsert({ id: '99999999-9999-4999-8999-999999999999', name: '线下推广专员', capabilityAllowlist: [] })
    await employeeStore.upsert({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: '互联网推广专员', capabilityAllowlist: [] })

    const created: TeamDetail = await teamStore.upsert({
      id: '12345678-1234-4123-8123-123456789abc',
      name: '市场团队',
      leadEmployeeId: '99999999-9999-4999-8999-999999999999',
      routingPolicy: { strategy: 'capability-match' },
      members: [
        { memberType: 'employee', employeeId: '99999999-9999-4999-8999-999999999999', teamRole: '线下推广' },
        { memberType: 'human', userId: 'u_owner', teamRole: '市场负责人' },
      ],
    })
    assert.equal(created.leadName, '线下推广专员')
    assert.equal(created.members.length, 2)
    assert.ok(created.members.some((m) => m.memberType === 'human' && m.userId === 'u_owner'))

    const afterAdd = await teamStore.addMember('12345678-1234-4123-8123-123456789abc', { memberType: 'employee', employeeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', teamRole: '互联网推广' })
    assert.equal(afterAdd.members.length, 3)

    const afterRemove = await teamStore.removeMember('12345678-1234-4123-8123-123456789abc', 'employee', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    assert.equal(afterRemove.members.length, 2)
    assert.ok(!afterRemove.members.some((m) => m.employeeId === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))

    // 同一成员重复 add：UNIQUE 约束 → 拒绝
    await assert.rejects(
      teamStore.addMember('12345678-1234-4123-8123-123456789abc', { memberType: 'employee', employeeId: '99999999-9999-4999-8999-999999999999', teamRole: '线下推广' }),
    )

    // 团队列表含 lead 名
    const all = await teamStore.list()
    assert.equal(all.length, 1)
    assert.equal(all[0]?.leadName, '线下推广专员')

    // 员工列表带 team 关联（未直接暴露，但 remove team 后员工仍在）
    const removedTeam = await teamStore.remove('12345678-1234-4123-8123-123456789abc')
    assert.equal(removedTeam, true)
    assert.equal((await employeeStore.get('99999999-9999-4999-8999-999999999999'))?.name, '线下推广专员')
    await db.close()
  } finally {
    cleanup(dir)
  }
})

// ---------------------------------------------------------------------------
// S6 员工会话映射（dasep_employee_session）
// ---------------------------------------------------------------------------

test('employee session：record / getActive / close / listByEmployee / getBySession', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-session-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const sessionStore = createEmployeeSessionStore(db)
    await employeeStore.upsert({ id: '99999999-9999-4999-8999-999999999999', name: '线下推广专员', capabilityAllowlist: [] })

    const rec = await sessionStore.record('99999999-9999-4999-8999-999999999999', 'session-11111111-aaaa-4b2c-8d3e-9f10e1a2b3c4', 'chat')
    assert.equal(rec.sessionId, 'session-11111111-aaaa-4b2c-8d3e-9f10e1a2b3c4')
    assert.equal(rec.status, 'active')
    assert.equal(rec.chatKind, 'chat')

    // getActive 幂等取回（可继续）
    const active = await sessionStore.getActive('99999999-9999-4999-8999-999999999999', 'chat')
    assert.ok(active)
    assert.equal(active.sessionId, rec.sessionId)

    // 同维度重复 record = 覆盖当前会话（换会话显式；防御在服务层：active 存在时不会 record）
    await sessionStore.record('99999999-9999-4999-8999-999999999999', 'session-22222222-bbbb-4c3d-9e4f-5a6b7c8d9e0f', 'chat')
    const again = await sessionStore.getActive('99999999-9999-4999-8999-999999999999', 'chat')
    assert.ok(again)
    assert.equal(again.sessionId, 'session-22222222-bbbb-4c3d-9e4f-5a6b7c8d9e0f')
    assert.equal(again.status, 'active')

    // 反查（S8 冷恢复 / mailbox 路由）：当前会话（覆盖后 = 2222）
    const bySession = await sessionStore.getBySession('session-22222222-bbbb-4c3d-9e4f-5a6b7c8d9e0f')
    assert.ok(bySession)
    assert.equal(bySession.employeeId, '99999999-9999-4999-8999-999999999999')

    // close 后不再被幂等复用；getActive 返回 undefined
    const closed = await sessionStore.close('99999999-9999-4999-8999-999999999999', 'chat')
    assert.ok(closed)
    assert.equal(closed.status, 'closed')
    assert.equal(await sessionStore.getActive('99999999-9999-4999-8999-999999999999', 'chat'), undefined)

    // listByEmployee 含 closed 行
    const all = await sessionStore.listByEmployee('99999999-9999-4999-8999-999999999999')
    assert.equal(all.length, 1)
    assert.equal(all[0]?.status, 'closed')
    await db.close()
  } finally {
    cleanup(dir)
  }
})

// S21 真人参与④：叫停/恢复（interrupted_at 写/清；会话不存在或已关闭拒绝）
// ---------------------------------------------------------------------------

test('employee session S21：setInterrupted 叫停/恢复；closed 会话拒绝；getActive 带中断标记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-interrupt-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const sessionStore = createEmployeeSessionStore(db)
    await employeeStore.upsert({ id: '99999999-9999-4999-8999-999999999999', name: '线下推广专员', capabilityAllowlist: [] })

    // 未建会话 → 叫停拒绝（先 openChat 建会话）
    await assert.rejects(
      () => sessionStore.setInterrupted('99999999-9999-4999-8999-999999999999', 'chat', Date.now()),
      /会话不存在/,
    )

    await sessionStore.record('99999999-9999-4999-8999-999999999999', 'session-11111111-aaaa-4b2c-8d3e-9f10e1a2b3c4', 'chat')
    // 叫停：interruptedAt 写时间戳；getActive 透出
    const at = Date.now()
    const interrupted = await sessionStore.setInterrupted('99999999-9999-4999-8999-999999999999', 'chat', at)
    assert.ok(interrupted)
    assert.ok(interrupted.interruptedAt !== null)
    assert.ok(interrupted.interruptedAt >= at)
    const active = await sessionStore.getActive('99999999-9999-4999-8999-999999999999', 'chat')
    assert.ok(active)
    assert.equal(active.interruptedAt, interrupted.interruptedAt)

    // 恢复：清空
    const resumed = await sessionStore.setInterrupted('99999999-9999-4999-8999-999999999999', 'chat', null)
    assert.ok(resumed)
    assert.equal(resumed.interruptedAt, null)

    // closed 会话拒绝叫停/恢复
    await sessionStore.close('99999999-9999-4999-8999-999999999999', 'chat')
    await assert.rejects(
      () => sessionStore.setInterrupted('99999999-9999-4999-8999-999999999999', 'chat', Date.now()),
      /已关闭/,
    )
    await assert.rejects(
      () => sessionStore.setInterrupted('99999999-9999-4999-8999-999999999999', 'chat', null),
      /已关闭/,
    )
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('employee session：员工删除级联删会话映射；sessionId 校验', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-session-cascade-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const sessionStore = createEmployeeSessionStore(db)
    await employeeStore.upsert({ id: '99999999-9999-4999-8999-999999999999', name: '线下推广专员', capabilityAllowlist: [] })
    await sessionStore.record('99999999-9999-4999-8999-999999999999', 'session-33333333-cccc-4d3e-9f4a-5b6c7d8e9f01', 'chat')

    // 非法 sessionId 拒绝（路径穿越/脏 id 防护）
    await assert.rejects(
      sessionStore.record('99999999-9999-4999-8999-999999999999', '../../evil', 'chat'),
      /会话 id 非法/,
    )

    await employeeStore.remove('99999999-9999-4999-8999-999999999999')
    assert.equal(await sessionStore.getActive('99999999-9999-4999-8999-999999999999', 'chat'), undefined)
    assert.equal(await sessionStore.getBySession('session-33333333-cccc-4d3e-9f4a-5b6c7d8e9f01'), undefined)
    await db.close()
  } finally {
    cleanup(dir)
  }
})

// ---------------------------------------------------------------------------
// S9 名字永久不复用（dasep_roster_name：删除登记 → 同名重建拒绝）
// ---------------------------------------------------------------------------

test('S9 roster name：员工删除后同 id 重建被拒（永久不复用）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-nameclaim-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    await employeeStore.upsert({ id: '77777777-7777-4777-8777-777777777777', name: '推广专员', capabilityAllowlist: [] })
    assert.equal(await employeeStore.remove('77777777-7777-4777-8777-777777777777'), true)
    // 同 id 同名重建 → 占用方（已删的 promoter）≠ 本次 id → 拒
    await assert.rejects(
      employeeStore.upsert({ id: '77777777-7777-4777-8777-777777777777', name: '推广专员', capabilityAllowlist: [] }),
      /永久占用/,
    )
    // 换 id 但同名 → 同样拒
    await assert.rejects(
      employeeStore.upsert({ id: '88888888-8888-4888-8888-888888888888', name: '推广专员', capabilityAllowlist: [] }),
      /永久占用/,
    )
    // 换名字 → 允许
    const fresh = await employeeStore.upsert({ id: '88888888-8888-4888-8888-888888888888', name: '推广专员2', capabilityAllowlist: [] })
    assert.equal(fresh.name, '推广专员2')
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('S9 roster name：未删除时同名自身更新允许；重复删除幂等', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-nameclaim-self-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    await employeeStore.upsert({ id: '44444444-4444-4444-8444-444444444444', name: '员工一', capabilityAllowlist: [] })
    // 同名同 id 更新（未删除，无占用）→ 允许
    const updated = await employeeStore.upsert({ id: '44444444-4444-4444-8444-444444444444', name: '员工一', role: '新角色', capabilityAllowlist: [] })
    assert.equal(updated.role, '新角色')
    assert.equal(await employeeStore.remove('44444444-4444-4444-8444-444444444444'), true)
    // 重复删：名字已登记，但主体不存在 → 幂等 false（不重复登记/报错）
    assert.equal(await employeeStore.remove('44444444-4444-4444-8444-444444444444'), false)
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('S9 roster name：团队删除后同名重建被拒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-teamnameclaim-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const teamStore = createTeamStore(db)
    await employeeStore.upsert({ id: '22222222-2222-4222-8222-222222222222', name: 'Lead', capabilityAllowlist: [] })
    await teamStore.upsert({ id: 'abcdef01-2345-4abc-8def-0123456789ab', name: '市场团队', leadEmployeeId: '22222222-2222-4222-8222-222222222222' })
    assert.equal(await teamStore.remove('abcdef01-2345-4abc-8def-0123456789ab'), true)
    await assert.rejects(
      teamStore.upsert({ id: 'abcdef01-2345-4abc-8def-0123456789ab', name: '市场团队', leadEmployeeId: '22222222-2222-4222-8222-222222222222' }),
      /永久占用/,
    )
    await assert.rejects(
      teamStore.upsert({ id: 'fedcba98-7654-4fed-8cba-9876543210fe', name: '市场团队', leadEmployeeId: '22222222-2222-4222-8222-222222222222' }),
      /永久占用/,
    )
    // 换名允许
    const fresh = await teamStore.upsert({ id: 'fedcba98-7654-4fed-8cba-9876543210fe', name: '新市场团队', leadEmployeeId: '22222222-2222-4222-8222-222222222222' })
    assert.equal(fresh.name, '新市场团队')
    await db.close()
  } finally {
    cleanup(dir)
  }
})

// ---------------------------------------------------------------------------
// S11 持久 mailbox（dasep_mailbox：enqueue 落盘 / 投递幂等 / 崩溃恢复）
// ---------------------------------------------------------------------------

test('S11 mailbox：enqueue 落盘 + markDelivered 幂等（不重）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-mailbox-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const mailbox = createMailboxStore(db)

    const m1 = await mailbox.enqueue({ mailbox: '99999999-9999-4999-8999-999999999999', sender: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'task', payload: '{"action":"run"}' })
    assert.match(m1.id, /^mailbox-/)
    assert.equal(m1.mailbox, '99999999-9999-4999-8999-999999999999')
    assert.equal(m1.state, 'queued')
    assert.equal(await mailbox.countPending('99999999-9999-4999-8999-999999999999'), 1)

    // 投递确认：第一次 true（本次投递），重复调用 false（已投不重投 = 不重）
    assert.equal(await mailbox.markDelivered(m1.id), true)
    assert.equal(await mailbox.markDelivered(m1.id), false)
    assert.equal(await mailbox.countPending('99999999-9999-4999-8999-999999999999'), 0)
    const history = await mailbox.listByMailbox('99999999-9999-4999-8999-999999999999')
    assert.equal(history.length, 1)
    assert.equal(history[0]?.state, 'delivered')
    assert.ok(history[0]?.deliveredAt)

    // 校验：非法 payload / 超限拒绝
    await assert.rejects(mailbox.enqueue({ mailbox: '99999999-9999-4999-8999-999999999999', sender: 's', payload: 'not-json' }), /合法 JSON/)
    await assert.rejects(mailbox.enqueue({ mailbox: '99999999-9999-4999-8999-999999999999', sender: 's', payload: 'x'.repeat(65537) }), /上限 65536/)
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('S11 mailbox：崩溃恢复 = queued 重投、delivered 排除（不丢不重）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-mailbox-recover-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const mailbox = createMailboxStore(db)

    // 投递前崩溃：一条 queued（未投）、一条已投
    const mQueued = await mailbox.enqueue({ mailbox: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sender: '99999999-9999-4999-8999-999999999999', payload: '{"msg":"未投递"}' })
    const mDelivered = await mailbox.enqueue({ mailbox: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sender: '99999999-9999-4999-8999-999999999999', payload: '{"msg":"已投递"}' })
    assert.equal(await mailbox.markDelivered(mDelivered.id), true)
    // 模拟崩溃：关库重开（同文件），pendingAfterRestart 从磁盘恢复
    await db.close()
    const db2 = createAppDbAt(join(dir, 'test.db'))
    await db2.open()
    const mailbox2 = createMailboxStore(db2)

    const candidates = await mailbox2.pendingAfterRestart()
    assert.deepEqual(candidates.map((m) => m.id), [mQueued.id]) // 只有未投的 queued
    // 重投候选再次投递成功，且不重复投已投过的
    assert.equal(await mailbox2.markDelivered(mQueued.id), true)
    assert.equal(await mailbox2.markDelivered(mDelivered.id), false)
    assert.equal((await mailbox2.pendingAfterRestart()).length, 0)
    await db2.close()
  } finally {
    cleanup(dir)
  }
})

test('S11 mailbox：pending 上限 64 拒绝入队', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-mailbox-cap-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const mailbox = createMailboxStore(db)
    for (let i = 0; i < 64; i += 1) {
      await mailbox.enqueue({ mailbox: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', sender: '99999999-9999-4999-8999-999999999999', payload: `{"i":${i}}` })
    }
    await assert.rejects(
      mailbox.enqueue({ mailbox: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', sender: '99999999-9999-4999-8999-999999999999', payload: '{"i":64}' }),
      /已达上限 64/,
    )
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('S11 mailbox：touchClaim 租约心跳，长投喂不被 stale 回收误判（T2 防双投）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-mailbox-lease-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const mailbox = createMailboxStore(db)

    const m = await mailbox.enqueue({ mailbox: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', sender: '99999999-9999-4999-8999-999999999999', payload: '{"msg":"长投喂"}' })
    assert.equal(await mailbox.claimForDelivery(m.id), true)
    const claimed = (await mailbox.listByMailbox(m.mailbox)).find((x) => x.id === m.id)
    assert.ok(claimed?.deliveryClaimedAt, 'claim 后 delivery_claimed_at 应被占位')
    const t0 = claimed!.deliveryClaimedAt!

    // 心跳：touchClaim 刷新占位时间（单调向前）
    await mailbox.touchClaim(m.id)
    const touched = (await mailbox.listByMailbox(m.mailbox)).find((x) => x.id === m.id)
    assert.ok((touched?.deliveryClaimedAt ?? 0) >= t0, 'touchClaim 应刷新 delivery_claimed_at')

    // 正在投喂（占位 < 60s 阈值）→ 不被 stale 回收：占位保留、不可被重复认领
    await mailbox.resetStaleClaims(60 * 1000)
    const stillHeld = (await mailbox.listByMailbox(m.mailbox)).find((x) => x.id === m.id)
    assert.ok(stillHeld?.deliveryClaimedAt !== null && stillHeld?.deliveryClaimedAt !== undefined, '阈值内占位应保留（心跳生效）')
    assert.equal(await mailbox.claimForDelivery(m.id), false, '占位保留时第二人拿不到 = 不双投')

    // 超阈值 → 占位回收（崩溃残留语义不变），重新可认领
    await mailbox.resetStaleClaims(0)
    const released = (await mailbox.listByMailbox(m.mailbox)).find((x) => x.id === m.id)
    assert.equal(released?.deliveryClaimedAt, null, '超阈值后占位应被回收')
    assert.equal(await mailbox.claimForDelivery(m.id), true, '回收后可重新认领（重投）')
    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('S11 mailbox：recordDeliveryFailure 指数退避——未到期跳过、到期可重试、超限死信（T3）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-mailbox-backoff-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const mailbox = createMailboxStore(db)

    const m = await mailbox.enqueue({ mailbox: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', sender: '99999999-9999-4999-8999-999999999999', payload: '{"msg":"退避"}' })

    // 第 1 次失败（cap=3）：attempts=1、未死信、next_retry_at = now+30s → 未到期，恢复候选排除（不空转重试）
    assert.equal(await mailbox.recordDeliveryFailure(m.id, 3, 30_000), false)
    let after = (await mailbox.listByMailbox(m.mailbox)).find((x) => x.id === m.id)!
    assert.equal(after.deliveryAttempts, 1)
    assert.equal(after.deadLetter, false)
    assert.ok(after.nextRetryAt !== null && after.nextRetryAt! > Date.now(), '退避窗口内应设置未来的 next_retry_at')
    assert.deepEqual((await mailbox.pendingAfterRestart()).map((x) => x.id), [], '未到期消息不应进入恢复候选')

    // 到期（delay=0 → next_retry_at = now）：恢复候选重新包含（可重试）
    assert.equal(await mailbox.recordDeliveryFailure(m.id, 3, 0), false)
    after = (await mailbox.listByMailbox(m.mailbox)).find((x) => x.id === m.id)!
    assert.equal(after.deliveryAttempts, 2)
    assert.ok(after.nextRetryAt !== null && after.nextRetryAt! <= Date.now(), '到期后 next_retry_at 应已到点')
    assert.deepEqual((await mailbox.pendingAfterRestart()).map((x) => x.id), [m.id], '到期消息应重新进入恢复候选')

    // 第 3 次失败：attempts=3 ≥ cap=3 → 死信；next_retry_at 置 NULL（停止调度），不再进入恢复候选
    assert.equal(await mailbox.recordDeliveryFailure(m.id, 3, 60_000), true, '达到上限应转死信')
    after = (await mailbox.listByMailbox(m.mailbox)).find((x) => x.id === m.id)!
    assert.equal(after.deliveryAttempts, 3)
    assert.equal(after.deadLetter, true)
    assert.equal(after.nextRetryAt, null, '死信后 next_retry_at 应为 NULL（不再重投）')
    assert.deepEqual((await mailbox.pendingAfterRestart()).map((x) => x.id), [], '死信消息不再进入恢复候选')
    await db.close()
  } finally {
    cleanup(dir)
  }
})

// ---------------------------------------------------------------------------
// UUID 主键（主键/外键全 UUID 关联；业务创建不传 id → DAO 生成）
// ---------------------------------------------------------------------------

test('UUID：employee/team upsert 不传 id → 系统生成 UUID；slug id 被拒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-uuid-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const teamStore = createTeamStore(db)

    // 员工：无 id → UUID 主键；外键引用（团队 lead/member）用该 UUID
    const emp = await employeeStore.upsert({ name: '自动UUID员工', capabilityAllowlist: [] })
    assert.match(emp.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    const emp2 = await employeeStore.upsert({ name: '自动UUID员工2', capabilityAllowlist: [] })
    assert.match(emp2.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

    // 团队：无 id → UUID；lead/member 引用员工 UUID
    const team = await teamStore.upsert({
      name: '自动UUID团队',
      leadEmployeeId: emp.id,
      members: [{ memberType: 'employee', employeeId: emp2.id, teamRole: '成员' }],
    })
    assert.match(team.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.equal(team.leadEmployeeId, emp.id)
    assert.ok(team.members.some((m) => m.employeeId === emp2.id))

    // slug id 显式传入 → 拒（主键必须 UUID）
    await assert.rejects(employeeStore.upsert({ id: 'offline_promoter', name: 'slug', capabilityAllowlist: [] }), /必须为 UUID/)
    await assert.rejects(teamStore.upsert({ id: 'marketing_team', name: 'slug团队' }), /必须为 UUID/)

    // 两个不同员工 UUID 不冲突（自动生成互异）
    assert.notEqual(emp.id, emp2.id)
    await db.close()
  } finally {
    cleanup(dir)
  }
})

// ---------------------------------------------------------------------------
// S18b 员工模型选择：setModel（空串 = 未设置 → 装配用「模型与智能」默认；非空须 <provider>:<modelId>）
// ---------------------------------------------------------------------------

test('S18b setModel：设置模型 / 清空 / 格式校验；upsert 默认 model=空串（未设置）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-model-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)

    // 新员工未传 model → 默认空串（未设置，装配用默认模型）
    const emp = await employeeStore.upsert({ name: '模型员工', capabilityAllowlist: [] })
    assert.equal(emp.model, '')

    // 设置模型：<provider>:<modelId>
    const set1 = await employeeStore.setModel(emp.id, 'deepseek-official:deepseek-v4-flash')
    assert.equal(set1?.model, 'deepseek-official:deepseek-v4-flash')
    const got = await employeeStore.get(emp.id)
    assert.equal(got?.model, 'deepseek-official:deepseek-v4-flash')

    // 清空（未设置）
    const cleared = await employeeStore.setModel(emp.id, '')
    assert.equal(cleared?.model, '')

    // 格式校验：非法引用被拒；不存在员工返回 undefined
    await assert.rejects(employeeStore.setModel(emp.id, 'no-colon'), /<provider>:<modelId>/)
    await assert.rejects(employeeStore.setModel(emp.id, ' :x'), /<provider>:<modelId>/)
    const missing = await employeeStore.setModel('99999999-9999-4999-8999-999999999999', 'a:b')
    assert.equal(missing, undefined)

    // upsert 显式传 model 覆盖（含空串清空）
    const re = await employeeStore.upsert({ id: emp.id, name: '模型员工', model: 'openai:gpt-4o', capabilityAllowlist: [] })
    assert.equal(re.model, 'openai:gpt-4o')
    const re2 = await employeeStore.upsert({ id: emp.id, name: '模型员工', model: '', capabilityAllowlist: [] })
    assert.equal(re2.model, '')

    await db.close()
  } finally {
    cleanup(dir)
  }
})

// ---------------------------------------------------------------------------
// S24 团队配额（quota JSON 上限校验：成员/员工成员）
// ---------------------------------------------------------------------------

test('S24 团队配额：upsert 全量替换超员工上限拒；addMember 超成员上限拒；恰好上限放行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-quota-members-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const teamStore = createTeamStore(db)
    await employeeStore.upsert({ id: '11111111-1111-4111-8111-111111111111', name: '员工一', capabilityAllowlist: [] })
    await employeeStore.upsert({ id: '22222222-2222-4222-8222-222222222222', name: '员工二', capabilityAllowlist: [] })

    const team = await teamStore.upsert({
      id: '33333333-3333-4333-8333-333333333333',
      name: '限额团队',
      leadEmployeeId: '11111111-1111-4111-8111-111111111111',
      quota: { maxMembers: 2, maxEmployees: 1 },
    })
    assert.ok(team)

    // 全量替换 2 个员工成员 → 超 maxEmployees=1 → 拒
    await assert.rejects(
      () =>
        teamStore.upsert({
          id: team.id,
          name: '限额团队',
          leadEmployeeId: '11111111-1111-4111-8111-111111111111',
          quota: { maxMembers: 2, maxEmployees: 1 },
          members: [
            { memberType: 'employee', employeeId: '11111111-1111-4111-8111-111111111111' },
            { memberType: 'employee', employeeId: '22222222-2222-4222-8222-222222222222' },
          ],
        }),
      /团队配额超限.*maxEmployees/,
    )

    // 1 员工成员 + addMember 真人：恰好 maxMembers=2 放行；再追加第三个 → 拒
    await teamStore.upsert({
      id: team.id,
      name: '限额团队',
      leadEmployeeId: '11111111-1111-4111-8111-111111111111',
      quota: { maxMembers: 2, maxEmployees: 1 },
      members: [{ memberType: 'employee', employeeId: '11111111-1111-4111-8111-111111111111' }],
    })
    const ok = await teamStore.addMember('33333333-3333-4333-8333-333333333333', { memberType: 'human', userId: 'user:44444444-4444-4444-8444-444444444444' })
    assert.equal(ok.members.length, 2)
    await assert.rejects(
      () => teamStore.addMember('33333333-3333-4333-8333-333333333333', { memberType: 'human', userId: 'user:55555555-5555-4555-8555-555555555555' }),
      /团队配额超限.*maxMembers/,
    )
    // 未设 quota（默认空）→ 不限
    const open = await teamStore.upsert({ id: '66666666-6666-4666-8666-666666666666', name: '不限团队' })
    await teamStore.addMember(open.id, { memberType: 'employee', employeeId: '22222222-2222-4222-8222-222222222222' })
    await teamStore.addMember(open.id, { memberType: 'human', userId: 'user:44444444-4444-4444-8444-444444444444' })
    assert.equal((await teamStore.get(open.id))?.members.length, 2)

    await db.close()
  } finally {
    cleanup(dir)
  }
})
