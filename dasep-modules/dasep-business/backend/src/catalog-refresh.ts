/**
 * 业务目录**热刷新**（P2-1）：提交契约 / 部署连接器之后，不必重启 DSH 就能生效。
 *
 * ## 为什么必须有这一步
 *
 * 目录 state（`businessCatalogState()`）此前只在 `index.ts#apply()` 装配时算一次。
 * 结果：用户新提交一份契约，页面（`reflectCatalog` RPC 现算）看得见新表，
 * 但**判定链**（页面按钮 / 对话窗口 / MCP）还在用启动时那份 —— 新表点了直接 `unknown_table`，
 * 等于"录完了必须重启"。这里把"算目录"抽成可重放的函数，提交/部署/移除之后立即重算。
 *
 * 重算内容与装配处完全一致（同一段逻辑只有一份）：目录 state + 审批中枢注册 + 模块审批注册。
 * **策略不是重新"手写"**：仍是 `config/business-approval.json` 编译，`revision` 随目录一起换 ——
 * 于是"新契约 ⇒ 新 operations / assets ⇒ 新 policy revision"，三件套永远同源。
 *
 * @module backend/src/catalog-refresh
 */

import { getApprovalCenter, getModuleApprovalRegistry } from '@dasep-ai/core'
import { businessApprovalPolicy } from '@dasep-ai/common'
import { buildReflectCatalog } from './openapi-forge/reflect-catalog.ts'
import { buildOperationsOf, setBusinessCatalogState } from './data/business-catalog.ts'
import { buildBusinessWriteRegistrations, registerBusinessTools, regulatedToolIds } from './approval/register.ts'
import { BUSINESS_APPROVAL_CHANNEL } from './approval/approval-channel.ts'
import { businessDispatchHandler } from './approval/dispatch.ts'
import { executeLocal } from './approval-runner.ts'
import type { BusinessSystemStore } from './openapi-forge/schema.ts'

/**
 * 重算业务目录并注入判定链。
 *
 * @param store 业务系统存储（`dasep_business_system` + 契约行）。
 * @returns 新的目录版本戳（`rev-local-<maxStamp>`；没有系统时是 `rev-local-0`）。
 */
export async function refreshBusinessCatalog(store: BusinessSystemStore): Promise<string> {
  const catalog = await buildReflectCatalog(store)
  setBusinessCatalogState({
    revision: catalog.revision,
    connectors: catalog.connectors,
    views: catalog.views,
    assets: catalog.assets,
    operations: buildOperationsOf(catalog.views, { declared: catalog.risks }),
    specs: catalog.specs,
    // 这张表背后有真实系统（系统接入里登记的行 + 已提交契约）：本地业务表的合成行
    // 绝不能承接它的写（P0 止血，见 `data/business-catalog.ts#backedByRealSystem`）。
    backedByRealSystem: catalog.connectors.length > 0,
    // 策略唯一真源 = `config/business-approval.json`；`revision` 与目录同源
    policy: businessApprovalPolicy({ revision: catalog.revision }),
  })

  // 审批中枢注册表：写类工具 + 内联策略（快照页 / 审计聚合读它）
  registerBusinessTools(getApprovalCenter())

  // 模块审批注册：toolIds 变了要重注册（register 按 moduleId 覆盖，幂等）
  const registry = getModuleApprovalRegistry()
  if (registry !== null) {
    registry.register({
      moduleId: 'dasep.business',
      approvalChannel: BUSINESS_APPROVAL_CHANNEL,
      toolIds: regulatedToolIds(),
      dispatch: businessDispatchHandler,
      executeLocal,
    })
  }
  return catalog.revision
}

/** 供日志/测试读取：当前写类注册的 toolId 列表（每次现算，反映热刷新结果）。 */
export function currentBusinessWriteToolIds(): string[] {
  return buildBusinessWriteRegistrations().map((r) => r.toolId)
}
