/**
 * 「页面功能按钮的能力 id」必须按 **method + path** 配对，不能按 kind 取清单第一条。
 *
 * ## 现场（2026-11-23 实报：新增显示「未知」，设了档位也不生效）
 *
 * 一个系统里有好几张表，部署清单按录制顺序排，第一条是
 * `sys-…Nextjs_original_stack_frames.create`。旧实现这样取按钮身份：
 *
 * ```ts
 * const toolId = dep.ops.find((d) => d.op.kind === kind)?.capabilityId ?? ''
 * ```
 *
 * ⇒ 每张表单的「新增」都绑到 `Nextjs_original_stack_frames.create`，而这个能力**不属于本表单**：
 *
 * 1. `effectiveActionOfTool` 换算出的物理工具名不在本表单目录里 ⇒ 生效动作 `unknown`（页面显示"未知"）；
 * 2. 用户在「新增」行选的档位键也落在这个错误能力上 ⇒ 规则永远命不中真实调用。
 *
 * 修改 ⇒ 哪个 kind 第一条都对得上（本例刚好也是 update），所以只有「新增」露馅。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deployedCapabilityIdFor } from '../src/openapi-forge/reflect-catalog.ts'

/** 真实清单形态：先有一张无关表，再是本表的三条写接口。 */
const OPS = [
  { op: { kind: 'create', method: 'POST', path: '/api/nextjs/stack-frames' }, capabilityId: 'sys-a.Nextjs_original_stack_frames.create' },
  { op: { kind: 'update', method: 'POST', path: '/api/archive/company/update' }, capabilityId: 'sys-a.company.update' },
  { op: { kind: 'create', method: 'POST', path: '/api/archive/company/add' }, capabilityId: 'sys-a.company.create' },
  { op: { kind: 'delete', method: 'POST', path: '/api/archive/company/delete/{deleteId}' }, capabilityId: 'sys-a.Company.delete' },
]

test('新增：按 path+method 命中本表的 create（不是清单第一条的 create）', () => {
  const r = deployedCapabilityIdFor(OPS, 'create', 'POST', '/api/archive/company/add')
  assert.equal(r.toolId, 'sys-a.company.create')
  assert.equal(r.matched, 'route')
})

test('修改/删除：同样按 route 命中（不再依赖清单顺序）', () => {
  assert.equal(deployedCapabilityIdFor(OPS, 'update', 'post', '/api/archive/company/update').toolId, 'sys-a.company.update')
  // 尾斜杠 / 大小写不影响配对
  assert.equal(deployedCapabilityIdFor(OPS, 'delete', 'POST', '/api/archive/company/delete/{deleteId}/').toolId, 'sys-a.Company.delete')
})

test('route 对不上（老清单改写过路径）才退回按 kind，并标记为 kind', () => {
  const r = deployedCapabilityIdFor(OPS, 'create', 'POST', '/api/archive/legacy/add')
  assert.equal(r.toolId, 'sys-a.Nextjs_original_stack_frames.create', '退回按 kind 取第一条（调用方要告警）')
  assert.equal(r.matched, 'kind', '必须让调用方知道这是退回匹配')
})

test('清单里没有这个 kind ⇒ none（按钮身份留空，页面显示未知而不是猜一个）', () => {
  const r = deployedCapabilityIdFor(OPS, 'import' as never, 'POST', '/api/import')
  assert.equal(r.toolId, '')
  assert.equal(r.matched, 'none')
})
