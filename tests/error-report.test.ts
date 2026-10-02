/**
 * 错误收口测试：
 *  - 脱敏（sanitizeErrorText / sanitizeFields / sanitizeStack：token / hex / 路径 / 签名）；
 *  - FileErrorStore（error.json 落盘：append 去重 / list / clear / count）；
 *  - ErrorReporter（handleError 上抛 UI + 落盘缓冲 + 满 N 条批量上传成功后清空 + 断网保留）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    sanitizeErrorText,
    sanitizeFields,
    sanitizeStack,
    type ErrorReportDto,
} from '../dasep-common/src/index.ts'
import { FileErrorStore } from '../dasep-storage/src/error/file-error-store.ts'
import { ErrorReporter, UI_DEDUP_MS } from '../dasep-core/src/error/ErrorReporter.ts'

const mkTemp = () => mkdtemp(join(tmpdir(), 'dasep-err-'))

test('sanitizeErrorText：剥 token / hex / 路径 / 签名 / 邮箱', () => {
  const out = sanitizeErrorText(
    'Bearer eyJhbG.eyJbbg.sig failed at C:\\Users\\Ada\\app with key abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd email a.b@x.com',
  )
  assert.ok(!/eyJ/.test(out), 'JWT 应被剥')
  assert.ok(/Bearer \[REDACTED\]/.test(out))
  assert.ok(!/[0-9a-fA-F]{64}/.test(out), '64 hex 应被剥')
  assert.ok(/C:\\Users\\Ada/.test(out) && /\[PATH_REDACTED\]/.test(out), '路径保留可读骨架')
  assert.ok(!/a\.b@x\.com/.test(out), '邮箱中间位应脱敏')
})

test('sanitizeFields：剥敏感 key + 截断长字符串 + 递归', () => {
  const out = sanitizeFields({ token: 'raw', ok: 'a'.repeat(400), nested: { dek: 'x', n: 1 } })
  assert.equal(out?.token, '[REDACTED_KEY]')
  assert.equal(out?.nested?.dek, '[REDACTED_KEY]')
  assert.ok((out?.ok as string).endsWith('…[TRUNC]'))
  assert.equal(out?.nested?.n, 1)
})

test('sanitizeStack：截断行数 + 逐行脱敏', () => {
  const out = sanitizeStack('line1\nline2 abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd\nline3', 2)
  assert.equal(out?.split('\n').length, 2)
  assert.ok(!/[0-9a-fA-F]{64}/.test(out ?? ''))
})

test('FileErrorStore：append 去重 / list / count / clear（落盘 error.json）', async () => {
  const dir = await mkTemp()
  try {
    const store = await FileErrorStore.create({ file: join(dir, 'error.json') })
    const dto = (msg: string): ErrorReportDto => ({
      merchantId: 'm', departmentId: 'd', userId: 'u', ts: 1, scope: 'dasep-x', source: 'app', message: msg,
    })
    await store.append(dto('a'))
    await store.append(dto('b'))
    await store.append(dto('a')) // 同 scope|message → 去重替换
    assert.equal(await store.count(), 2)
    const list = await store.list()
    assert.deepEqual(list.map(x => x.message).sort(), ['a', 'b'])
    await store.clear()
    assert.equal(await store.count(), 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ErrorReporter：handleError 上抛 UI + 落盘缓冲 + 满 N 条批量上传后清空', async () => {
  const dir = await mkTemp()
  try {
    const store = await FileErrorStore.create({ file: join(dir, 'error.json') })
    const ui: string[] = []
    let uploaded: ErrorReportDto[][] = []
    const reporter = new ErrorReporter({
      store,
      maxBatch: 2, // 满 2 条即触发批量上传
      intervalMs: 60_000,
      pushUi: dto => ui.push(dto.message),
      getSdk: () => ({
        uploadErrors: async dtos => { uploaded.push(dtos) },
      }),
      getIdentity: () => ({ merchantId: 'm', departmentId: 'd', userId: 'u' }),
      isOnline: () => true,
    })

    reporter.handleError({ scope: 'dasep-a', source: 'app', message: 'e1' })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(await store.count(), 1, '未达阈值不触发')
    assert.equal(ui.length, 1, '上抛 UI 立即生效')

    reporter.handleError({ scope: 'dasep-a', source: 'app', message: 'e2' }) // 满 2 条
    await new Promise(r => setTimeout(r, 50))
    assert.equal(uploaded.length, 1, '满 N 条触发一次批量上传')
    assert.equal(uploaded[0].length, 2)
    assert.equal(await store.count(), 0, '上传成功后清空缓冲')

    reporter.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ErrorReporter：断网时保留缓冲，联网 flush 补发', async () => {
  const dir = await mkTemp()
  try {
    const store = await FileErrorStore.create({ file: join(dir, 'error.json') })
    let online = false // 断网
    let uploaded: ErrorReportDto[][] = []
    const reporter = new ErrorReporter({
      store,
      maxBatch: 1,
      intervalMs: 60_000,
      pushUi: () => {},
      getSdk: () => ({ uploadErrors: async dtos => { uploaded.push(dtos) } }),
      getIdentity: () => ({ merchantId: 'm', departmentId: 'd', userId: 'u' }),
      isOnline: () => online,
    })
    reporter.handleError({ scope: 'dasep-a', source: 'app', message: 'off' })
    await new Promise(r => setTimeout(r, 40))
    assert.equal(await store.count(), 1, '断网保留缓冲')
    assert.equal(uploaded.length, 0, '断网不上传')
    online = true
    await reporter.flush() // 联网补发
    assert.equal(uploaded.length, 1)
    assert.equal(await store.count(), 0, '补发后清空')
    reporter.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ErrorReporter：fields.ui === false 抑制 UI 上抛（仍落盘上报）', async () => {
  const dir = await mkTemp()
  try {
    const store = await FileErrorStore.create({ file: join(dir, 'error.json') })
    const ui: string[] = []
    const reporter = new ErrorReporter({
      store, maxBatch: 1, intervalMs: 60_000,
      pushUi: dto => ui.push(dto.message),
      getSdk: () => ({ uploadErrors: async () => {} }),
      getIdentity: () => ({ merchantId: 'm', departmentId: 'd', userId: 'u' }),
      isOnline: () => true,
    })
    reporter.handleError({ scope: 'dasep-a', source: 'app', message: 'bg', fields: { ui: false } })
    await new Promise(r => setTimeout(r, 40))
    assert.equal(ui.length, 0, '后台可恢复错误抑制上抛 UI')
    assert.equal(await store.count(), 0, '仍落盘上报（满 1 触发并清空）')
    reporter.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
