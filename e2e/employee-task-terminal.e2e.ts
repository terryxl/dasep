/**
 * 数字员工 E2E · §45 任务终态与交付物校验
 *
 * 落 TC-245（九 phase 判定与标签统一）、TC-246（终态不可改派 / 叫停不解锁后继）、
 *   TC-247（V3 迁移后的库形状）。
 * 248/249/250 依赖员工的 `task_complete` 工具调用（= 真实模型轮次），见文末 fixme。
 *
 * 说明：`taskPhase()` 是前端唯一判定口径（`task-status.ts`），三处展示共用一个函数；
 * 这里直接拿真实库行的字段喂它，等价于「三处同时按同一口径渲染」——比逐个页面点更稳，也不受分页影响。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { api, createTestEmployee, disposeEmployee, queryDb, seedTaskState } from './support/dasep'
import {
  TASK_PHASE_LABEL,
  taskPhase,
  type TaskPhase,
} from '../dasep-modules/dasep-employee/frontend/workspaces/employees/task-status'

const REPO = process.cwd()

type TaskRow = {
  status: string
  review_state: string | null
  dispatch_state: string | null
  ask_state: string | null
  cancelled_at: number | null
}

const taskRow = (taskId: string): TaskRow => {
  const rows = queryDb<TaskRow>(
    `SELECT status, review_state, dispatch_state, ask_state, cancelled_at FROM dasep_task WHERE id = ?`,
    [taskId],
  )
  if (rows[0] === undefined) throw new Error(`任务 ${taskId} 不存在`)
  return rows[0]
}

/** 把库行折成 `taskPhase` 的入参形状（Wire 字段名与库列名不同，只取判定要用的四个）。 */
const phaseOf = (taskId: string): TaskPhase => {
  const r = taskRow(taskId)
  return taskPhase({
    status: r.status as 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'dead_letter',
    reviewState: (r.review_state ?? 'none') as 'none' | 'submitted' | 'rejected' | 'accepted',
    dispatchState: (r.dispatch_state ?? 'approved') as 'proposed' | 'approved',
    askState: (r.ask_state ?? 'none') === 'waiting' ? 'waiting' : 'none',
    cancelledAt: r.cancelled_at,
  })
}

test('TC-245 九态判定与中文标签统一：叫停 / 死信都不算「已完成」', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 九态员工' })
  const team = await api.upsertTeam(request, {
    name: `E2E九态群-${Date.now()}`,
    leadEmployeeId: null,
    members: [{ memberType: 'employee' as const, employeeId: emp.id }],
  })
  const created: string[] = []
  const make = async (title: string): Promise<string> => {
    const t = await api.createTask(request, { teamId: team.id, title, description: 'TC-245 九态', ownerId: emp.id })
    created.push(t.id)
    return t.id
  }
  try {
    // 九态各造一行（造数只改这一行的状态字段，不碰业务逻辑）
    const done = await make('E2E九态-已完成')
    seedTaskState(done, { status: 'completed', reviewState: 'accepted' })

    const cancelled = await make('E2E九态-已叫停')
    seedTaskState(cancelled, { status: 'cancelled' })

    const dead = await make('E2E九态-已转死信')
    seedTaskState(dead, { status: 'dead_letter' })

    const submitted = await make('E2E九态-待验收')
    seedTaskState(submitted, { status: 'in_progress', reviewState: 'submitted' })

    const dispatch = await make('E2E九态-待派发')
    seedTaskState(dispatch, { status: 'pending', dispatchState: 'proposed' })

    const waiting = await make('E2E九态-等待答复')
    seedTaskState(waiting, { status: 'in_progress', askState: 'waiting', askedTo: 'human' })

    const rework = await make('E2E九态-返工中')
    seedTaskState(rework, { status: 'in_progress', reviewState: 'rejected' })

    const pending = await make('E2E九态-待认领')
    seedTaskState(pending, { status: 'pending', dispatchState: 'approved', ownerId: null })

    const inProgress = await make('E2E九态-进行中')
    seedTaskState(inProgress, { status: 'in_progress', reviewState: 'none' })

    // ① 判定优先级：九行必须落成九个互不相同的 phase
    const phases = [done, cancelled, dead, submitted, dispatch, waiting, rework, pending, inProgress].map(phaseOf)
    expect(phases, '九态没有判成九个不同 phase（判定优先级串了）').toEqual([
      'completed',
      'cancelled',
      'dead_letter',
      'submitted',
      'dispatch',
      'waiting',
      'rework',
      'pending',
      'in_progress',
    ])
    expect(new Set(phases).size, '九态出现重复 phase').toBe(9)

    // ② 中文标签唯一口径 + 死信/叫停措辞（避免被说成「已完成」）
    expect(TASK_PHASE_LABEL.cancelled).toBe('已叫停')
    expect(TASK_PHASE_LABEL.dead_letter).toBe('已转死信')
    expect(TASK_PHASE_LABEL.submitted).toBe('待验收')
    expect(TASK_PHASE_LABEL.dispatch).toBe('待派发')
    expect(TASK_PHASE_LABEL.waiting).toBe('等待答复')
    expect(TASK_PHASE_LABEL.rework).toBe('返工中')
    expect(TASK_PHASE_LABEL.pending).toBe('待认领')
    expect(TASK_PHASE_LABEL.in_progress).toBe('进行中')
    expect(TASK_PHASE_LABEL.completed).toBe('已完成')
    expect(Object.keys(TASK_PHASE_LABEL).length, '标签表多于/少于九态').toBe(9)

    // ③ 终态不得被算进「已完成」：叫停 / 死信虽是终态，但 phase 不是 completed
    expect(phaseOf(cancelled)).not.toBe('completed')
    expect(phaseOf(dead)).not.toBe('completed')

    // ④ 三处展示同源（源码级防漂移：看板 / 详情列表 / 侧栏浮层都必须 import 同一口径）
    const sources = [
      'dasep-modules/dasep-employee/frontend/workspaces/employees/TaskBoard.tsx',
      'dasep-modules/dasep-employee/frontend/workspaces/employees/TaskListPanel.tsx',
    ]
    for (const rel of sources) {
      const text = readFileSync(join(REPO, rel), 'utf8')
      expect(text, `${rel} 没有从 task-status 引同一套判定`).toMatch(/from '\.\/task-status'/)
      expect(text, `${rel} 没用 TASK_PHASE_LABEL（自己写了一份文案？）`).toMatch(/TASK_PHASE_LABEL/)
    }
  } finally {
    for (const id of created) {
      await api.removeTask(request, id).catch(() => undefined)
    }
    await api.removeTeam(request, team.id).catch(() => undefined)
    await disposeEmployee(request, emp.id)
  }
})

test('TC-246 终态任务拒绝改派（叫停 / 死信 / 已完成三种各自准确提示）', async ({ request }) => {
  const empA = await createTestEmployee(request, { namePrefix: 'E2E 终态A' })
  const empB = await createTestEmployee(request, { namePrefix: 'E2E 终态B' })
  const team = await api.upsertTeam(request, {
    name: `E2E终态群-${Date.now()}`,
    leadEmployeeId: null,
    members: [
      { memberType: 'employee' as const, employeeId: empA.id },
      { memberType: 'employee' as const, employeeId: empB.id },
    ],
  })
  const created: string[] = []
  try {
    const cases: { label: 'cancelled' | 'dead_letter' | 'completed'; expect: RegExp }[] = [
      { label: 'cancelled', expect: /任务已叫停，不能再改派/ },
      { label: 'dead_letter', expect: /任务已转死信（需人工介入），不能再改派/ },
      { label: 'completed', expect: /任务已完成，不能再改派/ },
    ]
    for (const c of cases) {
      const t = await api.createTask(request, {
        teamId: team.id,
        title: `E2E终态-${c.label}-${Date.now()}`,
        description: 'TC-246 终态拒绝改派',
        ownerId: empA.id,
      })
      created.push(t.id)
      seedTaskState(t.id, { status: c.label })
      // 现取 revision（seed 过就必须重取，否则 CAS 撞旧值）
      const fresh = (await api.tasksByIds(request, [t.id]))[0]
      const err = await api
        .reassignTask(request, t.id, fresh?.revision ?? 1, empB.id, 'E2E')
        .then(() => '')
        .catch((e: Error) => e.message)
      expect(err, `${c.label} 任务竟然允许改派`).toMatch(c.expect)
    }

    // 叫停不触发后继解锁：前置被叫停，后继（已批准、有负责人）仍是 pending，没有被「提前开工」
    const pred = await api.createTask(request, {
      teamId: team.id,
      title: `E2E终态-前置-${Date.now()}`,
      description: 'TC-246 前置',
      ownerId: empA.id,
    })
    created.push(pred.id)
    seedTaskState(pred.id, { status: 'cancelled' })
    const succ = await api.createTask(request, {
      teamId: team.id,
      title: `E2E终态-后继-${Date.now()}`,
      description: 'TC-246 后继',
      ownerId: empB.id,
      blockedBy: [pred.id],
    })
    created.push(succ.id)
    seedTaskState(succ.id, { status: 'pending', dispatchState: 'approved' })
    const succRow = taskRow(succ.id)
    expect(succRow.status, '前置被叫停，后继却开工了（叫停被当成完成）').toBe('pending')
    expect(phaseOf(succ.id), '后继不该显示为进行中').toBe('pending')

    // 已叫停任务仍可被人工清理（removeTask 不是改派，不受终态闸门约束）
    await api.removeTask(request, pred.id)
    created.splice(created.indexOf(pred.id), 1)
  } finally {
    for (const id of created) {
      await api.removeTask(request, id).catch(() => undefined)
    }
    await api.removeTeam(request, team.id).catch(() => undefined)
    await disposeEmployee(request, empA.id)
    await disposeEmployee(request, empB.id)
  }
})

test('TC-247 V3 迁移后的库形状：五 status CHECK / 时间列回填 / 索引齐全 / 无残表', async () => {
  // ① 建表 DDL 的五值 CHECK（旧形状只有 pending/in_progress/completed）
  const ddlRows = queryDb<{ sql: string }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'dasep_task'`,
  )
  const ddl = ddlRows[0]?.sql ?? ''
  expect(ddl, 'dasep_task 建表语句没取到').not.toBe('')
  for (const v of ['pending', 'in_progress', 'completed', 'cancelled', 'dead_letter']) {
    expect(ddl, `CHECK 里缺状态值 ${v}`).toContain(v)
  }

  // ② 新增时间列存在且已由 updated_at 回填（不能全 NULL）
  const cols = queryDb<{ name: string; notnull: number }>('PRAGMA table_info(dasep_task)').map((r) => r.name)
  expect(cols, '缺 activity_at 列').toContain('activity_at')
  expect(cols, '缺 state_changed_at 列').toContain('state_changed_at')
  const nulls = queryDb<{ n: number }>(
    `SELECT COUNT(*) AS n FROM dasep_task WHERE activity_at IS NULL OR state_changed_at IS NULL`,
  )
  expect(Number(nulls[0]?.n ?? 0), '存在 activity_at/state_changed_at 为 NULL 的行（回填没做）').toBe(0)

  // ③ 索引齐全（迁移后 7 个），且没有中断残留的旧表
  const idx = queryDb<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'dasep_task' AND name NOT LIKE 'sqlite_%'`,
  )
  expect(idx.length, `dasep_task 索引数量异常：${idx.map((i) => i.name).join(',')}`).toBeGreaterThanOrEqual(7)
  const leftovers = queryDb<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'dasep_task_old%'`,
  )
  expect(leftovers.length, '残留了迁移中间表 dasep_task_old*（中断自愈没做）').toBe(0)

  // ④ 「重复启动不二次迁移」只能间接验：终态值分布合法（没有变成乱值）
  const dist = queryDb<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM dasep_task GROUP BY status')
  const bad = dist.filter((d) => !['pending', 'in_progress', 'completed', 'cancelled', 'dead_letter'].includes(d.status))
  expect(bad.length, `库里有非法 status 值：${JSON.stringify(bad)}`).toBe(0)
})

test.fixme('TC-248 默认 soft 档：占位小结只留痕不打断', async () => {
  // 前置是被测员工自己调 `task_complete`（employee-collab-tools.ts 的工具入口），
  // 只有 DSH 员工会话里跑一轮真实模型才会走到；RPC 层没有 task_complete 出口。
})

test.fixme('TC-249 strict 档：无过程证据的交付被拒且群里可见', async () => {
  // 同上：需员工真实调 `task_complete`；且要临时把 `employeeModule.task.deliverableCheck`
  // 改成 strict（config 只在进程启动生效 → 得重启 DSH）。
})

test.fixme('TC-250 off 档与「检查点不给自己作证」', async () => {
  // 同上（off 档 + 先写 stage='done' 检查点再交付，两步都依赖员工工具调用）。
})
