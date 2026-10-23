/**
 * 审批「数据源」接口预留 —— 第③步（dasep-core / approval）。
 *
 * ## 定位
 *
 * 第①步（types / tool-registry / gate / channel / lifecycle / center / instance）把
 * 审批中枢骨架立起来；第②步（dasep-business backend）把业务写类工具声明注册进
 * `center.registry`（toolId 形如 `<connector>.<table>.update/.delete`）。
 * 本步（第③步）把审批判定吃的「数据源」—— ASSETS（授权条目）/ 目录（operations /
 * connectors / views）+ 审批策略（policy）+ 审批单存储（store）—— 抽象成
 * `ApprovalDataSourceProvider` 接口：
 *
 * - **本地默认实现** `createLocalApprovalDataSource(center)`：直接从审批中枢注册表
 *   聚合（assets / operations / connectors / views 合并去重，policy 取首条声明），
 *   store = center.store。当前桌面执行层就是这么聚合的（dasep-desktop/data/
 *   business-approval-data.ts 同构逻辑）。
 * - **云端接入点**：接云端时只需另写一个本接口的实现替换 `createLocalApprovalDataSource`
 *   （见接口上方注释），上层判定（gate.invoke / decideToolExecution / effect-runner）
 *   **零改动**。
 *
 * ⚠️ 未就绪（center 未装配 / 云端未拉到）一律返回 `null` —— 调用方 fail-closed，
 * 不静默放行。
 */
import type {
  ApprovalPolicyDto,
  AuthorizationEntry,
  ConnectorDescriptor,
  IApprovalTaskStore,
  OperationDescriptor,
  ViewDescriptor,
} from '@dasep-ai/common'
import type { ApprovalCenter } from './center.ts'

/**
 * 判定数据 —— 上层判定（decideApproval / decideToolExecution）一次要吃的整包。
 *
 * assets / connectors / views / operations 四表 + policy 同源下发（云端两个端点
 * 共用同一 revision，见 dasep-common/permission-approval/approval-policy.dto.ts 文件头）。
 */
export interface ApprovalDecisionData {
  /** 当前用户授权条目（按 assetId 寻址；deny 优先、mandatory 下层不可解）。 */
  readonly assets: readonly AuthorizationEntry[]
  /** 连接器目录（资产维度；展示 / 分组用，不做物理 join）。 */
  readonly connectors: readonly ConnectorDescriptor[]
  /** 表单目录（可达性纯由 bindings 派生，表单不落授权）。 */
  readonly views: readonly ViewDescriptor[]
  /** 操作目录（= 可授权动作，逐 toolId 判定；最小粒度主战场）。 */
  readonly operations: readonly OperationDescriptor[]
  /** 审批策略（规则集 + 默认动作；云端已按「更严者胜」收敛，本地只短路匹配）。 */
  readonly policy: ApprovalPolicyDto
  /**
   * 数据版本（= policy.revision）。
   * ★ 授权与策略同版：云端 ASSETS 与审批策略共用同一 revision（§6.0），
   * 否则权限热更新会因两个版本号各自漂移而静默失效（见
   * dasep-common/permission-approval/permission-scope.types.ts 的 RevisionStamp）。
   */
  readonly revision: string
}

/**
 * 审批数据源接口 —— **云端接入点**。
 *
 * 接云端时只需实现本接口、替换 `createLocalApprovalDataSource`，上层判定零改动：
 *
 * - `fetchDecisionData()` 改为：`GET PATH_AUTHORIZED_ASSETS`
 *   （dasep-common/constants/api-paths.ts）拿授权清单（assets），与
 *   `GET /api/v1/approval/policy`（端点约定见
 *   dasep-common/permission-approval/approval-policy.dto.ts 文件头）拿
 *   `ApprovalPolicyDto`；fetch 后合并 —— assets 从授权 DTO 摘出、policy 直用、
 *   revision 取 policy.revision（两端点同版）。目录（operations / connectors /
 *   views）随授权端点或独立目录端点下发。**任何一步未就绪 / 失败 → 返回 null**（fail-closed）。
 * - `approvalStore()` 改为：云端审批 API 客户端（建单 / 裁决 / 查询），方法形状与
 *   `IApprovalTaskStore`（insert / listBySession / listPending / get / findLive /
 *   updateStatus / markConsumed）一一对应；本地 sqlite 实现整条废弃。
 *
 * 先例：dasep-common/permission-approval/authorization.types.ts 的 `DasepAuthorizationSdk`
 * （契约在 dasep-common，实现由管控面链路提供，基于 DasepHttpClient + MAC 签名）——
 * 本接口同套路：契约在此，本地默认实现先 mock，云端换实现。
 */
export interface ApprovalDataSourceProvider {
  /**
   * 拉取当前用户的判定数据（assets / 目录 / policy 整包）。
   * 未就绪返回 `null` —— 调用方 fail-closed（拒绝放行，不猜）。
   */
  fetchDecisionData(): ApprovalDecisionData | null
  /**
   * 审批单存储（建单 / 裁决 / 查询）；未就绪返回 `null`。
   * 本地 = center.store（sqlite）；云端 = 云端审批 API 客户端，方法形状同
   * `IApprovalTaskStore`。
   */
  approvalStore(): IApprovalTaskStore | null
}

/**
 * 本地默认实现 —— 从审批中枢注册表聚合（第②步业务声明注册进来后即可用）。
 *
 * 聚合规则：
 * - `center` 为 null（中枢未装配）→ provider 两个方法都返回 null（fail-closed）；
 * - 否则遍历 `center.registry.snapshot()` 的每条注册声明：
 *   - assets / operations / connectors / views **合并去重**（按
 *     assetId / toolId / connectorId / viewId），**首次出现者留、顺序稳定**
 *     （Map 迭代序 = 注册序）；
 *   - `policy` 取**第一条**带 policy 的注册声明（所有业务声明同源，见
 *     ApprovalToolRegistration.policy 的「内联下发」说明）；一条 policy 都没有 →
 *     fetchDecisionData 返回 null（策略缺失 = 无法判定，fail-closed）；
 *   - `revision = policy.revision`（授权与策略同版）。
 *
 * ⚠️ 与 `dasep-desktop/data/business-approval-data.ts`（桌面当前直接从 registry
 * 聚合喂判定）**同构** —— 两边语义必须保持一致；将来桌面可换用本 provider 即接云端，
 * 避免两处聚合逻辑漂移。
 */
export function createLocalApprovalDataSource(center: ApprovalCenter | null): ApprovalDataSourceProvider {
  return {
    fetchDecisionData(): ApprovalDecisionData | null {
      if (!center) return null
      const snapshot = center.registry.snapshot()
      if (snapshot.size === 0) return null

      // 四条目录按 id 去重，首次出现者留（Map 迭代序 = 注册序，稳定）
      const assets = new Map<string, AuthorizationEntry>()
      const operations = new Map<string, OperationDescriptor>()
      const connectors = new Map<string, ConnectorDescriptor>()
      const views = new Map<string, ViewDescriptor>()
      let policy: ApprovalPolicyDto | undefined

      for (const reg of snapshot.values()) {
        if (!policy && reg.policy) policy = reg.policy
        for (const a of reg.assets ?? []) if (!assets.has(a.assetId)) assets.set(a.assetId, a)
        for (const o of reg.operations ?? []) if (!operations.has(o.toolId)) operations.set(o.toolId, o)
        for (const c of reg.connectors ?? []) if (!connectors.has(c.connectorId)) connectors.set(c.connectorId, c)
        for (const v of reg.views ?? []) if (!views.has(v.viewId)) views.set(v.viewId, v)
      }

      if (!policy) return null // 策略缺失 → fail-closed
      return {
        assets: [...assets.values()],
        connectors: [...connectors.values()],
        views: [...views.values()],
        operations: [...operations.values()],
        policy,
        revision: policy.revision,
      }
    },
    approvalStore(): IApprovalTaskStore | null {
      return center ? center.store : null
    },
  }
}
