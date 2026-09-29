import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-vault'

/** cordis.yml 中声明的全部配置项 */
export interface VaultConfig {
  /** os=系统凭据管理器（DPAPI / Keychain）；file=本机加密文件（仅降级用）（默认 os） */
  local_credential_backend?: string
  /** 日志 / 异常 / 遥测导出前扫描并打码凭证（默认 true） */
  enable_leak_scrub?: boolean
  /** 强制轮换周期，0 表示不强制（默认 90） */
  key_rotation_days?: number
  /** 云端托管 Key 是否仅在本地解密（默认 true） */
  enable_memory_managed_key?: boolean
}

export function apply(ctx: DasepContext, config: VaultConfig = {}) {
  ctx.logger.info('[dasep-vault] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 9 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
