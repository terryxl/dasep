/**
 * S26b Lead 意图表 DAO 测试（dasep-storage/src/db/lead-intent-store.ts）。
 * 覆盖：登记 awaiting（带原文）、host 捕获器 markReplied（awaiting→pending 补 reply_text）、
 * takePending 按时间取单、markDone、按会话取待判定意图（getAwaitingBySession）。
 * 数据库用临时文件（同 im-bridge-store.test.ts 范式）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ensureDigitalEmployeeSchema, createLeadIntentStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt, type IAppDb } from '@dasep-ai/storage'

const LEAD = '33333333-3333-4333-8333-333333333333'
const TEAM_A = '33333333-3333-4333-8333-333333333333'

let dir: string
let db: IAppDb
let store: ReturnType<typeof createLeadIntentStore>

test.before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dasep-lead-intent-'))
  db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureDigitalEmployeeSchema(db)
  store = createLeadIntentStore(db)
})

test.after(async () => {
  await db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('登记 awaiting：带真人原文与会话；初始无 reply_text；source 默认 chat', async () => {
  const intent = await store.createAwaiting({
    sessionId: 'sess-1',
    teamId: TEAM_A,
    leadEmployeeId: LEAD,
    originalText: '这周六前准备门店物料',
    senderName: '王老板',
  })
  assert.equal(intent.status, 'awaiting')
  assert.equal(intent.originalText, '这周六前准备门店物料')
  assert.equal(intent.senderName, '王老板')
  assert.equal(intent.source, 'chat')
  assert.equal(intent.replyText, null)
  assert.match(intent.id, /^[0-9a-f-]{36}$/)
})

test('登记校验：原文必填；senderName 缺省回退「真人」；source=dm 显式标记', async () => {
  await assert.rejects(() =>
    store.createAwaiting({ sessionId: 's-2', teamId: TEAM_A, leadEmployeeId: LEAD, originalText: '  ' }),
  )
  const intent = await store.createAwaiting({
    sessionId: 's-3',
    teamId: TEAM_A,
    leadEmployeeId: LEAD,
    originalText: '讨论一下预算',
  })
  assert.equal(intent.senderName, '真人')
  const dm = await store.createAwaiting({
    sessionId: 's-3b',
    teamId: TEAM_A,
    leadEmployeeId: LEAD,
    originalText: '新项目来了',
    source: 'dm',
  })
  assert.equal(dm.source, 'dm')
})

test('markReplied：awaiting → pending 并补 reply_text（幂等；空文本拒）', async () => {
  const intent = await store.createAwaiting({
    sessionId: 's-4',
    teamId: TEAM_A,
    leadEmployeeId: LEAD,
    originalText: '给门店做物料清单',
  })
  await assert.rejects(() => store.markReplied(intent.id, '  '))
  const replied = await store.markReplied(intent.id, '@线下推广专员 出物料清单')
  assert.equal(replied?.status, 'pending')
  assert.equal(replied?.replyText, '@线下推广专员 出物料清单')
  assert.ok(replied?.repliedAt !== null)
})

test('takePending：只取 pending（awaiting 不取）；多 pending 按时间最旧', async () => {
  // 清掉前序测试遗留的 pending。
  // ⚠️ `takePending()` **只取不消费**（消费靠 markDone，设计如此：取 → 处理 → markDone），
  // 此前写成 `while (takePending() !== undefined) drain` = 只要库里有 pending 就永远拿到同一条
  // → 整文件跑必死循环（2026-10-29 定位，本用例单跑却不挂所以一直没暴露）。
  for (let guard = 0; guard < 50; guard += 1) {
    const stale = await store.takePending()
    if (stale === undefined) break
    await store.markDone(stale.id)
  }
  const early = await store.createAwaiting({ sessionId: 's-5', teamId: TEAM_A, leadEmployeeId: LEAD, originalText: '任务甲' })
  await new Promise((r) => setTimeout(r, 5)) // 保证 created_at 可区分（同毫秒会退化为 id 排序）
  const late = await store.createAwaiting({ sessionId: 's-6', teamId: TEAM_A, leadEmployeeId: LEAD, originalText: '任务乙' })
  await store.markReplied(late.id, '@线下推广专员 做乙')
  await store.markReplied(early.id, '@互联网推广专员 做甲')
  // awaiting（未回复）不可取
  await store.createAwaiting({ sessionId: 's-7', teamId: TEAM_A, leadEmployeeId: LEAD, originalText: '还没回复' })
  const first = await store.takePending()
  assert.equal(first?.id, early.id) // 更早 replied 的先取
  await store.markDone(first!.id) // 取到 → 处理完 → 出队（不 markDone 的话下一条永远是它）
  const second = await store.takePending()
  assert.equal(second?.id, late.id)
  await store.markDone(second!.id)
  assert.equal(await store.takePending(), undefined) // 只剩 awaiting，不进队列
})

test('markDone：pending → done（幂等：done 后再调仍返回 true）；awaiting 不可 done', async () => {
  const intent = await store.createAwaiting({ sessionId: 's-8', teamId: TEAM_A, leadEmployeeId: LEAD, originalText: '任务丙' })
  await store.markReplied(intent.id, '@线下推广专员 做丙')
  assert.equal(await store.markDone(intent.id), true)
  assert.equal(await store.markDone(intent.id), true) // 幂等
  // awaiting 直接 markDone 无效（未回填不进入处理队列）
  const awaiting = await store.createAwaiting({ sessionId: 's-9', teamId: TEAM_A, leadEmployeeId: LEAD, originalText: '任务丁' })
  assert.equal(await store.markDone(awaiting.id), false)
})

test('getAwaitingBySession：按会话取最早一条待判定（宿主捕获器定位用）', async () => {
  await store.createAwaiting({ sessionId: 'sess-lead-1', teamId: TEAM_A, leadEmployeeId: LEAD, originalText: 'A' })
  await store.createAwaiting({ sessionId: 'sess-lead-1', teamId: TEAM_A, leadEmployeeId: LEAD, originalText: 'B' })
  const got = await store.getAwaitingBySession('sess-lead-1')
  assert.equal(got?.originalText, 'A')
  // A replied（pending）后，B 仍是待判定
  await store.markReplied(got!.id, '@线下推广专员 A')
  const next = await store.getAwaitingBySession('sess-lead-1')
  assert.equal(next?.originalText, 'B')
  // B 也 replied 后 → 无待判定
  await store.markReplied(next!.id, '@互联网推广专员 B')
  assert.equal(await store.getAwaitingBySession('sess-lead-1'), undefined)
  assert.equal(await store.getAwaitingBySession('no-such-session'), undefined)
})
