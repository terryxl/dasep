/**
 * 群聊 Router —— L1 归属判定（2026-11-03 建，2026-11-09 降为兜底）。
 *
 * 定位：**管家不可用时的兜底归属判定**，不再是无 @ 消息的主路径。
 * 现行主路径（2026-11-09 用户定版「反馈与派发解耦」）：助理即时回执 → 投喂管家拆活分派；
 * 只有「管家未设置 / 停用 / 投喂抛错」才调本服务判一次「这句话归谁」，
 * 判不出再由助理回执提示显式 @。**绝不因为等这次调用而延迟助理回执。**
 *
 * 角色边界：管家负责拆活/分配/监督/审批/授权/与员工讨论；助理负责即时反馈/提醒/状态。
 * 本服务两者都不是，只是一次模型调用，输出一行 JSON。
 *
 * 模型来源（设置页「助理」tab 的 `employeeModule.router.model`，便宜模型；空 = 壳侧全局默认）：
 * 走 `getDistillLlm()`（与记忆蒸馏同一通道），不新增宿主依赖、不改 vendor。
 *
 * 失败策略（fail-open + fail-fast）：LLM 未注入 / 超时 / 解析不了 → 返回 null；
 * 单次硬超时 5s、候选名单截断到 20 人，避免推理模型 + 超长 roster 拖死群聊发送。
 */
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { buildRouterPrompt, parseRouterVerdict, ROUTER_SYSTEM_PROMPT, splitModelRef, INTENT_SYSTEM_PROMPT, buildIntentPrompt, parseIntentVerdict, capRouterRoster, type RouteRosterEntry, type RouterVerdict, type ChatIntent } from './domain/team-router.ts'
import { getDistillLlm, type DistillLlm } from './employee-memory-distill.ts'

const log = () => getDefaultLogger('dasep-employee.team-router')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/team-chat-router-service.ts' }

/** 路由判定入参。 */
export interface TeamChatRouteInput {
    teamId: string
    /** 消息正文（已去掉引用块 —— 引用摘录里的名字不该干扰归属判断）。 */
    text: string
    roster: readonly RouteRosterEntry[]
    /** 模块级 Router 模型（`<provider>:<modelId>`；空 = 全局默认）。 */
    routerModel: string
    leadName?: string | null
    /** 正在执行的员工 id（提示词里标注忙闲；新需求更该给空闲的人）。 */
    busyIds?: ReadonlySet<string>
}

/** 路由判定结果（source 标明这条判定来自哪一层，便于回执与日志追溯）。 */
export interface TeamChatRouteResult {
    verdict: RouterVerdict
    source: 'llm'
    /** 实际使用的模型（`provider:model`；走全局默认时为 null）。 */
    model: string | null
}

/** 群聊 Router 服务。 */
export interface TeamChatRouterService {
    /** 跑一次兜底归属判定；返回 null = 判不出来（调用方发助理回执请真人显式 @）。 */
    route(input: TeamChatRouteInput): Promise<TeamChatRouteResult | null>
    /**
     * 意图判定（2026-11-07）：这条消息是要派的活（task）还是只需回一句话（chat）。
     * 复用同一 LLM 通道 / routerModel 配置 / 超时；null = 判不出来（调用方回落确定性规则）。
     */
    classifyIntent(input: { teamId: string; text: string; routerModel: string }): Promise<ChatIntent | null>
}

/**
 * 单次判定的硬超时（fail-fast）：Router 已降为兜底路径，且助理即时回执与投喂管家
 * 都不等它；推理模型（intern-s1）跑满 20s 会让真人为一句「请你 @」干等半分钟。
 * 5s 给便宜模型一次机会，判不出就由助理回执请真人显式 @，绝不拖住群聊。
 */
const ROUTER_TIMEOUT_MS = 5_000
/** 判定输出上限：只要一行 JSON，给足余量但不让它写小作文。 */
const ROUTER_MAX_TOKENS = 200

export function createTeamChatRouterService(deps?: { llm?: () => DistillLlm | null }): TeamChatRouterService {
    const llmOf = deps?.llm ?? getDistillLlm
    return {
        async route(input: TeamChatRouteInput): Promise<TeamChatRouteResult | null> {
            const llm = llmOf()
            if (llm === null) {
                log().warn('Router 兜底跳过：LLM 未注入', {
                    where: `${WHERE.file}#route`,
                    fields: { teamId: input.teamId },
                })
                return null
            }
            if (input.roster.length === 0) return null
            const ref = splitModelRef(input.routerModel)
            // 名单截断：同一份截断结果既进提示词、又用于解析模型输出，
            // 保证模型看不见的人不会被判为负责人（见 capRouterRoster）。
            const cappedRoster = capRouterRoster(input.roster)
            const prompt = buildRouterPrompt(cappedRoster, input.text, input.leadName, input.busyIds)
            let raw: string
            try {
                raw = await llm({
                    system: ROUTER_SYSTEM_PROMPT,
                    prompt,
                    maxTokens: ROUTER_MAX_TOKENS,
                    timeoutMs: ROUTER_TIMEOUT_MS,
                    // 未配置 routerModel → 不传，壳侧用全局默认模型（「全局最便宜」由用户自己选）
                    ...(ref === null ? {} : { provider: ref.provider, model: ref.model }),
                })
            } catch (err) {
                logCatch(log(), { ...WHERE, fn: 'route' }, err, { teamId: input.teamId, routerModel: input.routerModel })
                return null
            }
            const verdict = parseRouterVerdict(raw, cappedRoster)
            if (verdict === null) {
                log().error('Router 兜底输出无法解析', {
                    where: `${WHERE.file}#route`,
                    fields: { teamId: input.teamId, chars: input.text.length, raw: raw.slice(0, 200) },
                })
                return null
            }
            log().info('Router L1 归属判定完成', {
                where: `${WHERE.file}#route`,
                fields: {
                    teamId: input.teamId,
                    target: verdict.kind === 'employee' ? verdict.employeeId : verdict.kind,
                    name: verdict.kind === 'employee' ? verdict.name : null,
                    model: ref === null ? 'default' : `${ref.provider}:${ref.model}`,
                },
            })
            return { verdict, source: 'llm', model: ref === null ? null : `${ref.provider}:${ref.model}` }
        },

        async classifyIntent(input: { teamId: string; text: string; routerModel: string }): Promise<ChatIntent | null> {
            const llm = llmOf()
            if (llm === null) {
                log().warn('意图判定跳过：LLM 未注入（回落确定性规则）', {
                    where: `${WHERE.file}#classifyIntent`,
                    fields: { teamId: input.teamId },
                })
                return null
            }
            const ref = splitModelRef(input.routerModel)
            let raw: string
            try {
                raw = await llm({
                    system: INTENT_SYSTEM_PROMPT,
                    prompt: buildIntentPrompt(input.text),
                    maxTokens: 64,
                    timeoutMs: ROUTER_TIMEOUT_MS,
                    ...(ref === null ? {} : { provider: ref.provider, model: ref.model }),
                })
            } catch (err) {
                logCatch(log(), { ...WHERE, fn: 'classifyIntent' }, err, { teamId: input.teamId, routerModel: input.routerModel })
                return null
            }
            const intent = parseIntentVerdict(raw)
            if (intent === null) {
                log().error('意图判定输出无法解析（回落确定性规则）', {
                    where: `${WHERE.file}#classifyIntent`,
                    fields: { teamId: input.teamId, chars: input.text.length, raw: raw.slice(0, 200) },
                })
                return null
            }
            log().info('群聊意图判定完成', {
                where: `${WHERE.file}#classifyIntent`,
                fields: {
                    teamId: input.teamId,
                    intent,
                    chars: input.text.length,
                    model: ref === null ? 'default' : `${ref.provider}:${ref.model}`,
                },
            })
            return intent
        },
    }
}
