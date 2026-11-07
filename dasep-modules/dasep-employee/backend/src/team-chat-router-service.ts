/**
 * 群聊 Router —— L1（极简模型判归属，2026-11-03）。
 *
 * 定位：**看门狗/助理**。L0（`domain/team-router.ts`）所有确定性规则都没命中时
 * （没人被 @、没引用、不是状态问句），才用一次**尽量便宜**的模型调用判断
 * 「这句话该由谁处理」——只在必要时花这一次钱。
 *
 * 模型来源（2026-11-03 用户口径：**这是看门狗/助理的配置，不落到员工身上**）：
 *   ① 设置页「数字员工 · 助理」tab 的 `employeeModule.router.model`（便宜模型，下拉选）；
 *   ② 未配置 → 不传 provider/model，走壳侧 office LLM 桥的**全局默认模型**。
 * 两条都走 `getDistillLlm()`（壳注入的 generateText 包装，与记忆蒸馏同一通道），
 * 不新增宿主依赖、不改 vendor。
 *
 * 失败策略（fail-open）：LLM 未注入 / 超时 / 输出解析不了 → 返回 null。
 * ⚠️ 调用方拿到 null 时**不能**静默转给 Lead 派活 —— 红线是「群里提示用户显式 @」；
 * 只有「不像派活」的闲聊/讨论才回落到 Lead 参与讨论（见 employee-rpc 的 L1 分支）。
 */
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { buildRouterPrompt, parseRouterVerdict, ROUTER_SYSTEM_PROMPT, splitModelRef, INTENT_SYSTEM_PROMPT, buildIntentPrompt, parseIntentVerdict, type RouteRosterEntry, type RouterVerdict, type ChatIntent } from './domain/team-router.ts'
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
    /** 跑一次 L1 判定；返回 null = 判不出来（调用方回落 Lead）。 */
    route(input: TeamChatRouteInput): Promise<TeamChatRouteResult | null>
    /**
     * 意图判定（2026-11-07）：这条消息是要派的活（task）还是只需回一句话（chat）。
     * 复用同一 LLM 通道 / routerModel 配置 / 超时；null = 判不出来（调用方回落确定性规则）。
     */
    classifyIntent(input: { teamId: string; text: string; routerModel: string }): Promise<ChatIntent | null>
}

/** 单次判定的硬超时（便宜模型也不该拖住群聊发送主流程）。 */
const ROUTER_TIMEOUT_MS = 20_000
/** 判定输出上限：只要一行 JSON，给足余量但不让它写小作文。 */
const ROUTER_MAX_TOKENS = 200

export function createTeamChatRouterService(deps?: { llm?: () => DistillLlm | null }): TeamChatRouterService {
    const llmOf = deps?.llm ?? getDistillLlm
    return {
        async route(input: TeamChatRouteInput): Promise<TeamChatRouteResult | null> {
            const llm = llmOf()
            if (llm === null) {
                log().warn('Router L1 跳过：LLM 未注入（回落 Lead 判定）', {
                    where: `${WHERE.file}#route`,
                    fields: { teamId: input.teamId },
                })
                return null
            }
            if (input.roster.length === 0) return null
            const ref = splitModelRef(input.routerModel)
            const prompt = buildRouterPrompt(input.roster, input.text, input.leadName, input.busyIds)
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
            const verdict = parseRouterVerdict(raw, input.roster)
            if (verdict === null) {
                log().error('Router L1 输出无法解析（回落 Lead 判定）', {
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
