/**
 * S27 数字员工市场 DAO 测试（dasep-storage/src/db/employee-market-store.ts）。
 * 覆盖：seedTemplates 差异插入幂等、listMarket 商品 + 采纳态（adopted/adoptedCount）、
 * getMarket、能力白名单 JSON 解析。数据库用临时文件（同 lead-intent-store.test.ts 范式）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ensureDigitalEmployeeSchema, createEmployeeMarketStore, createEmployeeStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt, type IAppDb } from '@dasep-ai/storage'

let dir: string
let db: IAppDb
let store: ReturnType<typeof createEmployeeMarketStore>
let employees: ReturnType<typeof createEmployeeStore>

test.before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dasep-employee-market-'))
  db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureDigitalEmployeeSchema(db)
  store = createEmployeeMarketStore(db)
  employees = createEmployeeStore(db)
})

test.after(async () => {
  await db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('seedTemplates：插入模板；同 name 重复 seed 幂等（差异插入）', async () => {
  const first = await store.seedTemplates([
    { name: '网络推广', role: '线上投放', persona: '你是网络推广专员。', capabilityAllowlist: ['read', 'write'] },
    { name: '内容运营', role: '内容创作', persona: '你是内容运营。' },
  ])
  assert.equal(first, 2)
  const second = await store.seedTemplates([
    { name: '网络推广', role: '线上投放（重复）', persona: '覆盖不生效', capabilityAllowlist: ['read'] },
    { name: '数据分析师', role: '数据分析', persona: '你是数据分析师。' },
  ])
  assert.equal(second, 1)
  const list = await store.listMarket()
  assert.equal(list.length, 3)
  const net = list.find((m) => m.name === '网络推广')
  assert.ok(net !== undefined)
  assert.equal(net.role, '线上投放') // 重复 seed 不覆盖
  assert.deepEqual(net.capabilityAllowlist, ['read', 'write'])
  assert.equal(net.source, 'bundled')
  assert.equal(net.adopted, false)
})

test('adopted：客户采纳模板建员工后，listMarket 标记 adopted 并计数', async () => {
  const template = (await store.listMarket()).find((m) => m.name === '网络推广')
  assert.ok(template !== undefined)
  const created = await employees.upsert({
    name: '网络推广',
    role: template.role,
    persona: template.persona,
    capabilityAllowlist: template.capabilityAllowlist,
    marketTemplateId: template.id,
  })
  assert.equal(created.marketTemplateId, template.id)
  // 同名冲突：再采纳一次 → 员工名加序号「网络推广 2」（名字永久不复用）
  const created2 = await employees.upsert({
    name: '网络推广 2',
    role: template.role,
    persona: template.persona,
    marketTemplateId: template.id,
  })
  assert.equal(created2.marketTemplateId, template.id)
  const after = await store.listMarket()
  const net = after.find((m) => m.name === '网络推广')
  assert.ok(net !== undefined)
  assert.equal(net.adopted, true)
  assert.equal(net.adoptedCount, 2)
  // getMarket 返回采纳态
  const one = await store.getMarket(template.id)
  assert.equal(one?.adopted, true)
  assert.equal(one?.adoptedCount, 2)
})

test('getMarket：不存在的 id 返回 undefined；空列表空态', async () => {
  assert.equal(await store.getMarket('00000000-0000-4000-8000-000000000000'), undefined)
  const empty = createEmployeeMarketStore(db)
  const dir2 = mkdtempSync(join(tmpdir(), 'dasep-employee-market-empty-'))
  const db2 = createAppDbAt(join(dir2, 'dasep.db'))
  await db2.open()
  await ensureDigitalEmployeeSchema(db2)
  const emptyStore = createEmployeeMarketStore(db2)
  assert.deepEqual(await emptyStore.listMarket(), [])
  await db2.close()
  rmSync(dir2, { recursive: true, force: true })
})
