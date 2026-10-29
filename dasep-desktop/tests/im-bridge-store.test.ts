/**
 * S25 IM 桥接 —— 映射 DAO 测试（dasep-storage/src/db/im-bridge-store.ts）。
 * 覆盖：ensureUser 自动注册（幂等）、getUser、绑定 upsert（同键覆盖）、
 * 列表/解绑、回复回发路由 set/get/clear、outbox 入队/取单/标记已发。
 * 数据库用临时文件（同 digital-employee-store.test.ts 范式）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ensureDigitalEmployeeSchema, createImBridgeStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt, type IAppDb } from '@dasep-ai/storage'

let dir: string
let db: IAppDb
let store: ReturnType<typeof createImBridgeStore>

test.before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dasep-im-bridge-'))
  db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureDigitalEmployeeSchema(db)
  store = createImBridgeStore(db)
})

test.after(async () => {
  await db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('ensureUser 自动注册外部真人（幂等；重复调用返回同一 dasepUserId）', async () => {
  const a = await store.ensureUser('qq', 'openid_9001', '张三')
  const b = await store.ensureUser('qq', 'openid_9001', '张三')
  assert.equal(a.id, b.id)
  assert.match(a.dasepUserId, /^user:[0-9a-f-]{36}$/)
  assert.equal(a.name, '张三')
  const got = await store.getUser('qq', 'openid_9001')
  assert.equal(got?.id, a.id)
})

test('ensureUser 校验通道与平台用户 id', async () => {
  await assert.rejects(() => store.ensureUser('telegram', 'x', 'n'))
  await assert.rejects(() => store.ensureUser('qq', '', 'n'))
})

test('绑定 upsert：同 (channel, external_key) 覆盖；不同会话键各自独立', async () => {
  const w1 = await store.upsertBinding({
    channel: 'wechat',
    externalKey: 'wx_openid_5001',
    chatType: 'dm',
    targetKind: 'employee',
    targetId: '11111111-1111-4111-8111-111111111111',
    userId: 'user:local',
  })
  const w2 = await store.upsertBinding({
    channel: 'wechat',
    externalKey: 'wx_openid_5001',
    chatType: 'dm',
    targetKind: 'employee',
    targetId: '22222222-2222-4222-8222-222222222222',
    userId: 'user:local',
  })
  // 同键覆盖 → 同一行，target 更新为新员工。
  assert.equal(w1.id, w2.id)
  assert.equal(w2.targetId, '22222222-2222-4222-8222-222222222222')
  const w3 = await store.upsertBinding({
    channel: 'qq',
    externalKey: 'qq_group_3001',
    chatType: 'group',
    targetKind: 'team',
    targetId: '33333333-3333-4333-8333-333333333333',
    userId: 'user:local',
  })
  assert.notEqual(w3.id, w1.id)
  const list = await store.listBindings()
  assert.equal(list.length, 2)
})

test('绑定查询与解绑', async () => {
  const got = await store.getBinding('wechat', 'wx_openid_5001')
  assert.equal(got?.targetKind, 'employee')
  assert.equal(await store.getBinding('qq', 'wx_openid_5001'), undefined)
  const removed = await store.removeBinding(got!.id)
  assert.equal(removed, true)
  assert.equal(await store.getBinding('wechat', 'wx_openid_5001'), undefined)
  assert.equal(await store.removeBinding(got!.id), false)
})

test('非法目标 id 拒绝（UUID 校验）', async () => {
  await assert.rejects(() =>
    store.upsertBinding({
      channel: 'wechat',
      externalKey: 'k1',
      chatType: 'dm',
      targetKind: 'employee',
      targetId: 'not-a-uuid',
      userId: 'user:local',
    }),
  )
})

test('回复回发路由：set → get → clear', async () => {
  const sessionId = 'session-im-route-001'
  assert.equal(await store.getReplyRoute(sessionId), undefined)
  await store.setReplyRoute(sessionId, 'qq', 'dm', 'openid_9001')
  const route = await store.getReplyRoute(sessionId)
  assert.equal(route?.channel, 'qq')
  assert.equal(route?.chatType, 'dm')
  assert.equal(route?.externalKey, 'openid_9001')
  await store.clearReplyRoute(sessionId)
  assert.equal(await store.getReplyRoute(sessionId), undefined)
})

test('回复回发路由：同 sessionId 覆盖目标', async () => {
  const sessionId = 'session-im-route-002'
  await store.setReplyRoute(sessionId, 'wechat', 'dm', 'wx_a')
  await store.setReplyRoute(sessionId, 'wechat', 'dm', 'wx_b')
  const route = await store.getReplyRoute(sessionId)
  assert.equal(route?.externalKey, 'wx_b')
})

test('outbox：入队 → 取 pending → 标记已发（幂等）', async () => {
  await store.enqueueOutbox({ channel: 'qq', chatType: 'dm', externalKey: 'openid_9001', text: '好的，马上处理' })
  await store.enqueueOutbox({ channel: 'wechat', chatType: 'dm', externalKey: 'wx_a', text: '第二条' })
  const pending = await store.takePendingOutbox(10)
  assert.equal(pending.length, 2)
  assert.equal(pending[0].channel, 'qq')
  await store.markOutboxSent(pending[0].id)
  const after = await store.takePendingOutbox(10)
  assert.equal(after.length, 1)
  assert.equal(after[0].channel, 'wechat')
  // 重复标记不报错、不影响其他行。
  await store.markOutboxSent(pending[0].id)
  assert.equal((await store.takePendingOutbox(10)).length, 1)
})
