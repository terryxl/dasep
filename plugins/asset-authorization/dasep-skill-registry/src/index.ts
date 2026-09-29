import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-skill-registry'

/** cordis.yml 中声明的全部配置项 */
export interface SkillRegistryConfig {
  /** 可执行型 Skill 的默认风险等级 low / medium / high（默认 medium） */
  risk_default_level?: string
  /** 静态扫描命中硬编码密钥时直接拒绝（默认 true） */
  block_hardcoded_secret?: boolean
  /** 是否拒绝 shell 命令类脚本（默认 true） */
  block_shell_command?: boolean
  /** 是否拦截高危 / 可疑外联地址（默认 true） */
  block_high_risk_domain?: boolean
  /** 是否保存版本快照并支持回滚（默认 true） */
  enable_version_snapshot?: boolean
}

export function apply(ctx: DasepContext, config: SkillRegistryConfig = {}) {
  ctx.logger.info('[dasep-skill-registry] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 13 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
