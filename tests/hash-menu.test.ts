/**
 * 聊天输入框 `#` 触发词模型自检（`dasep-desktop/src/components/chat/hash-menu.model.ts`）。
 *
 * 为什么值得单单测这个：`#` 是**正文里合法存在**的字符（`C#`、markdown `### 标题`、`a#b`），
 * 判定错一点就是「打着字突然弹层」这种烦人的 bug —— 而这类 bug 在页面上很难复现归因。
 * 三条规矩：
 *  ① `#` 必须落在**行首 / 空白之后**，且 token **结束在光标处**；
 *  ② `##` 起手视为 markdown 标题，不弹（写作场景）；
 *  ③ 展示口径 = **主名表单 + 尾注「模块 · 系统」**（无模块层只给系统）。
 *
 * ⚠️ 只测纯逻辑，不碰 React / DOM。
 */

import { strict as assert } from 'node:assert'
import { test } from 'node:test'

import type { ReflectSystemNode, ReflectViewNode } from '../dasep-common/src/permission-approval/reflect-tree.dto.ts'
import {
    activeHashToken,
    formatViewRef,
    splitViewHit,
} from '../dasep-desktop/src/components/chat/hash-menu.model.ts'

test('① `#` 触发识别：行首 / 空白后触发，token 必须结束在光标处', () => {
    // 刚打一个 `#`：列全部
    assert.deepEqual(activeHashToken('#', 1), { start: 0, end: 1, query: '' })
    // 行首 / 空白后都可以
    assert.deepEqual(activeHashToken('#凭证', 3), { start: 0, end: 3, query: '凭证' })
    assert.deepEqual(activeHashToken('看下 #凭证', 6), { start: 3, end: 6, query: '凭证' })
    assert.deepEqual(activeHashToken('第一行\n#总账', 7), { start: 4, end: 7, query: '总账' })
    // 光标停在 `#` 正后面 ⇒ query 为空（列全部），这是正常态
    assert.deepEqual(activeHashToken('#凭证', 1), { start: 0, end: 1, query: '' })

    // 光标滑出 token（后面还有内容、且不构成新 token）⇒ 不弹
    assert.equal(activeHashToken('#凭证 还有字', 7), null)
    // 选定后写进草稿的形态（名字 + 空格）不再触发
    assert.equal(activeHashToken('#凭证管理 ', 6), null)
})

test('① `#` 不触发的情形：正文里的 `#`（C# / a#b）', () => {
    assert.equal(activeHashToken('C#', 2), null, '`C#` 这种不该弹层')
    assert.equal(activeHashToken('a#b', 3), null, '前面不是空白/行首 ⇒ 不触发')
    assert.equal(activeHashToken('看下a#b', 5), null)
})

test('② markdown 标题放过去：`##` / `### 小节` 不弹', () => {
    assert.equal(activeHashToken('##', 2), null)
    assert.equal(activeHashToken('###', 3), null)
    assert.equal(activeHashToken('## 二级标题', 5), null)
    assert.equal(activeHashToken('### 小节', 3), null)
    // 但单独一个 `#` 起手的正常检索仍要触发
    assert.deepEqual(activeHashToken('#凭', 2), { start: 0, end: 2, query: '凭' })
})

test('③ 引用文本：普通名原样，含空白用 `#"…"` 引号形式', () => {
    assert.equal(formatViewRef('凭证管理'), '#凭证管理')
    assert.equal(formatViewRef('科目余额表'), '#科目余额表')
    assert.equal(formatViewRef('科目 余额表'), '#"科目 余额表"')
})

test('③ 结果行展示：主名 = 表单，尾注 = 「模块 · 系统」；无模块层只给系统', () => {
    const yonyou: ReflectSystemNode = {
        connectorId: 'yonyou-prod',
        systemCode: 'yonyou',
        systemName: '用友 ERP',
        instanceName: '用友 ERP（生产）',
        modules: [],
    }
    const feishu: ReflectSystemNode = {
        connectorId: 'feishu-prod',
        systemCode: 'feishu',
        systemName: '飞书',
        instanceName: '飞书（生产）',
        modules: [],
    }
    const voucher: ReflectViewNode = {
        viewId: 'openapi:yonyou-gl-1_vouchers',
        title: '凭证管理',
        kind: 'form',
        capabilities: ['list', 'get'],
    }

    // 有模块层：表单 + 「模块 · 系统」
    assert.deepEqual(
        splitViewHit({ system: yonyou, module: { moduleId: 'yonyou-gl', name: '总账', views: [voucher] }, view: voucher }),
        { name: '凭证管理', path: '总账 · 用友 ERP（生产）' },
    )
    // 无模块层：不留空占位，只写系统
    assert.deepEqual(splitViewHit({ system: feishu, view: voucher }), {
        name: '凭证管理',
        path: '飞书（生产）',
    })
})
