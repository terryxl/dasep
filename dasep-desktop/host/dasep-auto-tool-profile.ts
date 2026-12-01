/**
 * dasep-auto-tool-profile —— auto 模式下「按用户输入动态选工具档 + 思考强度」+
 * 「light 档本地工具不存在」的保守兜底。
 *
 * ## 它解决什么
 * 桌面端「动态工具集」的 DSH 进程侧落地（docs/dasep/token-cost-and-tool-profile.zh.md §七.2）。
 * mode=auto 时（用户没在 UI 显式选思考强度）：
 *   - 每次用户发消息 → 取最后一条用户文本 → selectToolProfile(text) → light / strong；
 *   - light → 仅保留 5 个核心本地工具（read/write/edit/glob/grep），其余本地工具
 *     从模型可见清单摘除（restrict）；
 *   - strong → 完整工具集。
 *
 * mode=manual 时不干预（用户显式选的档由 DSH 直接承载）；若从 auto 切回 manual，自动恢复全工具。
 *
 * ⚠️ **本插件不改 reasoningEffort**：effort 是否下发、发哪一档，取决于「添加模型时保存下来的
 * 能力」（`reasoningEfforts` / `defaultEffort`），由前端读目录后随请求下发。host 侧读不到这份
 * 已保存的能力 → 按「不支持」处理，一个字都不发（详见文末 agent/request 处的说明）。
 *
 * ## 四个事件的分工（缺一不可）
 *  - `agent/created`（agent 构造完成、首轮 resolve 之前）：按会话模式 / 矩阵 pin / 默认 light
 *    **预挂 restrict**。preStep() 顺序是「tools.resolve → assemble 采集工具 → 派发 pre-step」，
 *    只在 pre-step 挂 restrict 会晚于本轮 resolve，首轮 wire 仍是全量快照；created 预挂后首轮
 *    resolve / provider 采集即按裁剪后的可见集走。
 *  - `agent/pre-step`（payload 含 messages + agent，每个 step 一次）：按用户文本重算 profile +
 *    **restrict 工具**（restrict 需要 agent.ctx.tools，pre-step 里 agent 已就绪）。同时维护本 agent 的
 *    `hiddenByUs`（我们藏掉的本地工具名）与 `availableByUs`（保留的本地工具名）。
 *  - `system-prompt/assemble`（装配水瀑）：**补刀裁工具用法段落 + 兜底静态裁剪**。注意当前 vendor
 *    契约里工具声明归 provider 所有、waterfall 产物不含 `tools`（返回值用外层采集集覆盖），所以在
 *    这里回写 `result.tools` 不生效；真正决定 wire 的是 restrict（created / pre-step 挂载）。本层
 *    仍保留：裁掉被隐藏工具自带的 `tool:<name>` 提示词段落，以及一档未挂上时的静态兜底。
 *  - `tools/pre-execute`（每次工具调用前）：**保守兜底**——若模型调用了 `hiddenByUs` 里的本地工具
 *    （即「当前会话不可用」的工具），直接 deny 并回灌合成结果「工具 X 不存在，当前会话可用工具：…」，
 *    让模型重新思考、只用现有工具继续。**绝不自动扩容到 strong**。
 *
 * （`agent/request` 曾被用来写 reasoningEffort，现已移除——理由见上「不改 reasoningEffort」。）
 *
 * ## 与 dasep-skill-guard 的关系（⚠️ 关键边界）
 * skill-guard 的 hide 是**沙箱档位轴**（read-only/write/danger）兼**未来云端 MCP 工具的权限轴**；
 * 本插件是**任务复杂度轴**（light/strong）兼**本地工具的 not-found 兜底**。两者各自独立、最终都汇到
 * `agent.ctx.tools.restrict({ deny })`，互不冲突。
 *
 * **本插件的 not-found 兜底只对 `hiddenByUs`（我们自己藏掉的本地工具名）生效。云端 MCP 工具**
 * （以后经 skill-guard / approval 走独立权限逻辑）**永远不在 `hiddenByUs` 里**，因此本插件对它们
 * 一律 `next()` 放行，**完全不碰云端工具的调用权限逻辑**。这是用户明确要求的硬边界。
 *
 * ## 失败口径（与 tool-hiding / skill-guard 同款）
 * 任何一步失败不抛、不阻断调用，只 warn 并退化（藏不住 → 模型仍可见，由既有策略兜底裁决）。
 *
 * ## 加载
 * 由 host/dasep-frontend.patch.yml 的 insert 块挂载（与 dasep-prompt / dasep-skill-guard 同款）。
 */

import { getDefaultLogger, getSandboxMode, getSessionChatMode, getSessionFormRef, getSessionSkillRefs, addSessionSkillRef, isBusinessTableTool, loadPermissionMatrix, decideToolCall, type SandboxMode, CHAT_MODE_DENY_REASON } from '@dasep-ai/common'
// 方案 B：员工协作工具名集不再静态 import 模块后端，改由模块 apply() 注册到 ctx
// （ctx.dasepEmployeeCollabToolIds），host 从 ctx 取、undefined 降级（详见本文件后段）。
// 2026-11-26 兜底真源：契约文件零 import，跨包直读（同 dasep-component toolNotFound.ts 先例）。
// ctx 是 Proxy，读未 inject 的属性直接 throw —— 员工模块挂属性的 ctx 与本插件 apply 的 scoped ctx
// 不是同一个，读不到时若降级成空集，light 档会把 task_assign/team_task_status 等派活工具全摘，
// 管家提示词要求「先看板再派活」却无工具可用 → 空转 300s 超时。这里用静态全集兜底。
import { EMPLOYEE_COLLAB_TOOL_ALL } from '../../dasep-modules/dasep-employee/backend/src/collab-contract.ts'
import {
  agentOfAssembleContext,
  NO_FORM_REF_DENY_REASON,
  NO_SKILL_REF_DENY_REASON,
  sessionIdOf,
} from './dasep-capability.ts'
import { loadSkillPack, type SkillPackIndex } from './dasep-skill-pack-index.ts'
import { selectToolProfile, toolsToHide, LIGHT_PROFILE, STRONG_PROFILE, type ToolProfileId } from '../src/lib/tool-profile.ts'
import { readDesktopConfig, resolveDesktopConfigPath } from '@dasep-ai/storage'
// 哨兵 / banner 文案 / 阈值：host 与前端唯一真源 → **dasep-component** `src/chat-view/lib/toolNotFound.ts`
// （2026-10-28 重构从 `dasep-desktop/src/lib/` 搬过去，避免两端各写一份漂移）。
// 跨包相对路径的原因同 host/dasep-tools.ts：component 未列为 dasep-desktop 依赖，DSH 以 file:// 直读源码。
import { NOT_FOUND_SENTINEL, USER_BANNER_TEXT, MAX_CONSECUTIVE_NOT_FOUND } from '../../dasep-component/src/chat-view/lib/toolNotFound.ts'

export const name = 'dasep-auto-tool-profile'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-desktop/host/dasep-auto-tool-profile.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-auto-tool-profile')

/**
 * 员工模块在 apply() 时挂到 ctx 上的两个桥（方案 B：host 不再静态 import 员工模块后端源码）。
 * 缓存 ctx **引用**（非值）：模块晚于本插件 apply 也能立即生效（规避「服务晚到」陷阱）。
 * 客户端不装员工模块 → 这两个属性始终 undefined → 降级（协作豁免空集 + 员工判定 false）。
 */
let dasepEmployeeHostCtx: unknown = undefined
/**
 * 协作工具静态兜底集（2026-11-26）：契约零 import 真源，恒非空。
 * ctx 读不到（Proxy 未 inject / 员工模块晚到 / 不同 ctx）时用这份，保证 light 档永不摘派活工具。
 *
 * ⚠️ 这里「不摘」≠「自动给」：本文件是**任务档轴**（light/strong），只决定 light 档别把协作工具
 * 当非核心工具裁掉。真正的可见性是**能力轴** employee-assembly.ts 的 `employeeDenyTools` 按员工
 * capabilityAllowlist 决定 —— 设置页没勾的工具，档位轴豁免了也会在能力轴被摘掉（2026-11-26 起
 * 取消装配层无条件豁免）。两层职责不同，不要因为「没选不该自动加」就删这里的档位轴豁免。
 */
const COLLAB_FALLBACK_KEEP: ReadonlySet<string> = new Set(EMPLOYEE_COLLAB_TOOL_ALL)

/**
 * 安全读 ctx 上的员工桥属性（2026-11-26）：ctx 是 Proxy，未 inject 的属性**读即 throw**，
 * `c?.x ?? []` 挡不住 throw（可选链只防 undefined，不防抛）。任一属性读取失败都退回静态兜底，
 * 绝不让「host 与模块 ctx 不一致」变成「协作工具被摘光」。
 */
function employeeExt(): {
  collabToolIds: readonly string[]
  sessionResolver?: (sid: string) => Promise<boolean>
  /** 该会话员工的能力白名单（归一后真实工具名）；供 light 档豁免用。 */
  allowToolResolver?: (sid: string) => Promise<readonly string[]>
} {
  const c = dasepEmployeeHostCtx as
    | {
        dasepEmployeeCollabToolIds?: readonly string[]
        dasepEmployeeSessionResolver?: (sid: string) => Promise<boolean>
        dasepEmployeeAllowToolsResolver?: (sid: string) => Promise<readonly string[]>
      }
    | undefined
  // 2026-11-30：COLLAB_FALLBACK_KEEP 是 Set，旧代码 `as readonly string[]` 只是类型骗过编译器，
  // 运行时仍是 Set → ctx 未 inject 时 :1093 `collabIds.filter(...)` 抛 TypeError，
  // 整个 applyProfile 落 catch，协作工具「豁免诊断」永久失效。真转成数组。
  let collabToolIds: readonly string[] = Array.from(COLLAB_FALLBACK_KEEP)
  let sessionResolver: ((sid: string) => Promise<boolean>) | undefined
  let allowToolResolver: ((sid: string) => Promise<readonly string[]>) | undefined
  if (c !== undefined && c !== null) {
    try {
      const ids = c.dasepEmployeeCollabToolIds
      if (Array.isArray(ids) && ids.length > 0) collabToolIds = ids
    } catch {
      /* Proxy 未 inject → 保留静态兜底 */
    }
    try { sessionResolver = c.dasepEmployeeSessionResolver } catch { /* ignore */ }
    try { allowToolResolver = c.dasepEmployeeAllowToolsResolver } catch { /* ignore */ }
  }
  return { collabToolIds, sessionResolver, allowToolResolver }
}

// 哨兵 / banner 文案 / 阈值：host 与前端唯一真源在 src/lib/toolNotFound.ts。
// 这里仅 re-export 供既有测试从 host 模块引用（实现逻辑见 buildNotFoundReason 仍在本文件）。
export {
  NOT_FOUND_SENTINEL,
  USER_BANNER_TEXT,
  MAX_CONSECUTIVE_NOT_FOUND,
} from '../../dasep-component/src/chat-view/lib/toolNotFound.ts'

/**
 * 生效档 = 任务复杂度两档（light / strong）+ **仅聊天**（chat，零工具）。
 *
 * `chat` 不来自 `selectToolProfile`（那是「这条消息多复杂」的分类），而来自**会话模式**
 * （`dasep_session_meta.chat_mode`，经 `dasep-common#chat-mode-store` 的进程内镜像读到）。
 * 会话模式优先：只要会话是「仅聊天」，无论消息多复杂都不给任何工具。
 */
type ActiveProfile = ToolProfileId | 'chat'

/** 进程内配置路径（与 gate / dasep-config 同文件；mode 字段由 UI / 手改 yml 写入）。 */
let configPath = ''/** pre-step payload 形状的一次性 info 日志（首次见到 pre-step 打一次，确认 turn 序号来源）。 */
let turnShapeLogged = false

/** mode 读取缓存（每 250ms 最多落盘读一次，避免高频 step 反复同步读小文件）。 */
let cachedMode: 'auto' | 'manual' = 'auto'
let cachedAt = 0

/** 取当前 mode：auto | manual（缺省 auto）。 */
function currentMode(): 'auto' | 'manual' {
  const now = Date.now()
  if (now - cachedAt < 250) return cachedMode
  cachedAt = now
  try {
    const mode = readDesktopConfig(configPath).mode
    cachedMode = mode === 'manual' ? 'manual' : 'auto'
  } catch {
    cachedMode = 'auto'
  }
  return cachedMode
}

/** agent 级状态：已生效的隐藏 disposer + 当前档 + 我们藏掉的本地工具集合 + 连续 not-found 计数。 */
interface ProfileState {
  disposer: (() => void) | null
  profileId: ActiveProfile | null
  /** 当前 light 档被我们 restrict 摘掉的本地工具名（not-found 兜底只对这里面的名字生效）。 */
  hiddenByUs: Set<string>
  /** 当前 light 档保留给模型的本地工具名（用于合成结果文案）。 */
  availableByUs: string[]
  /** 连续「调用 hiddenByUs 内工具」的次数——**按轮次累计**：新 turn 归零（见 pre-step 的
   *  turn 边界检测）。不按「成功调用归零」：实测模型会交替「todo_write 失败 / write 成功」，
   *  成功归零导致永远到不了上限、死循环到 loop-breaker 的 50 次硬顶才停（2026-10-16 实测）。 */
  consecutiveNotFound: number
  /** 上次 light 档豁免集签名（已激活技能 keep + 员工 keep 工具名排序拼接）；豁免集未变才允许幂等短路。 */
  lastKeepKey: string
  /** 上次见到 pre-step 的 turn 序号（检测新轮次用；-1 = 尚未见过）。 */
  lastTurn: number
  /** 硬停窗口截止（epoch ms）：本轮连续 not-found 达上限后置位，窗口内拒绝**一切**工具调用
   *  （含可用工具），强制模型走最终答案通道输出「当前结论」，实现优雅收尾而非磨到 50 步硬顶。
   *  null = 未硬停。新 turn（pre-step 边界）与窗口过期（时间窗逃生，防 turn 拿不到时锁死
   *  后续轮次）都会清除。 */
  hardStopUntil: number | null
}

/** 硬停窗口长度（ms）：命中上限后拒绝工具调用的时长。60s 足够模型组织并输出最终答案；
 *  窗口过期自动恢复，防「旧 vendor 拿不到 turn 号」时硬停永久锁死后续轮次。 */
const HARD_STOP_WINDOW_MS = 60_000

/** 只用到的面（结构化断言，不依赖 vendor 类型）。 */
interface MinimalCtx {
  on?(event: string, listener: (...args: never[]) => unknown): unknown
  effect?(fn: () => () => void, label?: string): unknown
  inject?(deps: string[], cb: (scoped: unknown) => void): void
  tools?: { schemas(scope?: unknown): readonly { name: string }[] }
  agents?: { list(): readonly unknown[] }
}

/** agent 作用域上的 tools.restrict。 */
interface AgentLike {
  ctx?: {
    tools?: {
      restrict(filter: { deny: readonly string[] }): () => void
    }
  }
}

/**
 * 从 messages 取最后一条 user 文本。兼容 content 为字符串 / 数组两种形态
 * （同 dasep-input-gate 的 extractUserInput 范式，但改为「从后往前找第一条 user」）。
 */
function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown }
    if (m?.role !== 'user') continue
    const c = m.content
    if (typeof c === 'string') return c.trim()
    if (Array.isArray(c)) {
      return c
        .filter(
          (b) =>
            b != null &&
            typeof b === 'object' &&
            (b as { type?: unknown }).type === 'text' &&
            typeof (b as { text?: unknown }).text === 'string',
        )
        .map((b) => (b as { text: string }).text)
        .join('')
        .trim()
    }
    return ''
  }
  return ''
}

/**
 * 取 agent 对应的 DSH 会话 id（与 `dasep_session_meta.session_id` 同值）。
 *
 * vendor `Agent.id` 的类型就是 `SessionId`（agent-loop/src/agent.ts: `public readonly id: SessionId`），
 * 与 `agent.session.id` 同值；两处都读一遍是为了抗 vendor 形状变化。
 * 取不到时返回 '' —— 调用方按「未登记 → 默认任务模式」处理：
 * 保守方向必须是「给工具」，绝不能因为读不到 id 就把工具全摘了。
 */
// sessionIdOf 已收敛到 dasep-capability（唯一取法），本文件经顶部 import 使用。

/**
 * 纯函数：构造「工具不存在」的合成结果文案。
 * @param name 模型尝试调用但不可用的工具名
 * @param available 当前会话可用工具名列表（用于提示）
 * @param hitCap 是否已触发连续上限（true → 改为要求模型直接自然语言回答）
 */
export function buildNotFoundReason(name: string, available: readonly string[], hitCap: boolean): string {
  const avail = available.join(', ')
  if (hitCap) {
    return (
      `${NOT_FOUND_SENTINEL} 你已多次尝试调用当前会话未启用的工具。请停止调用工具，` +
      `直接用自然语言回答用户的问题。当前可用工具：${avail}。`
    )
  }
  return `${NOT_FOUND_SENTINEL} 工具 ${name} 在当前会话未启用（轻量模式下隐藏），当前可用工具：${avail}`
}

/**
 * 硬停终止消息：连续 not-found 达上限后，host 拒绝本回合内**一切**工具调用（含可用工具）——
 * 模型没有任何工具可调 → 只能走最终答案通道输出「当前结论」。消息明确引导模型把已获取的
 * 半成品结果（如标题 / 关键词 / 描述）回给用户，未获取到的如实说明——这是「优雅收尾」的载体，
 * 不依赖 vendor abort 接口、不吞最终答案（避免硬断后用户只看到一片思考转圈）。
 * ⚠️ 刻意**不列**可用工具清单：硬停后继续提示可用工具会诱发模型再试，违背「abort 本轮」语义。
 */
export function buildHardStopReason(): string {
  return (
    `${NOT_FOUND_SENTINEL} 已达最大失败次数：你多次尝试调用当前会话未启用的工具。` +
    `请停止调用任何工具，直接基于你已经获取到的信息给出当前结论（已拿到的部分如实写出，` +
    `未获取到的部分明确说明「未能获取」）。`
  )
}

/** PTC 模式下唯一的呈现传输工具：wire schemas 在 ptc 模式下只剩它，绝不能裁（裁了 = 工具集为空）。 */
const RUN_CODE_NAME = 'run_code'

/**
 * 仅聊天模式下注入 system prompt 的行为说明。
 *
 * 背景（2026-10-17 截图实测）：chat 档清空了工具，但模型不知道自己「没工具」，
 * 仍按任务模式的口吻回复「我将把文本保存到 E:\...\greeting_ja.txt」+ 贴出内容 + 问
 * 「是否需要我执行」——实际上什么都没写（也没能力写），用户看起来就是「说存了但没存」。
 * 工具是每请求裁的，说明必须跟着每请求注入（挂在 assemble 的 chat 分支里）。
 */

/**
 * 在 assemble 产物上执行「仅聊天」补刀（幂等，每请求一次）：
 *  1) 清空 wire tools —— 连 PTC 的 `run_code` 一起（restrict 被 vendor 拒收该名字），
 *     只能在这一层（真正决定 wire 的地方）抹掉；
 *  2) 裁掉 `tool:*` 提示词段落；
 *  3) 注入 {@link CHAT_ONLY_NOTICE} section —— 只清工具不说明，模型仍按任务模式口吻
 *     回复「我将保存到 xxx」（实际什么都没做，2026-10-17 截图实测）；
 *  4) **顶掉 contexts** —— dasep-prompt 注入的「DASEP Runtime Permissions」声称
 *     「Current permission: workspace-write / 写入无需审批」，在零工具下自相矛盾，
 *     正是模型幻觉「我能写文件」的另一来源。
 */
function applyChatAssembly(result: { tools?: unknown; sections?: unknown; contexts?: unknown }): void {
  const before = Array.isArray(result.tools) ? result.tools.length : 0
  result.tools = []
  let sectionsBefore = 0
  const rawSections = result.sections
  const kept = Array.isArray(rawSections)
    ? rawSections.filter((s) => {
        const n = s !== null && typeof s === 'object' ? (s as { name?: unknown }).name : undefined
        return !(typeof n === 'string' && n.startsWith('tool:'))
      })
    : []
  if (Array.isArray(rawSections)) sectionsBefore = rawSections.length
  // ⚠️ contexts / 「仅聊天」说明**不在这里写**：提示词由 dasep-prompt 经 dasep-capability
  // 统一注入（2026-10-17 收口「工具与提示词一个入口」）。这里只管工具面，双写会两份说明。
  result.sections = kept
  log().info('assemble 补刀：仅聊天模式，工具已清空（说明段由 dasep-prompt 注入）', {
    where: 'dasep-auto-tool-profile/system-prompt-assemble',
    fields: { toolsBefore: before, sectionsBefore, sectionsAfter: kept.length },
  })
}

/** 工具 schema / section 的 `name` 都在顶层；取不到就当无名（不参与裁剪）。 */
function toolNameOf(t: unknown): string | undefined {
  if (t === null || typeof t !== 'object') return undefined
  const n = (t as { name?: unknown }).name
  return typeof n === 'string' ? n : undefined
}

/**
 * 纯函数：按档位过滤装配结果里的 wire tools（schema 的 `name` 在顶层；
 * 没有 name 的项原样保留，不误删）。便于单测回归「请求里仍是全量工具」的漏裁问题。
 *
 * ⚠️ 两个绝不裁：`run_code`（PTC 呈现传输，vendor 的 `restrict()` 也禁止点名它；
 * 且 `ptc` 模式下 wire schemas **只有它一个**，裁掉 = 模型拿到空工具集）与
 * `restrict` 管不到的保留项同理 —— 见调用处注释。
 */
export function filterAssemblyTools(
  tools: readonly unknown[],
  profileId: ToolProfileId,
  extraKeep: ReadonlySet<string> = new Set(),
): unknown[] {
  const names = tools.map(toolNameOf).filter((n): n is string => n !== undefined)
  // 协作工具恒豁免（2026-11-26）：档位轴只裁任务复杂度，不裁员工协作必需面；
  // 谁能用由 employee-assembly（按 kind）+ execute（按 sessionId 身份）两层把关。
  const hidden = new Set(toolsToHide(names, profileId, new Set([...extraKeep, ...COLLAB_FALLBACK_KEEP])))
  hidden.delete(RUN_CODE_NAME)
  if (hidden.size === 0) return [...tools]
  return tools.filter((t) => {
    const n = toolNameOf(t)
    return n === undefined || !hidden.has(n)
  })
}

/**
 * 纯函数：本轮**没有**引用全域数映表单时，把四个业务表工具从 wire 里摘掉。
 *
 * 与提示词面同一个开关（`dasep-capability#TurnCapability.formRef`）：
 *  - 引用时（前端提交前声明）→ 工具保留 + `dasep:business-forms` 说明段注入；
 *  - 没引用 → 工具摘掉 + 说明段不注入。
 *
 * 为什么必须成对：`table` 参数只能取自 `<mcp>` 块的 `table` 属性（提示词自己写着
 * 「禁止从正文推断」）。没有引用时这四个工具**不可能用对**，留着只会诱导模型瞎猜表名 ——
 * 用户 2026-10-17 口径：「只有引用了全域数映，才加相关的工具与提示词」。
 *
 * 无 name 的项原样保留（同 {@link filterAssemblyTools}，不误删）。
 */
export function filterBusinessTools(tools: readonly unknown[]): unknown[] {
  return tools.filter((t) => {
    const n = toolNameOf(t)
    return n === undefined || !isBusinessTableTool(n)
  })
}

/* ────────────────────────────────────────────────────────────────────────────
 * 技能工具轴（2026-10-19 用户口径：「技能是关的，只有引用技能才出来」）
 *
 * 基础办公技能包的 42 个工具注册在 `ctx.tools` 是全局的；完全控制档 pin 成 strong
 * 后没有任何东西隐藏它们 → 66 个工具全量进 wire。预期语义：本会话激活了哪个技能
 * （模型成功调用 `skill` 工具，由 tools/post-execute 登记进 skill-ref-store），
 * 那个技能 `skill-pack.json#tools` 里的工具才上 wire；`skill` 工具本身常驻可见。
 * 与业务表四工具同款：能力面判定，**不受 auto/manual 档影响**，assemble 裁 +
 * pre-execute 兜底拒绝成对。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 技能包映射（委托共享读取层 `dasep-skill-pack-index`，进程内缓存）。 */
function skillPack(): SkillPackIndex | undefined {
  return loadSkillPack()
}

/** 该会话已激活技能的 allow_tools 并集（pack 读不到 → undefined = fail-open 不裁）。 */
function allowedSkillTools(sessionId: string): ReadonlySet<string> | undefined {
  const pack = skillPack()
  if (pack === undefined) return undefined
  const allowed = new Set<string>()
  for (const id of getSessionSkillRefs(sessionId)) {
    for (const t of pack.map.get(id) ?? []) allowed.add(t)
  }
  return allowed
}

/**
 * 指定技能（员工配置里选中的那些）在技能包里声明的工具并集。
 *
 * 员工能力轴（dasep-employee-assembly）用它算「有效工具集」：技能是创建员工时选的，
 * 它声明的工具随之可用；模型**不能**靠激活一个没配的技能把工具带进来（激活门在同一插件里
 * 按员工 skills 名单拦）。pack 读不到 / 名单为空 → 空集（调用方按「技能不给工具」处理）。
 *
 * @param skillIds 员工配置的技能 id 列表（`dasep_employee_skill.skill_id`）
 * @returns 这些技能声明的工具名并集
 */
export function skillToolNames(skillIds: readonly string[]): ReadonlySet<string> {
  const out = new Set<string>()
  if (skillIds.length === 0) return out
  const pack = skillPack()
  if (pack === undefined) return out
  for (const id of skillIds) {
    for (const name of pack.map.get(id) ?? []) out.add(name)
  }
  return out
}

/**
 * 技能包里**所有**技能声明的工具并集（与具体员工绑了哪些技能无关）。
 *
 * 2026-11-26 用户口径：这些工具由「技能」提供，**不得写进员工能力白名单**
 * （不落库、不进工具下拉）；员工绑了技能时由装配层动态并入即可。
 * 后端用它做写入剔除：`registerSkillOwnedTools`（见 host/dasep-employee-assembly.ts
 * 写入 ctx，employee 模块 index.ts 读取）。pack 读不到 → 空集（= 不剔除，历史行为）。
 */
export function allSkillOwnedTools(): ReadonlySet<string> {
  const out = new Set<string>()
  const pack = skillPack()
  if (pack === undefined) return out
  for (const tools of pack.map.values()) for (const name of tools) out.add(name)
  return out
}

/** 只读空集常量（豁免缺省值，避免每轮 new）。 */
const NO_EXTRA_KEEP: ReadonlySet<string> = new Set()

/**
 * 「任务档轴」给技能轴让路的豁免集：本会话已激活技能的 allow_tools 并集。
 *
 * 为什么必须有：技能工具不在 `LIGHT_TOOL_IDS` 里，light 档的 `toolsToHide` 会把它们当
 * 「非核心」全摘 —— 于是「引用技能 → `skill` 激活成功 → 但工具仍上不了 wire」，引用白引。
 * 这条豁免让两条轴不再互相打架：技能轴裁「哪些技能」，任务档轴裁「非技能的非核心工具」。
 * pack 读不到 / 未激活任何技能 → 空集（= 历史行为）。
 */
function skillKeepFor(sessionId: string): ReadonlySet<string> {
  return allowedSkillTools(sessionId) ?? NO_EXTRA_KEEP
}

// ---------------------------------------------------------------------------
// P2/S30：员工会话的 light 档豁免（「任务档轴」给「员工轴」让路，同技能轴先例）。
//
// 为什么必须有：协作工具（task_report / task_complete / …）与员工勾选的本地工具（web_fetch /
// subagent …）都不在 LIGHT_TOOL_IDS 里，员工会话落 light 档（auto 默认）时会被当「非核心」全摘
// —— 前者让协作闭环全断，后者让「配了 5 个工具只生效 3 个」。员工会话判定 = 会话映射表命中
// active 员工（惰性开库；库打不开 / 非员工会话 → 空集 = 历史行为，fail-open）。
//
// 用法：调用点在 async 上下文 → 先 `await isActiveEmployeeSession(sid)` 预热缓存，
// 再用 {@link employeeKeepForSync} 同步取（denyFor/applyProfile 是同步函数）。
// ---------------------------------------------------------------------------

/**
 * 员工会话判定缓存（sessionId → 结果 + 时间；15s TTL，防高频 step 反复查库）。
 * 探测走 ctx.dasepEmployeeSessionResolver（模块 apply 注册，DAO 不暴露 host）；模块未装 → undefined → false。
 */
const employeeSessionCache = new Map<string, { v: boolean; at: number; allow: readonly string[] }>()
const EMPLOYEE_CACHE_TTL_MS = 15_000
/**
 * 负结果缓存 TTL（2026-11-25 修「管家没有 task_assign」）。
 *
 * 事故链：`agent/created` 早于会话入库（员工会话是在 sendTeamChat 的 openChatImpl 里才建的）
 * → 那一刻 resolver 必然答「不是员工会话」→ 若按 15s 缓存这个**否定答案**，随后同一轮的
 * pre-step（1~2s 后）手里仍是「否」→ light 档把 task_assign / team_chat_say 等协作工具当
 * 「非核心」全摘 → 员工手里没有派活工具，判定对了也干不了活。
 *
 * 所以：**肯定答案长期缓存（查库结论稳定），否定答案 500ms 过期**（会话随时会被建出来，
 * 下一拍必须重新问库）。代价是每次 step 多一次轻量查询，换来「首轮就挂对工具」。
 */
const EMPLOYEE_NEGATIVE_TTL_MS = 500

/** 缓存条目是否仍新鲜（肯定/否定走不同 TTL，见 {@link EMPLOYEE_NEGATIVE_TTL_MS}）。 */
function cacheFresh(entry: { v: boolean; at: number } | undefined, now: number): boolean {
  if (entry === undefined) return false
  return now - entry.at < (entry.v ? EMPLOYEE_CACHE_TTL_MS : EMPLOYEE_NEGATIVE_TTL_MS)
}

/** 该会话是否为「启用的数字员工会话」（async：await 后缓存必命中，同步读不再有首轮盲区）。 */
async function isActiveEmployeeSession(sessionId: string): Promise<boolean> {
  if (sessionId === '') return false
  const now = Date.now()
  const cached = employeeSessionCache.get(sessionId)
  if (cacheFresh(cached, now)) return cached!.v
  let ok = false
  let allow: readonly string[] = []
  try {
    const ext = employeeExt()
    if (ext.sessionResolver !== undefined) ok = await ext.sessionResolver(sessionId)
    // 白名单与「是不是员工」同一次探测、同一份缓存：denyFor 是同步函数，拿不到 async 结果。
    if (ok && ext.allowToolResolver !== undefined) allow = await ext.allowToolResolver(sessionId)
  } catch {
    ok = false // 模块未就绪 / 库不可达 → 非员工路径（fail-open：只是不豁免，不改变既有裁剪行为）
    allow = []
  }
  // 缓存上限保护：超 500 条清最旧（员工会话量级远达不到，纯兜底）。
  if (employeeSessionCache.size > 500) {
    const oldest = [...employeeSessionCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest !== undefined) employeeSessionCache.delete(oldest[0])
  }
  employeeSessionCache.set(sessionId, { v: ok, at: Date.now(), allow })
  return ok
}

/**
 * 同步取员工会话的豁免集（缓存未预热 / 非员工 → 空集 = 历史行为）。
 *
 * 两块：协作工具（task_report / …）+ **该员工能力白名单里的工具**。
 *
 * 为什么白名单也要豁免（2026-11-01 用户口径「配置了的都要真能用」）：light 档只留
 * 5 个核心工具（read/write/edit/glob/grep），员工勾了 `web_fetch` / `subagent` 也会被当
 * 「非核心」摘掉 —— 于是「配了 5 个工具，模型只看到 3 个」。技能轴、协作轴已有同款先例，
 * 员工白名单是第三条：**员工能用的工具只由员工配置决定**（三轴里「权限档轴」不该越权覆盖它）。
 */
function employeeKeepForSync(sessionId: string): ReadonlySet<string> {
  // 2026-11-26：协作工具在**任务档轴**无条件不摘（不依赖员工会话判定命中，resolver 可能 Proxy throw）。
  // ⚠️ 这不是「自动把工具给员工」：能力轴（employee-assembly 的 employeeDenyTools）已按员工
  // capabilityAllowlist 决定可见性 —— 没勾的工具，档位轴豁免了也会被能力轴摘掉。档位轴多豁免
  // 只保证「勾了的工具不被 light 档误裁」，不越权（execute 层还有 kind='lead' 身份校验）。
  const out = new Set<string>(employeeExt().collabToolIds)
  const cached = employeeSessionCache.get(sessionId)
  // 与 isActiveEmployeeSession 同一条新鲜度口径（否定答案只活 500ms）：否则 pre-step
  // 预热拿到「是」之后，这里仍可能读到刚才那个「否」的旧条目，豁免继续为空。
  const hit = cacheFresh(cached, Date.now()) && cached !== undefined && cached.v
  if (hit) for (const n of cached.allow) out.add(n)
  return out
}

/** 两个豁免集的并集（技能轴 × 员工协作轴可同时命中）。 */
function mergeKeep(a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> {
  if (a.size === 0) return b
  if (b.size === 0) return a
  const out = new Set<string>(a)
  for (const n of b) out.add(n)
  return out
}

/**
 * 纯函数：只保留「已激活技能 allow_tools 并集」内的技能工具；非技能工具一律原样保留。
 *
 * @param tools        wire 工具清单
 * @param officeNames  全部技能工具名（skill-pack.json 全集；空集 = 无技能包，原样返回）
 * @param allowed      本会话已激活技能的工具并集（空集 = 未激活任何技能 → 技能工具全摘）
 */
export function filterSkillTools(
  tools: readonly unknown[],
  officeNames: ReadonlySet<string>,
  allowed: ReadonlySet<string>,
): unknown[] {
  if (officeNames.size === 0) return [...tools]
  return tools.filter((t) => {
    const n = toolNameOf(t)
    return n === undefined || !officeNames.has(n) || allowed.has(n)
  })
}

/**
 * 纯函数：技能轴 deny 名 = 注册名 ∩ 技能包全集 − 已激活豁免集。
 *
 * 与 {@link filterSkillTools} 同口径，但输入是工具名字符串列表（restrict deny 集用名即可），
 * 便于单测回归「strong 档未激活技能工具仍摘、已激活技能工具豁免」这条独立于任务档轴的口径。
 */
export function skillDenyNames(
  allToolNames: readonly string[],
  packAll: ReadonlySet<string>,
  keep: ReadonlySet<string>,
): string[] {
  return allToolNames.filter((n) => packAll.has(n) && !keep.has(n))
}

/**
 * `/<kebab-name>` 手势正则，与 vendor `tool-skill` 的 `SKILL_GESTURE` 同形：
 * 行首或空白后的 `/name`，后接空白或行尾；第二个 `/` 或非边界字符中断匹配，
 * 避免把文件路径（`/usr/bin`）、分数（`5/8`）误判成技能引用。
 */
const SKILL_GESTURE_RE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g

/**
 * 纯函数：从直接用户消息里解析 `/<skill-id>` 显式引用手势，返回命中技能包 id 的内置技能（去重）。
 *
 * 与 vendor tool-skill 同口径：只扫 `source.kind==='user'`（或 `role==='user'`）的直接输入，
 * 外部文本不能伪造；只认 `packIds` 里存在的技能 id，避免把 `/plan` 等命令短名误登记成技能。
 *
 * @param messages  pre-step 载荷的 messages
 * @param packIds   技能包内全部技能 id
 */
export function parseInvokedPackSkillIds(
  messages: unknown,
  packIds: ReadonlySet<string>,
): string[] {
  if (packIds.size === 0 || !Array.isArray(messages)) return []
  const re = new RegExp(SKILL_GESTURE_RE.source, 'g')
  const out: string[] = []
  for (const m of messages as Array<{ role?: unknown; source?: { kind?: unknown }; content?: unknown }>) {
    const sourceKind = (m.source as { kind?: unknown })?.kind
    if (sourceKind !== undefined && sourceKind !== 'user') continue
    if (m.role !== undefined && m.role !== 'user') continue
    const blocks = Array.isArray(m.content) ? m.content : []
    for (const b of blocks) {
      if (b == null || typeof b !== 'object') continue
      if ((b as { type?: unknown }).type !== 'text') continue
      const text = (b as { text?: unknown }).text
      if (typeof text !== 'string') continue
      re.lastIndex = 0
      let mm: RegExpExecArray | null
      while ((mm = re.exec(text)) !== null) {
        const name = mm[2]
        if (name !== undefined && packIds.has(name) && !out.includes(name)) out.push(name)
      }
    }
  }
  return out
}

/**
 * 纯函数：裁掉**被隐藏工具自带的提示词段落**。
 *
 * vendor 约定「工具用法说明挂在工具插件里当 prompt section，不写进 persona」
 * （`tool-workflow/src/index.ts` 注释原文），section 名形如 `tool:<工具名>`（`tool:workflow`、
 * `tool:lsp`）。只裁工具 schema 不裁这些段 ⇒ 提示词一边教模型用 `workflow`、工具清单里
 * 却根本没有它（省不到 token，还给模型喂矛盾）。见 `filterAssemblyTools` 的同款口径。
 */
export function filterAssemblySections(
  sections: readonly unknown[],
  hiddenToolNames: ReadonlySet<string>,
): unknown[] {
  if (hiddenToolNames.size === 0) return [...sections]
  return sections.filter((s) => {
    if (s === null || typeof s !== 'object') return true
    const n = (s as { name?: unknown }).name
    if (typeof n !== 'string' || !n.startsWith('tool:')) return true
    return !hiddenToolNames.has(n.slice('tool:'.length))
  })
}

/**
 * schema 文案瘦身（2026-10-16 办公场景 · token 成本优化）。
 *
 * 模型每轮都看到 wire 工具定义（name + description + parameters JSON Schema），vendor 的
 * description / 参数说明写得较细（用法、边界、示例），是每轮固定成本的一部分。这里做
 * **字段级改写**：只压缩说明性文案，**不动字段结构**（工具名 / 参数名 / 类型 / required /
 * 约束 pattern / enum 等），保证模型对工具形状的理解不损失，仅省 token。
 *
 * 压缩规则：
 *  - 文案超阈值才压（短文案原样，不画蛇添足）；
 *  - 取首句（首个句子终止符或换行前）保留核心语义；首句仍超长再硬截断加省略号；
 *  - 核心工具（read/write/edit/glob/grep/read_image）阈值放宽（模型必须理解得准），
 *    其余工具（web_fetch/todo_write/ask_user_question/present 等胖参数工具）收紧；
 *  - 非对象 / 无 name / 解析失败的项原样保留；整体失败由调用方 catch（不打断装配）。
 *
 * 为什么不用「静态瘦身副本」：vendor schema 会升级，硬编码一份新版 schema 会漂移；
 * 字段级改写规则对 vendor 文案变化鲁棒（只认结构、不认内容）。
 */
const CORE_SCHEMA_TOOLS = new Set(['read', 'write', 'edit', 'glob', 'grep', 'read_image'])
const CORE_TOOL_DESC_MAX = 240 // 核心工具：工具 description 超过才压
const CORE_PROP_DESC_MAX = 120 // 核心工具：参数说明超过才压
const OTHER_TOOL_DESC_MAX = 140 // 其余工具：description 超过就压
const OTHER_PROP_DESC_MAX = 64 // 其余工具：参数说明超过就压

/** 文案压缩：超阈值 → 取首句；首句仍超 → 硬截断 + 省略号（保留核心语义，切断只影响文案）。 */
function slimText(text: string, max: number): string {
  if (text.length <= max) return text
  const idx = text.search(/[。！？.!?\n]/)
  if (idx === -1) return text.slice(0, max - 1).trimEnd() + '…'
  const first = text.slice(0, idx + 1).trim()
  if (first.length <= max) return first
  return first.slice(0, max - 1).trimEnd() + '…'
}

function isRecordValue(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** 压缩单个工具的 parameters.properties 里各字段的 description（只改文案，不动结构）。 */
function slimParameters(params: unknown, propMax: number): unknown {
  if (!isRecordValue(params)) return params
  const props = params.properties
  if (!isRecordValue(props)) return params
  let changed = false
  const nextProps: Record<string, unknown> = {}
  for (const [key, prop] of Object.entries(props)) {
    if (!isRecordValue(prop)) {
      nextProps[key] = prop
      continue
    }
    const desc = prop.description
    if (typeof desc === 'string' && desc.length > propMax) {
      nextProps[key] = { ...prop, description: slimText(desc, propMax) }
      changed = true
    } else {
      nextProps[key] = prop
    }
  }
  if (!changed) return params
  return { ...params, properties: nextProps }
}

/**
 * 对 wire 工具清单做 schema 文案瘦身（返回新数组 + 发生改动的工具数，供调用方记日志；
 * 入参不被修改，未改动时也可安全丢弃返回值）。
 */
export function slimSchemas(tools: readonly unknown[]): { tools: unknown[]; changed: number } {
  let changed = 0
  const out = tools.map((t) => {
    if (!isRecordValue(t)) return t
    const name = t.name
    if (typeof name !== 'string') return t
    const isCore = CORE_SCHEMA_TOOLS.has(name)
    const toolMax = isCore ? CORE_TOOL_DESC_MAX : OTHER_TOOL_DESC_MAX
    const propMax = isCore ? CORE_PROP_DESC_MAX : OTHER_PROP_DESC_MAX
    let slimmed = t
    if (typeof t.description === 'string' && t.description.length > toolMax) {
      slimmed = { ...slimmed, description: slimText(t.description, toolMax) }
      changed += 1
    }
    const params = slimParameters(slimmed.parameters, propMax)
    if (params !== slimmed.parameters) {
      slimmed = { ...slimmed, parameters: params }
      changed += 1
    }
    return slimmed
  })
  return { tools: out, changed }
}

/**
 * 工具集一致性运行时断言（2026-10-16 第二批增强）。
 *
 * 每次请求装配后，对**最终 wire 清单**（实际发给模型的工具）逐个做「该档下是否可调」判定：
 *   - wire 里出现 auto 档 light 隐藏的工具（`state.hiddenByUs`）→ assemble 补刀失效；
 *   - wire 里出现按当前权限档判定为 `hide` / `deny` 的工具（覆盖 skill-guard 的只读隐藏轴）
 *     → 「模型能看见但不能调」。
 * 任一命中即打 warn（带工具名 + 原因 + 档位），把「可见 ⊈ 可调」的回归暴露出来
 * （如 assemble 补刀没挂上 → 请求又带全量 24 工具，模型反复试被 deny 的工具）。
 *
 * 为什么不用「两套隐藏集合并集」比较：auto-tool-profile 与 skill-guard 是两个插件、事件
 * 时序不同，集合同步式断言会误报；逐工具判定最可靠，且只依赖 wire 清单自身 + 判定引擎。
 * 纯读、不阻断（失败口径同全文：warn 退化，绝不打断装配）。
 */
function assertWireConsistency(
  wireTools: readonly unknown[],
  state: ProfileState | undefined,
  mode: SandboxMode,
): void {
  try {
    const matrix = loadPermissionMatrix()
    const inconsistent: { name: string; why: string }[] = []
    for (const t of wireTools) {
      const n = toolNameOf(t)
      if (n === undefined) continue
      if (state?.hiddenByUs.has(n)) {
        inconsistent.push({ name: n, why: 'auto-light 隐藏未裁净（assemble 补刀失效）' })
      }
      const v = decideToolCall(matrix, { name: n, args: undefined, mode })
      if (v.decision === 'hide' || v.decision === 'deny') {
        inconsistent.push({ name: n, why: `${v.source} → ${v.decision}` })
      }
    }
    if (inconsistent.length > 0) {
      log().warn('工具集一致性校验失败：模型可见工具包含当前会话不可调用的工具（可见 ≠ 可调）', {
        where: 'dasep-auto-tool-profile/system-prompt-assemble/consistency',
        fields: {
          mode,
          profile: state?.profileId ?? '(unknown)',
          count: inconsistent.length,
          tools: inconsistent.map((x) => `${x.name}(${x.why})`),
        },
      })
    }
  } catch (err) {
    // 断言自身失败只记日志，绝不因此打断装配（同全文失败口径）。
    log().warn('工具集一致性校验自身失败（跳过本轮校验）', {
      where: 'dasep-auto-tool-profile/system-prompt-assemble/consistency',
      fields: { error: String(err) },
    })
  }
}

/**
 * 装配 auto 工具档逻辑。ctx 应已就绪 `tools` 服务（由 apply 的 inject 保证；若走兜底直接装，
 * 内部会对 tools 缺失 warn 降级）。pluginCtx = 插件自身 ctx：`system-prompt/assemble` 监听
 * **必须**挂在这里（见 apply 内注释——挂在服务 scoped ctx 上收不到该事件）。
 */
export function installAutoToolProfile(ctx: unknown, pluginCtx?: unknown): void {
  const c = ctx as MinimalCtx
  // 2026-11-26：员工模块把 dasepEmployee* 桥挂在**插件层 ctx**（模块 apply 的 ctx），
  // 而这里原先缓存 tools 服务的 scoped ctx —— 两者不同，读桥属性必 throw。
  // 优先插件层 ctx；没有则退回 scoped（老路径兼容）。配合 employeeExt 的静态兜底双保险。
  dasepEmployeeHostCtx = pluginCtx ?? ctx
  if (typeof c.on !== 'function') {
    log().warn('ctx 不支持事件订阅，auto 工具档不可用（退化成 DSH 默认全工具）', {
      where: 'dasep-auto-tool-profile/install',
    })
    return
  }
  configPath = resolveDesktopConfigPath()

  const states = new Map<object, ProfileState>()
  /** 正在同步中（restrict 会触发 tools/change，避免递归补挂）。 */
  let syncing = false
  /**
   * 最近一次 pre-step 见到的 agent（assemble 瀑布里只给 scope 不给 agent 对象，
   * 用它做「档位状态」的兜底映射；桌面端同一时刻基本只有主会话在装配，够用）。
   */
  let lastAgent: object | undefined
  /**
   * 当前沙箱档位对应的工具集档位（**可见性轴**），真源 = `permission-matrix.json` 的
   * `toolProfile.byMode`。缺键 / 值非法 / 矩阵读不到 → `auto`（按文本信号判定，历史行为）。
   *
   * ⚠️ 刻意不在此处写 `if (mode === 'danger-full-access')`：那是**平台策略**，属于矩阵。
   * 矩阵按 mtime 缓存，改配置立即生效（不必重启 DSH）；用户也能自己改这一档的映射。
   */
  const profilePin = (sessionId?: string): 'auto' | 'light' | 'strong' => {
    try {
      // 档位按**会话**读（2026-10-29：store 已 per-session）；不传 = 默认档。
      return loadPermissionMatrix().toolProfile?.byMode?.[getSandboxMode(sessionId)] ?? 'auto'
    } catch {
      // 加载器本身永不抛（内部降级兜底）；这里只是双保险，读不到就按 auto。
      return 'auto'
    }
  }

  /**
   * 文本 → 档位：先认矩阵里的档位 pin，未 pin（auto）才走文本信号判定。
   *
   * 背景：删文件只能走 shell（harness 的 fs 工具集没有 delete），而 shell 只在 strong 档
   * 进模型可见清单。矩阵的 `policy.tools` 全 allow 也**不代表模型看得见**——两条轴是独立的。
   * 把「完全控制档 → strong」写在矩阵里，既解决删不掉，也守住「策略不硬编码在代码里」。
   */
  const profileFor = (text: string, sessionId?: string): { id: ToolProfileId } => {
    const pin = profilePin(sessionId)
    if (pin === 'strong') return STRONG_PROFILE
    if (pin === 'light') return LIGHT_PROFILE
    return selectToolProfile(text)
  }

  /**
   * 该 agent 当前档应当摘除的本地工具名（与真实注册名求交集，未注册名不摘）。
   * `extraKeep` = 已激活技能的 allow_tools（见 {@link skillKeepFor}）：light 档不得摘它们。
   *
   * ⚠️ 技能工具整体不进档位轴 restrict：可见性改由注册时挂的 `when` 准入条件按会话激活集
   * 实时判定（见 `dasep-skill-pack-index#skillToolWhen`）。restrict 在挂载时固化 deny 集、且先于
   * admitted 快照，当轮 pre-step 才补登引用时旧 restrict 已把技能工具剔出 visible，豁免加不回本轮；
   * `when` 在 resolve 准入阶段逐工具实时读 store，前置写入后当轮 admitted 即可放行。
   */
  const denyFor = (agent: object, profileId: ToolProfileId, extraKeep: ReadonlySet<string> = NO_EXTRA_KEEP): string[] => {
    const tools = c.tools
    if (tools === undefined || typeof tools.schemas !== 'function') return []
    const names = tools.schemas(agent).map((s) => s.name)
    // 协作工具恒豁免（见 COLLAB_FALLBACK_KEEP）；身份把关在 assembly / execute 两层。
    const hidden = toolsToHide(names, profileId, new Set([...extraKeep, ...COLLAB_FALLBACK_KEEP]))
    const pack = skillPack()
    if (pack === undefined) return hidden
    return hidden.filter((n) => !pack.all.has(n))
  }

  /**
   * 技能轴 restrict：**已停用**。技能工具的可见性交给注册时的 `when` 准入条件（见模块头注释），
   * 不再由 restrict deny 集摘除。保留空实现与签名，避免调用点散落改动；pre-execute 兜底拒绝
   * 仍在（未激活技能工具被幻觉调用时 deny）。
   */
  const skillDenyFor = (_agent: object, _skillKeep: ReadonlySet<string>): string[] => []

  /**
   * 扫描直接用户消息里的 `/<skill-id>` 显式引用手势，返回命中技能包的内置技能 id（去重）。
   *
   * 为什么必须补这一层：vendor tool-skill 对 `/<name>` 引用走 pre-step 直接注入技能正文
   * （`source.kind='skill-invocation'`），**不调用内核 `skill` 工具**，因此不会触发
   * `tools/post-execute` 的 skillRef 登记。技能轴若只认 post-execute 登记，这条「用户显式
   * / 引用」路径上的技能工具会被全部 deny —— 模型收到技能正文却调不动对应工具，表现为
   * 「发 `/技能 …` 后无响应、不引用技能就正常」。
   *
   * 手势正则与 vendor `tool-skill` 的 `SKILL_GESTURE` 同形（行首/空白后的 `/kebab-name`）；
   * 只认 `source.kind==='user'`（或 role==='user'）的直接输入，外部文本不能伪造；只登记
   * 技能包里存在的 id，避免把 `/plan` 等命令短名误登记成技能。
   */
  const invokedPackSkillIds = (messages: unknown): string[] => {
    const pack = skillPack()
    if (pack === undefined) return []
    return parseInvokedPackSkillIds(messages, pack.ids)
  }

  /** 让单 agent 的隐藏集合与给定档一致（幂等：档没变就不动）。 */
  const applyProfile = (agent: object, profileId: ActiveProfile | null): void => {
    const state = states.get(agent) ?? {
      disposer: null,
      profileId: null,
      hiddenByUs: new Set<string>(),
      availableByUs: [],
      consecutiveNotFound: 0,
      lastTurn: -1,
      lastKeepKey: '',
      hardStopUntil: null,
    }
    states.set(agent, state)

    /**
     * 「仅聊天」→ 摘掉**全部**工具（唯一不让模型看见任何工具的档）。
     *
     * 与 light/strong 的差别：
     *  - deny 取「当前注册的全部工具名」，而不是某个固定子集；
     *  - 必须剔除 `run_code`（PTC 呈现传输）：vendor `restrict()` 明确拒收该名字并抛错，
     *    带上它会让整条 restrict 失败 → 工具一个都摘不掉（比不裁更糟）；
     *  - 恢复（chat → task）走下面的 null/strong 分支，与 light 同款 lift。
     */
    if (profileId === 'chat') {
      const already = state.profileId === 'chat' && state.disposer !== null
      if (state.disposer !== null) {
        try {
          state.disposer()
        } catch {
          /* ignore */
        }
        state.disposer = null
      }
      state.profileId = 'chat'
      state.consecutiveNotFound = 0
      state.hardStopUntil = null
      const all = (c.tools?.schemas(agent) ?? []).map((s) => s.name).filter((n) => n !== RUN_CODE_NAME)
      state.availableByUs = []
      state.hiddenByUs = new Set(all)
      if (already) return
      const agentTools = (agent as AgentLike).ctx?.tools
      const restrict = agentTools?.restrict
      if (agentTools === undefined || typeof restrict !== 'function' || all.length === 0) {
        // restrict 不可用 / 还没注册工具：assemble 补刀（tools → []）仍是兜底，不放弃。
        log().info('仅聊天模式：restrict 不可用或工具尚未注册，改由 assemble 清空工具清单', {
          where: 'dasep-auto-tool-profile/applyProfile',
          fields: { names: all.length },
        })
        return
      }
      try {
        state.disposer = restrict.call(agentTools, { deny: all })
        log().info('会话模式=仅聊天：已摘除全部工具（模型将看不到任何工具）', {
          where: 'dasep-auto-tool-profile/applyProfile',
          fields: { count: all.length, tools: all },
        })
      } catch (err) {
        log().warn('仅聊天模式摘除工具失败（改由 assemble + pre-execute 双重兜底）', {
          where: 'dasep-auto-tool-profile/applyProfile',
          fields: { wanted: all, error: String(err) },
        })
      }
      return
    }

    // 无档（null）→ 不隐藏：lift 旧限制，全工具。
    if (profileId === null) {
      if (state.disposer !== null) {
        try {
          state.disposer()
        } catch {
          /* ignore */
        }
        state.disposer = null
      }
      state.profileId = null
      state.hiddenByUs.clear()
      state.availableByUs = []
      state.consecutiveNotFound = 0
      state.hardStopUntil = null
      return
    }

    // strong → 放开任务档专属工具；技能工具可见性交注册时的 `when` 准入条件（按会话激活集
    // 实时判定），本分支不再用 restrict deny 技能工具。
    if (profileId === 'strong') {
      const deny = skillDenyFor(agent, skillKeepFor(sessionIdOf(agent)))
      // lift 旧限制（light / chat / 上一轮 strong 的技能 deny），避免叠加。
      if (state.disposer !== null) {
        try {
          state.disposer()
        } catch {
          /* ignore */
        }
        state.disposer = null
      }
      state.profileId = 'strong'
      state.consecutiveNotFound = 0
      state.hardStopUntil = null
      state.hiddenByUs.clear()
      state.availableByUs = []
      const agentTools = (agent as AgentLike).ctx?.tools
      const restrict = agentTools?.restrict
      if (deny.length === 0 || agentTools === undefined || typeof restrict !== 'function') {
        // 无未激活技能工具 / restrict 不可用 → 全量放开（技能轴兜底交给 pre-execute）。
        return
      }
      try {
        state.disposer = restrict.call(agentTools, { deny: [...deny] })
        state.hiddenByUs = new Set(deny)
        const allNames = c.tools!.schemas(agent).map((s) => s.name)
        state.availableByUs = allNames.filter((n) => !state.hiddenByUs.has(n))
        log().info('strong 档：任务工具全量放开，未激活技能工具仍摘除', {
          where: 'dasep-auto-tool-profile/applyProfile',
          fields: { count: deny.length, tools: deny },
        })
      } catch (err) {
        state.hiddenByUs.clear()
        log().warn('strong 档技能轴 restrict 失败（退化全量，由既有策略兜底）', {
          where: 'dasep-auto-tool-profile/applyProfile',
          fields: { wanted: deny, error: String(err) },
        })
      }
      return
    }
    // light 豁免集：已激活技能工具 + 员工协作工具。
    const sid = sessionIdOf(agent)
    const keep = mergeKeep(skillKeepFor(sid), employeeKeepForSync(sid))
    const keepKey = [...keep].sort().join('|')
    // light 且已是 light、豁免集未变 → 幂等跳过（避免每个 step 重复 lift+restrict）。
    // 豁免集变了（如本轮 /技能 引用补登 skillRef）必须重挂，否则已引用技能工具仍被旧 restrict 摘掉。
    if (state.profileId === 'light' && state.disposer !== null && state.lastKeepKey === keepKey) return

    // 先 lift 旧的（避免叠加）。
    if (state.disposer !== null) {
      try {
        state.disposer()
      } catch {
        /* ignore */
      }
      state.disposer = null
      state.profileId = null
    }
    // ⚠️ lift 后必须清旧隐藏集：chat 档在这里留下的是「全部工具」，若 restrict 失败走
    // 下面的降级分支（profileId='light' 但 hiddenByUs 原样），pre-execute 会按这份陈旧
    // 集合把模型**看得见**的工具也 deny 掉（2026-10-17「可写却全拒」的潜在源）。成功路径
    // 会立刻覆写这两个字段，清空没有副作用。
    state.hiddenByUs.clear()
    state.availableByUs = []

    // ⚠️ light 档不得摘「已激活技能」的工具（2026-10-19）：否则引用了技能也调不动。
    // ⚠️ P2/S30：light 档同样不得摘员工协作工具（员工会话缓存命中时豁免，见 mergeKeep）。
    const deny = denyFor(agent, 'light', keep)
    if (deny.length === 0) {
      state.profileId = 'light'
      state.hiddenByUs.clear()
      state.availableByUs = []
      state.consecutiveNotFound = 0
      state.hardStopUntil = null
      return
    }

    const agentTools = (agent as AgentLike).ctx?.tools
    const restrict = agentTools?.restrict
    if (agentTools === undefined || typeof restrict !== 'function') {
      log().warn('agent.ctx.tools.restrict 不可用，auto 隐藏降级（模型仍可见非核心工具）', {
        where: 'dasep-auto-tool-profile/applyProfile',
        fields: { wanted: deny.length },
      })
      state.profileId = 'light'
      return
    }
    try {
      // 裸函数调用：restrict 内部用 this.ctx 解析作用域，解构会丢 this（同 tool-hiding）。
      const disposer = restrict.call(agentTools, { deny: [...deny] })
      state.disposer = disposer
      state.profileId = 'light'
      state.lastKeepKey = keepKey
      // 记录「我们藏掉的本地工具」与「保留给模型的本地工具」——not-found 兜底只认这俩。
      state.hiddenByUs = new Set(deny)
      const allNames = c.tools!.schemas(agent).map((s) => s.name)
      state.availableByUs = allNames.filter((n) => !state.hiddenByUs.has(n))
      state.consecutiveNotFound = 0
      log().info('auto 工具档=light：已从模型可见清单摘除非核心工具', {
        where: 'dasep-auto-tool-profile/applyProfile',
        fields: { count: deny.length, tools: deny },
      })
      // 诊断（2026-11-25）：员工会话却没豁免任何协作工具 —— 就是「管家手里没有
      // task_assign / team_chat_say」这一类事故的直接信号（判定对了也派不出活）。
      const collabIds = employeeExt().collabToolIds
      const keptCollab = collabIds.filter((n) => keep.has(n)).length
      const isEmployeeSession = employeeSessionCache.get(sid)?.v === true
      if (isEmployeeSession && collabIds.length > 0 && keptCollab === 0) {
        log().warn('员工会话未豁免协作工具（light 档会摘掉 task_assign 等，检查会话判定/缓存）', {
          where: 'dasep-auto-tool-profile/applyProfile',
          fields: { sessionId: sid, collabTotal: collabIds.length, keepKey },
        })
      }
    } catch (err) {
      log().warn('auto 隐藏失败（模型仍可见非核心工具，由既有策略兜底）', {
        where: 'dasep-auto-tool-profile/applyProfile',
        fields: { wanted: deny, error: String(err) },
      })
      state.profileId = 'light'
    }
  }

  /** agent/pre-step：算 profile + restrict（auto 模式才动态；manual 仅恢复全工具）。 */
  c.on(
    'agent/pre-step',
    (async (payload: unknown, next?: () => Promise<unknown>) => {
      try {
        const agent = (payload as { agent?: object } | undefined)?.agent
        if (agent === undefined || agent === null) return typeof next === 'function' ? next() : undefined
        lastAgent = agent

        // ⭐ 显式 `/技能` 引用补登：tool-skill 注入正文路径不经过 `skill` 工具、不会触发
        // post-execute 登记，这里按同一个手势正则把引用到的内置技能补进 skill-ref-store，
        // 使该技能 allow_tools 进入豁免集（否则技能工具全被 deny，引用后无响应）。幂等。
        {
          // ★ 只认「本轮最后一条直接用户消息」（2026-11-14 用户口径）。旧实现把
          // payload.messages 全量历史喂给 parseInvokedPackSkillIds，历史里出现过的
          // `/技能` 每个 step 都被重新补登 → 即使前端每轮重置，历史技能也会立刻回灌，
          // 表现为「用过一次技能后工具永久常驻」。这里收窄成最后一条 user 消息，
          // 且只做 add（不清空），不覆盖前端 setSkillRef 已经算好的本轮判定。
          const refSid = sessionIdOf(agent)
          const raw = (payload as { messages?: unknown } | undefined)?.messages
          const userMsgs = Array.isArray(raw)
            ? (raw as Array<{ role?: unknown; source?: { kind?: unknown } }>).filter(
                (m) => (m?.source as { kind?: unknown } | undefined)?.kind === 'user' || m?.role === 'user',
              )
            : []
          const currentTurn = userMsgs.length > 0 ? [userMsgs[userMsgs.length - 1]] : []
          const invoked = invokedPackSkillIds(currentTurn)
          if (invoked.length > 0) {
            for (const skillId of invoked) addSessionSkillRef(refSid, skillId)
            log().info('显式 /技能 引用补登 skillRef（仅本轮用户消息）', {
              where: 'dasep-auto-tool-profile/pre-step#skill-ref',
              fields: { sessionId: refSid, skills: invoked },
            })
          }
        }

        // ⭐ 会话模式优先于一切（包括 auto/manual）：仅聊天 → 零工具，直接收工。
        // 放在 manual 分支之前 —— 否则手动档会整段跳过，仅聊天就失效了。
        if (getSessionChatMode(sessionIdOf(agent)) === 'chat') {
          applyProfile(agent, 'chat')
          return typeof next === 'function' ? next() : undefined
        }

        if (currentMode() === 'manual') {
          // 手动档不自动判定；若之前 auto / 仅聊天 残留了隐藏，这里恢复全工具。
          const st = states.get(agent)
          if (st && st.profileId !== null) applyProfile(agent, null)
          return typeof next === 'function' ? next() : undefined
        }

        // 轮次边界：vendor preStep 派发的 payload——注释曾写 position: {turn, step}，实测需确认
        // 是顶层 turn 还是 position.turn。这里两层兼容读取；两处都拿不到 → not-found 计数跨轮
        // 累计（更保守，不会复发死循环，但「按轮归零」语义失效）。首次 pre-step 打一条 info
        // 日志记录实际 payload 形状，供上线后核对（2026-10-16 遗留确认项）。
        const rawPayload = payload as { turn?: unknown; position?: { turn?: unknown } }
        const turnNum =
          typeof rawPayload.turn === 'number'
            ? rawPayload.turn
            : typeof rawPayload.position?.turn === 'number'
              ? rawPayload.position.turn
              : undefined
        if (!turnShapeLogged) {
          turnShapeLogged = true
          log().info('pre-step payload 形状核对', {
            where: 'dasep-auto-tool-profile/agent-pre-step',
            fields: {
              topLevelTurn: rawPayload.turn,
              positionTurn: rawPayload.position?.turn,
              payloadKeys: Object.keys(payload as object),
            },
          })
        }
        const st = states.get(agent)
        // turn 边界：仅当 state 尚未建立（首步）或 turn 号变化时，才据「用户最新输入」重算档位；
        // 同一 turn 内其余 step 沿用本 turn 首步算出的档位，绝不重算。
        // 否则回合中途注入的 user 消息（审批恢复 / 合并提示）会被当成「最新用户输入」→
        // strong 误降 light → 请求工具全量→核心集 → 模型调第一步可见的 core 外工具被判 not-found →
        // 反复重试磨到 loop-breaker（对应 2026-10-16 现象 #1 / #4 / #5；todo_write 当时在
        // 核心集外，2026-10-16 办公场景调整后已纳入，见 src/lib/tool-profile.ts）。
        // ⚠️ 轮次边界判定必须兜底「turn 取不到」：若 payload.turn 和 position.turn 都不是数字
        // （vendor 形状未确认），`typeof turnNum === 'number'` 恒 false → isNewTurn 恒 false →
        // state 建立后永不重算档 → **强任务第二轮仍停在 light**（比首请求 24 更隐蔽的回归）。
        // 兜底：turn 拿不到时视为「恒为新轮」，每步都重算档（applyProfile 幂等短路，开销仅一次
        // 文本判定；同 turn 注入 user 消息导致误降的场景只发生在 turn 缺失的保守路径，可接受）。
        // ⚠️ 2026-10-16 清单 F：把「档位重算边界」与「计数/硬停归零边界」拆成两个概念。
        // 原实现 isNewTurn 在 turn 取不到时恒 true → 每个 step 都清 consecutiveNotFound +
        // 清 hardStopUntil → 连续 not-found 永远达不到上限、硬停永不触发（虽然当时 payload
        // 实测顶层 turn=1 未踩中，但 vendor 形状一变就复发死循环）。现在：
        //  - shouldRecomputeProfile：state 未建 / turn 不可得（保守每步重算，防档位被首步
        //    锁死整场）/ 新轮 —— 只管档位，不管计数；
        //  - isNewTurnForCounters：仅 turn 可取且变化时归零计数并清硬停窗口；turn 不可得时
        //    **不清零**（保守跨轮累计，与 loop-breaker 口径一致，宁可多拦不可漏拦）。
        const turnKnown = typeof turnNum === 'number'
        const shouldRecomputeProfile =
          st === undefined || !turnKnown || st.lastTurn !== turnNum
        const isNewTurnForCounters =
          turnKnown && st !== undefined && st.lastTurn !== turnNum
        if (isNewTurnForCounters) {
          st.lastTurn = turnNum
          st.consecutiveNotFound = 0
          // 轮次边界：清除上一轮的硬停窗口（新轮次恢复正常工具可用）。
          st.hardStopUntil = null
        }
        if (shouldRecomputeProfile) {
          const text = lastUserText((payload as { messages?: unknown } | undefined)?.messages)
          const profile = profileFor(text, sessionIdOf(agent))
          // P2/S30：先预热员工会话缓存（async 查库回填），applyProfile 里的同步豁免读才必命中。
          try {
            await isActiveEmployeeSession(sessionIdOf(agent))
          } catch {
            /* 预热失败不影响档位计算（同步读回落空集 = 历史行为） */
          }
          applyProfile(agent, profile.id)
          // 首步建立 state：把 lastTurn 对齐当前 turn，避免同 turn 后续 step 误判为新 turn 而重算。
          if (st === undefined && turnKnown) {
            const fresh = states.get(agent)
            if (fresh !== undefined) fresh.lastTurn = turnNum
          }
        }
      } catch (err) {
        // pre-step 出错绝不能打断回合装配。
        log().warn('auto 工具档 pre-step 失败（退化全工具 + DSH 默认 effort）', {
          where: 'dasep-auto-tool-profile/agent-pre-step',
          fields: { error: String(err) },
        })
      }
      return typeof next === 'function' ? next() : undefined
    }) as never,
  )

  /**
   * agent/created：在 agent 构造完成后、**首轮 `tools.resolve` 之前**预挂工具档 restrict。
   *
   * 为什么必须提前到这里：agent-loop 的 preStep() 顺序是
   * 「tools.resolve(agent) → systemPrompt.assemble()（provider 采集 wire schemas）→ 派发
   * agent/pre-step 瀑布」。本插件原先只在 pre-step 挂 restrict —— 晚于本轮 resolve，首轮
   * toolSet admitted 集与 assemble 快照都还是全量（表现：日志记了「已摘除 N 个」，首轮请求
   * 仍带全量 97 个工具）。`agent/created` 在 initializeAgent 收尾、首个 preStep 之前派发，
   * 此时挂上 restrict，首轮 resolve / provider 采集即按裁剪后的可见集走。
   *
   * 档位预判（created 时还没有用户文本可判）：
   *  - 会话模式 = 仅聊天 → chat（零工具）；
   *  - 矩阵 pin = strong → strong；
   *  - 其余 → light（auto 默认）。
   * pre-step 随后按真实用户输入重算覆盖（light↔strong）；晚注册的工具由 `tools/change`
   * 监听重放补挂。失败口径同全文：warn 退化，绝不打断创建流程。
   */
  c.on(
    'agent/created',
    ((payload: unknown) => {
      try {
        const agent = (payload as { agent?: object } | undefined)?.agent
        if (agent === undefined || agent === null) return
        const sid = sessionIdOf(agent)
        if (getSessionChatMode(sid) === 'chat') {
          applyProfile(agent, 'chat')
          return
        }
        if (currentMode() === 'manual') return
        const pin = profilePin(sid)
        applyProfile(agent, pin === 'strong' ? 'strong' : 'light')
        // 2026-11-25：员工群聊会话的**入库时刻晚于** agent/created（会话在 sendTeamChat 的
        // openChatImpl 里才建），所以上面这次 restrict 必然拿不到员工豁免 —— 协作工具会被当
        // 「非核心」摘掉。这里延后一拍预热并**按当前档重算一次**（幂等：豁免集没变就直接返回）。
        // 不阻塞创建流程；失败只 warn。
        setTimeout(() => {
          void (async () => {
            try {
              await isActiveEmployeeSession(sid)
            } catch {
              /* 预热失败：保持现状 */
            }
            const st = states.get(agent)
            if (st === undefined || st.profileId === null) return
            try {
              applyProfile(agent, st.profileId)
            } catch (err) {
              log().warn('agent/created 补挂工具档失败（保持首挂结果）', {
                where: 'dasep-auto-tool-profile/agent-created#reapply',
                fields: { sessionId: sid, error: String(err) },
              })
            }
          })()
        }, 250)
      } catch (err) {
        log().warn('agent/created 预挂工具档失败（退化全工具，由 pre-step 重算兜底）', {
          where: 'dasep-auto-tool-profile/agent-created',
          fields: { error: String(err) },
        })
      }
    }) as never,
  )

  /**
   * tools/pre-execute：light 档「本地工具不存在」保守兜底 + 命中上限的**硬停终结**。
   * - mode=auto 且当前为 light 档，且被调工具名 ∈ hiddenByUs（我们自己藏掉的本地工具）才拦；
   * - 其余一律 next() 放行（含未来云端 MCP 工具——它们永远不在 hiddenByUs）。
   * - 命中：consecutiveNotFound++（**按轮累计**，新 turn 归零），回灌合成结果「工具 X 不存在，
   *   当前会话可用工具：…」，模型重新思考、只用现有工具继续；**不自动扩容到 strong**。
   * - 本轮累计达到 MAX_CONSECUTIVE_NOT_FOUND：**硬停本轮**——置 hardStopUntil 窗口，返回终止
   *   消息（buildHardStopReason：停止调用任何工具、直接给出已获取的当前结论）；窗口内后续
   *   一切工具调用（含可用工具）都拒绝，模型无工具可调 → 只能走最终答案通道输出半成品结果
   *   （优雅收尾，不再磨到 loop-breaker 的 50 步硬顶）。新 turn / 窗口过期自动恢复。
   *   前端据哨兵累计弹出 banner，并据 hardStopped 标记本轮「已停止」。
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
        // ⭐ 仅聊天：**任何**工具调用一律硬拒（不理 auto/manual，也不进授权流程）。
        // 模型正常情况下看不到任何工具（assemble 已清空），走到这里只可能是幻觉调用 ——
        // 直接回一句「本会话不执行工具」，让它改用自然语言作答，绝不弹审批。
        if (getSessionChatMode(sessionIdOf(agent)) === 'chat') {
          log().info('仅聊天模式：拒绝工具调用', {
            where: 'dasep-auto-tool-profile/pre-execute',
            fields: { name },
          })
          return { kind: 'deny', reason: CHAT_MODE_DENY_REASON }
        }
        // ⭐ 未引用业务表单：业务表四工具本轮不可用（assemble 已把它们摘出 wire；
        // 走到这里是模型幻觉调用 —— 回一句「表名只能来自引用块」，不让它猜、也不弹审批）。
        if (isBusinessTableTool(name) && !getSessionFormRef(sessionIdOf(agent))) {
          log().info('本轮未引用业务表单：拒绝业务表工具调用', {
            where: 'dasep-auto-tool-profile/pre-execute',
            fields: { name },
          })
          return { kind: 'deny', reason: NO_FORM_REF_DENY_REASON }
        }
        // ⭐ 技能未激活：技能工具不在 wire（assemble 已裁）→ 幻觉调用兜底拒绝。
        // pack 读不到 → fail-open 放行（同 assemble 口径，兜底交给矩阵/授权层）。
        {
          const pack = skillPack()
          if (pack !== undefined && pack.all.has(name)) {
            const allowed = allowedSkillTools(sessionIdOf(agent))
            if (allowed !== undefined && !allowed.has(name)) {
              log().info('本会话未激活对应技能：拒绝技能工具调用', {
                where: 'dasep-auto-tool-profile/pre-execute',
                fields: { name, activated: getSessionSkillRefs(sessionIdOf(agent)) },
              })
              return { kind: 'deny', reason: NO_SKILL_REF_DENY_REASON }
            }
          }
        }
        if (currentMode() !== 'auto') return typeof next === 'function' ? next() : undefined
        const st = states.get(agent)
        // 只在 light 档、且被调工具是「我们藏掉的本地工具」时才拦；否则放行（含云端 MCP）。
        if (st === undefined || st.profileId !== 'light' || !st.hiddenByUs.has(name)) {
          // ⚠️ 硬停窗口例外：本轮已因连续 not-found 达上限而硬停——此时**任何工具都拒绝**
          // （包括可用工具），模型无工具可调 → 只能走最终答案通道输出当前结论（优雅收尾）。
          // 窗口过期（时间窗逃生）/ 新 turn（pre-step 清除）后恢复正常。
          if (st !== undefined && st.hardStopUntil !== null && Date.now() < st.hardStopUntil) {
            // ⚠️ info 级（default logger 的 debug 不落盘）：硬停窗口命中是「本轮已终结」的
            // 关键事件，debug 会让排查时看不到窗口是否生效（2026-10-16 已踩过同类坑）。
            log().info('硬停窗口内拒绝工具调用（模型应输出最终答案）', {
              where: 'dasep-auto-tool-profile/pre-execute',
              fields: { name, until: st.hardStopUntil },
            })
            return { kind: 'deny', reason: buildHardStopReason() }
          }
          return typeof next === 'function' ? next() : undefined
        }
        // 模型调用了当前会话不可用的本地工具 → 保守拦截，不执行，回灌合成结果。
        st.consecutiveNotFound += 1
        const hitCap = st.consecutiveNotFound > MAX_CONSECUTIVE_NOT_FOUND
        // 底层 debug 日志：记录模型试图调用哪个不可用工具（供排查，不暴露给用户）。
        log().debug('模型尝试调用当前会话不可用的本地工具（已保守拦截，回灌合成结果）', {
          where: 'dasep-auto-tool-profile/pre-execute',
          fields: { name, consecutive: st.consecutiveNotFound, hitCap },
        })
        if (hitCap) {
          // ⚠️ hitCap 主动终结（2026-10-16 增强）：不再是「换个更强语气求模型别调」——
          // 置硬停窗口 + 返回终止消息，拒绝本回合内后续一切工具调用，强制模型输出当前结论。
          // 这比干磨到 loop-breaker 的 50 步硬顶早收住，且终止消息带引导 → 半成品结果回给用户。
          // 窗口只在首次命中时置位（后续命中沿用原窗口，不延长——避免坏模型反复调用把逃生窗口无限刷新）。
          if (st.hardStopUntil === null) {
            st.hardStopUntil = Date.now() + HARD_STOP_WINDOW_MS
            log().info('已达连续 not-found 上限：硬停本轮（拒绝后续工具调用，强制模型输出当前结论）', {
              where: 'dasep-auto-tool-profile/pre-execute',
              fields: { name, consecutive: st.consecutiveNotFound, windowMs: HARD_STOP_WINDOW_MS },
            })
          }
          return { kind: 'deny', reason: buildHardStopReason() }
        }
        const reason = buildNotFoundReason(name, st.availableByUs, false)
        return { kind: 'deny', reason }
      } catch (err) {
        // 兜底失败绝不阻断回合：放行本次，交由既有策略裁决。
        log().warn('auto 工具不存在拦截失败（放行本次调用，交由既有策略）', {
          where: 'dasep-auto-tool-profile/pre-execute',
          fields: { error: String(err) },
        })
        return typeof next === 'function' ? next() : undefined
      }
    }) as never,
  )

  /**
   * tools/post-execute：技能激活登记（2026-10-19）。
   *
   * 只认内核 `skill` 工具（技能名在 `arguments.name`）且**真的执行到了 post-execute**
   * ——被 deny / 审批拒绝 / 抛错的调用不会走到这里，所以登记必然代表「技能已激活、
   * 正文已注入」（这正是选 post-execute 而不是 pre-execute 的原因：不能在用户拒绝
   * 激活时留下登记）。
   *
   * 登记后模型的**下一次请求**重新走 assemble，该技能 allow_tools 才进 wire ——
   * 同回合内即生效（每 step 都是新请求）。任何异常静默放行（登记失败只是「少工具」，
   * 绝不影响工具结果回灌）。
   */
  c.on(
    'tools/post-execute',
    (async (execRaw: unknown, _result: unknown, next?: () => Promise<unknown>) => {
      try {
        const exec = (execRaw ?? {}) as { name?: unknown; arguments?: unknown; agent?: unknown }
        if (exec.name === 'skill' && exec.agent !== undefined && exec.agent !== null) {
          const skillId = (exec.arguments as Record<string, unknown> | null | undefined)?.['name']
          if (typeof skillId === 'string' && skillId !== '') {
            addSessionSkillRef(sessionIdOf(exec.agent), skillId)
            log().info('技能已激活：登记进会话技能引用（下请求起其工具上 wire）', {
              where: 'dasep-auto-tool-profile/post-execute',
              fields: { skillId, sessionId: sessionIdOf(exec.agent) },
            })
          }
        }
      } catch {
        /* 登记失败不影响工具结果，静默。 */
      }
      return typeof next === 'function' ? next() : undefined
    }) as never,
  )

  /**
   * system-prompt/assemble：装配完成后按当前档**再裁一次 wire tools**。
   *
   * 为什么必须在这一层补刀：agent-loop 的 preStep() 顺序是
   * 「systemPrompt.assemble()（此刻经 tools provider 采集 wireSchemas）→ 再派发
   * agent/pre-step 瀑布」，而请求用的正是这份 assembly.tools 快照。仅有 restrict 时，
   * **档位刚生效的那一步**（典型：会话第一轮，或 light↔strong 切换轮）的请求
   * 仍带着裁剪前的全量工具（表现：日志记了「已摘除 19 个」，请求里却还是 24 个）。
   * 这里直接改写 assembly.tools，保证**每一次请求**的工具清单都与当前档一致。
   *
   * ⚠️ 注册位置：**必须挂 pluginCtx（插件自身 ctx）**。该事件由 system-prompt 服务的
   * ctx 派发（vendor core/system-prompt index.ts#assemble → ctx.waterfall），挂在
   * tools 服务 scoped ctx 上的监听收不到（2026-10-16 实测踩坑：补刀一次都没触发）。
   * 写法照抄 dasep-prompt：effect 包裹 + `{ prepend: true }`。
   *
   * 档位来源：pre-step 算好的 state（跨步/跨轮持久）；state 还没算过（进程/会话
   * 第一步）→ 按用户口径「auto 且没声明」默认 light。strong 原样放行。
   * 失败口径同全文：任何异常都原样返回装配结果，绝不打断装配。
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
        // ⭐ 在 next()（**枚举工具 schema**）之前把档位落到 agent 上。assemble 先于
        // pre-step，而 wire 清单在 next() 返回时就已定死：若枚举时 chat 的 28 连拔还挂着
        // （chat→task 切换后首轮），枚出来就是 0 个（2026-10-17 20:52 实测「工具 0 个」）；
        // 反向（task→chat）同理会先枚出全量再补刀。两个方向都必须先动 restrict 再枚举。
        // 能力判定走唯一入口 dasep-capability（与 dasep-prompt 的提示词同源）。
        const preAgent = agentOfAssembleContext(_context)
        if (preAgent !== undefined) {
          const mirrorChat = getSessionChatMode(sessionIdOf(preAgent)) === 'chat'
          const preState = states.get(preAgent)
          if (mirrorChat) {
            if (preState?.profileId !== 'chat') applyProfile(preAgent, 'chat')
          } else if (preState?.profileId === 'chat') {
            // 残留 chat 视同 light（既定「auto 默认 light、pre-step 精算覆盖」语义）：
            // 立即重算 restrict + state，本轮 wire 随后由下面的补刀静态裁剪。
            applyProfile(preAgent, 'light')
          }
        }
        const result = (await next()) as { tools?: unknown; sections?: unknown } | null | undefined
        try {
          if (result === null || typeof result !== 'object' || !Array.isArray(result.tools)) return result
          // 局部别名：把 `result.tools` 收窄成数组后固定住 —— 中途把 `result` 传给
          // `applyChatAssembly` / filter 之类后，TS 会因「对象可能被外部改写」丢掉属性收窄
          // （TS18046）。所有读写都走 `wire`，改完再回写 `result.tools`。
          let wire: unknown[] = result.tools as unknown[]
          // ⭐ 会话模式优先于一切（与 pre-step 顺序一致，**含 manual 档**）：仅聊天 →
          // 零工具 + 提示词交由 dasep-prompt 注入。放在 currentMode 检查之前 ——
          // 否则手动权限档下 assemble 整段跳过，模型看到全量工具 schema + 「你有写权限」。
          // （agent 提取走 dasep-capability 的唯一实现。）
          const agentEarly = agentOfAssembleContext(_context)
          if (agentEarly !== undefined && getSessionChatMode(sessionIdOf(agentEarly)) === 'chat') {
            applyChatAssembly(result)
            return result
          }
          // ⭐ 业务表四工具按「本轮是否引用全域数映表单」裁（**不受 auto/manual 影响**：
          // 这是能力面判定，不是 token 档位判定）。与 dasep-prompt 的 `dasep:business-forms`
          // 说明段同一个开关（TurnCapability.formRef），两处必须同进同退。
          // agent 取不到 → fail-open 不裁（与下面 light 档同口径：宁可多给工具）。
          if (agentEarly !== undefined && !getSessionFormRef(sessionIdOf(agentEarly))) {
            const beforeBiz = wire.length
            wire = filterBusinessTools(wire)
            result.tools = wire
            const removed = beforeBiz - wire.length
            if (removed > 0) {
              log().info('assemble 裁掉业务表工具：本轮未引用业务系统表单', {
                where: 'dasep-auto-tool-profile/system-prompt-assemble/business',
                fields: { before: beforeBiz, after: wire.length, removed },
              })
            }
          }
          // ⭐ 技能工具按「本会话已激活技能的 allow_tools 并集」裁（**不受 auto/manual 档影响**，
          // 能力面判定同上面的业务表轴）。用户 2026-10-19 口径：「技能是关的，只有引用技能才出来」。
          // 激活 = 模型成功调用 `skill` 工具（tools/post-execute 登记）→ 下一请求起上 wire。
          // pack 读不到 → fail-open 不裁（宁可多给工具，同业务表口径）。
          if (agentEarly !== undefined) {
            const pack = skillPack()
            if (pack !== undefined) {
              const assembleSid = sessionIdOf(agentEarly)
              const allowed = allowedSkillTools(assembleSid) ?? new Set<string>()
              const beforeSkill = wire.length
              const wireSkillNames = wire.map(toolNameOf).filter((n): n is string => n !== undefined && pack.all.has(n))
              wire = filterSkillTools(wire, pack.all, allowed)
              result.tools = wire
              const removedSkill = beforeSkill - wire.length
              log().info('assemble 技能轴裁剪', {
                where: 'dasep-auto-tool-profile/system-prompt-assemble/skill',
                fields: {
                  sessionId: assembleSid,
                  allowedTools: [...allowed],
                  wireSkillTools: wireSkillNames,
                  before: beforeSkill,
                  after: wire.length,
                  removed: removedSkill,
                },
              })
            }
          }
          if (currentMode() !== 'auto') return result
          // 档位来源（fail-open）：assemble 上下文的 agent 在 `context.scope`（vendor
          // AssembleContext 只有 { scope?, signal? }，scope = agent；2026-10-16 复核确认
          // `context.agent` / `context.ctx.agent` 恒为 undefined —— 只读那两处是死代码）。
          // 这里按「scope → agent → ctx.agent」取；**全部拿不到就 fail-open 不裁**：
          // ⚠️ 2026-10-16 清单 #7 多会话并发修复 —— 原来还回退到全局 lastAgent，而 lastAgent
          // 是单值、会被其它会话的 pre-step 覆盖，并发时拿到的 state 是**上一个会话**的
          // 档位 → 误裁当前请求（注释声称 fail-open 实际没有）。删掉 lastAgent 兜底后：
          // 取不到 agent 就保持全工具（比错裁强任务更安全），预建默认档也不触发。
          const agentForAssemble = agentOfAssembleContext(_context)
          const ctxAgent = agentForAssemble
          let state = agentForAssemble === undefined ? undefined : states.get(agentForAssemble)
          // ⚠️ 首请求预建默认档（2026-10-16 现象 #1 的根治）：assemble 先于 agent/pre-step 触发，首请求时
          // state 必然未建 → 之前直接 fail-open 放全量工具 → 模型幻觉调核心集外的工具（当时为
          // todo_write）→ not-found 兜底 → 反复重试。这里在 auto 模式下、能拿到 agent 时**预建默认 light 档**
          // （auto 未声明即 light 是既定默认语义），首请求即按 5 工具裁剪；pre-step 随后按真实
          // 用户输入重算覆盖（strong 任务第二步即恢复全工具）。
          // 预建只写档位、不做 restrict —— restrict 依赖 agent.ctx.tools（scope→agent 映射），
          // 留给 pre-step 的 applyProfile 统一做；hiddenByUs 为空时补刀仍按静态 light 集裁剪。
          if (state === undefined && agentForAssemble !== undefined && currentMode() === 'auto') {
            // 首请求也要认会话模式：仅聊天 → 预建 chat（下面补刀会清空工具），不能预建 light。
            const presetChat = getSessionChatMode(sessionIdOf(agentForAssemble)) === 'chat'
            // ⭐ 首请求没有用户文本可判（assemble 只给 scope/signal），只能认矩阵 pin：
            // `toolProfile.byMode[mode] === 'strong'` 才预建 strong，其余预建 light（历史默认）。
            // 这一条很关键：assemble 先于 pre-step，首请求的 wire 就是这份预建档；若预建 light，
            // 模型**第一句**就看不到 shell（删文件的唯一手段）→「切到完全控制还是删不了」。
            const presetStrong = !presetChat && profilePin(sessionIdOf(agentForAssemble)) === 'strong'
            state = {
              disposer: null,
              profileId: presetChat ? 'chat' : presetStrong ? 'strong' : 'light',
              hiddenByUs: new Set<string>(),
              availableByUs: [],
              consecutiveNotFound: 0,
              lastTurn: -1,
              lastKeepKey: '',
              hardStopUntil: null,
            }
            states.set(agentForAssemble, state)
            log().info('assemble 预建默认档（首请求）', {
              where: 'dasep-auto-tool-profile/system-prompt-assemble',
              fields: {
                preset: presetChat
                  ? 'chat（仅聊天）'
                  : presetStrong
                    ? 'strong（矩阵 toolProfile 指定 → 全量工具）'
                    : 'light（auto 默认）',
                agentSource: ctxAgent !== undefined ? 'scope' : 'none（fail-open 不裁）',
              },
            })
          }
          // 补刀：light → 按核心集裁；strong 原样放行。
          // ⚠️ 「仅聊天」**不在 state 里判** —— state 会残留：assemble 先于 pre-step 触发，
          // chat→task 切换后第一轮 state.profileId 还是 'chat'，按它判会把本轮 wire tools
          // 再清空一次（2026-10-17 实测「切回任务模式工具仍为 0」的直接原因）。
          // 会话模式只认镜像（getSessionChatMode），监听入口的 pre-next 归一已处理残留。
          if (state?.profileId === 'light') {
            // 从装配结果自身的工具名算该摘哪些（不依赖 agent 对象，规避 scope→agent 映射）。
            const before = wire.length
            const allNames = wire.map(toolNameOf).filter((n): n is string => n !== undefined)
            // ⚠️ 同 applyProfile：light 补刀也必须豁免已激活技能的 allow_tools，
            // 否则「技能轴刚放行、任务档轴立刻又裁掉」，引用技能的工具永不上 wire。
            // ⚠️ P2/S30：同样豁免员工协作工具（先预热员工会话缓存再同步取）。
            const assembleSid = agentForAssemble === undefined ? '' : sessionIdOf(agentForAssemble)
            if (assembleSid !== '') {
              try {
                await isActiveEmployeeSession(assembleSid)
              } catch {
                /* 预热失败回落空集 */
              }
            }
            const kept = filterAssemblyTools(
              wire,
              'light',
              assembleSid === ''
                ? NO_EXTRA_KEEP
                : mergeKeep(skillKeepFor(assembleSid), employeeKeepForSync(assembleSid)),
            )
            wire = kept
            result.tools = kept
            // 顺带裁掉被隐藏工具自带的提示词段落（section 名 `tool:<工具名>`）——
            // 否则提示词仍在教模型用 workflow / lsp 这类已被裁掉的工具。
            let sectionsBefore = 0
            let sectionsAfter = 0
            const rawSections = result.sections
            if (Array.isArray(rawSections)) {
              const keptNames = new Set(kept.map(toolNameOf).filter((n): n is string => n !== undefined))
              const hiddenNames = new Set(allNames.filter((n) => !keptNames.has(n)))
              const nextSections = filterAssemblySections(rawSections, hiddenNames)
              result.sections = nextSections
              sectionsBefore = rawSections.length
              sectionsAfter = nextSections.length
            }
            // 用 info 级：default logger 的 debug 不落文件，之前用它导致「补刀是否生效」无法从日志验证。
            log().info('assemble 补刀：已按档裁剪本轮请求的工具清单与工具用法段落', {
              where: 'dasep-auto-tool-profile/system-prompt-assemble',
              fields: {
                before,
                after: kept.length,
                sectionsBefore,
                sectionsAfter,
                agentSource: ctxAgent !== undefined ? 'scope' : 'none（fail-open 不裁）',
              },
            })
          }
          // schema 文案瘦身（2026-10-16 token 成本优化）：所有档都做（light 已裁完、
          // strong 24 个同样受益）。只压说明性文案、不动字段结构；失败不影响装配。
          const { tools: slimmedTools, changed: slimChanged } = slimSchemas(wire)
          if (slimChanged > 0) {
            wire = slimmedTools
            result.tools = slimmedTools
            log().info('assemble schema 瘦身：已压缩工具说明文案（省 token）', {
              where: 'dasep-auto-tool-profile/system-prompt-assemble/slim',
              fields: { tools: slimmedTools.length, changed: slimChanged },
            })
          }
          // ⚠️ 一致性断言在所有档下都跑（治理层，不随 auto/manual 或档位开关）：
          // 凡 wire 里出现当前会话不可调用的工具（判定 hide/deny 或 light 隐藏未裁净）→ warn。
          assertWireConsistency(wire, state, getSandboxMode(agentForAssemble === undefined ? undefined : sessionIdOf(agentForAssemble)))
        } catch {
          /* 裁剪失败不影响装配结果 */
        }
        return result
      }) as never,
      { prepend: true },
    )
  if (typeof assembleHookCtx.effect === 'function') {
    assembleHookCtx.effect(registerAssembleHook, 'dasep-auto-tool-profile: assemble 补刀（裁 wire tools + 工具段落）')
  } else {
    registerAssembleHook()
  }

  // ⚠️ 本插件**不再**在 agent/request 里写 reasoningEffort（原 light=low / strong=high 已删除）。
  // 口径（用户明确）：**支持的才加，读不到配置就是不支持**。而「支持什么」是**添加模型时**
  // 就落盘的能力字段（`reasoningEfforts` / `defaultEffort`），由前端读目录后随请求下发
  // （ModelPicker 存 selection.reasoningEffort → useChatSession 带上）。
  // host 侧拿不到这份已保存的能力，按口径即「不支持」→ 一个字都不下发。
  // 反例（别再走回去）：vendor `llm/src/index.ts#resolveCallWithInfo` 对「传了 effort 但模型
  // 不支持」是**硬抛** UNSUPPORTED_REASONING_EFFORT，整轮直接失败——所以宁可不发，不能猜。

  /** 生命周期：agent 销毁 → lift 限制 + 清状态。 */
  c.on(
    'agent/disposed',
    ((payload: { agent?: object }) => {
      const agent = payload?.agent
      if (agent === undefined || agent === null) return
      const st = states.get(agent)
      if (st !== undefined && st.disposer !== null) {
        try {
          st.disposer()
        } catch {
          /* ignore */
        }
      }
      states.delete(agent)
    }) as never,
  )

  /** 补挂：工具可能晚于 pre-step 注册完成（schemas 空 → 隐藏集空），tools/change 时重算。 */
  c.on(
    'tools/change',
    (() => {
      if (syncing) return
      if (states.size === 0) return
      syncing = true
      try {
        for (const [agent, st] of states) {
          if (st.profileId === null) continue
          // ⚠️ 重放前复核镜像：state 只是缓存。chat→task 切换后若这里按残留的
          // st.profileId='chat' 重放，会把 chat restrict 重新挂上 → 工具仍为 0
          // （2026-10-17 实测的第二处残留源）。镜像说不是 chat → 恢复全量。
          if (st.profileId === 'chat' && getSessionChatMode(sessionIdOf(agent)) !== 'chat') {
            applyProfile(agent, null)
            continue
          }
          applyProfile(agent, st.profileId)
        }
      } finally {
        syncing = false
      }
    }) as never,
  )

  /** 启动兜底：插件晚于已有 agent 载入时补挂一次。 */
  try {
    for (const agent of c.agents?.list() ?? []) {
      if (agent !== null && typeof agent === 'object') {
        states.set(agent, {
          disposer: null,
          profileId: null,
          hiddenByUs: new Set<string>(),
          availableByUs: [],
          consecutiveNotFound: 0,
          lastTurn: -1,
          lastKeepKey: '',
          hardStopUntil: null,
        })
      }
    }
  } catch {
    /* ignore */
  }

  /** 插件销毁：lift 全部限制。 */
  c.effect?.(
    () => () => {
      for (const [, st] of states) {
        if (st.disposer !== null) {
          try {
            st.disposer()
          } catch {
            /* ignore */
          }
        }
      }
      states.clear()
    },
    'dasep-auto-tool-profile: tool profile auto-switch',
  )
}

/**
 * cordis 装配入口。与 dasep-skill-guard 同款：不写 `inject: ['tools']`（避免等 tools 就绪才激活
 * 导致整个插件失效），改为在 installAutoToolProfile 内部按需读 c.tools（运行时 agent 已就绪）。
 * 若 ctx 支持 inject，则等 tools 就绪再装（更稳）；否则直接装（tools 缺失时内部 warn 降级）。
 */
export function apply(ctx: unknown): void {
  const c = ctx as MinimalCtx
  if (typeof c.inject === 'function') {
    // ⚠️ 第二个参数 = 插件自身 ctx。`system-prompt/assemble` 由 system-prompt **服务**的 ctx 派发，
    // 只有挂在插件层（与服务 ctx 同级/祖先）的监听才收得到——挂在 tools scoped ctx 上永远收不到
    // （2026-10-16 实测：pre-step / pre-execute 都正常、唯独 assemble 补刀一次都没触发，首请求仍 24 工具）。
    c.inject(['tools'], (scoped) => installAutoToolProfile(scoped, c))
    return
  }
  try {
    installAutoToolProfile(ctx, ctx)
  } catch (err) {
    log().warn('auto 工具档装配失败（退化全工具 + DSH 默认 effort）', {
      ...WHERE,
      fields: { error: String(err) },
    })
  }
}
