/**
 * dasep-office-tools —— 把 tools/office 的 9 技能工具注册进 DSH `ctx.tools`（DSH 进程侧桥）。
 *
 * ## 为什么挂这（与 dasep-skill-pack 同侧）
 * 工具注册面 `ctx.tools` 只存在于 DSH 进程；dasep.patch.yml 的插件跑在 dasep-host
 * （MiniContext 无 ctx.tools）。故本桥走 `dasep-desktop/host/` + `DASEP_HOST_PLUGINS`，
 * 与 dasep-skill-guard / dasep-skill-pack 同进程。
 *
 * ## 与 skill 的对应
 * 工具名与各技能 SKILL.md 的 `allow_tools` 一一对应（summarize_documents … preserve_table），
 * 供 skill-guard 在运行时按技能过滤（技能只能调自己 allow_tools 里的工具）。
 *
 * ## LLM 注入
 * 内容型技能（summary/write/translate/minutes）需要调模型。DSH 调工具 execute 时只传
 * `{ signal, callId, name, arguments }`，工具拿不到 ctx —— 故这里在 apply 时用
 * `ctx.get('llm')` 解析 llm 服务（递进读法同 dasep-meta）并 `configureLlm` 配置默认模型。
 * 默认 provider/model 解析优先级（2026-11-13）：DSH `agentDefaultModel` 服务（动态真源）
 * → config 最佳努力 → env 启动快照兜底。每次 generateText 都重新解析，设置页改主模型即时生效。
 * 数字员工侧的后台调用还会按「员工设置 > 主模型」显式传 provider/model，优先级高于这里的默认。
 * 全都解析不到时留空（工具调用时抛清晰错误，技能层可在参数显式传 provider/model）。
 *
 * ## 契约（不引 vendor 类型）
 * 对齐 dasep-connector-core/tool-bridge 与 DSH core/tools register 校验：工具必带
 * name/description/parameters/output{schema,render}/execute，timeoutMs 为正有限数。
 * `ctx.tools` 缺失（host MiniContext）→ 安全 no-op，不阻断启动。
 */
import { officeTools, officeToolGroups } from '../tools/office/index.ts'
import type { OfficeToolDefinition } from '../tools/office/index.ts'
import { skillToolWhen } from './dasep-skill-pack-index.ts'
import { configureLlm, llmReady, type LlmStreamCall } from '../tools/office/llm.ts'
// 2026-11-13：把「设置 · 模型与智能」主模型注册给数字员工模块，供员工未设模型时回落。
// 与 registerDistillLlm 同款 globalThis symbol，跨「源码实例 / 编译产物实例」共享。
import { registerGlobalDefaultModelResolver } from '../../dasep-modules/dasep-employee/backend/src/domain/employee-model.ts'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dasep-office-tools'
const WHERE = { file: 'dasep-desktop/host/dasep-office-tools.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-office-tools')

/** 审计日志路径：~/.dasep/logs/office-audit.log（append-only，随目录自动建）。 */
const AUDIT_LOG = join(homedir(), '.dasep', 'logs', 'office-audit.log')

/** 写一条技能操作审计（只记元信息：工具名 / 时间 / 参数键 / 耗时 / 状态，不落正文与敏感值）。 */
function appendOfficeAudit(entry: {
  tool: string
  status: 'ok' | 'error'
  argsKeys: string[]
  ms: number
  error?: string
}): void {
  try {
    mkdirSync(join(homedir(), '.dasep', 'logs'), { recursive: true })
    const line = JSON.stringify({
      t: new Date().toISOString(),
      src: 'office-skill',
      tool: entry.tool,
      status: entry.status,
      argsKeys: entry.argsKeys,
      ms: entry.ms,
      ...(entry.error ? { error: entry.error } : {}),
    })
    appendFileSync(AUDIT_LOG, line + '\n')
  } catch (error) {
    // 审计失败不应阻断工具本体：静默降级，仅记一条 warn。
    log().warn('office tools: 审计落盘失败', { ...WHERE, fn: 'appendOfficeAudit', error: String(error) })
  }
}

/** 给工具执行套审计包装：记录每次调用的元信息。 */
function withAudit(tool: OfficeToolDefinition): OfficeToolDefinition {
  const execute = tool.execute
  return {
    ...tool,
    execute: async (args, exec) => {
      const started = Date.now()
      const argsKeys = args !== null && typeof args === 'object' ? Object.keys(args as Record<string, unknown>) : []
      try {
        const result = await execute(args, exec)
        appendOfficeAudit({ tool: tool.name, status: 'ok', argsKeys, ms: Date.now() - started })
        return result
      } catch (error) {
        appendOfficeAudit({
          tool: tool.name, status: 'error', argsKeys, ms: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}

/** DSH `ctx.tools` 的最小面（register 即注册入口；options.when = 步骤准入条件）。 */
interface OfficeToolRegistry {
  register(tool: OfficeToolDefinition, options?: { when?: (context: { agent?: unknown }) => boolean }): unknown
}

/** apply 收到的 cordis 上下文（只声明用到的面；`get`/`root`/`llm` 用于解析 llm 服务）。 */
interface PluginContext {
  tools?: OfficeToolRegistry
  get?: (name: string, strict?: boolean) => unknown
  root?: PluginContext
  llm?: unknown
}

/** llm 服务的最小面（stream 即生成入口，同 dasep-meta）。 */
interface LlmService {
  stream: LlmStreamCall['stream']
}

/** 宽松取 llm 服务：ctx.get → 穿透隔离域 → root → ctx.llm（同 dasep-meta，全部落空返回 undefined）。 */
function resolveLlmService(ctx: PluginContext): LlmService | undefined {
  const reads: (() => unknown)[] = [
    () => ctx.get?.('llm'),
    () => ctx.get?.('llm', false),
    () => ctx.root?.get?.('llm'),
    () => ctx.llm,
  ]
  for (const read of reads) {
    try {
      const value = read()
      if (value !== null && typeof value === 'object' && typeof (value as LlmService).stream === 'function') {
        return value as LlmService
      }
    } catch {
      // 该策略不可用（未 inject / 跨隔离域）—— 递进里的预期失败，静默试下一条。
    }
  }
  return undefined
}

/** 从 DSH config 对象里尽量取「默认 provider/model」（best-effort）。 */
function probeDefaultModel(config: unknown): { provider: string; model: string } {
  interface ProviderShape {
    id?: string
    model?: string
    default?: string
    models?: Array<{ id?: string }>
  }
  const c = config as {
    llm?: { defaultProvider?: string; defaultModel?: string }
    'agent-default-model'?: { provider?: string; model?: string }
    /** `settings/describe` 同款：namespaces 数组里 ns=agent-default-model 的 value。 */
    namespaces?: Array<{ ns?: string; value?: { provider?: string; model?: string } }>
    'llm-pi-ai'?: { providers?: ProviderShape[] | Record<string, ProviderShape> }
  } | null
  if (!c) return { provider: '', model: '' }
  // 与 `settings/describe` 一致的命名空间形状（前面服务直读全落空时的最后一层兜底）。
  const ns = c.namespaces?.find((n) => n?.ns === 'agent-default-model')?.value
  if (typeof ns?.provider === 'string' && ns.provider !== '' && typeof ns.model === 'string' && ns.model !== '') {
    return { provider: ns.provider, model: ns.model }
  }
  // 显式默认字段优先
  const llm = c.llm
  if (llm && typeof llm.defaultProvider === 'string' && typeof llm.defaultModel === 'string') {
    return { provider: llm.defaultProvider, model: llm.defaultModel }
  }
  // 2026-11-09：dasep preset 把默认模型写在 `agent-default-model` 的 {provider, model}。
  const adm = c['agent-default-model']
  if (adm && typeof adm.provider === 'string' && adm.provider !== '' && typeof adm.model === 'string' && adm.model !== '') {
    return { provider: adm.provider, model: adm.model }
  }
  // providers 的真实形态是**对象**（cordis.patch.yml: `providers: { intern-s1: { models: [...] } }`），
  // 旧代码只认数组 → 永远解析不到默认模型，generateText 会抛「未配置默认模型」。
  const raw = c['llm-pi-ai']?.providers
  const list: ProviderShape[] = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === 'object'
      ? Object.entries(raw).map(([id, p]) => ({ id, ...p }))
      : []
  for (const p of list) {
    const provider = typeof p?.id === 'string' && p.id !== '' ? p.id : ''
    const model = typeof p?.model === 'string' && p.model !== ''
      ? p.model
      : typeof p?.default === 'string' && p.default !== ''
        ? p.default
        : Array.isArray(p?.models) && typeof p.models[0]?.id === 'string'
          ? p.models[0].id
          : ''
    if (provider !== '' && model !== '') return { provider, model }
  }
  return { provider: '', model: '' }
}

/**
 * 解析默认 provider/model（2026-11-13 调整优先级）：
 *   DSH `agentDefaultModel` 服务（动态真源）→ config 最佳努力 → env 启动快照 → 留空。
 *
 * env 由 dev-all 在启动时注入（当时为绕开「装配期服务未就绪」），过去排在第一位，
 * 结果把设置页运行时改的主模型**永久挡住**了：后台链路永远打启动那一刻的模型。
 * 现在服务优先、env 只作服务尚未 provide 时的兜底，两者在稳态下取值一致。
 */
function resolveDefaultModel(ctx: PluginContext): { provider: string; model: string } {
  const envProvider = process.env.DASEP_OFFICE_LLM_PROVIDER ?? ''
  const envModel = process.env.DASEP_OFFICE_LLM_MODEL ?? ''
  // 2026-11-09 实跑：DSH 官方服务 `agentDefaultModel`（`@deepseek-ai/dsh-agent-default-model`
  // 在 `super(ownerContext, 'agentDefaultModel')` 注册），`currentSelection()` 直接返回
  // {provider, model}，正是 `settings/describe` 里 ns=agent-default-model 的 value。
  // 旧实现去猜 `ctx.get('config')` 的对象形状（agent-default-model / llm-pi-ai.providers），
  // 实测该 config 里根本没有这些键 → 默认模型恒为空 → generateText 抛「未配置默认模型」，
  // 群聊 Router 与长期记忆蒸馏一起静默失效。
  // 隔离域下 `ctx.get` 可能读不到 root 提供的服务（同 resolveLlmService 的四种读法），
  // 逐个试：ctx.get → root.get → ctx 属性直读。注意 cordis 属性未 inject 会 throw，必须 try。
  const reads: (() => unknown)[] = [
    () => ctx.get?.('agentDefaultModel'),
    () => ctx.root?.get?.('agentDefaultModel'),
    () => (ctx as { agentDefaultModel?: unknown }).agentDefaultModel,
  ]
  for (const read of reads) {
    try {
      const adm = read() as { currentSelection?: () => { provider?: string; model?: string } } | undefined
      const sel = adm?.currentSelection?.()
      if (typeof sel?.provider === 'string' && sel.provider !== '' && typeof sel.model === 'string' && sel.model !== '') {
        return { provider: sel.provider, model: sel.model }
      }
    } catch {
      // 该策略不可用 —— 递进里的预期失败，静默试下一条。
    }
  }
  let config: unknown
  try {
    config = ctx.get?.('config') ?? ctx.root?.get?.('config')
  } catch {
    config = undefined
  }
  const probed = probeDefaultModel(config)
  if (probed.provider !== '' && probed.model !== '') return probed
  // 服务与 config 都读不到（装配早期 / 服务未 provide）→ 用 dev-all 注入的启动快照兜底。
  return { provider: envProvider, model: envModel }
}

/** 把全部 office 工具注册进 ctx.tools；registry 缺失时安全 no-op。 */
function registerAll(ctx: PluginContext): void {
  const registry = ctx.tools
  if (registry === undefined || typeof registry.register !== 'function') {
    log().warn('office tools: ctx.tools 不可用（非 DSH 进程），跳过工具注册', {
      where: `${WHERE.file}#registerAll`,
    })
    return
  }
  const tools = officeTools()
  let registered = 0
  // 按技能分组注册：每个工具绑所属技能的 `when` 准入条件——仅本会话激活了该技能才 admitted。
  // 未激活 → when=false，不进 admitted 快照，模型看不到（等效隐藏，且不受 restrict 快照时序限制）。
  for (const [skillId, group] of Object.entries(officeToolGroups)) {
    const when = skillToolWhen(skillId)
    for (const tool of group) {
      try {
        registry.register(withAudit(tool), { when })
        registered += 1
      } catch (error) {
        logCatch(log(), { ...WHERE, fn: 'register' }, error, { tool: tool.name })
      }
    }
  }
  log().info(`office tools: 已注册 ${registered}/${tools.length} 个基础办公工具`, {
    where: `${WHERE.file}#registerAll`,
  })
}

/**
 * cordis 装配入口。
 *
 * ⚠️ **不能在 apply 顶层直接读 `ctx.tools`**：cordis 是 Proxy，未 inject 时读 service 会直接抛
 * `cannot get property "tools" without inject`（与 dasep-skill-guard 踩过的坑同源）——apply 一旦
 * 抛错，cordis 整个跳过本插件，42 个工具一个都注册不上（2026-10-18 /doc-write 只见 8 个 base
 * 工具、模型退回去调 base write 的根因）。
 *
 * 与 skill-guard 同款懒注入：用 `ctx.inject(['tools'], cb)` 等 tools 服务就绪后再注册；不在顶层
 * `export const inject = ['tools']`（那样若本文件被误挂到 host MiniContext 会永不激活，且让
 * LLM 注入段也跟着等）。LLM 注入走 `ctx.get('llm')`（不读 service 属性，安全）先做，工具注册
 * 段单独等 tools。
 */
export function apply(ctx?: PluginContext): void {
  if (ctx === undefined) return
  const c = ctx as { inject?: (deps: string[], cb: (scoped: PluginContext) => void) => void }

  /** 缓存已解析到的 llm 服务：默认模型服务晚就绪时，第二次补配即使读不到 llm 也能重建完整 cfg。 */
  let wiredLlm: LlmService | undefined
  /** 把 llm 服务喂给内容型工具（同时也供员工模块蒸馏 / 群聊 Router 用）；返回是否成功。 */
  const wireLlm = (scope: PluginContext): boolean => {
    const llm = resolveLlmService(scope) ?? wiredLlm
    if (llm === undefined) return false
    wiredLlm = llm
    const { provider, model } = resolveDefaultModel(scope)
    /**
     * 2026-11-13：主模型动态解析器。`resolveDefaultModel` 优先读 DSH
     * `agentDefaultModel.currentSelection()`（设置页「模型与智能」改主模型即时生效），
     * 不再让 apply 时的快照把后台链路锁死在启动那刻的模型上。
     * 同一份解析器注册给数字员工模块：员工没设置模型时，其会话装配与后台任务都回落到这里。
     */
    const defaultModelRef = (): { provider: string; model: string } | null => {
      const r = resolveDefaultModel(scope)
      return r.provider !== '' && r.model !== '' ? r : null
    }
    // ⚠️ 必须包一层箭头：DSH `LlmRuntime.stream` 内部走 `this.streamWithRegistration`，
    //    直接把方法解绑挂到 call 上会丢 this，调用时必崩。
    configureLlm({
      call: { stream: (options) => llm.stream(options) },
      defaultProvider: provider,
      defaultModel: model,
      defaultModelRef,
    })
    registerGlobalDefaultModelResolver(defaultModelRef)
    log().info('office tools: 已注入 LLM 服务' + (provider ? `（默认模型 ${provider}/${model}）` : '（未解析到默认模型，内容型工具需参数显式传 provider/model）'), {
      where: `${WHERE.file}#apply`,
    })
    return true
  }

  // 2026-11-09 实跑发现：apply 时 llm 服务常常还没 provide，四种读法全落空 →
  // `configureLlm` 从未执行，长期记忆蒸馏一直报「LLM 服务尚未就绪」、群聊 Router 也返回 null。
  // 先即时尝试，再按 cordis 懒注入等 llm 就绪补一次（同 tools 的等待口径）。
  if (!wireLlm(ctx) && typeof c.inject === 'function') {
    try {
      c.inject(['llm'], (scoped) => { wireLlm(scoped) })
      log().warn('office tools: apply 时未解析到 llm 服务，已挂懒注入等待 llm 就绪', {
        where: `${WHERE.file}#apply`,
      })
    } catch (error) {
      log().warn('office tools: 未解析到 llm 服务，内容型工具调用会报错', {
        where: `${WHERE.file}#apply`, error: String(error),
      })
    }
  } else if (!llmReady()) {
    log().warn('office tools: 未解析到 llm 服务，内容型工具（summary/write/translate/minutes）调用会报错', {
      where: `${WHERE.file}#apply`,
    })
  }

  // 默认模型服务可能比 llm 晚 provide：再挂一次懒注入，等 `agentDefaultModel` 就绪后用
  // 完整默认模型重新 configureLlm（wireLlm 幂等，重复调用只是覆盖 cfg）。
  // 少了这一拍，13:25 那次重启只注入了 llm、默认模型仍为空 → generateText 恒抛
  // 「未配置默认模型」，群聊 Router 与长期记忆蒸馏一起静默失效。
  if (typeof c.inject === 'function') {
    try {
      c.inject(['agentDefaultModel'], (scoped) => { wireLlm(scoped) })
    } catch {
      // 该 DSH 版本未注册此服务名 → 保留上面的 config 兜底结果，不阻断工具注册。
    }
  }

  // 懒注入 tools：等服务就绪再注册；inject 不可用时兜底直读（DSH base 可能已 provide）。
  if (typeof c.inject === 'function') {
    c.inject(['tools'], (scoped) => {
      if (!llmReady()) wireLlm(scoped) // tools 就绪时 llm 大概率也已 provide，再补一次
      try { registerAll(scoped) } catch (error) {
        logCatch(log(), { ...WHERE, fn: 'inject.registerAll' }, error)
      }
    })
    return
  }
  try {
    registerAll(ctx)
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'apply.fallback' }, error, {
      reason: '兜底直读 ctx.tools 失败，工具未注册',
    })
  }
}

// 供外部冒烟/测试断言 llm 注入状态。
export { llmReady }
