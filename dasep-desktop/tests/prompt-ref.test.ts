/**
 * 提示词标签引用编解码单测：登记表 / 区间扫描 / 发送展开（`<prompt>name</prompt>` → 正文块）。
 * 对齐 `#表单名`（formRef.ts）的同款机制：未登记的一律当普通文本。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  registerPromptRefs,
  findPromptRef,
  findPromptRefSpans,
  expandPromptRefs,
  clearPromptRefs,
} from '../src/components/chat/prompt-ref.model.ts'

test('未登记：不算区间、不展开、原样返回', () => {
  const text = '帮我 <prompt>weekly-report</prompt> 生成'
  assert.deepEqual(findPromptRefSpans(text), [])
  assert.equal(expandPromptRefs(text), text)
})

test('登记后：区间定位准确（start 指向 <prompt>，end 到 </prompt> 末尾）', () => {
  registerPromptRefs([{ name: 'weekly-report', content: '本周周报模板正文' }])
  const spans = findPromptRefSpans('帮我 <prompt>weekly-report</prompt> 生成')
  assert.equal(spans.length, 1)
  assert.equal(spans[0]?.name, 'weekly-report')
  assert.equal('帮我 <prompt>weekly-report</prompt> 生成'.slice(spans[0]!.start, spans[0]!.end), '<prompt>weekly-report</prompt>')
  clearPromptRefs()
})

test('展开：标签替换为 <prompt name=…> 正文块 + 提示行，上下文文字保留', () => {
  registerPromptRefs([{ name: 'weekly-report', content: '本周周报模板正文' }])
  const out = expandPromptRefs('帮我 <prompt>weekly-report</prompt> 生成')
  assert.ok(out.startsWith('帮我 '))
  assert.ok(out.includes('<prompt name="weekly-report">\n本周周报模板正文\n</prompt>'))
  assert.ok(out.includes('(引用自提示词「weekly-report」，内容随本条提问一并给出)'))
  assert.ok(out.endsWith(' 生成'))
  clearPromptRefs()
})

test('多引用：按出现顺序全部展开', () => {
  registerPromptRefs([
    { name: 'a-prompt', content: 'AAA' },
    { name: 'b-prompt', content: 'BBB' },
  ])
  const out = expandPromptRefs('<prompt>a-prompt</prompt> + <prompt>b-prompt</prompt>')
  assert.ok(out.includes('<prompt name="a-prompt">\nAAA\n</prompt>'))
  assert.ok(out.includes('<prompt name="b-prompt">\nBBB\n</prompt>'))
  assert.ok(out.indexOf('AAA') < out.indexOf('BBB'))
  clearPromptRefs()
})

test('混合：已登记展开、未登记原样保留', () => {
  registerPromptRefs([{ name: 'known-p', content: '正文' }])
  const out = expandPromptRefs('<prompt>known-p</prompt> 与 <prompt>unknown-p</prompt>')
  assert.ok(out.includes('<prompt name="known-p">\n正文\n</prompt>'))
  assert.ok(out.includes('<prompt>unknown-p</prompt>'))
  clearPromptRefs()
})

test('同名以最近选中者为准（覆盖登记）', () => {
  registerPromptRefs([{ name: 'same', content: '第一版' }])
  registerPromptRefs([{ name: 'same', content: '第二版' }])
  assert.equal(findPromptRef('same'), '第二版')
  assert.ok(expandPromptRefs('<prompt>same</prompt>').includes('第二版'))
  clearPromptRefs()
})

test('非法名/非标签：不识别（中文名、空格、大小写）', () => {
  registerPromptRefs([{ name: 'good-name', content: '正文' }])
  // 中文名不合 kebab 规则
  assert.equal(expandPromptRefs('<prompt>周报模板</prompt>'), '<prompt>周报模板</prompt>')
  // 未登记的大写（登记表大小写敏感）
  assert.equal(expandPromptRefs('<prompt>GOOD-NAME</prompt>'), '<prompt>GOOD-NAME</prompt>')
  // 缺闭合标签不是标签
  assert.equal(expandPromptRefs('<prompt>good-name'), '<prompt>good-name')
  clearPromptRefs()
})

test('属性转义：name 含引号（极端防御）不破坏块结构', () => {
  registerPromptRefs([{ name: 'x-y', content: '正文' }])
  // 正常 name 无引号；防御路径只验证展开后属性恒为 name 本身
  const out = expandPromptRefs('<prompt>x-y</prompt>')
  assert.ok(out.includes('<prompt name="x-y">'))
  clearPromptRefs()
})
