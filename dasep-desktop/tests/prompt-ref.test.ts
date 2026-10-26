/**
 * 提示词引用编解码单测（/名称 语法）：登记表 / 区间扫描 / 发送展开（`/name` → `<prompt name=…>` 正文块）。
 * 与技能引用同语法同胶囊，但只有**登记过**（选中过）的 `/name` 才展开成模板正文；
 * 未登记的（技能 / 命令 / 手写）原样保留走 DSH。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  registerPromptRefs,
  findPromptRef,
  findPromptRefSpans,
  expandPromptRefs,
  clearPromptRefs,
  splitPromptRefBlocks,
  collapsePromptRefs,
} from '../src/components/chat/prompt-ref.model.ts'

test('未登记：不算区间、不展开、原样返回', () => {
  const text = '帮我 /weekly-report 生成'
  assert.deepEqual(findPromptRefSpans(text), [])
  assert.equal(expandPromptRefs(text), text)
})

test('登记后：区间定位准确（start 指向 /，end 到名称末尾，不含尾随空格）', () => {
  registerPromptRefs([{ name: 'weekly-report', content: '本周周报模板正文' }])
  const spans = findPromptRefSpans('帮我 /weekly-report 生成')
  assert.equal(spans.length, 1)
  assert.equal(spans[0]?.name, 'weekly-report')
  assert.equal('帮我 /weekly-report 生成'.slice(spans[0]!.start, spans[0]!.end), '/weekly-report')
  clearPromptRefs()
})

test('展开：/name 替换为 <prompt name=…> 正文块 + 提示行，上下文文字保留', () => {
  registerPromptRefs([{ name: 'weekly-report', content: '本周周报模板正文' }])
  const out = expandPromptRefs('帮我 /weekly-report 生成')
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
  const out = expandPromptRefs('/a-prompt 与 /b-prompt')
  assert.ok(out.includes('<prompt name="a-prompt">\nAAA\n</prompt>'))
  assert.ok(out.includes('<prompt name="b-prompt">\nBBB\n</prompt>'))
  assert.ok(out.indexOf('AAA') < out.indexOf('BBB'))
  clearPromptRefs()
})

test('混合：已登记展开、未登记（技能引用/手写）原样保留', () => {
  registerPromptRefs([{ name: 'known-p', content: '正文' }])
  const out = expandPromptRefs('/known-p 与 /docx')
  assert.ok(out.includes('<prompt name="known-p">\n正文\n</prompt>'))
  assert.ok(out.includes('/docx'))
  clearPromptRefs()
})

test('同名以最近选中者为准（覆盖登记）', () => {
  registerPromptRefs([{ name: 'same', content: '第一版' }])
  registerPromptRefs([{ name: 'same', content: '第二版' }])
  assert.equal(findPromptRef('same'), '第二版')
  assert.ok(expandPromptRefs('/same').includes('第二版'))
  clearPromptRefs()
})

test('非法名/非引用：不识别（中文名、URL、正文中间的 /）', () => {
  registerPromptRefs([{ name: 'good-name', content: '正文' }])
  // 中文名不合 kebab 规则
  assert.equal(expandPromptRefs('/周报模板'), '/周报模板')
  // URL（//）不误伤
  assert.equal(expandPromptRefs('https://example.com/x'), 'https://example.com/x')
  // 未登记的大写（登记表大小写敏感）
  assert.equal(expandPromptRefs('/GOOD-NAME'), '/GOOD-NAME')
  // 不在行首/空白后的 /（正文中间）不识别
  assert.equal(expandPromptRefs('abc/good-name'), 'abc/good-name')
  clearPromptRefs()
})

test('属性转义：name 含引号（极端防御）不破坏块结构', () => {
  registerPromptRefs([{ name: 'x-y', content: '正文' }])
  // 正常 name 无引号；防御路径只验证展开后属性恒为 name 本身
  const out = expandPromptRefs('/x-y')
  assert.ok(out.includes('<prompt name="x-y">'))
  clearPromptRefs()
})

test('splitPromptRefBlocks：拆块 + 紧随提示行（块后是 \n(引用…），正文留用户文字', () => {
  const text = '<prompt name="mytest">\n正文\n</prompt>\n(引用自提示词「mytest」，内容随本条提问一并给出) 你好'
  const { refs, body } = splitPromptRefBlocks(text)
  assert.deepEqual(refs.map((r) => r.name), ['mytest'])
  assert.ok(body.includes('你好'))
  assert.ok(!body.includes('<prompt'))
  assert.ok(!body.includes('引用自提示词'))
})

test('splitPromptRefBlocks：块在正文中间也能拆（非仅开头）', () => {
  const text = '帮我翻译 <prompt name="mytest">\n韩语模板\n</prompt>\n(引用自提示词「mytest」) 给客户'
  const { refs, body } = splitPromptRefBlocks(text)
  assert.deepEqual(refs.map((r) => r.name), ['mytest'])
  assert.ok(body.includes('帮我翻译'))
  assert.ok(body.includes('给客户'))
  assert.ok(!body.includes('<prompt'))
})

test('splitPromptRefBlocks：多个块按顺序拆', () => {
  const text =
    '<prompt name="a">\nA\n</prompt>\n(引用自提示词「a」) 与 <prompt name="b">\nB\n</prompt>\n(引用自提示词「b」)'
  const { refs, body } = splitPromptRefBlocks(text)
  assert.deepEqual(refs.map((r) => r.name), ['a', 'b'])
  assert.ok(body.includes('与'))
  assert.ok(!body.includes('<prompt'))
})

test('splitPromptRefBlocks：模型文本里的 <prompt> 当普通文本（调用方只在 user 消息上用）', () => {
  const text = '这是模型自己写的 <prompt> 文本'
  const { refs, body } = splitPromptRefBlocks(text)
  assert.deepEqual(refs, [])
  assert.equal(body, text)
})

test('collapsePromptRefs：块 + 提示行折叠回 /名称（复制/标题用，引用关系不丢）', () => {
  const text = '帮我翻译 <prompt name="mytest">\n韩语模板\n</prompt>\n(引用自提示词「mytest」，内容随本条提问一并给出) 给客户'
  const out = collapsePromptRefs(text)
  assert.ok(out.includes('/mytest'))
  assert.ok(out.includes('帮我翻译'))
  assert.ok(out.includes('给客户'))
  assert.ok(!out.includes('<prompt'))
  assert.ok(!out.includes('引用自提示词'))
})

test('collapsePromptRefs：无块原样返回', () => {
  const text = '普通提问 /docx 你好'
  assert.equal(collapsePromptRefs(text), text)
})
