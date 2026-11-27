/**
 * 「一句话建团队」= 注册进通用后台任务框架的第一个任务类型（2026-11-13）。
 *
 * 之前这条链路在前端：本地拦下 → await teamDraft → setTeamEcho(瞬态) → 出确认卡。
 * 问题：切页/刷新整轮消失；模型超时/不可用时报错只在瞬态气泡里一闪，刷新后连报错都没了。
 * 现在改为后端 start() 落 pending → 后台跑草案 → 回写 done(带草案 JSON)/failed(明确报错)，
 * 前端从 dmReplyList 读回并恢复确认卡，切走再回来结果照样在。
 *
 * 本文件**只声明任务**，不碰持久化/异常/轮询（都在 runner.ts / errors.ts）。
 * 错误规则按「越具体越靠前」排列；都没命中就交给通用兜底文案。
 *
 * 2026-11-13 口径：草案生成是「当前员工的操作」，必须带 employeeId 给 preview，
 * 由装配层按该员工生效模型（员工设置 > 设置页主模型）选模型，管家不例外。
 */
import type { TeamDraft } from '../team-provision/contract.ts'
import type { DmJobSpec } from './runner.ts'

/** 生成草案的句柄（装配层注入，通常是 index.ts 的 draftPreview）。 */
export type DraftPreviewFn = (business: string, employeeId: string) => Promise<TeamDraft>

export const TEAM_DRAFT_JOB_KIND = 'team-draft'

/** 通用兜底：不暴露 stack / 模型黑话，给真人一句能照做的话。 */
const GENERIC = '团队方案生成失败，遇到未预期的错误。请稍后重试；若反复失败，请到「设置 · 模型」确认模型可用或换一个模型。已把错误详情记录到日志。'

export function createTeamDraftJobSpec(preview: DraftPreviewFn): DmJobSpec {
    return {
        jobKind: TEAM_DRAFT_JOB_KIND,
        intent: 'createTeam',
        pendingReplyText: '正在按你的业务生成团队方案…',
        genericMessage: GENERIC,
        known: [
            {
                code: 'business-empty',
                test: /请先描述你的业务|团队草案生成入参为空/,
                message: '你还没有描述业务。请说说你做什么、平时有哪些环节、想让数字员工分担什么，我再帮你组建团队。',
            },
            {
                code: 'model-not-configured',
                test: /当前没有可用模型|无可用模型|请先在「设置 · 模型」里配置模型/,
                message: '当前没有可用模型，无法生成团队方案。请先在「设置 · 模型」里配置并启用一个模型，然后重新发送这段业务描述。',
            },
            {
                // 2026-11-26：模型通道直接失败（finish=error，正文 0 字）过去被当成「草案不合格」，
                // 文案让用户以为是自己描述得不好。这里必须明确 Tell 用户：是模型这次没返回结果，
                // 与业务描述无关，并把 DSH 透出的失败原因带出来供定位。放在所有「草案不合格」规则之前。
                code: 'model-call-failed',
                test: /模型生成失败（终止原因|终止原因：error|失败详情：|LLM 服务尚未就绪|模型没有返回内容|REQUEST_HEADERS|UNSUPPORTED_REASONING_EFFORT|CONTEXT_WINDOW_EXCEEDED|PI_AI_ERROR/i,
                message: (raw: string) => {
                    // 只取 DSH 透出的「失败详情：CODE message」，不把 stack / 模型黑话糊给用户。
                    const detail = /失败详情：([^）]+)/.exec(raw)?.[1]?.trim()
                    const reason = detail === undefined || detail === ''
                        ? ''
                        : `\n具体原因：${detail}`
                    return [
                        '这次团队方案没有生成，原因是当前模型调用失败、没有返回内容——不是你的业务描述写得不好，描述不用改。',
                        '请到「设置 · 模型」确认当前模型可用，或换一个响应稳定的模型后，把同一段业务重新发一次即可。',
                        `${reason}`,
                    ].filter((s) => s !== '').join('\n')
                },
            },
            {
                code: 'model-aborted',
                test: /终止原因：aborted|aborted|超时|timeout|提前结束|没有生成正文|响应被中断/i,
                message: '模型这次没有给出结果（响应超时或中途结束）。请重新发送一次业务描述；若反复出现，请到「设置 · 模型」换一个响应更稳定的模型。',
            },
            {
                code: 'model-bad-json',
                test: /没有返回完整的 JSON|不是 JSON 对象|缺少 teamName|employees 数量必须|草案未通过服务端校验|不合格|校验/,
                message: '模型返回的内容不符合团队方案格式，已自动重试一次仍未通过。请重新发送一次，或把业务环节描述得更具体一些再试。',
            },
            {
                code: 'draft-failed',
                test: /团队草案生成失败|两轮均未产出|模型未返回可解析的草案/,
                message: '模型两次都没能产出合格的团队方案。请稍后重试，或把业务描述写得更具体（做什么、有哪些环节、希望员工分别负责什么）。',
            },
            {
                code: 'skill-list',
                test: /读取可用技能清单失败|dasep_skill|permission-matrix/,
                message: '读取当前可用能力清单失败，团队方案没有生成。请稍后重试；若反复失败请检查「插件 / 权限矩阵」配置。',
            },
        ],
        async run(ctx) {
            const draft = await preview(ctx.userText, ctx.employeeId)
            return {
                replyText: '团队草案已生成，请在输入框上方过目后点「确认创建」。未确认前不会创建任何员工或团队。',
                resultJson: JSON.stringify(draft),
            }
        },
    }
}
