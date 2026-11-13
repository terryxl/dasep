/**
 * dasep-openapi-forge-tools —— 把 tools/openapi-forge 的 6 个工具注册进 DSH `ctx.tools`（DSH 进程侧桥）。
 *
 * ## 为什么必须挂这
 * 工具注册面 `ctx.tools` 只存在于 DSH 进程；dasep.patch.yml 的插件跑在 dasep-host
 * （MiniContext 无 ctx.tools）。故本桥与 dasep-office-tools / dasep-skill-guard 同进程。
 *
 * ## 与技能的关系
 * 技能 = `assets/openapi-forge/SKILL.md`（`/openapi`，`disable-model-invocation: true`：
 * **只能用户手动触发**）。工具名与 SKILL.md 的 allow_tools 一一对应，供 skill-guard 运行时过滤。
 *
 * ## 副作用与风险
 * 本组工具会起有界面的浏览器、以用户身份旁观抓包（`openapi_record_start`）。因此：
 *  - 技能侧禁用模型自动触发（见 SKILL.md frontmatter）；
 *  - 每次调用都落审计（工具名 / 参数键 / 耗时 / 状态，**不落正文**）；
 *  - LLM 增强阶段（尚未落地）要复用 tools/office/llm.ts 的 configureLlm，届时再补注入。
 *
 * ## 契约（不引 vendor 类型）
 * 对齐 DSH core/tools register 校验：工具必带 name/description/parameters/output{schema,render}/execute，
 * timeoutMs 为正有限数。`ctx.tools` 缺失（host MiniContext）→ 安全 no-op，不阻断启动。
 */
import { forgeTools } from '../tools/openapi-forge/index.ts'
import { skillToolWhen } from './dasep-skill-pack-index.ts'
import { setLlmPort } from '../tools/openapi-forge/llm.ts'
import { applyForgeConfig } from '../tools/openapi-forge/config.ts'
import { generateText } from '../tools/office/llm.ts'
import type { ForgeToolDefinition } from '../tools/openapi-forge/index.ts'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { readDesktopConfigRaw } from '@dasep-ai/storage'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dasep-openapi-forge-tools'
const WHERE = { file: 'dasep-desktop/host/dasep-openapi-forge-tools.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-openapi-forge-tools')

/** 审计日志路径：~/.dasep/logs/openapi-forge-audit.log（append-only，随目录自动建）。 */
const AUDIT_LOG = join(homedir(), '.dasep', 'logs', 'openapi-forge-audit.log')

/** 写一条审计（只记元信息：工具名 / 时间 / 参数键 / 耗时 / 状态，不落参数值）。 */
function appendForgeAudit(entry: {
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
      src: 'openapi-forge',
      tool: entry.tool,
      status: entry.status,
      argsKeys: entry.argsKeys,
      ms: entry.ms,
      ...(entry.error ? { error: entry.error } : {}),
    })
    appendFileSync(AUDIT_LOG, line + '\n')
  } catch (error) {
    // 审计失败不应阻断工具本体：静默降级，仅记一条 warn。
    log().warn('openapi-forge tools: 审计落盘失败', { ...WHERE, fn: 'appendForgeAudit', error: String(error) })
  }
}

/** 给工具执行套审计包装：记录每次调用的元信息。 */
function withAudit(tool: ForgeToolDefinition): ForgeToolDefinition {
  const execute = tool.execute
  return {
    ...tool,
    execute: async (args, exec) => {
      const started = Date.now()
      const argsKeys = args !== null && typeof args === 'object' ? Object.keys(args as Record<string, unknown>) : []
      try {
        const result = await execute(args, exec)
        appendForgeAudit({ tool: tool.name, status: 'ok', argsKeys, ms: Date.now() - started })
        return result
      } catch (error) {
        appendForgeAudit({
          tool: tool.name, status: 'error', argsKeys, ms: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}

/** DSH `ctx.tools` 的最小面（register 即注册入口；options.when = 步骤准入条件）。 */
interface ForgeToolRegistry {
  register(tool: ForgeToolDefinition, options?: { when?: (context: { agent?: unknown }) => boolean }): unknown
}

/** apply 收到的 cordis 上下文（只声明用到的面）。 */
interface PluginContext {
  tools?: ForgeToolRegistry
}

// ─────────────────────────────────────────────────────────────
// 可插拔：技能没装 / 被 `/` 菜单排除时，这 6 个工具**不上 wire**
//
// 只靠 skill-guard 运行时拦是不够的：工具注册在 wire 上，模型就能直接点名调用。
// 「技能必须用户手动触发」因此需要在**注册阶段**就成立。
// ─────────────────────────────────────────────────────────────

function desktopRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..')
}

/** 技能可能落在两处：随包内置（assets/）或用户安装（~/.dasep/skills/）。 */
function skillCandidates(): string[] {
  return [
    join(desktopRoot(), 'assets', 'openapi-forge', 'SKILL.md'),
    join(homedir(), '.dasep', 'skills', 'openapi-forge', 'SKILL.md'),
  ]
}

/** 找 `dasep.command.yml`：环境变量 → 仓库根 → 当前工作目录。 */
function findCommandYml(): string | undefined {
  const candidates = [
    process.env.DASEP_COMMAND_YML,
    join(desktopRoot(), '..', 'dasep.command.yml'),
    join(process.cwd(), 'dasep.command.yml'),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0)
  return candidates.find((p) => existsSync(p))
}

/**
 * `dasep.command.yml` 的 excludes 是否包含本技能。
 *
 * 不引 YAML 库：该文件结构极简（`excludes:` 下的一串 `- name`），
 * 逐行扫描并跳过注释行即可；注释掉的条目等于「未排除」。
 */
function excludedByCommandYml(): boolean {
  const file = findCommandYml()
  if (!file) return false
  try {
    for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const m = /^-\s*["']?([A-Za-z0-9_-]+)["']?\s*$/.exec(line)
      if (m && m[1] === 'openapi-forge') return true
    }
  } catch (error) {
    // 读不到就当未排除：宁可多显示，也不要因为文件读失败让技能凭空消失
    log().warn('openapi-forge tools: 读取 dasep.command.yml 失败，按未排除处理', {
      ...WHERE, fn: 'excludedByCommandYml', error: String(error),
    })
  }
  return false
}

/** 技能的启用判定（注册前调用）。导出仅供自测（注册链不依赖它的导出形态）。 */
export function skillGate(): { enabled: boolean; reason: string } {
  const skill = skillCandidates().find((p) => existsSync(p))
  if (!skill) {
    return { enabled: false, reason: '技能未安装（assets/openapi-forge/SKILL.md 与 ~/.dasep/skills 下均不存在）' }
  }
  if (excludedByCommandYml()) {
    return { enabled: false, reason: 'dasep.command.yml 的 excludes 已排除 openapi-forge（等用户从菜单启用）' }
  }
  return { enabled: true, reason: '' }
}

/**
 * 每次调用前刷新一次配置。
 *
 * 设置页写的是 `config.yml` 的 `openapiForge` 键（深合并、原子落盘），这里**按调用读**，
 * 不做缓存、不监听 —— 文件很小，读一次比维护 watcher + 失效逻辑更简单可靠；
 * 用户在设置页改完立刻生效，不需要重启 DSH。
 */
function refreshForgeConfig(): void {
  try {
    applyForgeConfig(readDesktopConfigRaw()['openapiForge'])
  } catch (error) {
    // 读失败保持上一次配置：不能因为读配置出错就让工具用空配置跑
    log().warn('openapi-forge tools: 读取 openapiForge 配置失败，沿用上一次值', {
      ...WHERE, fn: 'refreshForgeConfig', error: String(error),
    })
  }
}

/** 每次执行前先热读配置，再走审计。 */
function withConfig(tool: ForgeToolDefinition): ForgeToolDefinition {
  return {
    ...tool,
    execute: async (args, exec) => {
      refreshForgeConfig()
      return tool.execute(args, exec)
    },
  }
}

/** 把全部 forge 工具注册进 ctx.tools；registry 缺失或被 gate 关闭时安全跳过。 */
function registerAll(ctx: PluginContext): void {
  const registry = ctx.tools
  if (registry === undefined || typeof registry.register !== 'function') {
    log().warn('openapi-forge tools: ctx.tools 不可用（非 DSH 进程），跳过工具注册', {
      where: `${WHERE.file}#registerAll`,
    })
    return
  }

  // 可插拔关口：技能未启用 → 一个工具都不注册（模型无从调用）
  const gate = skillGate()
  if (!gate.enabled) {
    log().info(`openapi-forge tools: 技能未启用，跳过注册（${gate.reason}）`, {
      where: `${WHERE.file}#registerAll`,
    })
    return
  }

  const tools = forgeTools()
  let registered = 0
  // 绑 `openapi-forge` 技能的 when 准入条件：仅本会话激活该技能才 admitted（其余技能工具同口径）。
  const when = skillToolWhen('openapi-forge')
  for (const tool of tools) {
    try {
      registry.register(withAudit(withConfig(tool)), { when })
      registered += 1
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'register' }, error, { tool: tool.name })
    }
  }
  log().info(`openapi-forge tools: 已注册 ${registered}/${tools.length} 个契约生产端工具`, {
    where: `${WHERE.file}#registerAll`,
  })
}

/**
 * cordis 装配入口。
 *
 * ⚠️ **不能在 apply 顶层直接读 `ctx.tools`**：cordis 是 Proxy，未 inject 时读 service 会抛
 * `cannot get property "tools" without inject`。apply 一抛，整个插件被跳过，一个工具都注册不上。
 * 故与 dasep-office-tools 同款懒注入：`ctx.inject(['tools'], cb)` 等 tools 就绪后再注册。
 *
 * 「默认不携带」已落到注册阶段（I11）：`registerAll` 先过 `skillGate()`，
 * 技能未安装或被 dasep.command.yml 排除时一个工具都不上 wire。
 */
export function apply(ctx?: PluginContext): void {
  if (ctx === undefined) return
  const c = ctx as { inject?: (deps: string[], cb: (scoped: PluginContext) => void) => void }

  // LLM 增强端口：把 office 的生成管道包成 LlmPort 注入 core。
  // core 不认 provider/model、不读配置，只认"给提示词、还文本"（守住 I10）。
  // 未配置默认模型时 generateText 会在调用时抛错，enhance 侧捕获后回退规则模式。
  try {
    setLlmPort({
      generate: ({ system, prompt, maxTokens }) => generateText({ system, prompt, maxTokens }),
    })
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'setLlmPort' }, error)
  }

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
