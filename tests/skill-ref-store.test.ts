/**
 * 会话级「粘性技能激活」测试（`dasep-common/src/types/skill-ref-store.ts`）。
 *
 * 守的口径（用户 2026-11-18 选定 B 方案）：
 *   显式启用一次 → 本会话内保持；普通消息（「继续」「再录一遍」）不得把它清掉；
 *   只有显式关闭 / 会话删除才退场。旧「每轮 reset」正是 16:20 那次
 *   `openapi_build_spec` 被准入拒绝的根因。
 *
 * 文本 → 技能 id 的解析属于宿主（`dasep-skill-pack-index#parseSkillRefFromText`），
 * 这里用同形状的最小实现替身，只验 store 的判定语义。
 *
 * 跑法：`node --test tests/skill-ref-store.test.ts`
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applySkillRefTurn,
  forgetSessionSkillRefs,
  getSessionSkillRefs,
  isSkillCancelText,
} from '../dasep-common/src/types/skill-ref-store.ts'

const sid = 'session-sticky-test'

/** 文本首段 `/<skill-id>` → id（宿主真实解析器的替身）。 */
const resolve = (text: string): string | undefined => {
  const t = text.trim()
  if (!t.startsWith('/')) return undefined
  const id = t.slice(1).split(/\s+/)[0] ?? ''
  return id === '' ? undefined : id
}

const turn = (text: string, extra: { clear?: boolean; skillId?: string } = {}, target = sid) =>
  applySkillRefTurn(target, { text, clear: extra.clear, skillId: extra.skillId, resolveFromText: resolve })

test('启用一次后，普通消息不清空（旧的每轮 reset 不再发生）', () => {
  forgetSessionSkillRefs(sid)
  turn('/openapi-forge http://localhost:3000 录制')
  assert.deepEqual([...getSessionSkillRefs(sid)], ['openapi-forge'])

  // 用户点「继续」/ 说一句平常话 —— 没有任何 `/` 引用
  turn('继续')
  assert.deepEqual([...getSessionSkillRefs(sid)], ['openapi-forge'], '普通消息必须保持激活')

  turn('')
  assert.deepEqual([...getSessionSkillRefs(sid)], ['openapi-forge'], '空文本（按钮触发）也必须保持')
})

test('多个技能并存：追加不清别人', () => {
  forgetSessionSkillRefs(sid)
  turn('/openapi-forge 录制')
  turn('/doc-summary 总结这篇')
  assert.deepEqual([...getSessionSkillRefs(sid)].sort(), ['doc-summary', 'openapi-forge'])
})

test('显式关闭命令清空，且不会被同一轮重新登记', () => {
  for (const text of ['/关闭技能', '/退出技能', '/关闭所有技能', '/skill-off', '/close-skill']) {
    forgetSessionSkillRefs(sid)
    turn('/openapi-forge 录制')
    const r = turn(text)
    assert.equal(r.cancel, true, `${text} 必须识别为关闭`)
    assert.equal(r.skillId, null, `${text} 不应再登记技能`)
    assert.deepEqual([...getSessionSkillRefs(sid)], [], `${text} 之后激活集必须为空`)
  }
})

test('clear:true 等价于关闭命令（供前端按钮走同一通道）', () => {
  forgetSessionSkillRefs(sid)
  turn('/openapi-forge 录制')
  turn('', { clear: true })
  assert.deepEqual([...getSessionSkillRefs(sid)], [])
})

test('显式 skillId（前端已算好）也照常登记', () => {
  forgetSessionSkillRefs(sid)
  turn('随便一句', { skillId: 'openapi-forge' })
  assert.deepEqual([...getSessionSkillRefs(sid)], ['openapi-forge'])
})

test('会话删除 / 不同会话互不影响', () => {
  forgetSessionSkillRefs(sid)
  turn('/openapi-forge 录制')
  turn('继续', {}, 'session-other')
  assert.deepEqual([...getSessionSkillRefs('session-other')], [], '别的会话不该被点亮')
  forgetSessionSkillRefs(sid)
  assert.deepEqual([...getSessionSkillRefs(sid)], [])
})

test('isSkillCancelText：只认整条命令，不做包含匹配', () => {
  assert.equal(isSkillCancelText('/关闭技能'), true)
  assert.equal(isSkillCancelText('  /skill-off  '), true)
  assert.equal(isSkillCancelText('帮我 /关闭技能 一下'), false, '句中出现不算命令')
  assert.equal(isSkillCancelText('/openapi-forge'), false)
})
