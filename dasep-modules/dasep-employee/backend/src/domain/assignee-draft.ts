/**
 * 「按任务预填一个能干活的新员工草案」——派活选人框与拒接回收共用（2026-12-01）。
 *
 * 原来这段只在 `employee-collab-tools.ts` 的成员选择框里（`draftForAssignment`）。
 * 拒接回收链路（index.ts 的 decline hook）在「创建新员工」分支也要预填同一份草案，
 * 两处各写一遍必然漂移（一处按 H5 判前端岗、另一处给通用岗），所以抽成公共件。
 *
 * 口径保持不变：H5/前端类标题 → workspace-write 的前端开发工程师；其余 → 通用执行专员。
 * 只读员工拒接的活，预填出来的人**必须可写**——否则「建了新人还是干不了」。
 */
import type { TeamDraftEmployee } from './team-provision/contract.ts'

export function draftAssigneeForTask(
    titles: readonly string[],
    teamName: string,
    custom: string,
): TeamDraftEmployee {
    const title = titles[0] ?? '待分配任务'
    const frontend = /前端|H5|页面|网页|Vue|React|Web/i.test(title)
    const name = (custom.trim() !== '' ? custom.trim() : frontend ? '前端开发工程师' : '任务执行专员').slice(0, 24)
    return {
        key: `assignee-${Date.now().toString(36)}`,
        name,
        role: frontend ? '前端开发工程师（可读写代码）' : '任务执行专员',
        persona: `你是团队「${teamName}」的执行成员，负责完成：${titles.slice(0, 3).join('；')}。请产出可验收的交付物，用 task_report / task_complete 回报；不要只在群里描述进度。`,
        capabilities: [],
        skills: [],
        tags: frontend ? ['frontend', 'development'] : ['general'],
        sandboxMode: 'workspace-write',
    }
}
