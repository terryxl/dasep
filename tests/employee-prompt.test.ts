/**
 * 员工自建系统提示测试（`dasep-modules/dasep-employee/backend/src/domain/employee-prompt.ts`）。
 *
 * 跑法：`node --test tests/employee-prompt.test.ts`（需先编译模块后端 dist）
 *
 * 守的是 2026-11-01 的设计硬约束 —— 员工提示词**不再复用主程序任务对话那套**：
 *   ① 工具目录来自**真正上 wire 的工具**（名字 + 参数签名 + 描述），不是配置清单；
 *   ② 权限段三档都在、当前档打标，边界文案由 `permission-matrix.json` 驱动（改矩阵 → 文案变）；
 *   ③ 技能段区分「配了且存在」「配了但没装」「压根没配」，不谎报缺失；
 *   ④ 段落顺序固定、全部 `interpolate: false`（人设是自由文本，不能让装配把它当模板插值）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildEmployeeIdentitySection,
  buildEmployeePermissionSection,
  buildEmployeeToolsSection,
  buildEmployeeSkillsSection,
  buildEmployeeSettingsSection,
  buildEmployeePromptSections,
} from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'

/** 精简版权限矩阵（与 config/permission-matrix.json 同形，只留断言用到的字段）。 */
const MATRIX = {
  modeOrder: ['read-only', 'workspace-write', 'danger-full-access'],
  toolGroups: { fsRead: ['read'], fsWrite: ['write'], shell: ['pwsh'], webFetch: ['web_fetch'] },
  protectedPaths: ['~/.dasep/config/**'],
  policy: {
    'read-only': {
      approval: 'never',
      tools: { fsRead: 'allow', fsWrite: 'hide', webFetch: 'deny' },
      commands: { readOnly: 'allow', mutate: 'deny', dangerous: 'deny', network: 'deny' },
      paths: {
        readInsideWorkspace: 'allow',
        readOutsideWorkspace: 'allow',
        writeInsideWorkspace: 'deny',
        writeOutsideWorkspace: 'deny',
        protected: 'deny',
      },
    },
    'workspace-write': {
      approval: 'on-request',
      tools: { fsRead: 'allow', fsWrite: 'allow', webFetch: 'ask' },
      commands: { readOnly: 'allow', mutate: 'allow', dangerous: 'ask', network: 'ask' },
      paths: {
        readInsideWorkspace: 'allow',
        readOutsideWorkspace: 'allow',
        writeInsideWorkspace: 'allow',
        writeOutsideWorkspace: 'sandbox',
        protected: 'ask',
      },
    },
    'danger-full-access': {
      approval: 'on-request',
      tools: { fsRead: 'allow', fsWrite: 'allow', webFetch: 'allow' },
      commands: { readOnly: 'allow', mutate: 'allow', dangerous: 'allow', network: 'allow' },
      paths: {
        readInsideWorkspace: 'allow',
        readOutsideWorkspace: 'allow',
        writeInsideWorkspace: 'allow',
        writeOutsideWorkspace: 'allow',
        protected: 'ask',
      },
    },
  },
}

const TOOLS = [
  {
    name: 'read',
    description: 'Read a UTF-8 text file and return line-numbered content.',
    parameters: { properties: { file_path: {}, offset: {}, limit: {} }, required: ['file_path'] },
  },
  {
    name: 'write',
    description: 'Write a file.\nCreates parent dirs.',
    parameters: { properties: { file_path: {}, content: {} }, required: ['file_path', 'content'] },
  },
]

test('身份段：昵称 / 职责 / 人设都在，且显式 interpolate:false（人设含 {{ }} 不能让装配抛错）', () => {
  const sec = buildEmployeeIdentitySection(
    { id: 'e1', name: '张丽', nickname: '小丽', role: '市场分析', persona: '说话直接 {{ 不是变量 }}', kind: 'worker' },
    { stateInjected: true, workspace: 'D:/ws/team-市场团队' },
  )
  assert.equal(sec.name, 'dasep:employee/identity')
  assert.equal(sec.interpolate, false)
  assert.match(sec.text, /你是「张丽」（昵称：小丽/)
  assert.match(sec.text, /岗位职责：市场分析/)
  assert.match(sec.text, /人设与工作方式：说话直接/)
  // 注入过状态 md 才写「路径已注入，别断言不存在」这条口径
  assert.match(sec.text, /状态文件/)
  assert.match(sec.text, /绝对路径/)
  assert.match(sec.text, /D:\/ws\/team-市场团队/)
})

test('身份段：没注入状态 md → 不出现「已注入在下方」口径；空 role/persona 省略对应行', () => {
  const sec = buildEmployeeIdentitySection({ id: 'e', name: 'A', role: null, persona: null, kind: 'worker' })
  assert.doesNotMatch(sec.text, /已注入在下方/)
  assert.doesNotMatch(sec.text, /岗位职责/)
  assert.doesNotMatch(sec.text, /人设与工作方式/)
})

test('权限段：三档都写、当前档打标，边界由矩阵实时渲染', () => {
  const sec = buildEmployeePermissionSection('workspace-write', MATRIX)
  assert.equal(sec.name, 'dasep:employee/permissions')
  assert.match(sec.text, /当前会话：工作区可写（workspace-write）/)
  assert.match(sec.text, /read-only（仅可查看）：/)
  assert.match(sec.text, /danger-full-access（完全权限）：/)
  // workspace-write：工作区内可写、越界交沙箱、危险/联网需人工授权
  assert.match(sec.text, /写\/删：工作区内 允许；工作区外 交给沙箱围栏/)
  assert.match(sec.text, /联网\/安装类 需人工授权/)
  // 2026-11-12 口径：与主程序一致 —— 不主动教提权姿势，但**禁止**「预判没权限就跳过动作」。
  // 旧文案「停下来请管理员改档」会让模型连工具都不调，审批条永远弹不出来。
  assert.match(sec.text, /不要主动申请提权/)
  assert.match(sec.text, /不要因为预判「没权限」就跳过动作/)
  assert.match(sec.text, /由系统弹给真人审批/)
  assert.doesNotMatch(sec.text, /请管理员改档/)
  assert.doesNotMatch(sec.text, /停下来在回复里说明/)
  // 受保护路径来自矩阵
  assert.match(sec.text, /~\/.dasep\/config\/\*\*/)
})

test('权限段：换档换文案（只读档拒绝写、完全控制档任意写）', () => {
  const ro = buildEmployeePermissionSection('read-only', MATRIX)
  assert.match(ro.text, /当前会话：仅可查看（read-only）/)
  assert.match(ro.text, /写\/删：工作区内 拒绝；工作区外 拒绝/)
  const full = buildEmployeePermissionSection('danger-full-access', MATRIX)
  assert.match(full.text, /写\/删：工作区内 允许；工作区外 允许/)
})

test('权限段：矩阵缺失 → 写「未定义」，绝不瞎猜（改矩阵是唯一真源）', () => {
  const sec = buildEmployeePermissionSection('read-only')
  assert.match(sec.text, /approval=未定义/)
  assert.match(sec.text, /工作区内 未定义/)
})

test('工具段：目录来自 wire（名字 + 参数签名 + 描述），必填/可选区分，按矩阵分组', () => {
  const sec = buildEmployeeToolsSection(TOOLS, { matrix: MATRIX })
  assert.equal(sec.name, 'dasep:employee/tools')
  assert.match(sec.text, /本会话只挂了下面这 2 个工具/)
  assert.match(sec.text, /read\(file_path, offset\?, limit\?\)/)
  assert.match(sec.text, /write\(file_path, content\)/)
  // 描述折成一行
  assert.match(sec.text, /Write a file\. Creates parent dirs\./)
  // 分组标题用矩阵组名的中文
  assert.match(sec.text, /· 读文件/)
  assert.match(sec.text, /· 写文件/)
  // 没有命令行工具 → 明说；且不许出现「删文件走命令行」的误导
  assert.match(sec.text, /本会话没有命令行工具/)
  assert.doesNotMatch(sec.text, /删文件只能用命令行/)
})

test('工具段：有命令行才说「删文件只能走命令行」；没联网工具则说明查不了外网', () => {
  const sec = buildEmployeeToolsSection([...TOOLS, { name: 'pwsh', description: 'Run PowerShell.' }], { matrix: MATRIX })
  assert.match(sec.text, /删文件只能用命令行（pwsh）/)
  assert.match(sec.text, /本会话不能联网/)
})

test('工具段：一个工具都没有 → 明确「没有挂任何工具」，不出现空表头', () => {
  const sec = buildEmployeeToolsSection([], { matrix: MATRIX })
  assert.match(sec.text, /没有挂任何工具/)
  assert.doesNotMatch(sec.text, /只挂了下面这/)
})

test('技能段：配了且在注册表 → 带描述；配了但没装 → 标「当前不可用」', () => {
  const sec = buildEmployeeSkillsSection(
    ['docx', 'ghost-skill'],
    [{ name: 'docx', description: 'Word 文档读写', whenToUse: '需要生成 docx 时' }],
  )
  assert.equal(sec.name, 'dasep:employee/skills')
  assert.match(sec.text, /- docx —— Word 文档读写（何时用：需要生成 docx 时）/)
  assert.match(sec.text, /ghost-skill —— \*\*当前不可用\*\*/)
  assert.match(sec.text, /不要尝试激活它们/)
})

test('技能段：没配技能 → 声明不要调 skill 工具', () => {
  const sec = buildEmployeeSkillsSection([], [])
  assert.match(sec.text, /未配置任何技能/)
  assert.match(sec.text, /不要调用 skill 工具/)
})

test('设置段：工作空间 / 模型 / 长期记忆 / 本地时间 + 交付纪律', () => {
  const sec = buildEmployeeSettingsSection({
    workspace: 'D:/ws/x',
    model: 'deepseek-v4',
    longTermMemory: false,
    now: new Date(2026, 10, 1, 20, 30),
  })
  assert.equal(sec.name, 'dasep:employee/settings')
  assert.match(sec.text, /工作空间：D:\/ws\/x/)
  assert.match(sec.text, /模型：deepseek-v4/)
  assert.match(sec.text, /长期记忆：关/)
  assert.match(sec.text, /当前时间：2026-11-01 20:30/)
  assert.match(sec.text, /交付纪律/)
  assert.match(sec.text, /Markdown 管道表/)
})

test('总装：顺序固定（身份→权限→工具→技能→设置→协作→状态），全部不插值、无空段', () => {
  const sections = buildEmployeePromptSections({
    employee: { id: 'e', name: '小丽', role: '市场', persona: null, kind: 'worker' },
    mode: 'workspace-write',
    matrix: MATRIX,
    tools: TOOLS,
    skillIds: [],
    skillCatalog: [],
    collab: { title: 't', text: '【团队协作】你在「市场团队」' },
    stateSections: [{ title: '我的长期状态（SELF.md）', text: '上次做完 A' }],
    longTermMemory: true,
  })
  assert.deepEqual(
    sections.map((s) => s.name),
    [
      'dasep:employee/identity',
      'dasep:employee/permissions',
      'dasep:employee/tools',
      'dasep:employee/skills',
      'dasep:employee/settings',
      'dasep:employee/collab',
      'dasep:employee/state:0',
    ],
  )
  for (const s of sections) {
    assert.equal(s.interpolate, false, `${s.name} 必须 interpolate:false`)
    assert.ok(s.text.length > 0, `${s.name} 不能是空段`)
  }
  // 状态段带标题：不然模型只看到一段裸正文，不知道这是哪个文件
  assert.match(sections[6].text, /^## 我的长期状态（SELF\.md）\n上次做完 A$/)
})

test('总装：没团队 / 没状态 md → 不生成协作段与状态段', () => {
  const sections = buildEmployeePromptSections({
    employee: { id: 'e', name: 'A', role: null, persona: null, kind: 'worker' },
    mode: 'read-only',
    tools: [],
    skillIds: [],
    skillCatalog: [],
  })
  assert.equal(sections.length, 5)
  assert.equal(
    sections.some((s) => s.name.startsWith('dasep:employee/state')),
    false,
  )
})
