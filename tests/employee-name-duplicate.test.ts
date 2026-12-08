/**
 * 数字员工「名称 / 昵称查重」回归测试（2026-11-08 用户口径）。
 *
 * 群里名字和昵称都能直接喊人（parseMentions 句首裸称呼），所以二者共用同一个寻址
 * 命名空间：A 的昵称撞 B 的名字、两人昵称相同，都会让「叫小丽在不在」不知道该唤醒谁。
 * 校验落在 DAO（employeeStore.upsert），改名弹层 / 设置弹层 / 市场模板 / 内置 Lead
 * 都走这一条，不会被绕过。
 *
 * 跑法：`node --test tests/employee-name-duplicate.test.ts`
 *      （依赖 backend/dist，改完源码先 `pnpm --filter dasep-employee build` 或项目 tsc 重编）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppDbAt } from '@dasep-ai/storage'
import { createEmployeeStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'

async function withStores(run: (employees: ReturnType<typeof createEmployeeStore>, teams: ReturnType<typeof createTeamStore>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-emp-name-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  try {
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    await run(createEmployeeStore(db), createTeamStore(db))
  } finally {
    await db.close()
  }
}

test('两个员工同名 → 保存被拒', async () => {
  await withStores(async (employees) => {
    await employees.upsert({ name: '内容运营' })
    await assert.rejects(
      () => employees.upsert({ name: '内容运营' }),
      /名称「内容运营」.*重复/,
    )
    assert.equal((await employees.list()).length, 1)
  })
})

test('A 的昵称撞 B 的名称 → 双向都被拒', async () => {
  await withStores(async (employees) => {
    await employees.upsert({ name: '内容运营', nickname: '小丽' })
    // B 的名字叫小丽
    await assert.rejects(() => employees.upsert({ name: '小丽' }), /名称「小丽」.*重复/)
    // B 的昵称也叫小丽
    await assert.rejects(() => employees.upsert({ name: '软件测试', nickname: '小丽' }), /昵称「小丽」.*重复/)
    assert.equal((await employees.list()).length, 1)
  })
})

test('名称撞别人的昵称 → 被拒（交叉查重）', async () => {
  await withStores(async (employees) => {
    await employees.upsert({ name: '软件测试', nickname: '小东' })
    await assert.rejects(() => employees.upsert({ name: '小东' }), /名称「小东」.*重复/)
  })
})

test('名称/昵称都不重复 → 正常保存；自己编辑自己放行', async () => {
  await withStores(async (employees) => {
    const a = await employees.upsert({ name: '内容运营', nickname: '小丽' })
    const b = await employees.upsert({ name: '软件架构', nickname: '小东' })
    assert.notEqual(a.id, b.id)
    // 只改 persona，名称/昵称沿用旧值 → 不误判成和自己冲突
    const edited = await employees.upsert({ id: a.id, name: '内容运营', persona: '新的人设' })
    assert.equal(edited.nickname, '小丽')
    // 自己的名称与自己的昵称相同：展示层已去重，允许
    const same = await employees.upsert({ id: b.id, name: '小东', nickname: '小东' })
    assert.equal(same.name, '小东')
    assert.equal(same.nickname, '小东')
  })
})

test('名称/昵称撞团队名 → 被拒（共用命名空间）', async () => {
  await withStores(async (employees, teams) => {
    const lead = await employees.upsert({ name: '管家', kind: 'lead', isBuiltin: false })
    await teams.upsert({ name: '市场团队', leadEmployeeId: lead.id, members: [] })
    await assert.rejects(() => employees.upsert({ name: '市场团队' }), /团队「市场团队」/)
    await assert.rejects(() => employees.upsert({ name: '文案', nickname: '市场团队' }), /团队「市场团队」/)
  })
})

test('英文名称大小写不敏感；清空昵称后旧昵称可复用', async () => {
  await withStores(async (employees) => {
    const a = await employees.upsert({ name: 'Writer', nickname: 'Bob' })
    await assert.rejects(() => employees.upsert({ name: 'writer' }), /名称「writer」.*重复/)
    await assert.rejects(() => employees.upsert({ name: 'Editor', nickname: 'bob' }), /昵称「bob」.*重复/)
    await employees.upsert({ id: a.id, name: 'Writer', nickname: null })
    const b = await employees.upsert({ name: 'Editor', nickname: 'Bob' })
    assert.equal(b.nickname, 'Bob')
  })
})

// 2026-12-08 残留占用回归：历史库存在「旧主体删除→名字进占用表→又用同名建了在职主体」，
// 编辑这个在职主体时不能被那条残留占用硬拒（用户实测「编辑前端开发工程师保存报错」）。
test('残留占用（名字已有在职主体）→ 编辑该主体放行；真正无人用的占用仍拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-emp-stale-claim-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  try {
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const live = await employees.upsert({ name: '前端开发工程师', persona: '原' })
    // 人为制造残留占用：旧 id（已不存在）占着同一个名字 —— 模拟历史脏数据
    await db.exec('INSERT OR IGNORE INTO dasep_roster_name (kind, name, id, claimed_at) VALUES (?, ?, ?, ?)',
      ['employee', '前端开发工程师', 'ecdea59a-834a-42ca-b368-88980473dde4', Date.now()])
    // 编辑这个在职主体（只改 persona）→ 不能抛「占用/重复」
    const edited = await employees.upsert({ id: live.id, name: '前端开发工程师', persona: '改后' })
    assert.equal(edited.persona, '改后')
    // 另一个人想用同名 → 在职查重仍要挡住（不是被占用记录放行成"随便用"）
    await assert.rejects(() => employees.upsert({ name: '前端开发工程师' }), /重复/)

    // 对照：名字已无人使用、占用表仍登记 → 真占用，继续拒绝
    const old = await employees.upsert({ name: '临时岗位' })
    await employees.remove(old.id)
    await assert.rejects(() => employees.upsert({ name: '临时岗位' }), /永久占用/)
  } finally {
    await db.close()
  }
})
