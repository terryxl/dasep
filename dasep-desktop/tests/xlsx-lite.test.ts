/**
 * xlsx-lite 测试（`host/xlsx-lite.ts`）。
 *
 * 这个模块只有两个失败模式值得防：**生成的包打不开**（ZIP 结构 / 部件缺失）和
 * **内容被写坏**（XML 未转义 / 数字被当文本、文本被当数字）。
 * 测试只用标准库：ZIP 是 stored（不压缩）⇒ XML 明文可搜，不必解压。
 *
 * 跑法：`node --test tests/xlsx-lite.test.ts`
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { buildXlsx } from '../host/xlsx-lite.ts'

const SAMPLE = {
    name: '科目余额表',
    columns: [
        { key: 'id', label: '科目编码' },
        { key: 'name', label: '科目名称' },
        { key: 'amount', label: '期末余额' },
    ],
    rows: [
        { id: '1001', name: '库存现金', amount: 22000 },
        { id: '1002', name: '银行存款', amount: 2685000 },
    ],
}

/** stored ZIP ⇒ 整个字节流按 UTF-8 解出来就能看到 XML 明文（二进制头是乱码，不影响 includes）。 */
function textOf(bytes: Uint8Array): string {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

/** EOCD 里的「条目总数」（offset 10，uint16 LE）。 */
function entryCount(bytes: Uint8Array): number {
    const eocd = bytes.length - 22
    return new DataView(bytes.buffer, bytes.byteOffset + eocd + 10, 2).getUint16(0, true)
}

test('是合法 ZIP：本地文件头在头、EOCD 在尾', () => {
    const bytes = buildXlsx(SAMPLE)
    assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04], '应以 local file header 开头')
    const eocdAt = bytes.length - 22
    assert.deepEqual([...bytes.slice(eocdAt, eocdAt + 4)], [0x50, 0x4b, 0x05, 0x06], '应以 EOCD 结尾')
})

test('六个必需部件齐全（缺一个 Excel 就报损坏）', () => {
    const bytes = buildXlsx(SAMPLE)
    assert.equal(entryCount(bytes), 6)
    const text = textOf(bytes)
    for (const part of [
        '[Content_Types].xml',
        '_rels/.rels',
        'xl/workbook.xml',
        'xl/_rels/workbook.xml.rels',
        'xl/styles.xml',
        'xl/worksheets/sheet1.xml',
    ]) {
        assert.ok(text.includes(part), `缺少部件 ${part}`)
    }
})

test('表头与数据都写进去了（中文原样）', () => {
    const text = textOf(buildXlsx(SAMPLE))
    assert.ok(text.includes('<t xml:space="preserve">科目编码</t>'))
    assert.ok(text.includes('<t xml:space="preserve">库存现金</t>'))
    assert.ok(text.includes('<t xml:space="preserve">银行存款</t>'))
})

test('数字写原生数值（不是文本），文本走 inlineStr', () => {
    const text = textOf(buildXlsx(SAMPLE))
    // 表头占第 1 行 ⇒ 第一条数据在第 2 行；C2 = 第二条数据第三列 = 22000
    assert.ok(text.includes('<c r="C2"><v>22000</v></c>'), '数字应为 <v> 数值')
    assert.ok(!text.includes('>22000</t>'), '数字不应进 inlineStr')
    assert.ok(text.includes('<c r="A2" t="inlineStr"'), '文本应为 inlineStr')
})

test('XML 特殊字符被转义（& < > " 都不会破坏部件）', () => {
    const text = textOf(
        buildXlsx({
            name: 'A&B',
            columns: [{ key: 'v', label: '值 <x>' }],
            rows: [{ v: 'a & b < c > d "e"' }],
        }),
    )
    assert.ok(text.includes('值 &lt;x&gt;'), '标签里的尖括号应转义')
    assert.ok(text.includes('a &amp; b &lt; c &gt; d &quot;e&quot;'), '单元格文本应转义')
    assert.ok(!text.includes('a & b < c > d'), '原始未转义文本不应出现')
})

test('工作表名清洗：非法字符去掉、超 31 字符截断、空名兜底 Sheet1', () => {
    const bad = textOf(buildXlsx({ ...SAMPLE, name: 'a[b]:c*d?e/f\\g' }))
    assert.ok(bad.includes('<sheet name="a b  c d e f g"'), bad.slice(bad.indexOf('workbook'), bad.indexOf('workbook') + 200))

    const long = textOf(buildXlsx({ ...SAMPLE, name: '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五' }))
    const match = /<sheet name="([^"]*)"/.exec(long)
    assert.ok(match !== null)
    assert.equal([...match[1]!].length, 31)

    const empty = textOf(buildXlsx({ ...SAMPLE, name: '   ' }))
    assert.ok(empty.includes('<sheet name="Sheet1"'))
})

test('空值 / 缺列不炸：空格子自闭合、缺键写空', () => {
    const text = textOf(
        buildXlsx({
            name: 'S',
            columns: [
                { key: 'a', label: 'A' },
                { key: 'b', label: 'B' },
            ],
            rows: [{ a: null, b: undefined }, { a: 1 }],
        }),
    )
    assert.ok(text.includes('<c r="A2"/>'), 'null 应为自闭合空单元格')
    assert.ok(text.includes('<c r="B3"/>'), '缺失的键应为自闭合空单元格')
})

test('只有一个空行也不报错（不写 sheetData 里的 row 之外的结构）', () => {
    const bytes = buildXlsx({ name: 'S', columns: [{ key: 'a', label: 'A' }], rows: [] })
    assert.ok(bytes.length > 500)
    assert.equal(entryCount(bytes), 6)
})
