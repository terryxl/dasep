import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { installApprovalInbound } from './sections/ws-inbound.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-approval'

/** cordis.yml 中声明的全部配置项 */
export interface ApprovalConfig {
  /** 未命中规则时的默认动作 pass / approve / redact / limit / block（默认 approve） */
  default_action?: string
  /** 审核超时动作（fail-closed，不建议改）（默认 reject） */
  on_timeout?: string
  /** 审核超时时长（默认 60） */
  timeout_minutes?: number
  /** 超时后是否升级到上级（默认 true） */
  enable_timeout_escalation?: boolean
  /** 是否启用内置审核收件箱（默认 true） */
  internal_inbox?: boolean
  /** redact 动作是否先脱敏再返回（默认 true） */
  enable_redact_before_return?: boolean
}

export function apply(ctx: DasepContext, config: ApprovalConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  onStart(ctx, () => {
    // 审批域下行消息接收（待审数据 / 审批结果，占位见 sections/ws-inbound.ts）。
    installApprovalInbound(ctx)
    // 按 plugin.zh.md §4 第 23 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
