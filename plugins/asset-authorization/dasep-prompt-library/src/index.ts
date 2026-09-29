import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-prompt-library'

/** cordis.yml 中声明的全部配置项 */
export interface PromptLibraryConfig {
  /** 内置行业标签（默认 []） */
  industry_tags?: unknown[]
  /** 是否允许把提示词包注册为斜杠命令（默认 true） */
  enable_slash_command?: boolean
  /** 单次渲染最大字符数（默认 20000） */
  max_render_size?: number
  /** 变量缺失时是否直接报错而非静默填空（默认 true） */
  strict_var_validation?: boolean
}

export function apply(ctx: DasepContext, config: PromptLibraryConfig = {}) {
  ctx.logger.info('[dasep-prompt-library] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 15 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
