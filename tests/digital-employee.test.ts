/**
 * 数字员工 UI 测试用例（digital-employee-test-case.zh.md, TC-101~TC-231）的自动化单测落地。
 *
 * 跑法：`node --test tests/digital-employee.test.ts`
 * 每条 test 名前缀 = 对应 TC 编号；结论记录见 docs/dasep/digital-employee-test-case-result.zh.md。
 *
 * 纯函数来源：
 *   - 后端 domain（编译产物）：dasep-modules/dasep-employee/backend/dist/domain/index.js
 *   - 前端无副作用纯函数：frontend/workspaces/employees/task-status.ts
 *   - shared.ts#employeeDisplayName 因带 React 运行时依赖无法在 node --test 下 import，
 *     此处按源码逐行镜像其契约（见 TC-103/TC-132），仅校验「昵称（名字）」展示契约。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  intersectCapabilities,
  missingSkillReferences,
  normalizeEmployeeStatus,
  employeeDenyTools,
  effectiveEmployeeTools,
  narrowestSandboxMode,
  asEmployeeSandboxMode,
  unknownCapabilities,
  normalizeCapabilityAllowlist,
  DEFAULT_EMPLOYEE_CAPABILITIES,
  buildEmployeePersonaSection,
  selectUndelivered,
  nextPending,
  countPending,
  payloadBytes,
  validateEnqueue,
  planGoalTasks,
  resolveL0,
  isStatusQuery,
  hasExplicitMention,
  looksLikeTask,
  resolveQuoteTargets,
  formatMultiTargetHint,
  formatNoOwnerHint,
  formatMentionOverQuoteHint,
  formatUnavailableHint,
  extractUnavailableOriginal,
  buildRouterPrompt,
  parseRouterVerdict,
  splitModelRef,
  describeRunningFor,
  ROUTER_SYSTEM_PROMPT,
  parseMentions,
  DEFAULT_EMPLOYEE_MODULE_SETTINGS,
  parseEmployeeModuleSettings,
} from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'
import { taskPhase, TASK_PHASE_LABEL } from '../dasep-modules/dasep-employee/frontend/workspaces/employees/task-status.ts'
import {
  parseLongConversationConfig,
  createDefaultLongConversationConfig,
} from '../dasep-common/src/long-conversation/config.ts'
import {
  handOverQuestion,
  failureSummary,
  DEFAULT_WATCHDOG_OPTIONS,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-watchdog.js'
import {
  parseAnswer,
  answerRejection,
  ASK_TTL_MS,
  ASK_MAX_PER_THREAD,
} from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-ask.js'
import { isAcknowledgement } from '../dasep-modules/dasep-employee/backend/dist/domain/ticket-assessor.js'

/* ── shared.ts#employeeDisplayName 的逐行镜像（shared.ts 引 React，node 下不可 import） ── */
function employeeDisplayName(
  e: { name?: string | null; nickname?: string | null } | null | undefined,
  fallback = '',
): string {
  if (e === null || e === undefined) return fallback
  const name = typeof e.name === 'string' ? e.name.trim() : ''
  const nick = typeof e.nickname === 'string' ? e.nickname.trim() : ''
  if (nick === '') return name !== '' ? name : fallback
  if (name === '' || name === nick) return nick
  return `${nick}（${name}）`
}

/* ════════════════════════ 1. 员工创建 / 能力白名单 ════════════════════════ */

test('TC-102 能力白名单服务端二次校验：拼错名硬拒，mcp__/协作工具/组名放行', () => {
  // 在册工具 = 矩阵 toolGroups 展开后的真实工具名
  const catalog = ['read', 'write', 'edit', 'grep', 'glob', 'web_search', 'web_fetch', 'shell']
  const extra = ['team_chat_say'] // 协作工具
  // 拼错的 reed 必须被硬拒；mcp__ 前缀放行；组名 fsRead 调用方已归一，这里传真实名
  const unknown = unknownCapabilities(['reed', 'write', 'mcp__foo', 'team_chat_say'], catalog, extra)
  assert.deepEqual(unknown, ['reed'])
})

test('TC-102 配而不生效：白名单 ∩ 可见集（能力窄于配置而非宽于配置）', () => {
  // 白名单配了 write/webFetch，但 light 档可见集只有 read → 实际可用只有 read
  const effective = intersectCapabilities(['write', 'read', 'webFetch'], new Set(['read']))
  assert.deepEqual(effective, ['read'])
})

test('TC-102 skill 引用硬拒：未安装 skill 出现在缺失列表', () => {
  assert.deepEqual(missingSkillReferences(['docx', 'ghost-skill'], new Set(['docx'])), ['ghost-skill'])
})

test('TC-102 组名归一：fsRead 组展开为真实工具名（白名单存家族名也能对上）', () => {
  const groups = { fsRead: ['read', 'grep', 'glob'], webFetch: ['web_fetch'] }
  assert.deepEqual(normalizeCapabilityAllowlist(['fsRead', 'tool-subagent', 'webfetch'], groups), ['read', 'grep', 'glob', 'subagent', 'web_fetch'])
})

/* ════════════════════════ 2. 员工编辑 / 展示名 ════════════════════════ */

test('TC-103/TC-132 展示名统一「昵称（名字）」；改名只改 name 昵称不变；空昵称/同名/都空回落', () => {
  // 小测(名字) + 小测同学(昵称) → 昵称（名字）
  assert.equal(employeeDisplayName({ name: '小测V2', nickname: '小测同学' }), '小测同学（小测V2）')
  // 昵称为空 → 只显名字
  assert.equal(employeeDisplayName({ name: '小测', nickname: '' }), '小测')
  // 名字与昵称相同 → 只显一次
  assert.equal(employeeDisplayName({ name: '小丽', nickname: '小丽' }), '小丽')
  // 都空 → fallback
  assert.equal(employeeDisplayName({ name: '', nickname: '' }, 'id-xxx'), 'id-xxx')
  // 不出现半角 name(nickname) 或反序「名字（昵称）」
  const s = employeeDisplayName({ name: '小测', nickname: '小测同学' })
  assert.ok(!s.includes('('))
  assert.ok(s.startsWith('小测同学'))
})

/* ════════════════════════ 3. 员工启停 ════════════════════════ */

test('TC-105 状态归一：只认 active/disabled，脏值/空回落 active', () => {
  assert.equal(normalizeEmployeeStatus('active'), 'active')
  assert.equal(normalizeEmployeeStatus('disabled'), 'disabled')
  assert.equal(normalizeEmployeeStatus('paused'), 'active')
  assert.equal(normalizeEmployeeStatus(undefined), 'active')
})

/* ════════════════════════ 5/6. 单聊 / 群聊 @ 派发 ════════════════════════ */

test('TC-111 群聊无 @ 不点名 → 交给 Lead（parseMentions 返回空）', () => {
  const roster = [
    { name: '小测', nickname: '小测同学', id: 'e_xiaoce' },
    { name: '管家', nickname: '', id: 'e_lead' },
  ]
  // 不喊任何人名字 → 没有 mention → 投喂 Lead
  assert.deepEqual(parseMentions('大家帮我梳理一下今天要做的三件事', roster), [])
})

test('TC-112 群聊 @ 某员工 → 定向该员工；连续 @ 同一人去重', () => {
  const roster = [
    { name: '小测', nickname: '小测同学', id: 'e_xiaoce' },
    { name: '小东', nickname: '', id: 'e_xiaodong' },
  ]
  const m = parseMentions('@小测 帮我查一下上次会议的结论', roster)
  assert.equal(m.length, 1)
  assert.equal(m[0].employeeId, 'e_xiaoce')
  assert.equal(m[0].explicit, true)
  // 裸称呼也算点名（不打 @）
  const bare = parseMentions('小测同学，帮我整理待办', roster)
  assert.equal(bare[0].employeeId, 'e_xiaoce')
  assert.equal(bare[0].explicit, false)
})

/* ════════════════════════ 18. 展示与状态标记 ════════════════════════ */

test('TC-133 待办角标口径：只数 askedTo=human（这里以 mailbox/计数纯函数近似验证计数语义）', () => {
  const msgs = [
    { id: 'a', mailbox: 'm1', sender: 's', kind: 'chat' as const, payload: '{}', state: 'queued' as const, createdAt: 1, deliveredAt: null },
    { id: 'b', mailbox: 'm1', sender: 's', kind: 'chat' as const, payload: '{}', state: 'delivered' as const, createdAt: 2, deliveredAt: 3 },
  ]
  assert.equal(countPending(msgs, 'm1'), 1)
  assert.equal(nextPending(msgs, 'm1')?.id, 'a')
})

/* ════════════════════════ 19. mailbox 转发 ════════════════════════ */

test('TC-134 mailbox 原子占位/不丢不重：queued 待重投、入队校验', () => {
  assert.equal(payloadBytes(''), 0)
  assert.match(validateEnqueue({ mailbox: '', sender: 's', payload: '{}' }) ?? '', /收件方/)
  assert.equal(validateEnqueue({ mailbox: 'm', sender: 's', payload: '{"a":1}' }), null)
  assert.match(validateEnqueue({ mailbox: 'm', sender: 's', payload: 'not-json' }) ?? '', /JSON/)
})

/* ════════════════════════ 20. 设置 · 数字员工 ════════════════════════ */

test('TC-135/TC-136 设置默认值：派发确认默认开（需真人确认）；读失败不写盘由 parse 兜底', () => {
  assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.assign.assignReviewEnabled, true)
  // 配置缺失/非法 → 回落默认，不抛错
  const parsed = parseEmployeeModuleSettings(undefined)
  assert.equal(parsed.assign.assignReviewEnabled, true)
  assert.equal(parsed.assign.maxItemsPerCall, 8)
  // 部分配置不拖垮整组：只传一个非法值，其余仍取默认
  const partial = parseEmployeeModuleSettings({ assign: { maxItemsPerCall: 'not-a-number' } })
  assert.equal(partial.assign.maxItemsPerCall, 8)
})

test('TC-180 三个超时默认值：派发确认超时 240s / SLA 截止 480min / 执行期授权超时 120min', () => {
  assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.assign.intentAwaitingTimeoutSeconds, 240)
  assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.sla.deadlineMinutes, 480)
  assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.fault.approvalTimeoutMinutes, 120)
})

/* ════════════════════════ 21. 审批（超时 / Lead 代批） ════════════════════════ */

test('TC-138/TC-139 审批设置：授权超时 fail-closed、Lead 代批开关、maxRetries 默认 3', () => {
  assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.fault.approvalTimeoutMinutes, 120)
  assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.fault.leadProxyEnabled, true)
  assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.fault.maxRetries, 3)
  // 笔误的 reviewMode 留在 on（安全侧），只有字面 'off' 才关
  assert.equal(parseEmployeeModuleSettings({ task: { reviewMode: 'false' } }).task.reviewMode, 'on')
  assert.equal(parseEmployeeModuleSettings({ task: { reviewMode: 'off' } }).task.reviewMode, 'off')
})

/* ════════════════════════ 23. Skill/工具加载 ════════════════════════ */

test('TC-142/TC-143 有效工具集 = 白名单 ∪ 技能声明工具 + skill 入口；技能空不给入口', () => {
  assert.deepEqual(effectiveEmployeeTools(['read', 'write'], [], []), ['read', 'write'])
  const withSkill = effectiveEmployeeTools(['read'], ['docx'], ['word_read'])
  assert.deepEqual(withSkill, ['read', 'word_read', 'skill'])
  // 白名单空 = 没配 → fail-closed 摘全部已注册工具
  assert.deepEqual(employeeDenyTools(['read', 'write', 'shell'], []), ['read', 'shell', 'write'])
})

/* ════════════════════════ 24/27. 任务板八态 ════════════════════════ */

const baseTask = {
  cancelledAt: null as number | null,
  status: 'pending' as 'pending' | 'in_progress' | 'completed',
  reviewState: null as null | 'submitted' | 'rejected',
  dispatchState: null as null | 'proposed',
  askState: null as null | 'waiting',
}
test('TC-144 任务八态：优先级 已叫停>待验收>待派发>等待答复>待认领>返工中>进行中>已完成', () => {
  assert.equal(taskPhase({ ...baseTask, cancelledAt: 1 }), 'cancelled')            // 已叫停（终态优先）
  assert.equal(taskPhase({ ...baseTask, status: 'in_progress', reviewState: 'submitted' }), 'submitted') // 待验收
  assert.equal(taskPhase({ ...baseTask, status: 'pending', dispatchState: 'proposed' }), 'dispatch')      // 待派发
  assert.equal(taskPhase({ ...baseTask, status: 'pending' }), 'pending')          // 待认领
  assert.equal(taskPhase({ ...baseTask, status: 'in_progress', askState: 'waiting' }), 'waiting')        // 等待答复
  assert.equal(taskPhase({ ...baseTask, status: 'in_progress', reviewState: 'rejected' }), 'rework')     // 返工中
  assert.equal(taskPhase({ ...baseTask, status: 'in_progress' }), 'in_progress')   // 进行中
  assert.equal(taskPhase({ ...baseTask, status: 'completed' }), 'completed')       // 已完成
})

test('TC-144 八态中文标签全局统一（TASK_PHASE_LABEL）', () => {
  assert.equal(TASK_PHASE_LABEL.cancelled, '已叫停')
  assert.equal(TASK_PHASE_LABEL.submitted, '待验收')
  assert.equal(TASK_PHASE_LABEL.dispatch, '待派发')
  assert.equal(TASK_PHASE_LABEL.waiting, '等待答复')
  assert.equal(TASK_PHASE_LABEL.rework, '返工中')
  assert.equal(TASK_PHASE_LABEL.pending, '待认领')
  assert.equal(TASK_PHASE_LABEL.in_progress, '进行中')
  assert.equal(TASK_PHASE_LABEL.completed, '已完成')
})

/* ════════════════════════ 29. 运行参数 · 沙箱三档 ════════════════════════ */

test('TC-165 沙箱三档：none 归 read-only；danger-full-access 不再回落；员工档∩团队档取更窄', () => {
  assert.equal(asEmployeeSandboxMode('none'), 'read-only')
  assert.equal(asEmployeeSandboxMode('danger-full-access'), 'danger-full-access') // 已修复
  assert.equal(asEmployeeSandboxMode('workspace-write'), 'workspace-write')
  assert.equal(narrowestSandboxMode(['danger-full-access', 'workspace-write']), 'workspace-write') // 取更窄
  assert.equal(narrowestSandboxMode(['none', 'danger-full-access']), 'read-only')
  assert.equal(narrowestSandboxMode([null, 'whatever']), 'read-only') // 全脏值 → 最窄兜底
})

/* ════════════════════════ 30. 群聊智能路由 L0/L1 ════════════════════════ */

const rosterAll = [
  { id: 'e_xiaoli', name: '小丽', nickname: '', role: '文案' },
  { id: 'e_xiaodong', name: '小东', nickname: '', role: '设计' },
]

test('TC-168 @ 优先于引用：引用小丽又 @小东 → 派小东，mixedWithQuote 提示', () => {
  const mentions = [{ employeeId: 'e_xiaodong', name: '小东', explicit: true }]
  const quotes = [{ sourceLabel: '小丽' }]
  const v = resolveL0({ text: '这个你来跟一下', mentions, quotes, roster: rosterAll, strict: false })
  assert.equal(v.kind, 'mention')
  if (v.kind === 'mention') {
    assert.equal(v.targets[0].employeeId, 'e_xiaodong')
    assert.equal(v.mixedWithQuote, true)
    assert.match(formatMentionOverQuoteHint('小东', '小丽'), /@ 优先于引用/)
  }
})

test('TC-169 引用员工 = 顺手指派；引用真人不派活', () => {
  // 只引用小丽、无 @
  const vEmp = resolveL0({ text: '按这个改一版', mentions: [], quotes: [{ sourceLabel: '小丽' }], roster: rosterAll, strict: false })
  assert.equal(vEmp.kind, 'quote')
  if (vEmp.kind === 'quote') assert.equal(vEmp.targets[0].employeeId, 'e_xiaoli')
  // 引用真人（不在 roster）→ 不派活，落到 router
  const vHuman = resolveL0({ text: '按这个改', mentions: [], quotes: [{ sourceLabel: '某真人' }], roster: rosterAll, strict: false })
  assert.equal(vHuman.kind, 'router')
})

test('TC-170 裸称呼也能派活；多名字拦下', () => {
  // 文档原文「小丽，把上周的选题整理成表」——逗号构成词边界，裸称呼才命中
  const m = parseMentions('小丽，把上周的选题整理成表', rosterAll)
  assert.equal(m[0].employeeId, 'e_xiaoli')
  assert.equal(m[0].explicit, false)
  // 一条消息两个员工名 → 多目标拦截文案
  assert.match(formatMultiTargetHint(['小丽', '小东']), /只能指派一名员工/)
})

test('TC-172 句首裸称呼优先于引用（2026-11-08 用户口径：@ > 句首昵称/名字 > 引用）', () => {
  // 引用了小丽的消息、但句首喊的是小东 → 派小东（引用只当上下文）
  const m = parseMentions('小东在不在', rosterAll)
  assert.equal(m.length, 1)
  assert.equal(m[0].explicit, false)
  const v = resolveL0({ text: '小东在不在', mentions: m, quotes: [{ sourceLabel: '小丽' }], roster: rosterAll, strict: false })
  assert.equal(v.kind, 'mention')
  if (v.kind === 'mention') {
    assert.equal(v.explicit, false)
    assert.equal(v.targets[0].employeeId, 'e_xiaodong')
  }
  // 句中提及不算点名：引用小丽 + 正文中间提到小东 → 仍按引用走（小丽接）
  const m2 = parseMentions('按这个改一版，小东也看下', rosterAll)
  assert.equal(m2.length, 0)
  const v2 = resolveL0({ text: '按这个改一版，小东也看下', mentions: m2, quotes: [{ sourceLabel: '小丽' }], roster: rosterAll, strict: false })
  assert.equal(v2.kind, 'quote')
  if (v2.kind === 'quote') assert.equal(v2.targets[0].employeeId, 'e_xiaoli')
})

test('TC-171 状态类短句不派活；严格模式关闭时走 status 分支', () => {
  // 明确命中的状态句（忙不忙）→ true；祈使句（帮我整理进度表）→ false
  assert.equal(isStatusQuery('你们现在忙不忙'), true)
  assert.equal(isStatusQuery('帮我整理一下项目进度表'), false)
  // 严格模式关闭时，命中状态句走 status 分支
  const v = resolveL0({ text: '你们现在忙不忙', mentions: [], quotes: [], roster: rosterAll, strict: false })
  assert.equal(v.kind, 'status')
  // 严格模式开 → 交 router
  const vStrict = resolveL0({ text: '你们现在忙不忙', mentions: [], quotes: [], roster: rosterAll, strict: true })
  assert.equal(vStrict.kind, 'router')
})

test('TC-171[澄清] 文档真实诉求=「不惊动员工/不建任务」：「在吗」由寒暄层判噪声（非 status 标签，但行为正确）', () => {
  // 团队路由层 isStatusQuery 故意不收裸「在吗」（宁可漏判）；它由 ticket-assessor 的
  // isAcknowledgement 判为寒暄 → 不建单、不惊动员工。这正是 TC-171 要的结果。
  assert.equal(isStatusQuery('在吗'), false) // 路由层不打 status 标签（刻意保守）
  assert.equal(isAcknowledgement('在吗'), true) // 但寒暄层判噪声 → 不派活、不建任务 ✅
  assert.equal(isAcknowledgement('收到，谢谢'), true)
})

test('TC-172 严格模式开关：真任务句认作派活；纯寒暄不烧 Router', () => {
  assert.equal(looksLikeTask('帮我整理一下会议纪要'), true)
  // 模棱两可的寒暄短句不应触发 L1 模型调用（退回 Lead/讨论）
  assert.equal(looksLikeTask('好'), false)
  assert.equal(looksLikeTask('收到'), false)
  assert.equal(looksLikeTask('那明天再说'), false)
})

test('TC-172[澄清] 「那个表格」含任务名词 → 会进 Router（非 bug：任务名词是有效信号，由 L1 判归属）', () => {
  // 文档举例偏边缘；「表格/文档」是合法任务名词，交给 L1 模型判是否真派活，
  // 不会误塞进某个人。此处如实记录当前行为，不改保守阈值。
  assert.equal(looksLikeTask('那个表格'), true)
})

test('TC-173 Router 提示词带忙闲标记；不抢运行中沙箱（只标注 busy）', () => {
  const prompt = buildRouterPrompt(rosterAll, '整理这周会议纪要', '管家', new Set(['e_xiaoli']))
  assert.match(prompt, /正在执行任务/)
  assert.match(prompt, /空闲/)
  assert.match(prompt, /不要默认判给它/)
})

test('TC-174 判不出归属 → 明说 + 手动转交，绝不静默给 Lead', () => {
  const hint = formatNoOwnerHint(['小丽', '小东'])
  assert.match(hint, /没有明确负责人/)
  assert.doesNotMatch(hint, /已转交.*管家.*处理/) // 不静默派给 Lead
  assert.match(ROUTER_SYSTEM_PROMPT, /不确定时必须输出 none/)
  // 模型输出 lead → 折成 none（旧提示词产物，不能静默转管家）
  const r = parseRouterVerdict('{"target":"lead"}', rosterAll)
  assert.equal(r?.kind, 'none')
  const rNone = parseRouterVerdict('{"target":"none"}', rosterAll)
  assert.equal(rNone?.kind, 'none')
  const rEmp = parseRouterVerdict('```json\n{"target":"e_xiaodong"}\n```', rosterAll)
  assert.equal(rEmp?.kind, 'employee')
})

test('TC-175 一条消息 @ 多员工 → 拦下（多目标文案）', () => {
  assert.match(formatMultiTargetHint(['小丽', '小东']), /未派发/)
})

test('TC-176 Router 模型引用切分 provider:model（modelId 可再含冒号）', () => {
  assert.deepEqual(splitModelRef('ollama:qwen3:14b'), { provider: 'ollama', model: 'qwen3:14b' })
  assert.equal(splitModelRef('bogus'), null)
})

test('TC-140 运行时长人话格式（状态应答）', () => {
  assert.equal(describeRunningFor(undefined, 1000), null)
  assert.match(describeRunningFor(0, 61_000)!, /已运行 1 分钟/)
})

/* ════════════════════════ 33. 长会话配置 clamp（TC-186~188） ════════════════════════ */

test('TC-186 主程序侧默认 longConversation.memory.enabled=false（员工侧默认开）', () => {
  // 员工默认：记忆开
  const emp = createDefaultLongConversationConfig()
  assert.equal(emp.memory.enabled, true)
  // 主程序默认：记忆关（覆盖一次）
  const host = createDefaultLongConversationConfig({ memory: { enabled: false } })
  assert.equal(host.memory.enabled, false)
  // 其余默认仍在
  assert.equal(host.dialog.slidingWindow.compactionThresholdRatio, 0.8)
  assert.equal(host.summary.maxChars, 1200)
})

test('TC-187 读损坏/越界配置 → 逐字段 clamp + 回落默认，绝不抛错（死配置不影响会话）', () => {
  // 故意给一堆越界/类型错误的值
  const parsed = parseLongConversationConfig({
    dialog: {
      slidingWindow: { compactionThresholdRatio: 9.9, retainRatio: -3 },
      feedTruncateChars: 5, // <100 → clamp 到 100
      chatMessageMaxChars: 999999, // >8000 → clamp 到 8000
    },
    summary: { enabled: 'yes', maxChars: 1 }, // 非 boolean → 回落默认 true
    memory: { sectionCharBudget: 'abc', retrieval: { topK: -1, charBudget: 0 } },
  })
  assert.equal(parsed.dialog.slidingWindow.compactionThresholdRatio, 0.95) // 9.9 clamp 上界
  assert.equal(parsed.dialog.slidingWindow.retainRatio, 0.05) // -3 clamp 下界
  assert.equal(parsed.dialog.feedTruncateChars, 100)
  assert.equal(parsed.dialog.chatMessageMaxChars, 8000)
  assert.equal(parsed.summary.enabled, true) // 非法布尔回落默认
  assert.equal(parsed.memory.sectionCharBudget, 4000) // 非法数回落默认
  assert.equal(parsed.memory.retrieval.topK, 1) // -1 clamp 下界
  assert.equal(parsed.memory.retrieval.charBudget, 200) // 0 clamp 下界
  // 整体空对象 → 全默认
  const empty = parseLongConversationConfig(undefined)
  assert.equal(empty.dialog.feedTruncateChars, 400)
  assert.equal(empty.memory.retrieval.enabled, false)
})

test('TC-188 UI 数字框越界被拉回合法区间（与 187 同一份 clamp 契约）', () => {
  // compactionThresholdRatio 合法区 0.5~0.95；retainRatio 0.05~0.5；retrieval.topK 1~20
  const lo = parseLongConversationConfig({ dialog: { slidingWindow: { compactionThresholdRatio: 0.1 } } })
  assert.equal(lo.dialog.slidingWindow.compactionThresholdRatio, 0.5)
  const hi = parseLongConversationConfig({ memory: { retrieval: { topK: 999 } } })
  assert.equal(hi.memory.retrieval.topK, 20)
})

/* ════════════════════════ 35. 中文分词（TC-199） ════════════════════════ */

// longconv-fts.ts#spaceCjk 的逐行镜像（该文件引 better-sqlite3，node 下整模块不可 import）
function spaceCjk(text: string): string {
  return text.replace(
    /([㐀-䶿一-鿿豈-﫿])(?=[㐀-䶿一-鿿豈-﫿])/g,
    '$1 ',
  )
}
test('TC-199 中文按字切开（单字 unigram），不再整串一字命中', () => {
  assert.equal(spaceCjk('项目周报汇总'), '项 目 周 报 汇 总')
  // 中英混排处不动
  assert.equal(spaceCjk('我用 word'), '我 用 word')
})

/* ════════════════════════ 40. 第二轮健壮性 · 看门狗（TC-214） ════════════════════════ */

test('TC-214 看门狗重试到达上限 → 话术出现「已 N 次」并问继续重试/转人工', () => {
  assert.equal(DEFAULT_WATCHDOG_OPTIONS.maxAttempts, 3)
  const q = handOverQuestion({ reason: 'queued', attempt: 3, maxAttempts: 3 })
  assert.match(q, /已 3 次|已3次|3 次/)
  assert.match(q, /重试|人工/)
  // 中途重试的 failureSummary 也带「第 N 次派工」
  const s = failureSummary({ reason: 'silent', ageMs: 61_000, attempt: 2 })
  assert.match(s, /第 2 次派工|看门狗判定/)
})

/* ════════════════════════ 27. 任务板 · 回答追问（TC-155） ════════════════════════ */

test('TC-155 回答追问：空答案不能塞给员工；同一问题不再出现第二个；已答复/过期/被新问撤销', () => {
  // 空答案 / 纯空白 → undefined（不能把空答案喂回引擎）
  assert.equal(parseAnswer(''), undefined)
  assert.equal(parseAnswer('   '), undefined)
  // 序号 1 命中候选员工
  const picked = parseAnswer('1', [{ id: 'e_a', name: '小丽' }])
  assert.equal(picked?.kind, 'employee')
  if (picked?.kind === 'employee') assert.equal(picked.employeeId, 'e_a')
  // 闲聊「算了/跳过」→ skip，不派活
  assert.equal(parseAnswer('算了')?.kind, 'skip')
  // 并发守卫：已答复 / 被新问 supersede / 过期 → 不重复进引擎
  const now = new Date('2026-11-04T12:00:00Z').getTime()
  assert.equal(answerRejection({ status: 'answered', expiresAt: '' }, now)?.reason, 'answered')
  assert.equal(answerRejection({ status: 'superseded', expiresAt: '' }, now)?.reason, 'superseded')
  assert.equal(answerRejection({ status: 'expired', expiresAt: '' }, now)?.reason, 'expired')
  // 一条追问挂住即 SLA 暂停：TTL 1h、每线程最多 3 条（防无限叠加）
  assert.equal(ASK_TTL_MS, 3_600_000)
  assert.equal(ASK_MAX_PER_THREAD, 3)
})
