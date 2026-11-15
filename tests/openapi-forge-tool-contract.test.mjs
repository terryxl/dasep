/**
 * openapi-forge 工具输出契约守卫（2026-11-15 实报回归）。
 *
 * 现象：调用 `openapi_probe_source`（baseUrl=http://localhost:3000/admin/param）直接报
 *   `执行失败！Error: tool "openapi_probe_source" returned invalid output: "value" must be a string`
 *
 * 根因：模块版 `register.ts` 把 ForgeToolDefinition **直接**注册进 DSH `ctx.tools`，
 * 而 `textOutput()` 却声明 `schema:{type:'string'}` + `render(value)=>string`。
 * DSH `packages/core/tools/src/pipeline.ts#createSuccessResult` 会拿 output.schema 校验
 * execute 的返回值，并把 render 的结果当 ContentBlock[] 投影；本模块所有 execute 都返回
 * 结构化对象（SourceDecision / CorpusStats / CoverageReport …）⇒ 11 个工具全中招。
 *
 * 跑法：node --test tests/openapi-forge-tool-contract.test.mjs
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { textOutput } from '../dasep-modules/dasep-business/backend/src/openapi-forge/types.ts'
import { validateJsonSchemaValue } from '../vendor/deepseek-harness/packages/core/tools/src/json-schema.ts'

/** 模拟一次真实的 probe 返回值（结构化对象，不是字符串）。 */
const structured = {
  route: 'unknown',
  reason: '探测失败',
  attempts: [{ url: 'http://localhost:3000/openapi.json', note: 'connect ECONNREFUSED' }],
  next: 'ask_user',
}

describe('openapi-forge 工具输出契约（对齐 DSH ToolDefinition）', () => {
  it('output.schema 放行 execute 返回的结构化对象；旧 {type:"string"} 正是用户实报的报错', () => {
    const { schema } = textOutput()
    assert.deepEqual(validateJsonSchemaValue(schema, structured, 'value'), [])
    assert.deepEqual(
      validateJsonSchemaValue({ type: 'string' }, structured, 'value'),
      ['"value" must be a string'],
    )
  })

  it('output.render 返回 DSH ContentBlock[] 的 text 块，而不是字符串', () => {
    const blocks = textOutput().render({ baseUrl: 'http://localhost:3000/admin/param' }, structured)
    assert.ok(Array.isArray(blocks), 'render 必须返回数组')
    assert.equal(blocks[0].type, 'text')
    assert.equal(typeof blocks[0].text, 'string')
    assert.match(blocks[0].text, /"route": "unknown"/)
  })

  it('业务失败（ok=false）在正文里显式标注，不被框架的「执行成功！」掩盖', () => {
    const blocks = textOutput().render({}, { ok: false, error: '录制脚本缺失' })
    assert.equal(blocks[0].type, 'text')
    assert.match(blocks[0].text, /业务失败/)
    assert.match(blocks[0].text, /"ok": false/)
    // 成功结果不加噪声
    const ok = textOutput().render({}, { ok: true, route: 'reverse' })
    assert.doesNotMatch(ok[0].text, /业务失败/)
  })

  it('契约生产 6 工具 + 连接器管理 / op 工具统一走 textOutput()，不另写 string schema', () => {
    for (const rel of [
      'dasep-modules/dasep-business/backend/src/openapi-forge/index.ts',
      'dasep-modules/dasep-business/backend/src/openapi-forge/connector.ts',
    ]) {
      const src = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
      const outputs = src.match(/^\s*output:\s*(.+)$/gm) ?? []
      assert.ok(outputs.length > 0, `${rel} 没有 output 定义`)
      for (const line of outputs) {
        assert.match(line, /textOutput\(\)/, `${rel} 出现非统一输出契约：${line.trim()}`)
      }
      assert.doesNotMatch(src, /schema:\s*\{\s*type:\s*['"]string['"]/, `${rel} 里出现 string schema`)
    }
  })
})
