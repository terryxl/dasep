/**
 * 技能工具并集注册表（2026-11-26）
 *
 * 背景：技能声明的工具必须「请求时动态注入、不落库、不进工具下拉」。写库前的剔除要用到
 * 壳侧技能包的工具并集，壳桩通过 `registerSkillOwnedTools`（globalThis + Symbol.for）注册。
 *
 * 事故防回归：首版是往装配 ctx 写属性 `ctx.dasepEmployeeSkillOwnedTools = fn`，
 * ctx 不可写 → 抛 `cannot set property ... without provided setter` → host 整个 apply 被打断
 * → `applyEmployeeAssembly` 没执行、蒸馏 LLM 句柄也没注册上，用户看到「当前没有可用模型」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  registerSkillOwnedTools,
  skillOwnedToolsSnapshot,
} from '../dasep-modules/dasep-employee/backend/dist/domain/skill-owned-tools.js'

const HOST = 'dasep-desktop/host/dasep-employee-assembly.ts'

test('未注册 → 空集（不剔除，历史行为）', () => {
  registerSkillOwnedTools(null)
  const got = skillOwnedToolsSnapshot()
  assert.equal(got.size, 0)
})

test('注册后能取到并集，且每次都重新解析（不缓存快照）', () => {
  let payload = new Set(['word_create'])
  registerSkillOwnedTools(() => payload)
  assert.deepEqual([...skillOwnedToolsSnapshot()], ['word_create'])
  payload = new Set(['word_create', 'pdf_split'])
  assert.deepEqual([...skillOwnedToolsSnapshot()].sort(), ['pdf_split', 'word_create'])
  registerSkillOwnedTools(null)
})

test('注册函数抛错 → 空集，不把异常抛给写库链路', () => {
  registerSkillOwnedTools(() => {
    throw new Error('skill-pack 读不到')
  })
  assert.equal(skillOwnedToolsSnapshot().size, 0)
  registerSkillOwnedTools(null)
})

test('壳桩不得往 ctx 写属性（事故根因）', () => {
  const src = readFileSync(HOST, 'utf8')
  assert.equal(/\.dasepEmployeeSkillOwnedTools\s*=/.test(src), false)
  assert.equal(/registerSkillOwnedTools\s*\(/.test(src), true)
})
