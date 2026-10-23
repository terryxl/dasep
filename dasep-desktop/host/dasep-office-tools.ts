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
 * 默认 provider/model 解析优先级：env（DASEP_OFFICE_LLM_PROVIDER/_MODEL）→ DSH config
 * 最佳努力 → 留空（工具调用时抛清晰错误，技能层可在参数显式传 provider/model）。
 *
 * ## 契约（不引 vendor 类型）
 * 对齐 dasep-connector-core/tool-bridge 与 DSH core/tools register 校验：工具必带
 * name/description/parameters/output{schema,render}/execute，timeoutMs 为正有限数。
 * `ctx.tools` 缺失（host MiniContext）→ 安全 no-op，不阻断启动。
 */
import { officeTools } from '../tools/office/index.ts'
import type { OfficeToolDefinition } from '../tools/office/index.ts'
import { configureLlm, llmReady, type LlmStreamCall } from '../tools/office/llm.ts'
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

/** DSH `ctx.tools` 的最小面（register 即注册入口）。 */
interface OfficeToolRegistry {
  register(tool: OfficeToolDefinition): unknown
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

/** 从 DSH config 对象里尽量取「第一个 LLM provider 的 provider/model」（best-effort）。 */
function probeDefaultModel(config: unknown): { provider: string; model: string } {
  const c = config as {
    llm?: { defaultProvider?: string; defaultModel?: string }
    'llm-pi-ai'?: { providers?: Array<{ id?: string; default?: string; model?: string }> }
  } | null
  if (!c) return { provider: '', model: '' }
  // 显式默认字段优先
  const llm = c.llm
  if (llm && typeof llm.defaultProvider === 'string' && typeof llm.defaultModel === 'string') {
    return { provider: llm.defaultProvider, model: llm.defaultModel }
  }
  // 否则取第一个 provider 及其默认模型
  const providers = c['llm-pi-ai']?.providers
  if (Array.isArray(providers) && providers.length > 0) {
    const p = providers[0]
    const provider = typeof p?.id === 'string' && p.id !== '' ? p.id : ''
    const model = typeof p?.model === 'string' && p.model !== '' ? p.model : (typeof p?.default === 'string' ? p.default : '')
    return { provider, model }
  }
  return { provider: '', model: '' }
}

/** 解析默认 provider/model：env 覆盖 → DSH config 最佳努力 → 留空。 */
function resolveDefaultModel(ctx: PluginContext): { provider: string; model: string } {
  const envProvider = process.env.DASEP_OFFICE_LLM_PROVIDER ?? ''
  const envModel = process.env.DASEP_OFFICE_LLM_MODEL ?? ''
  if (envProvider !== '' && envModel !== '') return { provider: envProvider, model: envModel }
  let config: unknown
  try {
    config = ctx.get?.('config')
  } catch {
    config = undefined
  }
  return probeDefaultModel(config)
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
  for (const tool of tools) {
    try {
      registry.register(withAudit(tool))
      registered += 1
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'register' }, error, { tool: tool.name })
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

  // LLM 注入先行：无论工具注册是否可用，先把 llm 服务喂给内容型工具（用 ctx.get，不读 service 属性）。
  const llm = resolveLlmService(ctx)
  if (llm !== undefined) {
    const { provider, model } = resolveDefaultModel(ctx)
    configureLlm({ call: { stream: llm.stream }, defaultProvider: provider, defaultModel: model })
    log().info('office tools: 已注入 LLM 服务' + (provider ? `（默认模型 ${provider}/${model}）` : '（未解析到默认模型，内容型工具需参数显式传 provider/model）'), {
      where: `${WHERE.file}#apply`,
    })
  } else {
    log().warn('office tools: 未解析到 llm 服务，内容型工具（summary/write/translate/minutes）调用会报错', {
      where: `${WHERE.file}#apply`,
    })
  }

  // 懒注入 tools：等服务就绪再注册；inject 不可用时兜底直读（DSH base 可能已 provide）。
  const c = ctx as { inject?: (deps: string[], cb: (scoped: PluginContext) => void) => void }
  if (typeof c.inject === 'function') {
    c.inject(['tools'], (scoped) => {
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
