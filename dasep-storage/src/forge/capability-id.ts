/**
 * **能力 id 的唯一真源**：`<system>.<resource>.<kind>`。
 *
 * 放在 storage 而不是 backend：**backend 编译 op、desktop 审批闸门、表单能力**三处都要用，
 * 各写一份必然再次漂开（这正是本次要根治的问题）。
 *
 * ## 为什么需要它
 *
 * 同一个 op 以前有三套互不相认的 id：
 * | 场景 | id 形状 |
 * |---|---|
 * | 契约元数据 `x-mcp-tool-name` | 规则生成、全局唯一，但和下面两套不同 |
 * | 部署后的物理工具名 | `openapi_oas-sys-mwin3zks-27t_company_delete`（超长、带 `oas-` 前缀） |
 * | 表单能力（按钮亮不亮 / 审批资产） | `<viewId>_<capability>` |
 *
 * 审批闸门（`toApprovalSubject`）只认 `skill` 或 `${connectorId}.${action}`，
 * 于是 `openapi_oas-..._company_delete` 这种物理名**永远匹配不上** → 一律判「不审」。
 *
 * ## 口径
 *
 * - `system`：业务系统 id（`sys-mwin3zks-27t`），**不是**连接器实例名（`oas-sys-...`）：
 *   实例名随部署变，系统 id 才是用户实体；
 * - `resource`：契约派生的资源 id（`Company` / `yonyou-gl-1_vouchers`），同系统内唯一；
 * - `kind`：`list` / `get` / `create` / `update` / `delete` / `export` / `import`。
 *
 * 三段各自只允许 `[A-Za-z0-9_-]`，用 `.` 连接 ⇒ `parseCapabilityId` 可无歧义反解
 * （末段是 kind，首段是 system，中间整段是 resource）。
 */

import { defaultRiskOfCapability } from '@dasep-ai/common'

export const CAPABILITY_KIND_SET: ReadonlySet<string> = new Set([
  'list',
  'get',
  'create',
  'update',
  'delete',
  'export',
  'import',
])

/** 编译 / 部署会产出工具的能力（`export` / `import` 本期不落工具，但 id 规则一致）。 */export const OP_CAPABILITY_KINDS: readonly CapabilityKind[] = ['list', 'get', 'create', 'update', 'delete'] as const

/** `CapabilityKind` 与 common 同形（storage 不依赖 common 的类型包，避免循环）。 */
export type CapabilityKind = 'list' | 'get' | 'create' | 'update' | 'delete' | 'export' | 'import'

/** 单段净化：只留 `[A-Za-z0-9_-]`，其余转 `_`；空串给 `_`（保证能反解出三段）。 */
function segment(input: string): string {
  const v = String(input)
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '')
  return v === '' ? '_' : v
}

/** 生成能力 id：`<system>.<resource>.<kind>`。 */
export function capabilityIdOf(systemId: string, resourceId: string, kind: CapabilityKind): string {
  return `${segment(systemId)}.${segment(resourceId)}.${kind}`
}

export interface ParsedCapabilityId {
  systemId: string
  resourceId: string
  kind: CapabilityKind
}

/** 反解能力 id。**格式不合返回 null，不猜**（宁可报"不认识"，也不错认成别的资源）。 */
export function parseCapabilityId(id: string): ParsedCapabilityId | null {
  if (typeof id !== 'string' || id === '') return null
  const parts = id.split('.')
  if (parts.length < 3) return null
  const kind = parts[parts.length - 1] as CapabilityKind
  if (!CAPABILITY_KIND_SET.has(kind)) return null
  const systemId = parts[0]
  const resourceId = parts.slice(1, -1).join('.')
  if (systemId === '' || resourceId === '') return null
  return { systemId, resourceId, kind }
}

/**
 * **老清单补算**：本次改动之前落盘的部署清单没有 `capabilityId`，
 * 但物理工具名就是 `${sanitizeId(resourceId)}_${kind}`（见 backend `compileOps`），
 * 所以从名字尾部剥掉 `_<kind>` 就能拿回资源段。名字被去重加过 `_` 后缀时照样能剥。
 *
 * 拿不到（kind 不在名字尾部）→ 返回 null，由调用方决定（**不臆造**）。
 */
export function capabilityIdFromToolName(systemId: string, toolName: string): string | null {
  if (typeof toolName !== 'string' || toolName === '') return null
  // 去重时会在尾部补 `_`（`Company_list_`），先剥掉再认后缀
  const name = toolName.replace(/_+$/, '')
  for (const kind of OP_CAPABILITY_KINDS) {
    const suffix = `_${kind}`
    if (name.endsWith(suffix)) {
      const resource = name.slice(0, -suffix.length).replace(/_{2,}/g, '_')
      if (resource === '') return null
      return capabilityIdOf(systemId, resource, kind)
    }
  }
  return null
}

/**
 * 能力 → 审批动作语义（common `OperationVerb`）。
 *
 * 按 common 口径（§6.9.2 ①）：读动作只有一个 `query`（`list`、`get` 都是它）。
 * 用字符串字面量返回，调用方按 common 的 `OperationVerb` 收。
 */
export function operationVerbOf(kind: CapabilityKind): 'query' | 'create' | 'update' | 'delete' | 'export' {
  switch (kind) {
    case 'list':
    case 'get':
      return 'query'
    case 'create':
    case 'update':
    case 'delete':
      return kind
    default:
      return 'export'
  }
}

/**
 * 能力 → **兜底**风险等级。契约里有 `x-risk-level` 时一律以契约为准
 * （`x-risk-reasons` 也要带出来供人工复核）。
 *
 * ⚠️ 现在只是 `@dasep-ai/common#defaultRiskOf(kind)` 的**兼容别名**：
 * 兜底口径由 common 的 `risk-level.ts` 单一维护，别在这里再写一张表（会漂）。
 * 真正带契约 / 配置的解析请用 `resolveOperationRisk`。
 */
export function defaultRiskOf(kind: CapabilityKind): 'low' | 'medium' | 'high' {
  return defaultRiskOfCapability(kind)
}
