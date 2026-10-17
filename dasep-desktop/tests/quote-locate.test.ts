/**
 * 引用卡抬头 / 定位载荷的纯函数测试（src/store/quoteAsk.ts · src/store/reflectLocate.ts）。
 *
 * 覆盖：
 *  - 抬头三段式（**紧凑写法**，与 `<mcp src>` 同一抬头）：来源页·三方系统·表单名
 *    （`extra.systemName` 在**引用那一刻**带上，之后展示只读已落库的 src，
 *    不回全域数映再查；历史消息也不回填）；
 *  - 老载荷没带 systemName → 退回两段式（不留 `undefined` 占位）；
 *  - `quoteDisplayLabel()`：紧凑抬头 → 界面上的「 · 」分隔（只改显示，不改落库文本）；
 *  - `locateRequestOf()`：从 `<quote data>` 的自由对象里安全取定位码，取不到 → `null`（卡片不装成可点）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { quoteAskLabel } from '../src/store/quoteAsk.ts'
import { quoteDisplayLabel } from '../src/components/chat/quoteCodec.ts'
import { locateRequestOf } from '../src/store/reflectLocate.ts'

test('抬头：表单引用带 systemName → 三段式（紧凑写法，与 <mcp src> 同一抬头）', () => {
    // 值 = 左树显示名（instanceName），与界面完全一致；名字来自字段，不硬编码
    const label = quoteAskLabel({
        source: 'reflect',
        kind: 'form',
        ref: {},
        form: { title: '凭证管理' },
        extra: { systemName: '用友 ERP（生产）' },
    })
    assert.equal(label, '全域数映·用友 ERP（生产）·凭证管理')
})

test('抬头：选中行引用带 systemName → 三段式', () => {
    const label = quoteAskLabel({
        source: 'reflect',
        kind: 'records',
        ref: {},
        data: { title: '请假申请', lines: ['1. …'] },
        extra: { systemName: '泛微 OA（生产）' },
    })
    assert.equal(label, '全域数映·泛微 OA（生产）·请假申请')
})

test('抬头：老载荷没有 systemName → 两段式，不出现 undefined', () => {
    const label = quoteAskLabel({
        source: 'reflect',
        kind: 'form',
        ref: {},
        form: { title: ' 科目余额表 ' },
    })
    assert.equal(label, '全域数映·科目余额表')
    assert.ok(!label.includes('undefined'))
})

test('抬头：systemName 是空白串 → 当没带（两段式）', () => {
    const label = quoteAskLabel({
        source: 'reflect',
        kind: 'form',
        ref: {},
        form: { title: '资产卡片' },
        extra: { systemName: '   ' },
    })
    assert.equal(label, '全域数映·资产卡片')
})

test('展示：紧凑抬头 → 拉开分隔符给界面用（不改落库文本）', () => {
    assert.equal(quoteDisplayLabel('全域数映·用友 ERP·凭证管理'), '全域数映 · 用友 ERP · 凭证管理')
    assert.equal(quoteDisplayLabel('全域数映··凭证管理'), '全域数映 · 凭证管理')
    assert.equal(quoteDisplayLabel('外部数据'), '外部数据')
})

test('locateRequestOf：三段码全取到，ids 不参与（回列表不预选行）', () => {
    const req = locateRequestOf({
        system: 'yonyou-prod',
        kind: 'operation',
        module: 'yonyou-gl',
        form: 'voucher',
        ids: ['V2026100002'],
    })
    assert.deepEqual(req, {
        system: 'yonyou-prod',
        module: 'yonyou-gl',
        form: 'voucher',
    })
})

test('locateRequestOf：没有任何定位码 → null（老消息 / 手写标签）', () => {
    assert.equal(locateRequestOf(null), null)
    assert.equal(locateRequestOf(undefined), null)
    assert.equal(locateRequestOf({ kind: 'operation', ids: ['x'] }), null)
})

test('locateRequestOf：字段类型不对按缺省处理', () => {
    const req = locateRequestOf({ system: 42, form: 'voucher' })
    assert.deepEqual(req, { form: 'voucher' })
})
