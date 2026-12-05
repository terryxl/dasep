/**
 * dasep-employee-assembly —— 数字员工会话的「角色 / 能力注入」（S7，docs/dasep/digital-employee.zh.md §7.1）。
 *
 * ## 它解决什么
 * 员工会话（dasep_employee_session 里的 DSH sessionId）打开后，这个会话默认只是一个普通 DSH 会话：
 * 模型不知道自己是「哪个员工」、也不知道自己能用什么工具。本插件在装配链上补三刀：
 *   - **提示词整套替换**（`system-prompt/assemble`）：识别员工会话 → **丢弃主程序任务对话的
 *     全部 sections / contexts**，改用模块自己生成的一整套（身份 / 三档权限 / 工具目录 / 技能 /
 *     设置 / 协作协议 / 状态 md，见 `domain/employee-prompt.ts`）。2026-11-01 起不再「在主程序
 *     提示词上打补丁」—— 补丁式做法的固有毛病（守则段剪不干净、权限口径在另一处维护、夹带
 *     业务表单/todo/plugin 管理等员工用不上的段）已在那个文件头详述。
 *   - **能力 restrict**（`agent/pre-step` + assemble 补刀）：员工 capabilityAllowlist 之外的工具
 *     从模型可见清单摘除（restrict + wire tools 过滤），模型只看得见白名单内的工具；
 *   - **幻觉兜底**（`tools/pre-execute`）：模型调用白名单外工具（wire 里本已不可见，只可能幻觉）
 *     → deny 并回灌「该工具不可用」合成结果，让它重新思考，不弹审批、不自动放行。
 *
 * ## 与既有插件的关系（⚠️ 关键边界）
 * - dasep-auto-tool-profile：任务复杂度轴（light/strong/chat）。本插件是**员工能力轴**。
 *   两者各自独立、最终都汇到 `agent.ctx.tools.restrict({ deny })`（vendor 合并语义，与
 *   skill-guard 同款）。assemble 补刀也是两方各自过滤 wire tools → 员工会话的可见工具 =
 *   白名单 ∩ 档位可见集（员工在 light 档下同样收缩，符合文档「能力 = 白名单 ∩ 可见集」）。
 * - dasep-skill-guard：沙箱档位轴。本插件**不碰**沙箱权限 / 审批，白名单外的工具直接不
 *   可见（不是拒绝后弹审批）；白名单内的工具走既有沙箱档位逻辑。
 *
 * ## 语义约定（common 纯函数 employeeDenyTools 的调用方侧）
 * - **白名单制，缺省即无权限**：员工能用哪些本地工具只由 `capabilityAllowlist` 决定；
 *   名单为空 = 一个本地工具都不给（`employeeDenyTools` 返回全部已注册工具作 deny），
 *   协作/派活工具（task_report / task_assign …）同样受白名单约束（2026-11-26 起），
 *   已进设置页下拉，管家默认全勾、普通员工默认勾协作面 —— 没勾就没有。
 *   （2026-11-01 收紧：旧语义「空 = 不裁 = 继承全量工具」等于漏配就放开整个本地工具面。）
 * - 非空 = 白名单，只保留名单内已注册工具。
 * - 员工状态 active 才注入；disabled / 会话查不到员工 → 不注入（fail-open 全工具），
 *   由停用流程负责 close 会话。
 *
 * ## 三处硬约束（都只对员工会话生效，**不影响主程序新建任务的对话**）
 * 1. **工作区指令不注入**：pre-step 里摘掉 `source.kind === 'agent-instructions'` 的消息
 *    （AGENTS.md / CLAUDE.md）。否则「员工 cwd 落在代码仓库」时会把仓库开发规范当系统提示吃掉。
 * 2. **提示词整套换掉**：装配结果 `sections` 全量替换为模块自己生成的那套、`contexts` 清空
 *    （主程序的 DASEP Runtime Permissions / 业务表单说明不再进员工提示）。唯一保留的外来段是
 *    `mcp:<server>` —— 那是 MCP 服务端自己下的工具说明书，属于「工具的一部分」，不是主程序文案。
 * 3. **写文件硬守卫**（pre-execute）：目标超出会话工作空间 → 拒；默认产物名且用户没让存 → 拒。
 *
 * ## 失败口径（与 dasep-auto-tool-profile / tool-hiding 同款）
 * 任何一步失败不抛、不阻断装配，只 warn 并退化（注入不上 → 员工会话退化成普通会话，
 * 模型仍可见全工具；查库失败同理 fail-open）。DB 只读、惰性打开、不建表。
 *
 * ## 归属与加载（2026-11-01 迁入模块）
 * **代码归模块**（本文件）：员工的角色/能力注入是员工自己的事，不应长期长在壳里。
 * **挂载**仍由壳侧 `dasep-desktop/host/dasep-employee-assembly.ts` 的桩转发 —— DSH 只能按
 * URL 加载壳目录下的插件文件（`{{DESKTOP_URL}}/host/…`），模块目录没有对应的 URL 面。
 *
 * 壳内 4 个纯函数依赖（`pickSideEffectVerdict` / `skillToolNames` / `sessionIdOf` /
 * `agentOfAssembleContext`）由桩**注入**（`EmployeeAssemblyDeps`），本文件不 import 任何
 * dasep-desktop 源码：模块产物是 `dist/*.js`，运行期 import 壳里的 `.ts` 解析不到；而且壳与
 * 模块不该互相 import。想彻底去掉壳侧桩，需要让加载器支持「模块自带 host 插件」。
 *
 * ⚠️ `system-prompt/assemble` 监听必须挂在**插件自身 ctx**（事件由 system-prompt 服务的 ctx
 * 派发，挂 tools scoped ctx 收不到）——见 installEmployeeAssembly 的 pluginCtx 参数。
 */

import { employeeDenyTools, effectiveEmployeeTools, narrowestSandboxMode, normalizeCapabilityAllowlist, SKILL_TOOL_NAME, buildEmployeePromptSections, DEFAULT_EMPLOYEE_CAPABILITIES, type EmployeePromptSkill } from './domain/index.ts'
import { getDefaultLogger, getSandboxMode, loadPermissionMatrix, setSandboxMode, logCatch, parseAssistantMessageEvent, mergeModelRequests, keepBaseInteractionTools, type MessageModelRequest } from '@dasep-ai/common'
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
// P1-1：群聊聊天室入库上限参数化（现读配置，与模块后端 index.ts 装配同款）。
import { getEmployeeModuleSettings } from './employee-settings-store.ts'
import { createEmployeeSessionStore, createEmployeeStore, createTeamStore, createChatStore, createAuditStore, createImBridgeStore, createLeadIntentStore, createTaskBoardStore, createSessionMessageStore, createLongConvFtsRetriever, type LongConvFtsRetriever } from './db/index.ts'
import { createAppDb, type IAppDb } from '@dasep-ai/storage'
// P1-0（方案 A 员工侧先行）：长会话统一存储（IMessageStore 实现；回复捕获点镜像 assistant 消息）。
import { createEmployeeMessageStore } from './long-conversation-store.ts'
import { toScenario } from './employee-session-service.js'
import type { IMessageStore, SessionMapKey, MemoryScope, InjectContext } from '@dasep-ai/common/long-conversation'
// P2/S30 员工协作契约（常量 + 协作协议段）：模块内零 import 纯文件。
import { EMPLOYEE_LEAD_TOOL_SET, EMPLOYEE_LEAD_TOOL_IDS, EMPLOYEE_COLLAB_TOOL_ALL, buildCollabProtocolSection, type CollabInfo } from './collab-contract.ts'
// 2026-12-04 全行业通用工作区目录约定（软约束 + 幂等骨架）。只在团队群级空间注入，
// 个人私聊空间一律不进（与「私聊与群聊内容完全隔离」同一口径）。
import { renderWorkspaceLayoutHint, scaffoldTeamWorkspaceOnce } from './workspace-layout.ts'
// P3/S31 回写通道（员工回复 → 团队聊天室）+ 方案 A 状态标记（turn/end / compact-checkpoint → 群聊终态行）。
import { flushEmployeeReplyToChat, flushTeamAgentStatus, describeAgentStatusFromTurnEnd, joinReplyStepParts, appendReplyStepDelta, type TaskTurnEndEvent, type TaskDeclineEvent } from './employee-reply.ts'
// 2026-11-26 任务执行闭环：任务会话一轮结束的钩子（实现由 index.ts 的 apply 注册，
// 这里只做转发 —— 终态信号在这里产生，重试/退池能力在模块 apply 侧）。
import { getTaskTurnEndHook } from './employee-task-attempt-hook.ts'
// 2026-12-01：员工明确拒接 → 立即回收 + 真人选人问询（实现同样在 index.ts 的 apply）。
import { getTaskDeclineHook } from './employee-task-decline-hook.ts'
// P1 状态 md（会话全局状态的**摘要层**）。注意 md 目录按 **teamId** 组织，
// 而 collabInfoFor 的 teams 是团队**名**，两者不能混用。
import { buildEmployeeStateSections, safeId, type EmployeeStateSection } from './employee-state-store.ts'
// 长期记忆·自动蒸馏（2026-11-01）：员工一轮回复落定 → 蒸馏进状态 md（群/群员工/员工）。
import { distillFromTurn, getDistillLlm } from './employee-memory-distill.ts'
// P0-5：记忆面计费归集（复用既有 auditStore 通道；摘要/蒸馏/检索事件落 dasep_audit）。
import { recordMemoryBilling, MEMORY_BILLING_ACTIONS } from './memory-billing.ts'
// 2026-11-27：工作空间按会话动态解析（与群提示词同源）；路径生成仍只认 workspace-defaults 一处真源。
import { cleanWorkspacePath, defaultEmployeeWorkspace, defaultTeamWorkspace, ensureDir } from './workspace-defaults.ts'

export const name = 'dasep-employee-assembly'

/**
 * 壳侧注入的纯函数依赖（见文件头「归属与加载」）。
 *
 * 为什么不直接 import：本文件编成 `backend/dist/employee-assembly.js` 由壳侧桩加载，
 * 运行期 import 壳里的 `.ts` 解析不到；且壳/模块互不 import 是分层底线。
 * 桩（dasep-desktop/host/dasep-employee-assembly.ts）在 apply 时把真实实现传进来。
 */
export interface EmployeeAssemblyDeps {
  /** 写文件意图判定（壳：dasep-desktop/src/lib/tool-intent.ts）。 */
  pickSideEffectVerdict(input: { toolName: string; userText: string; filePath: unknown }): {
    verdict: 'allow' | 'deny'
    reason: string
    meta: { targetBasename: string }
  }
  /** 技能声明的工具并集（壳：host/dasep-auto-tool-profile.ts，读 skill-pack.json）。 */
  skillToolNames(skillIds: readonly string[]): ReadonlySet<string>
  /** agent → 会话 id（壳：host/dasep-capability.ts）。 */
  sessionIdOf(agent: unknown): string
  /** assemble 瀑布上下文 → agent（壳：host/dasep-capability.ts）。 */
  agentOfAssembleContext(context: unknown): object | undefined
}

/** 当前注入的依赖（installEmployeeAssembly 首行赋值）。 */
let deps: EmployeeAssemblyDeps | undefined

/* 以下 4 个薄包装保持调用点写法不变；**依赖缺失时一律 fail-open**：
 *  intent 判 allow（等于不额外拦写文件）、技能/会话 id 给空值 —— 与「装配失败退化成普通会话」同口径。 */
const sessionIdOf = (agent: unknown): string => (deps === undefined ? '' : deps.sessionIdOf(agent))
const agentOfAssembleContext = (context: unknown): object | undefined =>
  deps === undefined ? undefined : deps.agentOfAssembleContext(context)
const skillToolNames = (ids: readonly string[]): ReadonlySet<string> =>
  deps === undefined ? new Set<string>() : deps.skillToolNames(ids)
const pickSideEffectVerdict: EmployeeAssemblyDeps['pickSideEffectVerdict'] = (input) =>
  deps === undefined
    ? { verdict: 'allow', reason: 'employee-assembly deps missing', meta: { targetBasename: '' } }
    : deps.pickSideEffectVerdict(input)

/* ── 员工提示词的动态素材：DSH 技能注册表 ─────────────────────────────────────── */

/**
 * DSH 插件自身 ctx（`applyEmployeeAssembly` 首行赋值）。
 *
 * 只用来**懒取** `skills` 服务：服务会晚到（插件 apply 时可能还没装好），而且 cordis 的 ctx 是
 * 惰性代理 —— 在 apply 里直接读 `ctx.skills` 会抛/拿到 undefined。所以这里存 ctx，真正取用时
 * 走 `ctx.get('skills')`（与 host 侧 dasep-skill-pack / dasep-module-skills 同款写法）。
 */
let hostCtx: unknown

/**
 * 任务会话一轮结束 → 转发给 index.ts 注册的实现（`employee-task-attempt-hook`）。
 * 未注册时静默跳过（历史只是增强信号，绝不能影响回复落库）。
 */
const taskTurnEndForward = (event: TaskTurnEndEvent): void | Promise<void> => getTaskTurnEndHook()?.(event)

/** 员工拒接 → 转发给 index.ts 注册的实现（回收 + 问询）。未注册时静默跳过。 */
const taskDeclineForward = (event: TaskDeclineEvent): void => getTaskDeclineHook()?.(event)

/** `ctx.skills` 的最小面（只用到 list；不 import DSH 类型，避免模块产物与 vendor 类型面耦合）。 */
interface SkillsServiceLike {
  list?: (options?: { cwd?: string }) => Promise<readonly { name?: unknown; description?: unknown; whenToUse?: unknown }[]>
}

const skillsService = (): SkillsServiceLike | undefined => {
  const c = hostCtx as { get?: (name: string, strict?: boolean) => unknown } | undefined
  if (c === undefined || typeof c.get !== 'function') return undefined
  try {
    const svc = c.get('skills')
    return svc === null || typeof svc !== 'object' ? undefined : (svc as SkillsServiceLike)
  } catch (err) {
    // 服务未注册（strict 模式抛错）→ 提示词退化成「只有技能名、没有描述」，不影响装配。
    log().warn('skills 服务读取失败，技能段退化成只列名字', { ...WHERE, fields: { error: String(err) } })
    return undefined
  }
}

/** 技能目录缓存（id 集合 → 目录，60s）。技能增删是低频操作，不必每轮都问注册表。 */
const skillCatalogCache = new Map<string, { at: number; items: EmployeePromptSkill[] }>()
const SKILL_CATALOG_TTL_MS = 60_000

/**
 * 员工配置的技能 id → 技能目录（name / description / whenToUse）。
 *
 * 两种降级都刻意区分开（技能段的文案靠它决定说「不可用」还是「没描述」）：
 *  - **服务在、但 id 不在注册表** → 该 id 不进目录 → 提示词写「未安装/已停用，不可用」（真话）；
 *  - **服务不在**（DSH 没装 skills / 取不到）→ 所有 id 都当「存在但没描述」，不谎报缺失。
 */
async function skillCatalogFor(ids: readonly string[], cwd?: string): Promise<EmployeePromptSkill[]> {
  const wanted = [...new Set(ids.map((s) => (typeof s === 'string' ? s.trim() : '')).filter((s) => s !== ''))]
  if (wanted.length === 0) return []
  // 2026-11-27：cwd 进 key —— 同一员工的技能目录在不同群/个人空间可能不同（按 cwd 扫描），
  // 多群切换时不能复用上一群的描述，否则技能说明与当前工作空间对不上。
  const key = `${cwd ?? ''}|${[...wanted].sort().join(',')}`
  const now = Date.now()
  const hit = skillCatalogCache.get(key)
  if (hit !== undefined && now - hit.at < SKILL_CATALOG_TTL_MS) {
    log().info('技能目录缓存命中', { ...WHERE, fields: { skills: wanted, count: hit.items.length } })
    return hit.items
  }
  log().info('技能目录缓存失效，重新读取', { ...WHERE, fields: { skills: wanted } })
  const svc = skillsService()
  let items: EmployeePromptSkill[]
  if (svc === undefined || typeof svc.list !== 'function') {
    items = wanted.map((name) => ({ name }))
  } else {
    try {
      const listed = await svc.list(cwd === undefined ? {} : { cwd })
      const byName = new Map<string, EmployeePromptSkill>()
      for (const item of listed) {
        const name = typeof item.name === 'string' ? item.name.trim() : ''
        if (name === '' || !wanted.includes(name)) continue
        byName.set(name, {
          name,
          ...(typeof item.description === 'string' ? { description: item.description } : {}),
          ...(typeof item.whenToUse === 'string' ? { whenToUse: item.whenToUse } : {}),
        })
      }
      items = [...byName.values()]
    } catch (err) {
      log().warn('技能目录读取失败（技能段只列名字）', { ...WHERE, fields: { error: String(err) } })
      items = wanted.map((name) => ({ name }))
    }
  }
  if (skillCatalogCache.size > 200) skillCatalogCache.clear()
  skillCatalogCache.set(key, { at: now, items })
  return items
}

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-assembly.ts', fn: 'install' }
const log = () => getDefaultLogger('dasep-employee-assembly')

/** vendor restrict() 明确拒收的名字（PTC 呈现传输）：deny 里带上它会让整条 restrict 失败。 */
const RUN_CODE_NAME = 'run_code'

/** 装配所需的最小 ctx 面（普通对象 / cordis 惰性代理都兼容）。 */
interface MinimalCtx {
  on?(event: string, listener: (...args: never[]) => unknown, options?: unknown): unknown
  effect?(fn: () => () => void, label?: string): unknown
  inject?(deps: string[], cb: (scoped: unknown) => void): void
  tools?: {
    schemas(scope?: unknown): readonly {
      name: string
      description?: unknown
      parameters?: unknown
    }[]
  }
}

/** agent 作用域上的 tools.restrict（裸函数调用：restrict 内部用 this.ctx 解析作用域）。 */
interface AgentLike {
  ctx?: {
    tools?: {
      restrict(filter: { deny: readonly string[] }): () => void
    }
  }
}

/** 单 agent 的员工注入状态（restrict disposer + 已生效白名单，幂等判定用）。 */
interface EmployeeState {
  disposer: (() => void) | null
  /** 最近一次生效的白名单（去重排序后 join；同集不再重复 restrict）。 */
  allowKey: string
  /** 白名单外、被我们藏掉的本地工具名（pre-execute 幻觉兜底只认这里）。 */
  hiddenByUs: Set<string>
  employeeId: string
}

/** 一次能力查询的结果（员工 active 才返回）。 */
interface EmployeeCapability {
  employeeId: string
  allowlist: string[]
  /** 员工创建时选中的技能（`dasep_employee_skill.skill_id`）——技能轴唯一来源。 */
  skills: string[]
  // kind 必填：P4/S33 的「Lead 专属工具摘除」读它（此前漏在窄类型里 → typecheck:host 报错）。
  // longTermMemory（2026-11-01）：长期记忆开关——决定 assemble 是否注入 SELF.md / TEAM.md 段。
  // nickname / model（2026-11-01）：员工自建提示词的「设置段」要用它们，
  // 不在装配时再查一次库（同一条 employee 行已经拿到了）。
  // P2-1（2026-11-03）：contextMode 假开关下线——不再往提示词设置段透传；
  // DB 列保留兼容既有数据，但装配链不再消费它。
  employee: {
    id: string
    name: string
    role: string | null
    persona: string | null
    kind: 'lead' | 'worker'
    longTermMemory: boolean
    sandboxMode: string
    nickname: string | null
    model: string | null
  }
}

/** DB 只读句柄（惰性创建；查询异常 → 整个注入 fail-open）。 */
let appDb: IAppDb | undefined
let sessionStore: ReturnType<typeof createEmployeeSessionStore> | undefined
let employeeStore: ReturnType<typeof createEmployeeStore> | undefined
let teamStore: ReturnType<typeof createTeamStore> | undefined
/** P3/S31：员工回复回写团队聊天室（此前群里 @ 员工的回答无处可见）。 */
let chatStore: ReturnType<typeof createChatStore> | undefined
/** P3/S31：回写留痕（与协作工具同口径的审计双记）。 */
let auditStore: ReturnType<typeof createAuditStore> | undefined
let imBridgeStore: ReturnType<typeof createImBridgeStore> | undefined
let leadIntentStore: ReturnType<typeof createLeadIntentStore> | undefined
/** 多团队回写路由（2026-10-31）：任务会话回复按任务所属团队回写（employee-reply.ts taskBoard 依赖）。 */
let taskBoardStore: ReturnType<typeof createTaskBoardStore> | undefined
// P1-0（方案 A 员工侧先行）：会话维度消息镜像 DAO + 长会话统一存储（回复捕获点镜像 assistant 消息）。
let sessionMessageStore: ReturnType<typeof createSessionMessageStore> | undefined
let longConvMessageStore: IMessageStore | undefined

/** 链路 token 估算（与 dasep-common CHARS_PER_TOKEN≈3.6 同口径；展示用非计费）。 */
function chainEstTokens(chars: number): number {
  return Math.ceil(chars / 3.6)
}
/** k 格式化（对齐单聊 fmtTok 观感：≥1000 显示 x.xxk）。 */
function chainFmtTok(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(2)}k` : String(n)
}

/**
 * 链路底座镜像（2026-11-04）：把本轮装配的「系统提示 + 工具底座」落进 team 会话镜像
 * （role='system'/'tool'，fts:false 不进检索索引）。群聊「推理链路」tab 读会话镜像，
 * 没有这两类行就只有「提问/模型回复」、没有单聊那样的「请求底座」行。
 *  - **去重**：assemble 每轮都触发，内容没变（与该角色最后一条逐字相等）就不重复落行；
 *  - **只落 team**：单聊/任务会话的链路走 DSH 真事件（含真实 usage），镜像行反而重复；
 *  - fail-open：镜像失败绝不影响装配（warn 即可）。
 */
async function mirrorTeamChainBase(
  sessionId: string,
  sections: readonly { name?: unknown; text?: unknown }[] | undefined,
  tools: readonly unknown[] | undefined,
): Promise<void> {
  if (sessionMessageStore === undefined || sessionStore === undefined) return
  const sess = await sessionStore.getBySession(sessionId)
  if (sess === undefined || sess.chatKind !== 'team') return
  const put = async (role: 'system' | 'tool', content: string): Promise<void> => {
    const trimmed = content.trim()
    if (trimmed === '') return
    const last = await sessionMessageStore!.lastOfRole(sessionId, role)
    if (last !== undefined && last.content === trimmed) return
    await sessionMessageStore!.append({ sessionId, role, content: trimmed, fts: false })
  }
  // 系统提示 = 本轮整套替换后的 sections 文本（与真正发给模型的一致）。
  const systemText = (sections ?? [])
    .map((s) => (typeof s.text === 'string' ? s.text : ''))
    .filter((t) => t !== '')
    .join('\n\n')
  await put('system', systemText)
  // 工具底座 = 本轮裁剪后的 wire 工具清单（首行即前端「请求底座」行的标题，对齐单聊 request/header 口径）。
  if (tools !== undefined && tools.length > 0) {
    const per = tools
      .map((t) => {
        let chars = 0
        try {
          chars = JSON.stringify(t)?.length ?? 0
        } catch (err) {
          logCatch(log(), { ...WHERE, fn: 'mirrorTeamChainBase.stringifyTool' }, err)
          chars = 0
        }
        const name = typeof (t as { name?: unknown })?.name === 'string' ? String((t as { name?: unknown }).name) : '(未命名)'
        return { name, chars }
      })
      .sort((a, b) => b.chars - a.chars)
    const total = per.reduce((n, t) => n + t.chars, 0)
    const lines = [
      `请求底座 · 工具 ${per.length} 个 · 定义 ≈ ${chainFmtTok(chainEstTokens(total))} tok`,
      ...per.map((t) => `${t.name} — ${t.chars} 字 ≈ ${chainFmtTok(chainEstTokens(t.chars))} tok`),
    ]
    await put('tool', lines.join('\n'))
  }
}
// P1-2：FTS5 检索服务（会话装配注入「检索记忆段」）。
let ftsRetriever: LongConvFtsRetriever | undefined

/**
 * 惰性打开应用业务库（~/.dasep/storage/dasep.db）。失败 warn 并置 undefined，调用方 fail-open。
 *
 * ⚠️ 必须 **async**：`SqliteAppDb.open()` 是异步的——只调 `createAppDb()` 拿到的实例**尚未打开**
 * （内部 `this.db` 仍是 null），任何查询都会抛 `db not open`。此前这里是同步实现且漏了 await，
 * 结果员工会话查询**恒失败** → persona 段 / 协作协议段 / 状态 md 段**全部被 fail-open 静默跳过**
 * （日志表征：「员工会话查询失败，本轮不注入」）。修它对整个员工注入链路是解锁级的。
 *
 * 并发：assemble 水瀑里多个查询可能同时首次触发开库，用 in-flight promise 复用同一次，
 * 不重复建连接（每个插件一连接的 WAL 写锁本就紧张）。
 */
let openingStores: Promise<boolean> | undefined
async function ensureStores(): Promise<boolean> {
  if (sessionStore !== undefined && employeeStore !== undefined) return true
  if (openingStores !== undefined) return openingStores
  openingStores = (async () => {
    try {
      const db = createAppDb()
      await db.open()
      appDb = db
      sessionStore = createEmployeeSessionStore(appDb)
      employeeStore = createEmployeeStore(appDb)
      teamStore = createTeamStore(appDb)
      chatStore = createChatStore(appDb, { contentMaxChars: () => getEmployeeModuleSettings().longConversation.dialog.chatMessageMaxChars })
      auditStore = createAuditStore(appDb)
      imBridgeStore = createImBridgeStore(appDb)
      leadIntentStore = createLeadIntentStore(appDb)
      taskBoardStore = createTaskBoardStore(appDb)
// P1-0（方案 A 员工侧先行）：会话维度消息镜像 DAO + IMessageStore（回复捕获点用）。
      sessionMessageStore = createSessionMessageStore(appDb)
      // P1-2：FTS5 检索服务（会话装配注入「检索记忆段」用；appDb 就绪即建）。
      ftsRetriever = createLongConvFtsRetriever(appDb)
      longConvMessageStore = createEmployeeMessageStore({
        chat: chatStore,
        sessionMessages: sessionMessageStore,
        sessions: sessionStore,
      })
      return true
    } catch (err) {
      log().warn('员工库打开失败，员工注入不可用（fail-open 全工具）', {
        ...WHERE,
        fields: { error: String(err) },
      })
      appDb = undefined
      sessionStore = undefined
      employeeStore = undefined
      teamStore = undefined
      chatStore = undefined
      auditStore = undefined
      imBridgeStore = undefined
      leadIntentStore = undefined
      return false
    } finally {
      openingStores = undefined
    }
  })()
  return openingStores
}

/**
 * 协作工具名集合（P2/S30：wire 过滤共用，真源在模块 collab-contract.ts，避免每轮重建）。
 * P4/S33：含 Lead 专属工具 —— 非员工会话一律摘除（team_form 只对 Lead 员工会话可见）。
 */
const COLLAB_TOOL_SET: ReadonlySet<string> = new Set<string>(EMPLOYEE_COLLAB_TOOL_ALL)

/**
 * P2/M10：员工的协作面 —— 所属团队 + 同队成员名单（persona 协作段数据源）。
 * 查库失败 → undefined（persona 段退化为不带协作段，不影响其它注入）。
 */
/**
 * P2/M10：员工的协作面 —— 所属团队 + 同队成员名单（persona 协作段数据源）。
 * 查库失败 → undefined（persona 段退化为不带协作段，不影响其它注入）。
 *
 * 2026-10-29 追加「授权处理回灌」：若该员工担任某个团队的 Lead，则查 audit 表里
 * 该团队最近几条授权处理记录（Lead 工具 approval/decide-tool + 真人任务板 approval/respond），
 * 预渲染成文本行随 CollabInfo.recentApprovalNotes 注入协议段 —— 否则 Lead 批/拒完
 * 下一轮 prompt 没有记忆，容易重复问/重复批同一件事。查库失败按无记录处理（fail-open）。
 */
async function collabInfoFor(employeeId: string): Promise<{ teams: string[]; teammates: { name: string; kind: 'employee' | 'human'; isLead: boolean }[]; recentApprovalNotes?: string[] } | undefined> {
  if (!(await ensureStores()) || teamStore === undefined || employeeStore === undefined) return undefined
  try {
    const allTeams = await teamStore.list()
    // ⚠️ `dasep_team.upsert` **不把 Lead 写进 members**（两处独立字段）——只按成员行筛的话，
    // 「只在成员行里有」的 Lead 会拿到空的协作面 ⇒ 连 Lead 协议段都注入不上（2026-10-29 修）。
    const teams = allTeams.filter(
      (t) => t.leadEmployeeId === employeeId || t.members.some((m) => m.memberType === 'employee' && m.employeeId === employeeId),
    )
    if (teams.length === 0) return { teams: [], teammates: [] }
    const teammates: { name: string; kind: 'employee' | 'human'; isLead: boolean }[] = []
    for (const team of teams) {
      for (const m of team.members) {
        if (m.memberType === 'human') {
          if (m.userId !== null && !teammates.some((t) => t.name === m.userId)) {
            teammates.push({ name: m.userId, kind: 'human', isLead: false })
          }
          continue
        }
        if (m.employeeId === null || teammates.some((t) => t.name === m.employeeId)) continue
        const emp = await employeeStore.get(m.employeeId)
        // 停用员工不进协作面名单：不被 @、不被派单、不写进别人的同事提示词。
        if (emp !== undefined && emp.status === 'active') {
          teammates.push({ name: emp.name, kind: 'employee', isLead: team.leadEmployeeId === emp.id })
        }
      }
    }
    // Lead 授权回灌：只看我担任 Lead 的团队（成员行不含 Lead —— upsert 不自动写入，按 leadEmployeeId 判定）。
    const myLeadTeams = allTeams.filter((t) => t.leadEmployeeId === employeeId)
    let recentApprovalNotes: string[] | undefined
    if (myLeadTeams.length > 0 && auditStore !== undefined) {
      try {
        const teamIds = new Set(myLeadTeams.map((t) => t.id))
        const [decided, responded] = await Promise.all([
          auditStore.list({ action: 'approval/decide-tool', limit: 20 }),
          auditStore.list({ action: 'approval/respond', limit: 20 }),
        ])
        const seen = new Set<string>()
        const rows = [...decided, ...responded]
          .filter((r) => r.teamId !== null && r.teamId !== undefined && teamIds.has(r.teamId))
          .filter((r) => {
            const key = r.target ?? r.id
            if (seen.has(key)) return false
            seen.add(key)
            return true
          })
          .sort((a, b) => b.created_at - a.created_at)
          .slice(0, 5)
        const notes: string[] = []
        for (const r of rows) {
          const time = new Date(r.created_at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
          let allow = false
          let subject = '成员'
          let toolName: string | null = null
          let reason: string | null = null
          try {
            const d = JSON.parse(r.detailJson ?? '{}') as Record<string, unknown>
            allow = d.allow === true
            if (typeof d.reason === 'string' && d.reason !== '') reason = d.reason
            if (typeof d.toolName === 'string') toolName = d.toolName
            // decide-tool 带 subjectEmployeeId；任务板 respond 带 sessionId（反查会话所属员工）。
            if (typeof d.subjectEmployeeId === 'string') {
              const subj = await employeeStore.get(d.subjectEmployeeId)
              if (subj !== undefined) subject = subj.name
            } else if (typeof d.sessionId === 'string' && sessionStore !== undefined) {
              const sess = await sessionStore.getBySession(d.sessionId)
              if (sess !== undefined) {
                const subj = await employeeStore.get(sess.employeeId)
                if (subj !== undefined) subject = subj.name
              }
            }
          } catch (err) {
            // 脏 detail 行按默认值渲染，不丢整条
            log().warn('授权回灌：脏 detail 行解析失败，按默认值渲染', { ...WHERE, fields: { employeeId, error: String(err) } })
          }
          const teamName = myLeadTeams.find((t) => t.id === r.teamId)?.name ?? ''
          notes.push(
            `${time}在「${teamName}」${allow ? '放行' : '拒绝'}了 ${subject}` +
              (toolName === null ? '' : ` 的 ${toolName} 操作`) +
              (reason === null ? '' : `（原因：${reason}）`),
          )
        }
        if (notes.length > 0) recentApprovalNotes = notes
      } catch (err) {
        log().warn('授权回灌查询失败（协议段不带最近处理记录）', { ...WHERE, fields: { employeeId, error: String(err) } })
      }
    }
    // 工作空间已于 2026-11-27 迁到 `currentWorkspaceForSession`（按会话动态取当前群根 / 个人空间）。
    // 这里不再算「员工所属全部团队去重后恰好一个」—— 多群员工会拿到别的群路径，且多群时干脆不写。
    // 保留返回结构不含 workspacePath，调用方显式传新值。
    return { teams: teams.map((t) => t.name), teammates, recentApprovalNotes }
  } catch (err) {
    log().warn('协作面查询失败（persona 段不带协作协议）', { ...WHERE, fields: { employeeId, error: String(err) } })
    return undefined
  }
}

/**
 * 会话 → 员工能力的解析结果（**三态**，别退回 `undefined` 两态）。
 *
 * - `employee`：确认是员工会话 → 注入人设 + 按员工白名单裁剪；
 * - `other`：确认不是员工会话（会话行不存在 / 员工已被删）→ 不注入、摘协作工具；
 * - `degraded`：**查库失败，无法判断**。这里绝不能沿用「undefined → 不注入不裁剪」：
 *   那等于员工会话回落到主程序提示词 + **全量本地工具**（含 shell / 写盘），
 *   与「员工权限只来自员工配置（fail-closed）」直接矛盾（2026-11-03 复查确认的 fail-open）。
 *   上层对 degraded 的处理：有「上次成功解析」的缓存就按缓存白名单收窄，
 *   没有就按新建员工的默认 8 个工具收窄 —— 宁可少给，不可多给。
 */
type CapabilityLookup =
  | { readonly kind: 'employee'; readonly cap: EmployeeCapability }
  | { readonly kind: 'other' }
  | { readonly kind: 'degraded' }

/**
 * 会话 → 员工能力的最近一次成功解析（进程内，LRU 式截断）。
 *
 * 为什么要缓存：降级时要「尽量按这个员工真实的配置收窄」。DB 抖一下就把员工从
 * 「read+write+web_fetch」收窄到默认 8 个还算温和；但若连会话归属都不知道，
 * 只能上默认值。有了缓存，同一进程内已跑过一轮的会话在抖动期间保持原权限。
 */
const LEARNED_CAP_MAX = 256
const learnedCapability = new Map<string, EmployeeCapability>()

function rememberCapability(sessionId: string, cap: EmployeeCapability): void {
  learnedCapability.delete(sessionId)
  learnedCapability.set(sessionId, cap)
  while (learnedCapability.size > LEARNED_CAP_MAX) {
    const oldest = learnedCapability.keys().next().value
    if (oldest === undefined) break
    learnedCapability.delete(oldest)
  }
}

/** sessionId → 员工能力（三态见 {@link CapabilityLookup}）。 */
async function lookupEmployeeCapability(sessionId: string): Promise<CapabilityLookup> {
  if (sessionId === '') return { kind: 'other' }
  if (!(await ensureStores())) {
    // store 还没就绪 = 模块刚激活：员工会话都还没起得来，按「非员工会话」处理（与旧行为一致）。
    return { kind: 'other' }
  }
  try {
    const sess = await sessionStore!.getBySession(sessionId)
    if (sess === undefined) {
      learnedCapability.delete(sessionId)
      return { kind: 'other' }
    }
    const emp = await employeeStore!.get(sess.employeeId)
    if (emp === undefined) {
      log().warn('员工会话指向不存在的员工（按非员工会话处理：不注入、不裁剪）', {
        ...WHERE,
        fields: { sessionId, employeeId: sess.employeeId },
      })
      return { kind: 'other' }
    }
    const cap: EmployeeCapability = {
      employeeId: sess.employeeId,
      allowlist: emp.capabilityAllowlist,
      skills: emp.skills,
      employee: emp,
    }
    rememberCapability(sessionId, cap)
    if (emp.status !== 'active') {
      // 停用员工在飞的轮次仍要**按它自己的白名单裁剪**：旧实现这里返回 undefined，
      // 等于停用瞬间该会话拿到全量本地工具（停用本来是「禁言 + 收权」）。
      log().warn('员工已停用但会话仍在装配（仍按员工白名单裁剪）', {
        ...WHERE,
        fields: { sessionId, employeeId: emp.id, status: emp.status },
      })
    }
    return { kind: 'employee', cap }
  } catch (err) {
    // 有「上次成功解析」的记录 → 按它继续（它就是这条会话的真相，只是数据源暂时不可用）。
    // 没有记录 → 三态里的 degraded：上层只把 wire 工具收窄到默认 8 个，
    // **不**在 pre-step 落 restrict（此时连「是不是员工会话」都不知道，误裁会砸掉主程序的工具）。
    const cached = learnedCapability.get(sessionId)
    if (cached !== undefined) {
      log().error('员工会话查询失败，改用上次解析结果（缓存降级）', {
        ...WHERE,
        fields: {
          sessionId,
          employeeId: cached.employeeId,
          caps: cached.allowlist.length,
          error: err instanceof Error ? err.message : String(err),
        },
      })
      return { kind: 'employee', cap: cached }
    }
    log().error('员工会话查询失败且无缓存（降级：本轮工具收窄到默认能力）', {
      ...WHERE,
      fields: { sessionId, error: err instanceof Error ? err.message : String(err) },
    })
    return { kind: 'degraded' }
  }
}

/**
 * 当前会话「应当注入哪些团队的记忆」（按会话维度收敛，**严格单群**）。
 *
 * 隔离契约（2026-11-03，对应「单聊 / 群 / 记忆 / 工作空间完全隔离」）：
 *  - `chat` / `test`：员工单聊 → **不注入任何群记忆**，只看 SELF.md；
 *  - `team`：当前群聊 → **只注入这一个群**的 TEAM.md + 自己的 `<employeeId>.md`
 *    （子键 = teamId）；绝不把同员工其它群的记忆带进来；
 *  - `task`：任务会话 → 只注入「该任务所属团队」的记忆（按 `task.teamId` 反查）。
 *
 * ⚠️ 旧实现传的是「该员工所属的全部团队（前 3 个）」—— 单聊里能看到所有群的 TEAM.md，
 * 群 A 的聊天里能看到群 B/C 的内容，等于没有隔离。这里改成**只认当前会话所在的那一个群**。
 * 查不到（store 未就绪 / session 缺失 / task 无 team）一律回落空数组（只看 SELF.md）。
 *
 * ## P1-4：返回装配上下文 ctx（与 common memory-scope.ts 规则表对齐）
 * teamIds 仍按上面的隔离口径推导；ctx 决定 buildEmployeeStateSections 注入哪些记忆域
 * （employee-chat=self / employee-task=self+team+team-member / employee-team=team+team-member）。
 * 群聊不再注入 SELF.md（员工跨群的个人画像不该带进群里）——这是与 common 规则表对齐后的修正。
 */
async function currentTeamIdsForSession(
  sessionId: string,
): Promise<{ teamIds: string[]; ctx: InjectContext }> {
  if (sessionStore === undefined) return { teamIds: [], ctx: 'employee-chat' }
  const sess = await sessionStore.getBySession(sessionId).catch((err: unknown) => {
    log().warn('员工会话维度查询失败（按单聊回落）', { ...WHERE, fields: { sessionId, error: String(err) } })
    return undefined
  })
  if (sess === undefined) return { teamIds: [], ctx: 'employee-chat' }
  const kind = sess.chatKind ?? 'chat'
  const key = sess.sessionKey ?? ''
  if (kind === 'team') {
    const tid = safeId(key)
    return tid === '' ? { teamIds: [], ctx: 'employee-team' } : { teamIds: [tid], ctx: 'employee-team' }
  }
  if (kind === 'task') {
    if (safeId(key) === '' || taskBoardStore === undefined) return { teamIds: [], ctx: 'employee-task' }
    const task = await taskBoardStore.get(key).catch((err: unknown) => {
      log().warn('任务查询失败（任务会话按单聊回落）', { ...WHERE, fields: { sessionId, error: String(err) } })
      return undefined
    })
    const tid = task === undefined ? '' : safeId(task.teamId ?? '')
    return tid === '' ? { teamIds: [], ctx: 'employee-task' } : { teamIds: [tid], ctx: 'employee-task' }
  }
  // chat / test / 其它：单聊，只看员工个人 SELF.md。
  return { teamIds: [], ctx: 'employee-chat' }
}

/**
 * 当前会话所在群的「群设定」（2026-11-25）。
 *
 * 只认 `currentTeamIdsForSession` 推出的那**一个** teamId：单聊/试聊 → 空 → 不注入；
 * 群聊 → 群自己；任务会话 → 该任务所属团队。⚠️ **不要**改成读 `collabInfoFor` 的 `teams`
 * ——那是「该员工所属的全部团队」，多群员工会拿到别的群的规矩，现象只是「口径不对」，测试很难抓到。
 *
 * 语义上群设定属群不属人：随会话走、不落员工状态，切群即换设定。
 * fail-open：查库失败只 warn 返回 undefined，绝不阻断装配（与 persona/记忆段同款）。
 */
async function currentTeamPromptFor(
  teamIds: readonly string[],
): Promise<{ team: string; text: string } | undefined> {
  if (teamIds.length === 0 || teamStore === undefined) return undefined
  const tid = safeId(teamIds[0] ?? '')
  if (tid === '') return undefined
  try {
    const team = await teamStore.get(tid)
    if (team === undefined) return undefined
    const text = typeof team.teamPrompt === 'string' ? team.teamPrompt.trim() : ''
    if (text === '') return undefined
    // 未命名群（name 允许空串，展示层才拼名）退回 id，避免出现「本群设定 · 」这种半截标题。
    const label = team.name.trim() === '' ? tid : team.name.trim()
    return { team: label, text }
  } catch (err) {
    logCatch(log(), { ...WHERE, fn: 'currentTeamPromptFor' }, err, { teamId: tid })
    return undefined
  }
}

/**
 * 当前会话的工作空间（2026-11-27 用户口径，与群提示词**同源同机制**）：
 * - 员工**在群里**（team 会话 / task 会话）→ 当前会话所在群的**群级工作空间**（团队根）；
 * - 员工**私聊单聊**（chat / test）→ 员工自己的**个人工作空间** `employee-<uuid>/`。
 *
 * ⚠️ 与 `currentTeamPromptFor` 一样只认 `currentTeamIdsForSession` 推出的那一个群，
 * 绝不取 `collabInfoFor().teams` 的第一个 —— 多群员工会拿到别的群的工作空间，
 * 写错目录、撞审批，而且现象只是「文件不在预期位置」，极难发现。
 *
 * 返回值同时喂给三处：身份段 [工作空间]、协作段【工作空间】、技能目录 cwd，
 * 三处同源 = 不会出现「提示词说 A 目录、沙箱可写根是 B 目录」。
 * fail-open：查不到群 / 路径非法 → 单聊回落个人空间，群会话回落 undefined（不谎报）。
 */
async function currentWorkspaceForSession(
  employeeId: string,
  teamIds: readonly string[],
  ctx: InjectContext,
): Promise<string | undefined> {
  // 单聊 / 试聊：个人工作空间（与群无关，即使员工属于多个群）。
  if (teamIds.length === 0 || ctx === 'employee-chat') {
    const dir = defaultEmployeeWorkspace(employeeId)
    return ensureDir(dir) ? dir : undefined
  }
  if (teamStore === undefined) return undefined
  const tid = safeId(teamIds[0] ?? '')
  if (tid === '') return undefined
  try {
    const team = await teamStore.get(tid)
    if (team === undefined) return undefined
    const dir = cleanWorkspacePath(team.workspacePath) ?? defaultTeamWorkspace(team.name.trim() === '' ? tid : team.name)
    return ensureDir(dir) ? dir : undefined
  } catch (err) {
    logCatch(log(), { ...WHERE, fn: 'currentWorkspaceForSession' }, err, { teamId: tid })
    return undefined
  }
}

/**
 * P1-2：检索记忆段（会话装配补充注入）。
 * 配置 `memory.retrieval.enabled`（默认关）开时：按当前会话作用域检索相关历史消息，
 * 拼成「检索记忆段」作为状态 md 段的**补充**注入（不影响既有全量注入）；
 * 关闭 → 恒返回 []，装配行为与 P1-2 前完全一致（等价现状）。
 * fail-open：库未就绪 / 检索异常 → warn 返回 []，绝不阻断装配。
 */
async function retrievalSectionsFor(
  cap: { employeeId: string; name: string },
  teamIds: readonly string[],
): Promise<EmployeeStateSection[]> {
  const cfg = getEmployeeModuleSettings().longConversation.memory.retrieval
  if (!cfg.enabled) return []
  if (ftsRetriever === undefined) return []
  try {
    const scope: MemoryScope =
      teamIds.length > 0
        ? { level: 'team', teamId: teamIds[0]! }
        : { level: 'self', employeeId: cap.employeeId }
    const query =
      teamIds.length > 0 ? `团队 ${teamIds[0]} 的讨论与决策` : `${cap.name} 与用户的历史对话`
    const section = await ftsRetriever.buildRetrievalSection(query, scope, cfg.topK, cfg.charBudget)
    if (section === null) return []
    // P0-5：检索注入段不调 LLM，但这段上下文确实烧进了模型输入 → 按 memory/retrieve 计成本
    // （inputTokens = 注入段文本估算；outputTokens=0）。失败不阻断装配（fire-and-forget）。
    recordMemoryBilling(auditStore, {
      action: MEMORY_BILLING_ACTIONS.retrieve,
      actorKind: 'employee',
      employeeId: cap.employeeId,
      userId: 'user:local',
      teamId: teamIds.length > 0 ? teamIds[0]! : null,
      kind: 'retrieve',
      inputChars: section.text.length,
      outputChars: 0,
      note: `topK=${cfg.topK}`,
    })
    return [{ title: section.title, text: section.text }]
  } catch (err) {
    log().warn('检索记忆段构建失败（fail-open，跳过本段）', {
      ...WHERE,
      fields: { employeeId: cap.employeeId, teamIds: [...teamIds] },
      error: String(err),
    })
    return []
  }
}

/**
 * 安装员工注入逻辑（只注册监听，不判断 inject——inject 由 apply 负责）。
 * ctx 应已就绪 `tools` 服务；pluginCtx = 插件自身 ctx：`system-prompt/assemble` 监听**必须**
 * 挂在这里（挂在 tools scoped ctx 上收不到该事件）。
 */
export function installEmployeeAssembly(ctx: unknown, pluginCtx?: unknown): void {
  const c = ctx as MinimalCtx
  if (typeof c.on !== 'function') {
    log().warn('ctx 不支持事件订阅，员工注入不可用（员工会话退化成普通会话）', {
      where: 'dasep-employee-assembly/install',
    })
    return
  }

  /** agent 级状态：restrict disposer + 已生效白名单（幂等）+ 隐藏工具集（兜底）。 */
  const states = new Map<object, EmployeeState>()

  /**
   * 员工会话的「有效工具集」= 本地工具白名单 ∪ 已选技能声明的工具 ∪ `skill` 入口。
   * 两条轴都只认员工配置（没有第二条来源），集合本身由模块纯函数算，这里只负责取技能工具。
   *
   * 白名单先过 {@link normalizeCapabilityAllowlist}：老数据里是组名 / 旧版 id
   * （`webFetch`、`tool-subagent`），不归一它们等于配了但一个都匹配不上 —— 见该函数注释。
   */
  const effectiveAllow = (cap: EmployeeCapability): string[] =>
    effectiveEmployeeTools(
      normalizeCapabilityAllowlist(cap.allowlist, loadPermissionMatrix().toolGroups),
      cap.skills,
      [...skillToolNames(cap.skills)],
    )

  /**
   * 当前会话的权限档（读的是与 {@link syncEmployeeSandboxMode} 同一个 store，per-session）。
   *
   * 提示词里的「当前档」必须和拦截侧**同源**：读同一个 store、同一轮内先 sync 再读，
   * 否则会出现「矩阵按 A 档拦、提示词说 B 档」——模型会按错的边界说话（例如只读档下说
   * 「我把文件写好了」）。兜底 read-only（最窄档），与 fail-closed 口径一致。
   */
  const currentMode = (sessionId: string): 'read-only' | 'workspace-write' | 'danger-full-access' => {
    const raw = getSandboxMode(sessionId)
    if (raw !== 'read-only' && raw !== 'workspace-write' && raw !== 'danger-full-access') {
      log().warn('会话沙箱档读不到合法值，回退最窄档 read-only', { ...WHERE, fields: { sessionId, raw } })
    }
    return raw === 'read-only' || raw === 'workspace-write' || raw === 'danger-full-access' ? raw : 'read-only'
  }

  /** 该 agent 当前应当摘除的工具名（有效工具集之外 ∩ 已注册，剔除 run_code；协作工具常驻不摘）。 */
  const denyFor = (agent: object, cap: EmployeeCapability): string[] => {
    const tools = c.tools
    if (tools === undefined || typeof tools.schemas !== 'function') return []
    const names = tools.schemas(agent).map((s) => s.name)
    // 2026-11-26 用户口径「没选严禁自动加，完全按员工设置」：协作/派活工具不再无条件豁免 ——
    // 它们已进能力白名单下拉（@domain/collab-capabilities），管家默认全勾、普通员工默认勾协作面。
    // 唯一常驻的是基础交互工具（ask_user_question / present）：那是「跟人对话」的通道，
    // 与本地操作权限正交，不豁免则问询面板永远弹不出来（与派活工具性质不同）。
    return keepBaseInteractionTools(employeeDenyTools(names, effectiveAllow(cap))).filter((n) => n !== RUN_CODE_NAME)
  }

  /**
   * 员工会话必须**保留**的外来段：`mcp:<server>`。
   *
   * 这些段由 MCP 服务端自己下发（`packages/mcp/mcp-client/server-context.ts`），
   * 内容是「这个服务端提供什么资源、怎么调」—— 属于**工具说明书**，不是主程序的任务对话文案。
   * 员工若被配了 MCP 工具，丢掉这些段等于让它摸黑调工具，所以整套替换时按前缀留一条后门。
   */
  const KEPT_FOREIGN_SECTION_PREFIX = 'mcp:'

  /**
   * 每轮把「员工档 ∩ 团队档」重落到该会话 —— 权限动态（2026-11-01）。
   *
   * 为什么不是「建会话落一次就够」：建会话/开会话只在那一刻算档。管理员把一个员工从
   * 「完全控制」改成「只读」之后，**已经在跑的会话**（群聊/任务会话一跑几十轮）仍按旧档放行 ——
   * 只有重开会话才降权。这里每 step 用同一份纯函数（`narrowestSandboxMode`，与建会话共用）
   * 重算并落档，store 幂等（档没变不通知订阅者），单聊 / 群聊 / 任务三条路径行为一致。
   *
   * 只对员工会话生效（调用点在 cap 命中的分支里），主程序任务对话不受影响。
   */
  const syncEmployeeSandboxMode = async (sessionId: string, cap: EmployeeCapability): Promise<void> => {
    const candidates: unknown[] = [cap.employee.sandboxMode]
    if (teamStore !== undefined) {
      try {
        for (const team of await teamStore.list()) {
          const mine =
            team.leadEmployeeId === cap.employeeId ||
            team.members.some((m) => m.memberType === 'employee' && m.employeeId === cap.employeeId)
          if (mine) candidates.push(team.sandboxMode)
        }
      } catch (err) {
        // 团队读不到 → 只按员工自己的档（不因查询失败而放宽：员工档仍是最窄候选之一）
        log().warn('团队列表读取失败，员工权限档按员工自身档计算', { ...WHERE, fields: { employee: cap.employeeId, error: String(err) } })
      }
    }
    const mode = narrowestSandboxMode(candidates)
    const previous = getSandboxMode(sessionId)
    if (previous === mode) return
    setSandboxMode(mode, sessionId)
    log().info('员工权限档按配置重落（改档即生效）', {
      ...WHERE,
      fields: { employee: cap.employeeId, sessionId, from: previous, to: mode },
    })
  }

  /** 让单 agent 的隐藏集合与员工能力一致（幂等：有效集没变就不动）。 */
  const applyEmployeeProfile = (agent: object, cap: EmployeeCapability): void => {
    const allowKey = [...new Set(effectiveAllow(cap))].sort().join(',')
    const st = states.get(agent) ?? {
      disposer: null,
      allowKey: '',
      hiddenByUs: new Set<string>(),
      employeeId: '',
    }
    states.set(agent, st)
    // 员工换了（会话映射变化）→ 必须重建状态，不能用旧状态幂等短路。
      if (st.employeeId !== cap.employeeId) {
        if (st.disposer !== null) {
          try {
            st.disposer()
          } catch (err) {
            log().warn('员工能力 disposer 释放失败（忽略）', { ...WHERE, fields: { employee: cap.employeeId, error: String(err) } })
          }
          st.disposer = null
        }
        st.employeeId = cap.employeeId
      st.allowKey = ''
      st.hiddenByUs.clear()
    }
    // 白名单为空 = 员工没配任何本地工具 → **摘掉全部本地工具**（协作/派活工具同样按白名单，
    // 2026-11-26 起不再豁免）。2026-11-01 收紧：旧实现这里「恢复全工具」，
    // 等于没配权限的员工拿到整个本地工具面（含 write / shell / 网络）——与「权限只从员工配置来」相反。
    // 同白名单已生效 → 幂等跳过（避免每个 step 重复 restrict）。
    if (st.disposer !== null && st.allowKey === allowKey) return

    const deny = denyFor(agent, cap)
    const agentTools = (agent as AgentLike).ctx?.tools
    const restrict = agentTools?.restrict
    if (agentTools === undefined || typeof restrict !== 'function' || deny.length === 0) {
      // restrict 不可用 / 白名单内已包含全部已注册工具：assemble 补刀仍会按 deny 过滤 wire，
      // 这里清掉旧 disposer 防残留（deny=0 时无需 restrict）。
      if (st.disposer !== null) {
        try {
          st.disposer()
        } catch (err) {
          log().warn('员工能力 disposer 释放失败（忽略）', { ...WHERE, fields: { employee: cap.employeeId, error: String(err) } })
        }
        st.disposer = null
      }
      st.allowKey = allowKey
      st.hiddenByUs = new Set(deny)
      return
    }
    try {
      // 裸函数调用：restrict 内部用 this.ctx 解析作用域，解构会丢 this（同 tool-hiding）。
      if (st.disposer !== null) {
        try {
          st.disposer()
        } catch (err) {
          log().warn('员工能力 disposer 释放失败（忽略）', { ...WHERE, fields: { employee: cap.employeeId, error: String(err) } })
        }
      }
      const disposer = restrict.call(agentTools, { deny: [...deny] })
      st.disposer = disposer
      st.allowKey = allowKey
      st.hiddenByUs = new Set(deny)
      log().info('员工能力注入：已从模型可见清单摘除白名单外工具', {
        ...WHERE,
        fields: { employee: cap.employeeId, count: deny.length, deny },
      })
    } catch (err) {
      log().warn('员工能力 restrict 失败（员工会话仍可见全工具，由 assemble 补刀兜底）', {
        ...WHERE,
        fields: { employee: cap.employeeId, deny, error: String(err) },
      })
      st.allowKey = allowKey
      st.hiddenByUs = new Set(deny)
    }
  }

  /**
   * 员工会话本轮的用户文本（写文件意图判定用；pre-step 写入，pre-execute 读）。
   * 键 = DSH sessionId（不是 agent 对象，pre-execute 只拿得到 id）。
   */
  const lastUserText = new Map<string, string>()

  /** 只认写文件类工具（与 dasep-tool-intent 的 WRITE_TOOLS 同口径，这里独立声明避免耦合）。 */
  const EMPLOYEE_WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])

  /** 从 `skill` 工具入参里取技能名（vendor 字段名 `name`；缺 / 空 → 空串）。 */
  const readSkillName = (args: unknown): string => {
    if (args === null || typeof args !== 'object') return ''
    const raw = (args as { name?: unknown }).name
    return typeof raw === 'string' ? raw.trim() : ''
  }

  /** 从 pre-step 的 messages 里取最后一条 user 文本（形状同 dasep-tool-intent-guard）。 */
  const lastUserMessageText = (messages: unknown): string => {
    if (!Array.isArray(messages)) return ''
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as { role?: unknown; content?: unknown } | null
      if (m?.role !== 'user') continue
      const content = m.content
      if (typeof content === 'string') return content.trim()
      if (Array.isArray(content)) {
        return content
          .filter(
            (b): b is { type: 'text'; text: string } =>
              b !== null && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string',
          )
          .map((b) => b.text)
          .join('')
          .trim()
      }
      return ''
    }
    return ''
  }

  /** 路径归一并去掉尾部分隔符（Windows 大小写不敏感 → 一律小写比较）。 */
  const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

  /**
   * 员工会话的写文件硬守卫 —— 两道，任一命中即 deny（不弹审批、不放行）：
   *
   * 1) **越界拒**：目标必须在**该会话的工作空间**（建会话时落的 cwd）之内。员工是无人值守跑
   *    长任务的，可写根必须等于它自己的空间；此前 cwd 回落到 DSH 进程目录（vendor 源码），
   *    结果「被问一句职责」就顺手写了 `answer.txt` 到代码库里。
   * 2) **无意图拒**：目标文件名命中「模型爱自动生成的默认产物名」（answer.txt / notes.md …）
   *    且用户本轮没表达保存意图 → 拒绝，让它在回复里直接给结果。
   *
   * 拿不到会话 cwd（历史行）→ 只做第 2 道（边界未知时不谎报越界，但仍不许乱建默认产物名）。
   *
   * @param sessionId 员工会话 id
   * @param toolName 工具名
   * @param args 工具入参（取 file_path）
   * @returns deny 结果；undefined = 放行
   */
  const employeeWriteDenial = async (
    sessionId: string,
    toolName: string,
    args: unknown,
  ): Promise<{ kind: 'deny'; reason: string } | undefined> => {
    if (!EMPLOYEE_WRITE_TOOLS.has(toolName)) return undefined
    const filePath = args !== null && typeof args === 'object' ? (args as { file_path?: unknown }).file_path : undefined
    if (typeof filePath !== 'string' || filePath.trim() === '') return undefined
    const userText = lastUserText.get(sessionId) ?? ''
    const intent = pickSideEffectVerdict({ toolName, userText, filePath })
    if (intent.verdict === 'deny') {
      log().info('员工写文件守卫：无保存意图的默认产物名，已拒绝', {
        ...WHERE,
        fields: { employeeSession: sessionId, name: toolName, filePath: intent.meta.targetBasename },
      })
      return {
        kind: 'deny',
        reason:
          'Do NOT create files unless the user asked to save/export. Return the answer directly in your reply text.',
      }
    }
    const recorded = sessionStore === undefined ? undefined : await sessionStore.getBySession(sessionId).catch((err: unknown) => {
      log().warn('员工写文件守卫：会话查询失败，按边界未知处理', { ...WHERE, fields: { employeeSession: sessionId, error: String(err) } })
      return undefined
    })
    const cwd = typeof recorded?.cwd === 'string' && recorded.cwd !== '' ? recorded.cwd : null
    if (cwd === null) return undefined
    // 允许根 = 会话工作空间（2026-11-27 重构）：
    // 群聊/任务会话的 cwd 已是**当前群根**（含 tasks/、shared/ 子目录，写哪都在边界内）；
    // 单聊的 cwd 已是**员工个人空间**。两者都按会话动态解析，与 prompt 的【工作空间】同源。
    // 不再把「员工所属全部团队」无条件加进白名单 —— 那会让多群员工在 A 群会话里写进 B 群目录，
    // 正是串群的根源。真正要挡住的是代码仓库 / 系统目录 / 别人的群。
    const allowedRoots: string[] = [cwd]
    const target = isAbsolute(filePath) ? filePath : resolve(cwd, filePath)
    const normalized = normPath(target)
    const inside = allowedRoots.some((root) => {
      const r = normPath(root)
      return normalized === r || normalized.startsWith(`${r}/`)
    })
    if (inside) return undefined
    log().warn('员工写文件守卫：目标超出员工工作空间，已拒绝', {
      ...WHERE,
      fields: { employeeSession: sessionId, name: toolName, target, cwd, roots: allowedRoots },
    })
    return {
      kind: 'deny',
      reason:
        `[数字员工写入边界] 只能写工作空间之内的文件（${allowedRoots.join(' 或 ')}）；` +
        `目标 ${target} 在边界外。不要往工作空间之外写文件；需要产物时写进工作空间，或在回复里直接给出内容。`,
    }
  }

  /**
   * agent/pre-step：识别员工会话 → 算白名单 deny → restrict（每 step 一次，幂等）；
   * 并在 next() 之后**摘掉工作区指令注入**（agent-instructions 插进来的
   * `<system-reminder>` AGENTS.md / CLAUDE.md 内容）。
   *
   * 为什么必须摘：那批文件是**代码仓库自己的开发规范**（pnpm test、PR label、vendoring policy），
   * 只有当会话 cwd 落在某个带 AGENTS.md 的仓库里才会命中。员工会话历史上 cwd 回落 DSH 进程
   * cwd（dev = vendor/deepseek-harness）→ 每轮白烧 ~2.8k tok，还反过来教模型「你可以改 packages/」，
   * 直接助长了「往 vendor 目录写 answer.txt」。cwd 侧已在建会话时收紧，这里再兜一层：
   * 即便管理员把团队工作空间指到代码仓库，员工也读不到它的开发规范。
   *
   * 判定「这是 agent-instructions 消息」用 message.source.kind（vendor 自己写的稳定标记），
   * 不做文本匹配；非员工会话一律原样返回（**绝不影响主程序新建任务的对话**）。
   */
  c.on(
    'agent/pre-step',
    (async (payload: unknown, next?: () => Promise<unknown>) => {
      let employeeSessionId = ''
      try {
        const agent = (payload as { agent?: object } | undefined)?.agent
        if (agent !== undefined && agent !== null) {
          const sessionId = sessionIdOf(agent)
          if (sessionId !== '') {
            const lookup = await lookupEmployeeCapability(sessionId)
            if (lookup.kind === 'employee') {
              const cap = lookup.cap
              employeeSessionId = sessionId
              lastUserText.set(sessionId, lastUserMessageText((payload as { messages?: unknown }).messages))
              applyEmployeeProfile(agent, cap)
              // 权限动态：每轮按「员工档 ∩ 团队档」重落（改档即生效，不必重开会话）。
              await syncEmployeeSandboxMode(sessionId, cap)
            } else if (lookup.kind === 'degraded') {
              // 降级且连会话归属都查不到：**不在 pre-step 落 restrict**（可能是主程序会话，
              // 误裁等于砸掉它的全部工具）；收窄交给 assemble 侧对 wire 快照做事（每轮重算）。
              log().warn('员工能力解析降级：本轮只收窄 wire 工具，不落 restrict', {
                ...WHERE,
                fields: { sessionId, fallback: 'default-capabilities' },
              })
            }
          }
        }
      } catch (err) {
        // pre-step 出错绝不能打断回合装配（与 auto-tool-profile 同口径）。
        log().warn('员工注入 pre-step 失败（本轮 fail-open）', {
          ...WHERE,
          fields: { error: String(err) },
        })
      }
      const decision = typeof next === 'function' ? await next() : undefined
      if (employeeSessionId === '' || decision === null || typeof decision !== 'object') return decision
      const messages = (decision as { messages?: unknown }).messages
      if (!Array.isArray(messages)) return decision
      const kept = messages.filter((message) => {
        const source = (message as { source?: { kind?: unknown } } | null | undefined)?.source
        return source?.kind !== 'agent-instructions'
      })
      if (kept.length === messages.length) return decision
      log().info('员工会话：已拦截工作区指令注入（AGENTS.md / CLAUDE.md 不进员工提示）', {
        ...WHERE,
        fields: { employeeSession: employeeSessionId, removed: messages.length - kept.length },
      })
      return { ...decision, messages: kept }
    }) as never,
  )

  /**
   * system-prompt/assemble：员工会话的**整套提示词替换**（2026-11-01 起，不再「打补丁」）。
   *  - next() **之前**：把 restrict 落到 agent 上（assemble 先于 pre-step，wire 清单在 next()
   *    返回时就已定死——先动 restrict 再枚举，否则首轮请求仍带全量快照）；
   *  - next() **之后**：① 按员工 deny 过滤 `assembly.tools`（wire 与白名单一致，同时也是
   *    工具目录的数据源）；② **丢掉主程序任务对话的全部 sections**（人设前缀 / `tool:*` 守则 /
   *    业务表单 / todo 之类），只留 `mcp:<server>`（服务端下发的工具说明书）；
   *    ③ 换成模块自己生成的那套（身份 / 三档权限 / 工具目录 / 技能 / 设置 / 协作 / 状态 md）；
   *    ④ `contexts` 清空 —— 主程序的 DASEP Runtime Permissions 不再进员工提示，权限口径由
   *    ③ 里的权限段承接（矩阵驱动，与这里读到的是同一份 `permission-matrix.json`）。
   * ⚠️ 注册位置：必须挂 pluginCtx（插件自身 ctx），事件由 system-prompt 服务的 ctx 派发。
   */
  const assembleHookCtx = (pluginCtx ?? c) as {
    on(
      event: string,
      listener: (
        assembly: unknown,
        context: unknown,
        next: () => Promise<unknown>,
      ) => Promise<unknown>,
      options?: { prepend?: boolean },
    ): () => void
    effect?(fn: () => () => void, label?: string): void
  }
  const registerAssembleHook = (): (() => void) =>
    assembleHookCtx.on(
      'system-prompt/assemble',
      (async (_assembly: unknown, _context: unknown, next: () => Promise<unknown>) => {
        try {
          // ① next() 前 restrict 对齐（防首轮全量快照）。
          const preAgent = agentOfAssembleContext(_context)
          const preSessionId = preAgent === undefined ? '' : sessionIdOf(preAgent)
          if (preAgent !== undefined && preSessionId !== '') {
            const lookup = await lookupEmployeeCapability(preSessionId)
            if (lookup.kind === 'employee') applyEmployeeProfile(preAgent, lookup.cap)
          }
          const result = (await next()) as
            | { tools?: unknown; sections?: unknown; contexts?: unknown; variables?: Record<string, unknown> }
            | null
            | undefined
          // ② next() 之后：先裁 wire，再换整套提示词。
          const agentEarly = agentOfAssembleContext(_context)
          const sessionId = agentEarly === undefined ? '' : sessionIdOf(agentEarly)
          if (agentEarly === undefined || sessionId === '' || result === null || typeof result !== 'object') return result
          {
            const lookup = await lookupEmployeeCapability(sessionId)
            const cap = lookup.kind === 'employee' ? lookup.cap : undefined
            // ② wire tools 过滤（P2/S30 三分支）：
            //    员工会话 → 白名单裁剪，但协作工具 + 基础交互工具常驻（deny 结果上做减法）；
            //    降级（查库失败且无缓存）→ 收窄到「新建员工默认能力」∪ 上述两类常驻工具；
            //    非员工会话 → 协作工具是员工专属面，从 wire 摘除（幻觉调用由 execute 内身份校验兜底）。
            if (Array.isArray(result.tools)) {
              if (cap !== undefined) {
                const names = (result.tools as { name?: unknown }[])
                  .map((t) => (typeof t === 'object' && t !== null ? t.name : undefined))
                  .filter((n): n is string => typeof n === 'string' && n !== '' && n !== RUN_CODE_NAME)
                // 2026-11-26：协作/派活工具已进白名单下拉、按员工配置裁剪（不再无条件豁免）。
                // 能力集 = 本地白名单 ∪ 已选技能的工具 ∪ `skill` 入口；基础交互工具常驻。
                const deny = new Set(keepBaseInteractionTools(employeeDenyTools(names, effectiveAllow(cap))))
                // P4/S33：team_form 是 Lead 专属 —— 非 Lead 员工会话从 wire 摘除
                // （execute 内还有一层身份校验兜底，两层都不依赖对方）。
                if (cap.employee.kind !== 'lead') {
                  for (const n of EMPLOYEE_LEAD_TOOL_IDS) deny.add(n)
                }
                if (deny.size > 0) {
                  result.tools = (result.tools as { name?: unknown }[]).filter(
                    (t) => typeof t !== 'object' || t === null || !deny.has(String((t as { name?: unknown }).name)),
                  )
                }
              } else if (lookup.kind === 'degraded') {
                // 降级收窄（2026-11-03）：不知道这条会话的员工是谁，就**只给默认能力**。
                // 旧实现走到这里等同于「不裁剪」→ 员工会话拿到全量本地工具（含 shell / 写盘），
                // 与 fail-closed 相反。协作工具照旧保住（员工专属面，execute 侧另有身份校验）。
                const names = (result.tools as { name?: unknown }[])
                  .map((t) => (typeof t === 'object' && t !== null ? t.name : undefined))
                  .filter((n): n is string => typeof n === 'string' && n !== '' && n !== RUN_CODE_NAME)
                // 2026-11-26：降级也按默认白名单收窄（DEFAULT_EMPLOYEE_CAPABILITIES 已含 8 项协作面），
                // 协作工具不再无条件豁免；Lead 专属一律摘掉。
                const deny = new Set(keepBaseInteractionTools(employeeDenyTools(names, DEFAULT_EMPLOYEE_CAPABILITIES)))
                for (const n of EMPLOYEE_LEAD_TOOL_IDS) deny.add(n)
                if (deny.size > 0) {
                  result.tools = (result.tools as { name?: unknown }[]).filter(
                    (t) => typeof t !== 'object' || t === null || !deny.has(String((t as { name?: unknown }).name)),
                  )
                  log().warn('降级装配：工具已收窄到默认能力（不含 Lead 专属工具）', {
                    ...WHERE,
                    fields: { sessionId, kept: DEFAULT_EMPLOYEE_CAPABILITIES.length, removed: deny.size },
                  })
                }
              } else if (COLLAB_TOOL_SET.size > 0) {
                result.tools = (result.tools as { name?: unknown }[]).filter(
                  (t) => typeof t !== 'object' || t === null || !COLLAB_TOOL_SET.has(String((t as { name?: unknown }).name)),
                )
              }
            }
            // ③ 员工自己的系统提示（**整套替换**）。
            if (cap !== undefined && Array.isArray(result.sections)) {
              log().info('system-prompt/assemble 钩子进入（员工会话，开始整套替换）', {
                ...WHERE,
                fields: { employeeId: cap.employeeId, sessionId, mode: currentMode(sessionId) },
              })
              // ③a 状态 md 段先算：身份段要按「这次到底注入了没有」决定是否加路径口径。
              // ⚠️ 只注入「当前会话所在群」的记忆（单聊=空=只看 SELF.md），绝不带同员工其它群的内容。
              // P1-4：域边界消费 common memoryDomainsForContext(ctx)（ctx 由会话维度推导）。
              const { teamIds, ctx: memoryCtx } = await currentTeamIdsForSession(sessionId)
              // 群设定（2026-11-25）：与记忆同源（都按会话维度收敛），但用途不同 —— 它进协作协议段末尾。
              // 放在这里算，是因为「这一轮到底是哪个群」只在会话维度上才答得准。
              const teamPrompt = await currentTeamPromptFor(teamIds)
              // 工作空间（2026-11-27）：与群设定**同源同维度**——群里取当前群根、单聊取个人空间。
              // 放在这里算，是因为「这一轮到底在哪个空间」只在会话维度上才答得准。
              const sessionWorkspace = await currentWorkspaceForSession(cap.employeeId, teamIds, memoryCtx)
              // 长期记忆「与」两个开关（2026-11-03 接线）：
              //   模块总闸 `longConversation.memory.enabled`（设置页「长期记忆」）× 员工级 `long_term_memory`。
              //   此前模块总闸是死配置（设置页能关、实际只认员工级），关掉根本不生效。
              const memoryCfg = getEmployeeModuleSettings().longConversation.memory
              const memoryOn = cap.employee.longTermMemory && memoryCfg.enabled
              const stateSections = memoryOn
                ? [
                    ...buildEmployeeStateSections(cap.employeeId, teamIds, memoryCfg.sectionCharBudget, memoryCtx),
                    // P1-2：检索记忆段（memory.retrieval.enabled 默认关；关 = 等价现状）。
                    ...(await retrievalSectionsFor({ employeeId: cap.employeeId, name: cap.employee.name }, teamIds)),
                  ]
                : []
              // ③b 工具目录真源 = 当前 agent **实际可见**的 schemas 快照（pre-step restrict 已生效）。
              //     ⚠️ 不能读 `result.tools`：vendor `core/system-prompt/src/index.ts:674-694`
              //     的 assemble waterfall 里传给钩子的 assembly **不含 tools**，tools 是
              //     `next()` 返回之后才由 SystemPrompt 用 `{ ...transformed, tools }` 附加上去的。
              //     旧实现读 result.tools 恒为 undefined → 工具目录被喂空清单，提示词写成
              //     「本会话没有挂任何工具」，模型于是回「当前会话没有可用的交互工具」，
              //     ask_user_question / present 明明在 wire 上却永远不会被调用（2026-11-12 修复）。
              //     ② 的 wire 过滤在 result.tools 为 undefined 时同样是 no-op，
              //     实际裁剪一直靠 pre-step 的 restrict —— 这里用同一份 deny 减法，
              //     保证「提示里有的工具一定调得到」（含常驻豁免的交互/协作工具）。
              const visibleSchemas = (() => {
                const t = c.tools
                if (t === undefined || typeof t.schemas !== 'function' || agentEarly === undefined) return []
                const deny = new Set(denyFor(agentEarly, cap))
                return t.schemas(agentEarly)
                  .filter((s) => typeof s.name === 'string' && s.name !== '' && s.name !== RUN_CODE_NAME && !deny.has(s.name))
                  .map((s) => ({
                    name: s.name,
                    description: typeof s.description === 'string' ? s.description : '',
                    ...(s.parameters !== null && typeof s.parameters === 'object'
                      ? { parameters: s.parameters as Record<string, unknown> }
                      : {}),
                  }))
              })()
              const wireNames = visibleSchemas.map((s) => s.name)
              const usableLocal = wireNames.filter((n) => !COLLAB_TOOL_SET.has(n))
              const matrix = loadPermissionMatrix()
              log().info('权限矩阵已加载', { ...WHERE, fields: { employeeId: cap.employeeId } })
              const configured = normalizeCapabilityAllowlist(cap.allowlist, matrix.toolGroups)
              const unresolved = configured.filter((n) => !usableLocal.includes(n))
              // ③c 素材：协作面（团队协议段）、技能目录、工作空间、当前权限档。
              const collab = await collabInfoFor(cap.employeeId)
              // 2026-11-27：单聊（无当前群）= 个人空间；群聊/任务会话 = 群级工作空间。
              const workspaceScope: 'team' | 'personal' =
                teamIds.length === 0 || memoryCtx === 'employee-chat' ? 'personal' : 'team'
              // 2026-11-27：工作空间真源 = 按会话动态解析的那一个（群根 / 个人空间）。
              // 不再用 `result.variables.cwd`（DSH 进程的 cwd，可能与员工空间无关），
              // 也不再用 collab.workspacePath（多群去重后 >1 个就 undefined，多群员工完全没工作空间口径）。
              const workspace = sessionWorkspace
              const skillCatalog = await skillCatalogFor(cap.skills, workspace)
              // ③d 总装：身份 → 权限（三档，矩阵实时渲染）→ 工具目录（wire 实测）→ 技能 → 设置
              //     → 协作协议 → 状态 md。工具目录直接取 wire，所以「提示里有的工具一定调得到」。
              const own = buildEmployeePromptSections({
                employee: {
                  id: cap.employee.id,
                  name: cap.employee.name,
                  nickname: cap.employee.nickname,
                  role: cap.employee.role,
                  persona: cap.employee.persona,
                  kind: cap.employee.kind,
                },
                mode: currentMode(sessionId),
                matrix,
                // 2026-11-12：数据源改为 ③b 算出的「真实可见 schemas」，不再读恒为 undefined 的
                // `result.tools`（vendor 在 waterfall 之后才附加 tools，见 ③b 注释）。
                tools: visibleSchemas,
                collabTools: COLLAB_TOOL_SET,
                skillIds: cap.skills,
                skillCatalog,
                ...(workspace === undefined ? {} : { workspace }),
                model: cap.employee.model,
                longTermMemory: memoryOn,
                collab:
                  collab !== undefined && collab.teams.length > 0
                    ? // selfIsLead 决定是否带 Lead 专属协议段（派活/看板/叫停）——只有 kind='lead'
                      // 才有那批工具，写错会让普通员工去调它没有的工具。
                      buildCollabProtocolSection({
                        ...(collab as CollabInfo),
                        selfIsLead: cap.employee.kind === 'lead',
                        ...(teamPrompt === undefined ? {} : { teamPrompt }),
                        // 显式覆盖 collabInfoFor 的老 workspacePath（多群去重那套已废弃）：
                        // 解析不到就一个字都不写，绝不把别的群的路径漏进本群上下文。
                        workspacePath: workspace,
                        workspaceScope,
                      })
                    : null,
                stateSections,
              })
              // ③d′ 工作区目录约定（2026-12-04）：全行业通用、纯软约束。
              // 只有**团队群级空间**才注入；个人私聊空间一律不进（私聊与群聊内容彻底隔离）。
              // 骨架目录在这里一次性幂等补齐，存量团队（建团队时还没有这套约定）下一轮会话自动获得。
              // 独立成段而不是塞进 collab-contract：那个文件是前后端共用的零依赖契约，
              // 不能引入 node:fs，也不该让它知道目录约定这种运行时细节。
              if (workspaceScope === 'team' && typeof workspace === 'string' && workspace !== '') {
                scaffoldTeamWorkspaceOnce(workspace)
                own.push({
                  name: 'dasep:workspace-layout',
                  text: renderWorkspaceLayoutHint(),
                  interpolate: false,
                })
              }
              // ③e 整套替换：外来段只留 MCP 服务端的工具说明书（见 KEPT_FOREIGN_SECTION_PREFIX）。
              const keptForeign = (result.sections as { name?: unknown }[]).filter(
                (s) => typeof s.name === 'string' && s.name.startsWith(KEPT_FOREIGN_SECTION_PREFIX),
              )
              const dropped = result.sections.length - keptForeign.length
              result.sections = [...own, ...keptForeign]
              // ③f 主程序的 runtime-context（DASEP Runtime Permissions / 业务表单）不再注入：
              //     权限与工具口径已在 ③d 里由模块自己说清楚，留着就是两套说法互相打架。
              result.contexts = []
              // 诊断（**无条件**打）：员工会话频率低，每轮一条可接受；「改了提示词没生效」时，
              // 这条能直接区分「没进这个分支」/「工具被档位摘了」/「技能没在注册表里」。
              log().info('员工提示词：已整套替换（主程序 sections 全部丢弃）', {
                ...WHERE,
                fields: {
                  employeeId: cap.employeeId,
                  mode: currentMode(sessionId),
                  dropped,
                  keptForeign: keptForeign.map((s) => s.name),
                  sections: own.map((s) => s.name),
                  chars: own.reduce((n, s) => n + s.text.length, 0),
                  allowlistSize: cap.allowlist.length,
                  normAllowSize: configured.length,
                  usableTools: usableLocal,
                  unresolvedTools: unresolved,
                  skillIds: cap.skills,
                  skillMissing: cap.skills.filter((s) => !skillCatalog.some((c) => c.name === s)),
                  longTermMemory: memoryOn,
                  memorySectionBudget: memoryCfg.sectionCharBudget,
                  stateCount: stateSections.length,
                  hasCollab: collab !== undefined && collab.teams.length > 0,
                  workspace,
                  // 群设定注入结果（2026-11-25）：排查「我填了但我没看到生效」时，
                  // 三个字段就能定因 —— 没 teamId = 会话不在群里；chars=0 = 该群没设定；
                  // 有 chars 却没进 wire = 镜像/前端侧问题，不用再猜。
                  teamId: teamIds.length > 0 ? teamIds[0] : null,
                  teamPromptTeam: teamPrompt === undefined ? null : teamPrompt.team,
                  teamPromptChars: teamPrompt === undefined ? 0 : teamPrompt.text.length,
                },
              })
            }
          }
          // ⑤ 链路底座镜像（2026-11-04，team 会话）：系统提示 + 工具清单落会话镜像
          //    （role system/tool，去重、跳 FTS、fail-open）—— 群聊「推理链路」tab 才有
          //    单聊那样的「请求底座」行。单聊/任务会话不落（它们的链路走 DSH 真事件）。
          try {
            await mirrorTeamChainBase(
              sessionId,
              Array.isArray(result.sections) ? (result.sections as { name?: unknown; text?: unknown }[]) : undefined,
              Array.isArray(result.tools) ? (result.tools as unknown[]) : undefined,
            )
          } catch (errChain) {
            // 参考 employee-session-service.ts：异常统一 logCatch（error 级 + stack + 文件/函数坐标）。
            logCatch(log(), { ...WHERE, fn: 'assemble.mirrorTeamChainBase' }, errChain, { sessionId })
          }
          return result
        } catch (err) {
          // 失败绝不打断装配：退回 next() 的原装配结果（= 主程序提示词，员工这一轮「退化」成普通会话）。
          // 注意：这时员工仍受 restrict / 白名单约束，只是提示词口径不对 —— 属可观测的降级，不是越权。
          logCatch(log(), { ...WHERE, fn: 'assemble' }, err)
          return next()
        }
      }),
      { prepend: true },
    )

  /**
   * tools/pre-execute：员工会话的白名单外工具调用（wire 里本已不可见，只可能幻觉）→ deny。
   * 与 auto-tool-profile 的 hiddenByUs 兜底同款：只在「白名单外且确实是我们藏掉的」才拦；
   * 其余一律 next() 放行（含云端 MCP / 技能工具，它们不在 hiddenByUs）。
   */
  c.on(
    'tools/pre-execute',
    (async (execRaw: unknown, next?: () => Promise<unknown>) => {
      try {
        const agent = (execRaw as { agent?: object } | undefined)?.agent
        const name = typeof (execRaw as { name?: unknown })?.name === 'string'
          ? ((execRaw as { name: string }).name)
          : ''
        if (agent === undefined || agent === null || name === '') {
          return typeof next === 'function' ? next() : undefined
        }
        const st = states.get(agent)
        // 员工会话的**写文件硬守卫**：与白名单无关、与沙箱档无关，先过这一关 ——
        // 越界（不在自己的工作空间）或「默认产物名 + 用户没让存」一律拒绝。
        if (st !== undefined) {
          const writeSessionId = sessionIdOf(agent)
          if (writeSessionId !== '') {
            const args = (execRaw as { arguments?: unknown }).arguments
            const denial = await employeeWriteDenial(writeSessionId, name, args)
            if (denial !== undefined) return denial
            // **技能激活门**（2026-11-01）：`skill` 只允许激活员工配置里的技能。
            // 为什么必须有：技能一旦激活，它声明的工具就进了「有效工具集」→ 上 wire。
            // 不设这道门，模型可以自己激活一个没配的技能把工具带进来，等于绕过白名单。
            if (name === SKILL_TOOL_NAME) {
              const lookup = await lookupEmployeeCapability(writeSessionId)
              // 降级/非员工会话 → 技能集为空（fail-closed：连员工是谁都查不到时，不许激活任何技能）。
              const requested = readSkillName(args)
              const allowedSkills = new Set(lookup.kind === 'employee' ? lookup.cap.skills : [])
              if (requested === '' || !allowedSkills.has(requested)) {
                log().info('员工技能门：拒绝激活未配置的技能', {
                  ...WHERE,
                  fields: { employeeSession: writeSessionId, requested, configured: [...allowedSkills] },
                })
                return {
                  kind: 'deny',
                  reason:
                    `[数字员工技能边界] 技能「${requested === '' ? '(未指定)' : requested}」不在本员工的技能配置内。` +
                    '只能激活能力设置里勾选的技能；没有可用的技能就直接说明做不到或换一种不需要该技能的做法。',
                }
              }
            }
          }
        }
        if (st === undefined || st.hiddenByUs.size === 0 || !st.hiddenByUs.has(name)) {
          return typeof next === 'function' ? next() : undefined
        }
        log().info('员工能力白名单：拒绝白名单外工具调用', {
          ...WHERE,
          fields: { employee: st.employeeId, name },
        })
        return {
          kind: 'deny',
          reason:
            `[数字员工能力边界] 工具「${name}」不在本员工的能力白名单内，当前会话不可用。` +
            '不要尝试调用白名单外的工具；改用白名单内工具或直接说明做不到。',
        }
      } catch (err) {
        log().warn('员工注入 pre-execute 失败（放行）', {
          ...WHERE,
          fields: { error: String(err) },
        })
        return typeof next === 'function' ? next() : undefined
      }
    }) as never,
  )

  // ⚠️ pre-step / pre-execute 在上文已直接 `c.on(...)` 注册；assemble **必须显式触发**
  // `registerAssembleHook()` —— 它只是个返回 dispose 的闭包，不调用就永远不注册。
  // （2026-10-29 实测踩坑：从首次提交 4012e39 起本函数就只定义未调用，导致 persona 段 /
  // 协作协议段 / 员工状态 md 段**从未注入过**，而 pre-step 的工具裁剪一直生效，极易误判
  // 「注入链路是通的」。写法照抄 dasep-auto-tool-profile：优先 effect 包裹，无 effect 直接调。）
  if (typeof assembleHookCtx.effect === 'function') {
    assembleHookCtx.effect(registerAssembleHook, 'dasep-employee: assemble 补刀（persona + 协作协议 + 状态 md）')
  } else {
    registerAssembleHook()
  }

  // ---------- S25d 回复捕获器（员工回复 → IM 回发出站队列） ----------
  // 挂 `agent/assistant-stream`（global:true，与 vendor history.ts 同款挂法，跨 scope 收帧）。
  // 帧：start{attemptId,revision,turn,step} / chunk{index,chunk:StreamChunk} / end{index,outcome}。
  // 按 (sessionId, turn) 聚合所有 step 的 text-delta / reasoning-delta；
  // 2026-12-04 起只在 session/event 的 turn/end 真正结束时回写一次（旧口径每个 step 的
  // end 帧都 flush，同一个模型轮次在群里刷 N 条）→ 查 dasep_im_reply_route（S25 会话回发路由）
  // → 写 outbox（dasep-im 模块轮询回发外部）。
  // 员工回复 = DSH 流的 text-delta；非 IM 会话（无路由）直接跳过；任何失败不抛。
  type S25StreamFrame = {
    type?: string
    attemptId?: unknown
    turn?: number
    step?: number
    index?: number
    /** 流式分块：text-delta / reasoning-delta / block-end 等；类型窄，这里只取需要的字段。 */
    chunk?: {
      type?: string
      text?: unknown
      block?: { type?: string; text?: unknown }
    }
    outcome?: { kind?: string }
  }
  interface S25ReplyAgg {
    /** 2026-12-04：每个 step 的正文单独存一段，turn/end 时 join 成一条群消息。 */
    textParts: string[]
    /** 推理链路（reasoning-delta 聚合；issue 1：群里要显示「推理过程」）。 */
    reasoningParts: string[]
    /** 当前聚合到哪个 step；换 step 才新开一段，同一 step 的 delta 往段尾追加。 */
    lastStep?: number
    timer: ReturnType<typeof setTimeout> | null
    flushed: boolean
  }

  const replyAggs = new Map<string, S25ReplyAgg>()
  /**
   * `${sessionId}:${turn}` → 本轮模型请求摘要（2026-11-08「复制元数据」）。
   * `session/event` 的 assistant/message 定稿帧按轮汇总（一轮多 step 用 mergeModelRequests 累加），
   * flushReply 回写聊天室时取走并随行落 `dasep_chat_message.model_json`。
   * 全局监听会收到所有会话：上限 500 条，超出清最旧 250 条（不设定时器，避免热路径堆 timer）。
   */
  const turnModelRequests = new Map<string, MessageModelRequest>()
  const recordModelRequest = (key: string, request: MessageModelRequest): void => {
    const prev = turnModelRequests.get(key)
    turnModelRequests.set(key, prev === undefined ? request : mergeModelRequests(prev, request))
    if (turnModelRequests.size > 500) {
      for (const k of Array.from(turnModelRequests.keys()).slice(0, 250)) turnModelRequests.delete(k)
    }
  }
  /** 诊断：每会话见过的未识别 chunk 类型（避免重复刷日志）。 */
  const diagChunkTypes = new Map<string, Set<string>>()
  /**
   * sessionId → 是否员工会话（缓存）。
   * `agent/assistant-stream` 是**全局**监听，普通聊天每一轮也会进来；这里用一次缓存查询把
   * 非员工会话廉价挡掉，避免每轮都白跑 3 条 DB 查询、也避免刷「非员工会话」日志。
   */
  const empSessionCache = new Map<string, boolean>()
  const isEmployeeSession = async (sessionId: string): Promise<boolean> => {
    const hit = empSessionCache.get(sessionId)
    if (hit !== undefined) return hit
    if (!(await ensureStores())) return false
    let val = false
    try {
      val = (await sessionStore!.getBySession(sessionId)) !== undefined
    } catch (err) {
      log().warn('员工会话判定查询失败（按非员工会话处理）', { ...WHERE, fields: { sessionId, error: String(err) } })
      val = false
    }
    if (empSessionCache.size > 1000) empSessionCache.clear()
    empSessionCache.set(sessionId, val)
    return val
  }
  const flushReply = (key: string, sessionId: string): void => {
    const agg = replyAggs.get(key)
    if (agg === undefined || agg.flushed) return
    agg.flushed = true
    if (agg.timer !== null) {
      clearTimeout(agg.timer)
      agg.timer = null
    }
    // 同一 session+turn 的 N 个 step 在这里合成一条（2026-12-04）。
    const text = joinReplyStepParts(agg.textParts).trim()
    const reasoning = joinReplyStepParts(agg.reasoningParts).trim()
    if (text === '') {
      // 2026-10-31 可观测性：此前静默 return，「回复为什么没进群」查无对证。
      // turn/end 已到但聚合为空 = chunk 帧一个 text-delta 都没聚合到（帧形状/监听问题）。
      // 2026-11-26 降级为 warn：模型中止 / 429 时这几乎是必然结果（思考有、正文 0），
      // 同一轮紧接着已由 session/event 落「回复失败」状态标记进群 —— 这里再报 ERROR
      // 只是把同一件事刷两遍，日志里一屏都是它，反而把真问题埋了。
      log().warn('员工回复捕获：end 已到但聚合文本为空（未回写；终态以状态标记为准）', {
        where: 'dasep-employee/employee-assembly#flushReply',
        fields: { sessionId, key, reason: 'empty-aggregation' },
      })
      return
    }
    void (async () => {
      try {
        if (!(await ensureStores())) return
        // 只处理员工会话：全局监听会把普通聊天也带进来，缓存挡掉（非员工直接返回）。
        if (!(await isEmployeeSession(sessionId))) return
        // 2026-11-08：取走本轮模型请求摘要（session/event 汇总），随回复正文落库供元数据复制。
        // 取完即删，避免同一 key 的旧数据串到后续轮次 / 常驻内存。
        const modelRequest = turnModelRequests.get(key) ?? null
        turnModelRequests.delete(key)
        // 长期记忆·自动蒸馏（2026-11-01）：员工一轮回复落定，best-effort 蒸馏进状态 md。
        // 三个作用域（员工 SELF.md / 群 TEAM.md / 群员工 <employeeId>.md）按会话维度推导；
        // LLM 未注入 / 员工关长期记忆 / 停用 / 模型调用失败 均静默跳过，绝不阻断回复回发。
        const distillLlm = getDistillLlm()
        if (distillLlm !== null) {
            void distillFromTurn({
                distillLlm,
                employees: employeeStore!,
                sessionStore: sessionStore!,
                teams: teamStore!,
                taskBoard: taskBoardStore ?? undefined,
                sessionId,
                replyText: text,
                // P0-5：蒸馏 LLM 成本落 dasep_audit（memory/distill；估算口径，见 memory-billing.ts）。
                onBilling: (b) =>
                    recordMemoryBilling(auditStore, {
                        action: MEMORY_BILLING_ACTIONS.distill,
                        actorKind: 'employee',
                        employeeId: b.employeeId,
                        userId: 'user:local',
                        teamId: b.teamId,
                        target: sessionId,
                        kind: b.kind,
                        inputChars: b.inputChars,
                        outputChars: b.outputChars,
                    }),
            }).catch((err: unknown) => {
              logCatch(log(), { ...WHERE, fn: 'flushReply.distillFromTurn' }, err, { sessionId })
            })
        }
        // S25 回发出站：有 IM 会话路由 → 入 outbox（dasep-im 模块轮询回发外部）。
        const route = await imBridgeStore!.getReplyRoute(sessionId)
        if (route !== undefined) {
          await imBridgeStore!.enqueueOutbox({ channel: route.channel, chatType: route.chatType, externalKey: route.externalKey, text })
          log().info('员工回复已入 IM 回发出站队列', {
            ...WHERE,
            fields: { sessionId, channel: route.channel, chatType: route.chatType, chars: text.length },
          })
        }
        // P3/S31：员工回复回写团队聊天室——群里 @ 员工的回答从此可见。
        // ⚠️ 必须在 markReplied **之前**：flushEmployeeReplyToChat 靠 getAwaitingBySession 判定
        // 「Lead 意图会话」并跳过（Lead 的回复由意图消费者以 Lead 身份回发，避免同一句话进群两次）。
        // 若先 markReplied（awaiting→pending），这里就判定不出意图会话 → 回写 + 消费者 = 双发。
        // P1-0 双写镜像（方案 A）：会话维度回复先镜像到 SQLite（fail-open，不阻断回写）。
        // 2026-11-04 起含 **team** 会话：群聊「推理链路」tab 读会话镜像，没有 assistant 行
        // 就只有「提问」没有「模型回复」（用户实报）。群聊聊天室仍走 flushEmployeeReplyToChat
        // 落 dasep_chat_message（S11 权威）—— 镜像是补充展示/检索数据，不冲突。
        try {
          if (longConvMessageStore !== undefined && text.trim() !== '') {
            const sess = await sessionStore!.getBySession(sessionId)
            if (sess !== undefined && (sess.chatKind === 'chat' || sess.chatKind === 'task' || sess.chatKind === 'team')) {
              const mapKey: SessionMapKey = { scenario: toScenario(sess.chatKind), owner: sess.employeeId, contextKey: sess.sessionKey }
              await longConvMessageStore.append({
                id: randomUUID(),
                mapKey,
                role: 'assistant',
                content: text,
                createdAt: new Date().toISOString(),
              })
            }
          }
        } catch (err3) {
          // fail-open：镜像失败绝不阻断回复回写（可见性优先）
          logCatch(log(), { ...WHERE, fn: 'flushReply.mirrorSessionMessage' }, err3, { sessionId })
        }
        try {
          const sink = await flushEmployeeReplyToChat(
            {
              sessionStore: sessionStore!,
              employees: employeeStore!,
              teams: teamStore!,
              chat: chatStore!,
              audit: auditStore!,
              leadIntents: leadIntentStore!,
              taskBoard: taskBoardStore,
              // P1-1：回复截断与聊天室入库上限同源（现读配置）。
              contentMaxChars: () => getEmployeeModuleSettings().longConversation.dialog.chatMessageMaxChars,
              // 2026-11-26：任务会话跑通/失败都要收口「这一轮执行」（全链路断点的修复点）。
              onTaskTurnEnd: taskTurnEndForward,
              // 2026-12-01：员工明确拒接 → 立即回收 + 真人选人问询（不 await，绝不阻塞回写）。
              onTaskDecline: taskDeclineForward,
            },
            sessionId,
            text,
            reasoning,
            modelRequest,
          )
          if (sink.written) {
            log().info('员工回复已回写团队聊天室', { ...WHERE, fields: { sessionId, chars: text.length } })
          } else if (sink.reason !== undefined && sink.reason !== '空文本') {
            // 用 info（而不是 debug）：这是「员工回了但群里没看到」的唯一可观测线索。
            log().info(`员工回复未回写聊天室（${sink.reason}）`, { ...WHERE, fields: { sessionId } })
            // 2026-11-07：回写异常 = 这一轮的回复丢了，不能只躺在日志里。
            // 走与 turn/end 终态同一条群聊路由补一条状态行（仅 written=false，不会双发）。
            if (sink.reason === '回写异常') {
              try {
                await flushTeamAgentStatus(
                  {
                    sessionStore: sessionStore!, employees: employeeStore!, teams: teamStore!,
                    chat: chatStore!, audit: auditStore!, leadIntents: leadIntentStore!, taskBoard: taskBoardStore,
                    onTaskTurnEnd: taskTurnEndForward,
                  },
                  sessionId,
                  { kind: 'reply-error', message: '回复失败：回复回写聊天室异常，请重试' },
                )
              } catch (statusErr) {
                logCatch(log(), { ...WHERE, fn: 'flushReply.replyErrorFallback' }, statusErr, { sessionId })
              }
            }
          }
        } catch (err2) {
          // 回写失败绝不阻断会话（只丢可见性，不影响员工产出）
          logCatch(log(), { ...WHERE, fn: 'flushReply.flushEmployeeReplyToChat' }, err2, { sessionId })
        }
        // S26b Lead 意图回填：该会话是团队 Lead 且有待判定的意图（awaiting）→ markReplied 补
        // reply_text 并置 pending（employee 模块 2s 轮询解析 @ → 落板指派 / 讨论回发聊天室）。
        // 放在回写之后（见上：回写侧靠 awaiting 判定跳过，markReplied 会翻成 pending）。
        const intent = await leadIntentStore!.getAwaitingBySession(sessionId)
        if (intent !== undefined) {
          await leadIntentStore!.markReplied(intent.id, text)
          log().info('Lead 回复已回填意图（等待分派消费者处理）', {
            ...WHERE,
            fields: { sessionId, intentId: intent.id, chars: text.length },
          })
        }
      } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'flushReply' }, err, { sessionId })
      }
    })()
    // 延迟清理聚合状态（1 分钟后释放；同 turn 不再复用）。
    setTimeout(() => replyAggs.delete(key), 60_000)
  }
  /**
   * 一轮模型输出真正结束时统一回写（2026-12-04）。
   *
   * 触发点：`session/event` 的 `turn/end`（一个 turn 只有一次，晚于该轮所有 step 的
   * assistant-stream end）。旧实现在**每个 step 的 end 帧**就 flush，于是同一个
   * session+turn 的 N 个 step 在群里刷 N 条（实证：09:59:53 / 10:00:03 / 10:04:13 /
   * 10:09:31 四个 step，群里 10:00 / 10:05 / 10:10 三条回复）。
   * 这里一次把该会话所有未 flush 的聚合回写；`agent/disposed` 继续兜底没有 turn/end 的路径。
   */
  const flushSessionTurns = (sessionId: string): void => {
    for (const key of [...replyAggs.keys()]) {
      if (!key.startsWith(`${sessionId}:`)) continue
      const agg = replyAggs.get(key)
      if (agg === undefined || agg.flushed) continue
      if (agg.timer !== null) {
        clearTimeout(agg.timer)
        agg.timer = null
      }
      flushReply(key, sessionId)
    }
  }
  // 捕获器挂**插件自身 ctx**（真 cordis，与 vendor session-controller/history.ts 同层）：
  // `agent/assistant-stream` 是 **agent 作用域**事件，`{global:true}` 只有挂在插件层才收得到。
  // 此前挂在 `c.inject(['tools'])` 出来的 scoped 子 ctx 上，实测一个帧都收不到（全历史 0 条
  // 「员工回复已回写」日志、0 条「非员工会话」warn → 监听压根没触发），这正是「群里 @ 员工
  // 没反应」除 roster 之外的另一半根因。
  const capCtx = (pluginCtx ?? c) as MinimalCtx
  const capOn = (capCtx.on === undefined ? c.on : capCtx.on) as NonNullable<MinimalCtx['on']>
  /**
   * attemptId → turn 映射（2026-10-31 根因修复）。
   * vendor `assistant-stream.ts`：start 帧带 turn/step，**chunk 与 end 帧不带 turn**
   * （只有 attemptId/index/...）。此前捕获器入口一刀切 `frame.turn !== number → return`，
   * chunk/end 全部早退 → 文本零聚合、flush 永不调度 → 员工回复整轮丢失且零日志
   * （2026-10-31 12:09 「小丽，在吗？」实测复现：start 日志 7 条、回写日志 0 条）。
   * attemptId 三帧都有（`sessionId:attempt`），start 时登记、chunk/end 反查，end 后清理。
   */
  const attemptTurns = new Map<string, number>()
  capOn.call(
    capCtx,
    'agent/assistant-stream',
    ((payload: unknown) => {
      try {
        const p = payload as { agent?: object; frame?: S25StreamFrame } | undefined
        const agent = p?.agent
        const frame = p?.frame
        if (agent === undefined || agent === null || frame === undefined) return
        const sessionId = sessionIdOf(agent)
        if (sessionId === '') return
        // turn 解析：start 直接带；chunk/end 无 turn → 用 attemptId 反查。
        const attemptId = typeof frame.attemptId === 'string' ? frame.attemptId : ''
        let turn = typeof frame.turn === 'number' ? frame.turn : (attemptId !== '' ? attemptTurns.get(attemptId) : undefined)
        if (typeof turn !== 'number') {
          // start 必先到（同 attempt），理论上不会 miss；留 warn 防再静默。
          if (frame.type !== 'start') {
            log().warn('员工回复捕获：帧缺 turn 且 attemptId 无映射（丢弃）', {
              ...WHERE,
              fields: { sessionId, type: frame.type, attemptId },
            })
          }
          return
        }
        const key = `${sessionId}:${turn}`
        if (frame.type === 'start') {
          if (attemptId !== '') {
            if (attemptTurns.size > 500) attemptTurns.clear()
            attemptTurns.set(attemptId, turn)
          }
          const agg = replyAggs.get(key)
          if (agg === undefined) {
            replyAggs.set(key, {
              textParts: [''], reasoningParts: [''],
              lastStep: typeof frame.step === 'number' ? frame.step : undefined,
              timer: null, flushed: false,
            })
          } else if (agg.flushed) {
            // 已 flush 的 turn 再次出现（罕见）：视为新一轮，清空重聚。
            agg.textParts = ['']
            agg.reasoningParts = ['']
            agg.flushed = false
            agg.lastStep = typeof frame.step === 'number' ? frame.step : undefined
          } else if (typeof frame.step === 'number' && frame.step !== agg.lastStep) {
            // 2026-12-04：同一个 session+turn 的第 2..N 个 step 共用这份聚合，
            // 换 step 才新开一段；step 内的 delta 仍往当前段尾追加（否则每个字一行）。
            agg.textParts.push('')
            agg.reasoningParts.push('')
            agg.lastStep = frame.step
          }
          // 诊断：仅对员工会话打一条 info（低频，不刷屏），证明捕获器确实收到了帧——
          // 下次排查「群里 @ 员工没反应」时，先搜「员工回复捕获」即可区分「帧没到」还是「回写被跳」。
          void isEmployeeSession(sessionId).then((emp) => {
            if (emp) {
              log().info('员工回复捕获：收到 assistant-stream（start）', {
                ...WHERE,
                fields: { sessionId, turn, step: frame.step },
              })
            }
          })
          return
        }
        if (frame.type === 'chunk') {
          const agg = replyAggs.get(key)
          const ch = frame.chunk
          if (agg !== undefined && !agg.flushed && ch !== undefined && ch !== null) {
            // 可见回复正文：① 流式 text-delta 累加；② 部分适配器不发 text-delta、只在
            // block-end 一次性给完整 text 块 → 兜底填一次（仅当尚未拿到任何正文）。
            // 两者不会同时出现，故不重复。
            if (ch.type === 'text-delta' && typeof ch.text === 'string' && ch.text !== '') {
              appendReplyStepDelta(agg.textParts, ch.text)
            } else if (
              ch.type === 'block-end' &&
              ch.block?.type === 'text' &&
              typeof ch.block.text === 'string' &&
              ch.block.text !== '' &&
              (agg.textParts.length === 0 || agg.textParts[agg.textParts.length - 1] === '')
            ) {
              // 部分适配器不发 text-delta，只在 block-end 一次性给完整文本。
              appendReplyStepDelta(agg.textParts, ch.block.text)
            }
            // 推理链路（reasoning-delta）：单独聚合（issue 1：聊天室要显示「推理过程」）。
            if (ch.type === 'reasoning-delta' && typeof ch.text === 'string' && ch.text !== '') {
              appendReplyStepDelta(agg.reasoningParts, ch.text)
            }
            // 诊断（一次/会话/类型）：chunk 既不是已知正文/推理型、聚合也仍为空 → 记一帧真实 type，
            // 便于「回复还是没进群」时确认是不是运行时帧形状又变了（避免再次静默丢回复）。
            const ignorable = ch.type === 'block-start' || ch.type === 'tool-call-delta' || ch.type === 'usage' || ch.type === 'finish'
            if (!ignorable && agg.textParts[agg.textParts.length - 1] === '' && agg.reasoningParts[agg.reasoningParts.length - 1] === '' && ch.type !== undefined) {
              const seen = diagChunkTypes.get(sessionId) ?? new Set<string>()
              if (!seen.has(ch.type)) {
                seen.add(ch.type)
                diagChunkTypes.set(sessionId, seen)
                void isEmployeeSession(sessionId).then((emp) => {
                  if (emp) {
                    log().info('员工回复捕获：未识别的 chunk 类型（未聚合）', {
                      ...WHERE,
                      fields: { sessionId, type: ch.type },
                    })
                  }
                })
              }
            }
          }
          return
        }
        if (frame.type === 'end') {
          if (attemptId !== '') attemptTurns.delete(attemptId)
          // 2026-12-04：step 的 end 帧**不再**触发回写。一个 turn 有 N 个 step，
          // 旧实现每个 end 都 flush（500ms debounce 根本挡不住跨几十秒/几分钟的 step），
          // 于是同一个模型轮次在群里刷 N 条。真正的一轮结束由 session/event 的 turn/end
          // 判定（见下方 sessionEvent），agent 被销毁时由 disposed 兜底。
        }
      } catch (err) {
        // 捕获器绝不抛：不影响装配链。
        logCatch(log(), { ...WHERE, fn: 'assistantStreamCapture' }, err)
      }
    }) as never,
    { global: true } as never,
  )

  // ---------- P3/U9 会话销毁补偿（agent/disposed 立即 flush） ----------
  // 回复落盘原只依赖 assistant-stream 的 end 帧（+500ms debounce）。agent 被销毁 / 会话关闭
  // 时 end 帧可能根本不到达 → 该 turn 的回复永久丢失（既不回发 IM、也不进聊天室）。
  // 此处在 disposed 时把该会话所有**尚未 flush** 的 turn 聚合立即落盘，补偿这条丢失路径。
  capOn.call(
    capCtx,
    'agent/disposed',
    ((payload: unknown) => {
      try {
        const p = payload as { agent?: object } | undefined
        const agent = p?.agent
        if (agent === undefined || agent === null) return
        const sessionId = sessionIdOf(agent)
        if (sessionId === '') return
        // 写文件守卫的用户文本快照随之释放（会话结束，不再需要判定意图）。
        lastUserText.delete(sessionId)
        // key 形如 `${sessionId}:${turn}` → 前缀匹配该会话的所有 turn（多 step 合并成一条）。
        flushSessionTurns(sessionId)
      } catch (err) {
        // 补偿绝不抛：不影响装配链。
        logCatch(log(), { ...WHERE, fn: 'agentDisposedFlush' }, err)
      }
    }) as never,
    { global: true } as never,
  )

  // ---------- 方案 A · Agent 状态标记捕获（session/event → 团队聊天室终态行，2026-11-06） ----------
  // 群聊 ②③（+①压缩）：模型调用链终态 100% 进群。`turn/end`（reason=error/aborted/max-tokens）、
  // compact-checkpoint（user/message + surfaceOp=replace + source.kind）都是**会话落库事件**而非
  // agent 广播，唯一的插件侧观察口是 `session/event`（vendor session-controller/compaction 同款挂法，
  // 挂插件层可收全量会话事件）。捕获后经 flushTeamAgentStatus 走与员工回复同一条 team/task 团队路由
  // 落 dasep_chat_message（群聊单一数据源 SQLite），前端 TeamChat 解析 <agent-status> 渲染居中状态行。
  //
  // ⚠️ 热路径：进程内**所有**会话的每条事件都进这里（含主程序聊天），必须先按事件类型同步过滤，
  // 只有 turn/end / compact-checkpoint 这类低频终态才做异步的员工会话判定（empSessionCache 挡非员工）。
  type StatusSessionEvent = {
    type?: unknown
    data?: unknown
    surfaceOp?: unknown
  }
  /** 本轮 llm/retry 计数（sessionId → 最近一次 {retry,max}；turn/start 归零、turn/end 消费）。 */
  const statusRetryInfo = new Map<string, { retry: number; max: number }>()
  /** session/event 载荷里的会话对象 → sessionId（header.id；与 acp 同款取法）。 */
  const sessionIdOfSubject = (subject: unknown): string => {
    const id = (subject as { header?: { id?: unknown } } | undefined)?.header?.id
    return typeof id === 'string' ? id : ''
  }
  /** 状态落库的依赖包（与 flushReply 同一套 store 组装）。 */
  const statusDeps = async (): Promise<Parameters<typeof flushTeamAgentStatus>[0] | undefined> => {
    if (!(await ensureStores())) return undefined
    return {
      sessionStore: sessionStore!,
      employees: employeeStore!,
      teams: teamStore!,
      chat: chatStore!,
      audit: auditStore!,
      leadIntents: leadIntentStore!,
      taskBoard: taskBoardStore,
      contentMaxChars: () => getEmployeeModuleSettings().longConversation.dialog.chatMessageMaxChars,
      // 2026-11-26：终态标记（失败/停止/截断）落库后立刻收口这一轮执行 + 触发失败闭环。
      onTaskTurnEnd: taskTurnEndForward,
    }
  }
  capOn.call(
    capCtx,
    'session/event',
    ((subject: unknown, event: unknown) => {
      try {
        const ev = event as StatusSessionEvent | undefined
        const type = typeof ev?.type === 'string' ? ev.type : ''
        // 同步快过滤：只放行五种类型，其余（tool/*、step/*…每轮几十条）零成本早退。
        if (type !== 'turn/start' && type !== 'turn/end' && type !== 'llm/retry' && type !== 'user/message' && type !== 'assistant/message') return
        const sid = sessionIdOfSubject(subject)
        if (sid === '') return
        // 2026-11-08：assistant/message 定稿帧带精确 usage / provider / model —— 按轮汇总，
        // flushReply 回写聊天室时随行落 dasep_chat_message.model_json（群聊「复制元数据」）。
        // 纯同步 Map 操作，不做异步员工会话判定（热路径）；非员工会话的条目由上限清理回收。
        if (type === 'assistant/message') {
          const info = parseAssistantMessageEvent(ev)
          if (info !== null && info.turn !== null) recordModelRequest(`${sid}:${info.turn}`, info.request)
          return
        }
        if (type === 'turn/start') {
          // 新一轮：重试计数归零（按轮累计，与前端 retryingRef 同语义）。
          statusRetryInfo.delete(sid)
          return
        }
        if (type === 'llm/retry') {
          // 只记数（同步、零 await）：任何会话的重试都记，员工判定推迟到 turn/end 消费时。
          const d = (ev as { data?: unknown }).data as { retry?: unknown; maxRetries?: unknown } | undefined
          const retry = typeof d?.retry === 'number' ? d.retry : undefined
          if (retry !== undefined) {
            if (statusRetryInfo.size > 500) statusRetryInfo.clear()
            statusRetryInfo.set(sid, { retry, max: typeof d?.maxRetries === 'number' ? d.maxRetries : retry })
          }
          return
        }
        if (type === 'turn/end') {
          // 2026-12-04：一轮模型输出真正结束——同一 session+turn 的 N 个 step 在这里
          // 一次性回写群聊（成功/失败都要收口，故放在 marker 判定之前）。
          flushSessionTurns(sid)
          const reason = (ev as { data?: unknown }).data as unknown as { reason?: unknown } | undefined
          const marker = describeAgentStatusFromTurnEnd(reason?.reason ?? reason, statusRetryInfo.get(sid))
          statusRetryInfo.delete(sid)
          if (marker === null) return
          // 终态故障（错误 / 中断 / 截断）落 error 日志，与群里/单聊里看到的行内块一一对照。
          log().error('员工会话轮次终态（回复失败 / 中断 / 截断）', {
            where: 'dasep-employee/employee-assembly#session/event',
            fields: { sessionId: sid, markerKind: marker.kind, message: marker.message },
          })
          void (async () => {
            try {
              const deps = await statusDeps()
              if (deps === undefined) return
              if (!(await isEmployeeSession(sid))) return
              await flushTeamAgentStatus(deps, sid, marker)
            } catch (err) {
              logCatch(log(), { ...WHERE, fn: 'sessionEvent.turnEnd' }, err, { sessionId: sid, markerKind: marker.kind })
            }
          })()
          return
        }
        // user/message：压缩 checkpoint（surfaceOp=replace + source.kind=compact-checkpoint）。
        // 2026-11-07 口径：**模型自动压缩完全静默** —— 不往群里写 compacted 状态行、单聊不画
        // 分隔线（前端按 CompactionSummary.origin 只放行 manual）。只留 info 日志，排查「上下文
        // 什么时候被压过 / 历史为什么变短」有据可查，对话里零打扰。
        const op = (ev as { surfaceOp?: unknown }).surfaceOp as { op?: unknown } | undefined
        const source = ((ev as { data?: unknown }).data as { source?: unknown } | undefined)?.source as { kind?: unknown } | undefined
        if (op?.op === 'replace' && source?.kind === 'compact-checkpoint') {
          void (async () => {
            try {
              if (!(await isEmployeeSession(sid))) return
              log().info('上下文自动压缩完成（静默，不产生对话消息）', {
                where: 'dasep-employee/employee-assembly#session/event',
                fields: { sessionId: sid, surfaceOp: 'replace', source: 'compact-checkpoint' },
              })
            } catch (err) {
              logCatch(log(), { ...WHERE, fn: 'sessionEvent.autoCompaction' }, err, { sessionId: sid })
            }
          })()
        }
      } catch (err) {
        // 捕获器绝不抛：不影响会话事件链。
        logCatch(log(), { ...WHERE, fn: 'sessionEvent' }, err)
      }
    }) as never,
  )
}

/**
 * 插件入口（壳侧桩调用）：注入依赖 → 按 tools 服务是否就绪选择挂载方式。
 *
 * @param ctx 插件自身 cordis ctx（DSH 传进来的那个）
 * @param injected 壳内 4 个纯函数依赖（见 EmployeeAssemblyDeps）
 */
export function applyEmployeeAssembly(ctx: unknown, injected: EmployeeAssemblyDeps): unknown {
  deps = injected
  // 记下插件自身 ctx：技能目录（提示词「可用技能」段的描述）要在装配时懒取 `ctx.get('skills')`，
  // 而 apply 阶段服务可能还没装好 —— 所以存起来，用时再取。
  hostCtx = ctx
  const c = ctx as MinimalCtx
  if (typeof c.inject === 'function') {
    // ⚠️ 第二个参数 = 插件自身 ctx。`system-prompt/assemble` 由 system-prompt **服务**的 ctx 派发，
    // 只有挂在插件层（与服务 ctx 同级/祖先）的监听才收得到——挂在 tools scoped ctx 上永远收不到。
    c.inject(['tools'], (scoped) => installEmployeeAssembly(scoped, ctx))
    return undefined
  }
  try {
    installEmployeeAssembly(ctx, ctx)
  } catch (err) {
    log().warn('员工注入装配失败（员工会话退化成普通会话）', {
      ...WHERE,
      fields: { error: String(err) },
    })
  }
  return undefined
}
