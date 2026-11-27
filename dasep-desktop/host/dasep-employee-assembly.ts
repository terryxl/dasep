/**
 * dasep-employee-assembly —— 壳侧**挂载桩**（逻辑不在这里，别往这加代码）。
 *
 * 插件本体在 `dasep-modules/dasep-employee/backend/src/employee-assembly.ts`（2026-11-01 迁入）：
 * 员工会话的 persona 注入 / 能力白名单裁剪 / 写文件守卫全部由模块实现。员工的东西归员工模块，
 * 不应长在壳里。
 *
 * 那为什么还留这个文件：DSH 按**URL**加载插件，而 `dasep-frontend.patch.yml` 里能拼出来的
 * 只有壳目录（`{{DESKTOP_URL}}/host/...`），模块目录没有对应的 URL 面。因此壳侧必须有一个
 * 壳目录内的入口文件承担「import 模块 + 交出 apply」这点事。
 *
 * 壳内 4 个纯函数依赖由本桩**注入**（模块不能 import 壳源码：模块产物是 dist/*.js，运行期
 * 解析不到壳里的 .ts）。它们是：
 *   - `pickSideEffectVerdict`  写文件意图判定（src/lib/tool-intent.ts）
 *   - `skillToolNames`         技能 → 工具并集（host/dasep-auto-tool-profile.ts）
 *   - `sessionIdOf`            agent → 会话 id（host/dasep-capability.ts）
 *   - `agentOfAssembleContext` assemble 上下文 → agent（同上）
 *
 * 想把这 20 行也去掉：需要让模块加载器支持「模块自带 host 插件」（manifest 声明 + 用 cordis
 * ctx 动态 plugin），那是加载器层面的改动，改完要重启 DSH 逐项验证。
 */
import { getDefaultLogger } from '@dasep-ai/common'
import {
  applyEmployeeAssembly,
  type EmployeeAssemblyDeps,
} from '../../dasep-modules/dasep-employee/backend/src/employee-assembly.ts'
import { registerDistillLlm } from '../../dasep-modules/dasep-employee/backend/src/employee-memory-distill.ts'
import { registerSkillOwnedTools } from '../../dasep-modules/dasep-employee/backend/src/domain/skill-owned-tools.ts'
import { generateText } from '../tools/office/llm.ts'
import { pickSideEffectVerdict } from '../src/lib/tool-intent.ts'
import { skillToolNames, allSkillOwnedTools } from './dasep-auto-tool-profile.ts'
import { agentOfAssembleContext, sessionIdOf } from './dasep-capability.ts'

export const name = 'dasep-employee-assembly'

const log = () => getDefaultLogger('dasep-employee-assembly')

/** 注入给模块的实现（类型由模块侧的 EmployeeAssemblyDeps 约束，少一个就编译不过）。 */
const deps: EmployeeAssemblyDeps = { pickSideEffectVerdict, skillToolNames, sessionIdOf, agentOfAssembleContext }

/**
 * 2026-11-26 用户口径：技能声明的工具不落库、不进工具下拉。
 *
 * 后端（employee 模块 index.ts）写库前要用「技能包里所有技能的工具并集」做剔除，
 * 而技能包只有壳侧能读（`dasep-desktop/assets/skill-pack.json`）。这里以**惰性函数**注册
 * （不存快照：pack 可能晚于本插件加载，调用时才读缓存）。
 * 模块拿不到（未装/加载顺序）→ 空集 = 不剔除（历史行为，不阻断写库）。
 *
 * ⚠️ 走 `registerSkillOwnedTools` 的 globalThis 通道，**不要往 ctx 写属性**：
 * ctx 不可写，赋值会抛 `cannot set property ... without provided setter`，
 * 把下面的 registerDistillLlm 与 applyEmployeeAssembly 一起带崩（2026-11-26 实测事故）。
 */
const skillOwnedTools = (): ReadonlySet<string> => {
  try {
    return allSkillOwnedTools()
  } catch (err) {
    log().warn('技能工具集读取失败（本次写库不做技能工具剔除）', { fields: { error: String(err) } })
    return new Set<string>()
  }
}

export const apply = (ctx: unknown): unknown => {
  // 两个注册都不碰 ctx，彼此独立：任何一个失败都不该挡住 applyEmployeeAssembly。
  try {
    registerSkillOwnedTools(skillOwnedTools)
  } catch (err) {
    log().warn('技能工具集注册失败（写库不做技能工具剔除）', { fields: { error: String(err) } })
  }
  try {
    // 把壳侧的 LLM（dasep-office-tools 已配置的默认模型）注入给员工模块，供长期记忆蒸馏调用。
    // 未配置默认模型时 generateText 会抛错，蒸馏侧 fail-open 跳过——不影响员工回复。
    registerDistillLlm((opts) => generateText(opts))
  } catch (err) {
    log().warn('蒸馏 LLM 句柄注册失败', { fields: { error: String(err) } })
  }
  try {
    return applyEmployeeAssembly(ctx, deps)
  } catch (err) {
    // 模块侧自己已 fail-open；这里再兜一层，避免桩把整个插件装载带崩。
    log().warn('员工注入装配失败（员工会话退化成普通会话）', { fields: { error: String(err) } })
    return undefined
  }
}
