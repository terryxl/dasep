import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-skill-guard'

/** cordis.yml 中声明的全部配置项（一期授权拦截不消费它们，保留声明以与 cordis.yml 对齐） */
export interface SkillGuardConfig {
  /** 写类操作强制审核，平台级不可关闭（A-12）（默认 true） */
  enforce_write_approval?: boolean
  /** 写类工具的 HTTP 方法特征（默认 ["POST","PUT","PATCH","DELETE"]） */
  write_tool_patterns?: unknown[]
  /** 只读类是否可配置免审（默认 true） */
  read_only_no_approval?: boolean
  /** 子智能体继承且不可剥离工具过滤器（默认 true） */
  child_scope_inherit?: boolean
  /** 是否拦截源码中的疑似凭证明文（默认 true） */
  block_credential_literal?: boolean
}

/**
 * dasep-skill-guard —— skill / 连接器使用的授权强制点（plugin.zh.md §4 第 14 项）。
 *
 * ## 本插件的唯一职责：把「能不能用」在执行点拦下来
 *
 * 判定本身归 `dasep-rbac`（`ctx.dasepRbac.canUse`）；本插件只负责在 skill /
 * 连接器**每次使用前**订阅钩子、查授权、不过则拦。授权 ≠ 额度 ≠ 审核 ≠ 护栏，
 * 本插件只做授权这一层。
 *
 * ## 拦截点：dasep 自有钩子（类型已定，见 DshHookName / DSH_HOOKS）
 *
 *  - `before_invoke_skill`：skill 被调用前；
 *  - `before_invoke_connector`：连接器被调用前。
 *
 * 这两个钩子由 dasep 运行时 / hook-router 发射（当前尚未实现发射端，钩子注册即
 * 就绪——发射端接上即生效）。载荷 `{ type, ts, sessionId?, name?... }`，`name` 取
 * skill / 连接器名（兼容 `skill` / `connector` 键）。
 *
 * ## 拦截语义：SaaS fail-closed，单机放行
 *
 *  - **单机（未装配授权体系）**：`ctx.dasepRbac` 为 undefined → **直接放行**。单机是
 *    本地档，没有部门/租户/用户、无资源授权，装了 skill 应直接用（只受 allow_tools
 *    约束），这是 rbac "本地档"的语义。
 *  - **SaaS（已装配授权体系）**：未授权 → 抛错（中止调用）。rbac 存在但清单**未拉取**
 *    （`ready()` false）也按未授权拦——判定不得只以在线拉取为依据，拿不到清单宁可拒绝
 *    （DB-4 显式降级，不静默放行）。
 */

const SKILL_HOOK = 'before_invoke_skill'
const CONNECTOR_HOOK = 'before_invoke_connector'

/** 从钩子载荷提取被调用资产的名称。兼容 `name` / `skill` / `connector` 键。 */
function nameOf(payload: Record<string, unknown>): string | undefined {
    const v = payload.skill ?? payload.connector ?? payload.name
    return typeof v === 'string' && v.length > 0 ? v : undefined
}

export function apply(ctx: DasepContext, config: SkillGuardConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  const guardSkill = (payload: Record<string, unknown>): void => {
    const name = nameOf(payload)
    if (!name) {
      // 拿不到名字无法判定：fail-closed，宁可拦；拦截必留痕（分级③：throw 前记 warn）
      ctx.dasepLogger?.warn('无法识别被调用的 skill 名，已拦截（fail-closed）')
      throw new Error('[dasep-skill-guard] 无法识别被调用的 skill 名，已拦截（fail-closed）')
    }
    const rbac = ctx.dasepRbac
    if (!rbac) return // 单机本地档：未装配授权体系 → 放行（本地自配可用）

    if (!rbac.ready()) {
      ctx.dasepLogger?.warn(`授权清单未拉取，已拦截 skill：${name}（fail-closed，云端离线）`)
      throw new Error(`[dasep-skill-guard] 授权清单未拉取，已拦截 skill：${name}（fail-closed，云端离线）`)
    }
    if (!rbac.canUse('skill', name)) {
      ctx.dasepLogger?.warn(`无授权使用 skill：${name}（已拦截）`)
      throw new Error(`[dasep-skill-guard] 无授权使用 skill：${name}（已拦截）`)
    }
  }

  const guardConnector = (payload: Record<string, unknown>): void => {
    const name = nameOf(payload)
    if (!name) {
      ctx.dasepLogger?.warn('无法识别被调用的连接器名，已拦截（fail-closed）')
      throw new Error('[dasep-skill-guard] 无法识别被调用的连接器名，已拦截（fail-closed）')
    }
    const rbac = ctx.dasepRbac
    if (!rbac) return // 单机本地档：未装配授权体系 → 放行（本地自配可用）

    if (!rbac.ready()) {
      ctx.dasepLogger?.warn(`授权清单未拉取，已拦截连接器：${name}（fail-closed，云端离线）`)
      throw new Error(`[dasep-skill-guard] 授权清单未拉取，已拦截连接器：${name}（fail-closed，云端离线）`)
    }
    if (!rbac.canUse('connector', name)) {
      ctx.dasepLogger?.warn(`无授权使用连接器：${name}（已拦截）`)
      throw new Error(`[dasep-skill-guard] 无授权使用连接器：${name}（已拦截）`)
    }
  }

  onStart(ctx, () => {
    // 订阅两个强制点；返回的注销函数即取消订阅，卸载自动清理（C-6 / R1）。
    const disposers = [
      ctx.on(SKILL_HOOK, guardSkill),
      ctx.on(CONNECTOR_HOOK, guardConnector),
    ]
    // ctx.on 是 cordis effect：scope 销毁自动注销，无需显式持有；这里仅防呆。
    void disposers
  })

  onStop(ctx, () => {
    // ctx.on 的 effect 已随 scope 清理；无残留副作用
  })
}
