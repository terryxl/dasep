import type { DasepContext } from 'dasep-common'
import { DASE_EVENTS, onStart, onStop } from 'dasep-common'
import { installModelCredentials, type InstallModelCredentialsResult } from './install.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-model-router'

/** cordis.yml 中声明的全部配置项 */
export interface ModelRouterConfig {
  /** personal=个人 Key 优先；managed=管理员统一 Key 优先（默认 personal） */
  preferred_key_source?: string
  /** 是否允许用户随时切换 Key 来源（默认 true） */
  allow_switch_source?: boolean
  /** 默认 LLM 模型（默认 空） */
  default_llm_model?: string
  /** 是否做密钥连通性探测（默认 true） */
  enable_key_health_check?: boolean
  /** 密钥健康检查周期（默认 3600000） */
  key_check_interval_ms?: number
  /** 调用前是否预检 Token 配额（默认 true） */
  quota_precheck?: boolean
}

export function apply(ctx: DasepContext, config: ModelRouterConfig = {}) {
  ctx.logger.info('[dasep-model-router] 已加载')

  let bridge: InstallModelCredentialsResult | undefined

  /** 装配内存凭据桥；只在接缝齐备时生效，缺接缝则降级（R4）。 */
  const install = () => {
    if (bridge) return
    bridge = installModelCredentials(ctx, {})
  }

  onStart(ctx, () => {
    // 核心能力之一：把内存优先的 ctx.credentials 挂进 DSH（见 README「内存凭据桥」）。
    install()
  })

  // 云端连通后补跑一次（remote-client 上线广播；早于它的插件此时再装配，
  // 消除插件加载顺序依赖——ctx.credentials 在 DSH 挂载后才存在）。
  ctx.on(DASE_EVENTS.SAAS_ONLINE, () => {
    install()
  })

  onStop(ctx, () => {
    bridge?.dispose()
    bridge = undefined
  })
}
