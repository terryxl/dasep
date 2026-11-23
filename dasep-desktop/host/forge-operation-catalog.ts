/**
 * **forge 操作目录**：把已部署的连接器清单（`~/.dasep/openapi-forge/deployments/*.json`）
 * 变成审批闸门认的 `OperationDescriptor[]`。
 *
 * ## 为什么必须由这里喂给闸门
 *
 * `toApprovalSubject` 只能按「已知 connectorId 前缀」识别操作，而 forge 的物理工具名是
 * `openapi_oas-sys-mwin3zks-27t_company_delete` —— 既不等于任何 connectorId，也不带
 * `${connectorId}.` 前缀，于是**永远判「不审」**（日志里 `applyApprovalGate: … snap=非空`
 * 但 `toApprovalSubject` 返回 undefined 就是这个原因）。
 *
 * 现在目录里每个 op 都带 `toolId`（物理工具名）+ `capabilityId`（`<system>.<resource>.<kind>`），
 * 闸门按 `toolId` 反查即可；`connectorId` 用**业务系统 id**（不是实例名 `oas-…`，实例名会随部署变）。
 *
 * ## 不猜的地方
 *
 * - 清单里没有 `capabilityId` 的老条目：按物理名尾部的 `_<kind>` 补算（`capabilityIdFromToolName`）；
 *   补不出来就不给 capability，闸门那边会当成「不在目录里」处理；
 * - 风险等级走**与后端目录同一个解析器**（`@dasep-ai/common` 的 `resolveOperationRisk`）：
 *   优先用部署清单里落盘的契约 `x-risk-level`（`StoredOp.risk`，生成工具时写入），
 *   其次用本地配置 `defaults.<verb>.risk`，最后内置兜底。**不在这里另编一套 kind 表** ——
 *   否则同一个 toolId 在页面按钮与对话窗口会显示两个风险等级。
 */
import {
  capabilityIdFromToolName,
  listDeployments,
  operationVerbOf,
  parseCapabilityId,
} from '@dasep-ai/storage'
import {
  assetEffectOf,
  resolveOperationRisk,
  type AuthorizationEntry,
  type CapabilityKind,
  type OperationDescriptor,
  type OperationVerb,
} from '@dasep-ai/common'

/** 读一次目录（**每次判定都重读**：生成/删除工具之后立即生效，不需要重启）。 */
export function listForgeOperations(): OperationDescriptor[] {
  const out: OperationDescriptor[] = []
  for (const dep of listDeployments()) {
    const systemId = typeof dep.systemId === 'string' && dep.systemId !== '' ? dep.systemId : dep.serverName
    for (const op of dep.ops) {
      const capabilityId =
        typeof op.capabilityId === 'string' && op.capabilityId !== ''
          ? op.capabilityId
          : capabilityIdFromToolName(systemId, op.name) ?? ''
      const parsed = parseCapabilityId(capabilityId)
      const kind: CapabilityKind = parsed?.kind ?? (op.op.kind as CapabilityKind)
      const verb = operationVerbOf(kind) as OperationVerb
      out.push({
        toolId: op.name,
        connectorId: systemId,
        action: `${parsed?.resourceId ?? op.op.path}.${kind}`,
        capability: kind,
        displayName: `${op.description}`.slice(0, 80) || op.name,
        verb,
        // 写类默认走 L4 approve；读类不进审批单（由 policy 决定 pass）
        writeLike: verb !== 'query',
        risk: resolveOperationRisk({ verb, capability: kind, declared: op.risk }),
        defaultDataScope: { kind: 'all' },
      })
    }
  }
  return out
}

/** 按物理工具名反查（闸门最常用的一条）。 */
export function findForgeOperation(toolName: string): OperationDescriptor | undefined {
  return listForgeOperations().find((o) => o.toolId === toolName)
}

/**
 * 目录对应的**授权条目**（`assets[]`）。
 *
 * 本地形态下「已经部署到本机」就是授权本身：用户在设置页点了「生成工具」，
 * 这些 op 才存在。所以给每个 op 一条条目 —— 否则 `decideToolExecution`
 * 的 fail-closed（无条目 = 拒绝）会把 list 也一起拒掉，等于开闸即全锁。
 *
 * P1-3：效果不再恒 `allow`，由 `config/business-approval.json#authorization` 决定
 * （可按系统 / 能力 / 工具名 deny）。**后端目录调的是同一个 `assetEffectOf`**，
 * 所以页面按钮、对话窗口、MCP 出口不会各说各话。
 *
 * 云接通后这里换成读云端 `AuthorizedAssetsDto`；**判定代码不变**。
 */
export function listForgeAuthorizationEntries(): AuthorizationEntry[] {
  const out: AuthorizationEntry[] = []
  for (const op of listForgeOperations()) {
    const effect = assetEffectOf({ systemId: op.connectorId, toolId: op.toolId, capability: op.capability })
    out.push({
      assetId: op.toolId,
      kind: 'operation',
      name: op.toolId,
      installState: 'granted',
      effect,
    })
  }
  for (const connectorId of listForgeConnectorIds()) {
    // 连接器级也走同一段配置（`systems.<id>.defaultEffect`），否则"整系统关掉"只关一半
    const effect = assetEffectOf({ systemId: connectorId, toolId: `connector/${connectorId}` })
    out.push({
      assetId: `connector/${connectorId}`,
      kind: 'connector',
      name: connectorId,
      installState: 'granted',
      effect,
    })
  }
  return out
}

/** 目录里出现过的业务系统 id（连接器清单 → `connectors` 段）。 */
export function listForgeConnectorIds(): string[] {
  const ids = new Set<string>()
  for (const dep of listDeployments()) {
    ids.add(typeof dep.systemId === 'string' && dep.systemId !== '' ? dep.systemId : dep.serverName)
  }
  return [...ids]
}
