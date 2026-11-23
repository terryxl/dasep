/**
 * **P2-1 目录热刷新**：提交契约 / 部署连接器 / 移除连接器之后不重启也能生效。
 *
 * ## 守的是什么
 *
 * 之前的缺口：目录 state 只在 `index.ts#apply()` 装配时算一次。用户新提交契约后，
 * 页面（`reflectCatalog` RPC 现算）看得见新表，但判定链还是旧目录 —— 新表点了 `unknown_table`。
 *
 * 本文件验证 `refreshBusinessCatalog(store)`：
 * 1. 可重放（连续调两次结果一致、不重复膨胀）；
 * 2. 目录 state / 策略 `revision` **同源**（策略不是另写一份，而是同一 revision 重新编译）；
 * 3. 模块审批注册表按 moduleId **覆盖式刷新**（旧 toolIds 解绑、新 toolIds 生效）；
 * 4. 空目录也安全（没有系统 ⇒ 只剩 4 个平台表工具，不抛）。
 *
 * 用空库跑：真实"新契约"路径由 `business-flow.test.ts` + `reflect-catalog` 覆盖，
 * 这里只守刷新机制本身（机制坏了，任何新契约都白搭）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { businessApprovalPolicy, BUSINESS_TABLE_TOOL_IDS } from '@dasep-ai/common'
import { createAppDbAt } from '@dasep-ai/storage'
import {
  createModuleApprovalRegistry,
  setModuleApprovalRegistry,
  getModuleApprovalRegistry,
} from '@dasep-ai/core'
import { ensureBusinessSystemSchema, BusinessSystemStore } from '../src/openapi-forge/schema.ts'
import { refreshBusinessCatalog, currentBusinessWriteToolIds } from '../src/catalog-refresh.ts'
import { businessCatalogState } from '../src/data/business-catalog.ts'

// 本进程用本地形态（策略来自配置文件 / 内置降级），与单机版部署一致
delete process.env.DASEP_DEPLOY_MODE

function cleanup(dir: string): void {
  const nap = new Int32Array(new SharedArrayBuffer(4))
  for (let i = 0; i < 8; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      Atomics.wait(nap, 0, 0, 60)
    }
  }
}

test('热刷新：可重放、revision 同源、模块审批按 moduleId 覆盖', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-catalog-refresh-'))
  t.after(() => cleanup(dir))

  const db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureBusinessSystemSchema(db)
  const store = new BusinessSystemStore(db)

  // 装一个模块审批注册表（Host 侧实际就是这么装配的），先故意塞一条**过期**注册，
  // 验证刷新是"覆盖"而不是"追加"（否则旧 toolId 仍被认作本模块监管 / 新 toolId 不认）
  setModuleApprovalRegistry(createModuleApprovalRegistry())
  t.after(() => setModuleApprovalRegistry(null))
  const registry = getModuleApprovalRegistry()
  assert.ok(registry !== null)
  registry!.register({
    moduleId: 'dasep.business',
    approvalChannel: 'dasep.business.approval',
    toolIds: ['stale-tool-id'],
    // dispatch / executeLocal 由刷新覆盖，这里给占位（类型上是函数）
    dispatch: (async () => {
      throw new Error('占位 dispatch 不应被调用')
    }) as never,
    executeLocal: (async () => {
      throw new Error('占位 executeLocal 不应被调用')
    }) as never,
  })
  assert.equal(registry!.moduleOfTool('stale-tool-id')?.moduleId, 'dasep.business', '前置条件：旧注册已生效')

  // ── ① 首次刷新 ───────────────────────────────────────────────────────
  const revision = await refreshBusinessCatalog(store)
  assert.equal(typeof revision, 'string')
  assert.ok(revision.length > 0, 'revision 必须非空')

  const state = businessCatalogState()
  assert.equal(state.revision, revision, '目录 state 的 revision 必须就是刷新返回的 revision')
  assert.equal(state.policy.revision, revision, '策略 revision 与目录同源（同一条判定链只看一个版本戳）')
  assert.equal(
    state.policy.policyRevision,
    businessApprovalPolicy({ revision }).policyRevision,
    '策略内容版本取自配置内容哈希（本地改配置 ⇒ policyRevision 变 ⇒ 热更新可识别）',
  )

  // 空目录：没有系统 / 契约 ⇒ 没有写类 op，只剩平台表工具
  assert.equal(currentBusinessWriteToolIds().length, 0, '空目录不应凭空造出写类工具')
  const afterFirst = registry!.byModule('dasep.business')
  assert.ok(afterFirst !== undefined, '刷新后模块审批必须仍注册着')
  assert.deepEqual(
    [...afterFirst!.toolIds].sort(),
    [...BUSINESS_TABLE_TOOL_IDS].sort(),
    '写类全集 = 4 个平台表工具（空目录）',
  )
  assert.equal(registry!.moduleOfTool('stale-tool-id'), undefined, '旧 toolId 所有权必须解绑（覆盖而非追加）')
  for (const toolId of BUSINESS_TABLE_TOOL_IDS) {
    assert.equal(registry!.moduleOfTool(toolId)?.moduleId, 'dasep.business', `${toolId} 应归本模块监管`)
  }

  // ── ② 再刷一次：幂等 ─────────────────────────────────────────────────
  const revision2 = await refreshBusinessCatalog(store)
  assert.equal(revision2, revision, '同一份库重复刷新 revision 必须稳定')
  const state2 = businessCatalogState()
  assert.deepEqual(state2.operations, state.operations, '重复刷新不改变目录内容')
  assert.deepEqual(
    [...registry!.byModule('dasep.business')!.toolIds].sort(),
    [...afterFirst!.toolIds].sort(),
    '重复刷新不改变监管工具集合（register 幂等覆盖）',
  )
  assert.equal(state2.policy.policyRevision, state.policy.policyRevision, '未改配置 ⇒ policyRevision 不变')

  // ── ③ 刷新先于中枢就绪也不能炸（装配顺序容错）────────────────────────
  // `registerBusinessTools(null)` 只 warn 不抛；这里中枢未装配，刷新必须正常返回
  assert.ok(revision2.length > 0)
})
