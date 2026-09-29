import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-connector-mail'

/** cordis.yml 中声明的全部配置项 */
export interface ConnectorMailConfig {
  /** 监听的邮件文件夹（默认 ["INBOX"]） */
  folders?: unknown[]
  /** password / oauth2（默认 password） */
  auth_mode?: string
  /** OAuth2 提供方（auth_mode=oauth2 时生效）（默认 空） */
  oauth2_provider?: string
  /** 是否启用 SMTP 发信（默认 true） */
  enable_smtp_send?: boolean
  /** AI 草稿是否自动发出（必须人工或审核确认）（默认 false） */
  auto_send?: boolean
  /** 附件是否送入解析管线（默认 true） */
  attachment_landing?: boolean
}

export function apply(ctx: DasepContext, config: ConnectorMailConfig = {}) {
  ctx.logger.info('[dasep-connector-mail] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 31 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
