/**
 * 单聊入口统一分流（2026-11-07）—— 桌面单聊 RPC 与 IM 私聊桥共用**同一份实现**。
 *
 * 为什么要有这一层：`employee/chatSend`（桌面）与 `ctx.dasepEmployeeApi.chatSend`（QQ 私聊）
 * 是两个独立入口，但语义必须完全一致，否则「IM 里发『在不在』不建任务、桌面发就建」这类
 * 裂缝迟早出现。这里把 L0 之后的判定链收成一处：
 *
 *   ① 意图分类：复用群聊同一个 `TeamChatRouterService.classifyIntent`（Router 模型 /
 *      maxTokens 64 / 20s 超时），模型不可用时回落严格日常用语判定（`isAcknowledgement`）：
 *      只有纯寒暄（在吗 / 收到 / 谢谢）才判 chat，其余一律 task 交模型，不让规则层吞活。
 *   ② chat：只把原文投喂给员工回一句话，不建任务、不登记 Lead dm 意图、不进 SLA。
 *   ③ task：先落共享任务板 `dasep_task`（挂靠员工所属团队 + `originKind='chat'` /
 *      `originKey=员工 id`），拿到 taskId 后作为「只给模型看」的 systemHint 带进本次投喂；
 *      收件人是团队 Lead 时改走 S26f dm 意图登记（不额外落板，下游拆任务时自己落）。
 *   ④ 投喂只有一次：`sessionService.sendChat`，不再 `dispatchTask` 往独立任务会话投第二遍。
 *
 * 收敛到 `dasep_task` 之后，SLA 看门狗、活动心跳、终态分离、交付物快照校验、前端单聊任务
 * 浮条（`taskListByOwner` 按 originKind='chat' + originKey=员工 id 过滤）全部现成复用。
 * 旧的 `dasep_personal_task` 已停止写入（旧表与历史数据保留不删）。
 *
 * `source` / `channel` / `userId` 只用于日志与审计留痕，不改变任何业务判定 ——
 * 桌面与 IM 判出来的 intent 必须一样，才叫一条链路。
 */
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { isAcknowledgement, classifyIntent, GREETING_REPLY, CREATE_TEAM_REPLY } from './domain/index.ts'
import type { ITeamStore, ITaskBoardStore, IAuditStore, AuditEntry } from './domain/index.ts'
import type { ILeadIntentStore } from './db/index.ts'
import type { EmployeeSessionService } from './employee-session-service.js'
import type { TeamChatRouterService } from './team-chat-router-service.ts'
import { getEmployeeModuleSettings } from './employee-settings-store.ts'

/** 与 RPC 层同一 logger 名，日志检索不用换关键字。 */
const log = () => getDefaultLogger('dasep-employee.rpc')
const WHERE = 'dasep-modules/dasep-employee/backend/src/dm-chat-service.ts'

/** 附件片类型直接取自 sendChat 的形参，避免在两个模块间复制 DTO 定义。 */
type ChatAttachments = Parameters<EmployeeSessionService['sendChat']>[2]

export interface DmChatServiceDeps {
    sessionService: EmployeeSessionService
    teamStore: Pick<ITeamStore, 'list'>
    taskBoardStore: Pick<ITaskBoardStore, 'create' | 'claim'>
    auditStore: Pick<IAuditStore, 'record'>
    /** 缺省 = 不跑模型，一律走确定性回落（严格日常用语 isAcknowledgement）。 */
    teamChatRouter?: TeamChatRouterService
    /** 缺省 = 收件人是 Lead 时不登记 dm 意图。 */
    leadIntentStore?: ILeadIntentStore
}

export interface DmChatInput {
    employeeId: string
    /** 原文，用于投喂员工（IM 含 `@名字` 路由前缀也保留，不改变既有投喂行为）。 */
    message: string
    attachments?: ChatAttachments
    /** 入口来源，只进日志 / 审计。 */
    source: 'desktop' | 'im'
    /** 发起真人 userId（IM 为 `dasep_im_user` 映射出的 user:<uuid>）。 */
    userId: string
    /** Lead dm 意图登记的发送者显示名（桌面「我」/ IM 昵称）。 */
    senderName?: string
    /** IM 渠道 id（qq / …），仅留痕。 */
    channel?: string
    /**
     * 判意图与任务标题用的文本：IM 的 `@名字 帮我写报告` 会把路由前缀剥掉再传。
     * 缺省 = message（桌面单聊口径不变）。
     */
    intentText?: string
}

export interface DmChatResult {
    employeeId: string
    sessionId: string
    intent: 'task' | 'chat'
    taskId: string | null
    /** 问候类（零模型）的通用回复；仅 greeting 分支非空，其余为 undefined。 */
    replyText?: string
}

export function createDmChatService(deps: DmChatServiceDeps): { send(input: DmChatInput): Promise<DmChatResult> } {
    /** 审计落库失败不阻断业务（附带责任），仅 warn。detailJson 只记非敏感元信息。 */
    const auditLog = (entry: AuditEntry): void => {
        deps.auditStore.record(entry).catch((err: unknown) => {
            logCatch(log(), { file: WHERE, fn: 'auditLog' }, err, { action: entry.action })
        })
    }
    /** 日志 / 审计里统一带的来源标签。 */
    const traceOf = (input: DmChatInput): Record<string, string> => ({
        source: input.source,
        channel: input.channel ?? 'app',
    })

    async function send(input: DmChatInput): Promise<DmChatResult> {
        const { employeeId, message } = input
        // 正文与「判意图用文本」分离：IM 的路由前缀不进任务标题，也不干扰模型判定；
        // 投喂仍用原文，员工看到自己被点名属于既有行为。
        const body = (input.intentText ?? message).trim()
        const trace = traceOf(input)

        // ① 规则层意图（零模型，先行）：非严格模式下问候/寒暄直接回通用话术，不进模型、不建任务。
        //    严格模式（2026-11-25 定版）：没有闲聊过滤 —— 连「在吗」也交模型判定、由员工走模型回话。
        //    必须早于下方 LLM Router 判定 —— 否则非严格模式下「在吗」也会烧一次 Router 调用。
        const routerCfg = getEmployeeModuleSettings().router
        const ruleIntent = body !== '' ? classifyIntent(body) : null
        if (ruleIntent?.intent === 'greeting' && !routerCfg.strictMode) {
            log().info('单聊问候类 → 通用回复（零模型）', {
                where: `${WHERE}#chatSend.greeting`,
                fields: { employeeId, chars: body.length, ...trace },
            })
            auditLog({
                actorKind: 'human', employeeId: null, userId: input.userId,
                action: 'chat/greeting', target: employeeId,
                detailJson: JSON.stringify({ chars: body.length, intent: 'greeting', ...trace }),
            })
            return { employeeId, sessionId: '', intent: 'chat', taskId: null, replyText: GREETING_REPLY }
        }

        // ①b 建团队意图（零模型，且必须早于 task 判定）：「帮我创建一个团队」含动作语义，
        //     会被意图判定当成派活，先落 dasep_task 再派给管家 —— 那不是用户要的。
        //     IM 私聊没有确认卡（确认卡在桌面 ChatPanel），这里给人话兜底，不投喂、不建任务；
        //     桌面入口在发送前已被前端拦下走 teamDraft，本分支主要覆盖 IM 与漏拦的调用。
        if (ruleIntent?.intent === 'createTeam') {
            log().info('单聊建团队意图 → 引导到桌面确认卡（零模型）', {
                where: `${WHERE}#chatSend.createTeam`,
                fields: { employeeId, chars: body.length, ...trace },
            })
            auditLog({
                actorKind: 'human', employeeId: null, userId: input.userId,
                action: 'team-provision/im-redirect', target: employeeId,
                detailJson: JSON.stringify({ chars: body.length, intent: 'createTeam', ...trace }),
            })
            return { employeeId, sessionId: '', intent: 'chat', taskId: null, replyText: CREATE_TEAM_REPLY }
        }

        // ② 意图判定（task/chat）。空正文（只带附件）沿用旧行为：不判、不建任务，只把文件交给员工。
        const routerModel = routerCfg.model
        const intentRaw = body !== '' && deps.teamChatRouter !== undefined
            ? await deps.teamChatRouter.classifyIntent({ teamId: `dm:${employeeId}`, text: body, routerModel })
            : null
        // 2026-11-25 口径纠正：模型判定不可用时，**只有严格日常用语**（isAcknowledgement）
        // 才回落 chat；其余一律回落 task 交给模型/管家。旧版 `looksLikeTask ? task : chat`
        // 方向相反 —— 拿不准就当闲聊，会把「拆成任务派给同事」这类话无声吞掉。
        const intent: 'task' | 'chat' = body === ''
            ? 'chat'
            : intentRaw ?? (isAcknowledgement(body) ? 'chat' : 'task')
        if (body !== '' && intentRaw === null) {
            log().warn('单聊意图判定不可用（回落确定性规则）', {
                where: `${WHERE}#chatSend.intentFallback`,
                fields: { employeeId, fallback: intent, chars: body.length, ...trace },
            })
        }
        log().info('单聊意图判定完成', {
            where: `${WHERE}#chatSend.intent`,
            fields: { employeeId, intent, intentSource: intentRaw === null ? 'fallback' : 'llm', chars: body.length, ...trace },
        })

        // ② task：先落共享任务板，再把 taskId 作为「只给模型看」的备注带进本次投喂。
        //    团队快照一次查完：Lead 分支（dm 意图登记）与员工所属团队（任务挂靠）共用。
        let teams: Awaited<ReturnType<DmChatServiceDeps['teamStore']['list']>> = []
        if (intent === 'task') {
            try {
                teams = await deps.teamStore.list()
            } catch (err) {
                logCatch(log(), { file: WHERE, fn: 'chatSend.teams' }, err, { employeeId, ...trace })
            }
        }
        const leadTeam = teams.find((t) => t.leadEmployeeId === employeeId)
        let systemHint = ''
        let taskId: string | null = null
        if (intent === 'task' && (leadTeam === undefined || deps.leadIntentStore === undefined)) {
            const ownerTeam = teams.find((t) => t.members.some((m) => m.memberType === 'employee' && m.employeeId === employeeId))
            if (ownerTeam !== undefined) {
                try {
                    const task = await deps.taskBoardStore.create({
                        teamId: ownerTeam.id,
                        title: body.slice(0, 2000),
                        ownerId: employeeId,
                        originKind: 'chat',
                        originKey: employeeId,
                    })
                    await deps.taskBoardStore.claim(task.id, task.revision, employeeId)
                    taskId = task.id
                    systemHint = `（系统备注，不是新指令、不必单独回应这一句）上面这句话已登记为任务「${task.title.slice(0, 120)}」（任务 id=${task.id}）。请在本轮完成实际工作；产出交付物后调用 task_complete 提交小结与交付位置。若判断上面只是一句闲聊，忽略本备注即可。`
                    auditLog({
                        actorKind: 'human', employeeId: null, userId: input.userId, teamId: ownerTeam.id,
                        action: 'task/assign-dm', target: employeeId,
                        detailJson: JSON.stringify({ taskId: task.id, chars: body.length, intent, ...trace }),
                    })
                    log().info('单聊派活已落共享任务板（只投喂一次）', {
                        where: `${WHERE}#chatSend.assign`,
                        fields: { employeeId, teamId: ownerTeam.id, taskId: task.id, chars: body.length, ...trace },
                    })
                } catch (err) {
                    // 落板失败不阻断发送（消息仍会投喂，员工照样能干活），但必须留痕。
                    logCatch(log(), { file: WHERE, fn: 'chatSend.assign' }, err, { employeeId, teamId: ownerTeam.id, ...trace })
                }
            } else {
                // dasep_task.team_id NOT NULL 且带外键，不能伪造团队；明确留痕，不静默吞掉这条活。
                log().warn('单聊派活未落板：员工不属于任何团队（消息仍已投喂）', {
                    where: `${WHERE}#chatSend.noTeam`,
                    fields: { employeeId, chars: body.length, ...trace },
                })
                auditLog({
                    actorKind: 'human', employeeId: null, userId: input.userId,
                    action: 'task/assign-dm-no-team', target: employeeId,
                    detailJson: JSON.stringify({ chars: body.length, intent, ...trace }),
                })
            }
        }

        // ③ 投喂（chat 与 task 都走这里；task 的 systemHint 只进 DSH prompt，不进消息镜像）。
        const result = await deps.sessionService.sendChat(employeeId, message, input.attachments, systemHint !== '' ? systemHint : undefined)
        auditLog({
            actorKind: 'employee', employeeId, userId: input.userId,
            action: 'chat/send', target: result.sessionId,
            detailJson: JSON.stringify({ accepted: true, chars: body.length, attachments: input.attachments?.length ?? 0, intent, taskId, ...trace }),
        })
        log().info('真人单聊投喂员工', {
            where: `${WHERE}#chatSend`,
            fields: { employeeId, sessionId: result.sessionId, chars: body.length, attachments: input.attachments?.length ?? 0, intent, taskId, userId: input.userId, ...trace },
        })

        // ④ task 且收件人是团队 Lead：保留 S26f「单聊派新项目 → 登记 dm 意图，等回复捕获器
        //    拉员工进群协作」的产品链路（不重复投喂，sendChat 已投喂）。chat 一律不登记。
        if (intent === 'task' && leadTeam !== undefined && deps.leadIntentStore !== undefined) {
            try {
                await deps.leadIntentStore.createAwaiting({
                    sessionId: result.sessionId,
                    teamId: leadTeam.id,
                    leadEmployeeId: employeeId,
                    originalText: message,
                    senderName: input.senderName ?? '我',
                    source: 'dm',
                })
                auditLog({
                    actorKind: 'human', employeeId: null, userId: input.userId, teamId: leadTeam.id,
                    action: 'chat/intent-dm', target: employeeId,
                    detailJson: JSON.stringify({ chars: body.length, sessionId: result.sessionId, ...trace }),
                })
                log().info('单聊意图登记（收件人是团队 Lead）', {
                    where: `${WHERE}#chatSend.intentDm`,
                    fields: { employeeId, teamId: leadTeam.id, sessionId: result.sessionId, chars: body.length, ...trace },
                })
            } catch (err) {
                logCatch(log(), { file: WHERE, fn: 'chatSend.postSend' }, err, { employeeId, sessionId: result.sessionId, ...trace })
            }
        } else if (intent === 'chat') {
            auditLog({
                actorKind: 'human', employeeId: null, userId: input.userId,
                action: 'chat/direct-reply', target: employeeId,
                detailJson: JSON.stringify({ chars: body.length, intent, intentSource: intentRaw === null ? 'fallback' : 'llm', sessionId: result.sessionId, ...trace }),
            })
            log().info('单聊闲聊 → 直接回话（未建任务、未登记意图）', {
                where: `${WHERE}#chatSend.chatOnly`,
                fields: { employeeId, chars: body.length, ...trace },
            })
        }
        return { employeeId, sessionId: result.sessionId, intent, taskId, replyText: undefined }
    }

    return { send }
}
