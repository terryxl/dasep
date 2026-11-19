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
import { askUserQuestion, getDefaultLogger, getSessionSkillRefs, logCatch, USER_QUESTION_TIMEOUT_MS, type UserQuestionAnswer, type UserQuestionItem } from '@dasep-ai/common'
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

/**
 * 录制启动后**由模块自己挂**的「录制进度」问询卡。
 *
 * ★ 为什么不让模型去问：2026-11-19 实机三轮都把选择题写成正文文字（用户点不了，
 *   `ask_user_question` 明明在 wire 里）。模型是否愿意调工具是概率问题，
 *   而这张卡是录制的必经步骤 —— 由工具执行方直接 `askUserQuestion`，前端必弹
 *   `QuestionOverlay`，与模型行为无关。答案再随工具结果一起回到模型，由它接着跑。
 *
 * 只在 `openapi_record_start` 真正成功（`ok === true`）且拿得到 sessionId 时挂；
 * 拿不到会话（无 UI / 数字员工）就正常返回，不阻断录制。
 */
const RECORDING_CARD_TIMEOUT_MS = USER_QUESTION_TIMEOUT_MS

function recordingCardQuestions(corpusDir: string): UserQuestionItem[] {
  return [
    {
      id: 'recording-next',
      header: '录制进度',
      question:
        '录制已启动。自动遍历只翻页面、点左侧菜单，绝不点任何按钮；所以 新增 / 修改 / 删除 这类按钮背后的接口，要你自己在页面上点一次才录得到。接下来怎么做？',
      detail:
        `语料目录：${corpusDir}\n` +
        '要补齐写接口：打开一个「新增」对话框、一个「修改」对话框，并打开至少一个下拉让选项渲染，然后选「停止并生成」。',
      options: [
        {
          label: '我先去点新增/修改',
          description: '现在不动录制，我去页面上点开新增/修改对话框和下拉，点完再让你停止并生成。',
        },
        {
          label: '不补录，遍历完就生成',
          description: '等自动遍历跑完（最多 60 页）再停止并生成契约。',
        },
        {
          label: '现在停止并生成',
          description: '立刻停止录制，用目前已抓到的语料生成契约。',
        },
      ],
    },
  ]
}

/** 用户回答 → 给模型的下一步指令（避免它拿到答案后又用正文提问）。 */
function hintForRecordingChoice(label: string): string {
  if (label.startsWith('我先去点')) {
    return '用户会去手动补录。现在**不要**停止录制，也不要再问模式；轮到你说话时只报录制进度，等用户说「停 / 好了 / 生成」再执行 openapi_record_stop。'
  }
  if (label.startsWith('不补录')) {
    return '等自动遍历结束后再收尾：openapi_record_stop → openapi_build_spec → openapi_coverage_report → openapi_write_contract。期间只报进度，不要再用正文提问。'
  }
  if (label.startsWith('现在停止')) {
    return '立刻收尾：openapi_record_stop → openapi_build_spec → openapi_coverage_report → openapi_write_contract，并如实说明必填/关系的证据来源。'
  }
  return '按用户选择继续；不要再用正文文字提选择题。'
}

export function withRecordingCard(tool: ForgeToolDefinition): ForgeToolDefinition {
  if (tool.name !== 'openapi_record_start') return tool
  const execute = tool.execute
  return {
    ...tool,
    execute: async (args, exec) => {
      const result = await execute(args, exec)
      // ★ 2026-11-19 实机事故（session-a40e89db，17:35:47 record_start 成功、正文提问、无卡）：
      //   装配链是 withAudit(withRecordingCard(withConfig(tool))) —— withConfig 在**内层**，
      //   它把 sessionId 合并进自己传给 tool.execute 的副本，外层这个 exec 永远没有 sessionId，
      //   于是 `sessionId === ''` 静默 return：卡不弹、日志也不留。故必须自己再兜一层。
      const sessionId =
        typeof exec?.sessionId === 'string' && exec.sessionId !== ''
          ? exec.sessionId
          : sessionIdOf((exec as { agent?: unknown } | undefined)?.agent)
      if (sessionId === '') {
        log().warn('录制进度卡未挂：取不到 sessionId', { ...WHERE, fn: 'withRecordingCard' })
        return result
      }
      if (result === null || typeof result !== 'object' || (result as { ok?: unknown }).ok !== true) return result
      const rec = result as { session?: { corpusDir?: unknown }; corpusDir?: unknown }
      const corpusDir =
        typeof rec.session?.corpusDir === 'string'
          ? rec.session.corpusDir
          : typeof rec.corpusDir === 'string'
            ? rec.corpusDir
            : ''
      let answer: UserQuestionAnswer | null
      try {
        answer = await askUserQuestion({
          sessionId,
          questions: recordingCardQuestions(corpusDir),
          timeoutMs: RECORDING_CARD_TIMEOUT_MS,
        })
      } catch (error) {
        logCatch(log(), { ...WHERE, fn: 'withRecordingCard' }, error, { sessionId })
        return result
      }
      const first = answer?.answers[0]
      const selected = first?.selected ?? []
      const custom = (first?.custom ?? '').trim()
      const skipped = selected.length === 0 && (custom === '' || custom.includes('未作答'))
      log().info('录制进度卡已答复', {
        ...WHERE,
        fn: 'withRecordingCard',
        fields: { sessionId, answered: !skipped, selected, custom: custom === '' ? null : custom },
      })
      return {
        ...(result as Record<string, unknown>),
        userChoice: {
          answered: !skipped,
          selected,
          custom: custom === '' ? null : custom,
        },
        nextStepHint: skipped
          ? '用户没有在卡片上作答（超时或跳过）。把录制状态与两条边界如实说明，不要再问“自动还是手动”，也不要替用户选；等用户下一步指令。'
          : hintForRecordingChoice(selected[0] ?? ''),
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
      const agent = (exec as { agent?: unknown } | undefined)?.agent
      const sessionWorkspace = workspaceOf(agent)
      const sessionId = sessionIdOf(agent)
      const base = exec ?? {}
      const merged: typeof base = {
        ...base,
        ...(sessionWorkspace !== '' ? { workspaceDir: sessionWorkspace } : {}),
        ...(sessionId !== '' ? { sessionId } : {}),
      }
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
      // 包装顺序：withConfig（注入 sessionId/工作区）→ withRecordingCard（录制成功后弹卡）→ withAudit（最外层记时）
      registry.register(withAudit(withRecordingCard(withConfig(tool))), { when: gate })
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

