/**
 * 自动登录的「系统匹配」口径测试。
 *
 * 守的口径：只用 id / system_code / 同 origin 三种确定性依据，
 * **不许出现"挨个尝试其它系统凭据"这种分支**（那是撞库）。
 *
 * 跑法：`node --test tests/openapi-forge-login-match.test.ts`
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { matchBusinessSystem } from '../src/openapi-forge/index.ts'

const rows = [
  { id: 'mom-yx-app', system_code: 'mom', base_url: 'http://localhost:3000' },
  { id: 'erp-prod', system_code: 'erp', base_url: 'https://erp.example.com' },
  { id: 'no-url', system_code: 'other', base_url: '' },
]

test('systemId 精确命中优先', () => {
  const hit = matchBusinessSystem(rows, { systemId: 'mom-yx-app', targetUrl: 'https://erp.example.com/' })
  assert.equal(hit?.id, 'mom-yx-app')
})

test('id 未命中时按 system_code 命中（forge 的 systemId 常等于系统编码）', () => {
  const hit = matchBusinessSystem(rows, { systemId: 'mom', targetUrl: 'http://localhost:3000' })
  assert.equal(hit?.id, 'mom-yx-app')
})

test('都未命中时按入口地址 origin 命中（端口不同 = 不同系统）', () => {
  const hit = matchBusinessSystem(rows, { systemId: 'unknown-id', targetUrl: 'http://localhost:3000/login' })
  assert.equal(hit?.id, 'mom-yx-app')

  const missPort = matchBusinessSystem(rows, { systemId: 'unknown-id', targetUrl: 'http://localhost:7011/api/' })
  assert.equal(missPort, null, '端口不同的系统不能被当成同一个')
})

test('都匹配不到就返回 null —— 不猜、不拿别人的凭据', () => {
  assert.equal(matchBusinessSystem(rows, { systemId: 'nope', targetUrl: 'https://foo.example.com' }), null)
  assert.equal(matchBusinessSystem(rows, { systemId: 'nope', targetUrl: 'not-a-url' }), null)
})
