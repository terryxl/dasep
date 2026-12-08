import assert from 'node:assert/strict'
import test from 'node:test'
import {
  findSettledTaskId,
  findToolAssignedTaskId,
  isLeadAssignedOwner,
  hasAssignedTaskRefInText,
  shouldOfferAssigneeChoice,
  createLeadIntentAssigneeChooser,
  type LeadIntentAssigneeChooserDeps,
} from '../dasep-modules/dasep-employee/backend/dist/lead-intent-assignee-chooser.js'
import { buildEmployeeIdentitySection } from '../dasep-modules/dasep-employee/backend/dist/domain/employee-prompt.js'

// ── 2026-12-07：引用已分配任务 → 不再弹「选负责人」框 ──────────────────────
const MATERIAL_HEADER = '【引用材料（系统按任务 id 从任务板取；这是本次提问的真实依据，优先于工作区里同名/相近文件）】'

test('引用材料块里负责人已指派 → hasAssignedTaskRefInText = true（短路弹框）', () => {
  const original = [
    '重试这个任务',
    MATERIAL_HEADER,
    '- 任务「完成 H5 官网依赖安装、构建与本地预览验证，产出可静态部署的 dist/ 产物」（id abc123，状态 dead_letter，负责人 前端开发工程师）',
    '  交付小结：（无交付小结）',
  ].join('\n')
  assert.equal(hasAssignedTaskRefInText(original), true)
})

test('引用材料块里未指派 → false（仍走选负责人框）', () => {
  const original = [
    '重试这个任务',
    MATERIAL_HEADER,
    '- 任务「完成 H5 官网」（id abc123，状态 todo，负责人 未指派）',
  ].join('\n')
  assert.equal(hasAssignedTaskRefInText(original), false)
})

test('正文里随口提「前端开发工程师」不算已分配（只认材料块整行）', () => {
  const original = '请前端开发工程师看一下这个需求\n' + MATERIAL_HEADER + '\n- 任务「X」（id z，状态 todo，负责人 未指派）'
  assert.equal(hasAssignedTaskRefInText(original), false)
})

test('多任务引用只要一条已分配 → true', () => {
  const original = [
    MATERIAL_HEADER,
    '- 任务「A」（id a，状态 todo，负责人 未指派）',
    '- 任务「B」（id b，状态 running，负责人 回归测试工程师）',
  ].join('\n')
  assert.equal(hasAssignedTaskRefInText(original), true)
})

test('实报回归：管家汇报阻塞点的文本仍命中缺人关键词，但短路判据已挡住', () => {
  const original = [
    '重试这个任务',
    MATERIAL_HEADER,
    '- 任务「完成 H5 官网依赖安装、构建与本地预览验证，产出可静态部署的 dist/ 产物」（id abc123，状态 dead_letter，负责人 前端开发工程师）',
  ].join('\n')
  const reply = '前端开发工程师会话无 shell 工具，无法执行 npm install；请选一条或补充说明'
  assert.equal(shouldOfferAssigneeChoice(original, reply), true, '关键词判据本身仍会命中')
  assert.equal(hasAssignedTaskRefInText(original), true, '但短路判据拦住，不弹框')
})

// ── 问题 1：超时巡检前复查「本轮是否已产出任务」 ──────────────────────────
test('超时巡检：意图创建后窗口内的任务 → 判定已产出，取最新一条 id', () => {
  const tasks = [
    { id: 'old', createdAt: 1000 },
    { id: 't1', createdAt: 2000 },
    { id: 't2', createdAt: 3500 },
  ]
  assert.equal(findSettledTaskId(tasks, 1500), 't2')
})

test('超时巡检：只有意图创建之前的任务 → 不算已判定', () => {
  assert.equal(findSettledTaskId([{ id: 'old', createdAt: 900 }], 1500), null)
})

test('超时巡检：超出 30 分钟窗口的任务不算（别把后续轮次的任务误算成本轮）', () => {
  const late = 1500 + 31 * 60 * 1000
  assert.equal(findSettledTaskId([{ id: 'late', createdAt: late }], 1500), null)
})

test('超时巡检：空列表 / 非法时间戳 → null', () => {
  assert.equal(findSettledTaskId([], 1500), null)
  assert.equal(findSettledTaskId([{ id: 'nan', createdAt: Number.NaN }], 1500), null)
})

// ── 问题 2（2026-12-05）：兜底建单去重 —— 只认 LLM task_assign 的 assign: 前缀 ──
test('兜底建单去重：窗口内已有 assign: 任务 → 命中，跳过兜底建单', () => {
  const tasks = [
    { id: 'lead-intent-old', createdAt: 2000, sourceKey: 'lead-intent:prev:0' },
    { id: 'assign-1', createdAt: 2500, sourceKey: 'assign:abc' },
    { id: 'assign-2', createdAt: 3000, sourceKey: 'assign:def' },
  ]
  assert.equal(findToolAssignedTaskId(tasks, 1500), 'assign-2')
})

test('兜底建单去重：只有 lead-intent: 自己的任务 → 不命中（不自证循环）', () => {
  const tasks = [{ id: 'self', createdAt: 2500, sourceKey: 'lead-intent:this-intent:0' }]
  assert.equal(findToolAssignedTaskId(tasks, 1500), null)
})

test('兜底建单去重：早期 assign: 任务 / 超窗 / null sourceKey 都不算', () => {
  const base = 1_000_000
  assert.equal(findToolAssignedTaskId([{ id: 'old', createdAt: base - 1, sourceKey: 'assign:x' }], base), null)
  assert.equal(findToolAssignedTaskId([{ id: 'late', createdAt: base + 31 * 60 * 1000, sourceKey: 'assign:x' }], base), null)
  assert.equal(findToolAssignedTaskId([{ id: 'legacy', createdAt: base + 100, sourceKey: null }], base), null)
})

// ── 问题 3：Lead 绝不能作为任务 owner ────────────────────────────────────
test('isLeadAssignedOwner：完全相等才拦，空值/不等放行', () => {
  assert.equal(isLeadAssignedOwner('lead-1', 'lead-1'), true)
  assert.equal(isLeadAssignedOwner('lead-1', 'worker-1'), false)
  assert.equal(isLeadAssignedOwner(null, 'lead-1'), false)
  assert.equal(isLeadAssignedOwner(undefined, 'lead-1'), false)
  assert.equal(isLeadAssignedOwner('', ''), false)
  assert.equal(isLeadAssignedOwner('lead-1', null), false)
})

// ── chooser 集成：超时 / 未答绝不把任务派回管家自己 ───────────────────────
type Candidate = { id: string; name: string; role: string; readonly: boolean }

function harness(opts: {
  answer?: unknown
  candidates?: Candidate[]
  leadEmployeeId?: string
} = {}) {
  const calls = { createTask: 0, claim: 0, dispatch: 0, settled: 0, messages: [] as string[] }
  const candidates: Candidate[] = opts.candidates ?? [
    { id: 'worker-1', name: '前端开发工程师', role: '前端开发', readonly: false },
  ]
  const deps: LeadIntentAssigneeChooserDeps = {
    listCandidates: async () => candidates,
    teamName: async () => '云栖软件交付团队',
    teamLeadId: async () => 'lead-1',
    sendMessage: async (_teamId, content) => {
      calls.messages.push(content)
      return {}
    },
    createTask: async (input) => {
      calls.createTask += 1
      return { id: 'task-new', title: input.title, revision: 1, status: 'pending', ownerId: input.ownerId }
    },
    claimTask: async () => {
      calls.claim += 1
    },
    dispatchTask: async () => {
      calls.dispatch += 1
    },
    ask: async () => (opts.answer === undefined ? null : opts.answer) as never,
    settleIntent: async () => {
      calls.settled += 1
      return true
    },
    log: () => undefined,
  }
  const chooser = createLeadIntentAssigneeChooser(deps)
  const event = {
    teamId: 'team-1',
    leadEmployeeId: opts.leadEmployeeId ?? 'lead-1',
    goal: '根据工作空间下的文档，开发H5 网页',
    intentId: 'intent-1',
    senderName: '真人',
    trigger: 'timeout' as const,
  }
  return { chooser, event, calls }
}

test('问询超时/未作答 → 不建任务、不派活，只播报「未创建任何任务」', async () => {
  const h = harness({ answer: null })
  await h.chooser(h.event)
  assert.equal(h.calls.createTask, 0, '绝不能再 handOff 给管家建单')
  assert.equal(h.calls.claim, 0)
  assert.equal(h.calls.dispatch, 0)
  assert.ok(h.calls.messages.some((m) => m.includes('未创建任何任务')))
})

test('真人拒绝指定 → 管家自动指派最合适的人（不回退管家、不留未分配）', async () => {
  const h = harness({
    candidates: [
      { id: 'lead-1', name: '管家', role: '团队管家', readonly: false },
      { id: 'worker-1', name: '前端开发工程师', role: '前端开发', readonly: false },
    ],
    answer: { answers: [{ id: 'lead-intent-assignee', selected: ['拒绝指定（由管家自动指派最合适的人）'] }] },
  })
  await h.chooser(h.event)
  assert.equal(h.calls.createTask, 1)
  assert.equal(h.calls.claim, 1)
  assert.equal(h.calls.dispatch, 1)
  assert.ok(h.calls.messages.some((m) => m.includes('指派给 @前端开发工程师')))
})

test('真人拒绝指定但团队无可用成员 → 不建任务、如实播报', async () => {
  // 装配建人能力，让选择框真的挂出来（否则无候选 + 无 provision 时会直接跳过）
  const calls = { createTask: 0, claim: 0, dispatch: 0, settled: 0, messages: [] as string[] }
  const deps: LeadIntentAssigneeChooserDeps = {
    listCandidates: async () => [],
    teamName: async () => '云栖软件交付团队',
    teamLeadId: async () => 'lead-1',
    sendMessage: async (_teamId, content) => { calls.messages.push(content); return {} },
    createTask: async (input) => { calls.createTask += 1; return { id: 'task-new', title: input.title, revision: 1, status: 'pending', ownerId: input.ownerId } },
    claimTask: async () => { calls.claim += 1 },
    dispatchTask: async () => { calls.dispatch += 1 },
    provision: async () => ({ id: 'new-1', name: '新员工' }),
    ask: async () => ({ answers: [{ id: 'lead-intent-assignee', selected: ['拒绝指定（由管家自动指派最合适的人）'] }] }) as never,
    log: () => undefined,
  }
  const chooser = createLeadIntentAssigneeChooser(deps)
  await chooser({
    teamId: 'team-1', leadEmployeeId: 'lead-1', goal: '根据工作空间下的文档，开发H5 网页',
    intentId: 'intent-1', senderName: '真人', trigger: 'discussion',
  })
  assert.equal(calls.createTask, 0, '无成员可接手 → 绝不建单')
  assert.equal(calls.claim, 0)
  assert.ok(calls.messages.some((m) => m.includes('没有可接手的成员')))
})

test('即使候选里混进 Lead 本人，选中也拒绝落单（handOff 入口硬拦）', async () => {
  const h = harness({
    candidates: [{ id: 'lead-1', name: '管家', role: '团队管家', readonly: false }],
    answer: { answers: [{ id: 'lead-intent-assignee', selected: ['管家（团队管家）'] }] },
  })
  await h.chooser(h.event)
  assert.equal(h.calls.createTask, 0)
  assert.equal(h.calls.claim, 0)
  assert.ok(h.calls.messages.some((m) => m.includes('不能指派给团队管家')))
})

test('真人选正常成员 → 仍照常建单派活（不回归）', async () => {
  const h = harness({
    answer: { answers: [{ id: 'lead-intent-assignee', selected: ['前端开发工程师（前端开发）'] }] },
  })
  await h.chooser(h.event)
  assert.equal(h.calls.createTask, 1)
  assert.equal(h.calls.claim, 1)
  assert.equal(h.calls.dispatch, 1)
  assert.equal(h.calls.settled, 1)
  assert.ok(h.calls.messages.some((m) => m.includes('已按你的选择创建任务')))
})

// ── 运行时提示词：Lead 身份段不再鼓励「替真人干活」 ──────────────────────
test('Lead 身份段：不自己读文档/写代码，且不含旧「替真人干活」措辞', () => {
  const lead = buildEmployeeIdentitySection(
    { id: 'lead-1', name: '管家', kind: 'lead', nickname: '', role: '团队管家', persona: '' } as never,
    {},
  )
  assert.match(lead.text, /不自己读文档/)
  assert.match(lead.text, /不写代码/)
  assert.doesNotMatch(lead.text, /替真人干活/)

  const worker = buildEmployeeIdentitySection(
    { id: 'w-1', name: '前端开发工程师', kind: 'worker', nickname: '', role: '前端开发', persona: '' } as never,
    {},
  )
  assert.match(worker.text, /替真人干活/)
})

// ── 2026-12-08：收回后重试 → 复用原任务 / 超时回落原负责人 ────────────────
function retryHarness(opts: {
  answer?: unknown
  reuseResult?: { id: string; title: string; revision: number; status: string; ownerId: string } | null
  fallbackName?: string | null
} = {}) {
  const calls = { createTask: 0, reuse: 0, fallback: 0, dispatch: 0, settled: 0, messages: [] as string[] }
  const deps: LeadIntentAssigneeChooserDeps = {
    listCandidates: async () => [{ id: 'worker-1', name: '前端开发工程师', role: '前端开发', readonly: false }],
    teamName: async () => '云栖软件交付团队',
    teamLeadId: async () => 'lead-1',
    sendMessage: async (_teamId, content) => {
      calls.messages.push(content)
      return {}
    },
    createTask: async (input) => {
      calls.createTask += 1
      return { id: 'task-new', title: input.title, revision: 1, status: 'pending', ownerId: input.ownerId }
    },
    claimTask: async () => undefined,
    dispatchTask: async () => {
      calls.dispatch += 1
    },
    reuseTask: async () => {
      calls.reuse += 1
      return opts.reuseResult === undefined
        ? { id: 'task-origin', title: 'H5 官网', revision: 5, status: 'in_progress', ownerId: 'worker-1' }
        : opts.reuseResult
    },
    fallbackToPreviousOwner: async () => {
      calls.fallback += 1
      return opts.fallbackName === undefined ? '前端开发工程师' : opts.fallbackName
    },
    ask: async () => (opts.answer === undefined ? null : opts.answer) as never,
    settleIntent: async () => {
      calls.settled += 1
      return true
    },
    log: () => undefined,
  }
  const chooser = createLeadIntentAssigneeChooser(deps)
  return {
    chooser,
    event: {
      teamId: 'team-1',
      leadEmployeeId: 'lead-1',
      goal: 'H5 官网',
      intentId: 'retry:task-origin:1',
      senderName: '真人',
      trigger: 'retry' as const,
      reuseTaskId: 'task-origin',
      fallbackOwnerId: 'worker-1',
    },
    calls,
  }
}

test('收回后重试：选中成员 → 复用原任务派活，绝不新建', async () => {
  const h = retryHarness({ answer: { answers: [{ id: 'lead-intent-assignee', selected: ['前端开发工程师（前端开发）'] }] } })
  await h.chooser(h.event)
  assert.equal(h.calls.createTask, 0, '复用原任务，不能再建新任务')
  assert.equal(h.calls.reuse, 1)
  assert.equal(h.calls.dispatch, 1)
  assert.ok(h.calls.messages.some((m) => m.includes('复用原任务')))
})

test('收回后重试：选择框超时 → 自动退回原负责人', async () => {
  const h = retryHarness({ answer: null })
  await h.chooser(h.event)
  assert.equal(h.calls.fallback, 1)
  assert.equal(h.calls.createTask, 0)
  assert.ok(h.calls.messages.some((m) => m.includes('已自动退回原负责人')))
})

test('收回后重试：超时且原负责人不可用 → 保持待认领、如实播报', async () => {
  const h = retryHarness({ answer: null, fallbackName: null })
  await h.chooser(h.event)
  assert.equal(h.calls.fallback, 1)
  assert.ok(h.calls.messages.some((m) => m.includes('原负责人已不可用')))
})

test('收回后重试：原任务已被他人认领 → 不新建、如实播报', async () => {
  const h = retryHarness({
    answer: { answers: [{ id: 'lead-intent-assignee', selected: ['前端开发工程师（前端开发）'] }] },
    reuseResult: null,
  })
  await h.chooser(h.event)
  assert.equal(h.calls.createTask, 0, '原任务不可复用也绝不重复建单')
  assert.ok(h.calls.messages.some((m) => m.includes('不再重复建单')))
})
