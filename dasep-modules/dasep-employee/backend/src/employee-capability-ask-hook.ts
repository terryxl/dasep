/**
 * 「权限补齐确认」问询的确定性副作用（2026-12-08 用户口径）。
 *
 * 背景：员工跑构建任务缺 Shell 工具 → 卡住 → 管家在群里用 `ask_user_question` 弹确认框
 * （如「构建任务卡点决策 / 添加权限（Shell）」）。此前用户点了「添加权限」后，答案只被
 * 回喂给管家模型，模型自己脑补一句「用户已确认终端权限补齐」——**后端从没写库**，员工
 * 下次跑还是没有 bash。用户口径：确认框保留，但选了「添加权限（Shell）」要自动落库，
 * 超时没点也按默认同意补上（别让人肉再去员工编辑页手勾）。
 *
 * 落点：挂在 dasep-common 的 user-question settle hook 上（回答 / 超时 / abort 三条路径
 * 统一触发），本模块在 index.ts#apply 里注册。识别 + 写库都在这里，模型只管问。
 *
 * 安全边界（fail-closed）：
 *  - 只认「Shell / 终端 / 命令行 / bash / pwsh」+「权限 / 补齐 / 挂载 / 开通」同题出现；
 *  - 只加权限矩阵 shell 组里的工具（pwsh / bash），**不碰其它能力、不动权限档**；
 *  - 目标员工必须能从题干/选项文本里按花名册名称**唯一命中**（多义 / 找不到一律不动）；
 *  - 幂等：白名单已含两个 shell 工具 → 不写库、不播报；
 *  - abort（会话被中止）不写库；超时按用户口径默认同意写库。
 */
import { setUserQuestionSettledHook, type UserQuestionSettledEvent, type UserQuestionItem } from '@dasep-ai/common'
import type { EmployeeDetail, IEmployeeStore, IChatMessageStore } from './domain/index.ts'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.capability-ask')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-capability-ask-hook.ts' }

/** 权限矩阵 shell 组（真源 config/permission-matrix.json；这里只取稳定工具名，避免运行时读配置）。 */
const SHELL_TOOLS = ['pwsh', 'bash'] as const

export interface CapabilityAskDeps {
    employees: Pick<IEmployeeStore, 'list' | 'get' | 'upsert'>
    chat: Pick<IChatMessageStore, 'send'>
    audit: (entry: {
        actorKind: 'human' | 'employee'
        employeeId: string | null
        userId: string
        teamId?: string
        action: string
        target: string
        detailJson: string
    }) => unknown | Promise<unknown>
    /** 群 id：播报要落到当前团队群；取不到（缺上下文）时只记日志不播报。 */
    teamIdOf: (sessionId: string) => Promise<string | null>
    log: (event: string, fields: Record<string, unknown>) => void
}

/** 题干 + 所有选项 label/description 拼成的可检索文本。 */
function questionText(q: UserQuestionItem): string {
    return [
        q.question ?? '',
        q.header ?? '',
        q.detail ?? '',
        ...(q.options ?? []).flatMap((o) => [o.label, o.description ?? '']),
    ].join(' ')
}

/** 是不是「补 Shell 权限」问询（shell 语义 + 权限补齐语义同题出现）。 */
function isShellPermissionAsk(q: UserQuestionItem): boolean {
    const text = questionText(q)
    const shell = /shell|终端|命令行|bash|pwsh/i.test(text)
    const grant = /权限|补齐|补上|开通|挂载|添加|授予|执行才能|跑不了命令/i.test(text)
    return shell && grant
}

/**
 * 用户是否点了「同意补权限」。超时（viaTimeout）按用户口径默认同意；
 * abort（answer=null）不算；选了别的选项不算。
 */
function userApproved(ev: UserQuestionSettledEvent, q: UserQuestionItem): boolean {
    if (ev.viaTimeout) return true
    if (ev.answer === null) return false
    const picked = new Set<string>()
    for (const a of ev.answer.answers) {
        if (a.id !== q.id) continue
        for (const s of a.selected) picked.add(s)
        if (a.custom !== undefined && a.custom !== '') picked.add(a.custom)
    }
    if (picked.size === 0) return false
    // 同意口径：命中 shell 工具名，或「添加/补齐/开通/方案 A/同意/是」等短语。
    // 拒绝口径（换人 / 方案 B / 跳过 / 否）不命中即不写库。
    for (const p of picked) {
        if (/shell|bash|pwsh|终端|添加权限|补齐权限|开通权限|挂载权限|方案\s*A|同意|确认/.test(p)) return true
    }
    return false
}

/**
 * 从文本里按花名册名称找员工：先取**最长命中名**（「前端开发工程师」比「前端开发工程师助理」
 * 在文本里同时出现时，说明指的是后者），再要求该最长名唯一对应一个员工；否则不动。
 */
function uniqueEmployeeByName(text: string, roster: readonly EmployeeDetail[]): EmployeeDetail | undefined {
    let bestLen = 0
    let bestHits: EmployeeDetail[] = []
    for (const e of roster) {
        const names = [e.name, e.nickname ?? ''].map((n) => n.trim()).filter((n) => n !== '')
        const hitLen = Math.max(0, ...names.filter((n) => text.includes(n)).map((n) => n.length))
        if (hitLen === 0) continue
        if (hitLen > bestLen) {
            bestLen = hitLen
            bestHits = [e]
        } else if (hitLen === bestLen) {
            bestHits.push(e)
        }
    }
    const ids = new Set(bestHits.map((e) => e.id))
    return ids.size === 1 ? bestHits[0] : undefined
}

/** 注册问询收口钩子；返回注销函数。 */
export function installCapabilityAskHook(deps: CapabilityAskDeps): () => void {
    return setUserQuestionSettledHook((ev) => {
        void (async () => {
            // 只看权限补齐题；一题命中即处理（多题场景逐题判断，命中多题也只写一次）。
            const targetQ = ev.view.questions.find(isShellPermissionAsk)
            if (targetQ === undefined) return
            if (!userApproved(ev, targetQ)) return

            const text = questionText(targetQ)
            // 题干在「问谁缺权限」（谁 / 哪个 / 哪位）而非「给某人补」时，不猜目标 —— 多个
            // 员工名同时出现时任何选择都可能派错，交真人手动指定。
            if (/谁|哪个|哪位| whom | which /i.test(`${targetQ.question ?? ''} ${targetQ.header ?? ''}`)) {
                deps.log('权限补齐问询：题干在问「谁」，不猜目标员工', {
                    sessionId: ev.view.sessionId,
                    questionId: targetQ.id,
                })
                return
            }
            const roster = await deps.employees.list()
            const emp = uniqueEmployeeByName(text, roster)
            if (emp === undefined) {
                deps.log('权限补齐问询：目标员工未唯一命中，跳过写库', {
                    sessionId: ev.view.sessionId,
                    questionId: targetQ.id,
                    viaTimeout: ev.viaTimeout,
                })
                return
            }

            const existing = new Set(emp.capabilityAllowlist.map((c) => c.trim().toLowerCase()))
            const missing = SHELL_TOOLS.filter((t) => !existing.has(t))
            if (missing.length === 0) {
                deps.log('权限补齐问询：白名单已含 Shell 工具，幂等跳过', {
                    employeeId: emp.id,
                    sessionId: ev.view.sessionId,
                })
                return
            }

            const nextCaps = [...emp.capabilityAllowlist, ...missing]
            await deps.employees.upsert({
                id: emp.id,
                name: emp.name,
                nickname: emp.nickname,
                role: emp.role,
                persona: emp.persona,
                model: emp.model,
                credentialScope: emp.credentialScope,
                sandboxMode: emp.sandboxMode,
                memoryScope: emp.memoryScope,
                contextMode: emp.contextMode,
                longTermMemory: emp.longTermMemory,
                status: emp.status,
                skills: emp.skills,
                capabilityAllowlist: nextCaps,
                marketTemplateId: emp.marketTemplateId,
                capabilityTags: emp.capabilityTags,
                avatar: emp.avatar,
            })

            const source = ev.viaTimeout ? '问询超时（默认同意）' : '真人确认'
            deps.log('权限补齐问询：已把 Shell 工具并入员工白名单', {
                where: `${WHERE.file}#installCapabilityAskHook()`,
                employeeId: emp.id,
                employeeName: emp.name,
                added: missing,
                sessionId: ev.view.sessionId,
                source,
            })
            try {
                await Promise.resolve(deps.audit({
                    actorKind: 'human',
                    employeeId: null,
                    userId: 'user:local',
                    action: 'employee/capability-grant-via-question',
                    target: emp.name,
                    detailJson: JSON.stringify({
                        employeeId: emp.id,
                        added: missing,
                        fullAllowlist: nextCaps,
                        sessionId: ev.view.sessionId,
                        questionId: targetQ.id,
                        viaTimeout: ev.viaTimeout,
                    }),
                }))
            } catch (err) {
                logCatch(log(), { ...WHERE, fn: 'audit' }, err, { employeeId: emp.id })
            }

            try {
                const teamId = await deps.teamIdOf(ev.view.sessionId)
                if (teamId !== null) {
                    await deps.chat.send({
                        teamId,
                        senderKind: 'human',
                        senderId: 'user:00000000-0000-4000-8000-000000000000',
                        senderName: '助理',
                        content: `${source}：已为 @${emp.name} 自动补上终端工具（${missing.join('、')}），下一轮即可执行 npm install / build 等命令。`,
                    })
                }
            } catch (err) {
                // 播报失败不影响已落库的权限（最佳努力）。
                logCatch(log(), { ...WHERE, fn: 'broadcast' }, err, { employeeId: emp.id })
            }
        })().catch((err: unknown) => {
            logCatch(log(), { ...WHERE, fn: 'onSettled' }, err, { sessionId: ev.view.sessionId })
        })
    })
}
