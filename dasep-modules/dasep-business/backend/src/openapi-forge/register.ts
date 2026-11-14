/**
 * openapi-forge 工具注册（dasep-business 模块版）。
 *
 * 替代桌面 `dasep-desktop/host/dasep-openapi-forge-tools.ts`：
 * 把「契约生产 6 工具 + 连接器管理 4 工具」直接注册进 DSH `ctx.tools`，并在启动时
 * 恢复已部署系统的 op 工具（restoreForgeOpTools）。不再走 skill-pack 排除判断 /
 * syncMcpPatchFile 子进程那套桌面专属逻辑——技能随模块自动注册（dasep-module-skills），
 * 工具准入用 `when`（仅 openapi-forge 技能在该会话激活时才 admitted，与桌面语义一致）。
 *
 * 每次调用前热读配置（readForgeConfig → applyForgeConfig），设置页改了即时生效；
 * 每次调用落审计（只记元信息，不落参数值）。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getDefaultLogger, getSessionSkillRefs, logCatch } from '@dasep-ai/common'
import { readForgeConfig } from '@dasep-ai/storage'
import { forgeTools } from './index.ts'
import { forgeConnectorTools, restoreForgeOpTools, setForgeToolRegistry, setOpToolGate, type ToolRegistry } from './connector.ts'
import { applyForgeConfig } from './config.ts'
import { type ForgeToolDefinition } from './types.ts'

const WHERE = { file: 'dasep-business/backend/src/openapi-forge/register.ts', fn: 'registerForgeModuleTools' }
const log = () => getDefaultLogger('dasep-business-forge-tools')

/** 审计日志路径：~/.dasep/logs/openapi-forge-audit.log（append-only，随目录自动建）。 */
const AUDIT_LOG = join(homedir(), '.dasep', 'logs', 'openapi-forge-audit.log')

function appendForgeAudit(entry: { tool: string; status: 'ok' | 'error'; argsKeys: string[]; ms: number; error?: string }): void {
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
    log().warn('openapi-forge tools: 审计落盘失败', { ...WHERE, fn: 'appendForgeAudit', error: String(error) })
  }
}

/** 给工具执行套审计包装。 */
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
          tool: tool.name,
          status: 'error',
          argsKeys,
          ms: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}

/** 从 agent 上下文取 sessionId（与桌面 dasep-capability#sessionIdOf 同口径）。 */
function sessionIdOf(agent: unknown): string {
  if (agent === null || typeof agent !== 'object') return ''
  const a = agent as { id?: unknown; session?: { id?: unknown } }
  if (typeof a.id === 'string' && a.id !== '') return a.id
  return typeof a.session?.id === 'string' ? a.session.id : ''
}

/**
 * 技能工具的 `when` 准入条件（DSH `tools.register(def, { when })`，resolve 每轮实时调用）。
 * 仅当 openapi-forge 技能在该会话激活时才 admitted（模型可见）；未激活则隐藏。
 */
function skillToolWhen(skillId: string): (context: { agent?: unknown }) => boolean {
  return (context: { agent?: unknown }): boolean => {
    const sid = sessionIdOf(context?.agent)
    return getSessionSkillRefs(sid).includes(skillId)
  }
}

/** 每次执行前热读配置（设置页改了即时生效，不缓存不监听）。 */
function refreshForgeConfig(): void {
  try {
    applyForgeConfig(readForgeConfig())
  } catch (error) {
    log().warn('openapi-forge tools: 读取 forge 配置失败，沿用上一次值', {
      ...WHERE,
      fn: 'refreshForgeConfig',
      error: String(error),
    })
  }
}

function withConfig(tool: ForgeToolDefinition): ForgeToolDefinition {
  return {
    ...tool,
    execute: async (args, exec) => {
      refreshForgeConfig()
      return tool.execute(args, exec)
    },
  }
}

/**
 * 注册全部 openapi-forge 工具：
 *  - 契约生产 6 工具 + 连接器管理 4 工具（绑 openapi-forge 技能 when 准入）
 *  - 启动时恢复已部署系统的 op 工具（同上，绑同一份 when；不绑则部署过一次就永久常驻 wire）
 * registry 缺失（非 DSH 进程）→ 安全 no-op。
 */
export function registerForgeModuleTools(ctx: { tools?: ToolRegistry }): void {
  const registry = ctx.tools
  if (registry === undefined || typeof registry.register !== 'function') {
    log().warn('openapi-forge tools: ctx.tools 不可用（非 DSH 进程），跳过工具注册', { where: `${WHERE.file}#registerForgeModuleTools` })
    return
  }

  setForgeToolRegistry(registry)

  const when = skillToolWhen('openapi-forge')
  // ★ 恢复出来的 op 工具必须与上面这批工具共用同一个准入闸门：部署过连接器后
  //   「没手动使用技能却常驻 wire」是用户口径明令禁止的（2026-11-14）。
  setOpToolGate(when)
  let registered = 0

  for (const tool of forgeTools()) {
    try {
      registry.register(withAudit(withConfig(tool)), { when })
      registered += 1
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'register' }, error, { tool: tool.name })
    }
  }

  for (const tool of forgeConnectorTools()) {
    try {
      registry.register(withAudit(withConfig(tool)), { when })
      registered += 1
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'register' }, error, { tool: tool.name })
    }
  }

  // 重启后恢复已部署系统的 op 工具（不绑 when，始终可用）
  try {
    restoreForgeOpTools()
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'restoreForgeOpTools' }, error)
  }

  log().info(`openapi-forge tools: 已注册 ${registered} 个工具（契约生产 6 + 连接器管理 4，另含已部署 op 工具恢复）`, {
    where: `${WHERE.file}#registerForgeModuleTools`,
  })
}
