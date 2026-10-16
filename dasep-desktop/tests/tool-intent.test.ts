/**
 * tool-intent 判定层单测：三信号（A 保存意图 / B 泛化产物名 / C 提到文件）组合。
 * 规则：拦截 = A 无 且 B 是 且 C 无；任何信号缺失都向放行侧倾斜。
 * 2026-10-16 审查后补充：配置合并（空数组清空）、工具白名单、带目录默认名、
 * 结构化 reason、词表扩充、绕过场景。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  pickSideEffectVerdict,
  targetFileName,
  WRITE_TOOLS,
  DEFAULT_TOOL_INTENT,
  type ToolIntentConfig,
} from '../src/lib/tool-intent.ts'

/** 默认词表下的判定（config 缺省路径，默认工具名 write）。 */
function judge(userText: string, filePath: unknown, toolName = 'write') {
  return pickSideEffectVerdict({ toolName, userText, filePath })
}

test('核心场景：用户只让提取标题 + 模型写默认产物名 → deny', () => {
  const r = judge('帮我拿出标题来', 'extracted_info.txt')
  assert.equal(r.verdict, 'deny')
  assert.match(r.reason, /target artifact file/)
  assert.equal(judge('访问这个网站，把标题拿出来 https://x.com', 'extracted_info.txt').verdict, 'deny')
})

test('用户有保存意图词 → allow（A 信号）', () => {
  assert.equal(judge('把标题保存到文件', 'extracted_info.txt').verdict, 'allow')
  assert.equal(judge('保存一下这个标题', 'extracted_info.txt').verdict, 'allow')
  assert.equal(judge('导出结果为 md', 'extracted_info.txt').verdict, 'allow')
  assert.equal(judge('Please save the title', 'extracted_info.txt').verdict, 'allow')
  assert.equal(judge('把结果写到 notes.md', 'extracted_info.txt').verdict, 'allow')
  assert.equal(judge('存到本地', 'extracted_info.txt').verdict, 'allow')
})

test('用户提到文件/路径/格式 → allow（C 信号）', () => {
  assert.equal(judge('把结果整理成文件给我', 'extracted_info.txt').verdict, 'allow')
  assert.equal(judge('存到桌面', 'extracted_info.txt').verdict, 'allow')
  assert.equal(judge('做成 md 文档', 'extracted_info.txt').verdict, 'allow')
  assert.equal(judge('输出个 txt', 'extracted_info.txt').verdict, 'allow')
  assert.equal(judge('给我个文档', 'extracted_info.txt').verdict, 'allow')
})

test('目标不是默认产物名 → allow（B 否）', () => {
  assert.equal(judge('帮我拿出标题来', 'hello.py').verdict, 'allow')
  assert.equal(judge('帮我拿出标题来', 'web_title.txt').verdict, 'allow') // 自定义名，词表外 → 放行（既定边界）
})

test('带目录的默认产物名 → deny（basename 匹配；目录不是用户意图信号）', () => {
  assert.equal(judge('帮我拿出标题来', 'workspace/notes.md').verdict, 'deny')
  assert.equal(judge('帮我拿出标题来', 'C:/Users/admin/Desktop/result.md').verdict, 'deny')
  assert.equal(judge('帮我拿出标题来', '.\\extracted_info.txt').verdict, 'deny')
})

test('filePath 缺失/非字符串 → allow（reason 标注）', () => {
  const r = judge('帮我拿出标题来', undefined)
  assert.equal(r.verdict, 'allow')
  assert.match(r.reason, /no valid file target/)
  assert.equal(judge('帮我拿出标题来', null).verdict, 'allow')
  assert.equal(judge('帮我拿出标题来', 123).verdict, 'allow')
  assert.equal(judge('帮我拿出标题来', '').verdict, 'allow')
})

test('用户文本为空 → allow（失败方向=放行）', () => {
  const r = judge('', 'extracted_info.txt')
  assert.equal(r.verdict, 'allow')
  assert.match(r.reason, /empty user input/)
  assert.equal(judge('   ', 'extracted_info.txt').verdict, 'allow')
})

test('工具白名单：非写文件工具 → 直接放行（即使有默认产物名）', () => {
  assert.equal(judge('帮我拿出标题来', 'extracted_info.txt', 'download').verdict, 'allow')
  assert.equal(judge('帮我拿出标题来', 'extracted_info.txt', 'web_fetch').verdict, 'allow')
  assert.equal(judge('帮我拿出标题来', 'extracted_info.txt', 'read').verdict, 'allow')
  // WRITE_TOOLS 覆盖 write / edit / str_replace_editor
  assert.ok(WRITE_TOOLS.has('write'))
  assert.ok(WRITE_TOOLS.has('edit'))
  assert.ok(WRITE_TOOLS.has('str_replace_editor'))
})

test('enabled=false → 一律 allow', () => {
  const cfg: Partial<ToolIntentConfig> = { enabled: false }
  const r = pickSideEffectVerdict({ toolName: 'write', userText: '帮我拿出标题来', filePath: 'extracted_info.txt', config: cfg })
  assert.equal(r.verdict, 'allow')
  assert.match(r.reason, /disabled/)
})

test('配置合并：自定义词表生效', () => {
  const cfg: Partial<ToolIntentConfig> = {
    keywords: ['搞到本地'],
    artifacts: ['dump.txt'],
    mentions: ['内容'],
  }
  assert.equal(pickSideEffectVerdict({ toolName: 'write', userText: '把标题搞到本地', filePath: 'dump.txt', config: cfg }).verdict, 'allow')
  assert.equal(pickSideEffectVerdict({ toolName: 'write', userText: '帮我拿标题', filePath: 'dump.txt', config: cfg }).verdict, 'deny')
  assert.equal(pickSideEffectVerdict({ toolName: 'write', userText: '把标题内容贴给我', filePath: 'dump.txt', config: cfg }).verdict, 'allow')
})

test('配置合并：空数组可清空词表（?? 不能清空，in 判断才行）', () => {
  const cfg: Partial<ToolIntentConfig> = { keywords: [], mentions: [], artifacts: ['dump.txt'] }
  // keywords 清空 → "保存" 不再放行
  const r = pickSideEffectVerdict({ toolName: 'write', userText: '把标题保存到文件', filePath: 'dump.txt', config: cfg })
  assert.equal(r.verdict, 'deny')
  // 但 artifacts 也被清空清单影响？不：artifacts 显式给了 dump.txt → 仍命中 B
  const r2 = pickSideEffectVerdict({ toolName: 'write', userText: '把标题保存到文件', filePath: 'other.txt', config: cfg })
  assert.equal(r2.verdict, 'allow') // other.txt 不在 artifacts → B 否 → 放行
})

test('targetFileName：去目录、兼容 / 与 \\', () => {
  assert.equal(targetFileName('extracted_info.txt'), 'extracted_info.txt')
  assert.equal(targetFileName('C:\\Users\\admin\\Desktop\\extracted_info.txt'), 'extracted_info.txt')
  assert.equal(targetFileName('E:/dasepWorkSpace/out/notes.md'), 'notes.md')
  assert.equal(targetFileName('workspace/notes.md'), 'notes.md')
  assert.equal(targetFileName(undefined), '')
  assert.equal(targetFileName(42), '')
})

test('大小写不敏感（用户文本英文 / 文件名大写）', () => {
  assert.equal(judge('帮我拿标题', 'EXTRACTED_INFO.TXT').verdict, 'deny')
  assert.equal(judge('SAVE this title', 'extracted_info.txt').verdict, 'allow')
})

test('部分词命中不误伤：普通问答不带保存/文件词 → deny', () => {
  assert.equal(judge('解释一下什么是量子计算', 'notes.md').verdict, 'deny')
  assert.equal(judge('帮我翻译这段话', 'result.txt').verdict, 'deny')
})

test('扩充词表已生效（新默认产物名 / 口语 mention）', () => {
  assert.ok(DEFAULT_TOOL_INTENT.artifacts.includes('response.md'))
  assert.ok(DEFAULT_TOOL_INTENT.artifacts.includes('answer.txt'))
  assert.ok(DEFAULT_TOOL_INTENT.mentions.includes('另存为'))
  assert.equal(judge('帮我拿标题', 'response.md').verdict, 'deny')
  assert.equal(judge('另存为一份', 'response.md').verdict, 'allow')
})

test('联动场景：提取后模型再写自定义中间文件（非产物名）→ 放行（由权限矩阵管）', () => {
  assert.equal(judge('帮我拿标题', 'tmp_data.json').verdict, 'allow')
})
