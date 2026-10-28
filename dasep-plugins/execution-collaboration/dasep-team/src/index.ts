import { type DasepContext, onStart, onStop } from '@dasep-ai/common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-team'

/** cordis.yml 中声明的全部配置项 */
export interface TeamConfig {
  /** roster 成员上限（仿 agent-team maxMembers=16，默认 16） */
  max_members?: number
  /** 名字永久不复用（默认 true） */
  name_never_reuse?: boolean
}

/**
 * 团队运行时能力插件（docs/dasep/digital-employee.zh.md S9/S11/P2）。
 *
 * S9 已落地：roster 投影契约（`projectRoster` 纯函数）+ 名字永久不复用（dasep_roster_name 表由 DAO 维护）；
 *   IO 落点 = dasep-employee 模块 RPC `employee/roster`。
 * S11 已落地：持久 mailbox 存储层（dasep_mailbox 表 + `createMailboxStore` DAO +
 *   common `selectUndelivered`/`validateEnqueue` 纯函数；不丢=queued 先落盘、不重=投递幂等、
 *   崩溃恢复=queued 重投 delivered 排除）；运行时接入（enqueue/投递进员工会话）随 S12。
 *
 * P2（后续阶段，本插件落位）：
 *   - S12 员工间消息：兄弟经 mailbox 转发路由（enqueue → 员工会话投递）；
 *   - 共享任务板（DAG + CAS + owner）—— 仿 agent-team task-board；
 *   - spawnTeammate 运行时（员工入组 → 具名 continuable 子代理）；
 *   - roster 投影挂到 DSH 会话投影（SessionProjectionMap.agentTeam 同款）。
 *
 * 纪律：插件不直连 dasep-storage（context.types 约束），读库一律经模块 RPC / 服务。
 */
export function apply(ctx: DasepContext, config: TeamConfig = {}) {
  ctx.dasepLogger?.info(`已加载（max_members=${config.max_members ?? 16}, name_never_reuse=${config.name_never_reuse ?? true}）`)

  onStart(ctx, () => {
    // S9 roster 契约与名字占用、S11 mailbox 存储层已由 common 纯函数 + DAO 落地；
    // mailbox 运行时接入随 S12，task board / spawnTeammate 运行时随 P2。
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
