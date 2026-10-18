/**
 * quoteCodec —— `<quote data='{json}'>` 结构化定位字段的编解码往返测试。
 *
 * 覆盖：
 *  - 外部引用（from='external'）带 `data`（业务系统 / 类别 / 模块 / 表单 / 主键 ids）→ 往返一致；
 *  - data 内含引号 / 换行 / 中文 → 属性转义不破坏标签，解析还原一致；
 *  - data 属性用单引号定界：编码结果零 `&quot;`，属性值反转义后可直接 JSON.parse；
 *  - 历史引用（from='history'）/ 缺省无 data → 读回 `null`（老格式兼容）；
 *  - 引用块与正文的切分、提示行剥离不受 data 影响。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeQuote, encodeQuotes, splitQuote, splitQuotes, stripQuote, type QuoteRef } from '../src/components/chat/quoteCodec.ts'

function externalRef(overrides: Partial<QuoteRef> = {}): QuoteRef {
    return {
        messageId: null,
        seq: null,
        role: 'ai',
        from: 'external',
        sourceLabel: '全域数映 · 科目余额表',
        text: '科目余额表（已选 1 行）\n1. 科目编码：1001；科目名称：库存现金',
        ...overrides,
    }
}

test('外部引用带 data：编解码往返一致（含中文 / ids 数组）', () => {
    const data = {
        system: 'yonyou-prod',
        kind: 'operation',
        module: 'gl',
        form: 'subject-balance',
        ids: ['1001'],
    }
    const text = encodeQuote(externalRef({ data }), '帮我删除这条数据')
    const { quote, body } = splitQuote(text)
    assert.equal(quote?.from, 'external')
    assert.equal(quote?.sourceLabel, '全域数映 · 科目余额表')
    assert.deepEqual(quote?.data, data)
    assert.equal(body, '帮我删除这条数据')
})

test('data 内含引号 / 换行 / 中文：属性转义后仍往返一致', () => {
    const data = {
        system: 'yonyou-prod',
        kind: 'operation',
        module: 'gl',
        form: 'subject-balance',
        note: '科目"余额"\n第二行（含引号与换行）',
        ids: ['1001', '1002'],
    }
    const text = encodeQuote(externalRef({ data }), '正文')
    // 新格式：data 属性用**单引号定界**，JSON 里的双引号原样保留 —— 整段标签零 &quot;
    assert.ok(!text.includes('&quot;'), '编码结果不应出现 &quot; 转义实体')
    const attrRe = /<quote\s+[^>]*data='([^']*)'/.exec(text)
    assert.ok(attrRe !== null, '应存在单引号定界的 data 属性')
    // 属性值 = 标准 JSON（双引号原样），反转义后可直接 JSON.parse
    assert.doesNotThrow(() => JSON.parse(attrRe![1].replace(/&#39;/g, "'").replace(/&gt;/g, '>')), 'data 应是可解析的 JSON')
    const { quote } = splitQuote(text)
    assert.deepEqual(quote?.data, data)
})

test('data 值内含单引号 / 大于号：单引号定界不破坏标签，解析还原一致', () => {
    const data = {
        system: 'yonyou-prod',
        kind: 'operation',
        module: 'gl',
        form: 'subject-balance',
        note: "O'Brien 的科目 > 1000",
        ids: ['1001'],
    }
    const text = encodeQuote(externalRef({ data }), '正文')
    const { quote, body } = splitQuote(text)
    assert.deepEqual(quote?.data, data)
    assert.equal(body, '正文')
})

test('历史引用（from=history）无 data：读回 null，老格式兼容', () => {
    const ref: QuoteRef = {
        messageId: 'msg_1',
        seq: 3,
        role: 'user',
        from: 'history',
        text: '上文内容',
    }
    const text = encodeQuote(ref, '回复它')
    const { quote, body } = splitQuote(text)
    assert.equal(quote?.from, 'history')
    assert.equal(quote?.messageId, 'msg_1')
    assert.equal(quote?.data, null)
    assert.equal(body, '回复它')
})

test('手写老格式 <quote>（无 data 属性）→ data null，不抛', () => {
    const text = '<quote seq="12" role="assistant" from="external" src="全域数映 · 凭证管理">\n内容\n</quote>\n(引用自全域数映 · 凭证管理，内容随本条提问一并给出，不在本会话历史里)\n\n正文'
    const { quote, body } = splitQuote(text)
    assert.equal(quote?.data, null)
    assert.equal(body, '正文')
})

test('data 损坏（非法 JSON）→ 容错为 null，不抛', () => {
    const text = '<quote seq="" role="ai" from="external" src="x" data="{bad json}">\n内容\n</quote>\n(引用自x，内容随本条提问一并给出，不在本会话历史里)\n\n正文'
    const { quote } = splitQuote(text)
    assert.equal(quote?.data, null)
})

test('stripQuote 只留正文（复制 / 翻译 / 摘要入参不受 data 影响）', () => {
    const text = encodeQuote(
        externalRef({ data: { system: 'yonyou-prod', kind: 'operation', module: 'gl', form: 'subject-balance', ids: ['1001'] } }),
        '帮我查借方余额',
    )
    assert.equal(stripQuote(text), '帮我查借方余额')
})

// ── 多引用混排（2026-10-18）：引用条支持多条（聊天回复 + 全域数映行混合）──────────

test('encodeQuotes + splitQuotes：多条混排往返一致（history + external 各一条）', () => {
    const history: QuoteRef = { messageId: 'm:7', seq: 7, role: 'ai', text: '模型回复正文' }
    const external = externalRef({
        data: { system: 'yonyou-prod', kind: 'operation', module: 'gl', form: 'subject-balance', ids: ['1001'] },
    })
    const text = encodeQuotes([history, external], '两条一起看')
    const { quotes, body } = splitQuotes(text)
    assert.equal(quotes.length, 2)
    assert.equal(quotes[0]?.from, 'history')
    assert.equal(quotes[0]?.seq, 7)
    assert.equal(quotes[1]?.from, 'external')
    assert.deepEqual(quotes[1]?.data, external.data)
    assert.equal(body, '两条一起看')
})

test('encodeQuotes：空数组 = 纯正文（不加引用块也不加空行）', () => {
    assert.equal(encodeQuotes([], '正文'), '正文')
})

test('splitQuote（兼容入口）：多条时取第一条，body 剥掉全部引用块', () => {
    const a: QuoteRef = { messageId: 'm:1', seq: 1, role: 'user', text: '第一条' }
    const b: QuoteRef = { messageId: 'm:2', seq: 2, role: 'ai', text: '第二条' }
    const text = encodeQuotes([a, b], '正文')
    const { quote, body } = splitQuote(text)
    assert.equal(quote?.seq, 1)
    assert.equal(body, '正文')
    assert.equal(stripQuote(text), '正文')
})

test('全域数映多行选中 = 一枚引用（不拆条）：多行文本整体进同一个块，解析回来还是一条', () => {
    // ReflectFormView#quoteSelection 把 N 行渲染成一个字符串（标题 + 逐行内容），
    // 消费侧只造一枚 QuoteRef —— 这里锁死「不按行拆成 N 个引用条」。
    const external = externalRef({
        data: { system: 'yonyou-prod', kind: 'operation', module: 'gl', form: 'voucher', ids: ['V1', 'V2'] },
        text: ['凭证管理（已选 2 行）', '1. 凭证号：记-0001；摘要：采购付款', '2. 凭证号：记-0002；摘要：收到货款'].join('\n'),
    })
    const history: QuoteRef = { messageId: 'm:20', seq: 20, role: 'ai', text: '历史回复' }
    const text = encodeQuotes([history, external], '对比一下')
    const { quotes, body } = splitQuotes(text)
    assert.equal(quotes.length, 2)
    assert.equal(quotes[1]?.from, 'external')
    // 多行摘录原样保留（换行不丢 → 引用卡/发送内容都不缺行）
    assert.ok(quotes[1]?.excerpt.includes('2. 凭证号：记-0002'))
    assert.equal(body, '对比一下')
})
