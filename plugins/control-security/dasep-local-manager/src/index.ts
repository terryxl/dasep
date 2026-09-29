import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-local-manager'

/** cordis.yml 中声明的全部配置项 */
export interface LocalManagerConfig {
  /** 仅允许回环地址（默认 127.0.0.1） */
  bind_host?: string
  /** 本地管理后台端口（默认 7755） */
  port?: number
  /** SaaS 模式下的只读调试模式（默认 false） */
  readonly?: boolean
  /** 启动时是否自动打开浏览器（默认 false） */
  open_browser_on_start?: boolean
}

export function apply(ctx: DasepContext, config: LocalManagerConfig = {}) {
  ctx.logger.info('[dasep-local-manager] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 7 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
