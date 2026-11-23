/**
 * **两套 id 的换算**：能力 id（按钮 / 档位键）↔ 物理工具名（判定目录 / 闸门）。
 *
 * ## 守的是什么（真 bug 的回归）
 *
 * 页面按钮的 `toolId` 是**能力 id**（`sys-a.orders.delete`），而审批闸门的 `subject.toolId`
 * 是**物理工具名**（`openapi_oas-sys-a_orders_delete_delete`）。`decideApproval` 的 L4 规则
 * 靠目录反查 `verb` / `risk` —— 目录里只有物理名字，所以拿能力 id 直接判会：
 *
 * 1. 查不到 ⇒ 所有 verb 规则落空 ⇒ `defaultAction='pass'` ⇒ 页面显示**放行**（实际调用却建单）；
 * 2. 档位规则按能力 id 写进 `match.asset.id` ⇒ 与物理名永远不匹配 ⇒ **设了也不生效**。
 *
 * 本测试用"部署清单 + 目录 state"把这条链钉死：
 * 未设档位 → 写类照默认建单；设 `pass` → 放行；设 `block` → 拒绝；两套 id 都能算对。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  configureRoots,
  getDataRoot,
  resetApprovalOverridesCache,
  resetBusinessApprovalConfigCache,
  saveApprovalOverrides,
} from '@dasep-ai/common'
import { writeDeployment } from '@dasep-ai/storage'
// @ts-expect-error —— dasep-core 的部署形态在测试里固定为本地（不设 DASEP_DEPLOY_MODE）
import { effectiveActionOfTool, engineToolIdOf, resolveEffectivePolicy } from '../src/business-approval-data.ts'
import { setBusinessCatalogState, businessCatalogState } from '../src/data/business-catalog.ts'
import type { BusinessCatalogState } from '../src/data/business-catalog.ts'

delete process.env.DASEP_DEPLOY_MODE

const dirs: string[] = []
after(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响结论 */
    }
  }
  resetApprovalOverridesCache()
  resetBusinessApprovalConfigCache()
})

const CAP = 'sys-a.orders.delete'
const ENGINE = 'openapi_oas-sys-a_orders_delete_delete'

/** 一个只含"订单删除"的最小目录（工具名 = 物理名，能力 id 在部署清单里）。 */
function installCatalog(): void {
  const state: BusinessCatalogState = {
    revision: 'test-rev',
    connectors: [],
    views: [],
    assets: [],
    operations: [
      {
        toolId: ENGINE,
        connectorId: 'sys-a',
        action: 'orders.delete',
        capability: 'delete',
        displayName: '删除订单',
        description: '订单 · 删除',
        business: { type: 'orders', entity: '订单', idParam: 'id' },
        verb: 'delete',
        writeLike: true,
        risk: 'high',
        defaultDataScope: { kind: 'dept', includeSubtree: false },
        upstreamScopeSupport: 'unknown',
      },
    ],
    specs: [],
  }
  setBusinessCatalogState(state)
}

/** 临时数据根 + 一份部署清单（能力 id ↔ 物理名）。 */
function withRoot(fn: () => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-idmap-'))
  dirs.push(dir)
  const prev = getDataRoot()
  configureRoots({ dataRoot: dir })
  resetApprovalOverridesCache()
  resetBusinessApprovalConfigCache()
  writeDeployment({
    serverName: 'oas-sys-a',
    systemId: 'sys-a',
    baseUrl: 'http://127.0.0.1:1',
    credRef: '',
    ops: [
      {
        name: ENGINE,
        path: '/api/orders/delete',
        method: 'DELETE',
        op: { kind: 'delete', path: '/api/orders/delete', method: 'DELETE' } as never,
        parameters: {},
        capabilityId: CAP,
      } as never,
    ],
  })
  try {
    installCatalog()
    fn()
  } finally {
    configureRoots({ dataRoot: prev })
    resetApprovalOverridesCache()
    resetBusinessApprovalConfigCache()
    setBusinessCatalogState({ revision: '', connectors: [], views: [], assets: [], operations: [], specs: [] })
  }
}

test('能力 id 能换算成物理工具名；查不到时返回 undefined（不瞎猜）', () => {
  withRoot(() => {
    assert.equal(engineToolIdOf(CAP), ENGINE)
    assert.equal(engineToolIdOf('sys-a.orders.update'), undefined)
    assert.equal(engineToolIdOf(''), undefined)
    assert.equal(businessCatalogState().operations[0]!.toolId, ENGINE)
  })
})

test('没设档位：写类照默认「强制审核」（不再误报放行）', () => {
  withRoot(() => {
    assert.equal(effectiveActionOfTool(CAP), 'approve', '按能力 id 也要算出建单')
    assert.equal(effectiveActionOfTool(ENGINE), 'approve', '按物理名同样建单')
    const policy = resolveEffectivePolicy(undefined)
    assert.ok(policy !== undefined)
    assert.ok(
      policy!.rules.every((r) => !r.ruleId.startsWith('local-override:')),
      '没设档位时不应有 override 规则',
    )
  })
})

test('设「不审核」：按能力 id 存的档位，用物理名也真的放行', () => {
  withRoot(() => {
    saveApprovalOverrides('sys-a', { [CAP]: 'pass' })
    resetApprovalOverridesCache()
    assert.equal(effectiveActionOfTool(CAP), 'pass')
    const policy = resolveEffectivePolicy(undefined)!
    // 规则里的 asset id 必须是**物理名**（否则闸门永远命不中）
    const overrideRule = policy.rules.find((r) => r.ruleId.startsWith('local-override:'))!
    assert.ok(overrideRule !== undefined, '档位应编译成一条前置规则')
    assert.equal(overrideRule.match.asset?.id, ENGINE, '档位规则必须落到物理工具名上')
    assert.equal(overrideRule.action, 'pass')
  })
})

test('设「直接拒绝」：算出来是 block，且优先级压过默认的 approve', () => {
  withRoot(() => {
    saveApprovalOverrides('sys-a', { [CAP]: 'block' })
    resetApprovalOverridesCache()
    assert.equal(effectiveActionOfTool(CAP), 'block')
    const policy = resolveEffectivePolicy(undefined)!
    assert.equal(policy.rules[0]!.ruleId, `local-override:${ENGINE}`, '档位规则排在最前')
    assert.equal(policy.rules[0]!.action, 'block')
  })
})

test('工具不在目录里：回「未知」而不是「放行」', () => {
  withRoot(() => {
    assert.equal(effectiveActionOfTool('sys-a.orders.unknown'), 'unknown')
  })
})
