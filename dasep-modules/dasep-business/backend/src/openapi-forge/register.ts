/**
 * openapi-forge 工具注册（dasep-business 模块版）。
 *
 * 替代桌面 `dasep-desktop/host/dasep-openapi-forge-tools.ts`：
 * 把「契约生产 7 工具 + 连接器管理 4 工具」直接注册进 DSH `ctx.tools`，并在启动时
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
import { forgeAllTools } from './index.ts'
import { restoreForgeOpTools, setForgeToolRegistry, setOpToolGate, type ToolRegistry } from './connector.ts'
import { activeSession } from './session.ts'
import { applyForgeConfig } from './config.ts'
import { type ForgeToolDefinition } from './types.ts'

const WHERE = { file: 'dasep-business/backend/src/openapi-forge/register.ts', fn: 'registerForgeModuleTools' }
/** 技能对外承诺的工具数：契约生产 7（含导入）+ 连接器管理 4。改工具集必须同步改这里。 */
const EXPECTED_TOOL_COUNT = 11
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
 * 从 agent 上下文取**对话工作空间**（DSH `SessionHeader.cwd`）。
 *
 * 这就是用户在聊天里选的那个工作空间（如 `dasepWorkSpace`）——技能产出的所有
 * 临时数据与契约草稿都写在这下面，**不写代码仓库根目录**。
 */
function workspaceOf(agent: unknown): string {
  if (agent === null || typeof agent !== 'object') return ''
  const a = agent as { session?: { header?: { cwd?: unknown } } }
  const cwd = a.session?.header?.cwd
  return typeof cwd === 'string' ? cwd : ''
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

/**
 * 录制闸门：正常要技能准入，但**只要场上还有录制会话没关**就放行。
 *
 * ★ 2026-11-18 实机事故：录制中途某一轮没有显式 `/openapi-forge`（或那轮被上游限流打断），
 *   技能引用就丢了，`openapi_record_stop` 从模型可见清单里消失 —— 用户明明还在录，却「停不下来」，
 *   最后只能人关浏览器，录制器僵在后台占着会话。录制开始/停止这两件事必须永远够得着。
 *   其它工具（含已部署系统的 op 工具）仍只认技能准入，不放宽。
 */
function recordGateWhen(skillId: string): (context: { agent?: unknown }) => boolean {
  const bySkill = skillToolWhen(skillId)
  return (context: { agent?: unknown }): boolean => bySkill(context) || activeSession() !== undefined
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
      // 宿主注入会话工作空间：产物一律写「当前对话用户选的工作空间」，不是进程 cwd
      const sessionWorkspace = workspaceOf((exec as { agent?: unknown } | undefined)?.agent)
      const merged =
        sessionWorkspace !== ''
          ? { ...(exec ?? {}), workspaceDir: sessionWorkspace }
          : exec
      return tool.execute(args, merged)
    },
  }
}

/**
 * 装配前校验：不合格的工具集**一个都不注册**。
 * 返回问题清单（空 = 可装配）。抽成纯函数是为了能单测这条「十一件或零件」的口径。
 */
export function validateForgeToolSet(tools: ForgeToolDefinition[]): string[] {
  const problems: string[] = []
  if (tools.length !== EXPECTED_TOOL_COUNT) problems.push(`工具数 ${tools.length} ≠ ${EXPECTED_TOOL_COUNT}`)
  const seen = new Set<string>()
  for (const tool of tools) {
    if (!tool?.name) problems.push('存在无名工具')
    else if (seen.has(tool.name)) problems.push(`工具重名 ${tool.name}`)
    else seen.add(tool.name)
    if (typeof tool?.execute !== 'function') problems.push(`工具 ${tool?.name ?? '?'} 缺 execute`)
    if (tool?.parameters === undefined) problems.push(`工具 ${tool?.name ?? '?'} 缺 parameters（模型无法调用）`)
  }
  return problems
}

/**
 * 注册全部 openapi-forge 工具 —— **十一件一起上，或一个都不上**。
 *
 * 为什么要求原子装配：`openapi_build_spec` 产出的契约要靠连接器四件套
 * （deploy / credential / list / remove）才能真正变成可用的 DSH 工具。
 * 只挂 6 个的话，模型走到「部署」这一步会发现工具不存在，前面五步全白做；
 * 而这批工具都绑同一个 `when`（技能准入），少挂几个用户根本察觉不到。
 * 所以先做一次定义级校验（数量 / 重名 / 缺 execute），任何一条不过就直接不注册。
 *
 * 启动时另恢复已部署系统的 op 工具（同 when；不绑则部署过一次就永久常驻 wire）。
 */
export function registerForgeModuleTools(ctx: { tools?: ToolRegistry }): void {
  const registry = ctx.tools
  if (registry === undefined || typeof registry.register !== 'function') {
    log().warn('openapi-forge tools: ctx.tools 不可用（非 DSH 进程），跳过工具注册', { where: `${WHERE.file}#registerForgeModuleTools` })
    return
  }

  // ① 先组装 + 校验，任何一项不合格都不动 registry
  let tools: ForgeToolDefinition[]
  try {
    tools = forgeAllTools()
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'forgeAllTools' }, error)
    log().error('openapi-forge tools: 工具装配抛错，本次一个都不注册', { where: `${WHERE.file}#registerForgeModuleTools` })
    return
  }

  const problems = validateForgeToolSet(tools)
  if (problems.length > 0) {
    log().error(`openapi-forge tools: 装配校验未通过，一个都不注册 —— ${problems.join('；')}`, {
      where: `${WHERE.file}#registerForgeModuleTools`,
    })
    return
  }

  setForgeToolRegistry(registry)

  const when = skillToolWhen('openapi-forge')
  const whenRecording = recordGateWhen('openapi-forge')
  // ★ 恢复出来的 op 工具必须与上面这批工具共用同一个准入闸门：部署过连接器后
  //   「没手动使用技能却常驻 wire」是用户口径明令禁止的（2026-11-14）。
  setOpToolGate(when)

  let registered = 0
  for (const tool of tools) {
    // 录制开始 / 停止这两个入口在录制进行中必须永远可见（见 recordGateWhen 的注释）
    const gate = tool.name === 'openapi_record_start' || tool.name === 'openapi_record_stop' ? whenRecording : when
    try {
      registry.register(withAudit(withConfig(tool)), { when: gate })
      registered += 1
    } catch (error) {
      // registry 无撤销接口：中途失败无法回滚，只能把「装配不完整」喊出来，别让用户以为齐了
      logCatch(log(), { ...WHERE, fn: 'register' }, error, { tool: tool.name })
      log().error(`openapi-forge tools: ${tool.name} 注册失败，装配不完整（已成功 ${registered}/${tools.length}）`, {
        where: `${WHERE.file}#registerForgeModuleTools`,
      })
    }
  }

  // 重启后恢复已部署系统的 op 工具（不绑 when，始终可用）
  try {
    restoreForgeOpTools()
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'restoreForgeOpTools' }, error)
  }

  log().info(`openapi-forge tools: 已注册 ${registered}/${tools.length} 个工具（契约生产 7 + 连接器管理 4，另含已部署 op 工具恢复）`, {
    where: `${WHERE.file}#registerForgeModuleTools`,
  })
}

