/**
 * 数字员工共享层纯函数测试（intersectCapabilities / missingSkillReferences / normalizeEmployeeStatus /
 * employeeDenyTools / buildEmployeePersonaSection）。
 *
 * 跑法：`node --test tests/digital-employees.test.ts`（需先 `pnpm build:common`）
 *
 * 覆盖重点：
 *   1. 能力交集：白名单 ∩ 可见集（权限档 × 任务档 light/strong 轴）；有序、去重、保留白名单顺序；
 *   2. skill 引用硬拒：缺失列表计算（未安装/未启用即缺失），去重保序；
 *   3. 状态归一：只认 active/disabled，脏值回落 active；
 *   4. S7 员工 deny：白名单空 = 没配 → 摘全部（fail-closed）；非空 = 注册集 − 白名单，去重排序；
 *   5. S7 persona 段：role/persona/能力声明组装；白名单空省略能力段。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { intersectCapabilities, missingSkillReferences, normalizeEmployeeStatus, employeeDenyTools, effectiveEmployeeTools, narrowestSandboxMode, buildEmployeePersonaSection, projectRoster, selectUndelivered, nextPending, countPending, payloadBytes, validateEnqueue, planGoalTasks } from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'
import { type MailboxMessage } from '../dasep-modules/dasep-employee/backend/src/domain/index.ts'

test('intersectCapabilities：白名单 ∩ 可见集，保留白名单顺序', () => {
  const allowlist = ['write', 'edit', 'read', 'webFetch', 'tool-subagent']
  const visible = new Set(['read', 'webFetch', 'write'])
  assert.deepEqual(intersectCapabilities(allowlist, visible), ['write', 'read', 'webFetch'])
})

test('intersectCapabilities：可见集也可传数组', () => {
  assert.deepEqual(
    intersectCapabilities(['write', 'edit'], ['edit', 'write']),
    ['write', 'edit'],
  )
})

test('intersectCapabilities：无交集返回空数组；去重输入不重复输出', () => {
  assert.deepEqual(intersectCapabilities(['write', 'write', 'edit'], new Set(['read'])), [])
  assert.deepEqual(intersectCapabilities(['write', 'write', 'edit'], new Set(['edit'])), ['edit'])
})

test('intersectCapabilities：空白名单 / 空可见集返回空', () => {
  assert.deepEqual(intersectCapabilities([], new Set(['read'])), [])
  assert.deepEqual(intersectCapabilities(['read'], new Set()), [])
})

test('missingSkillReferences：全部已安装返回空', () => {
  assert.deepEqual(missingSkillReferences(['a', 'b'], new Set(['a', 'b', 'c'])), [])
})

test('missingSkillReferences：缺失列出缺失 id（去重保序）', () => {
  assert.deepEqual(missingSkillReferences(['a', 'b', 'a'], new Set(['b'])), ['a'])
  assert.deepEqual(missingSkillReferences(['a', 'b'], new Set()), ['a', 'b'])
})

test('normalizeEmployeeStatus：只认 active/disabled，脏值回落 active', () => {
  assert.equal(normalizeEmployeeStatus('active'), 'active')
  assert.equal(normalizeEmployeeStatus('disabled'), 'disabled')
  assert.equal(normalizeEmployeeStatus('paused'), 'active')
  assert.equal(normalizeEmployeeStatus(undefined), 'active')
  assert.equal(normalizeEmployeeStatus(''), 'active')
})

// ---------- S7：员工 deny（声明式白名单裁剪） ----------

test('employeeDenyTools：白名单为空 = 没配 → 摘掉全部已注册工具（fail-closed）', () => {
  assert.deepEqual(employeeDenyTools(['read', 'write'], []), ['read', 'write'])
})

test('employeeDenyTools：非空白名单 = 注册集 − 白名单，去重排序', () => {
  const registered = ['write', 'edit', 'read', 'webFetch', 'shell', 'webFetch']
  assert.deepEqual(
    employeeDenyTools(registered, ['write', 'edit', 'read']),
    ['shell', 'webFetch'],
  )
})

test('employeeDenyTools：白名单包含全部注册工具 → 不摘任何工具', () => {
  assert.deepEqual(employeeDenyTools(['read', 'write'], ['write', 'read']), [])
})

test('employeeDenyTools：白名单含未注册名 → 不影响（只按注册集求差）', () => {
  assert.deepEqual(employeeDenyTools(['read'], ['read', 'ghost-tool']), [])
})

// ---------- 2026-11-01：技能轴 + 权限档（都只认员工配置） ----------

test('effectiveEmployeeTools：只有白名单 → 就是白名单本身（技能空则不给 skill 入口）', () => {
  assert.deepEqual(effectiveEmployeeTools(['read', 'write'], [], []), ['read', 'write'])
  assert.ok(!effectiveEmployeeTools(['read'], [], ['officeRead']).includes('skill'))
})

test('effectiveEmployeeTools：配了技能 → 技能声明的工具进集合，并补 skill 入口', () => {
  assert.deepEqual(
    effectiveEmployeeTools(['read'], ['docx'], ['word_create', 'word_read']),
    ['read', 'word_create', 'word_read', 'skill'],
  )
})

test('effectiveEmployeeTools：白名单与技能工具重复 → 去重保序', () => {
  assert.deepEqual(effectiveEmployeeTools(['read', 'word_read'], ['docx'], ['word_read']), ['read', 'word_read', 'skill'])
})

test('narrowestSandboxMode：取最窄；none 视作 read-only；全脏值 → read-only', () => {
  assert.equal(narrowestSandboxMode(['danger-full-access', 'workspace-write']), 'workspace-write')
  assert.equal(narrowestSandboxMode(['none', 'danger-full-access']), 'read-only')
  assert.equal(narrowestSandboxMode([]), 'read-only')
  assert.equal(narrowestSandboxMode([null, undefined, 'whatever']), 'read-only')
  assert.equal(narrowestSandboxMode(['read-only']), 'read-only')
})

// ---------- S7：persona 段组装 ----------

test('buildEmployeePersonaSection：role + persona + 能力白名单声明', () => {
  const emp = { id: 'offline_promoter', name: '线下推广专员', role: '负责线下活动落地、地推物料、门店对接', persona: '擅长把线上方案翻译成可落地的线下动作' }
  const sec = buildEmployeePersonaSection(emp, ['write', 'read', 'webFetch'])
  assert.equal(sec.title, 'dasep:employee')
  assert.match(sec.text, /你是「线下推广专员」/)
  assert.match(sec.text, /岗位职责：负责线下活动落地/)
  assert.match(sec.text, /人设与工作方式：擅长把线上方案/)
  assert.match(sec.text, /仅可使用以下工具：write, read, webFetch/)
  assert.match(sec.text, /未列出的工具一律不可用/)
})

test('buildEmployeePersonaSection：role/persona 为空 → 省略对应段；白名单空 → 声明「未配置任何本地工具」', () => {
  const emp = { id: 'e', name: '无名员工', role: null, persona: null }
  const sec = buildEmployeePersonaSection(emp, [])
  assert.match(sec.text, /你是「无名员工」/)
  assert.doesNotMatch(sec.text, /岗位职责/)
  assert.doesNotMatch(sec.text, /人设与工作方式/)
  // 2026-11-01 收紧：白名单空不再「省略能力段」（省略 = 模型以为不受限），而是明确声明无工具。
  assert.match(sec.text, /能力白名单/)
  assert.match(sec.text, /未配置任何本地工具/)
})

test('buildEmployeePersonaSection：技能清单与提示一致（配了列名字，没配声明「未配置任何技能」）', () => {
  const emp = { id: 'e', name: '人事助理', role: null, persona: null }
  const withSkills = buildEmployeePersonaSection(emp, ['read'], ['docx', 'pdf-tool'])
  assert.match(withSkills.text, /只能激活以下技能：docx, pdf-tool/)
  const without = buildEmployeePersonaSection(emp, ['read'], [])
  assert.match(without.text, /未配置任何技能/)
  assert.doesNotMatch(without.text, /只能激活以下技能/)
})

// ---------- S9：roster 投影（Lead/teammate/human + 名字占用） ----------
test('projectRoster：员工成员解析姓名、真人 userId 原样、Lead 独立', () => {
  const teams = [
    {
      id: 'market_team', name: '市场团队', leadEmployeeId: 'offline_promoter',
      routingPolicy: {}, meetingPolicy: {}, quota: {}, sandboxMode: null, credentialScope: null,
      createdAt: 0, updatedAt: 0, leadName: '线下推广专员',
      members: [
        { teamId: 'market_team', memberType: 'employee', employeeId: 'offline_promoter', userId: null, teamRole: '线下推广' },
        { teamId: 'market_team', memberType: 'employee', employeeId: 'online_promoter', userId: null, teamRole: '互联网推广' },
        { teamId: 'market_team', memberType: 'human', employeeId: null, userId: 'u_market_owner', teamRole: '市场负责人' },
      ],
    },
  ] as Parameters<typeof projectRoster>[0]
  const employees = [
    { id: 'offline_promoter', name: '线下推广专员' },
    { id: 'online_promoter', name: '互联网推广专员' },
  ] as Parameters<typeof projectRoster>[1]
  const out = projectRoster(teams, employees, [])
  assert.equal(out.teams.length, 1)
  const t = out.teams[0]
  assert.equal(t.name, '市场团队')
  assert.deepEqual(t.lead, { kind: 'employee', id: 'offline_promoter', name: '线下推广专员', role: null })
  assert.equal(t.memberCount, 3)
  assert.deepEqual(t.members.map((m) => [m.kind, m.id, m.name, m.role]), [
    ['employee', 'offline_promoter', '线下推广专员', '线下推广'],
    ['employee', 'online_promoter', '互联网推广专员', '互联网推广'],
    ['human', 'u_market_owner', 'u_market_owner', '市场负责人'],
  ])
})

test('projectRoster：员工已删 → 名退化为 id；空团队/空占用正常', () => {
  const teams = [
    {
      id: 't1', name: 'T1', leadEmployeeId: null,
      routingPolicy: {}, meetingPolicy: {}, quota: {}, sandboxMode: null, credentialScope: null,
      createdAt: 0, updatedAt: 0, leadName: null,
      members: [
        { teamId: 't1', memberType: 'employee', employeeId: 'gone', userId: null, teamRole: null },
      ],
    },
  ] as Parameters<typeof projectRoster>[0]
  const out = projectRoster(teams, [], [{ kind: 'employee', name: '老员工', id: 'gone' }])
  assert.equal(out.teams[0].lead, null)
  assert.deepEqual(out.teams[0].members[0], { kind: 'employee', id: 'gone', name: 'gone', role: null })
  assert.deepEqual(out.nameClaims, [{ kind: 'employee', name: '老员工', id: 'gone' }])
})

// ---------- S11：持久 mailbox 纯函数（不丢不重判定 + 入队校验） ----------

const mkMsg = (id: string, mailbox: string, state: 'queued' | 'delivered', createdAt = 100): MailboxMessage => ({
  id, mailbox, sender: 'from', kind: 'chat', payload: '{}', state, createdAt, deliveredAt: state === 'delivered' ? 200 : null,
})

test('selectUndelivered：queued 即待重投（崩溃恢复候选），按创建时间升序', () => {
  const msgs = [mkMsg('b', 'm2', 'delivered'), mkMsg('a', 'm1', 'queued', 300), mkMsg('c', 'm1', 'queued', 100)]
  const pending = selectUndelivered(msgs)
  assert.deepEqual(pending.map((m) => m.id), ['c', 'a']) // 只 queued，升序
})

test('nextPending / countPending：按收件方过滤', () => {
  const msgs = [mkMsg('a', 'm1', 'queued'), mkMsg('b', 'm2', 'queued'), mkMsg('c', 'm1', 'delivered')]
  assert.equal(nextPending(msgs, 'm1')?.id, 'a')
  assert.equal(nextPending(msgs, 'm2')?.id, 'b')
  assert.equal(nextPending(msgs, 'nobody'), undefined)
  assert.equal(countPending(msgs, 'm1'), 1)
  assert.equal(countPending(msgs, 'm2'), 1)
})

test('payloadBytes / validateEnqueue：非空、kind、JSON、字节上限', () => {
  assert.equal(payloadBytes(''), 0)
  assert.equal(payloadBytes('中文'), 6)
  assert.match(validateEnqueue({ mailbox: '', sender: 's', payload: '{}' }) ?? '', /收件方.*不能为空/)
  assert.match(validateEnqueue({ mailbox: 'm', sender: '', payload: '{}' }) ?? '', /发件方.*不能为空/)
  assert.match(validateEnqueue({ mailbox: 'm', sender: 's', kind: 'bogus', payload: '{}' }) ?? '', /kind 必须为/)
  assert.match(validateEnqueue({ mailbox: 'm', sender: 's', payload: 'not-json' }) ?? '', /合法 JSON/)
  assert.equal(validateEnqueue({ mailbox: 'm', sender: 's', payload: '{"a":1}' }), null)
  assert.match(validateEnqueue({ mailbox: 'm', sender: 's', payload: 'x'.repeat(65537) }) ?? '', /上限 65536/)
})

// ---------- S15 TaskRouter：目标解析纯函数 ----------

test('planGoalTasks：编号列表 → 子任务（顺序保留）', () => {
  const { tasks } = planGoalTasks('1. 准备物料\n2. 预约门店\n3. 现场推广')
  assert.deepEqual(tasks.map((t) => t.title), ['准备物料', '预约门店', '现场推广'])
})

test('planGoalTasks：分号/顿号分隔 → 多任务；单段无分隔 → 单任务', () => {
  assert.equal(planGoalTasks('做A；做B；做C').tasks.length, 3)
  assert.equal(planGoalTasks('做A、做B').tasks.length, 2)
  assert.equal(planGoalTasks('把这件事从头做到尾').tasks.length, 1)
})

test('planGoalTasks：去空/去重复/去纯编号壳', () => {
  const { tasks } = planGoalTasks('1. 做A\n\n2. 做A\n3. 做B')
  assert.deepEqual(tasks.map((t) => t.title), ['做A', '做B'])
  assert.equal(planGoalTasks('1.\n2.').tasks.length, 0)
})

test('planGoalTasks：空输入 → 空任务；超长任务截断并保留全文于 description', () => {
  assert.equal(planGoalTasks('  ').tasks.length, 0)
  const long = '很'.repeat(150)
  const { tasks } = planGoalTasks(long)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].title.endsWith('…'), true)
  assert.equal(tasks[0].description, long)
})
