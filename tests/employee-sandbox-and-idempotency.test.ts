/**
 * 2026-10-29 两个「不健壮点」的回归测试：
 *
 * 1. **沙箱档按会话隔离**（sandbox-mode-store）：一次切档不再全进程放行。
 *    - 会话 A 切 danger ≠ 会话 B 放宽；
 *    - 无会话记录 → 回落默认档；
 *    - 默认档变更只影响「没有自身档」的会话。
 *
 * 2. **任务板幂等建任务**（dasep_task.source_key）：
 *    - 同团队同 sourceKey 重复 create → 返回既有任务，不新建（Lead 意图重试不再翻倍）；
 *    - 无 sourceKey → 允许同名多条（人工任务不受影响）。
 *
 * 跑法：`pnpm build:common && pnpm build:storage && node --test tests/employee-sandbox-and-idempotency.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_SANDBOX_MODE,
  clearSessionSandboxMode,
  getSandboxMode,
  sessionSandboxModeCount,
  setSandboxMode,
  subscribeSandboxMode,
} from '@dasep-ai/common'
import { createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'

// ---------------------------------------------------------------------------
// 1. 沙箱档 per-session
// ---------------------------------------------------------------------------

test('档位按会话隔离：一个会话切完全控制，别的会话不受影响', () => {
  const a = 'session-a'
  const b = 'session-b'
  clearSessionSandboxMode(a)
  clearSessionSandboxMode(b)
  setSandboxMode('workspace-write')
  assert.equal(getSandboxMode(a), 'workspace-write')
  assert.equal(getSandboxMode(b), 'workspace-write')

  setSandboxMode('danger-full-access', a)
  assert.equal(getSandboxMode(a), 'danger-full-access')
  // 关键：b 没有被带跑（旧实现是全进程一个 current）
  assert.equal(getSandboxMode(b), 'workspace-write')
  assert.equal(getSandboxMode(), 'workspace-write')
})

test('档位按会话隔离：默认档变更只影响没有自身档的会话', () => {
  const pinned = 'session-pinned'
  const loose = 'session-loose'
  clearSessionSandboxMode(pinned)
  clearSessionSandboxMode(loose)
  setSandboxMode('read-only', pinned)
  setSandboxMode('workspace-write')

  setSandboxMode('danger-full-access')
  assert.equal(getSandboxMode(), 'danger-full-access')
  assert.equal(getSandboxMode(loose), 'danger-full-access', '没有自身档 → 跟随默认档')
  assert.equal(getSandboxMode(pinned), 'read-only', '有自身档 → 不受默认档影响')

  // 复原，避免污染其它用例
  setSandboxMode(DEFAULT_SANDBOX_MODE)
  clearSessionSandboxMode(pinned)
  clearSessionSandboxMode(loose)
})

test('clearSessionSandboxMode：丢弃会话档后回落默认档', () => {
  const sid = 'session-clear'
  setSandboxMode('read-only', sid)
  assert.equal(getSandboxMode(sid), 'read-only')
  const before = sessionSandboxModeCount()
  clearSessionSandboxMode(sid)
  assert.equal(getSandboxMode(sid), getSandboxMode())
  assert.equal(sessionSandboxModeCount(), before - 1)
})

test('sessionId 空白串等价于默认档（前端没 sid 时的容错）', () => {
  setSandboxMode(DEFAULT_SANDBOX_MODE)
  setSandboxMode('read-only', '   ')
  assert.equal(getSandboxMode(), 'read-only')
  assert.equal(getSandboxMode('   '), 'read-only')
  setSandboxMode(DEFAULT_SANDBOX_MODE)
})

test('非法档值不改动现有档（脏 RPC 参数不炸也不放宽）', () => {
  const sid = 'session-invalid'
  setSandboxMode('read-only', sid)
  setSandboxMode('root-everything', sid)
  assert.equal(getSandboxMode(sid), 'read-only')
  clearSessionSandboxMode(sid)
})

test('订阅者收到 (mode, sessionId)；默认档变更的 sessionId 为 undefined', () => {
  const seen: { mode: string; sid?: string }[] = []
  // 先归零：默认档 = workspace-write、会话档不存在 —— 下面的两次 set 才一定有变化。
  clearSessionSandboxMode('session-sub')
  setSandboxMode('workspace-write')
  const off = subscribeSandboxMode((mode, sid) => {
    seen.push({ mode, sid })
  })
  try {
    setSandboxMode('read-only', 'session-sub') // 会话档变化
    setSandboxMode('read-only')                // 默认档变化
    clearSessionSandboxMode('session-sub')
    setSandboxMode(DEFAULT_SANDBOX_MODE)       // 复原
  } finally {
    off()
  }
  assert.deepEqual(seen[0], { mode: 'read-only', sid: 'session-sub' })
  assert.deepEqual(seen[1], { mode: 'read-only', sid: undefined })
})

// ---------------------------------------------------------------------------
// 2. 任务板幂等（source_key）
// ---------------------------------------------------------------------------

test('同 sourceKey 重复 create → 返回既有任务，不新建', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-task-idem-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  try {
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)

    const lead = await employees.upsert({ name: '幂等测试Lead', kind: 'lead', isBuiltin: false })
    const member = await employees.upsert({ name: '幂等测试员工', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({ name: '幂等测试团队', leadEmployeeId: lead.id, members: [{ memberType: 'employee', employeeId: member.id }] })

    const sourceKey = 'lead-intent:abc-123:0'
    const first = await board.create({ teamId: team.id, title: '子任务一', ownerId: member.id, sourceKey })
    const second = await board.create({ teamId: team.id, title: '子任务一', ownerId: member.id, sourceKey })

    assert.equal(second.id, first.id, '重复 create 必须命中同一条任务')
    const all = await board.listByTeam(team.id)
    assert.equal(all.filter((t) => t.sourceKey === sourceKey).length, 1)

    const found = await board.findBySourceKey(team.id, sourceKey)
    assert.equal(found?.id, first.id)

    // 无 sourceKey → 允许同名多条（人工/普通工具建任务不受影响）
    const a = await board.create({ teamId: team.id, title: '同名任务', ownerId: member.id })
    const b = await board.create({ teamId: team.id, title: '同名任务', ownerId: member.id })
    assert.notEqual(a.id, b.id)
    assert.equal(a.sourceKey, null)
  } finally {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('不同 sourceKey 各建一条（同一意图的多个子任务互不干扰）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-task-idem2-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  try {
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)

    const lead = await employees.upsert({ name: '幂等2Lead', kind: 'lead', isBuiltin: false })
    const team = await teams.upsert({ name: '幂等2团队', leadEmployeeId: lead.id, members: [{ memberType: 'employee', employeeId: lead.id }] })

    const t0 = await board.create({ teamId: team.id, title: '子任务 A', sourceKey: 'lead-intent:x:0' })
    const t1 = await board.create({ teamId: team.id, title: '子任务 B', sourceKey: 'lead-intent:x:1' })
    assert.notEqual(t0.id, t1.id)
    assert.equal((await board.listByTeam(team.id)).length, 2)
  } finally {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
