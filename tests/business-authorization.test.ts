/**
 * P1-3 授权覆盖：`config/business-approval.json#authorization` 只做「收窄」。
 *
 * 优先级（命中即停）：`tools.<toolId>` > `capabilities.<capability>` >
 * `systems.<id>.defaultEffect` > `authorization.defaultEffect`，都没写 = `allow`
 * （= 本地「登记即授权」的现状，行为不变）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  assetEffectOf,
  configureRoots,
  evalAssets,
  normalizeBusinessAuthorization,
  resetBusinessApprovalConfigCache,
  resolveAssetEffect,
  toolAllowed,
} from '../dasep-common/dist/index.js'

test('normalize：结构不符 / 空段 = 不覆盖（保持 allow 现状）', () => {
  assert.equal(normalizeBusinessAuthorization(undefined), undefined)
  assert.equal(normalizeBusinessAuthorization(null), undefined)
  assert.equal(normalizeBusinessAuthorization('deny'), undefined)
  assert.equal(normalizeBusinessAuthorization({}), undefined)
  // 全局 allow + 没有任何 systems ⇒ 等于没配
  assert.equal(normalizeBusinessAuthorization({ defaultEffect: 'allow', systems: {} }), undefined)
})

test('normalize：不认识的效果 / 能力键直接丢，不猜', () => {
  const config = normalizeBusinessAuthorization({
    defaultEffect: 'deny',
    systems: {
      'sys-1': {
        capabilities: { delete: 'deny', update: 'nope', list: 'allow' },
        tools: { t_delete: 'deny', t_bad: 123, '': 'deny' },
        defaultEffect: 'maybe',
      },
      '': { capabilities: { delete: 'deny' } },
    },
  })
  assert.ok(config !== undefined)
  assert.equal(config?.defaultEffect, 'deny')
  assert.deepEqual(Object.keys(config?.systems ?? {}), ['sys-1'])
  assert.deepEqual(config?.systems['sys-1']?.capabilities, { delete: 'deny', list: 'allow' })
  assert.deepEqual(config?.systems['sys-1']?.tools, { t_delete: 'deny' })
  // 非法 defaultEffect 不写入（回落上一层）
  assert.equal(config?.systems['sys-1']?.defaultEffect, undefined)
})

test('resolve：tools > capabilities > 系统默认 > 全局默认', () => {
  const config = normalizeBusinessAuthorization({
    defaultEffect: 'deny',
    systems: {
      'sys-1': {
        defaultEffect: 'allow',
        capabilities: { delete: 'deny', update: 'allow' },
        tools: { 't-del': 'allow' },
      },
    },
    // 另一个系统什么都没写 ⇒ 全局 deny
  })
  // 1 tools 命中，压过 capabilities/系统默认
  assert.equal(resolveAssetEffect(config, { systemId: 'sys-1', toolId: 't-del', capability: 'delete' }), 'allow')
  // 2 capabilities 命中
  assert.equal(resolveAssetEffect(config, { systemId: 'sys-1', toolId: 't-x', capability: 'delete' }), 'deny')
  assert.equal(resolveAssetEffect(config, { systemId: 'sys-1', toolId: 't-x', capability: 'update' }), 'allow')
  // 3 系统默认（capability 未命中）
  assert.equal(resolveAssetEffect(config, { systemId: 'sys-1', toolId: 't-x', capability: 'list' }), 'allow')
  assert.equal(resolveAssetEffect(config, { systemId: 'sys-1', toolId: 't-x' }), 'allow')
  // 4 全局
  assert.equal(resolveAssetEffect(config, { systemId: 'sys-2', toolId: 't-x', capability: 'delete' }), 'deny')
  // 没配 = allow
  assert.equal(resolveAssetEffect(undefined, { systemId: 'sys-1', toolId: 't-x', capability: 'delete' }), 'allow')
})

test('deny 条目在求值里压过 allow（同一 assetId 两条时不可用）', () => {
  const evaled = evalAssets([
    { assetId: 't-del', kind: 'operation', name: 't-del', effect: 'allow' },
    { assetId: 't-del', kind: 'operation', name: 't-del', effect: 'deny' },
    { assetId: 't-list', kind: 'operation', name: 't-list', effect: 'allow' },
  ])
  assert.equal(toolAllowed(evaled, 't-del'), false)
  assert.equal(toolAllowed(evaled, 't-list'), true)
  assert.equal(toolAllowed(evaled, 't-never'), false)
})

test('assetEffectOf：读当前配置文件（手改即生效）', () => {
  const root = mkdtempSync(join(tmpdir(), 'dasep-authz-'))
  const cfgDir = join(root, 'config')
  mkdirSync(cfgDir, { recursive: true })
  const file = join(cfgDir, 'business-approval.json')
  try {
    const templatePath = fileURLToPath(new URL('../config/business-approval.json', import.meta.url))
    const base = JSON.parse(readFileSync(templatePath, 'utf8')) as {
      authorization: { defaultEffect: string; systems: Record<string, unknown> }
    }
    base.authorization = {
      defaultEffect: 'allow',
      systems: { 'sys-1': { capabilities: { delete: 'deny' } } },
    }
    writeFileSync(file, JSON.stringify(base), 'utf8')
    configureRoots({ dataRoot: root })
    resetBusinessApprovalConfigCache()
    try {
      assert.equal(assetEffectOf({ systemId: 'sys-1', toolId: 'any-delete', capability: 'delete' }), 'deny')
      assert.equal(assetEffectOf({ systemId: 'sys-1', toolId: 'any-update', capability: 'update' }), 'allow')
      assert.equal(assetEffectOf({ systemId: 'sys-2', toolId: 'any-delete', capability: 'delete' }), 'allow')
    } finally {
      configureRoots({ dataRoot: null })
      resetBusinessApprovalConfigCache()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('模板里 authorization 是 allow 全开（默认不改变现状）', () => {
  const templatePath = fileURLToPath(new URL('../config/business-approval.json', import.meta.url))
  const parsed = JSON.parse(readFileSync(templatePath, 'utf8')) as {
    authorization?: { defaultEffect?: string; systems?: Record<string, unknown> }
  }
  assert.ok(parsed.authorization !== undefined, '模板应带 authorization 段（让人看得见可配）')
  assert.equal(parsed.authorization?.defaultEffect, 'allow')
  assert.deepEqual(parsed.authorization?.systems, {})
})
