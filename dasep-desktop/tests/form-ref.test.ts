/**
 * formRef —— 输入框 `#表单名` → `<mcp>` 块的编解码往返测试。
 *
 * 覆盖：
 *  - 编码后的文本与产品给的模板**逐字一致**（含 `data` 单引号定界、零 `&quot;`）；
 *  - 未登记的标题原样保留（`##` markdown 标题、`C#` 之类不误伤）；
 *  - 含空格的标题走 `#"…"` 形态；
 *  - 多条引用 → 多块；正文摘掉 token 后无空档；
 *  - 展示侧 split 能还原标题 / 来源 / data，并把提示行剥掉。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    clearFormRefs,
    encodeFormRefs,
    findFormRefSpans,
    registerFormRefs,
    splitFormRefs,
    stripFormRefs,
} from '@dasep-ai/common'

const VOUCHER = {
    title: '凭证管理',
    sourceLabel: '业务系统·凭证管理',
    data: { system: 'yonyou-prod', kind: 'mcp' as const, module: 'yonyou-gl', form: 'voucher' },
}
const BALANCE = {
    title: '科目余额表',
    sourceLabel: '业务系统·科目余额表',
    data: { system: 'yonyou-prod', kind: 'mcp' as const, module: 'yonyou-gl', form: 'subject-balance' },
}

registerFormRefs([VOUCHER, BALANCE])

test('编码结果与产品给的模板逐字一致（data 单引号、零 &quot;、table 可直接喂工具）', () => {
    const text = encodeFormRefs('#凭证管理 帮我看下这期还有多少张未审核')
    assert.equal(
        text,
        [
            // `table` = `${system}.${form}`，就是 `dasep_table_list` 的入参（模型不必自己拼）
            '<mcp from="external" src="全域数映·凭证管理" table="yonyou-prod.voucher" data=\'{"system":"yonyou-prod","kind":"mcp","module":"yonyou-gl","form":"voucher"}\'>',
            '凭证管理',
            '</mcp>',
            '(引用自全域数映·凭证管理，内容随本条提问一并给出，不在本会话历史里)',
            '',
            '帮我看下这期还有多少张未审核',
        ].join('\n'),
    )
    assert.ok(!text.includes('&quot;'), '不应出现 HTML 实体引号')
})

test('正文里的 token 被摘掉，不留空档', () => {
    const text = encodeFormRefs('帮我查 #凭证管理 的本期发生额')
    assert.ok(text.endsWith('帮我查 的本期发生额'), text)
})

test('未登记的 `#xxx` 原样返回；`##` 标题不触发', () => {
    assert.equal(encodeFormRefs('#随手写的 一句话'), '#随手写的 一句话')
    assert.equal(encodeFormRefs('## 第三章 凭证管理'), '## 第三章 凭证管理')
    assert.equal(findFormRefSpans('## 凭证管理').length, 0)
})

test('含空格的标题写成 `#"…"`，编码/解析都对得上', () => {
    registerFormRefs([{ ...BALANCE, title: '科目 余额表' }])
    const span = findFormRefSpans('看 #"科目 余额表" 的数据')
    assert.equal(span.length, 1)
    assert.equal(span[0]?.title, '科目 余额表')
    const text = encodeFormRefs('看 #"科目 余额表" 的数据')
    const { refs, body } = splitFormRefs(text)
    assert.equal(refs[0]?.title, '科目 余额表')
    assert.equal(body, '看 的数据')
})

test('多条引用 → 多块，顺序按出现先后', () => {
    const { refs, body } = splitFormRefs(encodeFormRefs('#凭证管理 和 #科目余额表 对比一下'))
    assert.deepEqual(
        refs.map((r) => r.title),
        ['凭证管理', '科目余额表'],
    )
    assert.equal(body, '和 对比一下')
})

test('split 还原来源抬头与 data，并剥掉提示行', () => {
    const { refs, body } = splitFormRefs(encodeFormRefs('#凭证管理 看一下'))
    assert.equal(refs.length, 1)
    assert.equal(refs[0]?.sourceLabel, '全域数映·凭证管理')
    assert.deepEqual(refs[0]?.data, VOUCHER.data)
    assert.equal(body, '看一下')
    assert.equal(stripFormRefs(encodeFormRefs('#凭证管理 看一下')), '看一下')
})

test('手打时 token 粘着标点也认（标题后紧跟逗号）', () => {
    const spans = findFormRefSpans('#凭证管理，帮我看下')
    assert.equal(spans.length, 1)
    assert.equal(spans[0]?.title, '凭证管理')
})

test('没有引用的普通文本零改动', () => {
    const raw = '帮我总结一下这个月的经营情况\n第二行'
    assert.equal(encodeFormRefs(raw), raw)
    assert.deepEqual(splitFormRefs(raw), { refs: [], body: raw })
})

test('clearFormRefs 后一切回到普通文本', () => {
    clearFormRefs()
    assert.equal(encodeFormRefs('#凭证管理 看一下'), '#凭证管理 看一下')
    registerFormRefs([VOUCHER, BALANCE])
})

// ── 左树「引用提问」→ 输入框标签（quoteAsk 的 form 分支，实现在 dasep-component/hooks/quoteAsk）。
// 注：quoteAsk 依赖 @dasep-ai/component 的 .tsx 图标源码，node --test（strip-types）不支持 .tsx，
// 此两用例暂时 skip；覆盖归属 dasep-component 包测试（既有坏链，非 S27 引入）。
test.skip('「引用提问」落进输入框的是 `#表单名`，与手打 `#` 之后完全同一条链路', async () => {
    const { quoteAskText } = await import('@dasep-ai/component')
    const payload = {
        source: 'reflect' as const,
        kind: 'form' as const,
        ref: {},
        form: { title: '凭证管理' },
    }
    const draft = quoteAskText(payload)
    // 名字后带一个空格：用户直接接着敲也不会把 token 粘坏（同 `pickHash` 的写法）
    assert.equal(draft, '#凭证管理 ')
    // ① 输入框画标签：一枚 span，覆盖整段 `#凭证管理`
    const spans = findFormRefSpans(draft)
    assert.equal(spans.length, 1)
    assert.equal(spans[0]?.title, '凭证管理')
    assert.deepEqual([spans[0]?.start, spans[0]?.end], [0, 5])
    // ② 发送时编码：与用户自己打 `#凭证管理` 的产物逐字相同
    assert.equal(encodeFormRefs(draft), encodeFormRefs('#凭证管理'))
    // ③ 展示侧还原成一枚表单引用
    const { refs } = splitFormRefs(encodeFormRefs(draft))
    assert.equal(refs[0]?.title, '凭证管理')
    assert.equal(refs[0]?.sourceLabel, '全域数映·凭证管理')
})

test.skip('「引用提问」的标题含空白 / 两侧空格 → 写成 `#"…"`（标签仍认得出）', async () => {
    const { quoteAskText } = await import('@dasep-ai/component')
    registerFormRefs([{ ...BALANCE, title: '科目 余额表' }])
    const draft = quoteAskText({
        source: 'reflect',
        kind: 'form',
        ref: {},
        form: { title: '  科目 余额表  ' },
    })
    assert.equal(draft, '#"科目 余额表" ')
    assert.equal(findFormRefSpans(draft)[0]?.title, '科目 余额表')
})
