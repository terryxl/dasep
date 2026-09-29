import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-connector-suite'

/** cordis.yml 中声明的全部配置项 */
export interface ConnectorSuiteConfig {
  /** MVP 阶段只封装查询类（默认 true） */
  read_only_first?: boolean
  /** 写入类后置（V3），开启后默认强制审核（默认 false） */
  allow_write_actions?: boolean
  /** adapter 声明文件目录（配置化，非硬编码厂商）（默认 空） */
  adapter_search_path?: string
  /** adapter 默认声明的权限列表（默认 []） */
  default_required_permissions?: unknown[]
}

export function apply(ctx: DasepContext, config: ConnectorSuiteConfig = {}) {
  ctx.logger.info('[dasep-connector-suite] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 28 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
