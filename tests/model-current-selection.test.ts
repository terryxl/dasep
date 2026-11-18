/**
 * 模型按钮「进会话就要显示模型」回归（2026-11-18 用户实报）。
 *
 * 现象：进某些任务对话，输入框右下按钮长期显示「选择模型」；点一下弹层目录加载完
 * 才出现模型名。根因是这些会话没有显式选过模型（session_meta.model 为空），本地
 * 指针被清空、目录又只在弹层打开时加载。兜底应取会话上一轮实际使用的模型。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { currentVisibleSelection } from '../dasep-component/src/chat-view/components/chat/catalogView.ts'

const ZHIPU = { provider: 'zhipu', model: 'glm-4.7' }
const INTERN = { provider: 'intern-s1', model: 'intern-s1' }
const ROWS = [
  { provider: 'zhipu', model: { id: 'glm-4.7' } },
  { provider: 'intern-s1', model: { id: 'intern-s1' } },
]

describe('currentVisibleSelection', () => {
  it('目录未加载 + 本地指针为空 → 用会话上一轮实际模型（不再退化成「选择模型」）', () => {
    assert.deepEqual(
      currentVisibleSelection({ picked: null, fallback: ZHIPU, rows: [], catalogDefault: INTERN }),
      ZHIPU,
    )
  })

  it('本地指针优先于会话模型', () => {
    assert.deepEqual(
      currentVisibleSelection({ picked: INTERN, fallback: ZHIPU, rows: ROWS, catalogDefault: ZHIPU }),
      INTERN,
    )
  })

  it('目录加载后校验会话模型：不在可见列表就不显示', () => {
    assert.equal(
      currentVisibleSelection({
        picked: null,
        fallback: { provider: 'dead', model: 'old-model' },
        rows: ROWS,
        catalogDefault: ZHIPU,
      }),
      ZHIPU,
    )
  })

  it('三者都不可见 → null（按钮回落占位，不编造模型）', () => {
    assert.equal(
      currentVisibleSelection({ picked: null, fallback: null, rows: ROWS, catalogDefault: null }),
      null,
    )
  })

  it('rows 为空且无任何指针 → null，等目录回来', () => {
    assert.equal(
      currentVisibleSelection({ picked: null, fallback: null, rows: [], catalogDefault: INTERN }),
      null,
    )
  })
})
