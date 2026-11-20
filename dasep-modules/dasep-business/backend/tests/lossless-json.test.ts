/**
 * 无损 JSON 的单元测试 —— 守住「19 位行 id 不许被舍入」这一条。
 *
 * 真实事故：引用「公司A」（id `2123379708786774016`）后删除 → `row_not_found`。
 * `Number.MAX_SAFE_INTEGER` 是 16 位，这个 id 一旦走 `JSON.parse` 就变成
 * `2123379708786774000`，回写 String() 也救不回来 —— 所以必须**在解析入口**保真。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BIG_INT_DIGITS,
  parseJsonLossless,
  stringifyJsonLossless,
  tryParseJsonLossless,
} from '../src/openapi-forge/lossless-json.ts'

test('A1 19 位整数保真成字符串（这是事故 id 本身）', () => {
  const v = parseJsonLossless('{"id":2123379708786774016}') as { id: unknown }
  assert.equal(v.id, '2123379708786774016')
  // 对照组：JSON.parse 会舍掉末几位
  const lossy = JSON.parse('{"id":2123379708786774016}') as { id: number }
  assert.notEqual(String(lossy.id), '2123379708786774016')
})

test('A2 安全范围整数仍是 number（不能把普通数字也变成字符串）', () => {
  const v = parseJsonLossless('{"a":42,"b":9007199254740991}') as Record<string, unknown>
  assert.equal(v.a, 42)
  assert.equal(v.b, 9007199254740991)
})

test('A3 小数 / 指数 / 负数短整数不受影响', () => {
  const v = parseJsonLossless('{"f":1.5,"e":1e21,"n":-7,"big":-2123379708786774016}') as Record<
    string,
    unknown
  >
  assert.equal(v.f, 1.5)
  assert.equal(v.e, 1e21)
  assert.equal(v.n, -7)
  assert.equal(v.big, '-2123379708786774016')
})

test('A4 字符串内部的数字不许被二次包裹（含转义引号）', () => {
  const text = '{"code":"2123379708786774016","quote":"say \\"2123379708786774016\\""}'
  const v = parseJsonLossless(text) as Record<string, string>
  assert.equal(v.code, '2123379708786774016')
  assert.equal(v.quote, 'say "2123379708786774016"')
})

test('A5 嵌套结构 / 数组里的 id 同样保真', () => {
  const text = '{"rows":[{"id":2123379708786774016,"name":"公司A"}],"ids":[1,2123379708786774016]}'
  const v = parseJsonLossless(text) as { rows: Array<{ id: unknown }>; ids: unknown[] }
  assert.equal(v.rows[0]?.id, '2123379708786774016')
  assert.equal(v.rows[0]?.name, '公司A')
  assert.deepEqual(v.ids, [1, '2123379708786774016'])
})

test('A6 非法 JSON 抛错（不静默返回 undefined）；try 版返回 undefined', () => {
  assert.throws(() => parseJsonLossless('{oops'), SyntaxError)
  assert.equal(tryParseJsonLossless('{oops'), undefined)
  assert.equal(tryParseJsonLossless('HTTP 200 OK'), undefined)
})

test('B1 出站：像 id 的键把 16–20 位数字串还原成裸数字', () => {
  const body = stringifyJsonLossless({ deleteId: '2123379708786774016', companyId: '2123379708786774016' })
  assert.equal(body, '{"deleteId":2123379708786774016,"companyId":2123379708786774016}')
})

test('B2 出站：键名不像 id 的 19 位数字串仍带引号（不误伤真字符串）', () => {
  const body = stringifyJsonLossless({ remark: '2123379708786774016', name: '公司A' })
  assert.equal(body, '{"remark":"2123379708786774016","name":"公司A"}')
})

test('B3 出站：位数越界 / 前导零 / 非纯数字一律带引号', () => {
  const body = stringifyJsonLossless({
    id: '1234567890123456', // 16 位但 ≤ MAX_SAFE_INTEGER：仍是安全数字，保持字符串
    id2: '21233797087867740161234', // 22 位：超出 u64，不当数字
    id3: '02123379708786774016', // 前导零
    id4: '2123379708786774016a', // 非纯数字
  })
  assert.equal(
    body,
    '{"id":"1234567890123456","id2":"21233797087867740161234","id3":"02123379708786774016","id4":"2123379708786774016a"}',
  )
})

test('B4 往返：列表响应里的 id → 删除请求体 → 再把请求体解析回来仍是同一个 id', () => {
  const listText = '{"data":{"rows":[{"id":2123379708786774016}]}}'
  const list = parseJsonLossless(listText) as { data: { rows: Array<{ id: string }> } }
  const id = list.data.rows[0]!.id
  const body = stringifyJsonLossless({ deleteId: id })
  const sent = parseJsonLossless(body) as { deleteId: unknown }
  assert.equal(sent.deleteId, '2123379708786774016')
})

test('B5 出站与 JSON.stringify 对齐：undefined / 函数丢弃、Date 走 toJSON、循环抛错', () => {
  assert.equal(stringifyJsonLossless({ a: undefined, b: () => 1, c: 1 }), '{"c":1}')
  assert.equal(
    stringifyJsonLossless({ at: new Date('2026-11-20T00:00:00.000Z') }),
    '{"at":"2026-11-20T00:00:00.000Z"}',
  )
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.throws(() => stringifyJsonLossless(cyclic), /circular/i)
})

test('B6 indent=2 时仍保持 id 裸数字（给人看的规格化输出）', () => {
  const out = stringifyJsonLossless({ data: { deleteId: '2123379708786774016', ok: true } }, { indent: 2 })
  assert.equal(out, '{\n  "data": {\n    "deleteId": 2123379708786774016,\n    "ok": true\n  }\n}')
})

test('C1 阈值常量就是 16（与 Number.MAX_SAFE_INTEGER 的位宽一致）', () => {
  assert.equal(BIG_INT_DIGITS, 16)
})
