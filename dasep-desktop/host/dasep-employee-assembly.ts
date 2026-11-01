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
import { generateText } from '../tools/office/llm.ts'
import { pickSideEffectVerdict } from '../src/lib/tool-intent.ts'
import { skillToolNames } from './dasep-auto-tool-profile.ts'
import { agentOfAssembleContext, sessionIdOf } from './dasep-capability.ts'

export const name = 'dasep-employee-assembly'

const log = () => getDefaultLogger('dasep-employee-assembly')

/** 注入给模块的实现（类型由模块侧的 EmployeeAssemblyDeps 约束，少一个就编译不过）。 */
const deps: EmployeeAssemblyDeps = { pickSideEffectVerdict, skillToolNames, sessionIdOf, agentOfAssembleContext }

export const apply = (ctx: unknown): unknown => {
  try {
    // 把壳侧的 LLM（dasep-office-tools 已配置的默认模型）注入给员工模块，供长期记忆蒸馏调用。
    // 未配置默认模型时 generateText 会抛错，蒸馏侧 fail-open 跳过——不影响员工回复。
    registerDistillLlm((opts) => generateText(opts))
    return applyEmployeeAssembly(ctx, deps)
  } catch (err) {
    // 模块侧自己已 fail-open；这里再兜一层，避免桩把整个插件装载带崩。
    log().warn('员工注入装配失败（员工会话退化成普通会话）', { fields: { error: String(err) } })
    return undefined
  }
}
