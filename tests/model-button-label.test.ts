/**
 * 模型工具条关闭态文案（2026-11-06 真机反馈守护）。
 *
 * 现象：打开一个用 intern-s1 的历史会话，输入框旁仍显示上一个会话的
 * GLM-4.7-Flash；点一下「选择模型」下拉，目录加载完才变成 intern-s1。
 * 根因是兜底显示名是组件挂载时的 useState 快照，切换会话后不跟着 current 走。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  modelButtonLabel,
  type ModelButtonLabelInput,
} from '../dasep-component/src/chat-view/components/chat/modelButtonLabel.ts'

const INTERN = { provider: 'custom', model: 'intern-s1' } as const
const GLM = { provider: 'custom', model: 'GLM-4.7-Flash' } as const

function label(over: Partial<ModelButtonLabelInput> = {}): string {
  return modelButtonLabel({
    current: INTERN,
    catalogName: null,
    remembered: null,
    status: 'idle',
    ...over,
  })
}

describe('1. 目录已加载时优先用正式显示名', () => {
  it('目录名覆盖兜底名与模型 id', () => {
    assert.equal(
      label({ catalogName: 'intern-s1（自定义）', remembered: 'GLM-4.7-Flash' }),
      'intern-s1（自定义）',
    )
  })

  it('空白目录名不当成有效值', () => {
    assert.equal(label({ catalogName: '   ', remembered: 'intern-s1' }), 'intern-s1')
  })
})

describe('2. 会话切换：旧显示名绝不能串到新模型上', () => {
  it('remembered 与 current 不匹配 → 调用方传 null，显示当前模型 id', () => {
    // modelStore#getModelLabel 已按 provider/model 校验：缓存里存的是 GLM 三元组，
    // 换到 intern-s1 后返回 null，这里模拟那个返回值。
    assert.equal(label({ current: INTERN, remembered: null }), 'intern-s1')
  })

  it('回归：打开会话 → 点开下拉，文案前后都应该是 intern-s1（不再需要「点一下」）', () => {
    // 切换前：current=GLM，缓存名=GLM，目录未加载 → 显示 GLM-4.7-Flash
    const before = label({ current: GLM, remembered: 'GLM-4.7-Flash' })
    assert.equal(before, 'GLM-4.7-Flash')
    // 切换后：读会话库回显 current=intern-s1；缓存名校验不通过 → null
    const afterOpen = label({ current: INTERN, remembered: null })
    assert.equal(afterOpen, 'intern-s1')
    // 再点开下拉、目录加载完 → 仍是 intern-s1（不应发生跳变）
    const afterCatalog = label({ current: INTERN, catalogName: 'intern-s1', remembered: null })
    assert.equal(afterCatalog, 'intern-s1')
    assert.equal(afterOpen, afterCatalog)
  })

  it('记住的显示名与当前匹配时仍可用（冷启动友好名）', () => {
    assert.equal(label({ current: GLM, remembered: 'GLM-4.7-Flash' }), 'GLM-4.7-Flash')
  })

  it('不再拼 provider/model（避免 intern-s1/intern-s1）', () => {
    assert.equal(label({ current: INTERN }), 'intern-s1')
    assert.ok(!label({ current: INTERN }).includes('/'))
  })
})

describe('3. 无指针时的占位', () => {
  it('目录加载中 → 读取中…', () => {
    assert.equal(label({ current: null, status: 'loading' }), '读取中…')
  })

  it('其余状态 → 选择模型', () => {
    for (const status of ['idle', 'ready', 'error'] as const) {
      assert.equal(label({ current: null, status }), '选择模型')
    }
  })

  it('current.model 为空串时不显示空标签，回落占位', () => {
    assert.equal(label({ current: { provider: 'custom', model: '   ' }, status: 'ready' }), '选择模型')
  })
})
