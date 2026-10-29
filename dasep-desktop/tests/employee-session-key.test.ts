/**
 * S37 员工会话子键（session_key）集成测试：
 *  1. 历史库（主键 (employee_id, chat_kind)、无 session_key 列）升级 → 建表/改主键成功、
 *     存量行原样保留且 session_key 补 ''；
 *  2. `task` 维度下**不同 taskId 各一条独立 active 会话**（这就是「每次任务独立会话」的存储前提）；
 *  3. 非 task 维度仍保持「一维度一条」旧语义（重复 record 覆盖同一槽，不产生第二行）。
 *
 * 跑在临时库（os.tmpdir 下唯一目录），不碰真实 ~/.dasep/storage/dasep.db。
 * 跑法：`node --test dasep-desktop/tests/employee-session-key.test.ts`（需先 build:common + build:storage）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDigitalEmployeeSchema, createEmployeeStore, createEmployeeSessionStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'

/** Windows 上 SQLite WAL 句柄延迟释放 → 同步重试，避免 rmSync 偶发 EBUSY 误报。 */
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

/** S37 之前的表结构（主键只有两列、无 session_key）——用来造「历史库」。 */
const LEGACY_SESSION_DDL = `CREATE TABLE dasep_employee_session (
    employee_id    TEXT    NOT NULL REFERENCES dasep_employee(id) ON DELETE CASCADE,
    session_id     TEXT    NOT NULL,
    chat_kind      TEXT    NOT NULL DEFAULT 'chat'
                   CHECK (chat_kind IN ('chat','test','team')),
    status         TEXT    NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active','closed')),
    interrupted_at INTEGER,
    created_at     INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    last_active_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (employee_id, chat_kind),
    UNIQUE (session_id)
) WITHOUT ROWID;`

async function withDb(fn: (db: ReturnType<typeof createAppDbAt>) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-session-key-'))
  const db = createAppDbAt(join(dir, 'test.db'))
  await db.open()
  try {
    await fn(db)
  } finally {
    await db.close()
    cleanup(dir)
  }
}

test('S37 迁移：历史库（无 session_key / 两列主键）升级后列与主键就位，存量行保留', async () => {
  await withDb(async (db) => {
    // 先按新 DDL 建全套（含 dasep_employee 主表，否则外键无处指向），再把会话表换成旧结构。
    await ensureDigitalEmployeeSchema(db)
    await db.exec('DROP TABLE dasep_employee_session')
    await db.exec(LEGACY_SESSION_DDL)

    const employees = createEmployeeStore(db)
    const emp = await employees.upsert({
      id: '11111111-1111-4111-8111-111111111111',
      name: '迁移测试员工',
      role: 'r',
      persona: 'p',
      credentialScope: null,
    })
    await db.exec(
      `INSERT INTO dasep_employee_session (employee_id, session_id, chat_kind, status) VALUES (?, ?, 'chat', 'active')`,
      [emp.id, 'session-legacy-0001'],
    )

    // 关键一步：ensure 必须把旧表重建为带 session_key 的新表。
    await ensureDigitalEmployeeSchema(db)

    const cols = await db.query<{ name: string }>('PRAGMA table_info(dasep_employee_session)')
    const names = cols.map((c) => c.name)
    assert.ok(names.includes('session_key'), `迁移后缺 session_key 列：${names.join(',')}`)

    const sessions = createEmployeeSessionStore(db)
    const legacy = await sessions.getActive(emp.id, 'chat')
    assert.equal(legacy?.sessionId, 'session-legacy-0001', '存量会话必须原样保留')
    assert.equal(legacy?.sessionKey, '', '存量行的 session_key 应补空串')

    // 再 ensure 一次必须幂等（changed=false 语义由主测试覆盖，这里只保证不炸、数据还在）。
    await ensureDigitalEmployeeSchema(db)
    assert.equal((await sessions.getActive(emp.id, 'chat'))?.sessionId, 'session-legacy-0001')
  })
})

test('S37 task 维度：同一员工不同 taskId 各一条独立 active 会话', async () => {
  await withDb(async (db) => {
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const emp = await employees.upsert({
      id: '22222222-2222-4222-8222-222222222222',
      name: '任务分流员工',
      role: 'r',
      persona: 'p',
      credentialScope: null,
    })
    const sessions = createEmployeeSessionStore(db)

    const t1 = await sessions.record(emp.id, 'session-task-aaaa', 'task', 'task-1')
    const t2 = await sessions.record(emp.id, 'session-task-bbbb', 'task', 'task-2')
    assert.equal(t1.sessionId, 'session-task-aaaa')
    assert.equal(t2.sessionId, 'session-task-bbbb')
    assert.notEqual(t1.sessionId, t2.sessionId, '两个任务必须是两条不同会话')

    // 按子键精确取回，互不相干。
    assert.equal((await sessions.getActive(emp.id, 'task', 'task-1'))?.sessionId, 'session-task-aaaa')
    assert.equal((await sessions.getActive(emp.id, 'task', 'task-2'))?.sessionId, 'session-task-bbbb')
    assert.equal(await sessions.getActive(emp.id, 'task', 'task-3'), undefined, '未开过的任务不应有会话')

    // chat 主线仍是独立槽位，不受 task 影响。
    await sessions.record(emp.id, 'session-chat-main1', 'chat')
    assert.equal((await sessions.getActive(emp.id, 'chat'))?.sessionId, 'session-chat-main1')

    // 关掉 task-1 不影响 task-2。
    const closed = await sessions.close(emp.id, 'task', 'task-1')
    assert.equal(closed?.status, 'closed')
    assert.equal(await sessions.getActive(emp.id, 'task', 'task-1'), undefined, 'closed 后不再被幂等复用')
    assert.equal((await sessions.getActive(emp.id, 'task', 'task-2'))?.sessionId, 'session-task-bbbb')

    // listByEmployee 全量可见；按维度过滤只出该维度。
    const all = await sessions.listByEmployee(emp.id)
    assert.equal(all.length, 3, `全量应为 chat + 两条 task，实际 ${all.length}`)
    const onlyTask = await sessions.listByEmployee(emp.id, 'task')
    assert.equal(onlyTask.length, 2)
    assert.ok(onlyTask.every((s) => s.chatKind === 'task'))
  })
})

test('S37 非 task 维度：重复 record 覆盖同一槽，不产生第二行（旧语义不变）', async () => {
  await withDb(async (db) => {
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const emp = await employees.upsert({
      id: '33333333-3333-4333-8333-333333333333',
      name: '旧语义员工',
      role: 'r',
      persona: 'p',
      credentialScope: null,
    })
    const sessions = createEmployeeSessionStore(db)

    await sessions.record(emp.id, 'session-chat-first', 'chat')
    const again = await sessions.record(emp.id, 'session-chat-second', 'chat')
    assert.equal(again.sessionId, 'session-chat-second', '同维度重复 record = 覆盖')
    const list = await sessions.listByEmployee(emp.id, 'chat')
    assert.equal(list.length, 1, 'chat 维度仍只能有一行')
  })
})
