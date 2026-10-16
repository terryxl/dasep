import { test } from 'node:test'
import assert from 'node:assert/strict'
import { estimateTokens, pickEffort, type AutoEffort } from '../src/lib/reasoning-effort.ts'
import { CLAMP } from '../host/dasep-effort-router.ts'

// ---------- 能力需求面 → max ----------

test('pickEffort: 附件 ≥2 → max（能力需求面最高优先级）', () => {
  const r = pickEffort({ text: '帮我看看这两个文件', hints: { attachmentCount: 2 } })
  assert.equal(r.effort, 'max')
  assert.ok(r.reason.length > 0)
})

test('pickEffort: 引用文件 ≥2 → max', () => {
  const r = pickEffort({ text: '比对这三份文档', hints: { referencedFiles: 3 } })
  assert.equal(r.effort, 'max')
})

test('pickEffort: 附件+引用各 ≥1（跨文档交叉）→ max', () => {
  const r = pickEffort({ text: '对照一下', hints: { attachmentCount: 1, referencedFiles: 1 } })
  assert.equal(r.effort, 'max')
})

test('pickEffort: 文本含「多文件 / 交叉校验」→ max（无需 hints）', () => {
  const r = pickEffort({ text: '对这两个项目做交叉校验' })
  assert.equal(r.effort, 'max')
  const r2 = pickEffort({ text: '多文件合并处理' })
  assert.equal(r2.effort, 'max')
})

// ---------- 长度 / 关键词 / 兜底 ----------

test('pickEffort: 短文本无升档词 → low', () => {
  const r = pickEffort({ text: '你好' })
  assert.equal(r.effort, 'low')
})

test('pickEffort: 短文本但含升档关键词（比对/合同）→ high（升档优先于长度倾向）', () => {
  const r = pickEffort({ text: '帮我比对下' })
  assert.equal(r.effort, 'high')
  const r2 = pickEffort({ text: '审合同' })
  assert.equal(r2.effort, 'high')
})

test('pickEffort: 长文本含升档关键词 → high', () => {
  const long = '请帮我起草一份合同，并逐条比对双方的履约义务与违约条款，把风险审查一遍，给出修改建议。'
  const r = pickEffort({ text: long })
  assert.equal(r.effort, 'high')
})

test('pickEffort: 长文本含降档关键词（润色/翻译/摘要）→ low', () => {
  const r = pickEffort({ text: '帮我把这篇文章润色一下，顺便翻译成英文，再整理成摘要。' })
  assert.equal(r.effort, 'low')
})

test('pickEffort: 长文本无关键词 → 兜底 high（宁可保守）', () => {
  // 构造 >200 token 的无关键词叙述（不含升/降档词），应走兜底 high 而非长度 low
  const long =
    '今天天气不错，我出门买了些东西，回家路上遇到一个老同学，聊了一会儿，感觉挺好的。' +
    '回到家后我做了晚饭，然后看了会儿电视，又读了会儿书，最后早早睡了。第二天早上我起来' +
    '晨跑，跑了大概半小时，回来洗了个澡，吃了早饭，然后去上班。办公室里今天事情不多，' +
    '我整理了一下桌面，把昨天剩下的几封文件处理完，中午和同事一起吃了饭，下午开了个例会，' +
    '会上大家讨论了一下下个月的活动安排，气氛不错。晚上回家路上顺便去了趟超市，买了些' +
    '水果和牛奶，到家后给家里打了个电话，聊了会儿近况，然后收拾了一下房间，看了会儿手机，' +
    '准备睡觉了。总的来说这两天过得挺平静的，没有什么特别的事情发生，一切都按部就班。'
  const r = pickEffort({ text: long })
  assert.equal(r.effort, 'high')
  assert.ok(r.reason.includes('兜底'))
})

test('pickEffort: 空文本 / 异常输入 → 保守 high，不抛', () => {
  assert.equal(pickEffort({ text: '' }).effort, 'high')
  assert.equal(pickEffort({ text: '   ' }).effort, 'high')
  // 降档词在空输入下不误判为 low
  assert.equal(pickEffort({ text: '' }).effort, 'high')
})

// ---------- token 估算 ----------

test('estimateTokens: 中文按字、英文按词估算，基本行为合理', () => {
  assert.ok(estimateTokens('你好世界') >= 4)
  assert.ok(estimateTokens('hello world') >= 2)
  assert.ok(estimateTokens('') === 0)
})

// ---------- 夹取（host 侧保守策略） ----------

test('CLAMP: 判定三档 → 下发档位（max 保守回落 high；low/high 原样）', () => {
  const all = new Set<AutoEffort>(['low', 'high', 'max'])
  for (const e of all) {
    const v = CLAMP[e]
    assert.equal(typeof v, 'string')
    assert.ok(v === 'low' || v === 'high', `夹取结果必须是普适档：${e} → ${v}`)
  }
  assert.equal(CLAMP.max, 'high')
  assert.equal(CLAMP.low, 'low')
  assert.equal(CLAMP.high, 'high')
})

test('CLAMP: 与判定层协同——判 max 的输入最终下发 high', () => {
  const judged = pickEffort({ text: '交叉校验', hints: { attachmentCount: 2 } })
  assert.equal(judged.effort, 'max')
  assert.equal(CLAMP[judged.effort], 'high')
})

// ---------- 降档词不误伤升档（up 优先） ----------

test('pickEffort: 升档与降档词同时出现 → 升档优先', () => {
  const r = pickEffort({ text: '帮我审查这份合同，再润色一下措辞' })
  assert.equal(r.effort, 'high')
})
