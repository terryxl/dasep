/**
 * 技能声明的工具并集 —— 跨「壳侧源码实例 / 模块产物实例」共享的注册表。
 *
 * 2026-11-26 用户口径：技能工具**不落库、不进工具下拉**，只在装配时按员工已选技能动态并入。
 * 写库前要剔除这些工具，而唯一真源是壳侧技能包（`dasep-desktop/assets/skill-pack.json`），
 * 只有壳能读到。壳桩（`dasep-desktop/host/dasep-employee-assembly.ts`）在 apply 时把
 * 「并集解析函数」注册进来；模块侧（含 RPC 产物实例）随时取用。
 *
 * 为什么不挂 ctx：2026-11-26 实测往 ctx 写属性直接抛
 * `cannot set property "dasepEmployeeSkillOwnedTools" without provided setter`
 * —— 装配上下文不是可写的普通对象，一抛就把整个 `applyEmployeeAssembly` 带崩
 * （员工会话退化成普通会话 + LLM 句柄也没注册上，团队草案报「当前没有可用模型」）。
 * 与 `registerDistillLlm` 同款 `Symbol.for` 方案：不依赖 ctx 可写性，跨实例天然共享。
 */

const KEY = Symbol.for('dasep-employee.skillOwnedTools')

/** 空集常量（豁免缺省值，避免每次 new）。 */
const EMPTY: ReadonlySet<string> = new Set<string>()

type Resolver = () => ReadonlySet<string>

/** 壳侧注册解析函数；传 null = 注销。 */
export function registerSkillOwnedTools(fn: Resolver | null): void {
  ;(globalThis as Record<symbol, unknown>)[KEY] = fn
}

/**
 * 取技能工具并集。未注册 / 解析抛错 → 空集（= 不剔除，历史行为，绝不因此挡住写库）。
 */
export function skillOwnedToolsSnapshot(): ReadonlySet<string> {
  const fn = (globalThis as Record<symbol, unknown>)[KEY]
  if (typeof fn !== 'function') return EMPTY
  try {
    const got = (fn as Resolver)()
    return got instanceof Set ? got : new Set(got)
  } catch {
    return EMPTY
  }
}
