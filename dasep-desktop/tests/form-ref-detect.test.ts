/**
 * 「本轮消息是否引用了全域数映表单」判定（`src/lib/formRefDetect.ts`）的回归。
 *
 * 这个判定的输出直接决定**业务表四工具进不进 wire**，判错两个方向都有代价：
 *  - 误判 false → 用户引用了表单却没有工具，只能被告知「请引用表单」（明明已经引用了）；
 *  - 误判 true → 每轮白带四个用不上的工具 + 业务说明段（本轮优化白做）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hasFormReference } from '../src/lib/formRefDetect.ts'

/** 真实编码形态（与 `formRef.ts#encodeFormRefs` 一致：src + table + data 三属性）。 */
const MCP_BLOCK =
  `<mcp from="external" src="业务系统·凭证管理" table="yonyou-prod.voucher" data='{"system":"yonyou-prod","kind":"mcp","module":"yonyou-gl","form":"voucher"}'>\n全域数映 · 凭证管理\n</mcp>\n查一下前 5 条`

test('hasFormReference: <mcp> 表单引用块 → true', () => {
  assert.equal(hasFormReference(MCP_BLOCK), true)
})

test('hasFormReference: 纯文本（含 # 但未编码）→ false', () => {
  assert.equal(hasFormReference('帮我看看 #凭证管理 里前 5 条'), false)
})

test('hasFormReference: 工作区文件引用行（@路径）不算业务表单 → false', () => {
  assert.equal(hasFormReference('@E:\\dasepWorkSpace\\a.txt 总结一下'), false)
})

test('hasFormReference: 带 form + system 的 <quote> 行引用 → true', () => {
  const quote =
    `<quote from="external" seq="12" data='{"system":"yonyou-prod","form":"subject-balance","ids":["R-1"]}'>\n行内容\n</quote>\n把这条改一下`
  assert.equal(hasFormReference(quote), true)
})

test('hasFormReference: 历史消息引用（data 里没有 form/system）→ false', () => {
  const quote = `<quote from="history" seq="8" data='{"seq":8}'>\n历史片段\n</quote>\n继续`
  assert.equal(hasFormReference(quote), false)
})

test('hasFormReference: <mcp> 缺少 table 属性（非表单的 mcp 块）→ false', () => {
  assert.equal(hasFormReference(`<mcp from="external" src="别的资源">\n内容\n</mcp>\n然后呢`), false)
})

test('hasFormReference: 空串 / 非字符串 → false', () => {
  assert.equal(hasFormReference(''), false)
  assert.equal(hasFormReference(undefined as unknown as string), false)
})
