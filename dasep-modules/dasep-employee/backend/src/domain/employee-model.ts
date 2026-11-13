/**
 * 数字员工「生效模型」唯一真源（2026-11-13 用户定版口径）。
 *
 *   员工显式设置了模型（`<provider>:<modelId>`）→ 该员工的**所有操作**都用它，管家不例外；
 *   员工没设置 / 值非法 → 回落「设置 · 模型与智能」里的主模型（全局默认）。
 *
 * 为什么单独成文件：会话装配（给 DSH session 设模型）与后台 office 桥
 * （团队草案 / 长期记忆蒸馏 / 群聊 Router / 摘要）是两条独立链路。过去后台链路一律
 * 用启动时锁死的 `DASEP_OFFICE_LLM_*` 默认模型，于是「在员工设置里换了模型，
 * 一句话建团队仍去打那个不可用的慢模型」。现在两条链路都走本文件，禁止各自读 env。
 *
 * 「主模型」是**动态**的：host 注册的解析器每次读 `agentDefaultModel.currentSelection()`，
 * 设置页改主模型即时生效；解析器未注册 / 读不到时，退回 dev-all 注入 DSH 的 env 快照
 * （`DASEP_OFFICE_LLM_PROVIDER/_MODEL`）。env 只是兜底，不是真源。
 *
 * ⚠️ 用 globalThis symbol 注册：模块 backend 的**源码实例**（assembly）与**编译产物实例**
 * （RPC）不是同一份模块，模块级变量无法跨实例共享（同 `registerDistillLlm` 踩过的坑）。
 *
 * 本文件是纯逻辑（零 IO、零 React），可被后端任意层与测试直接引用。
 */
import { splitModelRef } from './team-router.ts'

/** 一次 LLM 调用需要的模型二元组。 */
export interface ModelRef {
    provider: string
    model: string
}

/** 解析结果带来源，便于日志区分「员工设置」/「设置页主模型」/「env 兜底」。 */
export interface EffectiveModelRef extends ModelRef {
    source: 'employee' | 'global' | 'env'
}

const RESOLVER_KEY = Symbol.for('dasep-employee.globalDefaultModelResolver')
type DefaultModelResolver = () => ModelRef | null

/**
 * 由壳侧（host/dasep-office-tools.ts#wireLlm）注册主模型解析器。
 * 传 null 可注销（测试 / 热重载）。
 */
export function registerGlobalDefaultModelResolver(fn: DefaultModelResolver | null): void {
    ;(globalThis as Record<symbol, unknown>)[RESOLVER_KEY] = fn
}

/** dev-all 注入 DSH 进程 env 的启动快照，仅作解析器不可用时的兜底。 */
function envDefaultModel(): ModelRef | null {
    const provider = (process.env.DASEP_OFFICE_LLM_PROVIDER ?? '').trim()
    const model = (process.env.DASEP_OFFICE_LLM_MODEL ?? '').trim()
    return provider !== '' && model !== '' ? { provider, model } : null
}

/** 当前「设置 · 模型与智能」主模型；解析不到返回 null（调用方应沿用桥默认，不强行装配）。 */
export function resolveGlobalDefaultModel(): EffectiveModelRef | null {
    const fn = (globalThis as Record<symbol, unknown>)[RESOLVER_KEY]
    if (typeof fn === 'function') {
        try {
            const r = (fn as DefaultModelResolver)()
            if (r !== null && r.provider.trim() !== '' && r.model.trim() !== '') {
                return { provider: r.provider.trim(), model: r.model.trim(), source: 'global' }
            }
        } catch {
            // 设置服务暂时不可用属预期降级，落 env 快照，不抛给业务链路。
        }
    }
    const env = envDefaultModel()
    return env === null ? null : { ...env, source: 'env' }
}

/**
 * 解析某员工的生效模型：员工显式设置优先，否则回落全局主模型。
 * 员工值格式非法（`xxx` / `:model` / `provider:`）一律视作「没设置」，不把脏值透给模型层。
 */
export function resolveEffectiveModel(employeeModel: string): EffectiveModelRef | null {
    const own = splitModelRef(typeof employeeModel === 'string' ? employeeModel : '')
    if (own !== null) {
        return { provider: own.provider, model: own.model, source: 'employee' }
    }
    return resolveGlobalDefaultModel()
}
