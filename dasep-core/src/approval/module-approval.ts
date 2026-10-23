/**
 * 模块审批能力注册表 + 通用审核代理（dasep-core / approval）—— 第一步公共机制。
 *
 * ## 目标
 *
 * 把「每个业务 / 三方模块注入自己的一套审批能力」落地为可路由的通用机制：
 * - **模块**在 apply 时 `registry.register(...)` 注入：`toolIds`（声明的可监管工具）+
 *   `dispatch`（**自己的审核接收通道**：Host 把待审数据派发到这里）。模块裁决后调
 *   `registry.publishResult(notice)` 把结果下行推回 Host（**自己的结果通知通道**）。
 * - **Host**（dasep-desktop 工具拦截点）用 `registry.dispatchForTool(toolId, input)` 做**通用转发**：
 *   不具体认识业务，只按 toolId 定位模块 → 把待审数据派发到该模块的 `dispatch`；
 *   并用 `registry.onNotice(listener)` 挂结果接收点，接收模块 `publishResult` 下行推回的结果。
 *
 * 与现有 `createApprovalCenter`（单例全局中枢）的关系：本注册表是**模块维度**的审核路由面，
 * 两者并存 —— center 提供「建单 / 裁决 / 落盘」的通用能力，本注册表提供「模块自持审核通道 +
 * 结果下行通知」的转发面；模块的 `dispatch` 实现可复用 center 的 gate / createApprovalTask 纯函数。
 *
 * 与本地沙箱权限（sandbox-policy + permission-matrix）**完全独立**，不掺合。
 *
 * ## 进程级单例（本文件尾部 set/getModuleApprovalRegistry）
 *
 * 模块与 Host 必须共享**同一个**注册表实例（模块 register、Host `dispatchForTool` 路由到同一张表）。
 * 装配约定：谁先 apply 谁 `setModuleApprovalRegistry(createModuleApprovalRegistry())` 兜底建实例，
 * 后到者 `getModuleApprovalRegistry()` 拿到同一实例再 register —— dasep-approval-store（Host 侧）
 * 与业务模块 backend（同 DSH 进程）均可先装配，双向兜底消除 apply 顺序依赖；未初始化 = null。
 */
import type {
  ApprovalDispatchInput,
  ApprovalDispatchResult,
  ApprovalEffectExecutor,
  ApprovalResultNotice,
} from '@dasep-ai/common'

/** 模块审批能力注册 —— 模块注入自己的一套审批能力。 */
export interface ModuleApprovalRegistration {
  /** 模块 id（如 `dasep.business`）。 */
  moduleId: string
  /**
   * 模块自己的审核接收 channel 名（如 `dasep.business.approval`）。
   * Host 定位用；前端用户裁决也走它（模块 channel 的方法表，如 `dispatch` / `respond`）。
   */
  approvalChannel: string
  /** 本模块声明的可监管工具 toolId 集合（Host 据此定位「这个工具属于哪个模块」）。 */
  toolIds: readonly string[]
  /**
   * 审核接收处理器：Host 把「模型要执行的一次被监管工具调用 + 判定所需数据」原样送达这里，
   * 模块自己决定：放行 / 拒绝 / 建单挂起待人工审核。返回裁决给 Host。
   */
  dispatch: (input: ApprovalDispatchInput) => Promise<ApprovalDispatchResult>
  /**
   * 审批通过后自动执行的本地执行器（可选）：裁决 approved → 恢复执行时由 Host 通用中枢转发调用，
   * 真正改本地数据并返回一句人读结果（进 `ApprovalResultNotice.effect` 展示给审批人）。
   * 缺省 = 模块不支持本地自动执行（Host 只转发结果，不恢复执行体）。
   */
  executeLocal?: ApprovalEffectExecutor
}

/** Host 侧结果接收监听（模块裁决后经 notify 下行推回；可多监听器）。 */
export type ApprovalNoticeListener = (notice: ApprovalResultNotice) => void | Promise<void>

/** 模块审批注册表 + 通用审核代理。 */
export interface ModuleApprovalRegistry {
  /** 模块注入自己的审批能力（幂等：同 moduleId 覆盖）。 */
  register(reg: ModuleApprovalRegistration): void
  /** 按工具名定位所属模块的审批能力（未注册 = undefined）。 */
  moduleOfTool(toolId: string): ModuleApprovalRegistration | undefined
  /** 按模块 id 取审批能力（未注册 = undefined）。 */
  byModule(moduleId: string): ModuleApprovalRegistration | undefined
  /** 全部已注册模块（按注册顺序）。 */
  all(): ModuleApprovalRegistration[]
  /** Host 挂结果接收点（收所有模块下行推回的结果）；返回注销函数。 */
  onNotice(listener: ApprovalNoticeListener): () => void
  /**
   * 结果下行入口（模块裁决 / 超时 / 撤回后调用）：触发 Host 的 `onNotice` 监听器。
   * 这就是「模块把审核结果下行推回 Host」的结果通知通道。
   */
  publishResult(notice: ApprovalResultNotice): void
  /**
   * 通用审核代理：拦截一次工具调用 → 定位模块 → 把待审数据派发到该模块审核通道。
   * 未定位到模块（非本平台业务工具）= undefined，调用方按「不监管」放行。
   */
  dispatchForTool(
    toolId: string,
    input: Omit<ApprovalDispatchInput, 'moduleId' | 'toolId'>,
  ): Promise<ApprovalDispatchResult | undefined>
  /** 清空（生命周期 / 测试用）。 */
  reset(): void
}

export function createModuleApprovalRegistry(): ModuleApprovalRegistry {
  // 模块注册表：moduleId → 能力（Map 保插入序）；工具名反查表（toolId → moduleId）。
  const byModuleId = new Map<string, ModuleApprovalRegistration>()
  const toolOwner = new Map<string, string>()
  const noticeListeners = new Set<ApprovalNoticeListener>()

  const emitNotice = (notice: ApprovalResultNotice) => {
    noticeListeners.forEach((l) => {
      try {
        void l(notice)
      } catch {
        // 单个监听器异常不阻断其它监听器
      }
    })
  }

  return {
    register(reg) {
      // 覆盖旧 moduleId 时，先把旧工具所有权解绑，再按新 toolIds 重建
      const old = byModuleId.get(reg.moduleId)
      if (old !== undefined) {
        for (const toolId of old.toolIds) {
          if (toolOwner.get(toolId) === reg.moduleId) toolOwner.delete(toolId)
        }
      }
      byModuleId.set(reg.moduleId, reg)
      for (const toolId of reg.toolIds) toolOwner.set(toolId, reg.moduleId)
    },

    moduleOfTool(toolId) {
      const moduleId = toolOwner.get(toolId)
      return moduleId === undefined ? undefined : byModuleId.get(moduleId)
    },

    byModule(moduleId) {
      return byModuleId.get(moduleId)
    },

    all() {
      return [...byModuleId.values()]
    },

    onNotice(listener) {
      noticeListeners.add(listener)
      return () => {
        noticeListeners.delete(listener)
      }
    },

    publishResult(notice) {
      emitNotice(notice)
    },

    async dispatchForTool(toolId, input) {
      const reg = this.moduleOfTool(toolId)
      if (reg === undefined) return undefined
      return reg.dispatch({ ...input, moduleId: reg.moduleId, toolId })
    },

    reset() {
      byModuleId.clear()
      toolOwner.clear()
      noticeListeners.clear()
    },
  }
}

/** 模块审批注册表进程级单例（模块与 Host 共享；未初始化 null）。 */
let moduleApprovalRegistry: ModuleApprovalRegistry | null = null

/** 设置模块审批注册表单例（装配方调用；传 null = 卸载）。 */
export function setModuleApprovalRegistry(registry: ModuleApprovalRegistry | null): void {
  moduleApprovalRegistry = registry
}

/** 取模块审批注册表单例（未装配返回 null；消费方惰性处理，不抛）。 */
export function getModuleApprovalRegistry(): ModuleApprovalRegistry | null {
  return moduleApprovalRegistry
}
