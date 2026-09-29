import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-guardrail'

/** cordis.yml 中声明的全部配置项 */
export interface GuardrailConfig {
  /** 输入侧提示注入防御（默认 true） */
  enable_injection_defense?: boolean
  /** 双向敏感信息脱敏（默认 true） */
  enable_redact?: boolean
  /** 额外脱敏规则（由管控面策略合并）（默认 []） */
  redact_patterns?: unknown[]
  /** 合规词表路径（相对 config/）（默认 空） */
  compliance_dict_path?: string
  /** 出网目的地白名单（默认 true） */
  enable_egress_whitelist?: boolean
  /** 额外允许的出网目的地（BYO 模式只允许客户 endpoint + 三方模型 API）（默认 []） */
  egress_whitelist?: unknown[]
  /** 零存储一键自检与出网审计断言（默认 true） */
  enable_egress_assertion?: boolean
}

export function apply(ctx: DasepContext, config: GuardrailConfig = {}) {
  ctx.logger.info('[dasep-guardrail] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 20 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
