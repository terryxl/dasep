/**
 * S27 市场注册契约测试（dasep-common/src/ui/bundle-registry.ts registerMarket）。
 * 覆盖：registerMarket 收集 → markets()、resetArtifacts 清空、幂等重复注册报错。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { defineBundle, assembleBundles, registry } from '@dasep-ai/common'

test('registerMarket：模块 activate 注册市场 tab → registry.markets() 可取', () => {
  registry.resetArtifacts()
  defineBundle({
    id: 'dasep.employee',
    version: '0.1.0',
    activate(ctx) {
      ctx.registerMarket({
        id: 'employee',
        label: '数字员工',
        color: '#f59e0b',
        module: 'employee',
        listEndpoint: 'dasep-employee/employee/listMarket',
        adoptEndpoint: 'dasep-employee/employee/adoptFromMarket',
      })
    },
  })
  const result = assembleBundles([registry.getBundle('dasep.employee')!])
  assert.equal(result.ok, true)
  const markets = registry.markets()
  assert.equal(markets.length, 1)
  const m = markets[0]!
  assert.equal(m.id, 'employee')
  assert.equal(m.label, '数字员工')
  assert.equal(m.listEndpoint, 'dasep-employee/employee/listMarket')
  assert.equal(m.adoptEndpoint, 'dasep-employee/employee/adoptFromMarket')
  // resetArtifacts 后清空
  registry.resetArtifacts()
  assert.deepEqual(registry.markets(), [])
})

test('registerMarket：重复同 id 后注册覆盖（Map 语义，后注册胜出）', () => {
  registry.resetArtifacts()
  defineBundle({
    id: 'dasep.two',
    version: '0.1.0',
    activate(ctx) {
      ctx.registerMarket({ id: 'two', label: 'A', color: '#000', module: 'two', listEndpoint: 'x/a', adoptEndpoint: 'x/b' })
      ctx.registerMarket({ id: 'two', label: 'B', color: '#111', module: 'two', listEndpoint: 'x/c', adoptEndpoint: 'x/d' })
    },
  })
  assembleBundles([registry.getBundle('dasep.two')!])
  const two = registry.markets().find((m) => m.id === 'two')
  assert.equal(two?.label, 'B')
  registry.resetArtifacts()
})
