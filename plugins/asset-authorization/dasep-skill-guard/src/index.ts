import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-skill-guard'

/** cordis.yml 中声明的全部配置项 */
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

export function apply(ctx: DasepContext, config: SkillGuardConfig = {}) {
  ctx.logger.info('[dasep-skill-guard] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 14 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
