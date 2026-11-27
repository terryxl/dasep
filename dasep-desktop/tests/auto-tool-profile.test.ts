import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildNotFoundReason,
  filterAssemblySections,
  filterAssemblyTools,
  filterBusinessTools,
  filterSkillTools,
  skillDenyNames,
  parseInvokedPackSkillIds,
  MAX_CONSECUTIVE_NOT_FOUND,
  NOT_FOUND_SENTINEL,
  slimSchemas,
  USER_BANNER_TEXT,
} from '../host/dasep-auto-tool-profile.ts'
import { toolsToHide } from '../src/lib/tool-profile.ts'

test('buildNotFoundReason: 未达上限 → 提示工具未启用（轻量隐藏）+ 可用工具清单', () => {
  const r = buildNotFoundReason('shell', ['read', 'write', 'edit', 'glob', 'grep'], false)
  assert.equal(r.includes('工具 shell 在当前会话未启用'), true)
  assert.equal(r.includes('read, write, edit, glob, grep'), true)
  assert.equal(r.startsWith(NOT_FOUND_SENTINEL), true)
  // 旧文案「工具 X 不存在」已废弃：工具本身存在，只是被 light 档隐藏——避免误导
  assert.equal(r.includes('工具 shell 不存在'), false)
})

test('buildNotFoundReason: 达到上限 → 要求直接自然语言回答，仍是哨兵前缀', () => {
  const r = buildNotFoundReason('shell', ['read', 'write', 'edit', 'glob', 'grep'], true)
  assert.equal(r.startsWith(NOT_FOUND_SENTINEL), true)
  assert.equal(r.includes('请停止调用工具'), true)
  assert.equal(r.includes('直接用自然语言回答'), true)
  // 达上限时不应再出现「工具 X 不存在」措辞
  assert.equal(r.includes('不存在，当前会话'), false)
})

test('buildNotFoundReason: 可用工具清单为空也不抛', () => {
  const r = buildNotFoundReason('x', [], false)
  assert.equal(typeof r, 'string')
  assert.equal(r.startsWith(NOT_FOUND_SENTINEL), true)
})

test('MAX_CONSECUTIVE_NOT_FOUND 阈值常量合理', () => {
  assert.equal(typeof MAX_CONSECUTIVE_NOT_FOUND, 'number')
  assert.ok(MAX_CONSECUTIVE_NOT_FOUND >= 1, '阈值至少为 1')
})

test('USER_BANNER_TEXT 已润色且非空，不指向不存在的「高级推理」控件', () => {
  assert.equal(typeof USER_BANNER_TEXT, 'string')
  assert.ok(USER_BANNER_TEXT.length > 0)
  // #5 修复：旧文案指向不存在的「高级推理」控件（死胡同），已改为真实可操作项（权限档 / 模型）。
  assert.equal(USER_BANNER_TEXT.includes('高级推理'), false)
  assert.ok(
    USER_BANNER_TEXT.includes('权限') || USER_BANNER_TEXT.includes('模型'),
    '文案应指向真实操作（权限档 / 模型），不能指向不存在的控件',
  )
})

test('NOT_FOUND_SENTINEL 稳定且可被前端剥离', () => {
  const r = buildNotFoundReason('shell', ['read'], false)
  assert.equal(r.startsWith(NOT_FOUND_SENTINEL), true)
  // 前端剥离哨兵后的纯展示文案不应再含哨兵
  const display = r.slice(NOT_FOUND_SENTINEL.length).trimStart()
  assert.equal(display.startsWith('['), false)
})

/** 构造一份与 DSH wireSchemas 同形的工具 schema（name 在顶层）。 */
function tool(name: string): { name: string; description: string; parameters: object } {
  return { name, description: `${name} desc`, parameters: {} }
}

/* ── slimSchemas：schema 文案瘦身（2026-10-16 token 成本优化） ───────────────── */

/** 非核心工具（如 web_fetch）：长 description 压到阈值内，保留首句核心语义。 */
test('slimSchemas: 非核心工具长 description 压缩且保留首句', () => {
  const desc = 'Fetch a URL and return its content. Supports http and https schemes. ' +
    'Returns the page text with optional extraction rules. Best used for retrieving ' +
    'public web pages; do not use for authenticated services.'
  const r = slimSchemas([{ name: 'web_fetch', description: desc, parameters: { type: 'object' } }])
  assert.equal(r.changed, 1)
  const t = r.tools[0] as { name: string; description: string }
  assert.equal(t.name, 'web_fetch')
  assert.ok(t.description.length < desc.length)
  assert.equal(t.description.startsWith('Fetch a URL and return its content.'), true)
})

/** 核心工具（read）：超核心阈值（240）才压，压后仍保留首句。 */
test('slimSchemas: 核心工具 description 阈值放宽（240），超限也压缩', () => {
  const desc = 'Read a file from the filesystem and return its contents. ' +
    'Supports text and binary files, optional offset/limit pagination, line numbers, ' +
    'and thumbnail rendering for images. Use this for any file reading task before ' +
    'considering grep or glob. Handles large files by streaming in chunks.'.repeat(2)
  const r = slimSchemas([{ name: 'read', description: desc, parameters: {} }])
  assert.equal(r.changed, 1)
  const t = r.tools[0] as { description: string }
  assert.ok(t.description.length <= 240, `核心工具压到 ${t.description.length} ≤ 240`)
  assert.equal(t.description.startsWith('Read a file from the filesystem'), true)
})

/** 参数 description 压缩：字段名 / 类型 / required / 其它结构全部保留。 */
test('slimSchemas: 参数说明压缩但字段结构不动', () => {
  const schema = {
    name: 'todo_write',
    description: 'Create a todo item in the current session and return the created todo ' +
      'with its id and status for later reference. Supports due dates, priorities, ' +
      'and project grouping when the corresponding fields are provided; updates and ' +
      'completions should be routed through the dedicated todo management tools.',
    parameters: {
      type: 'object',
      required: ['title'],
      properties: {
        title: {
          type: 'string',
          description: 'The title of the todo item to create. Must be concise ' +
            'and actionable, phrased as an imperative sentence for clarity.',
        },
        due: { type: 'string', description: '可选截止时间' },
      },
    },
  }
  const r = slimSchemas([schema])
  assert.equal(r.changed, 2) // 工具 description + title 字段说明各计一次
  const t = r.tools[0] as typeof schema & {
    description: string
    parameters: { required: string[]; properties: Record<string, { description?: string }> }
  }
  assert.equal(t.name, 'todo_write')
  assert.equal(t.parameters.required[0], 'title') // required 不动
  assert.equal(t.parameters.properties.title.type, 'string') // 类型不动
  assert.ok((t.parameters.properties.title.description ?? '').length <= 64)
  assert.equal(t.parameters.properties.due.description, '可选截止时间') // 短文案原样
  assert.ok(t.parameters.properties.title.description?.startsWith('The title of the todo') === true)
})

/** 短文案 / 无 name / 非对象项：原样保留，changed 不误计。 */
test('slimSchemas: 短文案与非工具项原样保留', () => {
  const short = { name: 'glob', description: 'Find files by pattern.', parameters: {} }
  const noName = { description: 'x'.repeat(500), parameters: {} }
  const notObj = 'not-an-object'
  const r = slimSchemas([short, noName, notObj])
  assert.equal(r.changed, 0)
  assert.equal(r.tools[0], short)
  assert.equal(r.tools[1], noName)
  assert.equal(r.tools[2], notObj)
})

/** 入参不被修改（不改原 schema）。 */
test('slimSchemas: 入参不被修改', () => {
  const schema = {
    name: 'web_fetch',
    description: 'Long description that definitely exceeds the non-core threshold of ' +
      'one hundred and forty characters for the other tools category here.',
    parameters: {},
  }
  const before = JSON.stringify(schema)
  slimSchemas([schema])
  assert.equal(JSON.stringify(schema), before)
})

test('filterAssemblyTools: light 档裁掉核心集外工具，保留文件五件套 + 办公高频', () => {
  const all = [
    'workflow', 'pwsh', 'edit', 'subagent_fork', 'update_goal', 'todo_write', 'write',
    'glob', 'grep', 'list_agents', 'read_image', 'read', 'web_search', 'web_fetch',
    'ask_user_question', 'present', 'job_list', 'get_goal', 'bash', 'plugin_manager',
  ].map(tool)
  const kept = filterAssemblyTools(all, 'light') as { name: string }[]
  assert.deepEqual(
    kept.map((t) => t.name).sort(),
    // light 核心集 = 文件五件套 + read_image / web_fetch / ask_user_question / present。
    // web_search 2026-11-04 P0 下线（DSH 侧未注册）→ 与 todo_write 一样不在保留集，
    // 故这里留在 all 里作为「应被裁掉」的样本。
    [
      'edit', 'glob', 'grep', 'read', 'write',
      'read_image', 'web_fetch',
      'ask_user_question', 'present',
    ].sort(),
  )
})

test('filterAssemblyTools: 协作工具（含 Lead 派活）在 light 档恒保留（2026-11-26 卡住回归）', () => {
  // 事故：host 读不到 ctx.dasepEmployeeCollabToolIds（Proxy throw）→ 豁免空集 →
  // task_assign / team_task_status / team_chat_say 被 light 档全摘 → 管家空转 300s 超时。
  // 修复后协作工具恒豁免，不依赖任何 ctx 判定；身份把关在 assembly / execute 两层。
  const collab = [
    'task_report', 'task_complete', 'task_ask', 'task_list_mine', 'teammate_message',
    'team_chat_say', 'task_delegate', 'team_chat_read', 'routine_manage',
    'team_form', 'task_assign', 'task_update', 'task_answer', 'team_task_status',
    'task_cancel', 'team_pending_approvals', 'approval_decide',
    'team_provision_preview', 'team_provision_commit',
  ]
  const kept = filterAssemblyTools(collab.map(tool), 'light') as { name: string }[]
  assert.deepEqual(kept.map((t) => t.name).sort(), [...collab].sort())
})

test('filterAssemblyTools: 绝不裁 run_code（ptc 模式下它是唯一工具，裁了=空工具集）', () => {
  const all = ['run_code', 'pwsh', 'workflow'].map(tool)
  const kept = filterAssemblyTools(all, 'light') as { name: string }[]
  assert.deepEqual(kept.map((t) => t.name).sort(), ['run_code'])
})

test('filterAssemblySections: 裁掉被隐藏工具自带的段落（tool:<name>），保留其它段', () => {
  const sections = [
    { name: 'tool:workflow', text: 'use workflow…' },
    { name: 'tool:read', text: 'use read…' },
    { name: 'sandbox-policy', text: 'policy…' },
    { name: 'tool:lsp', text: 'lsp…' },
  ]
  const kept = filterAssemblySections(sections, new Set(['workflow', 'lsp'])) as { name: string }[]
  assert.deepEqual(kept.map((s) => s.name), ['tool:read', 'sandbox-policy'])
})

test('filterAssemblySections: 没有隐藏工具时原样返回副本', () => {
  const sections = [{ name: 'tool:workflow' }, { name: 'x' }]
  const kept = filterAssemblySections(sections, new Set())
  assert.equal(kept.length, 2)
  assert.notEqual(kept, sections)
})

test('filterAssemblyTools: strong 档原样全保留', () => {
  const all = ['workflow', 'pwsh', 'read'].map(tool)
  const kept = filterAssemblyTools(all, 'strong')
  assert.equal(kept.length, 3)
})

test('filterAssemblyTools: 缺 name / 非 object 的项不误删', () => {
  const weird = [tool('read'), { nope: 1 }, null, 42, tool('pwsh')] as unknown[]
  const kept = filterAssemblyTools(weird, 'light')
  // read 保留；pwsh 被 light 摘除；无 name 的三项原样保留
  const names = kept.filter((t): t is { name: string } => t !== null && typeof t === 'object' && 'name' in (t as object))
    .map((t) => t.name)
  assert.deepEqual(names.sort(), ['read'])
  assert.equal(kept.length, 4)
})

test('filterAssemblyTools: 全是核心工具时返回等价副本（不改动入参）', () => {
  const all = ['read', 'write'].map(tool)
  const kept = filterAssemblyTools(all, 'light')
  assert.equal(kept.length, 2)
  assert.notEqual(kept, all)
})

// ── 业务表工具按「本轮是否引用全域数映表单」裁剪（2026-10-17）──────────────────

test('filterBusinessTools: 摘掉四个业务表工具，本地工具原样保留', () => {
  const all = ['read', 'write', 'dasep_table_list', 'dasep_export_xlsx', 'dasep_table_update', 'dasep_table_delete'].map(tool)
  const kept = filterBusinessTools(all)
  const names = kept.map((t) => (t as { name: string }).name)
  assert.deepEqual(names, ['read', 'write'])
})

test('filterBusinessTools: 无业务工具时返回等价副本（不改动入参）', () => {
  const all = ['read', 'pwsh'].map(tool)
  const kept = filterBusinessTools(all)
  assert.equal(kept.length, 2)
  assert.notEqual(kept, all)
})

test('filterBusinessTools: 缺 name / 非 object 的项不误删', () => {
  const weird = [tool('dasep_table_list'), { nope: 1 }, null, 42] as unknown[]
  assert.equal(filterBusinessTools(weird).length, 3)
})

// ── 技能工具按「本会话已激活技能」裁剪（2026-10-19 用户口径：技能是关的，只有引用技能才出来）──

const OFFICE = new Set(['summarize_documents', 'word_create', 'pdf_split', 'ppt_slides'])

test('filterSkillTools: 未激活任何技能 → 技能工具全摘，核心工具原样保留', () => {
  const all = ['read', 'skill', 'summarize_documents', 'ppt_slides'].map(tool)
  const kept = filterSkillTools(all, OFFICE, new Set())
  const names = kept.map((t) => (t as { name: string }).name)
  assert.deepEqual(names, ['read', 'skill'])
})

test('filterSkillTools: 只保留已激活技能 allow_tools 并集内的工具', () => {
  const all = ['read', 'skill', 'summarize_documents', 'word_create', 'pdf_split'].map(tool)
  // 只激活了 doc-summary（summarize_documents）：word_create / pdf_split 仍摘。
  const kept = filterSkillTools(all, OFFICE, new Set(['summarize_documents']))
  const names = kept.map((t) => (t as { name: string }).name)
  assert.deepEqual(names, ['read', 'skill', 'summarize_documents'])
})

test('filterSkillTools: 非技能工具不受影响；无 name 项不误删', () => {
  const weird = [tool('pwsh'), tool('summarize_documents'), { nope: 1 }, null] as unknown[]
  const kept = filterSkillTools(weird, OFFICE, new Set())
  assert.equal(kept.length, 3)
  assert.equal((kept[0] as { name: string }).name, 'pwsh')
})

test('filterSkillTools: officeNames 空集（无技能包）→ 原样返回等价副本（fail-open 口径）', () => {
  const all = ['read', 'summarize_documents'].map(tool)
  const kept = filterSkillTools(all, new Set(), new Set())
  assert.equal(kept.length, 2)
  assert.notEqual(kept, all)
})

// ── 技能轴独立于任务档：strong 档未激活技能工具仍摘（2026-11-13 用户口径）─────────

test('skillDenyNames: 未激活技能工具进 deny，非技能工具不进', () => {
  const deny = skillDenyNames(['read', 'skill', 'summarize_documents', 'ppt_slides', 'pwsh'], OFFICE, new Set())
  assert.deepEqual(deny.sort(), ['ppt_slides', 'summarize_documents'].sort())
})

test('skillDenyNames: 已激活技能的 allow_tools 豁免，不进 deny', () => {
  const deny = skillDenyNames(
    ['summarize_documents', 'word_create', 'pdf_split'],
    OFFICE,
    new Set(['summarize_documents']),
  )
  assert.deepEqual(deny, ['word_create', 'pdf_split'])
})

test('skillDenyNames: 技能包全集为空 → deny 空集（fail-open 不裁）', () => {
  assert.deepEqual(skillDenyNames(['read', 'summarize_documents'], new Set(), new Set()), [])
})

// ── 任务档轴给技能轴让路（2026-10-19）：已激活技能的 allow_tools 必须从 light 摘除集豁免 ──
// 否则「引用技能 → skill 激活成功 → 工具仍被 light 当非核心摘掉」= 引用白引。

test('toolsToHide: light 档默认摘掉技能工具（历史行为，无豁免时）', () => {
  const hidden = toolsToHide(['read', 'skill', 'summarize_documents', 'ppt_slides'], 'light')
  assert.deepEqual(hidden, ['summarize_documents', 'ppt_slides'])
})

test('toolsToHide: extraKeep 内的技能工具不被 light 摘掉（引用了技能就用得上）', () => {
  const hidden = toolsToHide(
    ['read', 'skill', 'summarize_documents', 'ppt_slides'],
    'light',
    new Set(['summarize_documents']),
  )
  assert.deepEqual(hidden, ['ppt_slides'])
})

test('toolsToHide: strong 档一律不摘，extraKeep 无影响', () => {
  assert.deepEqual(toolsToHide(['read', 'pwsh', 'summarize_documents'], 'strong', new Set()), [])
})

test('filterAssemblyTools: light 补刀豁免已激活技能的工具（两轴不打架）', () => {
  const all = ['read', 'skill', 'summarize_documents', 'ppt_slides', 'pwsh'].map(tool)
  const kept = filterAssemblyTools(all, 'light', new Set(['summarize_documents'])) as { name: string }[]
  // read / skill 是核心集，summarize_documents 是豁免项；ppt_slides / pwsh 仍摘。
  assert.deepEqual(kept.map((t) => t.name), ['read', 'skill', 'summarize_documents'])
})

// ── 显式 `/技能` 引用补登 skillRef（2026-11-13 回归：/ 引用走 tool-skill 注入正文，
// 不经 skill 工具、不触发 post-execute 登记，技能工具被全 deny → 引用后无响应）──

const PACK_IDS = new Set(['doc-summary', 'docx'])

test('parseInvokedPackSkillIds: 行首 `/技能` 命中技能包 id', () => {
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/doc-summary  你好' }] },
  ]
  assert.deepEqual(parseInvokedPackSkillIds(messages, PACK_IDS), ['doc-summary'])
})

test('parseInvokedPackSkillIds: 非技能命令名 / 文件路径 / 分数不命中', () => {
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '看下 /plan 这个任务，路径 /usr/bin，比例 5/8' }] },
  ]
  assert.deepEqual(parseInvokedPackSkillIds(messages, PACK_IDS), [])
})

test('parseInvokedPackSkillIds: 非直接用户消息（技能注入 / 目录）不扫描', () => {
  const messages = [
    { source: { kind: 'skill-invocation', name: 'doc-summary' }, content: [{ type: 'text', text: '/doc-summary' }] },
    { source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '/docx' }] },
  ]
  assert.deepEqual(parseInvokedPackSkillIds(messages, PACK_IDS), [])
})

test('parseInvokedPackSkillIds: 多个手势去重保序；空包 fail-open 返回空', () => {
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/docx 先看 /docx 再 /doc-summary' }] },
  ]
  assert.deepEqual(parseInvokedPackSkillIds(messages, PACK_IDS), ['docx', 'doc-summary'])
  assert.deepEqual(parseInvokedPackSkillIds(messages, new Set()), [])
})
