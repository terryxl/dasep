/**
 * 产品线图标归类自检（`systemIcons.model.ts`）。
 *
 * 覆盖：① mock 里真实出现的产品线；② 厂商别名；③ 带修饰 `systemCode` 的关键词回落；
 * ④ ★ **词边界**（`load` / `boat` / `roadmap` 不得被判成 OA）；⑤ 默认图标兜底；
 * ⑥ 大小写与空白不敏感；⑦ ★ **防漂移**：目录里出现的每个 `systemCode` 都必须落到专属图标
 * （新接一条产品线却忘了配图标时，这一条会亮）。
 *
 * ⚠️ mock 数据在 `dasep-desktop/`；本测试**只读**、不改任何东西。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { CONNECTORS } from '../dasep-desktop/data/permission-catalog.ts'
import {
    BRAND_COLOR,
    DEFAULT_SYSTEM_ICON,
    SYSTEM_ICON_KEYS,
    systemIconKey,
} from '../dasep-desktop/src/components/systemIcons.model.ts'

test('① mock 里出现过的产品线都要归到专属图标（不是默认）', () => {
    assert.equal(systemIconKey('yonyou'), 'yonyou')
    assert.equal(systemIconKey('kingdee'), 'kingdee')
    assert.equal(systemIconKey('feishu'), 'feishu')
    assert.equal(systemIconKey('dingtalk'), 'dingtalk')
    assert.equal(systemIconKey('wecom'), 'wecom')
    assert.equal(systemIconKey('oa'), 'oa')
    for (const key of ['yonyou', 'kingdee', 'feishu', 'dingtalk', 'wecom', 'oa'] as const) {
        assert.notEqual(key, DEFAULT_SYSTEM_ICON)
    }
})

test('② 厂商别名归到同一图标（u8 / k3cloud / lark / wxwork / weaver…）', () => {
    assert.equal(systemIconKey('u8'), 'yonyou')
    assert.equal(systemIconKey('yonbip'), 'yonyou')
    assert.equal(systemIconKey('k3cloud'), 'kingdee')
    assert.equal(systemIconKey('cosmic'), 'kingdee')
    assert.equal(systemIconKey('lark'), 'feishu')
    assert.equal(systemIconKey('dingding'), 'dingtalk')
    assert.equal(systemIconKey('wxwork'), 'wecom')
    assert.equal(systemIconKey('weaver'), 'oa')
    assert.equal(systemIconKey('seeyon'), 'oa')
    assert.equal(systemIconKey('landray'), 'oa')
})

test('③ 带修饰的 code 按厂商关键词回落（yonyou-cloud / kingdee_k3 / feishu-prod）', () => {
    assert.equal(systemIconKey('yonyou-cloud'), 'yonyou')
    assert.equal(systemIconKey('kingdee_k3'), 'kingdee')
    assert.equal(systemIconKey('feishu-prod'), 'feishu')
    assert.equal(systemIconKey('dingtalk-enterprise'), 'dingtalk')
    assert.equal(systemIconKey('wecom_2'), 'wecom')
    assert.equal(systemIconKey('my-oa'), 'oa')
    assert.equal(systemIconKey('oa-cloud'), 'oa')
})

test('④ ★ 词边界：含 "oa" 的无关 code 不得被判成 OA', () => {
    // 裸 /oa/ 会把这些全判成 OA —— 这就是要带边界的理由
    assert.equal(systemIconKey('load'), DEFAULT_SYSTEM_ICON)
    assert.equal(systemIconKey('boat'), DEFAULT_SYSTEM_ICON)
    assert.equal(systemIconKey('roadmap'), DEFAULT_SYSTEM_ICON)
    assert.equal(systemIconKey('broadcast'), DEFAULT_SYSTEM_ICON)
    // 但带分隔符或独立成词的要命中
    assert.equal(systemIconKey('oa'), 'oa')
})

test('⑤ 用友/金蝶优先于 OA：`yonyou-oa` 不该被 OA 抢走（关键词表有序）', () => {
    assert.equal(systemIconKey('yonyou-oa'), 'yonyou')
    assert.equal(systemIconKey('kingdee-oa'), 'kingdee')
})

test('⑥ 认不出的产品线 / 空串 → 默认图标（页面永远有图标）', () => {
    assert.equal(systemIconKey('sap'), DEFAULT_SYSTEM_ICON)
    assert.equal(systemIconKey('unknown-vendor-xyz'), DEFAULT_SYSTEM_ICON)
    assert.equal(systemIconKey(''), DEFAULT_SYSTEM_ICON)
    assert.equal(systemIconKey('   '), DEFAULT_SYSTEM_ICON)
    assert.equal(DEFAULT_SYSTEM_ICON, 'system')
})

test('⑦ 大小写与首尾空白不敏感', () => {
    assert.equal(systemIconKey('Yonyou'), 'yonyou')
    assert.equal(systemIconKey('  FEISHU  '), 'feishu')
    assert.equal(systemIconKey('WeCom'), 'wecom')
})

test('⑧ 防漂移：目录里每个 systemCode 都落到专属图标（不为默认）', () => {
    const codes = [...new Set(CONNECTORS.map((c) => c.systemCode))]
    assert.ok(codes.length > 0, '目录里至少要有一个连接器')
    for (const code of codes) {
        assert.notEqual(
            systemIconKey(code),
            DEFAULT_SYSTEM_ICON,
            `\`${code}\` 落到了默认图标 —— 新接产品线却忘了给它配图标？`,
        )
    }
})

test('⑨ 图标键表无重复且包含默认键（运行期兜底；完整性另有类型保证）', () => {
    assert.equal(new Set(SYSTEM_ICON_KEYS).size, SYSTEM_ICON_KEYS.length, '图标键有重复')
    assert.ok(SYSTEM_ICON_KEYS.includes(DEFAULT_SYSTEM_ICON), '表里必须有默认键')
})

test('⑩ 除默认外每个产品线都要有品牌色，默认图标必须不着色', () => {
    for (const key of SYSTEM_ICON_KEYS) {
        if (key === DEFAULT_SYSTEM_ICON) {
            assert.equal(BRAND_COLOR[key], undefined, '默认图标代表"不认识的系统"，不该有品牌身份')
        } else {
            assert.ok(BRAND_COLOR[key], `\`${key}\` 没配品牌色 —— 新接产品线别忘配色`)
            assert.match(String(BRAND_COLOR[key]), /^var\(--brand-/, '品牌色应走 CSS 变量（深浅主题各一套）')
        }
    }
})
