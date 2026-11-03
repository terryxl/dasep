/**
 * P1-4 记忆边界规则（纯函数，单一真源）。
 *
 * 规则来源：digital-employee.zh.md §6.1（作用域×注入场景表）+ §6.4（会话维度推导）+ P1-4 决策
 * （MAIN 画像仅主程序注入、数字员工永不消费 MAIN；主程序永不消费员工侧 SELF/TEAM）。
 *
 * 判定方向不反转：所有消费方（员工装配、主程序装配）一律调本文件的纯函数得出
 * 「当前装配上下文该注入哪些记忆域」，不得自行推导。
 *
 * 记忆域（即记忆文件域）：
 *   self         员工私有（employees/<id>/SELF.md）
 *   team         团队共享（teams/<id>/TEAM.md）
 *   team-member  群内成员视角（teams/<id>/<employeeId>.md）
 *   main         主程序画像（~/.dasep/storage/MAIN.md）
 *
 * 装配上下文：
 *   employee-chat    数字员工单聊
 *   employee-task    数字员工任务会话（任务板派活）
 *   employee-team    数字员工群聊
 *   main-chat        主程序任务对话
 */

export type MemoryDomain = 'self' | 'team' | 'team-member' | 'main'

export type InjectContext = 'employee-chat' | 'employee-task' | 'employee-team' | 'main-chat'

/** 各装配上下文允许注入的记忆域（规则表，唯一真源；消费方不得再叠加自己的推导）。 */
const DOMAIN_RULES: Readonly<Record<InjectContext, readonly MemoryDomain[]>> = {
  /** 单聊只带员工私有记忆。 */
  'employee-chat': ['self'],
  /** 任务会话：员工私有 + 按任务 teamId 补团队共享 + 群内成员视角（§6.4）。 */
  'employee-task': ['self', 'team', 'team-member'],
  /** 群聊：团队共享 + 群内成员视角（§6.4）。 */
  'employee-team': ['team', 'team-member'],
  /** 主程序会话：仅 MAIN 画像，数字员工侧记忆一律不注入。 */
  'main-chat': ['main'],
}

/** 当前装配上下文允许注入的记忆域列表（纯函数）。 */
export function memoryDomainsForContext(ctx: InjectContext): readonly MemoryDomain[] {
  return DOMAIN_RULES[ctx]
}

/** 某记忆域是否允许注入到某装配上下文（纯函数；判定方向不反转）。 */
export function canInjectDomain(domain: MemoryDomain, ctx: InjectContext): boolean {
  return DOMAIN_RULES[ctx].includes(domain)
}

/** 主程序侧永不消费员工域、员工侧永不消费 MAIN：跨侧恒 false 的显示判定（供 UI 管理面提示用）。 */
export function domainBelongsToSide(domain: MemoryDomain): 'employee' | 'main' {
  return domain === 'main' ? 'main' : 'employee'
}
