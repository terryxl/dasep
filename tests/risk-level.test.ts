/**
 * 风险等级解析（P1-2）：`resolveOperationRisk` 的优先级与"不瞎猜"。
 *
 * 背景（两个真源已漂开）：后端目录曾把写类一律 `high`，桌面按 `op.kind` 猜
 * （delete=high / update|create=medium / list|get=low）⇒ 同一个 toolId 在页面按钮
 * 与对话窗口显示两个风险等级。现在两边都走这个解析器：
 *
 * 1. 契约 `x-risk-level`（`read|write|danger`，也容忍 `low|medium|high`）—— 最可信；
 * 2. 配置 `defaults.<verb>.risk`；
 * 3. 内置兜底（verb 优先，其次 capability）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  configureRoots,
  contractRiskOf,
  defaultRiskOf,
  defaultRiskOfCapability,
  resetBusinessApprovalConfigCache,
  resolveOperationRisk,
  riskHintOfVerb,
  toRiskLevel,
} from '../dasep-common/dist/index.js'

test('toRiskLevel：契约三档 → 三档；五档原样；不认识就 undefined（不猜）', () => {
  assert.equal(toRiskLevel('read'), 'low')
  assert.equal(toRiskLevel('write'), 'medium')
  assert.equal(toRiskLevel('danger'), 'high')
  // 文档里写过 `normal`：容忍它，等价于 write
  assert.equal(toRiskLevel('NORMAL'), 'medium')
  assert.equal(toRiskLevel('HIGH'), 'high')
  assert.equal(toRiskLevel('critical'), undefined)
  assert.equal(toRiskLevel(''), undefined)
  assert.equal(toRiskLevel(undefined), undefined)
  assert.equal(toRiskLevel(3), undefined)
})

test('contractRiskOf：读 paths.<path>.<method>["x-risk-level"]，方法大小写不敏感', () => {
  const doc = {
    paths: {
      '/company/delete/{id}': { post: { 'x-risk-level': 'danger' } },
      '/company/getlist': { get: { 'x-risk-level': 'read' } },
      '/company/update': { post: {} },
    },
  }
  assert.equal(contractRiskOf(doc, 'POST', '/company/delete/{id}'), 'high')
  assert.equal(contractRiskOf(doc, 'get', '/company/getlist'), 'low')
  // 明明没写 = 没声明（不是 medium）
  assert.equal(contractRiskOf(doc, 'post', '/company/update'), undefined)
  // 路径 / 方法不存在 = 没声明
  assert.equal(contractRiskOf(doc, 'post', '/不存在'), undefined)
  assert.equal(contractRiskOf(doc, 'delete', '/company/delete/{id}'), undefined)
  assert.equal(contractRiskOf(null, 'post', '/x'), undefined)
})

test('resolveOperationRisk：契约 > 配置 > 内置兜底', () => {
  // 契约有声明 → 一律以契约 为准（配置说 delete=medium 也不听）
  assert.equal(resolveOperationRisk({ verb: 'delete', capability: 'delete', declared: 'read' }), 'low')
  // 契约没有 → 走配置（本机没有 ~/.dasep/config 文件 → 内置配置的 defaults）
  assert.equal(resolveOperationRisk({ verb: 'delete', capability: 'delete' }), 'high')
  assert.equal(resolveOperationRisk({ verb: 'update', capability: 'update' }), 'medium')
  // 契约给了不认识的词 → 当没声明，回落配置，绝不抛
  assert.equal(resolveOperationRisk({ verb: 'update', declared: 'weird' }), 'medium')
})

test('resolveOperationRisk：只有 capability 时按能力兜底', () => {
  assert.equal(resolveOperationRisk({ capability: 'list' }), 'low')
  assert.equal(resolveOperationRisk({ capability: 'get' }), 'low')
  assert.equal(resolveOperationRisk({ capability: 'delete' }), 'high')
  assert.equal(resolveOperationRisk({ capability: 'create' }), 'medium')
  assert.equal(resolveOperationRisk({}), 'medium')
})

test('内置兜底两张表口径一致（verb 路径与 capability 路径不能互相打脸）', () => {
  assert.equal(defaultRiskOfCapability('delete'), 'high')
  assert.equal(defaultRiskOfCapability('update'), 'medium')
  assert.equal(defaultRiskOfCapability('list'), 'low')
  assert.equal(defaultRiskOf('delete'), 'high')
  assert.equal(defaultRiskOf('query'), 'low')
  assert.equal(defaultRiskOf(undefined, 'delete'), 'high')
})

test('配置里改 defaults.<verb>.risk，契约没声明时立即生效（手改文件即生效）', () => {
  const root = mkdtempSync(join(tmpdir(), 'dasep-risk-'))
  const cfgDir = join(root, 'config')
  mkdirSync(cfgDir, { recursive: true })
  const file = join(cfgDir, 'business-approval.json')
  try {
    // 以内置模板为底（identity / approvers 齐全，归一化才不整份降级），只改 update 的风险标注
    const templatePath = fileURLToPath(new URL('../config/business-approval.json', import.meta.url))
    const base = JSON.parse(readFileSync(templatePath, 'utf8')) as {
      defaults: Record<string, { risk?: string }>
    }
    base.defaults.update = { ...base.defaults.update, risk: 'high' }
    writeFileSync(file, JSON.stringify(base), 'utf8')
    // 数据根指向临时目录 ⇒ 加载器读 `<root>/config/business-approval.json`
    configureRoots({ dataRoot: root })
    resetBusinessApprovalConfigCache()
    try {
      assert.equal(riskHintOfVerb('update'), 'high')
      assert.equal(resolveOperationRisk({ verb: 'update', capability: 'update' }), 'high')
      // 契约有声明时仍然压过配置
      assert.equal(resolveOperationRisk({ verb: 'update', declared: 'write' }), 'medium')
    } finally {
      configureRoots({ dataRoot: null })
      resetBusinessApprovalConfigCache()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
